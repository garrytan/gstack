/**
 * outside-voice-runner — the pluggable outside voice (plan B3). The rendered
 * skills still shell to Codex for the interactive path; this module is the
 * runtime choice behind `bin/gstack-outside-voice run --runner <r>` so an
 * unattended run (bin/gstack-autoplan) picks a runner per run, not per render.
 * Every runner implements one adapter: declared capabilities (repository
 * access or supplied input only), the input digest, the actual model metadata,
 * cancellation, a terminal result and usage. Runners: `codex-cli` (today's
 * path through gstack-codex-probe and `codex exec`), `api` (a direct call via
 * lib/outside-voice-api.ts, labeled `supplied-input review`), and
 * `host-subagent` (the host ran a cross-family subagent from the prompt file
 * and hands back its output file; spend is `unknown`). Verdicts still go
 * through lib/outside-review-result.ts. The same-family rule is enforced by
 * `familyConflict`: an outside model in the native reviewer's family is not an
 * outside voice. A missing Codex CLI is "unavailable; using <runner>" only when
 * another runner is configured; with none it is missing coverage.
 */
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { parseReceipt, RESULT_FORMAT_HEADER } from './autoplan-reconcile';
import { codexCatalogOverrideArgs } from './codex-model-catalog';
import { codexServiceArgs } from './codex-services';
import { isOfflineEnv } from './default-base';
import { CODEX_EFFORT_LEVELS } from './model-catalog';
import { MODEL_FAMILIES, PARTICLE_MODEL_RE } from './model-families';
import { classifyOutsideReview, usageFromEvents, type OutsideGate, type OutsideReviewClassification, type TokenUsage } from './outside-review-result';
import { killProcessTree } from './process-tree';
import { runScriptSync } from './script-invocation';

export { usageFromEvents };

/** `claude-code` reads a default /autoplan run's plan (lib/autoplan-reader.ts); gstack-outside-voice offers only RUNNER_IDS. */
export type RunnerId = 'codex-cli' | 'api' | 'host-subagent' | 'claude-code';
export const RUNNER_IDS: readonly RunnerId[] = ['codex-cli', 'api', 'host-subagent'];
export type ModelFamily = 'anthropic' | 'openai' | 'google' | 'xai' | 'deepseek' | 'qwen' | 'zai' | 'moonshot' | 'meta' | 'mistral' | 'minimax' | 'unknown';

export interface RunnerCapabilities {
  /** `read-only`: the reviewer can read the repository; `none`: it sees the prompt bytes only; `host`: whatever the host gave its subagent. */
  repository_access: 'read-only' | 'none' | 'host';
  /** Whether this process starts and can cancel the reviewer. */
  executes_here: boolean;
  /** The label the record carries; `supplied-input review` is never silently equal to a repo-reading review. */
  label: 'repository review' | 'supplied-input review' | 'host-dispatched review';
}
export interface RunnerRequest {
  promptFile: string; outFile: string; model?: string; timeoutMs: number; cwd: string; gate: OutsideGate;
  /** host-subagent: the file the host's subagent wrote. */
  resultFile?: string;
  /** api: the output token limit (lib/outside-voice-api.ts DEFAULT_MAX_TOKENS for Anthropic when unset). */
  maxTokens?: number;
  env?: Record<string, string | undefined>;
  /** Directory of the gstack bins (gstack-codex-probe); defaults to this module's sibling bin/. */
  binDir?: string;
  /** codex-cli: the gate's default reasoning effort, resolved by gstack-codex-probe check-effort (GSTACK_CODEX_EFFORT, then config codex_effort, then this); unset keeps high. */
  effort?: string;
  /** codex-cli: pick the model as plan reviews do (config plan_review_tier); the autoplan and spec gates always do. */
  role?: 'plan-review';
  /** codex-cli: start without the project's AGENTS.md, for a prompt that already holds what to read. */
  noProjectDocs?: boolean;
  /** codex-cli: grace period in milliseconds between SIGTERM and SIGKILL on cancel or timeout (defaults to 10000). */
  killGraceMs?: number;
}
export type RunnerStatus = 'completed' | 'unverified' | 'unavailable' | 'failed' | 'timeout' | 'cancelled';
export type RunnerUsage = TokenUsage;
export interface RunnerResult {
  schema_version: 1; runner: RunnerId; status: RunnerStatus; model: string | null; family: ModelFamily;
  capabilities: RunnerCapabilities; input_sha256: string; output_sha256: string | null; output: string | null;
  usage: RunnerUsage; started_at: string; ended_at: string; wall_s: number; exit: number;
  verdict?: OutsideReviewClassification; reason?: string; detail?: string;
}
export interface OutsideRunner {
  id: RunnerId;
  capabilities: RunnerCapabilities;
  available(req: Pick<RunnerRequest, 'env' | 'resultFile' | 'model' | 'binDir'>): { ok: true } | { ok: false; reason: string };
  run(req: RunnerRequest): Promise<RunnerResult>;
  cancel(): void;
}

