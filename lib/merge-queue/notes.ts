import { createHash } from 'node:crypto';
import { NOTES_REF, NOTES_REMOTE_REF, type ReadyReceipt } from '../../crew/lib/ship-queue-train-record';
import { extractReceipt } from '../ship-receipt';
import { Failure, git, gitInputBytes, gitRaw, GitHub, sha, type Pull } from './provider';
import type { Evidence } from './retro';

const GITHUB_HOSTS = ['github.com', 'www.github.com', 'ssh.github.com', 'git.capy.ai'];
const legacyNorm = (url: string) => url.replace(/\.git$/, '').replace(/^git@github\.com:/, 'https://github.com/').replace(/\/+$/, '');
const sha256Hex = (s: string) => createHash('sha256').update(s).digest('hex');

export const noteBlobSha = (name: string) =>
  createHash('sha1').update(`blob ${Buffer.byteLength(name)}\0${name}`).digest('hex');

export function repoKeysFor(repo: string, localKeys: readonly string[] = []): string[] {
  const normRepo = repo.toLowerCase();
  const url = `https://github.com/${normRepo}`;
  const key = sha256Hex(url).slice(0, 16);
  const forms = GITHUB_HOSTS.flatMap(h =>
    ['https', 'http', 'ssh://git@'].map(s => `${s.includes('://') ? s : `${s}://`}${h}/${normRepo}`),
  );
  return [...new Set([key, ...localKeys, ...forms.map(u => sha256Hex(legacyNorm(u)).slice(0, 16))])];
}

export interface NotesReader {
  ok: boolean;
  mode: 'local' | 'github' | 'empty' | 'unavailable';
  remoteSha: string | null;
  matchedRef: string | null;
  notesScope?: 'all-heads' | 'candidate-heads';
  prefetch(keys: readonly string[]): void;
  prefetchAsync(keys: readonly string[], signal?: AbortSignal): Promise<void>;
  read<T>(key: string, strict?: boolean): T | null;
  listReady(repoKeys: readonly string[], pulls: readonly Pull[]): ReadyReceipt[];
  listReadyAsync?(repoKeys: readonly string[], pulls: readonly Pull[], signal?: AbortSignal): Promise<ReadyReceipt[]>;
}

function parseJson<T>(raw: string | null, strict = false, label = 'notes'): T | null {
  if (raw === null || raw === '') return null;
  try { return JSON.parse(raw) as T; } catch {
    if (strict) throw new Failure('MQ_INCOMPLETE', `Malformed JSON in ${label}; sync refs/notes/gstack-trains.`);
    return null;
  }
}

function isValidReadyNote(rec: unknown, repoKeys: readonly string[], targetOid?: string): rec is ReadyReceipt {
  if (!rec || typeof rec !== 'object') return false;
  const r = rec as Record<string, unknown>;
  if (!(r.schema === 1 && r.kind === 'ready' && typeof r.repo_key === 'string' && repoKeys.includes(r.repo_key) &&
    typeof r.pr === 'string' && /^[1-9]\d*$/.test(r.pr) && sha(r.head) && sha(r.base_sha))) return false;
  if (targetOid) {
    const expected = noteBlobSha(`gstack-trains:ready:${r.repo_key}:${r.pr}:${r.head}`);
    if (expected !== targetOid) return false;
  }
  return true;
}

function candidateHeadsFor(p: Pull): string[] {
  const heads: string[] = [];
  if (sha(p.headRefOid)) heads.push(p.headRefOid);
  if (p.body) {
    try {
      const parsed = extractReceipt(p.body);
      if (parsed.found && parsed.receipt) {
        if (sha(parsed.receipt.head) && !heads.includes(parsed.receipt.head)) heads.push(parsed.receipt.head);
        const carryFrom = parsed.receipt.carry?.from;
        if (sha(carryFrom) && !heads.includes(carryFrom)) heads.push(carryFrom);
      }
    } catch {}
  }
  return heads;
}

function listLocalReadyNotes(matchedRef: string, repoKeys: readonly string[], pullNums: ReadonlySet<string>): ReadyReceipt[] {
  const refCheck = gitRaw('rev-parse', '--verify', '--quiet', matchedRef);
  if (refCheck.status !== 0) {
    if (!refCheck.error && !refCheck.stderr.trim()) return [];
    throw new Failure('MQ_INCOMPLETE', 'Cannot read local refs/notes/gstack-trains; check git repository.');
  }
  const listed = gitRaw('notes', `--ref=${matchedRef}`, 'list');
  if (listed.status !== 0 || listed.error) {
    throw new Failure('MQ_INCOMPLETE', 'Cannot list local refs/notes/gstack-trains; check git repository.');
  }
  const pairs: { noteOid: string; targetOid: string }[] = [];
  for (const line of listed.stdout.split('\n')) {
    const [noteOid, targetOid] = line.trim().split(/\s+/);
    if (sha(noteOid) && sha(targetOid)) pairs.push({ noteOid, targetOid });
  }
  if (!pairs.length) return [];
  const out: ReadyReceipt[] = [];
  for (let i = 0; i < pairs.length; i += 500) {
    const chunk = pairs.slice(i, i + 500);
    const batch = gitInputBytes(['cat-file', '--batch'], chunk.map(p => p.noteOid).join('\n') + '\n');
    if (batch.status !== 0 || batch.error) {
      throw new Failure('MQ_INCOMPLETE', 'Failed reading local refs/notes/gstack-trains blobs.');
    }
    const buf = batch.stdout;
    let offset = 0;
    let pairIdx = 0;
    while (offset < buf.length && pairIdx < chunk.length) {
      const nl = buf.indexOf(0x0a, offset);
      if (nl === -1) throw new Failure('MQ_INCOMPLETE', 'Truncated git cat-file --batch header reading local notes.');
      const header = buf.subarray(offset, nl).toString('utf8').trim();
      offset = nl + 1;
      const expectedPair = chunk[pairIdx++]!;
      const parts = header.split(' ');
      if (parts[1] === 'missing') throw new Failure('MQ_INCOMPLETE', 'Missing git object in local refs/notes/gstack-trains.');
      if (parts[0] !== expectedPair.noteOid || parts[1] !== 'blob') {
        throw new Failure('MQ_INCOMPLETE', 'Unexpected git cat-file --batch object reading local refs/notes/gstack-trains.');
      }
      const size = Number(parts[2]);
      if (!Number.isFinite(size) || size < 0 || offset + size > buf.length) {
        throw new Failure('MQ_INCOMPLETE', 'Truncated git cat-file --batch body reading local notes.');
      }
      const body = buf.subarray(offset, offset + size).toString('utf8');
      offset += size + 1;
      if (!body.includes('"ready"')) continue;
      const rec = parseJson<ReadyReceipt>(body);
      if (isValidReadyNote(rec, repoKeys, expectedPair.targetOid) && pullNums.has(rec.pr)) out.push(rec);
    }
    if (pairIdx !== chunk.length) {
      throw new Failure('MQ_INCOMPLETE', 'Incomplete git cat-file --batch response reading local notes.');
    }
  }
  return out;
}

function makeLocalReader(remoteSha: string, matchedRef: string): NotesReader {
  const cache = new Map<string, string | null>();
  return {
    ok: true,
    mode: 'local',
    remoteSha,
    matchedRef,
    notesScope: 'all-heads',
    prefetch() {},
    async prefetchAsync() {},
    read<T>(key: string, strict = false): T | null {
      if (!cache.has(key)) {
        const res = gitRaw('notes', `--ref=${matchedRef}`, 'show', noteBlobSha(key));
        if (res.status === 0 && !res.error) cache.set(key, res.stdout.trim());
        else if (!res.error && /no note found for object/i.test(res.stderr)) cache.set(key, null);
        else throw new Failure('MQ_INCOMPLETE', 'Cannot read note from local refs/notes/gstack-trains.');
      }
      return parseJson<T>(cache.get(key) ?? null, strict, key);
    },
    listReady(repoKeys: readonly string[], pulls: readonly Pull[]): ReadyReceipt[] {
      const pullNums = new Set(pulls.map(p => String(p.number)));
      return listLocalReadyNotes(matchedRef, repoKeys, pullNums);
    },
  };
}

function makeGithubReader(api: GitHub, remoteSha: string): NotesReader {
  const cache = new Map<string, string | null>();
  const prefetch = (keys: readonly string[]) => {
    const missing = [...new Set(keys.map(noteBlobSha))].filter(b => !cache.has(b));
    if (!missing.length) return;
    const blobs = api.noteBlobs(remoteSha, missing);
    for (const [blob, text] of blobs) cache.set(blob, text);
  };
  const prefetchAsync = async (keys: readonly string[], signal?: AbortSignal) => {
    const missing = [...new Set(keys.map(noteBlobSha))].filter(b => !cache.has(b));
    if (!missing.length) return;
    const blobs = await api.noteBlobsAsync(remoteSha, missing, signal);
    for (const [blob, text] of blobs) cache.set(blob, text);
  };
  const read = <T>(key: string, strict = false): T | null => {
    const blob = noteBlobSha(key);
    if (!cache.has(blob)) prefetch([key]);
    return parseJson<T>(cache.get(blob) ?? null, strict, key);
  };
  const buildCandidateKeys = (repoKeys: readonly string[], pulls: readonly Pull[]) => {
    const keys: string[] = [];
    for (const p of pulls) {
      for (const h of candidateHeadsFor(p)) {
        for (const rk of repoKeys) keys.push(`gstack-trains:ready:${rk}:${p.number}:${h}`);
      }
    }
    return keys;
  };
  const parseAllEntries = (
    blobs: Map<string, string | null>,
    repoKeys: readonly string[],
    pullNums: ReadonlySet<string>,
  ): ReadyReceipt[] => {
    const out: ReadyReceipt[] = [];
    for (const [targetOid, text] of blobs) {
      if (!text || !text.includes('"ready"')) continue;
      const rec = parseJson<ReadyReceipt>(text);
      if (isValidReadyNote(rec, repoKeys, targetOid) && pullNums.has(rec.pr)) out.push(rec);
    }
    return out;
  };
  const reader: NotesReader = {
    ok: true,
    mode: 'github',
    remoteSha,
    matchedRef: null,
    notesScope: 'candidate-heads',
    prefetch,
    prefetchAsync,
    read,
    listReady(repoKeys: readonly string[], pulls: readonly Pull[]): ReadyReceipt[] {
      const pullNums = new Set(pulls.map(p => String(p.number)));
      const tree = typeof api.notesTree === 'function' ? api.notesTree(remoteSha) : null;
      if (tree && tree.size <= 400) {
        reader.notesScope = 'all-heads';
        const entries = [...tree.entries()].map(([targetOid, blobSha]) => ({ targetOid, blobSha }));
        return parseAllEntries(api.noteBlobsByOid(entries), repoKeys, pullNums);
      }
      reader.notesScope = 'candidate-heads';
      const candidateKeys = buildCandidateKeys(repoKeys, pulls);
      prefetch(candidateKeys);
      const out: ReadyReceipt[] = [];
      for (const k of candidateKeys) {
        const rec = read<ReadyReceipt>(k);
        if (isValidReadyNote(rec, repoKeys, noteBlobSha(k))) out.push(rec);
      }
      return out;
    },
    async listReadyAsync(repoKeys: readonly string[], pulls: readonly Pull[], signal?: AbortSignal): Promise<ReadyReceipt[]> {
      const pullNums = new Set(pulls.map(p => String(p.number)));
      const tree = typeof api.notesTree === 'function' ? api.notesTree(remoteSha) : null;
      if (tree && tree.size <= 400) {
        reader.notesScope = 'all-heads';
        const entries = [...tree.entries()].map(([targetOid, blobSha]) => ({ targetOid, blobSha }));
        return parseAllEntries(await api.noteBlobsByOidAsync(entries, signal), repoKeys, pullNums);
      }
      reader.notesScope = 'candidate-heads';
      const candidateKeys = buildCandidateKeys(repoKeys, pulls);
      await prefetchAsync(candidateKeys, signal);
      const out: ReadyReceipt[] = [];
      for (const k of candidateKeys) {
        const rec = read<ReadyReceipt>(k);
        if (isValidReadyNote(rec, repoKeys, noteBlobSha(k))) out.push(rec);
      }
      return out;
    },
  };
  return reader;
}

const emptyReader = (ok: boolean, mode: 'empty' | 'unavailable', remoteSha: string | null): NotesReader => ({
  ok,
  mode,
  remoteSha,
  matchedRef: null,
  prefetch() {},
  async prefetchAsync() {},
  read: () => null,
  listReady: () => [],
});

export function resolveNotesSource(api: GitHub, localRepo: boolean, needed: boolean): NotesReader {
  if (!needed) return emptyReader(true, 'empty', null);
  if (localRepo) {
    const out = git('ls-remote', 'origin', NOTES_REF);
    if (out !== null) {
      const remoteSha = out ? out.split('\n').map(l => l.split('\t')).find(([, name]) => name === NOTES_REF)?.[0] ?? '' : '';
      if (remoteSha && !sha(remoteSha)) return emptyReader(false, 'unavailable', null);
      if (!remoteSha) return emptyReader(true, 'empty', '');
      const localOrigin = git('rev-parse', '--verify', '--quiet', NOTES_REMOTE_REF) ?? '';
      if (localOrigin === remoteSha) return makeLocalReader(remoteSha, NOTES_REMOTE_REF);
      const localNotes = git('rev-parse', '--verify', '--quiet', NOTES_REF) ?? '';
      if (localNotes === remoteSha) return makeLocalReader(remoteSha, NOTES_REF);
      const ghRef = api.notesRef(NOTES_REF);
      if (ghRef?.exists && sha(ghRef.oid) && ghRef.oid === remoteSha) return makeGithubReader(api, ghRef.oid);
      return emptyReader(false, 'unavailable', remoteSha);
    }
  }
  const ghRef = api.notesRef(NOTES_REF);
  if (!ghRef) return emptyReader(false, 'unavailable', null);
  if (!ghRef.exists || !ghRef.oid) return emptyReader(true, 'empty', '');
  return makeGithubReader(api, ghRef.oid);
}

const CLOCK_SKEW_MS = 60_000;
const isoMs = (s?: string) => s && /^\d{4}-\d\d-\d\dT.*(?:Z|[+-]\d\d:\d\d)$/.test(s) ? Date.parse(s) : NaN;

function recordsToHandoffEvents(
  records: readonly ReadyReceipt[],
  target: { repo: string; base: string },
  pulls: readonly Pull[],
  now: number,
): Evidence[] {
  const byPr = new Map(pulls.map(p => [String(p.number), p]));
  const seen = new Set<string>();
  const events: Evidence[] = [];
  for (const rec of records) {
    const pull = byPr.get(rec.pr);
    if (!pull) continue;
    const atMs = isoMs(rec.ready_at);
    const createdMs = isoMs(pull.createdAt);
    if (!Number.isFinite(atMs) || !Number.isFinite(createdMs) || atMs < createdMs || atMs > now + CLOCK_SKEW_MS) continue;
    const id = `ready-note:${rec.head.slice(0, 12)}`;
    const key = `${rec.pr}:${id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    events.push({
      repo: target.repo,
      base: target.base,
      pr: pull.number,
      id,
      sha: rec.head,
      at: rec.ready_at,
      kind: 'handoff',
    });
  }
  return events;
}

export function readyHandoffEvents(
  notes: NotesReader,
  repoKeys: readonly string[],
  target: { repo: string; base: string },
  pulls: readonly Pull[],
  now: number,
): Evidence[] {
  if (!notes.ok || !notes.remoteSha) return [];
  return recordsToHandoffEvents(notes.listReady(repoKeys, pulls), target, pulls, now);
}

export async function readyHandoffEventsAsync(
  notes: NotesReader,
  repoKeys: readonly string[],
  target: { repo: string; base: string },
  pulls: readonly Pull[],
  now: number,
  signal?: AbortSignal,
): Promise<Evidence[]> {
  if (!notes.ok || !notes.remoteSha) return [];
  const records = notes.listReadyAsync ? await notes.listReadyAsync(repoKeys, pulls, signal) : notes.listReady(repoKeys, pulls);
  return recordsToHandoffEvents(records, target, pulls, now);
}
