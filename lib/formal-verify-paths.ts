/**
 * Path confinement, canonical SHA-256 receipt signing, atomic private persistence,
 * and shell-free argument parsing for gstack-formal-verify.
 * Zero external dependencies (Node/Bun builtins + lib/state-root + lib/bin-context only).
 */
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { slugFromEnvironment } from './bin-context';
import { resolveStateRoot } from './state-root';
import { MAX_TIMEOUT_SEC, MIN_TIMEOUT_SEC, type FormalToolName } from './formal-verify-types';

export class FormalVerifyUsageError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'FormalVerifyUsageError';
    this.code = code;
  }
}

export function validateTimeoutSec(raw: number | undefined, fallback: number): number {
  if (raw === undefined) return fallback;
  if (!Number.isFinite(raw) || !Number.isInteger(raw) || raw < MIN_TIMEOUT_SEC || raw > MAX_TIMEOUT_SEC) {
    throw new FormalVerifyUsageError(
      'INVALID_TIMEOUT',
      `--timeout must be an integer between ${MIN_TIMEOUT_SEC} and ${MAX_TIMEOUT_SEC} seconds (got ${String(raw)})`,
    );
  }
  return raw;
}

function assertNoNullBytes(value: string, label: string): void {
  if (value.includes('\0')) {
    throw new FormalVerifyUsageError('INVALID_PATH', `${label} contains a NUL byte`);
  }
}

function isWithinRoot(realRoot: string, target: string): boolean {
  const rel = path.relative(realRoot, target);
  if (rel === '') return true;
  if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return false;
  return true;
}

export function resolveWorkspaceRoot(root?: string): string {
  const raw = root ?? process.cwd();
  assertNoNullBytes(raw, '--root');
  if (!raw.trim()) throw new FormalVerifyUsageError('INVALID_ROOT', '--root cannot be empty');
  const abs = path.resolve(raw);
  let stat: fs.Stats;
  try {
    stat = fs.statSync(abs);
  } catch {
    throw new FormalVerifyUsageError('ROOT_NOT_FOUND', `workspace root does not exist: ${abs}`);
  }
  if (!stat.isDirectory()) {
    throw new FormalVerifyUsageError('ROOT_NOT_DIRECTORY', `workspace root is not a directory: ${abs}`);
  }
  return fs.realpathSync(abs);
}

export interface ConfinedPath {
  absPath: string;
  relPath: string;
  isDirectory: boolean;
}

/**
 * Resolve an input file (spec, mutant, config) strictly inside workspaceRoot.
 * Rejects lexical traversal (..), absolute escapes, and symlink escapes.
 */
export function resolveConfinedInputPath(
  inputPath: string,
  workspaceRoot: string,
  opts: { label?: string; allowDir?: boolean } = {},
): ConfinedPath {
  const label = opts.label ?? 'input path';
  assertNoNullBytes(inputPath, label);
  if (!inputPath.trim()) throw new FormalVerifyUsageError('EMPTY_PATH', `${label} cannot be empty`);

  const realRoot = fs.realpathSync(workspaceRoot);
  const candidate = path.resolve(realRoot, inputPath);
  if (!isWithinRoot(realRoot, candidate)) {
    throw new FormalVerifyUsageError(
      'PATH_TRAVERSAL',
      `${label} escapes workspace root (${realRoot}): ${inputPath}`,
    );
  }

  let lstat: fs.Stats;
  try {
    lstat = fs.lstatSync(candidate);
  } catch {
    throw new FormalVerifyUsageError('PATH_NOT_FOUND', `${label} does not exist: ${inputPath}`);
  }

  let realTarget: string;
  try {
    realTarget = fs.realpathSync(candidate);
  } catch {
    throw new FormalVerifyUsageError('BROKEN_SYMLINK', `${label} cannot be resolved: ${inputPath}`);
  }

  if (!isWithinRoot(realRoot, realTarget)) {
    throw new FormalVerifyUsageError(
      'SYMLINK_ESCAPE',
      `${label} resolves outside workspace root (${realRoot}): ${inputPath}`,
    );
  }

  const stat = lstat.isSymbolicLink() ? fs.statSync(realTarget) : lstat;
  if (stat.isDirectory()) {
    if (!opts.allowDir) {
      throw new FormalVerifyUsageError('PATH_IS_DIRECTORY', `${label} must be a file, not a directory: ${inputPath}`);
    }
  } else if (!stat.isFile()) {
    throw new FormalVerifyUsageError('PATH_NOT_REGULAR', `${label} must be a regular file: ${inputPath}`);
  }

  const relPath = path.relative(realRoot, realTarget).split(path.sep).join('/');
  return { absPath: realTarget, relPath: relPath || '.', isDirectory: stat.isDirectory() };
}