const FAMILY_RULES: Array<[ModelFamily, RegExp]> = [
  ['anthropic', /^(anthropic\/|claude)/],
  ['openai', /^(openai\/|gpt-|o[0-9](?:-|$)|codex|chatgpt|text-davinci)/],
  ['google', /^(google\/|gemini|gemma)/],
  ['xai', /^(xai\/|grok)/],
  ['deepseek', /^(deepseek\/|deepseek)/],
  ['deepseek', PARTICLE_MODEL_RE],
  ['qwen', /^(qwen\/|qwen|alibaba\/)/],
  ['zai', /^(zai\/|glm)/],
  ['moonshot', /^(moonshotai\/|moonshot\/|kimi)/],
  ['meta', /^(meta\/|meta-llama\/|llama|muse-)/],
  ['mistral', /^(mistral(ai)?\/|mistral|mixtral|codestral)/],
  ['minimax', /^(minimax\/|minimax)/],
];
const PROVIDER_FAMILY_MAP: Readonly<Record<string, ModelFamily>> = {
  particle: 'deepseek',
  'particle-ai': 'deepseek',
};
const SHORT_ALIAS_ENTRIES: ReadonlyMap<string, { provider: string; model: string }> = new Map(
  MODEL_FAMILIES.map(entry => [entry.family, { provider: entry.provider, model: entry.model }] as const),
);
const SHORT_FAMILY_ALIASES: ReadonlyMap<string, ModelFamily> = new Map<string, ModelFamily>([
  ...MODEL_FAMILIES.map(entry => [entry.family, (PROVIDER_FAMILY_MAP[entry.provider] ?? entry.provider) as ModelFamily] as const),
  ['argon', 'google'],
  ['hydrogen', 'google'],
]);

/** Expand a canonical short family alias (`astra`, `opus`, `neon`, or `<provider>/<alias>` matching that provider) to its catalog model ID; returns trimmed input unchanged otherwise. */
export function expandModelAlias(model: string): string {
  const trimmed = model.trim();
  const lower = trimmed.toLowerCase();
  const direct = SHORT_ALIAS_ENTRIES.get(lower);
  if (direct) return direct.model;
  const slash = lower.indexOf('/');
  if (slash > 0) {
    const provider = lower.slice(0, slash);
    const rest = lower.slice(slash + 1);
    const entry = SHORT_ALIAS_ENTRIES.get(rest);
    if (entry && entry.provider === provider) return `${provider}/${entry.model}`;
  }
  return trimmed;
}

/** Family from a model id (`openai/gpt-6.3-astra`, `claude-opus-5-6`, `gpt-5.4`) or canonical short alias (`astra`, `carbon`, `neon`, `opus`) for cross-family matching; `unknown` when no rule matches. */
export function modelFamily(model: string | undefined | null): ModelFamily {
  const id = (model ?? '').trim().toLowerCase();
  if (!id) return 'unknown';
  const alias = SHORT_FAMILY_ALIASES.get(id);
  if (alias) return alias;
  for (const [family, re] of FAMILY_RULES) if (re.test(id)) return family;
  return 'unknown';
}
/** The same-family rule: two voices from one family are one voice. Returns the refusal detail or undefined. */
export function familyConflict(outsideModel: string | undefined, nativeModel: string | undefined): string | undefined {
  const outside = modelFamily(outsideModel);
  if (outside === 'unknown') return `outside model ${JSON.stringify(outsideModel ?? '')} has no recognized family`;
  if (!nativeModel) return undefined;
  const native = modelFamily(nativeModel);
  if (native === 'unknown') return `native model ${JSON.stringify(nativeModel)} has no recognized family`;
  return native === outside ? `outside ${outsideModel} and native ${nativeModel} are both ${native}` : undefined;
}

