/**
 * autoplan-reader: which model reads a default run's plan, and how `gstack-autoplan run` reaches it. The model is the
 * plan-review model gstack's settings name (lib/model-policy.ts) for a family other than the author's; no model is
 * named here. Each family is reached through its own CLI first, then its API.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { resolveClaudeCommand } from './claude-bin';
import { runClaudeCode } from './claude-code';
import { ModelPolicyError, codexNativeModel, resolvePlanReviewModel } from './model-policy';
import { DEFAULT_MAX_TOKENS } from './outside-voice-api';
import { createRunner, familyConflict, modelFamily, sha256, type OutsideRunner, type RunnerId, type RunnerRequest, type RunnerResult } from './outside-voice-runner';
import { NO_MODEL } from './autoplan-direct';
import { RunError } from './autoplan-state';

/** Under the ten minutes a Claude Code tool call may take, with room to record the result. */
export const READ_TIMEOUT_MS = 540_000;
/** A whole-plan read reasons longer than one review phase, and OpenAI counts reasoning in the output limit. */
export const READ_MAX_TOKENS = DEFAULT_MAX_TOKENS * 2;

const PROVIDERS = ['openai', 'anthropic'] as const;
type Provider = typeof PROVIDERS[number];

/** The author's model, or a refusal: a model with no recognized family can't be told apart from the reader. */
export function checkAuthor(model: string | undefined): void {
  if (model !== undefined && modelFamily(model) === 'unknown') throw new RunError('MODEL_FAMILY_CONFLICT', `--native-model ${JSON.stringify(model)} has no recognized family; name the model that wrote the plan`, 3);
}

/** `model` is undefined when plan_review_tier=host leaves the choice to the provider's own CLI. */
function settingsModel(provider: Provider, cwd: string): { model?: string } | { none: string } {
  try {
    const sel = resolvePlanReviewModel({ provider, cwd, ...(provider === 'openai' ? { nativeModel: codexNativeModel({ kind: 'exec', env: process.env }) } : {}) });
    return sel.requestedModel ? { model: sel.requestedModel } : {};
  } catch (e) {
    if (e instanceof ModelPolicyError) return { none: e.problem };
    throw e;
  }
}

/** The families that may read a plan `author` wrote, best first. */
const otherFamilies = (author: string | undefined): Provider[] => PROVIDERS.filter(p => p !== modelFamily(author));

/** What `next` prints for the host that dispatches the reader itself. */
export function readerHint(author: string | undefined, cwd: string): string {
  const named = otherFamilies(author).flatMap(p => { const m = settingsModel(p, cwd); return 'model' in m && m.model ? [m.model] : []; });
  if (author) return named[0] ?? `a model that is not ${modelFamily(author)}`;
  return named.length === 2 ? `${named[0]} (${named[1]} when an OpenAI model wrote the plan)` : 'a model from another family than the author’s';
}

/** The first reader this machine can start, or why there is none. `asked`: a model or runner the caller named. */
export function chooseReader(author: string, cwd: string, asked: { model?: string; runner?: RunnerId } = {}): { model?: string; runner: RunnerId; none?: string } {
  checkAuthor(author);
  if (asked.model) {
    const conflict = familyConflict(asked.model, author);
    if (conflict) throw new RunError('MODEL_FAMILY_CONFLICT', conflict, 3);
  }
  const why: string[] = [];
  for (const provider of asked.model ? [modelFamily(asked.model)] : otherFamilies(author)) {
    const picked = asked.model ? { model: asked.model } : settingsModel(provider as Provider, cwd);
    if ('none' in picked) { why.push(picked.none); continue; }
    const runners: RunnerId[] = asked.runner ? [asked.runner] : provider === 'openai' ? ['codex-cli', 'api'] : provider === 'anthropic' ? ['claude-code', 'api'] : ['api'];
    for (const runner of runners) {
      const ready = readerRunner(runner).available({ model: picked.model });
      if (ready.ok) return { ...(picked.model ? { model: picked.model } : {}), runner };
      why.push(ready.reason);
    }
  }
  return { runner: 'api', none: `${NO_MODEL} (${why.join('; ')})` };
}

export const readerRunner = (id: RunnerId): OutsideRunner => id === 'claude-code' ? new ClaudeCodeRunner() : createRunner(id);

/** Claude Code as the reader, with read-only file tools, through the same adapter as the other runners. */
class ClaudeCodeRunner implements OutsideRunner {
  id: RunnerId = 'claude-code';
  capabilities = { repository_access: 'read-only', executes_here: true, label: 'repository review' } as const;
  available(): { ok: true } | { ok: false; reason: string } {
    return resolveClaudeCommand(process.env) ? { ok: true } : { ok: false, reason: 'Claude Code CLI not found' };
  }
  cancel(): void { /* runClaudeCode ends its child at timeoutMs and when this process is told to stop */ }
  async run(req: RunnerRequest): Promise<RunnerResult> {
    const started = Date.now();
    const prompt = fs.readFileSync(req.promptFile, 'utf8');
    const res = await runClaudeCode({ cwd: req.cwd, access: 'read-only', timeoutMs: req.timeoutMs, role: 'plan-review', prompt, ...(req.model ? { selection: resolvePlanReviewModel({ provider: 'anthropic', requestedModel: req.model, cwd: req.cwd }) } : {}) });
    const ok = res.status === 'completed' && !!res.result.trim();
    if (ok) { fs.mkdirSync(path.dirname(req.outFile), { recursive: true }); fs.writeFileSync(req.outFile, res.result); }
    const used = Object.entries(res.modelUsage ?? {}).sort((a, b) => outputTokens(b[1]) - outputTokens(a[1]))[0]?.[0];
    const model = used ?? req.model ?? null;
    const reason = res.error?.code === 'not-found' ? 'cli_missing' : res.error?.code;
    return { schema_version: 1, runner: this.id, status: ok ? 'completed' : res.error?.code === 'timeout' ? 'timeout' : 'unavailable', model, family: modelFamily(model), capabilities: this.capabilities,
      input_sha256: sha256(prompt), output_sha256: ok ? sha256(res.result) : null, output: ok ? req.outFile : null, usage: { usd: 'unknown' },
      started_at: new Date(started).toISOString(), ended_at: new Date().toISOString(), wall_s: Math.round((Date.now() - started) / 100) / 10, exit: ok ? 0 : 1, ...(reason ? { reason } : {}), ...(res.error ? { detail: res.error.message } : {}) };
  }
}
const outputTokens = (usage: unknown): number => Number((usage as { outputTokens?: number } | undefined)?.outputTokens ?? 0);