function nearestExistingRealPath(target: string): { ancestor: string; tail: string[] } {
  const tail: string[] = [];
  let cur = path.resolve(target);
  for (let i = 0; i < 128; i += 1) {
    try {
      const ls = fs.lstatSync(cur);
      if (ls.isSymbolicLink()) {
        try {
          return { ancestor: fs.realpathSync(cur), tail: tail.reverse() };
        } catch {
          throw new FormalVerifyUsageError('OUT_SYMLINK', `refusing to traverse broken symlink: ${cur}`);
        }
      }
      return { ancestor: fs.realpathSync(cur), tail: tail.reverse() };
    } catch (err) {
      if (err instanceof FormalVerifyUsageError) throw err;
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    tail.push(path.basename(cur));
    cur = parent;
  }
  throw new FormalVerifyUsageError(
    'OUT_PATH_TRAVERSAL',
    `cannot resolve an existing ancestor within 128 path segments: ${target}`,
  );
}

function canonicalUnderAllowed(candidate: string, allowedRoot: string): boolean {
  const realAllowed = fs.existsSync(allowedRoot)
    ? fs.realpathSync(allowedRoot)
    : (() => {
        const { ancestor, tail } = nearestExistingRealPath(allowedRoot);
        return path.join(ancestor, ...tail);
      })();
  const { ancestor, tail } = nearestExistingRealPath(candidate);
  const resolvedCandidate = path.join(ancestor, ...tail);
  return isWithinRoot(realAllowed, resolvedCandidate);
}

/**
 * Confine --out receipt path to either workspaceRoot or stateRoot,
 * rejecting path traversal and existing symlink targets.
 */
export function sanitizeChildEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(env)) {
    if (k.toUpperCase() === 'GSTACK_FORMAL_SIGNING_KEY') continue;
    out[k] = v;
  }
  return out;
}