export const sha256 = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');
const DEFAULT_BIN = path.resolve(import.meta.dir, '..', 'bin');

function finish(base: Omit<RunnerResult, 'ended_at' | 'wall_s' | 'output_sha256' | 'schema_version'>, startedMs: number, outFile?: string): RunnerResult {
  const ended = Date.now();
  const outputExists = outFile !== undefined && fs.existsSync(outFile) && fs.statSync(outFile).size > 0;
  return { schema_version: 1, ...base, output: outputExists ? outFile : null, output_sha256: outputExists ? sha256(fs.readFileSync(outFile)) : null, ended_at: new Date(ended).toISOString(), wall_s: Math.round((ended - startedMs) / 1000) };
}

/**
 * Refusal text when --prompt is one of the files a run writes or deletes for --out (the result, Codex's events, stderr and closing
 * message, the meta record), compared after symlinks resolve: the run would destroy its own input.
 */
export function promptOutputClash(promptFile: string, outFile: string): string | undefined {
  const real = (file: string) => {
    const abs = path.resolve(file);
    try { return fs.realpathSync(abs); } catch { /* not written yet */ }
    try { return path.join(fs.realpathSync(path.dirname(abs)), path.basename(abs)); } catch { return abs; }
  };
  const prompt = real(promptFile);
  const out = path.resolve(outFile);
  const clash = [out, `${out}.events.jsonl`, `${out}.stderr`, `${out}.last-message`, `${out}.meta.json`].find(file => real(file) === prompt);
  return clash && `--prompt ${promptFile} is ${clash === out ? 'the --out file' : `the ${clash.slice(out.length)} file this run writes beside --out ${outFile}`}, so the run would delete or overwrite its own prompt; write the prompt to another path`;
}

function classify(text: string, gate: OutsideGate, extra: { stderr?: string; exit?: number; events?: string }): { status: RunnerStatus; verdict: OutsideReviewClassification } {
  const verdict = classifyOutsideReview({ text, gate, ...extra });
  const status: RunnerStatus = verdict.verdict === 'unavailable' ? 'unavailable' : verdict.verdict === 'unverified' ? 'unverified' : 'completed';
  return { status, verdict };
}

const CODEX_MODEL_PATTERN = /^[A-Za-z0-9._:/-]{1,100}$/;
const CODEX_SANDBOX_VALUES = new Set(['read-only', 'workspace-write', 'danger-full-access']);
const CODEX_EFFORT_SET = new Set<string>(CODEX_EFFORT_LEVELS);

/**
 * Codex CLI parses `-c key=value` as TOML and falls back to a literal string
 * when TOML parsing fails. Unquoted values avoid embedded `"` that Bun
 * refuses to pass to `.cmd` shims on Windows, so reject any model id that
 * contains disallowed characters or parses as a non-string TOML scalar.
 */
export function isSafeUnquotedCodexModel(value: string): boolean {
  if (!CODEX_MODEL_PATTERN.test(value)) return false;
  try {
    Bun.TOML.parse(`_x_ = ${value}`);
    return false;
  } catch {
    return true;
  }
}

// ---------------------------------------------------------------------------
// codex-cli: today's path, as one process this module can cancel
// ---------------------------------------------------------------------------
class CodexCliRunner implements OutsideRunner {
  id: RunnerId = 'codex-cli';
  capabilities: RunnerCapabilities = { repository_access: 'read-only', executes_here: true, label: 'repository review' };
  private child: ReturnType<typeof Bun.spawn> | undefined;
  private killTimer: ReturnType<typeof setTimeout> | undefined;
  private killGraceMs = 10_000;
  private cancelled = false;

  available(req: Pick<RunnerRequest, 'env'>): { ok: true } | { ok: false; reason: string } {
    const env = req.env ?? process.env;
    const found = Bun.which('codex', { PATH: env.PATH ?? '' });
    return found ? { ok: true } : { ok: false, reason: 'codex CLI not on PATH' };
  }

  private terminateChild(signal: NodeJS.Signals): void {
    killProcessTree(this.child, {
      signal,
      onTaskkillFailure: (msg) => process.stderr.write(`gstack-outside-voice: ${msg}\n`),
    });
  }

