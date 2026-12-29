/**
 * Host guard for Vorflux sandboxes (GSTACK_HOST=vorflux).
 *
 * In Vorflux sandboxes, the gh CLI authenticates as the account owner's
 * personal GitHub login. Posting coordination lines (queue:, hold:, question:)
 * via `gh pr comment` would impersonate the owner on GitHub instead of routing
 * coordination through the Vorflux host API or maintainer channel.
 *
 * Non-Vorflux environments (GSTACK_HOST unset, capy, claude, codex) are
 * completely unaffected.
 */
import * as fs from 'node:fs';

export type CoordinationKind = 'queue' | 'hold' | 'question';

export interface CoordinationLine {
  kind: CoordinationKind;
  line: number;
  text: string;
  detail: string;
}

export interface VorfluxCoordEvent {
  schema_version: 1;
  host: 'vorflux';
  source: 'gstack-post' | 'gstack-ship-queue';
  op: string;
  target: string | null;
  to?: string;
  repo?: string;
  repo_url?: string;
  kinds: Array<CoordinationKind | 'coordination'>;
  lines: Array<{ kind: CoordinationKind; line: number; detail: string }>;
  body: string;
  action: 'route_via_host_api';
}

export type VorfluxGuardResult =
  | { refused: false }
  | { refused: true; event: VorfluxCoordEvent; stdout: string; stderr: string };

const FALSY = /^(?:0|false|off|no)$/i;
const FENCE_OPEN = /^[ ]{0,3}(?:(`{3,})[^`]*$|(~{3,}).*$)/;
const COORD_LINE = /^[ \t]{0,3}(?:(?:[-*+>]|\d+\.|#{1,6})[ \t]+)*(?:\*\*|__|`)?(queue|hold|question)(?:\*\*|__|`)?[ \t]*:(?:\*\*|__|`)?[ \t]*(.*)$/i;

function isTruthyEnv(value: string | undefined): boolean {
  const trimmed = value?.trim();
  return Boolean(trimmed) && !FALSY.test(trimmed!);
}

/**
 * Returns true when GSTACK_HOST=vorflux is set, or when GSTACK_HOST is unset
 * (and not running on Capy) and a Vorflux sandbox environment marker is present.
 */
export function isVorfluxHost(env: NodeJS.ProcessEnv = process.env): boolean {
  const explicit = env.GSTACK_HOST?.trim().toLowerCase();
  if (explicit) return explicit === 'vorflux';
  if (env.GSTACK_CAPY === '1') return false;
  return (
    isTruthyEnv(env.VORFLUX_SANDBOX)
    || Boolean(env.VORFLUX_SANDBOX_ID?.trim())
    || Boolean(env.VORFLUX_SESSION_ID?.trim())
    || Boolean(env.VORFLUX_API_URL?.trim())
    || isTruthyEnv(env.VORFLUX_HOST)
  );
}

/**
 * Extracts coordination lines (`queue:`, `hold:`, `question:`) outside
 * Markdown fenced code blocks.
 */
export function extractCoordinationLines(body: string): CoordinationLine[] {
  const lines = body.replace(/\r\n/g, '\n').split('\n');
  const found: CoordinationLine[] = [];
  let fenceChar = '';
  let fenceLen = 0;

  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i]!;
    if (fenceChar) {
      const closeRe = new RegExp(`^[ ]{0,3}${fenceChar}{${fenceLen},}[ \\t]*$`);
      if (closeRe.test(raw)) {
        fenceChar = '';
        fenceLen = 0;
      }
      continue;
    }
    const open = FENCE_OPEN.exec(raw);
    if (open) {
      const marker = open[1] ?? open[2]!;
      fenceChar = marker[0]!;
      fenceLen = marker.length;
      continue;
    }
    const match = COORD_LINE.exec(raw);
    if (!match) continue;
    found.push({
      kind: match[1]!.toLowerCase() as CoordinationKind,
      line: i + 1,
      text: raw.trim(),
      detail: (match[2] ?? '').trim(),
    });
  }
  return found;
}

export function formatVorfluxCoordEvent(event: VorfluxCoordEvent): string {
  return `VORFLUX_COORD_EVENT: ${JSON.stringify(event)}\n`;
}

export function vorfluxCoordGuidance(source: string, op: string, target: string | null): string {
  const where = target ? ` on #${target}` : '';
  return `${source}: refused ${op}${where} through gh under GSTACK_HOST=vorflux (gh authenticates as the owner's personal GitHub login). Route the VORFLUX_COORD_EVENT payload through the Vorflux host API or maintainer channel instead.\n`;
}

