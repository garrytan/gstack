/**
 * e2e-receipt-cli — subcommand runner (run | verify | summarize | import | demo | prune | schema)
 * for bin/gstack-e2e-receipt. Uses observed subprocess capture, bounded chunked
 * pre-write secret scanning, safe report roots, and deterministic receipt writes.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { spawnSync } from './spawn-sync';
import { atomicWriteSync } from './fs-atomic';
import { bunIsolationArgs, bunProjectArgs } from './bun-isolation';
import { resolveSlug, sanitizeSlug } from './bin-context';
import { resolveStateRoot } from './state-root';
import {
  SafeReportRootError, allocateExclusiveRunDir, assertNoUserSymlinks, assertOwnedPath, assertSafeReportRoot,
  ensureGitExcludedTmpSubdir, ensurePrivateDirectory, readOwnedRegularFileBounded, readRegularFileBounded,
} from './safe-report-root';
import {
  DEFAULT_MAX_PARITY_AGE_DAYS, DEFAULT_SCAN_MAX_TOTAL_BYTES, E2E_RECEIPT_SCHEMA,
  computeArtifactSha256, evaluateE2eVerdict, formatE2eError, formatE2eReceiptLine,
  hashRepoConfinedContract, sanitizeInline, scanTextChunked, summarizeE2eReceipt, validateLoopbackTwinUrl,
  type ContractParity, type E2eConfig, type E2eReceipt, type E2eVerdict,
  type ScenarioRecord, type TwinRecord,
} from './e2e-receipt';
import type { E2eResultCode } from './result-codes-e2e';

const GSTACK_ROOT = path.resolve(import.meta.dir, '..');
const DEFAULT_TIMEOUT_MS = 180_000;
const MAX_TIMEOUT_MS = 1_800_000;

const HELP = `gstack-e2e-receipt — observed headless E2E digital-twin receipt verifier

Usage:
  gstack-e2e-receipt run --suite <name> [--config .gstack/e2e.json] [--timeout-ms <ms>] [--out <dir>] [--repo-tmp] [--parity <file>] [--advisory] [--json] [-- <argv...>]
  gstack-e2e-receipt verify <receipt.json> [--tree <sha> | --head <ref>] [--repo <dir>] [--max-parity-age <days>] [--require-live-parity] [--json]
  gstack-e2e-receipt summarize <receipt.json> [--tree <sha> | --head <ref>] [--repo <dir>] [--max-parity-age <days>] [--require-live-parity] [--json]
  gstack-e2e-receipt import --input <file> [--out <dir>] [--repo-tmp] [--json]
  gstack-e2e-receipt demo [--out <dir>] [--json]
  gstack-e2e-receipt prune [--suite <name>] [--keep 5] [--out <dir>] [--repo-tmp] [--json]
  gstack-e2e-receipt schema [--json]

Exit codes: 0 pass · 1 fail / secret / internal · 2 usage / version · 3 required parity unmet · 4 inconclusive`;

function git(cwd: string, args: string[]): { ok: boolean; out: string } {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', timeout: 5000, env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' } });
  return { ok: r.status === 0, out: (r.stdout ?? '').trim() };
}

function repoState(cwd: string, ignoreDir?: string): { repoRoot: string; treeSha: string; headSha?: string; treeDirty: boolean } {
  const top = git(cwd, ['rev-parse', '--show-toplevel']);
  if (!top.ok || !top.out) return { repoRoot: fs.realpathSync(cwd), treeSha: '0'.repeat(40), treeDirty: false };
  const repoRoot = fs.realpathSync(top.out);
  const tree = git(repoRoot, ['rev-parse', 'HEAD^{tree}']);
  const head = git(repoRoot, ['rev-parse', 'HEAD']);
  const dirty = git(repoRoot, ['status', '--porcelain', '-unormal']);
  let relIgnore = '';
  if (ignoreDir) {
    const absIgnore = path.resolve(cwd, ignoreDir);
    if (absIgnore === repoRoot || absIgnore.startsWith(repoRoot + path.sep)) {
      relIgnore = path.relative(repoRoot, absIgnore).replace(/\\/g, '/').replace(/\/+$/, '') + '/';
    }
  }
  const dirtyLines = dirty.ok
    ? dirty.out.split(/\r?\n/).filter(l => {
      if (!l.trim()) return false;
      if (!l.startsWith('?? ')) return true;
      const p = l.slice(3).replace(/^"|"$/g, '').replace(/\\/g, '/');
      return !(relIgnore && (p === relIgnore.slice(0, -1) || p.startsWith(relIgnore)));
    })
    : ['dirty'];
  return {
    repoRoot,
    treeSha: tree.ok && tree.out ? tree.out : '0'.repeat(git(repoRoot, ['rev-parse', '--show-object-format']).out === 'sha256' ? 64 : 40),
    ...(head.ok && head.out ? { headSha: head.out } : {}),
    treeDirty: dirtyLines.length > 0,
  };
}

function parseOpts(args: string[]): { flags: Map<string, string | boolean>; positionals: string[]; cmdArgv: string[] } {
  const sep = args.indexOf('--');
  const head = sep >= 0 ? args.slice(0, sep) : args;
  const cmdArgv = sep >= 0 ? args.slice(sep + 1) : [];
  const flags = new Map<string, string | boolean>();
  const positionals: string[] = [];
  const valueFlags = new Set(['--suite', '--config', '--timeout-ms', '--out', '--parity', '--tree', '--head', '--repo', '--max-parity-age', '--input', '--keep']);
  const boolFlags = new Set(['--json', '--repo-tmp', '--advisory', '--require-live-parity', '--help', '-h']);
  for (let i = 0; i < head.length; i++) {
    const tok = head[i]!;
    if (boolFlags.has(tok)) { flags.set(tok, true); continue; }
    if (valueFlags.has(tok)) {
      if (i + 1 >= head.length) throw { code: 'E2E_USAGE' as E2eResultCode, msg: `missing value for ${tok}` };
      flags.set(tok, head[++i]!); continue;
    }
    if (tok.startsWith('-')) throw { code: 'E2E_USAGE' as E2eResultCode, msg: `unknown flag: ${tok}` };
    positionals.push(tok);
  }
  return { flags, positionals, cmdArgv };
}

/** Load and validate .gstack/e2e.json. */
export function loadE2eConfig(configPath: string): E2eConfig {
  let raw: Record<string, unknown>;
  try { raw = JSON.parse(fs.readFileSync(configPath, 'utf8')); } catch (e) {
    throw { code: 'E2E_USAGE' as E2eResultCode, msg: `invalid JSON in ${configPath}: ${(e as Error).message}` };
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw { code: 'E2E_USAGE' as E2eResultCode, msg: 'config must be a JSON object' };
  if (raw.schema_version !== 1) throw { code: 'E2E_INPUT_VERSION' as E2eResultCode, msg: `unsupported schema_version in ${configPath}` };
  const enforce = raw.enforce ?? 'advisory';
  if (enforce !== 'off' && enforce !== 'advisory' && enforce !== 'fail-closed') {
    throw { code: 'E2E_USAGE' as E2eResultCode, msg: `invalid enforce value "${String(enforce)}" (expected off|advisory|fail-closed)` };
  }
  const suites = raw.suites;
  if (!suites || typeof suites !== 'object' || Array.isArray(suites)) throw { code: 'E2E_USAGE' as E2eResultCode, msg: 'config.suites must be an object' };
  for (const [name, s] of Object.entries(suites as Record<string, unknown>)) {
    const cfg = s as Record<string, unknown>;
    if (!cfg || !Array.isArray(cfg.argv) || cfg.argv.length === 0 || !cfg.argv.every(x => typeof x === 'string')) {
      throw { code: 'E2E_USAGE' as E2eResultCode, msg: `suite "${name}" must define a non-empty string[] argv` };
    }
    if (cfg.cwd !== undefined && (typeof cfg.cwd !== 'string' || cfg.cwd.includes('..') || path.isAbsolute(cfg.cwd))) {
      throw { code: 'E2E_USAGE' as E2eResultCode, msg: `suite "${name}" cwd must be repo-relative without ..` };
    }
  }
  return {
    schema_version: 1,
    enforce,
    max_parity_age_days: typeof raw.max_parity_age_days === 'number' ? raw.max_parity_age_days : DEFAULT_MAX_PARITY_AGE_DAYS,
    require_live_parity: raw.require_live_parity === true,
    suites: suites as E2eConfig['suites'],
  };
}

function readAndScanJson(filePath: string, label: string, asJson: boolean): { ok: true; parsed: Record<string, unknown> } | { ok: false; exit: number } {
  const maxBytes = Number(process.env.GSTACK_E2E_MAX_SCAN_BYTES) || DEFAULT_SCAN_MAX_TOTAL_BYTES;
  const readRes = readRegularFileBounded(filePath, maxBytes);
  if (readRes.oversize) {
    const detail = `${label} exceeded max scan bytes (${readRes.bytes})`;
    emitOutput(asJson, { verdict: { status: 'inconclusive', reason: 'E2E_LOG_OVERSIZE', exit_code: 4, detail } }, '', 'E2E_LOG_OVERSIZE', detail);
    return { ok: false, exit: 4 };
  }
  const rawText = readRes.data.toString('utf8');
  const checkScan = (txt: string, tag: string): number | null => {
    const res = scanTextChunked(txt, tag, { maxTotalBytes: maxBytes });
    if (res.status === 'secret') {
      const detail = `rule=${res.rule} at ${res.location}`;
      emitOutput(asJson, { verdict: { status: 'fail', reason: 'E2E_SECRET_DETECTED', exit_code: 1, detail } }, '', 'E2E_SECRET_DETECTED', detail);
      return 1;
    }
    if (res.status === 'oversize') {
      const detail = `${label} exceeded max scan bytes (${res.bytes})`;
      emitOutput(asJson, { verdict: { status: 'inconclusive', reason: 'E2E_LOG_OVERSIZE', exit_code: 4, detail } }, '', 'E2E_LOG_OVERSIZE', detail);
      return 4;
    }
    return null;
  };
  const rawErr = checkScan(rawText, label);
  if (rawErr !== null) return { ok: false, exit: rawErr };
  let parsed: unknown;
  try { parsed = JSON.parse(rawText); } catch (e) {
    throw { code: 'E2E_USAGE' as E2eResultCode, msg: `invalid JSON in ${filePath}: ${(e as Error).message}` };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw { code: 'E2E_USAGE' as E2eResultCode, msg: `JSON root in ${filePath} must be an object` };
  }
  const decErr = checkScan(JSON.stringify(parsed), `${label}-decoded`);
  if (decErr !== null) return { ok: false, exit: decErr };
  return { ok: true, parsed: parsed as Record<string, unknown> };
}

function resolveRunParent(repoRoot: string, outFlag?: string, repoTmp?: boolean, create = true): string {
  if (outFlag) {
    const safeTarget = assertNoUserSymlinks(outFlag);
    if (!create && !fs.existsSync(safeTarget)) return '';
    if (create) fs.mkdirSync(safeTarget, { recursive: true, mode: 0o700 });
    return assertSafeReportRoot(fs.realpathSync(safeTarget));
  }
  // --repo-tmp allocates under git-excluded .gstack/tmp/e2e-receipts
  if (repoTmp) return ensureGitExcludedTmpSubdir('e2e-receipts', repoRoot).parent;
  const rawStateRoot = resolveStateRoot();
  if (create) fs.mkdirSync(rawStateRoot, { recursive: true, mode: 0o700 });
  if (!fs.existsSync(rawStateRoot)) return '';
  const stateRoot = fs.realpathSync(rawStateRoot);
  const slug = sanitizeSlug(resolveSlug(path.join(GSTACK_ROOT, 'bin', 'gstack-slug')) || path.basename(repoRoot) || 'project');
  const dir = path.join(stateRoot, 'projects', slug, 'e2e-receipts');
  for (const sub of [path.join(stateRoot, 'projects'), path.join(stateRoot, 'projects', slug), dir]) {
    const st = fs.lstatSync(sub, { throwIfNoEntry: false });
    if (st && st.isSymbolicLink()) throw new SafeReportRootError('Linked report root');
  }
  if (!create && !fs.existsSync(dir)) return '';
  if (create) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return assertSafeReportRoot(fs.realpathSync(dir));
}

const STRIPPED_LIVE_SECRET_ENVS = new Set([
  'STRIPE_SECRET_KEY', 'STRIPE_API_KEY', 'SLACK_BOT_TOKEN', 'SLACK_TOKEN',
  'GITHUB_TOKEN', 'GH_TOKEN', 'LINEAR_API_KEY', 'SENDGRID_API_KEY',
  'TWILIO_AUTH_TOKEN', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY',
  'AWS_SECRET_ACCESS_KEY', 'AWS_SESSION_TOKEN',
]);

function buildChildEnv(obsDir: string, runId: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (!STRIPPED_LIVE_SECRET_ENVS.has(k)) env[k] = v;
  }
  env.GSTACK_E2E_OBS_DIR = obsDir;
  env.GSTACK_E2E_RUN_ID = runId;
  return env;
}