  private escalateKill(): void {
    if (this.killTimer) return;
    this.killTimer = setTimeout(() => {
      if (this.child && this.child.exitCode === null) this.terminateChild('SIGKILL');
    }, this.killGraceMs);
    this.killTimer.unref();
  }

  cancel(): void {
    if (this.cancelled) {
      if (this.child && this.child.exitCode === null) this.terminateChild('SIGKILL');
      return;
    }
    this.cancelled = true;
    if (this.child && this.child.exitCode === null) {
      this.terminateChild('SIGTERM');
      this.escalateKill();
    }
  }

  async run(req: RunnerRequest): Promise<RunnerResult> {
    const env = { ...(req.env ?? process.env) } as Record<string, string>;
    this.killGraceMs = req.killGraceMs ?? 10_000;
    const started = Date.now();
    const prompt = fs.readFileSync(req.promptFile);
    const base = { runner: this.id, capabilities: this.capabilities, input_sha256: sha256(prompt), started_at: new Date(started).toISOString(), usage: { usd: 'unknown' } as RunnerUsage, model: req.model ?? null, family: modelFamily(req.model), output: null } as const;
    const avail = this.available(req);
    if (!avail.ok) return finish({ ...base, status: 'unavailable', exit: 1, reason: 'cli_missing', detail: avail.reason }, started);
    const clash = promptOutputClash(req.promptFile, req.outFile);
    if (clash) return finish({ ...base, status: 'failed', exit: 2, reason: 'prompt_is_output', detail: clash }, started);
    const probe = path.join(req.binDir ?? DEFAULT_BIN, 'gstack-codex-probe');
    if (req.model) env.GSTACK_CODEX_MODEL = req.model;
    const role = req.role || req.gate === 'autoplan' || req.gate === 'spec' ? ['--role', 'plan-review'] : [];
    const select = runScriptSync(probe, ['select-model', 'exec', ...(req.model ? ['--model', req.model] : []), ...role], { cwd: req.cwd, env, encoding: 'utf8', timeout: 60_000, windowsHide: true });
    const selOut = select.stdout ?? '';
    const selected = /^CODEX_SEL: (.+)$/m.exec(selOut)?.[1]?.trim();
    const sandbox = /^CODEX_SANDBOX: (.+)$/m.exec(selOut)?.[1]?.trim();
    if (select.error || select.status !== 0 || !selected || !sandbox) {
      return finish({ ...base, status: 'unavailable', exit: select.status || 1, reason: 'model_unselected', detail: select.error?.message || (select.stderr ?? '').trim() || 'select-model printed no CODEX_SEL/CODEX_SANDBOX' }, started);
    }
    if (!CODEX_MODEL_PATTERN.test(selected)) {
      return finish({ ...base, status: 'unavailable', exit: 1, reason: 'model_unselected', detail: `select-model returned unsafe model id ${JSON.stringify(selected)}` }, started);
    }
    if (!CODEX_SANDBOX_VALUES.has(sandbox)) {
      return finish({ ...base, status: 'unavailable', exit: 1, reason: 'model_unselected', detail: `select-model returned unsupported sandbox ${JSON.stringify(sandbox)}` }, started);
    }
    if (role.length && select.stderr) process.stderr.write(select.stderr);
    let effort = 'high';
    if (req.effort) {
      const check = runScriptSync(probe, ['check-effort', req.effort], { cwd: req.cwd, env, encoding: 'utf8', timeout: 30_000, windowsHide: true });
      const level = /^CODEX_EFFORT: ([a-z]+)$/m.exec(check.stdout ?? '')?.[1];
      if (check.error || check.status !== 0 || !level || !CODEX_EFFORT_SET.has(level)) {
        const invalidLevel = level && !CODEX_EFFORT_SET.has(level) ? `check-effort returned unsupported effort ${JSON.stringify(level)}` : '';
        return finish({ ...base, status: 'failed', exit: check.status || 1, reason: 'effort_invalid', detail: check.error?.message || (check.stderr ?? '').trim() || invalidLevel || 'check-effort printed no CODEX_EFFORT' }, started);
      }
      effort = level;
    }
    if (this.cancelled) return finish({ ...base, model: selected, family: modelFamily(selected), status: 'cancelled', exit: 1, reason: 'cancelled' }, started);
    const eventsFile = `${req.outFile}.events.jsonl`;
    const stderrFile = `${req.outFile}.stderr`;
    const lastMessageFile = `${req.outFile}.last-message`;
    fs.mkdirSync(path.dirname(req.outFile), { recursive: true });
    fs.rmSync(req.outFile, { force: true });
    fs.rmSync(lastMessageFile, { force: true });
    const modelArgs = isSafeUnquotedCodexModel(selected) ? ['-c', `model=${selected}`] : ['--model', selected];
    const serviceArgs = codexServiceArgs({ cwd: req.cwd, env });
    const catalogArgs = codexCatalogOverrideArgs({ model: selected, args: serviceArgs, env });
    const argv = ['codex', 'exec', '-', '-C', req.cwd, '-s', sandbox, ...modelArgs, ...serviceArgs, ...catalogArgs, '-c', 'skills.include_instructions=false',
      '-c', `model_reasoning_effort=${effort}`, '-c', 'web_search=cached', ...(req.noProjectDocs ? ['-c', 'project_doc_max_bytes=0'] : []), '--json', '-o', lastMessageFile];
    this.child = Bun.spawn(argv, { cwd: req.cwd, env, stdin: new Blob([prompt]), stdout: Bun.file(eventsFile), stderr: Bun.file(stderrFile) });
    let timerFired = false;
    const timer = setTimeout(() => {
      if (this.cancelled) {
        if (this.child && this.child.exitCode === null) this.escalateKill();
        return;
      }
      timerFired = true;
      this.terminateChild('SIGTERM');
      this.escalateKill();
    }, Math.max(0, req.timeoutMs - (Date.now() - started)));
    let exit: number;
    try {
      exit = await this.child.exited;
    } finally {
      clearTimeout(timer);
      clearTimeout(this.killTimer);
      this.killTimer = undefined;
      this.child = undefined;
    }
    const timedOut = timerFired || (Date.now() - started >= req.timeoutMs && exit !== 0);
    const own = fs.existsSync(req.outFile) ? fs.readFileSync(req.outFile, 'utf8') : '';
    const last = fs.existsSync(lastMessageFile) ? fs.readFileSync(lastMessageFile, 'utf8') : '';
    const receipt = req.gate === 'autoplan' ? /INPUT: (\S+) ([0-9a-f]{64})/.exec(prompt.toString('utf8').split(RESULT_FORMAT_HEADER).at(-1) ?? '') : null;
    const forThisInput = (candidate: string) => candidate.trim() !== '' && (!receipt || parseReceipt(candidate, { phase: receipt[1]!, sha256: receipt[2]! }).ok);
    const ownRead = classifyOutsideReview({ text: own, gate: req.gate });
    const lastRead = classifyOutsideReview({ text: last, gate: req.gate });
    const ownMarked = forThisInput(own) && !['missing_markers', 'empty_response'].includes(ownRead.reason ?? '');
    const ownUndecided = !ownMarked || ownRead.reason === 'missing_verdict';
    const lastComplete = forThisInput(last) && ['clean', 'findings'].includes(lastRead.verdict);
    const ownNotReviewed = ownRead.reason === 'not_reviewed';
    const lastNotReviewed = lastRead.reason === 'not_reviewed';
    const ownBlocks = ownRead.findings.highest === 'P0' || ownRead.findings.highest === 'P1';
    const lastBlocks = lastRead.findings.highest === 'P0' || lastRead.findings.highest === 'P1';
    const ownFails = forThisInput(own) && (ownBlocks || ownRead.verdict === 'findings');
    const lastFails = forThisInput(last) && (lastBlocks || lastRead.verdict === 'findings');
    const lastMarked = forThisInput(last) && !['missing_markers', 'empty_response'].includes(lastRead.reason ?? '');
    const text = ownNotReviewed
      ? (lastFails ? last : own)
      : lastNotReviewed
        ? (ownFails ? own : last)
        : ownUndecided && lastComplete && (lastRead.verdict === 'findings' || !ownBlocks)
          ? last
          : !ownMarked && (lastMarked || !forThisInput(own))
            ? last
            : own;
    if (text !== own) fs.writeFileSync(req.outFile, text);
    const events = fs.existsSync(eventsFile) ? fs.readFileSync(eventsFile, 'utf8') : '';
    const stderr = fs.existsSync(stderrFile) ? fs.readFileSync(stderrFile, 'utf8') : '';
    const usage = usageFromEvents(events);
    if (this.cancelled) return finish({ ...base, model: selected, family: modelFamily(selected), status: 'cancelled', exit: exit || 1, usage, reason: 'cancelled' }, started, req.outFile);
    if (timedOut) return finish({ ...base, model: selected, family: modelFamily(selected), status: 'timeout', exit: 124, usage, reason: 'timeout', detail: `after ${req.timeoutMs} ms` }, started, req.outFile);
    const { status, verdict } = classify(text, req.gate, { stderr, exit, events });
    return finish({ ...base, model: selected, family: modelFamily(selected), status, exit, usage, verdict, ...(verdict.reason ? { reason: verdict.reason } : {}), ...(verdict.detail ? { detail: verdict.detail } : {}) }, started, req.outFile);
  }
}