export function guardVorfluxComment(opts: {
  source: 'gstack-post' | 'gstack-ship-queue';
  op: string;
  target?: string;
  to?: string;
  repo?: string;
  repoUrl?: string;
  body: string;
  env?: NodeJS.ProcessEnv;
  forceCoordination?: boolean;
}): VorfluxGuardResult {
  if (!isVorfluxHost(opts.env)) return { refused: false };
  const coordLines = extractCoordinationLines(opts.body);
  if (coordLines.length === 0 && !opts.forceCoordination) return { refused: false };
  const kinds: Array<CoordinationKind | 'coordination'> = coordLines.length > 0
    ? [...new Set(coordLines.map((l) => l.kind))]
    : ['coordination'];
  const event: VorfluxCoordEvent = {
    schema_version: 1,
    host: 'vorflux',
    source: opts.source,
    op: opts.op,
    target: opts.target ?? null,
    ...(opts.to ? { to: opts.to } : {}),
    ...(opts.repo ? { repo: opts.repo } : {}),
    ...(opts.repoUrl ? { repo_url: opts.repoUrl } : {}),
    kinds,
    lines: coordLines.map(({ kind, line, detail }) => ({ kind, line, detail })),
    body: opts.body,
    action: 'route_via_host_api',
  };
  return {
    refused: true,
    event,
    stdout: formatVorfluxCoordEvent(event),
    stderr: vorfluxCoordGuidance(opts.source, opts.op, event.target),
  };
}

function readBodyFileSafe(filePath: string): string {
  if (!filePath || filePath === '-') return '';
  try { return fs.readFileSync(filePath, 'utf8'); } catch { return ''; }
}

/**
 * Inspects a `gh` argv vector from gstack-ship-queue and refuses PR/issue
 * comment writes when running under Vorflux.
 */
export function guardShipQueueGhArgs(
  args: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
  defaults?: { repo?: string; repoUrl?: string },
): VorfluxGuardResult {
  if (!isVorfluxHost(env)) return { refused: false };

  let repo: string | undefined;
  let idx = 0;
  while (idx < args.length) {
    const a = args[idx]!;
    if ((a === '-R' || a === '--repo') && idx + 1 < args.length) {
      repo = args[idx + 1];
      idx += 2;
    } else if (a.startsWith('--repo=')) {
      repo = a.slice('--repo='.length);
      idx += 1;
    } else {
      break;
    }
  }

  const group = args[idx];
  const sub = args[idx + 1];
  if (!((group === 'pr' || group === 'issue') && sub === 'comment')) {
    return { refused: false };
  }

  const op = group === 'pr' ? 'pr-comment' : 'issue-comment';
  let target: string | undefined;
  let body = '';
  for (let i = idx + 2; i < args.length; i += 1) {
    const a = args[i]!;
    if ((a === '-b' || a === '--body') && i + 1 < args.length) {
      body = args[i + 1]!;
      i += 1;
    } else if (a.startsWith('--body=')) {
      body = a.slice('--body='.length);
    } else if ((a === '-F' || a === '--body-file') && i + 1 < args.length) {
      body = readBodyFileSafe(args[i + 1]!);
      i += 1;
    } else if (a.startsWith('--body-file=')) {
      body = readBodyFileSafe(a.slice('--body-file='.length));
    } else if ((a === '-R' || a === '--repo') && i + 1 < args.length) {
      repo = args[i + 1];
      i += 1;
    } else if (a.startsWith('--repo=')) {
      repo = a.slice('--repo='.length);
    } else if (!a.startsWith('-') && !target) {
      target = a;
    }
  }

  const resolvedRepo = repo ?? defaults?.repo;
  const resolvedUrl = repo ? undefined : defaults?.repoUrl;
  return guardVorfluxComment({
    source: 'gstack-ship-queue',
    op,
    target,
    repo: resolvedRepo,
    repoUrl: resolvedUrl,
    body,
    env,
    forceCoordination: true,
  });
}

/**
 * Wraps a gstack-ship-queue `gh` runner so any `gh pr comment` or
 * `gh issue comment` call is refused under Vorflux without spawning `gh`.
 */
export function wrapShipQueueGh<R extends { ok: boolean; out: string; err: string }>(
  gh: (args: string[]) => R,
  opts?: {
    env?: NodeJS.ProcessEnv;
    stdout?: (s: string) => void;
    stderr?: (s: string) => void;
    resolveRepo?: () => { repo?: string; repoUrl?: string } | null;
  },
): (args: string[]) => R {
  const writeOut = opts?.stdout ?? ((s: string) => { process.stdout.write(s); });
  const writeErr = opts?.stderr ?? ((s: string) => { process.stderr.write(s); });
  let cachedRepo: { repo?: string; repoUrl?: string } | null | undefined;
  return (args: string[]): R => {
    const probe = guardShipQueueGhArgs(args, opts?.env);
    if (probe.refused) {
      if (cachedRepo === undefined) cachedRepo = opts?.resolveRepo ? opts.resolveRepo() : null;
      const guarded = cachedRepo ? guardShipQueueGhArgs(args, opts?.env, cachedRepo) : probe;
      if (guarded.refused) {
        writeOut(guarded.stdout);
        writeErr(guarded.stderr);
        return { ok: false, out: '', err: guarded.stderr.trim() } as R;
      }
    }
    return gh(args);
  };
}