function killProcessTree(pid: number | undefined, sig: 'SIGTERM' | 'SIGKILL'): void {
  if (!pid) return;
  if (process.platform === 'win32') {
    if (sig === 'SIGKILL') spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { timeout: 5000 });
    else try { process.kill(pid, sig); } catch {}
    return;
  }
  try { process.kill(-pid, sig); } catch {}
}

function prepareSpawnArgv(argv: string[]): string[] {
  const base = path.basename(argv[0]!).toLowerCase();
  if ((base === 'bun' || base === 'bun.exe') && !argv.includes('--no-env-file')) {
    return [argv[0]!, ...bunProjectArgs(), ...argv.slice(1)];
  }
  return argv;
}

async function runProcessBounded(
  argv: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
  maxBytes: number,
): Promise<{ exitCode: number; signal: string | null; timedOut: boolean; durationMs: number; stdout: string; stderr: string; stdoutBytes: number; stderrBytes: number; oversize: boolean }> {
  const started = Date.now();
  const spawnArgv = prepareSpawnArgv(argv);
  return new Promise((resolve, reject) => {
    const child = spawn(spawnArgv[0]!, spawnArgv.slice(1), {
      cwd, env, shell: false, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'],
    });
    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let oversize = false;
    let timedOut = false;
    let settled = false;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    let drainTimer: ReturnType<typeof setTimeout> | undefined;
    const onSigInt = () => killProcessTree(child.pid, 'SIGTERM');
    const onSigTerm = () => killProcessTree(child.pid, 'SIGTERM');
    process.on('SIGINT', onSigInt);
    process.on('SIGTERM', onSigTerm);
    const cleanupSignals = () => {
      process.off('SIGINT', onSigInt);
      process.off('SIGTERM', onSigTerm);
    };
    const finish = (code: number | null, signal: NodeJS.Signals | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      if (killTimer) clearTimeout(killTimer);
      if (drainTimer) clearTimeout(drainTimer);
      cleanupSignals();
      killProcessTree(child.pid, 'SIGKILL');
      child.stdout?.destroy();
      child.stderr?.destroy();
      resolve({
        exitCode: code ?? (signal ? 1 : 0),
        signal: signal ?? null,
        timedOut,
        durationMs: Date.now() - started,
        stdout: Buffer.concat(outChunks).toString('utf8'),
        stderr: Buffer.concat(errChunks).toString('utf8'),
        stdoutBytes, stderrBytes, oversize,
      });
    };
    const deadline = setTimeout(() => {
      timedOut = true;
      killProcessTree(child.pid, 'SIGTERM');
      killTimer = setTimeout(() => {
        killProcessTree(child.pid, 'SIGKILL');
        drainTimer = setTimeout(() => finish(1, 'SIGKILL'), 250);
      }, 1000);
    }, timeoutMs);
    child.stdout?.on('data', (chunk: Buffer) => {
      stdoutBytes += chunk.length;
      if (stdoutBytes <= maxBytes) outChunks.push(chunk); else oversize = true;
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderrBytes += chunk.length;
      if (stderrBytes <= maxBytes) errChunks.push(chunk); else oversize = true;
    });
    child.on('error', err => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      if (killTimer) clearTimeout(killTimer);
      if (drainTimer) clearTimeout(drainTimer);
      cleanupSignals();
      reject(err);
    });
    child.on('exit', (code, signal) => {
      killProcessTree(child.pid, timedOut ? 'SIGKILL' : 'SIGTERM');
      drainTimer = setTimeout(() => finish(code, signal), 250);
    });
    child.on('close', (code, signal) => finish(code, signal));
  });
}