// ---------------------------------------------------------------------------
// api: a direct call, labeled supplied-input review
// ---------------------------------------------------------------------------
class ApiRunner implements OutsideRunner {
  id: RunnerId = 'api';
  capabilities: RunnerCapabilities = { repository_access: 'none', executes_here: true, label: 'supplied-input review' };
  private controller = new AbortController();

  available(req: Pick<RunnerRequest, 'env' | 'model'>): { ok: true } | { ok: false; reason: string } {
    const env = req.env ?? process.env;
    if (isOfflineEnv(env)) return { ok: false, reason: 'GSTACK_OFFLINE=1 disables network API reviews' };
    if (!req.model) return { ok: false, reason: '--model <id> is required for the api runner' };
    const resolved = expandModelAlias(req.model);
    const family = modelFamily(resolved);
    if (family === 'anthropic' && env.ANTHROPIC_API_KEY) return { ok: true };
    if (family === 'openai' && env.OPENAI_API_KEY) return { ok: true };
    if (family === 'google' && (env.GEMINI_API_KEY || env.GOOGLE_API_KEY)) return { ok: true };
    if (family === 'google') return { ok: false, reason: 'GEMINI_API_KEY (or GOOGLE_API_KEY) is not set' };
    return { ok: false, reason: family === 'anthropic' || family === 'openai' ? `${family.toUpperCase()}_API_KEY is not set` : `no API adapter for model family ${family}` };
  }