export function resolveConfinedOutputPath(
  outPath: string,
  workspaceRoot: string,
  stateRoot: string,
  forbiddenPaths: readonly string[] = [],
  opts: { stateOnly?: boolean } = {},
): string {
  assertNoNullBytes(outPath, '--out');
  if (!outPath.trim()) throw new FormalVerifyUsageError('EMPTY_OUT', '--out cannot be empty');

  const realRoot = fs.realpathSync(workspaceRoot);
  const candidate = path.resolve(realRoot, outPath);
  const inWorkspace = opts.stateOnly ? false : canonicalUnderAllowed(candidate, realRoot);
  const resolvedState = path.resolve(stateRoot);
  const inState = canonicalUnderAllowed(candidate, resolvedState);

  if (!inWorkspace && !inState) {
    throw new FormalVerifyUsageError(
      'OUT_PATH_TRAVERSAL',
      opts.stateOnly
        ? `default receipt path escapes state root (${resolvedState}): ${outPath}`
        : `--out must stay within workspace root (${realRoot}) or state root (${resolvedState}): ${outPath}`,
    );
  }

  const { ancestor, tail } = nearestExistingRealPath(candidate);
  const canonicalCandidate = path.join(ancestor, ...tail);
  for (const forbidden of forbiddenPaths) {
    if (!forbidden) continue;
    const realForbidden = fs.existsSync(forbidden) ? fs.realpathSync(forbidden) : path.resolve(forbidden);
    if (canonicalCandidate === realForbidden) {
      throw new FormalVerifyUsageError(
        'OUT_COLLIDES_INPUT',
        `--out refuses to overwrite an input spec, mutant, or config file: ${outPath}`,
      );
    }
  }

  for (const checkPath of candidate === canonicalCandidate ? [canonicalCandidate] : [candidate, canonicalCandidate]) {
    try {
      const ls = fs.lstatSync(checkPath);
      if (ls.isSymbolicLink()) {
        throw new FormalVerifyUsageError('OUT_SYMLINK', `--out refuses to overwrite a symlink: ${outPath}`);
      }
      if (ls.isDirectory()) {
        throw new FormalVerifyUsageError('OUT_IS_DIRECTORY', `--out must be a file path, not a directory: ${outPath}`);
      }
    } catch (err) {
      if (err instanceof FormalVerifyUsageError) throw err;
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
  }

  return canonicalCandidate;
}

export function defaultReceiptPath(
  workspaceRoot: string,
  kind: 'run' | 'vacuity-check',
  tool: FormalToolName,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  const stateRoot = resolveStateRoot(env, platform);
  const slug = slugFromEnvironment(stateRoot, workspaceRoot);
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const suffix = randomBytes(4).toString('hex');
  return path.join(stateRoot, 'projects', slug, 'formal-receipts', `${stamp}-${kind}-${tool}-${suffix}.json`);
}

export function writePrivateJsonAtomic(filePath: string, payload: unknown, allowedRoots?: readonly string[]): void {
  const dir = path.dirname(filePath);
  const baseName = path.basename(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const realDir = fs.realpathSync(dir);
  if (allowedRoots && allowedRoots.length > 0) {
    const inAllowed = allowedRoots.some((root) => {
      const realAllowed = fs.existsSync(root) ? fs.realpathSync(root) : path.resolve(root);
      return isWithinRoot(realAllowed, realDir);
    });
    if (!inAllowed) {
      throw new FormalVerifyUsageError('OUT_PATH_TRAVERSAL', `output directory escaped allowed root before write: ${realDir}`);
    }
  }
  const targetPath = path.join(realDir, baseName);
  try {
    const ls = fs.lstatSync(targetPath);
    if (ls.isSymbolicLink()) {
      throw new FormalVerifyUsageError('OUT_SYMLINK', `refusing to overwrite symlink: ${targetPath}`);
    }
  } catch (err) {
    if (err instanceof FormalVerifyUsageError) throw err;
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
  const tmpPath = path.join(realDir, `.${baseName}.tmp.${process.pid}.${randomBytes(4).toString('hex')}`);
  const data = `${JSON.stringify(payload, null, 2)}\n`;
  let renamed = false;
  try {
    const fd = fs.openSync(tmpPath, 'wx', 0o600);
    try {
      if (process.platform !== 'win32') fs.fchmodSync(fd, 0o600);
      fs.writeFileSync(fd, data, 'utf8');
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmpPath, targetPath);
    renamed = true;
  } catch (err) {
    if (!renamed) {
      try {
        fs.rmSync(tmpPath, { force: true });
      } catch {
        // best-effort temp cleanup
      }
    }
    throw err;
  }
}

export function sha256Text(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

export function sha256Buffer(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

export function sha256File(absPath: string): string {
  return sha256Buffer(fs.readFileSync(absPath));
}

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(',')}}`;
}

export function computeReceiptDigest(
  receiptBody: Record<string, unknown>,
  signingKey?: string,
): { receipt_sha256: string; hmac_sha256?: string } {
  const stripped: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(receiptBody)) {
    if (k === 'receipt_sha256' || k === 'hmac_sha256' || k === 'receipt_path') continue;
    stripped[k] = v;
  }
  const canonical = canonicalJson(stripped);
  const receipt_sha256 = sha256Text(canonical);
  if (signingKey && signingKey.length > 0) {
    const hmac_sha256 = createHmac('sha256', signingKey).update(canonical, 'utf8').digest('hex');
    return { receipt_sha256, hmac_sha256 };
  }
  return { receipt_sha256 };
}

const HEX_SHA256_RE = /^[a-f0-9]{64}$/;

function safeHexEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

export function verifyReceiptIntegrity(
  receipt: Record<string, unknown>,
  signingKey?: string,
): { valid: boolean; reason?: string } {
  if (typeof receipt.receipt_sha256 !== 'string' || !HEX_SHA256_RE.test(receipt.receipt_sha256)) {
    return { valid: false, reason: 'missing or malformed receipt_sha256' };
  }
  const expected = computeReceiptDigest(receipt, signingKey);
  if (!safeHexEqual(receipt.receipt_sha256, expected.receipt_sha256)) {
    return { valid: false, reason: 'receipt_sha256 mismatch' };
  }
  if (signingKey && signingKey.length > 0) {
    if (typeof receipt.hmac_sha256 !== 'string' || !HEX_SHA256_RE.test(receipt.hmac_sha256) || !expected.hmac_sha256) {
      return { valid: false, reason: 'missing or malformed hmac_sha256' };
    }
    if (!safeHexEqual(receipt.hmac_sha256, expected.hmac_sha256)) {
      return { valid: false, reason: 'hmac_sha256 mismatch' };
    }
  }
  return { valid: true };
}

const SHELL_META = /[;|&$`<>()\r\n]/;

/**
 * Parse --cmd into a direct exec argv array without invoking any shell.
 * Supports:
 *   1. JSON array string: '["/path/to/bun", "script.js"]'
 *   2. Exact existing file path (even if it contains spaces)
 *   3. Whitespace-delimited argv tokens (rejecting shell metacharacters)
 */
export function parseCustomCommand(rawCmd: string, extraArgs: string[] = [], workspaceRoot?: string): string[] {
  assertNoNullBytes(rawCmd, '--cmd');
  for (const a of extraArgs) assertNoNullBytes(a, '--cmd-arg');

  const trimmed = rawCmd.trim();
  if (!trimmed) throw new FormalVerifyUsageError('EMPTY_CMD', '--cmd cannot be empty');

  const resolvedCmdPath = path.isAbsolute(rawCmd)
    ? rawCmd
    : path.resolve(workspaceRoot ?? process.cwd(), rawCmd);

  let base: string[];
  if (trimmed.startsWith('[')) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      throw new FormalVerifyUsageError('INVALID_CMD_JSON', '--cmd JSON array failed to parse');
    }
    if (!Array.isArray(parsed) || parsed.length === 0 || !parsed.every((x) => typeof x === 'string' && x.length > 0)) {
      throw new FormalVerifyUsageError('INVALID_CMD_JSON', '--cmd JSON must be a non-empty array of strings');
    }
    for (const item of parsed) assertNoNullBytes(item, '--cmd');
    base = parsed;
  } else if (fs.existsSync(resolvedCmdPath) && fs.statSync(resolvedCmdPath).isFile()) {
    base = [resolvedCmdPath];
  } else {
    if (SHELL_META.test(trimmed)) {
      throw new FormalVerifyUsageError(
        'SHELL_META_IN_CMD',
        '--cmd forbids shell metacharacters (;|&$`<>()); pass a JSON string array or repeat --cmd-arg',
      );
    }
    base = trimmed.split(/\s+/).filter(Boolean);
  }

  if (base.length === 0) throw new FormalVerifyUsageError('EMPTY_CMD', '--cmd resolved to an empty argv');
  return [...base, ...extraArgs];
}

const SAFE_BOUND_KEY = /^[a-zA-Z][a-zA-Z0-9_-]{0,31}$/;
const SAFE_BOUND_VAL = /^[a-zA-Z0-9._:-]{1,64}$/;

/** Parse comma-separated key=value bounds safely (no shell characters). */
export function parseBounds(rawBounds?: string): Record<string, string> {
  if (!rawBounds || !rawBounds.trim()) return {};
  assertNoNullBytes(rawBounds, '--bounds');
  const out: Record<string, string> = {};
  for (const entry of rawBounds.split(',')) {
    const part = entry.trim();
    if (!part) continue;
    const eq = part.indexOf('=');
    if (eq <= 0 || eq === part.length - 1) {
      throw new FormalVerifyUsageError('INVALID_BOUNDS', `--bounds entries must be key=value (got "${part}")`);
    }
    const key = part.slice(0, eq).trim();
    const val = part.slice(eq + 1).trim();
    if (!SAFE_BOUND_KEY.test(key) || !SAFE_BOUND_VAL.test(val)) {
      throw new FormalVerifyUsageError('INVALID_BOUNDS', `unsafe key or value in --bounds: "${part}"`);
    }
    out[key] = val;
  }
  return out;
}