function parseObsDir(runDir: string, repoRoot: string, parityOverride: Record<string, ContractParity>, maxBytes: number): {
  twins: TwinRecord[]; scenarios: ScenarioRecord[]; noClaim: string;
  liveSmoke: E2eReceipt['live_smoke']; rawObs: string; oversize: boolean; malformed: boolean;
} {
  const obsDir = path.join(runDir, 'obs');
  const twinsMap = new Map<string, TwinRecord>();
  const scenarios: ScenarioRecord[] = [];
  let noClaim = '';
  let liveSmoke: E2eReceipt['live_smoke'] = { source: 'none' };
  const rawParts: string[] = [];
  let cumBytes = 0;
  let oversize = false;
  let malformed = false;

  const getTwin = (service: string): TwinRecord => {
    let t = twinsMap.get(service);
    if (!t) {
      t = {
        service, engine: 'custom-http', base_url_env: '', expected_requests: '>=1', requests_observed: 0,
        contract_manifest: [], strict_contract_validation: false, contract_violations: 0, unmatched_routes: 0,
        violation_details: [], contract_parity: { status: 'local-only', operations_verified: [] },
      };
      twinsMap.set(service, t);
    }
    return t;
  };

  if (fs.existsSync(obsDir)) {
    const files = fs.readdirSync(obsDir).filter(f => f.endsWith('.ndjson') || f.endsWith('.jsonl')).sort();
    for (const file of files) {
      const bounded = readOwnedRegularFileBounded(runDir, path.join('obs', file), Math.max(0, maxBytes - cumBytes));
      if (bounded.oversize) { oversize = true; break; }
      cumBytes += bounded.data.length;
      const content = bounded.data.toString('utf8');
      rawParts.push(content);
      for (const line of content.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        let parsed: unknown;
        try { parsed = JSON.parse(trimmed); } catch { malformed = true; continue; }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) { malformed = true; continue; }
        const rec = parsed as Record<string, unknown>;
        const kind = rec.type;
        if (kind === 'twin_meta') {
          if (typeof rec.service !== 'string' || !rec.service) { malformed = true; continue; }
          const t = getTwin(rec.service);
          if (typeof rec.engine === 'string') t.engine = rec.engine as TwinRecord['engine'];
          if (typeof rec.base_url_env === 'string') t.base_url_env = rec.base_url_env;
          if (typeof rec.base_url === 'string' && (!t.base_url || validateLoopbackTwinUrl(t.base_url).ok)) t.base_url = rec.base_url;
          if (rec.expected_requests !== undefined) t.expected_requests = rec.expected_requests as TwinRecord['expected_requests'];
          if (typeof rec.strict_contract_validation === 'boolean') t.strict_contract_validation = rec.strict_contract_validation;
          if (rec.contract_manifest !== undefined) {
            if (!Array.isArray(rec.contract_manifest) || rec.contract_manifest.some(m => !m || typeof m !== 'object' || typeof (m as Record<string, unknown>).path !== 'string' || typeof (m as Record<string, unknown>).kind !== 'string')) {
              malformed = true; continue;
            }
            t.contract_manifest = rec.contract_manifest as TwinRecord['contract_manifest'];
          }
          if (rec.contract_parity && typeof rec.contract_parity === 'object') t.contract_parity = rec.contract_parity as ContractParity;
        } else if (kind === 'twin_request') {
          if (typeof rec.service !== 'string' || !rec.service) { malformed = true; continue; }
          const t = getTwin(rec.service);
          t.requests_observed += 1;
          const reqUrl = typeof rec.base_url === 'string' ? rec.base_url : typeof rec.url === 'string' ? rec.url : undefined;
          if (reqUrl && (!t.base_url || !validateLoopbackTwinUrl(reqUrl).ok)) t.base_url = reqUrl;
        } else if (kind === 'twin_violation') {
          if (typeof rec.service !== 'string' || !rec.service) { malformed = true; continue; }
          const t = getTwin(rec.service);
          t.contract_violations += 1;
          t.violation_details = t.violation_details ?? [];
          t.violation_details.push({
            route: String(rec.route ?? ''), method: String(rec.method ?? ''),
            ...(typeof rec.pointer === 'string' ? { pointer: rec.pointer } : {}),
            detail: String(rec.detail ?? 'contract violation'),
            ...(typeof rec.status === 'number' ? { status: rec.status } : {}),
          });
        } else if (kind === 'twin_unmatched') {
          if (typeof rec.service !== 'string' || !rec.service) { malformed = true; continue; }
          getTwin(rec.service).unmatched_routes += 1;
        } else if (kind === 'scenario') {
          if (typeof rec.id !== 'string' || !rec.id || typeof rec.status !== 'string') { malformed = true; continue; }
          scenarios.push({
            id: rec.id, status: rec.status as ScenarioRecord['status'],
            ...(typeof rec.assertions_passed === 'number' ? { assertions_passed: rec.assertions_passed } : {}),
            ...(typeof rec.assertions_failed === 'number' ? { assertions_failed: rec.assertions_failed } : {}),
            ...(typeof rec.duration_ms === 'number' ? { duration_ms: rec.duration_ms } : {}),
            ...(typeof rec.detail === 'string' ? { detail: rec.detail } : {}),
          });
        } else if (kind === 'run_meta') {
          if (rec.no_claim !== undefined && typeof rec.no_claim !== 'string') { malformed = true; continue; }
          if (typeof rec.no_claim === 'string') noClaim = rec.no_claim;
          if (rec.live_smoke && typeof rec.live_smoke === 'object') liveSmoke = rec.live_smoke as E2eReceipt['live_smoke'];
        }
      }
    }
  }

  for (const t of twinsMap.values()) {
    if (parityOverride[t.service]) t.contract_parity = parityOverride[t.service]!;
    t.contract_manifest = t.contract_manifest.map(entry => {
      if (entry.sha256) return entry;
      const hashed = hashRepoConfinedContract(repoRoot, entry.path);
      return { ...entry, sha256: hashed.ok ? hashed.sha256 : '' };
    });
    if (t.violation_details && t.violation_details.length === 0) delete t.violation_details;
  }
  return { twins: [...twinsMap.values()], scenarios, noClaim, liveSmoke, rawObs: rawParts.join('\n'), oversize, malformed };
}