  cancel(): void { this.controller.abort(new Error('cancelled')); }

  async run(req: RunnerRequest): Promise<RunnerResult> {
    const started = Date.now();
    const prompt = fs.readFileSync(req.promptFile, 'utf8');
    const resolvedModel = req.model ? expandModelAlias(req.model) : null;
    const base = { runner: this.id, capabilities: this.capabilities, input_sha256: sha256(prompt), started_at: new Date(started).toISOString(), usage: { usd: 'unknown' } as RunnerUsage, model: resolvedModel, family: modelFamily(resolvedModel), output: null } as const;
    const avail = this.available(req);
    if (!avail.ok) return finish({ ...base, status: 'unavailable', exit: 1, reason: 'runner_unavailable', detail: avail.reason }, started);
    const { callModel } = await import('./outside-voice-api');
    try {
      const res = await callModel({ model: resolvedModel!, prompt, timeoutMs: req.timeoutMs, env: req.env, signal: this.controller.signal, maxTokens: req.maxTokens });
      fs.mkdirSync(path.dirname(req.outFile), { recursive: true });
      fs.writeFileSync(req.outFile, res.text);
      const usage: RunnerUsage = { ...res.usage, usd: 'unknown' };
      if (res.truncated) return finish({ ...base, model: res.model, family: modelFamily(res.model), status: 'unavailable', exit: 0, usage, reason: 'truncated', detail: `stopped at the output limit after ${res.usage.output_tokens ?? 'an unknown number of'} output tokens; raise --max-tokens` }, started, req.outFile);
      const { status, verdict } = classify(res.text, req.gate, { exit: 0 });
      return finish({ ...base, model: res.model, family: modelFamily(res.model), status, exit: 0, usage, verdict, ...(verdict.reason ? { reason: verdict.reason } : {}), ...(verdict.detail ? { detail: verdict.detail } : {}) }, started, req.outFile);
    } catch (e: any) {
      const cancelled = this.controller.signal.aborted;
      const timeout = /timeout/i.test(String(e?.message ?? e)) || e?.name === 'TimeoutError';
      return finish({ ...base, status: cancelled ? 'cancelled' : timeout ? 'timeout' : 'failed', exit: timeout ? 124 : 1, reason: cancelled ? 'cancelled' : timeout ? 'timeout' : 'provider_error', detail: String(e?.message ?? e) }, started);
    }
  }
}

