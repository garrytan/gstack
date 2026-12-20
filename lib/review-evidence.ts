import { createHash } from 'node:crypto';
import { spawnSync } from './spawn-sync';
import { closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { deriveReviewStatus, isCriticalFinding, isOpenByAction, isOpenFinding, readJsonl } from './headless-artifacts';
import { branchKey } from './approval-record';
import { ledgerBlockers, mayBeUnavailable, readerKey, readLedger, verify as verifyReviewLedger } from './review-ledger';
import { resultLine, type ResultCodeName } from './result-codes';
import { recordFinishProof } from './review-finish-proof';
import { validateShipRow } from './review-eligibility';
import { extractPassNumber, isWellFormedBareLedgerId, parsePassQualifiedLedgerId } from './review-ledger-id';
import { isVerifiedOutsideDeferred, prOutsideDiffChecker } from './review-outside-defer';
import { isAuthoritativeForChannel, isLabOriginatedRecord, isLabSession, PROVENANCE_SPOOF_KEYS, stampToolProvenance } from './lab-provenance';
import { readRunRecord, thisRunOwner } from './ship-run-record';

export { isVerifiedOutsideDeferred, prOutsideDiffChecker };

const EDGE_CASE_AUDIT_SKILLS = new Set(['adversarial-review', 'edge-case-audit']);
const DIFF_REVIEWS = new Set(['review', 'review-fix-check', 'adversarial-review', 'edge-case-audit', 'codex-review', 'design-review-lite', 'ship']);
const isEdgeCaseAuditSkill = (skill: unknown): boolean => typeof skill === 'string' && EDGE_CASE_AUDIT_SKILLS.has(skill);
const sameReviewSkill = (a: unknown, b: unknown): boolean => (typeof a === 'string' && a === b) || (isEdgeCaseAuditSkill(a) && isEdgeCaseAuditSkill(b));
const SHARED_LIBS_COVERAGE_VERSION = 1;
const HASH = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

function record(value: unknown): value is Record<string, any> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function relativeSourcePath(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0 &&
    !/^[A-Za-z]:|[\\\x00-\x1f\x7f]/.test(value) &&
    value.split('/').every(part => part !== '' && part !== '.' && part !== '..' && part !== '.git');
}

function sha256(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

/** Structural identity only; the reviewer must establish authored-source provenance. */
export function sharedLibsFingerprint(input: unknown): string | undefined {
  if (!record(input) || !Array.isArray(input.evidence_paths) || input.evidence_paths.length === 0 ||
      !Array.from(input.evidence_paths).every(relativeSourcePath) || !record(input.helper_target)) return;
  const target = input.helper_target;
  if (!relativeSourcePath(target.path) || typeof target.symbol !== 'string' ||
      target.symbol.trim().length === 0 || /[\x00-\x1f\x7f]/.test(target.symbol)) return;
  // Default Array.sort compares UTF-16 code units; localeCompare would change the identity by locale.
  const paths = [...new Set(input.evidence_paths)].sort();
  return `shared-libs:${sha256(JSON.stringify(['shared-libs', 1, paths, target.path, target.symbol]))}`;
}

/**
 * Both prior snapshot_covered_paths and current covered_paths must be verified
 * ordinary source files whose raw bytes equal their blobs in the bound snapshot.
 * Exclude symlinks, submodules, ignored/outside files, index flags/sparse paths,
 * and Git filter/encoding transformations. This pure check does not inspect a repo.
 */
export function canReuseSharedLibsAdvisory(
  priorFinding: unknown, currentFinding: unknown, priorReview: unknown, currentSnapshot: unknown,
): boolean {
  if (!record(priorFinding) || !record(currentFinding) || !record(priorReview) || !record(currentSnapshot) ||
      priorFinding.advisory !== true || currentFinding.advisory !== true ||
      priorFinding.severity !== 'INFORMATIONAL' || currentFinding.severity !== 'INFORMATIONAL' ||
      priorFinding.action !== 'skipped') return false;
  const identity = sharedLibsFingerprint(currentFinding);
  if (!identity || sharedLibsFingerprint(priorFinding) !== identity || priorFinding.fingerprint !== identity ||
      (currentFinding.fingerprint !== undefined && currentFinding.fingerprint !== identity)) return false;

  const binding = priorReview.review_binding;
  if (priorReview.skill !== 'review' || priorReview.completed !== true || priorReview.converged !== true ||
      !record(binding) || binding.state !== 'verified' || typeof currentSnapshot.wtree !== 'string' ||
      !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(currentSnapshot.wtree) ||
      priorReview.wtree !== currentSnapshot.wtree || binding.start_wtree !== currentSnapshot.wtree ||
      binding.end_wtree !== currentSnapshot.wtree || typeof currentSnapshot.branch_id !== 'string' ||
      !/^[0-9a-f]{64}$/.test(currentSnapshot.branch_id) || binding.branch_id !== currentSnapshot.branch_id ||
      !Array.isArray(priorFinding.snapshot_covered_paths) ||
      !Array.from(priorFinding.snapshot_covered_paths).every(relativeSourcePath) ||
      !Array.isArray(currentSnapshot.covered_paths) || !Array.from(currentSnapshot.covered_paths).every(relativeSourcePath)) return false;
  const priorCovered = new Set(priorFinding.snapshot_covered_paths);
  const covered = new Set(currentSnapshot.covered_paths);
  return currentFinding.evidence_paths.every((path: string) => priorCovered.has(path) && covered.has(path));
}

export function sharedLibsSnapshotCoverage(repo: string, wtree: string, paths: unknown, env = process.env): string[] {
  if (!repo || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(wtree) || !Array.isArray(paths) ||
      !Array.from(paths).every(relativeSourcePath)) return [];
  const git = (...args: string[]) => {
    const result = spawnSync('git', ['--no-replace-objects', '-c', 'core.fsmonitor=false',
      '-c', 'core.untrackedCache=false', ...args], {
      cwd: repo, env: { ...env, GIT_OPTIONAL_LOCKS: '0', GIT_LITERAL_PATHSPECS: '1', GIT_NO_LAZY_FETCH: '1' },
      timeout: 10_000, maxBuffer: 64 * 1024 * 1024,
    });
    if (result.status !== 0 || result.error) throw new Error('Git snapshot inspection failed');
    return result.stdout;
  };
  try {
    const config = new Map(git('config', '--list', '-z').toString().split('\0').filter(Boolean).map(item => {
      const split = item.indexOf('\n');
      return split < 0 ? [item.toLowerCase(), 'true'] as const
        : [item.slice(0, split).toLowerCase(), item.slice(split + 1)] as const;
    }));
    if (config.has('core.autocrlf') && config.get('core.autocrlf')?.toLowerCase() !== 'false') return [];
    if ([...config.keys()].some(key => key === 'extensions.partialclone' || /^remote\..*\.promisor$/.test(key))) return [];
    if (git('cat-file', '-t', wtree).toString().trim() !== 'tree') return [];
  } catch { return []; }

  return [...new Set(paths as string[])].filter(path => {
    let fd: number | undefined;
    try {
      let absolute = repo;
      for (const component of path.split('/')) {
        absolute = join(absolute, component);
        const stat = lstatSync(absolute);
        if (stat.isSymbolicLink() || (!stat.isDirectory() && absolute !== join(repo, path))) return false;
      }
      const before = lstatSync(absolute);
      if (!before.isFile()) return false;
      const ignored = spawnSync('git', ['-c', 'core.fsmonitor=false', 'check-ignore', '--no-index', '-q', '--', path], {
        cwd: repo, env: { ...env, GIT_OPTIONAL_LOCKS: '0', GIT_LITERAL_PATHSPECS: '0' }, timeout: 10_000,
      });
      if (ignored.status !== 1 || ignored.error) return false;
      const tracked = git('ls-files', '-v', '-z', '--', path).toString();
      if (tracked ? tracked !== `H ${path}\0`
        : git('ls-files', '--others', '--exclude-standard', '-z', '--', path).toString() !== `${path}\0`) return false;
      if (tracked) {
        const stage = git('ls-files', '--stage', '--sparse', '-z', '--', path).toString();
        if (!/^(?:100644|100755) [0-9a-f]+ 0\t/.test(stage) || stage.split('\0').filter(Boolean).length !== 1) return false;
      }
      const names = ['filter', 'working-tree-encoding', 'ident', 'text', 'eol', 'crlf'];
      const attrs = git('check-attr', '-z', ...names, '--', path).toString().split('\0');
      if (attrs.length !== names.length * 3 + 1) return false;
      for (let i = 0; i < names.length; i++) {
        if (attrs[i * 3] !== path || attrs[i * 3 + 1] !== names[i] ||
            !['unspecified', 'unset'].includes(attrs[i * 3 + 2])) return false;
      }
      const entry = git('ls-tree', '-z', wtree, '--', path).toString();
      const match = /^(100644|100755) blob ([0-9a-f]+)\t([^\0]+)\0$/.exec(entry);
      if (!match || match[3] !== path) return false;
      if (process.platform !== 'win32' && (Boolean(before.mode & 0o111) !== (match[1] === '100755'))) return false;
      fd = openSync(absolute, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      const bytes = readFileSync(fd);
      const after = fstatSync(fd);
      if ((['dev', 'ino', 'mode', 'size', 'mtimeMs', 'ctimeMs'] as const).some(key => before[key] !== after[key])) return false;
      return bytes.equals(git('cat-file', 'blob', match[2]));
    } catch { return false; }
    finally { if (fd !== undefined) closeSync(fd); }
  });
}

export function checkSharedLibsReuse(finding: unknown, token: string, env = process.env): Record<string, any> {
  const fingerprint = sharedLibsFingerprint(finding);
  const result: Record<string, any> = { reusable: false, fingerprint };
  if (!fingerprint || !record(finding) || !/^[0-9a-f-]{36}$/.test(token) ||
      !env.GSTACK_REVIEW_REPO || !env.GSTACK_REVIEW_BRANCH || !env.GSTACK_STAMP_WTREE ||
      !env.GSTACK_REVIEW_DIR || !env.GSTACK_REVIEW_LOG) return result;
  try {
    const start = JSON.parse(readFileSync(join(env.GSTACK_REVIEW_DIR, '.review-starts', `${token}.json`), 'utf8'));
    result.review_start = start;
    if (!isAuthoritativeForChannel(start, env) || start.skill !== 'review' || start.repo !== env.GSTACK_REVIEW_REPO ||
        start.branch !== env.GSTACK_REVIEW_BRANCH || start.wtree !== env.GSTACK_STAMP_WTREE) return result;
    const snapshot = {
      wtree: start.wtree, branch_id: sha256(start.branch),
      covered_paths: sharedLibsSnapshotCoverage(start.repo, start.wtree, finding.evidence_paths, env),
    };
    result.snapshot = snapshot;
    const rows = readFileSync(env.GSTACK_REVIEW_LOG, 'utf8').split('\n').filter(Boolean);
    for (const row of rows.reverse()) {
      let prior;
      try { prior = JSON.parse(row); } catch { continue; }
      if (!record(prior) || !isAuthoritativeForChannel(prior, env) || prior.shared_libs_coverage_version !== SHARED_LIBS_COVERAGE_VERSION ||
          !Array.isArray(prior.findings)) continue;
      if (prior.findings.some(value => canReuseSharedLibsAdvisory(value, finding, prior, snapshot))) {
        result.reusable = true;
        return result;
      }
    }
  } catch { return result; }
  return result;
}

/**
 * #3339: a fix-range repeat reviews only what changed since the latest pass of
 * the same skill, and only when that pass completed and made fixes on this
 * branch, no Step 11 review followed it, and the content it started from is
 * exactly its commit's tree. That commit, held in the review log rather than
 * the working tree, is the base; it must still be an ancestor of HEAD, so
 * `git diff <base>` holds every fix. Anything else needs a full pass.
 */
function fixRangeBase(skill: string, env: NodeJS.ProcessEnv): string {
  const refuse = (reason: string): never => {
    throw new Error(`gstack-review-log: fix-range refused: ${reason}; run a full pass (gstack-review-log --start ${skill})`);
  };
  let rows: Record<string, any>[] = [];
  try {
    rows = readFileSync(env.GSTACK_REVIEW_LOG!, 'utf8').split('\n').filter(Boolean).flatMap(line => {
      try { const row = JSON.parse(line); return record(row) && isAuthoritativeForChannel(row, env) ? [row] : []; } catch { return []; }
    });
  } catch {}
  const at = rows.findLastIndex(row => sameReviewSkill(row.skill, skill));
  if (at < 0) refuse('no earlier pass on this branch');
  if (rows.slice(at + 1).some(row => isEdgeCaseAuditSkill(row.skill) || row.skill === 'codex-review')) refuse('a Step 11 review followed the latest pass');
  const prior = rows[at]!, binding = prior.review_binding;
  if (prior.completed !== true) refuse('the latest pass did not complete');
  if (prior.converged !== false) refuse('the latest pass made no fixes');
  if (!record(binding) || (binding.state !== 'changed' && binding.state !== 'incomplete') || typeof binding.start_wtree !== 'string') refuse('the latest pass has no captured start');
  if (binding.branch_id !== sha256(env.GSTACK_REVIEW_BRANCH ?? '')) refuse('the latest pass is from another branch');
  const base = prior.commit_full;
  const git = (...args: string[]) => spawnSync('git', args, { cwd: env.GSTACK_REVIEW_REPO, encoding: 'utf8', timeout: 10_000 });
  if (typeof base !== 'string' || !HASH.test(base) || git('cat-file', '-e', `${base}^{commit}`).status !== 0) refuse('the latest pass has no resolvable commit');
  if (git('rev-parse', `${base}^{tree}`).stdout.trim() !== binding.start_wtree) refuse('the latest pass started from uncommitted content, so no commit marks what it read');
  if (git('merge-base', '--is-ancestor', base, 'HEAD').status !== 0) refuse(`${base} is not an ancestor of HEAD`);
  return base;
}

export function captureReviewStart(skill: string, env = process.env, fixRange = false): string {
  if (!DIFF_REVIEWS.has(skill) || !env.GSTACK_STAMP_WTREE || !env.GSTACK_REVIEW_REPO) {
    throw new Error('cannot capture a diff review without a working-tree fingerprint');
  }
  const fixBase = fixRange ? fixRangeBase(skill, env) : undefined;
  const dir = join(env.GSTACK_REVIEW_DIR!, '.review-starts');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const token = crypto.randomUUID();
  const rawHead = typeof env.GSTACK_STAMP_COMMIT_FULL === 'string' ? env.GSTACK_STAMP_COMMIT_FULL.trim().toLowerCase() : '';
  const rawTree = typeof env.GSTACK_STAMP_TREE === 'string' ? env.GSTACK_STAMP_TREE.trim().toLowerCase() : '';
  writeFileSync(join(dir, `${token}.json`), JSON.stringify({
    skill, repo: env.GSTACK_REVIEW_REPO, branch: env.GSTACK_REVIEW_BRANCH,
    ...(HASH.test(rawHead) ? { head: rawHead } : {}),
    ...(HASH.test(rawTree) ? { tree: rawTree } : {}),
    wtree: env.GSTACK_STAMP_WTREE, started_at: new Date().toISOString(), ...(o => (o ? { owner: o } : {}))(thisRunOwner()),
    ...(fixBase ? { scope: 'fix-range', fix_base: fixBase } : {}),
    ...stampToolProvenance(env),
  }), { mode: 0o600, flag: 'wx' });
  return fixBase ? `${token}\nFIX_BASE=${fixBase}` : token;
}

const GATE_ACTIONS = new Set(['kept', 'restored', 'open']);

/**
 * Gate findings (any finding carrying a `gate` tag) are stamped by the logger,
 * never by the caller: `actor` comes from gstack-session-kind through
 * GSTACK_STAMP_SESSION_KIND, and a session no human is watching cannot record
 * a disposition, so its gate findings are forced to `action: "open"`. Only
 * `interactive` keeps the caller's `kept`/`restored`/`open`; an action outside
 * that set is a malformed disposition and also becomes `open`.
 */
export function stampGateFindings(findings: unknown, sessionKind: string | undefined): void {
  if (!Array.isArray(findings)) return;
  const actor = sessionKind === 'spawned' || sessionKind === 'headless' || sessionKind === 'unattended' ? sessionKind : 'interactive';
  for (const finding of findings) {
    if (!record(finding) || typeof finding.gate !== 'string' || finding.gate.length === 0) continue;
    finding.actor = actor;
    if (actor !== 'interactive' || !GATE_ACTIONS.has(finding.action)) finding.action = 'open';
    if (finding.action === 'open') delete finding.reason;
  }
}

/** A rejected row: `code` is the result code the wrapper prints; nothing was written. */
export class ReviewLogError extends Error {
  constructor(public code: ResultCodeName, message: string, public contradiction = false) { super(message); }
}

const DERIVED_KEYS = ['status', 'unresolved', 'issues_found', 'critical_gaps'] as const;

/**
 * Every finding carrying `ledger_id` must use a pass-qualified `<pass dir>/<merged id>`
 * identity (e.g. `p1/specialist-batched#1`, `p2/outside-voice#1`, `fc/fix-check#1`).
 * Bare ids restart per pass directory and collide across passes.
 */
export function validateFindingLedgerIds(findings: unknown, rec?: { skill?: unknown; pass?: unknown }): void {
  if (!Array.isArray(findings)) return;
  const invalid: string[] = [];
  let bare: string | undefined;
  for (const f of findings) {
    if (!record(f) || f.ledger_id === undefined || f.ledger_id === null) continue;
    if (typeof f.ledger_id !== 'string') {
      invalid.push(JSON.stringify(f.ledger_id));
      continue;
    }
    if (!parsePassQualifiedLedgerId(f.ledger_id)) {
      invalid.push(f.ledger_id === '' ? '""' : f.ledger_id);
      if (isWellFormedBareLedgerId(f.ledger_id)) bare ??= f.ledger_id;
    }
  }
  if (!invalid.length) return;
  const rawPass = typeof rec?.pass === 'number' ? rec.pass : typeof rec?.pass === 'string' && /^\d+$/.test(rec.pass) ? Number(rec.pass) : NaN;
  const examplePrefix = rec?.skill === 'review-fix-check'
    ? 'fc'
    : Number.isInteger(rawPass) && rawPass > 0
      ? `p${rawPass}`
      : 'p1';
  const sample = `${examplePrefix}/${bare ?? 'outside-voice#1'}`;
  const shown = invalid.slice(0, 5).join(', ') + (invalid.length > 5 ? ` (+${invalid.length - 5} more)` : '');
  throw new Error(
    `review-log: finding ledger_id must be pass-qualified (<pass dir>/<merged id>, e.g. "${sample}"), got ${shown}; prefix each ledger_id with its pass directory (p1/, p2/, p3/, fc/, etc.) so later passes cannot collide, and leave ledger_id off a finding no dispatched reader raised`,
  );
}

/**
 * B7: derive status/unresolved/issues_found/critical_gaps from a findings file
 * (lib/headless-artifacts.ts `findings` rows or review findings with
 * severity + disposition/action). A claimed value that disagrees rejects the
 * row with REVIEW_STATUS_MISMATCH; the file is the record, never the claim.
 */
function deriveWithRows(rec: Record<string, any>, findingsPath: string, sessionKind?: string): { rec: Record<string, any>; rows: Record<string, any>[] } {
  let rawBuf: Buffer;
  try {
    const st = lstatSync(findingsPath);
    if (st.isSymbolicLink() || !st.isFile()) {
      throw new ReviewLogError('ARTIFACT_SCHEMA', resultLine('review-log', 'ARTIFACT_SCHEMA', `${findingsPath}: findings file must be a regular non-symlink file`));
    }
    rawBuf = readFileSync(findingsPath);
  } catch (e: any) {
    if (e instanceof ReviewLogError) throw e;
    throw new ReviewLogError('ARTIFACT_MISSING', resultLine('review-log', 'ARTIFACT_MISSING', `${findingsPath}: ${e.message}`));
  }
  const rows: Record<string, any>[] = [];
  const lines = rawBuf.toString('utf8').split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!.trim();
    if (!line) continue;
    let obj: unknown;
    try { obj = JSON.parse(line); }
    catch (e: any) { throw new ReviewLogError('ARTIFACT_MALFORMED_JSONL', resultLine('review-log', 'ARTIFACT_MALFORMED_JSONL', `${findingsPath}: line ${i + 1}: ${e.message}`)); }
    if (!record(obj)) throw new ReviewLogError('ARTIFACT_MALFORMED_JSONL', resultLine('review-log', 'ARTIFACT_MALFORMED_JSONL', `${findingsPath}: line ${i + 1}: expected JSON object`));
    rows.push(obj);
  }
  validateFindingLedgerIds(rows, rec);
  stampGateFindings(rows, sessionKind);
  const derived = deriveReviewStatus(rows);
  const mismatches = DERIVED_KEYS.filter(key => rec[key] !== undefined && rec[key] !== derived[key])
    .map(key => `claimed ${key} ${JSON.stringify(rec[key])}, findings file has ${JSON.stringify(derived[key])}`);
  if (mismatches.length) {
    throw new ReviewLogError('REVIEW_STATUS_MISMATCH', `review-log: status mismatch: ${mismatches.join('; ')} (${derived.findings_open} open of ${derived.findings_total}) (REVIEW_STATUS_MISMATCH)`);
  }
  const findingsSha = createHash('sha256').update(rawBuf).digest('hex');
  const effectiveActor = sessionKind === 'spawned' || sessionKind === 'headless' || sessionKind === 'unattended' ? sessionKind : 'interactive';
  const hasInteractiveGate = effectiveActor === 'interactive' && rows.some(r => record(r) && typeof r.gate === 'string' && r.gate.length > 0 && (r.action === 'kept' || r.action === 'restored'));
  const { findings_session_kind: _dropSessionKind, ...cleanRec } = rec;
  if (Array.isArray(cleanRec.findings) && cleanRec.findings.length === 0) delete cleanRec.findings;
  return {
    rec: { ...cleanRec, ...derived, status_source: 'derived', findings_file: resolve(findingsPath), findings_sha256: findingsSha, ...(hasInteractiveGate ? { findings_session_kind: 'interactive' } : {}) },
    rows,
  };
}

export function deriveFromFindings(rec: Record<string, any>, findingsPath: string, sessionKind?: string): Record<string, any> {
  return deriveWithRows(rec, findingsPath, sessionKind).rec;
}

/** True when `token` names an existing .review-starts file belonging to the opposite channel (lab vs stable). */
export function isCrossChannelReviewToken(token: string | undefined, env: NodeJS.ProcessEnv = process.env): boolean {
  const startsDir = env.GSTACK_REVIEW_STARTS_DIR || (env.GSTACK_REVIEW_DIR ? join(env.GSTACK_REVIEW_DIR, '.review-starts') : '');
  if (!token || !startsDir) return false;
  if (!/^[0-9a-f-]{36}$/.test(token)) return false;
  try {
    const parsed = JSON.parse(readFileSync(join(startsDir, `${token}.json`), 'utf8'));
    return isLabOriginatedRecord(parsed) !== isLabSession(env);
  } catch {
    return false;
  }
}

export interface DispatchArtifactOptions {
  manifestPath?: string;
  passDir?: string;
  ledgerPath?: string;
}

const VALID_SHIP_SCOPES = new Set(['frozen', 'diff-plus-blocking', 'all']);
const PASS_ID_RE = /^[a-z0-9][a-z0-9._-]*$/i;
const TREE_HEX_RE = /^[0-9a-f]{40,64}$/i;

function normTreeSha(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const sha = raw.trim().split(/\s+/)[0] ?? '';
  return TREE_HEX_RE.test(sha) ? sha.toLowerCase() : null;
}

function readRegularFileJson(filePath: string, label: string): Record<string, any> {
  let st;
  try { st = lstatSync(filePath); } catch (e: any) {
    throw new ReviewLogError('ARTIFACT_MISSING', resultLine('review-log', 'ARTIFACT_MISSING', `${label} ${filePath}: ${e?.message ?? 'unreadable'}`));
  }
  if (!st.isFile() || st.isSymbolicLink()) {
    throw new ReviewLogError('ARTIFACT_PATH_ESCAPE', resultLine('review-log', 'ARTIFACT_PATH_ESCAPE', `${label} ${filePath}: must be a regular non-symlink file`), true);
  }
  let parsed: unknown;
  try { parsed = JSON.parse(readFileSync(filePath, 'utf8')); } catch (e: any) {
    throw new ReviewLogError('ARTIFACT_INVALID_JSON', resultLine('review-log', 'ARTIFACT_INVALID_JSON', `${label} ${filePath}: invalid JSON (${e?.message ?? 'parse error'})`), true);
  }
  if (!record(parsed)) {
    throw new ReviewLogError('ARTIFACT_SCHEMA', resultLine('review-log', 'ARTIFACT_SCHEMA', `${label} ${filePath}: expected a JSON object`), true);
  }
  return parsed;
}

function pathInsideDir(filePath: string, dirPath: string): boolean {
  try {
    const realDir = realpathSync(dirPath);
    const realFile = realpathSync(filePath);
    const rel = relative(realDir, realFile);
    return Boolean(rel) && !rel.startsWith('..') && !rel.startsWith('/') && !/^[A-Za-z]:/.test(rel);
  } catch {
    return false;
  }
}

function peekReviewStart(token: string, env: NodeJS.ProcessEnv): Record<string, any> | null {
  if (!/^[0-9a-f-]{36}$/.test(token) || !env.GSTACK_REVIEW_DIR) return null;
  const file = join(env.GSTACK_REVIEW_DIR, '.review-starts', `${token}.json`);
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    if (!record(parsed) || isLabOriginatedRecord(parsed) !== isLabSession(env)) return null;
    return parsed;
  } catch {
    return null;
  }
}

function discoverManifestFromBranchRounds(
  rec: Record<string, any>,
  token: string,
  start: Record<string, any> | null,
  env: NodeJS.ProcessEnv,
  hasManualPayload: boolean,
): { mfPath: string; boundByToken: boolean } | null {
  const reviewDir = env.GSTACK_REVIEW_DIR;
  const branch = (typeof start?.branch === 'string' && start.branch) || env.GSTACK_REVIEW_BRANCH || '';
  if (!reviewDir || !branch) return null;
  const roundsFile = join(reviewDir, 'review-rounds', `${branchKey(branch)}.json`);
  let parsed: any;
  try { parsed = JSON.parse(readFileSync(roundsFile, 'utf8')); } catch { return null; }
  const rounds: any[] = Array.isArray(parsed?.rounds) ? parsed.rounds : [];
  const voiceSlots: any[] = Array.isArray(parsed?.voice_slots) ? parsed.voice_slots : [];
  const candidates = [...rounds, ...voiceSlots];
  const inLab = isLabSession(env);
  const preTargetTree = normTreeSha(start?.wtree) ?? normTreeSha(env.GSTACK_STAMP_TREE);
  const loaded: Array<{ r: Record<string, any>; mfPath: string; mf: Record<string, any> }> = [];
  for (let i = candidates.length - 1; i >= 0; i -= 1) {
    const r = candidates[i];
    if (!record(r) || typeof r.out !== 'string' || !r.out) continue;
    if (isLabOriginatedRecord(r) !== inLab) continue;
    const mfPath = join(r.out, 'pass-manifest.json');
    let mfSt;
    try { mfSt = lstatSync(mfPath); } catch { continue; }
    if (mfSt.isSymbolicLink() || !mfSt.isFile()) {
      if (preTargetTree && normTreeSha(r.tree) === preTargetTree) {
        throw new ReviewLogError('ARTIFACT_PATH_ESCAPE', resultLine('review-log', 'ARTIFACT_PATH_ESCAPE', `pass-manifest ${mfPath}: must be a regular non-symlink file`), true);
      }
      continue;
    }
    let mf: any;
    try { mf = JSON.parse(readFileSync(mfPath, 'utf8')); } catch { continue; }
    if (!record(mf)) continue;
    const logStarts = record(mf.log_starts) ? Object.values(mf.log_starts) : [];
    if (token && logStarts.includes(token)) return { mfPath, boundByToken: true };
    loaded.push({ r, mfPath, mf });
  }
  const skillName = typeof rec.skill === 'string' && rec.skill.trim()
    ? rec.skill.trim()
    : (typeof start?.skill === 'string' && start.skill.trim() ? start.skill.trim() : undefined);
  const omittedShipMeta = rec.via === undefined && rec.pass === undefined && rec.review_scope === undefined && rec.completed === undefined && rec.converged === undefined;
  const checkoutDir = (typeof start?.repo === 'string' && start.repo.trim()) ? start.repo.trim() : process.cwd();
  const hasOpenShipRun = (() => {
    try {
      const rr = readRunRecord(checkoutDir, undefined, env);
      return rr.kind === 'record' && rr.record.state === 'open';
    } catch { return false; }
  })();
  const allowTreeFallback = rec.via === 'ship' || !hasManualPayload || (rec.via === undefined && omittedShipMeta && hasOpenShipRun);
  if (!allowTreeFallback) return null;
  const startWtree = normTreeSha(start?.wtree);
  const envTree = normTreeSha(env.GSTACK_STAMP_TREE);
  const targetTree = startWtree ?? envTree;
  if (!targetTree) return null;
  const wantsVoices = skillName !== undefined && skillName !== 'review' && skillName !== 'review-fix-check';
  const nonExecOut = new Set(['unavailable', 'disabled', 'skipped']);
  const rawSource = typeof rec.source === 'string' ? rec.source.trim().toLowerCase() : '';
  const rawStatus = typeof rec.status === 'string' ? rec.status.trim().toLowerCase() : '';
  const rawOutStatus = typeof rec.outside_status === 'string' ? rec.outside_status.trim().toLowerCase() : '';
  const isExplicitNative = rawSource === 'in-host' || rawSource === 'claude';
  const claimsOutside = skillName === 'codex-review'
    || (Boolean(rawOutStatus) && !nonExecOut.has(rawOutStatus))
    || (Boolean(rawSource) && !isExplicitNative && !nonExecOut.has(rawOutStatus) && !nonExecOut.has(rawStatus))
    || (Boolean(rec.outside_provider || rec.outside_model) && !nonExecOut.has(rawOutStatus));
  const wantsOutsideOnly = wantsVoices && (skillName === 'codex-review' || (Boolean(rawSource) && !isExplicitNative));
  const wantsNativeOnly = wantsVoices && isExplicitNative && !claimsOutside;
  const isOutR = (x: any) => String(x.role) === 'outside-voice' || mayBeUnavailable(String(x.reader));
  let fallback: { mfPath: string; boundByToken: false } | null = null;
  for (const { r, mfPath, mf } of loaded) {
    if (normTreeSha(r.tree) !== targetTree && normTreeSha(mf.bound_tree) !== targetTree) continue;
    const mfVoicesOnly = mf.voices_only === true;
    const active = Array.isArray(mf.readers) ? mf.readers.filter((x: any) => record(x) && !x.quarantined && !x.superseded_by && !x.prompt_file) : [];
    const reqReaders = active.filter((x: any) => wantsVoices ? x.stage === 'voices' : (x.stage !== 'voices' || x.state !== 'planned'));
    if (wantsVoices) {
      if (!mfVoicesOnly && !reqReaders.some((x: any) => x.state === 'collected')) continue;
    } else if (mfVoicesOnly) {
      continue;
    }
    if (reqReaders.length === 0 || !reqReaders.every((x: any) => x.state === 'collected')) continue;
    const classMatches = !wantsVoices
      || (wantsOutsideOnly ? reqReaders.some(isOutR) : (wantsNativeOnly ? reqReaders.some((x: any) => !isOutR(x)) : true));
    if (classMatches) return { mfPath, boundByToken: false };
    if (!fallback) fallback = { mfPath, boundByToken: false };
  }
  return fallback;
}

function deriveFromDispatchArtifacts(
  rec: Record<string, any>,
  token: string,
  env: NodeJS.ProcessEnv,
  derivedRows: Record<string, any>[] | undefined,
  opts: DispatchArtifactOptions,
  rawHasManualPayload?: boolean,
): Record<string, any> {
  const explicit = Boolean(opts.manifestPath || opts.passDir || opts.ledgerPath);
  const hasManualPayload = rawHasManualPayload ?? Object.keys(rec).some(k => k !== 'status_source');
  const isVoiceSkillHint = typeof rec.skill === 'string' && rec.skill.trim() !== '' && rec.skill.trim() !== 'review' && rec.skill.trim() !== 'review-fix-check';
  const completeManualVoice = isVoiceSkillHint && hasManualPayload && rec.status !== undefined && rec.completed !== undefined && rec.converged !== undefined;
  const needsMeta = rec.via === undefined || rec.pass === undefined || (!isVoiceSkillHint && rec.review_scope === undefined) || rec.completed === undefined || rec.converged === undefined || rec.skill === undefined;
  if (!explicit && (completeManualVoice || !needsMeta || !token || rec.completed === false || rec.status === 'stopped')) return rec;
  const start = peekReviewStart(token, env);
  let mfPath = opts.manifestPath
    ? resolve(opts.manifestPath)
    : opts.passDir
      ? join(resolve(opts.passDir), 'pass-manifest.json')
      : opts.ledgerPath
        ? join(dirname(resolve(opts.ledgerPath)), 'pass-manifest.json')
        : null;
  if (!mfPath) {
    const discovered = discoverManifestFromBranchRounds(rec, token, start, env, hasManualPayload);
    if (!discovered) return rec;
    mfPath = discovered.mfPath;
    if (hasManualPayload && !discovered.boundByToken) {
      try { return deriveFromVerifiedManifest(rec, token, env, derivedRows, mfPath, undefined); } catch (err) {
        if (err instanceof ReviewLogError && (err.code === 'REVIEW_STATUS_MISMATCH' || err.contradiction)) throw err;
        return rec;
      }
    }
  }
  return deriveFromVerifiedManifest(rec, token, env, derivedRows, mfPath, opts.ledgerPath);
}

function deriveFromVerifiedManifest(
  rec: Record<string, any>,
  token: string,
  env: NodeJS.ProcessEnv,
  derivedRows: Record<string, any>[] | undefined,
  mfPath: string,
  explicitLedgerPath: string | undefined,
): Record<string, any> {
  const start = peekReviewStart(token, env);
  const mf = readRegularFileJson(mfPath, 'pass-manifest');
  if (mf.version !== 1 || typeof mf.pass !== 'string' || !Array.isArray(mf.readers) || typeof mf.ledger !== 'string') {
    throw new ReviewLogError('ARTIFACT_SCHEMA', resultLine('review-log', 'ARTIFACT_SCHEMA', `pass-manifest ${mfPath}: missing version=1, pass, ledger, or readers`));
  }
  if (!isAuthoritativeForChannel(mf, env)) {
    throw new ReviewLogError('ARTIFACT_SCHEMA', resultLine('review-log', 'ARTIFACT_SCHEMA', `pass-manifest ${mfPath}: tool provenance channel does not match current session`), true);
  }
  const passRaw = mf.pass.trim();
  const hasVoicesSuffix = /(?:^|[-_])voices$/i.test(passRaw);
  const extractedPass = PASS_ID_RE.test(passRaw) ? extractPassNumber(passRaw) : null;
  if (extractedPass === null || (hasVoicesSuffix && mf.voices_only !== true)) {
    throw new ReviewLogError('ARTIFACT_SCHEMA', resultLine('review-log', 'ARTIFACT_SCHEMA', `pass-manifest ${mfPath}: pass ${JSON.stringify(mf.pass)} is not a valid pass id${mf.voices_only === true ? '' : ' (or uses -voices without voices_only=true)'}`));
  }
  const passNum = extractedPass;
  const canon = (p: string): string => { try { return realpathSync(p); } catch { return resolve(p); } };
  const outDir = resolve(dirname(mfPath));
  if (typeof mf.out === 'string' && mf.out.trim() && canon(resolve(mf.out)) !== canon(outDir)) {
    throw new ReviewLogError('ARTIFACT_SCHEMA', resultLine('review-log', 'ARTIFACT_SCHEMA', `pass-manifest ${mfPath}: mf.out (${mf.out}) does not match manifest directory ${outDir}`), true);
  }
  const mfLedgerFile = resolve(mf.ledger);
  const ledgerFile = explicitLedgerPath ? resolve(explicitLedgerPath) : mfLedgerFile;
  if (explicitLedgerPath && canon(ledgerFile) !== canon(mfLedgerFile)) {
    throw new ReviewLogError('ARTIFACT_SCHEMA', resultLine('review-log', 'ARTIFACT_SCHEMA', `review-ledger ${ledgerFile}: does not match manifest ledger ${mfLedgerFile}`));
  }
  let ledgerStat;
  try { ledgerStat = lstatSync(ledgerFile); } catch (e: any) {
    throw new ReviewLogError('ARTIFACT_MISSING', resultLine('review-log', 'ARTIFACT_MISSING', `review-ledger ${ledgerFile}: ${e?.message ?? 'missing'}`));
  }
  if (!ledgerStat.isFile() || ledgerStat.isSymbolicLink() || !pathInsideDir(ledgerFile, outDir)) {
    throw new ReviewLogError('ARTIFACT_SCHEMA', resultLine('review-log', 'ARTIFACT_SCHEMA', `review-ledger ${ledgerFile}: must be a regular non-symlink file inside ${outDir}`), true);
  }
  const verified = verifyReviewLedger(ledgerFile);
  const hasActiveBriefFailure = verified.rows.some(r => r.kind === 'BRIEF' && (r.status === 'CANCELLED' || (r.status === 'UNAVAILABLE' && !mayBeUnavailable(r.reader))));
  if (!verified.clean || verified.briefs === 0 || verified.blocked.length > 0 || hasActiveBriefFailure) {
    const badRows = verified.rows.filter(r => !['MATCH', 'SUPERSEDED', 'OK'].includes(r.status)).map(r => `${r.reader}:${r.status}`);
    throw new ReviewLogError('ARTIFACT_SCHEMA', resultLine('review-log', 'ARTIFACT_SCHEMA', `dispatch ledger ${ledgerFile} is incomplete or tampered (${badRows.join(', ') || `briefs=${verified.briefs}`})`), true);
  }
  const events = readLedger(ledgerFile);
  const latestRendered = new Map<string, Record<string, any>>();
  for (const e of events) if (e.event === 'rendered' && typeof e.reader === 'string') latestRendered.set(e.reader, e);
  const skillName = typeof rec.skill === 'string' && rec.skill.trim() ? rec.skill.trim() : (typeof start?.skill === 'string' && start.skill.trim() ? start.skill.trim() : 'review');
  if (!DIFF_REVIEWS.has(skillName) || skillName === 'ship') {
    throw new ReviewLogError('ARTIFACT_SCHEMA', resultLine('review-log', 'ARTIFACT_SCHEMA', `pass-manifest ${mfPath}: unsupported review skill ${JSON.stringify(skillName)}`), true);
  }
  const isVoicesSkill = skillName !== 'review' && skillName !== 'review-fix-check';
  if (!isVoicesSkill && mf.voices_only === true) {
    throw new ReviewLogError('ARTIFACT_SCHEMA', resultLine('review-log', 'ARTIFACT_SCHEMA', `pass-manifest ${mfPath}: voices_only manifest cannot certify ${skillName} row`));
  }
  const expectedTree = normTreeSha(start?.wtree) ?? normTreeSha(env.GSTACK_STAMP_TREE);
  const activeReaders = (mf.readers as any[]).filter(r => record(r) && !r.quarantined && !r.superseded_by && !r.prompt_file);
  const isOutsideReader = (r: any): boolean => String(r.role) === 'outside-voice' || mayBeUnavailable(String(r.reader));
  const nonExecOut = new Set(['unavailable', 'disabled', 'skipped']);
  const rawSource = typeof rec.source === 'string' ? rec.source.trim().toLowerCase() : '';
  const rawStatus = typeof rec.status === 'string' ? rec.status.trim().toLowerCase() : '';
  const rawOutStatus = typeof rec.outside_status === 'string' ? rec.outside_status.trim().toLowerCase() : '';
  const isExplicitNative = rawSource === 'in-host' || rawSource === 'claude';
  const claimsCompletedOutside = skillName === 'codex-review'
    || (Boolean(rawOutStatus) && !nonExecOut.has(rawOutStatus))
    || (Boolean(rawSource) && !isExplicitNative && !nonExecOut.has(rawOutStatus) && !nonExecOut.has(rawStatus))
    || (Boolean(rec.outside_provider || rec.outside_model) && !nonExecOut.has(rawOutStatus));
  const isOutsideOnlyRow = isVoicesSkill && (skillName === 'codex-review' || (Boolean(rawSource) && !isExplicitNative));
  const isNativeOnlyRow = isVoicesSkill && isExplicitNative && !claimsCompletedOutside;
  const allVoiceReaders = activeReaders.filter(r => r.stage === 'voices');
  const requiredReaders = isVoicesSkill
    ? (isOutsideOnlyRow
      ? allVoiceReaders.filter(isOutsideReader)
      : (isNativeOnlyRow ? allVoiceReaders.filter(r => !isOutsideReader(r)) : allVoiceReaders))
    : activeReaders.filter(r => r.stage !== 'voices' || r.state !== 'planned');
  if (requiredReaders.length === 0) {
    const why = isOutsideOnlyRow ? 'no matched outside-voice reader' : (isNativeOnlyRow ? `no matched native reader for ${skillName}` : `no active readers for ${skillName}`);
    throw new ReviewLogError('ARTIFACT_SCHEMA', resultLine('review-log', 'ARTIFACT_SCHEMA', `pass-manifest ${mfPath}: ${why}`), true);
  }
  const normBriefReader = (name: string) => name.replace(/@\d+$/, '');
  const latestBriefStatus = new Map<string, string>();
  for (const row of verified.rows) {
    if (row.kind === 'BRIEF') latestBriefStatus.set(normBriefReader(row.reader), row.status);
  }
  const briefStatusOf = (r: any): string | undefined => {
    const rKey = typeof r.role === 'string' && r.role
      ? readerKey(r.role, typeof r.name === 'string' ? r.name : undefined, record(r.slice) && typeof r.slice.index === 'number' && typeof r.slice.total === 'number' ? { index: r.slice.index, total: r.slice.total } : undefined)
      : String(r.reader).replace(/#[1-9]\d*$/, '');
    return latestBriefStatus.get(String(r.reader)) ?? latestBriefStatus.get(rKey);
  };
  const matchedRequired = requiredReaders.filter(r => briefStatusOf(r) === 'MATCH');
  const missingOutsideReaders = requiredReaders.filter(r => isOutsideReader(r) && briefStatusOf(r) === 'UNAVAILABLE');
  if (matchedRequired.length === 0) {
    throw new ReviewLogError('ARTIFACT_SCHEMA', resultLine('review-log', 'ARTIFACT_SCHEMA', `dispatch ledger ${ledgerFile} has zero matched required readers (${missingOutsideReaders.map(r => `${String(r.reader)}:UNAVAILABLE`).join(', ') || 'none matched'}); cannot certify ${skillName}`), true);
  }
  if (!isOutsideOnlyRow && (skillName === 'adversarial-review' || skillName === 'edge-case-audit')
    && !(claimsCompletedOutside && !isExplicitNative && allVoiceReaders.every(isOutsideReader))
    && !matchedRequired.some(r => !isOutsideReader(r))) {
    throw new ReviewLogError('ARTIFACT_SCHEMA', resultLine('review-log', 'ARTIFACT_SCHEMA', `dispatch ledger ${ledgerFile} has no matched native reader for ${skillName}`), true);
  }
  if (claimsCompletedOutside && (missingOutsideReaders.length > 0 || !matchedRequired.some(isOutsideReader))) {
    const why = missingOutsideReaders.length > 0 ? `outside-voice:UNAVAILABLE (${missingOutsideReaders.map(r => String(r.reader)).join(', ')})` : 'no matched outside-voice reader';
    throw new ReviewLogError('ARTIFACT_SCHEMA', resultLine('review-log', 'ARTIFACT_SCHEMA', `dispatch ledger ${ledgerFile} has ${why}; cannot certify completed outside coverage for ${skillName}`), true);
  }
  let renderedTree: string | null = null;
  const requiredLedgerKeys = new Set<string>();
  for (const r of requiredReaders) {
    if (r.state !== 'collected') {
      throw new ReviewLogError('ARTIFACT_SCHEMA', resultLine('review-log', 'ARTIFACT_SCHEMA', `pass-manifest ${mfPath}: reader ${String(r.reader)} is ${String(r.state)} (incomplete)`), true);
    }
    const rKey = typeof r.role === 'string' && r.role
      ? readerKey(r.role, typeof r.name === 'string' ? r.name : undefined, record(r.slice) && typeof r.slice.index === 'number' && typeof r.slice.total === 'number' ? { index: r.slice.index, total: r.slice.total } : undefined)
      : String(r.reader).replace(/#[1-9]\d*$/, '');
    requiredLedgerKeys.add(rKey);
    requiredLedgerKeys.add(String(r.reader));
    const rend = latestRendered.get(String(r.reader)) ?? latestRendered.get(rKey);
    if (!rend || typeof r.sha256 !== 'string' || rend.sha256 !== r.sha256) {
      throw new ReviewLogError('ARTIFACT_SCHEMA', resultLine('review-log', 'ARTIFACT_SCHEMA', `pass-manifest ${mfPath}: reader ${String(r.reader)} sha256 disagrees with verified ledger`), true);
    }
    const rTree = normTreeSha(rend.tree) ?? normTreeSha(r.tree);
    if (!renderedTree && rTree) renderedTree = rTree;
    if (expectedTree && (!rTree || rTree !== expectedTree)) {
      throw new ReviewLogError('ARTIFACT_SCHEMA', resultLine('review-log', 'ARTIFACT_SCHEMA', `pass-manifest ${mfPath}: reader ${String(r.reader)} tree ${rTree ? rTree.slice(0, 12) : 'missing'} does not match checkout ${expectedTree.slice(0, 12)}`), true);
    }
  }
  const mergedFile = typeof mf.merged === 'string' && mf.merged.trim() ? resolve(mf.merged) : join(outDir, 'merged.jsonl');
  let mergedHasLines = false;
  let mStat: ReturnType<typeof lstatSync> | null = null;
  try { mStat = lstatSync(mergedFile); } catch (e: any) {
    if (e?.code !== 'ENOENT') throw new ReviewLogError('ARTIFACT_SCHEMA', resultLine('review-log', 'ARTIFACT_SCHEMA', `merged findings ${mergedFile}: unreadable (${e?.code ?? e?.message})`), true);
  }
  if (mStat) {
    if (!mStat.isFile() || mStat.isSymbolicLink() || !pathInsideDir(mergedFile, outDir)) {
      throw new ReviewLogError('ARTIFACT_SCHEMA', resultLine('review-log', 'ARTIFACT_SCHEMA', `merged findings ${mergedFile}: must be a regular non-symlink file inside ${outDir}`), true);
    }
    const mergedRaw = readFileSync(mergedFile, 'utf8').trim();
    if (mergedRaw.length > 0) {
      for (const line of mergedRaw.split('\n').filter(l => l.trim())) {
        let parsed: any;
        try { parsed = JSON.parse(line); } catch { mergedHasLines = true; break; }
        const lineReader = typeof parsed?.reader === 'string' ? parsed.reader : '';
        if (!lineReader || requiredLedgerKeys.has(lineReader)) { mergedHasLines = true; break; }
      }
    }
  }
  let ledgerOpenBlockers: Array<{ id: string; locus: string | null }> = [];
  try {
    ledgerOpenBlockers = ledgerBlockers(ledgerFile, requiredLedgerKeys, isVoicesSkill && mf.voices_only !== true);
  } catch (e: any) {
    throw new ReviewLogError('ARTIFACT_SCHEMA', resultLine('review-log', 'ARTIFACT_SCHEMA', `dispatch ledger ${ledgerFile}: ${e?.message ?? 'cannot verify blockers'}`), true);
  }
  let lastJudgeIdx = -1;
  for (let i = events.length - 1; i >= 0; i -= 1) {
    if (events[i]?.event === 'judge') { lastJudgeIdx = i; break; }
  }
  const lastJudge = lastJudgeIdx >= 0 ? events[lastJudgeIdx] : undefined;
  const outputAfterJudge = lastJudgeIdx >= 0 && events.slice(lastJudgeIdx + 1).some(e =>
    e.event === 'output'
    && requiredLedgerKeys.has(String(e.reader ?? ''))
    && Array.isArray(e.ids) && e.ids.length > 0,
  );
  if ((mergedHasLines || ledgerOpenBlockers.length > 0) && (!lastJudge || lastJudge.ok !== true || outputAfterJudge)) {
    throw new ReviewLogError('ARTIFACT_SCHEMA', resultLine('review-log', 'ARTIFACT_SCHEMA', `dispatch ledger ${ledgerFile}: merged findings exist without passing latest judge verification`), true);
  }
  const derivedVia = typeof mf.via === 'string' && mf.via.trim() ? mf.via.trim() : 'ship';
  const rawScope = typeof mf.review_scope === 'string' && mf.review_scope.trim()
    ? mf.review_scope.trim()
    : 'frozen';
  if (!VALID_SHIP_SCOPES.has(rawScope)) {
    throw new ReviewLogError('ARTIFACT_SCHEMA', resultLine('review-log', 'ARTIFACT_SCHEMA', `pass-manifest ${mfPath}: invalid review_scope ${JSON.stringify(rawScope)}`));
  }
  const out = { ...rec };
  if (out.skill === undefined) out.skill = skillName;
  if (out.findings === undefined && !derivedRows && !mergedHasLines && ledgerOpenBlockers.length === 0) out.findings = [];
  if ((mergedHasLines || ledgerOpenBlockers.length > 0) && !derivedRows && !Array.isArray(out.findings)) {
    throw new ReviewLogError('ARTIFACT_SCHEMA', resultLine('review-log', 'ARTIFACT_SCHEMA', `pass-manifest ${mfPath}: merged.jsonl has findings; pass --findings <file> or findings array`), true);
  }
  const providedRows = derivedRows ?? (Array.isArray(out.findings) ? out.findings : []);
  const stampedRows = providedRows.map(f => (record(f) ? { ...f } : f));
  stampGateFindings(stampedRows, env.GSTACK_STAMP_SESSION_KIND);
  const hasEmptyPrDiff = (rawScope === 'frozen' && env.GSTACK_REVIEW_REPO && typeof mf.base === 'string' && mf.base.trim())
    ? prOutsideDiffChecker(env.GSTACK_REVIEW_REPO, mf.base.trim())
    : undefined;
  const CLOSED_CLAIM_TOKENS = new Set(['fixed', 'auto-fixed', 'closed', 'resolved', 'verified_closed', 'restored']);
  const CLOSED_NON_GATE_TOKENS = new Set(['fixed', 'auto-fixed', 'closed', 'resolved', 'verified_closed']);
  const normTok = (v: unknown): string => (typeof v === 'string' ? v.trim().toLowerCase() : '');
  const isInfoNotedOrDeferred = (f: unknown): boolean => {
    if (!record(f) || f.blocking === true || isCriticalFinding(f) || f.gate || f.gate_id) return false;
    if (f.reopened === true || f.is_regression === true) return false;
    const act = normTok(f.action);
    const st = normTok(f.status);
    const disp = normTok(f.disposition);
    if (st && st !== act && !CLOSED_NON_GATE_TOKENS.has(st)) return false;
    if (disp && disp !== act && !CLOSED_NON_GATE_TOKENS.has(disp)) return false;
    if (derivedRows) {
      return f.blocking === false && (act === 'noted' || act === 'deferred');
    }
    return act === 'noted' || act === 'deferred' || (act === 'skipped' && f.advisory === true);
  };
  const isRowOpenStrict = (f: Record<string, any>): boolean => {
    const act = normTok(f.action);
    const st = normTok(f.status);
    const disp = normTok(f.disposition);
    if (f.reopened === true || f.is_regression === true || act === 'open' || act === 'reopened' || st === 'open' || st === 'reopened' || st === 'new_regression' || disp === 'open') return true;
    const hasGate = (typeof f.gate === 'string' && f.gate.trim().length > 0) || (typeof f.gate_id === 'string' && f.gate_id.trim().length > 0);
    if (hasGate) return !(act === 'restored' && typeof f.gate === 'string' && f.gate.trim().length > 0 && f.actor === 'interactive' && (!disp || CLOSED_NON_GATE_TOKENS.has(disp)) && (!st || CLOSED_NON_GATE_TOKENS.has(st)));
    if (derivedRows && f.blocking !== true && !isCriticalFinding(f)) return isOpenFinding(f);
    if (act === 'deferred' && (!disp || disp === 'deferred') && (!st || st === 'deferred') && isVerifiedOutsideDeferred(f, hasEmptyPrDiff)) return false;
    const present = [act, st, disp].filter(Boolean);
    if (present.length > 0) return !present.every(t => CLOSED_NON_GATE_TOKENS.has(t));
    return isOpenFinding(f);
  };
  const isRowOpen = (f: unknown): boolean => {
    if (!record(f)) return true;
    if (isInfoNotedOrDeferred(f)) return false;
    if (isRowOpenStrict(f)) return true;
    if (!isVerifiedOutsideDeferred(f, hasEmptyPrDiff) && isOpenFinding(f)) return true;
    return !derivedRows && holdsOpen(f, hasEmptyPrDiff);
  };
  const isRowFixed = (f: unknown): boolean =>
    record(f) && (CLOSED_CLAIM_TOKENS.has(normTok(f.action)) || CLOSED_CLAIM_TOKENS.has(normTok(f.status)) || CLOSED_CLAIM_TOKENS.has(normTok(f.disposition)));
  const isSubstantiveAccountRow = (f: unknown): boolean => {
    if (!record(f)) return false;
    const sev = normTok(f.severity);
    const isInfoOnly = (sev === 'informational' || sev === 'info' || sev === 'low') && f.blocking !== true;
    if (isInfoOnly) return false;
    return isRowOpen(f) || f.blocking === true || isCriticalFinding(f) || isRowFixed(f) || isVerifiedOutsideDeferred(f, hasEmptyPrDiff);
  };
  const outsideDeferredMatchesBlocker = (f: Record<string, any>, b: { id: string; locus: string | null }): boolean => {
    if (!isVerifiedOutsideDeferred(f, hasEmptyPrDiff)) return true;
    if (!b.locus || !hasEmptyPrDiff) return false;
    const rawBPath = /^([^:]+):\d+(?::|$)/.exec(b.locus.trim())?.[1]?.replace(/^\.\//, '');
    if (!rawBPath || rawBPath === '?' || !hasEmptyPrDiff(rawBPath)) return false;
    const fPath = typeof f.path === 'string' ? f.path.trim().replace(/^\.\//, '') : undefined;
    if (fPath !== undefined && fPath !== rawBPath) return false;
    let fpPath: string | undefined;
    if (typeof f.fingerprint === 'string' && !f.fingerprint.startsWith('shared-libs:') && f.fingerprint.includes(':')) {
      const head = f.fingerprint.slice(0, f.fingerprint.indexOf(':')).trim().replace(/^\.\//, '');
      if (head && head !== '?') {
        fpPath = head;
        if (fpPath !== rawBPath) return false;
      }
    }
    const causePath = record(f.cause) && typeof f.cause.path === 'string' ? f.cause.path.trim().replace(/^\.\//, '') : undefined;
    return fPath === rawBPath || fpPath === rawBPath || causePath === rawBPath;
  };
  const matchesLedgerBlocker = (f: unknown, b: { id: string; locus: string | null }): boolean => {
    if (!isSubstantiveAccountRow(f) || !record(f)) return false;
    if (!outsideDeferredMatchesBlocker(f, b)) return false;
    const bId = b.id.trim().toLowerCase();
    for (const rawId of [f.ledger_id, f.id]) {
      if (typeof rawId !== 'string' || !rawId.trim()) continue;
      const norm = rawId.trim().toLowerCase();
      if (norm === bId) return true;
      const parsed = parsePassQualifiedLedgerId(rawId.trim());
      const passNames = new Set([mf.pass.trim().toLowerCase(), basename(outDir).toLowerCase()]);
      if (parsed && parsed.bareId.toLowerCase() === bId && passNames.has(parsed.passDir.toLowerCase())) return true;
    }
    if (b.locus) {
      const bLoc = b.locus.trim().toLowerCase();
      const bPathLine = /^([^:]+:\d+)(?::|$)/.exec(bLoc)?.[1];
      if (typeof f.fingerprint === 'string') {
        const fp = f.fingerprint.trim().toLowerCase();
        if (fp === bLoc || (bPathLine && fp.startsWith(`${bPathLine}:`))) return true;
      }
      if (typeof f.path === 'string' && typeof f.line === 'number' && Number.isFinite(f.line)) {
        const fPathLine = `${f.path.trim().replace(/^\.\//, '').toLowerCase()}:${f.line}`;
        if (bPathLine && fPathLine === bPathLine) return true;
      }
    }
    return false;
  };
  const usedRows = new Set<number>();
  let matchedBlockers = 0;
  let fixedBlockers = 0;
  for (const b of ledgerOpenBlockers) {
    const idx = stampedRows.findIndex((row, i) => !usedRows.has(i) && matchesLedgerBlocker(row, b));
    if (idx < 0) continue;
    usedRows.add(idx);
    matchedBlockers += 1;
    if (isRowFixed(stampedRows[idx])) fixedBlockers += 1;
  }
  if (ledgerOpenBlockers.length > 0 && matchedBlockers < ledgerOpenBlockers.length) {
    throw new ReviewLogError('REVIEW_STATUS_MISMATCH', resultLine('review-log', 'REVIEW_STATUS_MISMATCH', `dispatch ledger ${ledgerFile} has ${ledgerOpenBlockers.length} blocker(s), but findings only match ${matchedBlockers} by ledger_id or locus`));
  }
  const hasAnyFixed = fixedBlockers > 0 || stampedRows.some(r => isSubstantiveAccountRow(r) && isRowFixed(r));
  const baseTreeForFix = normTreeSha(start?.wtree) ?? normTreeSha(mf.bound_tree) ?? renderedTree;
  const liveTreeForFix = normTreeSha(env.GSTACK_STAMP_WTREE) ?? normTreeSha(env.GSTACK_STAMP_TREE);
  const unchangedTree = Boolean(baseTreeForFix && liveTreeForFix && baseTreeForFix === liveTreeForFix);
  if (hasAnyFixed && unchangedTree) {
    throw new ReviewLogError('REVIEW_STATUS_MISMATCH', resultLine('review-log', 'REVIEW_STATUS_MISMATCH', `cannot mark findings fixed/resolved/restored on an unchanged working tree (${String(baseTreeForFix).slice(0, 12)})`));
  }
  const providedOpenCount = stampedRows.filter(isRowOpen).length;
  const openBlocking = providedOpenCount > 0;
  const expectedStatus = (openBlocking || hasAnyFixed) ? 'issues_found' : 'clean';
  const derivedMeta: Record<string, unknown> = {
    via: derivedVia,
    pass: passNum,
    ...(!isVoicesSkill || (rawScope && rawScope !== 'frozen') ? { review_scope: rawScope } : {}),
    completed: true,
    converged: !openBlocking && !hasAnyFixed,
  };
  const conflicts: string[] = [];
  if (isVoicesSkill && rawScope && out.review_scope !== undefined && out.review_scope !== rawScope) {
    conflicts.push(`review_scope claimed=${JSON.stringify(out.review_scope)} verified=${JSON.stringify(rawScope)}`);
  }
  for (const [k, val] of Object.entries(derivedMeta)) {
    if (out[k] !== undefined && out[k] !== val) conflicts.push(`${k} claimed=${JSON.stringify(out[k])} verified=${JSON.stringify(val)}`);
    else out[k] = val;
  }
  if (derivedRows) {
    if (openBlocking && out.status !== 'issues_open') {
      conflicts.push(`status claimed=${JSON.stringify(out.status)} verified="issues_open"`);
    }
  } else if (out.status !== undefined && out.status !== expectedStatus) {
    conflicts.push(`status claimed=${JSON.stringify(out.status)} verified=${JSON.stringify(expectedStatus)}`);
  }
  if (conflicts.length > 0) {
    throw new ReviewLogError('REVIEW_STATUS_MISMATCH', resultLine('review-log', 'REVIEW_STATUS_MISMATCH', `dispatch artifact disagrees with claimed metadata: ${conflicts.join('; ')}`));
  }
  if (out.status === undefined && !derivedRows) {
    out.status = expectedStatus;
  }
  return out;
}

export function bindReview(rec: Record<string, any>, token: string, env = process.env, findingsPath?: string, artifactOpts?: DispatchArtifactOptions): Record<string, any> {
  if (rec.skill === 'review-start-abort' || rec.via === 'abort-start') {
    throw new Error('review-log: review-start-abort rows are written only by gstack-review-log --abort-start');
  }
  for (const key of ['commit_full', 'tree', 'wtree', 'dirty', 'review_binding', 'review_freshness', 'finish_wtree', 'shared_libs_coverage_version', 'status_source', 'findings_total', 'findings_open', 'findings_resolved', 'findings_file', 'findings_sha256', 'findings_session_kind', 'scope', 'fix_base', 'read_only', 'logged_branch_id']) delete rec[key];
  if (rec.skill === 'review') for (const key of ['outside_voice', 'outside_status', 'outside_provider']) delete rec[key];
  if (typeof rec.range_base === 'string' && rec.range_base.trim() && !/^[0-9a-f]{7,64}$/i.test(rec.range_base.trim())) {
    throw new Error('REVIEW_RANGE_BASE_INVALID: range_base must be a hex commit SHA');
  }
  // The findings file and ledger_id formats are validated BEFORE the start token
  // is consumed below: a rejected row must leave the token for the retry.
  const rawHasManualPayload = Object.keys(rec).some(k => k !== 'status_source');
  const rawHasExplicitStatus = rec.status !== undefined;
  const derived = findingsPath ? deriveWithRows(rec, findingsPath, env.GSTACK_STAMP_SESSION_KIND) : undefined;
  rec = derived ? derived.rec : { ...rec, status_source: 'claimed' };
  const effArtifacts: DispatchArtifactOptions = {
    manifestPath: artifactOpts?.manifestPath ?? (env.GSTACK_REVIEW_MANIFEST || undefined),
    passDir: artifactOpts?.passDir ?? (env.GSTACK_REVIEW_PASS_DIR || undefined),
    ledgerPath: artifactOpts?.ledgerPath ?? (env.GSTACK_REVIEW_LEDGER || undefined),
  };
  rec = deriveFromDispatchArtifacts(rec, token, env, derived?.rows, effArtifacts, rawHasManualPayload);
  if (typeof rec.skill === 'string' && rec.skill.trim() === 'review') {
    for (const key of ['outside_voice', 'outside_status', 'outside_provider']) delete rec[key];
  }
  validateFindingLedgerIds(rec.findings, rec);
  validateShipRow(rec, derived?.rows);
  if (rec.skill === 'review' && rec.via === 'ship' && rec.completed === true && (!token || !token.trim())) {
    throw new ReviewLogError('REVIEW_FINISH_TOKEN_MISSING', resultLine(
      'review-log',
      'REVIEW_FINISH_TOKEN_MISSING',
      '/ship review rows with completed:true require --finish <REVIEW_START token> so convergence and Step 11.5 can verify the reviewed tree',
    ));
  }
  if (typeof rec.timestamp !== 'string' || !rec.timestamp.trim()) {
    rec.timestamp = new Date().toISOString();
  }
  if (env.GSTACK_STAMP_COMMIT_FULL) {
    rec.commit_full = env.GSTACK_STAMP_COMMIT_FULL;
    if (typeof rec.commit !== 'string' || !rec.commit.trim()) {
      rec.commit = env.GSTACK_STAMP_COMMIT_SHORT || env.GSTACK_STAMP_COMMIT_FULL.slice(0, 7);
    }
  }
  if (env.GSTACK_STAMP_TREE) rec.tree = env.GSTACK_STAMP_TREE;
  if (env.GSTACK_STAMP_DIRTY) rec.dirty = env.GSTACK_STAMP_DIRTY === 'true';
  stampGateFindings(rec.findings, env.GSTACK_STAMP_SESSION_KIND);
  if (rec.skill === 'review-fix-check' && (typeof rec.completed !== 'boolean' || typeof rec.converged !== 'boolean')) {
    throw new Error('review-log: a review-fix-check row must carry completed and converged as true or false (review-army item 6 fields; without them gstack-review-read marks the row UNVERIFIED and finish cannot count it)');
  }
  // A /ship pass whose findings were all fixed, or deferred or noted below the floor, left no open defect (review-army
  // item 6), so a claimed issues_found is recorded clean with zero counts and Step 11.5 can bind it (GST-430). Only the
  // logger-stamped action counts (never a caller's status), and the findings must account for every claimed issue.
  if (!findingsPath && (rec.skill === 'review' || rec.skill === 'review-fix-check') && rec.status === 'issues_found' && rec.completed === true && (rawHasExplicitStatus || rec.converged !== false) &&
      Array.isArray(rec.findings) && rec.findings.length > 0 && rec.findings.length >= Number(rec.issues_found ?? 0) &&
      rec.findings.filter(f => record(f) && isCriticalFinding(f)).length >= Number(rec.critical ?? 0) &&
      rec.findings.every(f => record(f) && typeof f.action === 'string' && !isOpenByAction(f))) {
    Object.assign(rec, { status: 'clean', issues_found: 0, critical: 0, informational: 0 });
  }
  for (const key of PROVENANCE_SPOOF_KEYS) delete rec[key];
  Object.assign(rec, stampToolProvenance(env));
  if (typeof env.GSTACK_REVIEW_BRANCH === 'string' && env.GSTACK_REVIEW_BRANCH.length > 0) rec.logged_branch_id = sha256(env.GSTACK_REVIEW_BRANCH);
  if (!DIFF_REVIEWS.has(rec.skill)) {
    if (env.GSTACK_STAMP_WTREE) rec.wtree = env.GSTACK_STAMP_WTREE;
    return rec;
  }

  class CrossChannelTokenError extends Error {}
  let start;
  if (/^[0-9a-f-]{36}$/.test(token)) {
    const file = join(env.GSTACK_REVIEW_DIR!, '.review-starts', `${token}.json`);
    try {
      const saved = readFileSync(file, 'utf8');
      let parsed: any;
      try {
        parsed = JSON.parse(saved);
      } catch (parseErr: any) {
        if (!isLabSession(env)) {
          try { unlinkSync(file); } catch { /* ignore */ }
        }
        throw parseErr;
      }
      if (isLabOriginatedRecord(parsed) !== isLabSession(env)) {
        // Cross-channel start token: never bind, unlink, or append a polluted row across channels.
        throw new CrossChannelTokenError(`gstack-review-log: refusing cross-channel review start token ${token}`);
      } else {
        unlinkSync(file);
        if (sameReviewSkill(parsed.skill, rec.skill) && parsed.repo === env.GSTACK_REVIEW_REPO &&
            parsed.branch === env.GSTACK_REVIEW_BRANCH && parsed.wtree) start = parsed;
      }
    } catch (error: any) {
      if (error instanceof ReviewLogError || error instanceof CrossChannelTokenError) throw error;
      if (error.code !== 'ENOENT') console.error(`gstack-review-log: cannot consume review start: ${error.message}`);
    }
  }
  if (rec.skill === 'review-fix-check') for (const key of ['fix_check_base', 'run', 'grant', 'pr', 'hunks']) delete rec[key];
  const end = env.GSTACK_STAMP_WTREE;
  const state = !start || !end ? 'uncaptured'
    : start.wtree !== end ? 'changed'
    : rec.completed !== true || rec.converged !== true ? 'incomplete' : 'verified';
  const branchId = typeof start?.branch === 'string' && start.branch.length > 0 ? { branch_id: sha256(start.branch) } : {};
  const narrowed = start?.scope === 'fix-range' || start?.fix_base !== undefined;
  if (narrowed) {
    rec.scope = 'fix-range';
    if (typeof start.fix_base === 'string' && HASH.test(start.fix_base)) rec.fix_base = start.fix_base;
  }
  // A narrowed pass on unchanged content never carries start_wtree/end_wtree,
  // so Step 11.5 cannot bind it and it never becomes CURRENT; only a later full pass can.
  rec.review_binding = narrowed && (state === 'incomplete' || state === 'verified')
    ? { state: 'fix-range', fix_base: rec.fix_base, range_start_wtree: start.wtree, range_end_wtree: end, started_at: start.started_at, ...branchId }
    : { state, start_wtree: start?.wtree, end_wtree: end, started_at: start?.started_at, ...branchId };
  const verified = rec.review_binding.state === 'verified';
  if (verified) rec.wtree = end;
  // A /review finish that consumed its own start also fingerprints the checkout as it stands now, so the Stop hook can
  // tell later whether anything changed after the review was logged (lib/review-finish-proof.ts). A pass that changed
  // the files and reports no issue gets no fingerprint: it reviewed something other than what it left behind.
  const reportsIssue = (Array.isArray(rec.findings) && rec.findings.length > 0) || [rec.issues_found, rec.auto_fixed, rec.fixed, rec.informational, rec.critical].some(n => typeof n === 'number' && Number.isFinite(n) && n >= 1);
  if (start && rec.skill === 'review' && env.GSTACK_REVIEW_STATE_ROOT && (start.wtree === end || reportsIssue)) {
    const finish = recordFinishProof({ token, skill: rec.skill, repo: env.GSTACK_REVIEW_REPO!, stateRoot: env.GSTACK_REVIEW_STATE_ROOT,
      transientDirs: env.GSTACK_REVIEW_WTREE_OBJECTS ? [env.GSTACK_REVIEW_WTREE_OBJECTS] : [], env });
    if (finish) rec.finish_wtree = finish;
  }
  if (rec.skill === 'review' && Array.isArray(rec.findings)) {
    rec.shared_libs_coverage_version = SHARED_LIBS_COVERAGE_VERSION;
    for (const finding of rec.findings) {
      if (!record(finding)) continue;
      delete finding.snapshot_covered_paths;
      if (finding.advisory !== true || finding.severity !== 'INFORMATIONAL') continue;
      const fingerprint = sharedLibsFingerprint(finding);
      if (!fingerprint) continue;
      finding.fingerprint = fingerprint;
      finding.snapshot_covered_paths = verified && finding.action === 'skipped'
        ? sharedLibsSnapshotCoverage(env.GSTACK_REVIEW_REPO!, end!, finding.evidence_paths, env) : [];
    }
  }
  return rec;
}

export const unresolvedFinding = (f: unknown, hasEmptyPrDiff?: (path: string) => boolean) =>
  record(f) && !isVerifiedOutsideDeferred(f, hasEmptyPrDiff) && (f.action === 'open' ||
    ((f.action === 'deferred' || f.action === 'noted') && (f.blocking === true || isCriticalFinding(f) || Boolean(f.gate || f.gate_id))) ||
    (!f.gate && isCriticalFinding(f) && isOpenByAction(f)));
export const RULABLE = new Set(['open', 'skipped', 'noted', 'deferred']);
/**
 * What a ruling must cover before rulings can clear a row: every unresolved finding and every one the reader marked blocking,
 * unless the reader recorded it fixed or auto-fixed, or it is a diff-verified outside deferred finding.
 */
export const holdsOpen = (f: unknown, hasEmptyPrDiff?: (path: string) => boolean) =>
  !record(f) || (!isVerifiedOutsideDeferred(f, hasEmptyPrDiff) &&
    (unresolvedFinding(f, hasEmptyPrDiff) || (f.blocking === true && f.action !== 'fixed' && f.action !== 'auto-fixed')));

/**
 * The row (claimed, or derived with its file's findings shown) with each finding the owner ruled a disclosed note
 * (`ruled`: fingerprints from approved `gstack-approvals rule` rows, lib/ruled-notes.ts, never from the row itself) taken out,
 * and recorded clean when the rest leave nothing unresolved (including diff-verified locus=outside deferred findings) and
 * the findings account for every claimed issue and critical; otherwise unchanged. A gate finding is taken out only when `gated`
 * holds its `<fingerprint> <gate_id>` key; a ruling never closes a gate finding.
 */
const isRuledBy = (ruled: ReadonlySet<string>, gated: ReadonlySet<string>) => (f: unknown) => record(f) && typeof f.fingerprint === 'string' &&
  (f.gate ? (f.action === 'open' || f.action === 'kept') && gated.has(`${f.fingerprint} ${f.gate_id}`) : RULABLE.has(f.action) && ruled.has(f.fingerprint));

const isNonBlockingInformationalNote = (f: Record<string, any>) =>
  typeof f.severity === 'string' && f.severity.toLowerCase() === 'informational' &&
  (f.action === 'skipped' || f.action === 'noted') &&
  f.blocking !== true && !f.gate && !f.gate_id &&
  f.disposition === undefined && f.status === undefined;

const derivedStillOpen = (rec: Record<string, any>, f: unknown, hasEmptyPrDiff?: (path: string) => boolean) =>
  holdsOpen(f, hasEmptyPrDiff) ||
  (rec.status_source === 'derived' && record(f) && !isVerifiedOutsideDeferred(f, hasEmptyPrDiff) &&
    isOpenFinding(f) && !isNonBlockingInformationalNote(f));

function withoutRuledNotes(
  rec: Record<string, any>,
  ruled: ReadonlySet<string>,
  gated: ReadonlySet<string>,
  hasEmptyPrDiff?: (path: string) => boolean,
): { rec: Record<string, any>; clearedByRuling: boolean } {
  if (rec.findings_unread || (!ruled.size && !gated.size && !hasEmptyPrDiff) || rec.completed !== true || !Array.isArray(rec.findings)) {
    return { rec, clearedByRuling: false };
  }
  const isRuled = isRuledBy(ruled, gated);
  const isOutside = (f: unknown) => isVerifiedOutsideDeferred(f, hasEmptyPrDiff);
  const clearedFinding = (f: unknown) => isRuled(f) || isOutside(f);
  if (!rec.findings.some(clearedFinding) || rec.findings.length < Number(rec.issues_found ?? 0) ||
      rec.findings.filter(f => record(f) && isCriticalFinding(f)).length < Number(rec.critical ?? 0) ||
      rec.findings.some(f => !clearedFinding(f) && derivedStillOpen(rec, f, hasEmptyPrDiff))) return { rec, clearedByRuling: false };
  const clearedByRuling = rec.findings.some(isRuled);
  return {
    rec: { ...rec, status: 'clean', issues_found: 0, critical: 0, informational: 0, findings: rec.findings.filter(f => !isRuled(f)),
      ...(rec.status_source === 'derived' ? { unresolved: 0, critical_gaps: 0, findings_open: 0 } : {}) },
    clearedByRuling,
  };
}

const listsNone = (rec: Record<string, any>) => !Array.isArray(rec.findings) || rec.findings.length === 0;
const same = (a: unknown, b: unknown) => typeof a === 'string' && a === b;

/**
 * GST-3296 (harness-evals#515): gstack-review-read's view of the findings rulings match on a stopped row that lists none
 * inline. A Step 9 row logged with `--findings <file>` (status_source derived) takes that file's findings while the file still
 * derives the counts the row recorded. An adversarial-review row that lists none takes the findings of the review row of the
 * same pass, commit and bound tree, which carries Step 11's queued findings, so its rulings must cover that whole pass. A
 * clean row is left alone, and a file that cannot be read or no longer matches attaches nothing and sets `findings_unread`.
 */
export function withCollectedFindings(rows: Record<string, any>[]): void {
  for (const rec of rows) {
    delete rec.findings_from;
    delete rec.findings_unread;
    const isDerivedRef = rec.status_source === 'derived' || typeof rec.findings_file === 'string';
    if (!isDerivedRef) continue;
    if (!listsNone(rec)) {
      rec.findings_unread = 'hybrid derived row carries inline findings alongside findings_file';
      continue;
    }
    if (typeof rec.findings_file !== 'string' || !rec.findings_file.trim()) {
      rec.findings_unread = 'derived row is missing findings_file';
      continue;
    }
    const emptyDerivedClean = rec.status === 'clean'
      && rec.converged !== false
      && Number(rec.findings_total ?? 0) === 0
      && Number(rec.issues_found ?? 0) === 0
      && Number(rec.findings_open ?? 0) === 0
      && Number(rec.unresolved ?? 0) === 0
      && Number(rec.critical_gaps ?? 0) === 0;
    const hasExpectedSha = rec.findings_sha256 !== undefined && rec.findings_sha256 !== null;
    let rawBuf: Buffer;
    try {
      const st = lstatSync(rec.findings_file);
      if (st.isSymbolicLink() || !st.isFile()) {
        rec.findings_unread = `its findings file ${rec.findings_file} must be a regular non-symlink file`;
        continue;
      }
      rawBuf = readFileSync(rec.findings_file);
    } catch (e: any) {
      if (emptyDerivedClean && !hasExpectedSha && e?.code === 'ENOENT') continue;
      rec.findings_unread = `its findings file ${rec.findings_file} is unreadable (${e.code ?? e.message})`;
      continue;
    }
    let shaMismatch: string | undefined;
    if (hasExpectedSha) {
      const expectedSha = typeof rec.findings_sha256 === 'string' ? rec.findings_sha256.trim().toLowerCase() : '';
      const actualSha = createHash('sha256').update(rawBuf).digest('hex');
      if (!/^[0-9a-f]{64}$/.test(expectedSha) || actualSha !== expectedSha) {
        shaMismatch = `its findings file ${rec.findings_file} sha256 no longer matches what the row recorded`;
        if (rec.status === 'clean') { rec.findings_unread = shaMismatch; continue; }
      }
    }
    const parsedRows: Record<string, any>[] = [];
    const parsedErrors: number[] = [];
    const lines = rawBuf.toString('utf8').split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i]!.trim();
      if (!line) continue;
      try {
        const obj = JSON.parse(line);
        if (obj && typeof obj === 'object' && !Array.isArray(obj)) parsedRows.push(obj);
        else parsedErrors.push(i + 1);
      } catch { parsedErrors.push(i + 1); }
    }
    if (shaMismatch) rec.findings_unread = shaMismatch;
    stampGateFindings(parsedRows, rec.findings_session_kind === 'interactive' ? 'interactive' : 'unattended');
    const derived: Record<string, any> = deriveReviewStatus(parsedRows);
    const mismatchKeys = emptyDerivedClean
      ? ([...DERIVED_KEYS, 'findings_total', 'findings_open'] as const).filter(key => rec[key] !== undefined && rec[key] !== derived[key])
      : ([...DERIVED_KEYS, 'findings_total', 'findings_open'] as const).filter(key => rec[key] !== derived[key]);
    if (parsedErrors.length || mismatchKeys.length || (emptyDerivedClean && parsedRows.length > 0)) {
      rec.findings_unread = `its findings file ${rec.findings_file} no longer holds what the row recorded (${parsedErrors.length ? 'malformed' : `${derived.findings_open} open of ${derived.findings_total} now, ${rec.findings_open} of ${rec.findings_total} logged`})`;
      continue;
    }
    if (rec.status === 'clean') continue;
    rec.findings = parsedRows;
    rec.findings_from = rec.findings_file;
  }
  for (const rec of rows) {
    if (!isEdgeCaseAuditSkill(rec.skill) || rec.status === 'clean' || !listsNone(rec)) continue;
    const pass = rows.findLast(r => r.skill === 'review' && r.via === rec.via && r.pass === rec.pass && isLabOriginatedRecord(r) === isLabOriginatedRecord(rec) && same(r.commit_full, rec.commit_full) &&
      same(r.review_binding?.end_wtree, rec.review_binding?.end_wtree));
    if (pass && !listsNone(pass)) {
      rec.findings = structuredClone(pass.findings);
      rec.findings_from = `the pass ${pass.pass} review row${pass.findings_from ? ` (${pass.findings_from})` : ''}`;
    }
    if (pass?.findings_unread) {
      rec.findings_unread = `the pass ${pass.pass} review row's findings are unavailable: ${pass.findings_unread}`;
    }
  }
}

/**
 * GST-3267 (harness-evals#498): why the rulings did not clear a completed pass that stopped (converged:false, bound
 * `incomplete` on unchanged content). Names each finding that still holds the row open with no ruling, a `noted` or
 * `deferred` CRITICAL included, and a gate finding with the gate_id its disposition needs, or says the findings list
 * fewer issues than the row claims; undefined for any other row. Any diff review row that claims issues but lists no
 * findings says so, with why none were collected (GST-3296, harness-evals#515).
 */
export function rulingGap(
  rec: Record<string, any>,
  ruled: ReadonlySet<string>,
  gated: ReadonlySet<string>,
  hasEmptyPrDiff?: (path: string) => boolean,
): string | undefined {
  const binding = rec.review_binding;
  if (!DIFF_REVIEWS.has(rec.skill) || rec.skill === 'ship' || rec.skill === 'codex-review') return;
  const issues = Number(rec.issues_found ?? 0), critical = Number(rec.critical ?? 0);
  if (listsNone(rec) && (issues > 0 || critical > 0 || rec.status === 'issues_found' || rec.status === 'issues_open')) {
    return `it lists no findings (fcount 0) but claims ${rec.issues_found ?? 'unspecified'} issue(s) and ${rec.critical ?? 'unspecified'} CRITICAL, so no ruling can match it: ${rec.findings_unread
      ?? (isEdgeCaseAuditSkill(rec.skill) ? 'no review row of the same pass, commit and tree lists that pass\'s findings either' : 'its findings were logged neither inline nor with --findings')}`;
  }
  if (rec.findings_unread) {
    return `its findings cannot be verified: ${rec.findings_unread}`;
  }
  if (rec.scope === 'fix-range' || rec.completed !== true || rec.converged !== false || binding?.state !== 'incomplete' || !binding.start_wtree ||
      binding.start_wtree !== binding.end_wtree || !Array.isArray(rec.findings)) return;
  const listedCritical = rec.findings.filter(f => record(f) && isCriticalFinding(f)).length;
  if (rec.findings.length < issues || listedCritical < critical) {
    return `its findings list ${rec.findings.length} issue(s) and ${listedCritical} CRITICAL, fewer than the ${issues} issue(s) and ${critical} CRITICAL it claims, so no ruling can cover the rest`;
  }
  const isRuled = isRuledBy(ruled, gated);
  const rowOutsideDiff = rec.review_scope !== undefined && rec.review_scope !== 'frozen' ? undefined : hasEmptyPrDiff;
  const left = rec.findings.filter(f => !isRuled(f) && derivedStillOpen(rec, f, rowOutsideDiff))
    .map(f => !record(f) ? 'malformed finding' : `${f.fingerprint ?? 'unfingerprinted'} (${f.severity ?? 'unknown'}, ${f.action ?? 'no action'}${f.gate ? `; gate ${f.gate_id ?? 'with no gate_id'} needs a gate disposition, not a ruling` : ''})`);
  if (!left.length) return;
  return `${left.length} finding(s) still need an owner ruling at this head: ${left.slice(0, 10).join('; ')}${left.length > 10 ? `; +${left.length - 10} more` : ''} (a noted or deferred CRITICAL still counts as open)`;
}

/**
 * A row's freshness at the current content. A clean read of other content reads STALE, except a head `baseMerged` accepts
 * (gstack-review-read passes baseMergeOnly, lib/ship-receipt-patch.ts): the reviewed commit plus clean merges of the base with
 * the branch's patch unchanged.
 */
export function reviewFreshness(rec: Record<string, any>, currentWtree: string, ruled: ReadonlySet<string> = new Set(), gated: ReadonlySet<string> = new Set(),
  baseMerged?: (rec: Record<string, any>, reviewedWtree: string) => { ok: true; note: string } | { ok: false; why: string },
  hasEmptyPrDiff?: (path: string) => boolean,
  env: Record<string, string | undefined> = process.env): { status: string; reason: string } | undefined {
  if (!DIFF_REVIEWS.has(rec.skill)) return;
  if (rec.skill === 'ship') return { status: 'UNVERIFIED', reason: 'ship telemetry is not a review pass' };
  if (!isAuthoritativeForChannel(rec, env)) {
    return { status: 'UNVERIFIED', reason: 'lab-originated review pass cannot certify a stable checkout; run a stable review pass' };
  }
  const binding = rec.review_binding;
  if (binding?.state === 'changed') {
    const short = (w: unknown) => typeof w === 'string' ? w.slice(0, 12) : 'unknown';
    return { status: 'STALE', reason: `content changed during review: the tree moved from ${short(binding.start_wtree)} to ${short(binding.end_wtree)} while ${rec.skill} ran (an edit, commit or merge landed before its row was logged), so the record cannot bind. Repair: freeze the checkout until every reviewer returns, then rerun the steps 11.5 names on the frozen tree; when the edit was your own fix, log it as a fix so gstack-review-plan picks the repeat depth (docs/troubleshooting.md#review-content-changed)` };
  }
  if (rec.scope === 'fix-range') return { status: 'UNVERIFIED', reason: 'fix-range pass; only a later full pass can clear review' };
  const rowOutsideDiff = rec.review_scope !== undefined && rec.review_scope !== 'frozen' ? undefined : hasEmptyPrDiff;
  const { rec: cleared, clearedByRuling } = withoutRuledNotes(rec, ruled, gated, rowOutsideDiff);
  const ruledStop = clearedByRuling && binding?.state === 'incomplete' && rec.converged === false;
  const wtree = ruledStop ? binding.end_wtree : rec.wtree;
  if ((binding?.state !== 'verified' && !ruledStop) || rec.completed !== true || (rec.converged !== true && !ruledStop) ||
      !wtree || binding.start_wtree !== wtree || binding.end_wtree !== wtree) {
    return { status: 'UNVERIFIED', reason: 'missing start capture or incomplete/nonconverged pass' };
  }
  if (rec.findings_unread) {
    return { status: 'UNVERIFIED', reason: `review findings unreadable or tampered: ${rec.findings_unread}` };
  }
  let merged: string | undefined;
  if (!currentWtree || currentWtree === 'unknown' || wtree !== currentWtree) {
    const carried = currentWtree && currentWtree !== 'unknown' ? baseMerged?.(rec, wtree) : undefined;
    if (!carried?.ok) return { status: 'STALE', reason: `working-tree content differs from reviewed content${carried ? ` (${carried.why})` : ''}` };
    merged = carried.note;
  }
  // B7: a derived row carries findings_open; a resolved critical finding no
  // longer counts against it. Claimed rows keep the conservative reading of
  // issues_found, and the legacy `critical` and Codex counters stay as they were.
  rec = cleared;
  const open = typeof rec.findings_open === 'number' ? rec.findings_open : rec.issues_found;
  if (rec.status !== 'clean' || open > 0 || rec.critical > 0 ||
      (rec.skill === 'codex-review' && rec.findings > (rec.findings_fixed ?? 0)) ||
      (Array.isArray(rec.findings) && rec.findings.some(f => unresolvedFinding(f, rowOutsideDiff)))) {
    return { status: 'UNVERIFIED', reason: 'review has unresolved findings or did not finish clean' };
  }
  return { status: 'CURRENT', reason: merged ? `completed clean pass; ${merged}` : 'completed clean pass on unchanged content' };
}