function parseFallbackScenarios(output: string): ScenarioRecord[] {
  const rows: ScenarioRecord[] = [];
  for (const line of output.split(/\r?\n/)) {
    const bunMatch = /^\((pass|fail|skip)\)\s+(.+?)(?:\s+\[[\d.]+m?s\])?\s*$/.exec(line.trim());
    if (bunMatch) {
      rows.push({ id: bunMatch[2]!.trim(), status: bunMatch[1] as ScenarioRecord['status'] });
      continue;
    }
    const tapMatch = /^(ok|not ok)\s+\d+\s*(?:-\s*)?(.*)$/.exec(line.trim());
    if (tapMatch) {
      const rawDesc = (tapMatch[2] ?? '').trim();
      const directive = /#\s*(skip|todo)\b/i.exec(rawDesc);
      const id = rawDesc.replace(/\s*#.*$/, '').trim() || `tap-${rows.length + 1}`;
      rows.push({ id, status: directive ? 'skip' : (tapMatch[1] === 'ok' ? 'pass' : 'fail') });
    }
  }
  return rows;
}

function renderReceiptMarkdown(receipt: E2eReceipt): string {
  const summary = summarizeE2eReceipt(receipt, receipt.verdict);
  const sentinel = formatE2eReceiptLine(receipt, receipt.verdict);
  const rows = receipt.scenarios.map(s => `| ${sanitizeInline(s.id, 120)} | ${sanitizeInline(String(s.status), 16)} | ${s.assertions_passed ?? 0} | ${s.assertions_failed ?? 0} |`).join('\n');
  return [
    `# E2E Receipt: ${receipt.suite}`, '', sentinel, '', summary, '',
    '## Scenarios', '', '| Scenario | Status | Passed | Failed |', '|---|---:|---:|---:|',
    rows || '| (none) | fail | 0 | 0 |', '',
  ].join('\n');
}

function emitOutput(asJson: boolean, payload: Record<string, unknown>, text: string, errCode?: E2eResultCode, errDetail?: string): void {
  if (asJson) {
    process.stdout.write(JSON.stringify(payload) + '\n');
    if (errCode) process.stderr.write(formatE2eError(errCode, errDetail) + '\n');
    return;
  }
  if (text) process.stdout.write(text + '\n');
  if (errCode) process.stderr.write(formatE2eError(errCode, errDetail) + '\n');
}

async function cmdRun(args: string[], cwdOverride?: string): Promise<{ exit: number; receiptPath?: string; receipt?: E2eReceipt; verdict?: E2eVerdict }> {
  const { flags, cmdArgv } = parseOpts(args);
  const asJson = flags.get('--json') === true;
  const advisory = flags.get('--advisory') === true;
  const suite = typeof flags.get('--suite') === 'string' ? (flags.get('--suite') as string) : '';
  if (!suite) throw { code: 'E2E_USAGE' as E2eResultCode, msg: 'run requires --suite <name>' };
  const baseCwd = cwdOverride ?? process.cwd();
  const outFlag = typeof flags.get('--out') === 'string' ? (flags.get('--out') as string) : undefined;
  const repo = repoState(baseCwd, outFlag);
  const cfgPath = typeof flags.get('--config') === 'string' ? path.resolve(baseCwd, flags.get('--config') as string) : path.join(repo.repoRoot, '.gstack', 'e2e.json');
  const config = fs.existsSync(cfgPath) ? loadE2eConfig(cfgPath) : null;
  const suiteCfg = config?.suites[suite];
  const argv = cmdArgv.length > 0 ? cmdArgv : (suiteCfg?.argv ?? []);
  if (argv.length === 0) throw { code: 'E2E_USAGE' as E2eResultCode, msg: `no command for suite "${suite}"; pass -- <argv...> or configure .gstack/e2e.json` };
  const runCwd = suiteCfg?.cwd ? path.resolve(repo.repoRoot, suiteCfg.cwd) : repo.repoRoot;
  const timeoutFlag = flags.get('--timeout-ms');
  const timeoutMs = timeoutFlag ? Number(timeoutFlag) : (suiteCfg?.timeout_ms ?? DEFAULT_TIMEOUT_MS);
  if (!Number.isFinite(timeoutMs) || timeoutMs < 100 || timeoutMs > MAX_TIMEOUT_MS) {
    throw { code: 'E2E_USAGE' as E2eResultCode, msg: `--timeout-ms must be between 100 and ${MAX_TIMEOUT_MS}` };
  }

  let parityOverride: Record<string, ContractParity> = {};
  if (typeof flags.get('--parity') === 'string') {
    const rawParity = JSON.parse(fs.readFileSync(path.resolve(baseCwd, flags.get('--parity') as string), 'utf8'));
    parityOverride = (rawParity.twins && typeof rawParity.twins === 'object' ? rawParity.twins : rawParity) as Record<string, ContractParity>;
  }

  const runId = randomBytes(6).toString('hex');
  const parent = resolveRunParent(repo.repoRoot, outFlag, flags.get('--repo-tmp') === true);
  const runDir = allocateExclusiveRunDir(parent, suite, runId);
  let obsDir = '';
  let proc: Awaited<ReturnType<typeof runProcessBounded>>;
  let obs: ReturnType<typeof parseObsDir>;
  let repoAfter: ReturnType<typeof repoState>;
  const maxScanBytes = Number(process.env.GSTACK_E2E_MAX_SCAN_BYTES) || DEFAULT_SCAN_MAX_TOTAL_BYTES;
  try {
    obsDir = ensurePrivateDirectory(runDir, 'obs', true);
    proc = await runProcessBounded(argv, runCwd, buildChildEnv(obsDir, runId), timeoutMs, maxScanBytes);
    repoAfter = repoState(baseCwd, outFlag);
    obs = parseObsDir(runDir, repo.repoRoot, parityOverride, maxScanBytes);
  } catch (err) {
    fs.rmSync(runDir, { recursive: true, force: true });
    throw err;
  } finally {
    if (obsDir) fs.rmSync(obsDir, { recursive: true, force: true });
  }
  const treeDirty = repo.treeDirty || repoAfter.treeDirty || repoAfter.treeSha !== repo.treeSha || repoAfter.headSha !== repo.headSha;
  const scenarios = obs.scenarios.length > 0 ? obs.scenarios : parseFallbackScenarios(proc.stdout + '\n' + proc.stderr);

  const scanTargets: Array<[string, string]> = [['stdout', proc.stdout], ['stderr', proc.stderr], ['obs', obs.rawObs]];
  let logOversize = proc.oversize || obs.oversize;
  for (const [label, text] of scanTargets) {
    const res = scanTextChunked(text, label, { maxTotalBytes: maxScanBytes });
    if (res.status === 'secret') {
      fs.rmSync(runDir, { recursive: true, force: true });
      const detail = `rule=${res.rule} at ${res.location}`;
      emitOutput(asJson, { verdict: { status: 'fail', reason: 'E2E_SECRET_DETECTED', exit_code: 1, detail } }, '', 'E2E_SECRET_DETECTED', detail);
      return { exit: 1 };
    }
    if (res.status === 'oversize') logOversize = true;
  }

  const mode = process.env.CI === 'true' || process.env.GITHUB_ACTIONS === 'true' ? 'ci' : 'observed';
  let body: Omit<E2eReceipt, 'artifact_sha256' | 'verdict'> = {
    schema_version: 1, kind: 'e2e-receipt', run_id: runId, suite, execution_mode: mode, recorded_at: new Date().toISOString(),
    repo: { tree_sha: repo.treeSha, ...(repo.headSha ? { head_sha: repo.headSha } : {}), tree_dirty: treeDirty },
    command: {
      argv, cwd: path.relative(repo.repoRoot, runCwd) || '.', exit_code: proc.exitCode, signal: proc.signal,
      timed_out: proc.timedOut, duration_ms: proc.durationMs, stdout_bytes: proc.stdoutBytes, stderr_bytes: proc.stderrBytes,
      ...(logOversize ? { log_oversize: true } : {}), ...(obs.malformed ? { obs_malformed: true } : {}),
    },
    expected_scenarios: suiteCfg?.expected_scenarios ?? [],
    required_twins: suiteCfg?.required_twins ?? [],
    scenarios, twins: obs.twins, live_smoke: obs.liveSmoke, no_claim: obs.noClaim,
  };
  const metaScan = scanTextChunked(JSON.stringify(body), 'metadata', { maxTotalBytes: maxScanBytes });
  if (metaScan.status === 'secret') {
    fs.rmSync(runDir, { recursive: true, force: true });
    const detail = `rule=${metaScan.rule} at ${metaScan.location}`;
    emitOutput(asJson, { verdict: { status: 'fail', reason: 'E2E_SECRET_DETECTED', exit_code: 1, detail } }, '', 'E2E_SECRET_DETECTED', detail);
    return { exit: 1 };
  }
  if (metaScan.status === 'oversize') logOversize = true;
  if (logOversize) {
    fs.rmSync(obsDir, { recursive: true, force: true });
    body = {
      ...body,
      command: { ...body.command, argv: [argv[0] ?? 'command', '<redacted-oversize>'], log_oversize: true },
      expected_scenarios: [], required_twins: [], scenarios: [], twins: [],
      live_smoke: { source: 'none' }, no_claim: '',
    };
  }

  const artifactSha = computeArtifactSha256(body);
  const draft: E2eReceipt = { ...body, artifact_sha256: artifactSha, verdict: { status: 'fail', reason: 'E2E_INTERNAL', exit_code: 1 } };
  const maxAge = flags.get('--max-parity-age') !== undefined ? Number(flags.get('--max-parity-age')) : (config?.max_parity_age_days ?? DEFAULT_MAX_PARITY_AGE_DAYS);
  if (!Number.isFinite(maxAge) || maxAge < 0) throw { code: 'E2E_USAGE' as E2eResultCode, msg: '--max-parity-age must be a non-negative number' };
  const verdict = evaluateE2eVerdict(draft, {
    repoRoot: repo.repoRoot,
    maxParityAgeDays: maxAge,
    requireLiveParity: flags.get('--require-live-parity') === true || config?.require_live_parity === true,
  });
  const receipt: E2eReceipt = { ...draft, verdict };
  const receiptPath = assertOwnedPath(runDir, 'e2e-receipt.json');
  atomicWriteSync(receiptPath, JSON.stringify(receipt, null, 2) + '\n', { mode: 0o600, noReplace: true });
  atomicWriteSync(assertOwnedPath(runDir, 'e2e-receipt.md'), renderReceiptMarkdown(receipt), { mode: 0o600, noReplace: true });
  if (!logOversize) {
    atomicWriteSync(assertOwnedPath(runDir, 'stdout.log'), proc.stdout, { mode: 0o600, noReplace: true });
    atomicWriteSync(assertOwnedPath(runDir, 'stderr.log'), proc.stderr, { mode: 0o600, noReplace: true });
  }
  const sentinel = formatE2eReceiptLine(receipt, verdict);
  const errCode = verdict.reason === 'none' ? undefined : verdict.reason;
  emitOutput(asJson, { sentinel, receipt_path: receiptPath, receipt, verdict }, `${sentinel}\nRECEIPT_PATH: ${receiptPath}`, errCode, verdict.detail);
  return { exit: advisory ? 0 : verdict.exit_code, receiptPath, receipt, verdict };
}

function cmdVerifyOrSummarize(args: string[], summarize: boolean): number {
  const { flags, positionals } = parseOpts(args);
  const asJson = flags.get('--json') === true;
  const file = positionals[0];
  if (!file) throw { code: 'E2E_USAGE' as E2eResultCode, msg: `${summarize ? 'summarize' : 'verify'} requires <receipt.json>` };
  if (!fs.existsSync(file)) throw { code: 'E2E_MISSING_RUN' as E2eResultCode, msg: `receipt not found: ${file}` };
  const loaded = readAndScanJson(file, 'receipt', asJson);
  if (!loaded.ok) return loaded.exit;
  const receipt = loaded.parsed as unknown as E2eReceipt;
  if ((receipt as unknown as Record<string, unknown>).schema_version !== 1 || receipt.kind !== 'e2e-receipt') {
    throw { code: 'E2E_INPUT_VERSION' as E2eResultCode, msg: `unsupported receipt schema_version in ${file}` };
  }
  const repoFlag = typeof flags.get('--repo') === 'string' ? path.resolve(flags.get('--repo') as string) : undefined;
  const top = repoFlag ? { ok: true, out: repoFlag } : git(process.cwd(), ['rev-parse', '--show-toplevel']);
  const repoRoot = top.ok && top.out ? fs.realpathSync(top.out) : undefined;
  let expectedTreeSha = typeof flags.get('--tree') === 'string' ? (flags.get('--tree') as string) : undefined;
  if (!expectedTreeSha && typeof flags.get('--head') === 'string') {
    const resolved = git(repoRoot ?? process.cwd(), ['rev-parse', `${flags.get('--head') as string}^{tree}`]);
    if (!resolved.ok || !resolved.out) throw { code: 'E2E_USAGE' as E2eResultCode, msg: `cannot resolve tree for --head ${String(flags.get('--head'))}` };
    expectedTreeSha = resolved.out;
  }
  const cfgPath = typeof flags.get('--config') === 'string'
    ? path.resolve(flags.get('--config') as string)
    : (repoRoot ? path.join(repoRoot, '.gstack', 'e2e.json') : undefined);
  const config = cfgPath && fs.existsSync(cfgPath) ? loadE2eConfig(cfgPath) : null;
  const suiteCfg = config?.suites[receipt.suite];
  const maxAge = flags.get('--max-parity-age') !== undefined
    ? Number(flags.get('--max-parity-age'))
    : (config?.max_parity_age_days ?? DEFAULT_MAX_PARITY_AGE_DAYS);
  if (!Number.isFinite(maxAge) || maxAge < 0) throw { code: 'E2E_USAGE' as E2eResultCode, msg: '--max-parity-age must be a non-negative number' };
  const requireLiveParity = flags.get('--require-live-parity') === true || config?.require_live_parity === true;
  const verdict = evaluateE2eVerdict(receipt, {
    expectedTreeSha, repoRoot, maxParityAgeDays: maxAge, requireLiveParity,
    checkArtifactHash: true, requireRepoForPins: true,
    configExpectedScenarios: suiteCfg?.expected_scenarios,
    configRequiredTwins: suiteCfg?.required_twins,
  });
  const sentinel = formatE2eReceiptLine(receipt, verdict);
  const summary = summarize ? summarizeE2eReceipt(receipt, verdict, { maxParityAgeDays: maxAge }) : '';
  const errCode = verdict.reason === 'none' ? undefined : verdict.reason;
  emitOutput(asJson, summarize ? { sentinel, summary, verdict, receipt } : { sentinel, verdict, receipt }, summarize ? summary : sentinel, errCode, verdict.detail);
  return verdict.exit_code;
}

function cmdImport(args: string[]): number {
  const { flags } = parseOpts(args);
  const asJson = flags.get('--json') === true;
  const input = typeof flags.get('--input') === 'string' ? (flags.get('--input') as string) : '';
  if (!input) throw { code: 'E2E_USAGE' as E2eResultCode, msg: 'import requires --input <file>' };
  const loaded = readAndScanJson(input, 'import', asJson);
  if (!loaded.ok) return loaded.exit;
  const parsed = loaded.parsed;
  if (parsed.schema_version !== undefined && parsed.schema_version !== 1) throw { code: 'E2E_INPUT_VERSION' as E2eResultCode, msg: 'unsupported schema_version' };
  const repo = repoState(process.cwd());
  const runId = randomBytes(6).toString('hex');
  const suite = typeof parsed.suite === 'string' && parsed.suite ? parsed.suite : 'imported';
  const body: Omit<E2eReceipt, 'artifact_sha256' | 'verdict'> = {
    schema_version: 1, kind: 'e2e-receipt', run_id: runId, suite, execution_mode: 'self-reported', recorded_at: new Date().toISOString(),
    repo: { tree_sha: repo.treeSha, ...(repo.headSha ? { head_sha: repo.headSha } : {}), tree_dirty: repo.treeDirty },
    command: { argv: ['imported'], cwd: '.', exit_code: 0, signal: null, timed_out: false, duration_ms: 0, stdout_bytes: 0, stderr_bytes: 0 },
    expected_scenarios: Array.isArray(parsed.expected_scenarios) ? (parsed.expected_scenarios as string[]) : [],
    required_twins: Array.isArray(parsed.required_twins) ? (parsed.required_twins as string[]) : [],
    scenarios: Array.isArray(parsed.scenarios) ? (parsed.scenarios as ScenarioRecord[]) : [],
    twins: Array.isArray(parsed.twins) ? (parsed.twins as TwinRecord[]) : [],
    live_smoke: (parsed.live_smoke as E2eReceipt['live_smoke']) ?? { source: 'none' },
    no_claim: typeof parsed.no_claim === 'string' ? parsed.no_claim : '',
  };
  const draft: E2eReceipt = { ...body, artifact_sha256: computeArtifactSha256(body), verdict: { status: 'inconclusive', reason: 'E2E_SELF_REPORTED', exit_code: 4 } };
  const verdict = evaluateE2eVerdict(draft, { repoRoot: repo.repoRoot });
  const receipt: E2eReceipt = { ...draft, verdict };
  const parent = resolveRunParent(repo.repoRoot, typeof flags.get('--out') === 'string' ? (flags.get('--out') as string) : undefined, flags.get('--repo-tmp') === true);
  const runDir = allocateExclusiveRunDir(parent, suite, runId);
  const receiptPath = assertOwnedPath(runDir, 'e2e-receipt.json');
  atomicWriteSync(receiptPath, JSON.stringify(receipt, null, 2) + '\n', { mode: 0o600, noReplace: true });
  atomicWriteSync(assertOwnedPath(runDir, 'e2e-receipt.md'), renderReceiptMarkdown(receipt), { mode: 0o600, noReplace: true });
  const sentinel = formatE2eReceiptLine(receipt, verdict);
  const errCode = verdict.reason === 'none' ? undefined : verdict.reason;
  emitOutput(asJson, { sentinel, receipt_path: receiptPath, receipt, verdict }, `${sentinel}\nRECEIPT_PATH: ${receiptPath}`, errCode, verdict.detail);
  return verdict.exit_code;
}

async function cmdDemo(args: string[]): Promise<number> {
  const { flags } = parseOpts(args);
  const asJson = flags.get('--json') === true;
  const fixtureSrc = path.join(GSTACK_ROOT, 'test', 'fixtures', 'digital-twin', 'stripe-webhook');
  if (!fs.existsSync(fixtureSrc)) throw { code: 'E2E_INTERNAL' as E2eResultCode, msg: `bundled demo fixture missing at ${fixtureSrc}` };
  const keepOut = typeof flags.get('--out') === 'string' ? (flags.get('--out') as string) : undefined;
  const workBase = keepOut ? assertNoUserSymlinks(keepOut) : fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-e2e-demo-')));
  fs.mkdirSync(workBase, { recursive: true, mode: 0o700 });
  const demoRepo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-e2e-demo-repo-')));
  const outDir = path.join(workBase, 'receipts');
  fs.cpSync(fixtureSrc, demoRepo, { recursive: true });
  fs.mkdirSync(outDir, { recursive: true, mode: 0o700 });

  const gitEnv = { ...process.env, GIT_OPTIONAL_LOCKS: '0' };
  const g1 = spawnSync('git', ['init', '-q'], { cwd: demoRepo, encoding: 'utf8', timeout: 5000, env: gitEnv });
  if (g1.status !== 0) throw { code: 'E2E_INTERNAL' as E2eResultCode, msg: 'demo git init failed' };
  fs.appendFileSync(path.join(demoRepo, '.git', 'config'), '[user]\n\tname = Demo Runner\n\temail = demo@example.test\n');
  const g2 = spawnSync('git', ['add', '.'], { cwd: demoRepo, encoding: 'utf8', timeout: 5000, env: gitEnv });
  const g3 = spawnSync('git', ['-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', 'commit', '-q', '-m', 'Seed Stripe webhook digital twin demo'], { cwd: demoRepo, encoding: 'utf8', timeout: 5000, env: gitEnv });
  if (g2.status !== 0 || g3.status !== 0) throw { code: 'E2E_INTERNAL' as E2eResultCode, msg: 'demo git seed commit failed' };

  const driver = path.join(demoRepo, 'app-driver.ts');
  const runPhase = async (label: string, drift: boolean) => {
    const prev = process.env.GSTACK_DEMO_SEED_DRIFT;
    if (drift) process.env.GSTACK_DEMO_SEED_DRIFT = '1'; else delete process.env.GSTACK_DEMO_SEED_DRIFT;
    const origOut = process.stdout.write.bind(process.stdout);
    const origErr = process.stderr.write.bind(process.stderr);
    process.stdout.write = () => true;
    process.stderr.write = () => true;
    try {
      const res = await cmdRun(['--suite', label, '--out', outDir, '--', process.execPath, ...bunIsolationArgs(), driver], demoRepo);
      return res;
    } finally {
      process.stdout.write = origOut;
      process.stderr.write = origErr;
      if (prev === undefined) delete process.env.GSTACK_DEMO_SEED_DRIFT; else process.env.GSTACK_DEMO_SEED_DRIFT = prev;
    }
  };

  try {
    const p1 = await runPhase('stripe-demo', false);
    const p2 = await runPhase('stripe-demo', true);
    const p3 = await runPhase('stripe-demo', false);
    const sameSha = Boolean(p1.receipt?.artifact_sha256 && p1.receipt.artifact_sha256 === p3.receipt?.artifact_sha256);
    const ok = p1.exit === 0 && p2.exit === 1 && p2.verdict?.reason === 'E2E_CONTRACT_VIOLATION' && p3.exit === 0 && sameSha;
    const phases = [
      { phase: 'clean-pass', sentinel: p1.receipt ? formatE2eReceiptLine(p1.receipt, p1.verdict!) : '', exit_code: p1.exit },
      { phase: 'seeded-drift', sentinel: p2.receipt ? formatE2eReceiptLine(p2.receipt, p2.verdict!) : '', exit_code: p2.exit, detail: p2.verdict?.detail ?? '' },
      { phase: 'restored-pass', sentinel: p3.receipt ? formatE2eReceiptLine(p3.receipt, p3.verdict!) : '', exit_code: p3.exit },
    ];
    const text = [
      'Digital Twin Offline Demo (Stripe checkout + webhook credit ledger, 0 network, 0 keys):',
      `1) Clean run:      ${phases[0]!.sentinel}`,
      `2) Seeded drift:   ${phases[1]!.sentinel} (${phases[1]!.detail})`,
      `3) Drift fixed:    ${phases[2]!.sentinel}`,
    ].join('\n');
    emitOutput(asJson, { ok, phases, out_dir: keepOut ? outDir : undefined }, text, ok ? undefined : 'E2E_INTERNAL', ok ? undefined : 'demo phases did not match pass -> E2E_CONTRACT_VIOLATION -> pass');
    return ok ? 0 : 1;
  } finally {
    fs.rmSync(demoRepo, { recursive: true, force: true });
    if (!keepOut) fs.rmSync(workBase, { recursive: true, force: true });
  }
}

function cmdPrune(args: string[]): number {
  const { flags } = parseOpts(args);
  const asJson = flags.get('--json') === true;
  const keep = flags.get('--keep') !== undefined ? Number(flags.get('--keep')) : 5;
  if (!Number.isInteger(keep) || keep < 0) throw { code: 'E2E_USAGE' as E2eResultCode, msg: '--keep must be a non-negative integer' };
  const rawSuiteFilter = typeof flags.get('--suite') === 'string' ? (flags.get('--suite') as string) : undefined;
  const suiteFilter = rawSuiteFilter ? (rawSuiteFilter.replace(/[^a-zA-Z0-9._-]/g, '-') || 'run') : undefined;
  const repo = repoState(process.cwd());
  const parent = resolveRunParent(repo.repoRoot, typeof flags.get('--out') === 'string' ? (flags.get('--out') as string) : undefined, flags.get('--repo-tmp') === true, false);
  if (!parent) {
    emitOutput(asJson, { kept_per_suite: keep, removed_count: 0, removed: [] }, `Pruned 0 old E2E receipt run(s) (kept newest ${keep} per suite).`);
    return 0;
  }
  const safeParent = assertSafeReportRoot(parent);
  const groups = new Map<string, Array<{ name: string; mtimeMs: number }>>();
  for (const entry of fs.readdirSync(safeParent, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
    const match = /^(.+)-\d{8}T\d{6}Z-[a-f0-9]{6,}(?:-\d+)?$/.exec(entry.name);
    if (!match) continue;
    const receiptMarker = path.join(safeParent, entry.name, 'e2e-receipt.json');
    if (!fs.existsSync(receiptMarker) || fs.lstatSync(receiptMarker).isSymbolicLink()) continue;
    const suiteName = match[1]!;
    if (suiteFilter && suiteName !== suiteFilter) continue;
    const stat = fs.lstatSync(path.join(safeParent, entry.name));
    const list = groups.get(suiteName) ?? [];
    list.push({ name: entry.name, mtimeMs: stat.mtimeMs });
    groups.set(suiteName, list);
  }
  const removed: string[] = [];
  for (const list of groups.values()) {
    list.sort((a, b) => b.mtimeMs - a.mtimeMs || b.name.localeCompare(a.name));
    for (const old of list.slice(keep)) {
      const target = assertOwnedPath(safeParent, old.name);
      fs.rmSync(target, { recursive: true, force: true });
      removed.push(old.name);
    }
  }
  emitOutput(asJson, { kept_per_suite: keep, removed_count: removed.length, removed }, `Pruned ${removed.length} old E2E receipt run(s) (kept newest ${keep} per suite).`);
  return 0;
}

export async function e2eReceiptMain(args: string[]): Promise<number> {
  const sepIdx = args.indexOf('--');
  const cliArgs = sepIdx >= 0 ? args.slice(0, sepIdx) : args;
  const [sub, ...rest] = args;
  const wantsJson = cliArgs.includes('--json');
  if (!sub || cliArgs.includes('--help') || cliArgs.includes('-h')) {
    emitOutput(wantsJson, { usage: HELP }, HELP);
    return 0;
  }
  try {
    if (sub === 'schema') {
      const doc = { $schema: 'https://json-schema.org/draft/2020-12/schema', title: 'gstack e2e-receipt v1', ...E2E_RECEIPT_SCHEMA };
      process.stdout.write((wantsJson ? JSON.stringify(doc) : JSON.stringify(doc, null, 2)) + '\n');
      return 0;
    }
    if (sub === 'run') return (await cmdRun(rest)).exit;
    if (sub === 'verify') return cmdVerifyOrSummarize(rest, false);
    if (sub === 'summarize') return cmdVerifyOrSummarize(rest, true);
    if (sub === 'import') return cmdImport(rest);
    if (sub === 'demo') return await cmdDemo(rest);
    if (sub === 'prune') return cmdPrune(rest);
    throw { code: 'E2E_USAGE' as E2eResultCode, msg: `unknown subcommand: ${sub}` };
  } catch (err: unknown) {
    if (err && typeof err === 'object' && 'code' in err && 'msg' in err) {
      const code = (err as { code: E2eResultCode }).code;
      const msg = (err as { msg: string }).msg;
      const exit = code === 'E2E_USAGE' || code === 'E2E_INPUT_VERSION' ? 2 : code === 'E2E_MISSING_RUN' ? 4 : 1;
      emitOutput(wantsJson, { error: { code, message: msg, exit_code: exit } }, '', code, msg);
      return exit;
    }
    const msg = err instanceof SafeReportRootError || err instanceof Error ? err.message : String(err);
    emitOutput(wantsJson, { error: { code: 'E2E_INTERNAL', message: msg, exit_code: 1 } }, '', 'E2E_INTERNAL', msg);
    return 1;
  }
}