// ---------------------------------------------------------------------------
// host-subagent: the host ran a cross-family subagent; this binds its file
// ---------------------------------------------------------------------------
class HostSubagentRunner implements OutsideRunner {
  id: RunnerId = 'host-subagent';
  capabilities: RunnerCapabilities = { repository_access: 'host', executes_here: false, label: 'host-dispatched review' };
  available(req: Pick<RunnerRequest, 'resultFile' | 'model'>): { ok: true } | { ok: false; reason: string } {
    if (!req.resultFile) return { ok: false, reason: '--result <file> is required for host-subagent (the file the subagent wrote)' };
    if (!fs.existsSync(req.resultFile)) return { ok: false, reason: `result file not found: ${req.resultFile}` };
    if (!req.model) return { ok: false, reason: '--model <id> is required for host-subagent (the subagent’s model)' };
    return { ok: true };
  }
  cancel(): void { /* nothing runs here */ }
  async run(req: RunnerRequest): Promise<RunnerResult> {
    const started = Date.now();
    const prompt = fs.readFileSync(req.promptFile);
    const base = { runner: this.id, capabilities: this.capabilities, input_sha256: sha256(prompt), started_at: new Date(started).toISOString(), usage: { usd: 'unknown' } as RunnerUsage, model: req.model ?? null, family: modelFamily(req.model), output: null } as const;
    const avail = this.available(req);
    if (!avail.ok) return finish({ ...base, status: 'unavailable', exit: 1, reason: 'runner_unavailable', detail: avail.reason }, started);
    fs.mkdirSync(path.dirname(req.outFile), { recursive: true });
    if (path.resolve(req.resultFile!) !== path.resolve(req.outFile)) fs.copyFileSync(req.resultFile!, req.outFile);
    const text = fs.readFileSync(req.outFile, 'utf8');
    const { status, verdict } = classify(text, req.gate, { exit: 0 });
    return finish({ ...base, status, exit: 0, verdict, ...(verdict.reason ? { reason: verdict.reason } : {}), ...(verdict.detail ? { detail: verdict.detail } : {}) }, started, req.outFile);
  }
}

export function createRunner(id: RunnerId): OutsideRunner {
  if (id === 'codex-cli') return new CodexCliRunner();
  if (id === 'api') return new ApiRunner();
  if (id === 'host-subagent') return new HostSubagentRunner();
  throw new Error(`unknown runner ${id}`);
}

/** The runner table, once: id, capabilities and whether it can run here. */
export function runnerTable(req: Pick<RunnerRequest, 'env' | 'resultFile' | 'model' | 'binDir'> = {}): Array<{ id: RunnerId; capabilities: RunnerCapabilities; available: boolean; reason?: string }> {
  return RUNNER_IDS.map(id => {
    const r = createRunner(id);
    const a = r.available(req);
    return { id, capabilities: r.capabilities, available: a.ok, ...(a.ok ? {} : { reason: a.reason }) };
  });
}

/**
 * Pick the runner to use: the requested one when available; otherwise the
 * configured fallback (`--fallback` or GSTACK_OUTSIDE_RUNNER) with the line
 * `<requested> unavailable; using <fallback>`; with no fallback, unavailable.
 */
export function selectRunner(requested: RunnerId, req: Pick<RunnerRequest, 'env' | 'resultFile' | 'model' | 'binDir'>, fallback?: RunnerId): { runner: RunnerId; note?: string } | { runner: null; reason: string } {
  const first = createRunner(requested).available(req);
  if (first.ok) return { runner: requested };
  if (fallback && fallback !== requested) {
    const second = createRunner(fallback).available(req);
    if (second.ok) return { runner: fallback, note: `${requested} unavailable; using ${fallback}` };
    return { runner: null, reason: `${requested} unavailable (${first.reason}); ${fallback} unavailable (${second.reason})` };
  }
  return { runner: null, reason: `${requested} unavailable (${first.reason})` };
}

export function outsideStatusLine(result: RunnerResult): string {
  const label = result.capabilities.label === 'supplied-input review' ? ' label=supplied-input-review' : '';
  return `OUTSIDE_STATUS: ${result.status} provider=${result.runner} model=${result.model ?? 'unknown'} family=${result.family}${label}`;
}
