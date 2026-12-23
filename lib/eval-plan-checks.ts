/**
 * eval-plan-checks: the result checks /eval-plan runs on top of the section
 * check (docs/TESTING_INTERNALS.md#result-checks). `## Decisions` names what
 * each possible result changes before anything is spent; `## Scoring` names
 * the judge and the statistics before the run; `judge --check` scores the
 * judge against hand labels before its numbers count. A preregistration whose
 * `frozen:` date is before RESULT_CHECKS_SINCE keeps the rules it was frozen
 * under. Reads text only; executes nothing.
 */
import { createHash } from 'node:crypto';
import { evalFrontier } from './eval-frontier';
import { currentReplacement, HISTORICAL_MODELS_SINCE } from './pricing';

export const RESULT_CHECKS_SINCE = '2026-11-15';
export const JUDGE_MIN_LABELS = 40;
/** R78 amendment (Garry, 2026-11-21): a plan frozen on or after this date (or with no frozen: line) checks its judge on at least JUDGE_RAISED_MIN_LABELS labels; earlier plans keep JUDGE_MIN_LABELS. */
export const JUDGE_LABELS_RAISED_SINCE = '2026-11-22';
export const JUDGE_RAISED_MIN_LABELS = 100;
export const judgeMinLabels = (frozen: string | null) => (frozen !== null && frozen < JUDGE_LABELS_RAISED_SINCE ? JUDGE_MIN_LABELS : JUDGE_RAISED_MIN_LABELS);
export const JUDGE_MIN_KAPPA = 0.6;
/**
 * R126 (Garry, 2026-11-25: "Nah let's just use Gemini neon as another model here and don't use humans"): a judge that
 * grades code may be checked against labels made blind by a third-family model, a family neither the judge nor any arm
 * shares, at the same count and kappa bar, but only when the plan freezes known-answer anchors (items whose label is fixed
 * by construction) with a pass line the labeller meets before its labels count. Google's eval frontier model (Gemini 4 Neon
 * when R126 was made, and still accepted in plans that name it) is the labeller unless Gemini
 * is the judge or an arm, or a labeller-fallback: line names the run where it missed its anchor pass line. Labels for
 * anything other than code, quality and taste included (R124), come from people, construction or a rule.
 */
export const MODEL_LABELLER_DEFAULT = `google/${evalFrontier('google/frontier')}`;
const DEFAULT_LABELLERS: readonly string[] = [MODEL_LABELLER_DEFAULT, 'google/gemini-4-neon'];
export const LABEL_SOURCES = ['people', 'construction', 'rule'] as const;
export const thirdModelLine = (model: string, judge?: string | null) => { const panel = panelModels(model); return panel ? `judge checked against a model panel (${(judge ? [...panelWeights(panel, judge).keys()] : panel).join(', ')}), one vote per provider family, not against people` : `judge checked against ${model}, a third model, not against people`; };

const PLACEHOLDER = /^(?:|-+|—|n\/a|none|tbd|todo|\?)\.?$/i;
const keyValues = (body: string[]) => {
  const kv: Record<string, string> = {};
  for (const line of body) {
    const m = /^\s*(?:[-*]\s+)?([a-z][a-z-]*):(.*)$/i.exec(line);
    if (m) kv[m[1]!.toLowerCase()] = m[2]!.trim().replace(/^`(.*)`$/, '$1');
  }
  return kv;
};
const firstNumber = (v: string | undefined) => { const m = /\d+(?:\.\d+)?/.exec(v ?? ''); return m ? Number(m[0]) : null; };

/** The `frozen: YYYY-MM-DD` line, when the preregistration states its freeze date. */
export function frozenDate(text: string): string | null {
  return /^\s*frozen:\s*(\d{4}-\d{2}-\d{2})\s*$/im.exec(text)?.[1] ?? null;
}
export const grandfathered = (text: string) => { const d = frozenDate(text); return d !== null && d < RESULT_CHECKS_SINCE; };

/** Model family for the judge rule: the lab behind a model id, else the id's first word. */
export function modelFamily(model: string): string {
  const id = model.split('#')[0]!.toLowerCase().split('/').pop()!;
  const head = id.split(/[-_.:\s]|(?<=[a-z])(?=\d)/)[0]!;
  return MODEL_LABS[head] ?? head;
}
const MODEL_LABS: Record<string, string> = { claude: 'anthropic', gpt: 'openai', o: 'openai', codex: 'openai', chatgpt: 'openai', gemini: 'google', gemma: 'google', grok: 'xai', llama: 'meta', muse: 'meta', kimi: 'moonshotai', moonshot: 'moonshotai', glm: 'zai', chatglm: 'zai', deepseek: 'deepseek', particle: 'deepseek', qwen: 'qwen', mistral: 'mistral', mixtral: 'mistral', codestral: 'mistral', pixtral: 'mistral', ministral: 'mistral', devstral: 'mistral', magistral: 'mistral', command: 'cohere', aya: 'cohere', nova: 'amazon', titan: 'amazon', nemotron: 'nvidia', minimax: 'minimax', mimo: 'xiaomi', hunyuan: 'tencent', hy: 'tencent' };
const KNOWN_LABS = new Set(Object.values(MODEL_LABS));
const PROVIDER_ALIASES: Record<string, string> = { anthropicai: 'anthropic', googleai: 'google', googledeepmind: 'google', deepmind: 'google', metallama: 'meta', metaai: 'meta', facebook: 'meta', mistralai: 'mistral', moonshot: 'moonshotai', zhipu: 'zai', zhipuai: 'zai', bigmodel: 'zai', deepseekai: 'deepseek', particle: 'deepseek', particleai: 'deepseek', cohereai: 'cohere', alibaba: 'qwen', alibabacloud: 'qwen', tongyi: 'qwen', qwenlm: 'qwen', perplexityai: 'perplexity', pplx: 'perplexity', stabilityai: 'stability', inflectionai: 'inflection', minimaxai: 'minimax', nvidiaai: 'nvidia' };
const MODEL_ROUTERS = /^(openrouter|vertex(ai)?|bedrock|azure|together(ai)?|fireworks(ai)?|groq|deepinfra|replicate|cloudflare|sambanova|cerebras)$/;

/**
 * The eval-loop checks (docs/TESTING_INTERNALS.md#eval-loop-checks), dated
 * LOOP_CHECKS_SINCE: an uncounted pilot per arm of at most a tenth of its
 * budget that draws every unit type in a seeded order, a judge read per arm at
 * a stated effort, a cost line, one preregistered look at half the units for a
 * counted run above INTERIM_LOOK_ABOVE_USD, "smaller" scored with tests, and a
 * check that the task machine holds no answers. A quick look (`kind: quick
 * look`) is a three-line plan capped at QUICK_LOOK_MAX_USD that publishes no
 * number. A preregistration frozen before LOOP_CHECKS_SINCE keeps its rules.
 */
export const LOOP_CHECKS_SINCE = '2026-11-21';
/** The Held-out exposure `grader:` line (H2): a plan frozen before this date keeps the rules it was frozen under. */
export const GRADER_CHECK_SINCE = '2026-11-23';
export const PILOT_MAX_SHARE_PCT = 10;
export const INTERIM_LOOK_ABOVE_USD = 500;
export const QUICK_LOOK_MAX_USD = 100;
export const loopGrandfathered = (text: string) => { const d = frozenDate(text); return d !== null && d < LOOP_CHECKS_SINCE; };
export const isQuickLook = (text: string) => /^\s*kind:\s*quick[- ]look\s*$/im.test(text);
const filled = (v: string | undefined) => v !== undefined && !PLACEHOLDER.test(v.trim()) && !/^<.*>$/.test(v.trim());
const dollars = (v: string | undefined) => { const m = /^\$?\s*(\d{1,3}(?:,\d{3})+|\d+)(\.\d{1,2})?$/.exec((v ?? '').trim()); return m ? Number(m[1]!.replace(/,/g, '') + (m[2] ?? '')) : null; };
const SMALLER = /\b(smaller (?:change|diff|patch)|less code|fewer lines|shorter diff|minimal diff|diff size)\b/i;

/**
 * Stage 0 and quick-look exits (docs/TESTING_INTERNALS.md#eval-loop-checks), dated STAGE0_CHECKS_SINCE. A counted run
 * paid STAGE0_MIN_PAID_USD or more first cites a smoke check under STAGE0_MAX_USD: at least
 * STAGE0_MIN_ACTIVATION_PCT of its tasks used the part under test without being told to, and the baseline arm passed
 * below STAGE0_MAX_BASELINE_PCT, so there is room for a change to show. A quick look names what PROCEED, REVISE and KILL
 * each do before it starts, and a quick look that iterates on a skill draws its tasks from a Stage-0 file with headroom.
 * A plan frozen before STAGE0_CHECKS_SINCE gets the Stage-0 lines as warnings and needs no exits.
 */
export const STAGE0_CHECKS_SINCE = '2026-12-08';
export const STAGE0_MIN_PAID_USD = 500;
export const STAGE0_MAX_USD = 25;
export const STAGE0_MIN_ACTIVATION_PCT = 50;
export const STAGE0_MAX_BASELINE_PCT = 75;
export const QUICK_LOOK_VERDICTS = ['PROCEED', 'REVISE', 'KILL'] as const;
/** Reads a file a plan names (a Stage-0 result), relative to the plan; null when it cannot be read. */
export type ReadRun = (file: string) => string | null;
export interface Stage0Run { spent_usd: number; activation_pct: number; baseline_pct: number; tasks: number }
/** The `## Stage 0` section of the preregistration template, after the Interim look. */
export const STAGE0_TEMPLATE = `

## Stage 0
<!-- Required when paid is $${STAGE0_MIN_PAID_USD} or more: a smoke check under $${STAGE0_MAX_USD}, run before this plan is frozen. \`spent: $<n>\` (below $${STAGE0_MAX_USD}); \`activation: <n>%\` of its tasks used the part under test without being told to (at least ${STAGE0_MIN_ACTIVATION_PCT}%); \`baseline: <n>%\`, the pass rate of the arm without the change (below ${STAGE0_MAX_BASELINE_PCT}%, so a change has room to show); \`tasks: <n>\`; \`run: <file>\`, the result as JSON {"spent_usd", "activation_pct", "baseline_pct", "tasks"}, relative to this plan, which must agree with these lines; \`selftest: <selftest.json>\` (keyless grader selftest receipt from \`gstack-eval-plan selftest --out\`); \`aa-noise: <aa-noise.json>\` (A/A noise-floor receipt from \`gstack-eval-plan aa-noise --out\`). Delete this section when paid is below $${STAGE0_MIN_PAID_USD}. -->`;
/** The exit lines of the quick-look template, after its cap. */
export const QUICK_LOOK_EXITS = `
proceed: <what a PROCEED verdict does, e.g. open a counted run>
revise: <what a REVISE verdict does, e.g. change the edit and look once more inside the same cap>
kill: <what a KILL verdict does, e.g. close the question and drop the edit>`;

function readStage0(file: string, readRun: ReadRun): { run: Stage0Run | null; error: string | null } {
  const text = readRun(file);
  if (text === null) return { run: null, error: `${file} is not a readable file` };
  let row: Record<string, unknown> | null = null;
  try { row = JSON.parse(text); } catch { row = null; }
  const keys = ['spent_usd', 'activation_pct', 'baseline_pct', 'tasks'] as const;
  if (!row || typeof row !== 'object' || !keys.every(k => typeof row![k] === 'number' && Number.isFinite(row![k]))) return { run: null, error: `${file} is not JSON with numeric ${keys.join(', ')}` };
  const r = row as unknown as Stage0Run;
  if (r.spent_usd < 0 || [r.activation_pct, r.baseline_pct].some(p => p < 0 || p > 100) || r.tasks < 1 || !Number.isInteger(r.tasks)) return { run: null, error: `${file} has spent_usd below 0, a percentage outside 0 to 100, or tasks that are not a whole number of at least 1` };
  return { run: row as unknown as Stage0Run, error: null };
}

/** `## Stage 0`: the smoke check a counted run paid STAGE0_MIN_PAID_USD or more cites; with readRun, its `run:` file must agree. */
export function checkStage0(body: string[] | null, readRun?: ReadRun): string[] {
  if (!body?.length) return [`missing: a counted run paid $${STAGE0_MIN_PAID_USD} or more first runs a Stage-0 smoke check under $${STAGE0_MAX_USD} (spent:, activation:, baseline:, tasks:, run:)`];
  const kv = keyValues(body);
  const signed = (v: string | undefined) => { const m = /-?\d+(?:\.\d+)?/.exec(v ?? ''); return m ? Number(m[0]) : null; };
  const stated = { spent_usd: dollars(kv.spent), activation_pct: signed(kv.activation), baseline_pct: signed(kv.baseline), tasks: signed(kv.tasks) };
  const errors: string[] = [];
  if (stated.spent_usd === null || stated.spent_usd >= STAGE0_MAX_USD) errors.push(`spent: a plain dollar amount below $${STAGE0_MAX_USD}; a smoke check of $${STAGE0_MAX_USD} or more is a quick look or a counted run of its own`);
  if (stated.activation_pct === null || !/%/.test(kv.activation ?? '') || stated.activation_pct < STAGE0_MIN_ACTIVATION_PCT || stated.activation_pct > 100) errors.push(`activation: at least ${STAGE0_MIN_ACTIVATION_PCT}% of Stage-0 tasks used the part under test without being told to; below that, the counted run would mostly measure tasks where it never ran`);
  if (stated.baseline_pct === null || !/%/.test(kv.baseline ?? '') || stated.baseline_pct < 0 || stated.baseline_pct >= STAGE0_MAX_BASELINE_PCT) errors.push(`baseline: below ${STAGE0_MAX_BASELINE_PCT}%; a baseline that already passes ${STAGE0_MAX_BASELINE_PCT}% or more leaves too little room for a change to show, so pick harder tasks`);
  if (stated.tasks === null || stated.tasks < 1 || !Number.isInteger(stated.tasks)) errors.push('tasks: how many tasks the Stage-0 check ran, a whole number of at least 1');
  if (!filled(kv.run)) errors.push('run: the Stage-0 result file, JSON with spent_usd, activation_pct, baseline_pct and tasks');
  else if (readRun) {
    const { run, error } = readStage0(kv.run!, readRun);
    if (error) errors.push(`run: ${error}`);
    else {
      for (const k of Object.keys(stated) as Array<keyof Stage0Run>) if (stated[k] !== null && Math.abs(run![k] - stated[k]!) > 0.05) errors.push(`run: ${kv.run} says ${k} ${run![k]}, the section says ${stated[k]}`);
      if (run!.spent_usd >= STAGE0_MAX_USD || run!.activation_pct < STAGE0_MIN_ACTIVATION_PCT || run!.baseline_pct >= STAGE0_MAX_BASELINE_PCT) errors.push(`run: ${kv.run} itself misses a bar (spent below $${STAGE0_MAX_USD}, activation at least ${STAGE0_MIN_ACTIVATION_PCT}%, baseline below ${STAGE0_MAX_BASELINE_PCT}%)`);
    }
  }
  return errors;
}

export interface QuickLookCheck { cap: number | null; errors: string[] }
/**
 * `kind: quick look`: `question:`, `decision:`, `stop:` and `cap:` at most QUICK_LOOK_MAX_USD paid, and (frozen on or after
 * STAGE0_CHECKS_SINCE, or not frozen) `proceed:`, `revise:` and `kill:`; a `verdict:` is one of QUICK_LOOK_VERDICTS. With
 * `loop: yes` its `tasks-from:` names a Stage-0 file whose baseline is below STAGE0_MAX_BASELINE_PCT. It publishes no number.
 */
export function checkQuickLook(text: string, readRun?: ReadRun): QuickLookCheck {
  const kv = keyValues(text.split('\n'));
  const errors = (['question', 'decision', 'stop'] as const).filter(k => !filled(kv[k])).map(k => `no ${k}: line (a quick look is three lines: question, decision, stop rule)`);
  const cap = dollars(kv.cap);
  if (cap === null || cap > QUICK_LOOK_MAX_USD) errors.push(`cap: needs a plain dollar amount (such as $100) of at most $${QUICK_LOOK_MAX_USD}; anything bigger is a counted run with a full preregistration`);
  const frozen = frozenDate(text);
  if (!(frozen !== null && frozen < STAGE0_CHECKS_SINCE)) for (const k of ['proceed', 'revise', 'kill'] as const) if (!filled(kv[k])) errors.push(`no ${k}: line (what a ${k.toUpperCase()} verdict does, written before the look starts)`);
  if (kv.verdict?.trim() && !(QUICK_LOOK_VERDICTS as readonly string[]).includes(kv.verdict!.trim().toUpperCase())) errors.push(`verdict: is one of ${QUICK_LOOK_VERDICTS.join(', ')}`);
  if (/^yes\b/i.test(kv.loop ?? '')) {
    if (!filled(kv['tasks-from'])) errors.push(`tasks-from: a quick look that iterates on a skill draws its tasks from a Stage-0 result file whose baseline is below ${STAGE0_MAX_BASELINE_PCT}%, run inside the quick look's own cap`);
    else if (readRun) {
      const { run, error } = readStage0(kv['tasks-from']!, readRun);
      if (error) errors.push(`tasks-from: ${error}`);
      else if (cap !== null && run!.spent_usd > cap) errors.push(`tasks-from: ${kv['tasks-from']} spent $${run!.spent_usd}, more than this quick look's cap of $${cap}`);
      else if (run!.baseline_pct >= STAGE0_MAX_BASELINE_PCT) errors.push(`tasks-from: ${kv['tasks-from']} has a baseline of ${run!.baseline_pct}%, not below ${STAGE0_MAX_BASELINE_PCT}%; iterate only on tasks with room to improve`);
    }
  }
  return { cap, errors };
}

export interface LoopCheck { paid: number | null; interim_required: boolean; stage0_required?: boolean; errors: Array<{ section: string; message: string }>; warnings: Array<{ section: string; message: string }> }
export interface LoopSections { pilot: string[] | null; cost: string[] | null; interim: string[] | null; scoring: string[] | null; bars: string[] | null; arms: string[] | null; heldOut: string[] | null; frozen?: string | null; stage0?: string[] | null; readRun?: ReadRun }
/** The dated eval-loop checks over a counted run's preregistration sections. */
export function checkLoop(s: LoopSections): LoopCheck {
  const errors: LoopCheck['errors'] = [];
  const warnings: LoopCheck['warnings'] = [];
  const add = (section: string, message: string) => errors.push({ section, message });
  const scoring = keyValues(s.scoring ?? []);
  const modelJudge = filled(scoring.judge);
  if (s.pilot?.length) {
    const kv = keyValues(s.pilot);
    const share = firstNumber(kv.share);
    if (share === null || share <= 0 || share > PILOT_MAX_SHARE_PCT) add('Pilot', `share: each arm's pilot spends at most ${PILOT_MAX_SHARE_PCT}% of that arm's budget`);
    if (!/^no\b/i.test(kv.counted ?? '')) add('Pilot', 'counted: no (pilot items never count toward the result)');
    for (const [k, what] of [['ran', 'how the pilot shows, on each arm\'s own outputs, that the part under test ran'], ['supply', 'how the pilot shows the units can be supplied at the planned rate'], ['units', 'every unit type the counted run uses, each drawn at least once in the pilot'], ['seed', 'the fixed seed for the draw order, which does not depend on the number of workers']] as const) if (!filled(kv[k])) add('Pilot', `${k}: ${what}`);
    if (modelJudge && !filled(kv.judge)) add('Pilot', 'judge: how the judge is checked against labels on each arm\'s pilot outputs');
  }
  if (modelJudge) {
    if (!/^yes\b/i.test(scoring['per-arm'] ?? '')) add('Scoring', 'per-arm: yes (the judge\'s agreement is read on each arm\'s outputs, not pooled)');
    if (!filled(scoring.effort)) add('Scoring', 'effort: the reasoning effort set in the judge\'s start (left unset, it inherits its parent\'s)');
  }
  const cost = keyValues(s.cost ?? []);
  const paid = dollars(cost.paid);
  if (s.cost?.length) {
    if (paid === null) add('Cost', 'paid: the counted run\'s paid budget as a plain dollar amount, such as $1,200 (no k, ranges, units or arithmetic)');
    if (!filled(cost.meter)) add('Cost', 'meter: the expected meter spend (agent and machine time), or $0');
    if (!filled(cost.ledger)) add('Cost', 'ledger: the private file where the actual cost and the decision it settled are written');
  }
  const interim_required = paid !== null && paid > INTERIM_LOOK_ABOVE_USD;
  if (interim_required) {
    const kv = keyValues(s.interim ?? []);
    if (!s.interim?.length) add('Interim look', `missing: a counted run above $${INTERIM_LOOK_ABOVE_USD} preregisters one look at half its units`);
    else {
      if (firstNumber(kv.at) !== 50) add('Interim look', 'at: 50% (the one look comes at half the units)');
      if (firstNumber(kv.looks) !== 1) add('Interim look', 'looks: 1 (no other look is taken)');
      if (!/o['’]?brien[- ]fleming/i.test(kv.bounds ?? '')) add('Interim look', 'bounds: O\'Brien-Fleming stop bounds, with their values');
      if (!filled(kv.futility)) add('Interim look', 'futility: the result at the look that stops the run as unable to reach its bar');
    }
  }
  const stage0_required = paid !== null && paid >= STAGE0_MIN_PAID_USD;
  if (stage0_required) {
    const stage0Late = s.frozen !== null && s.frozen !== undefined && s.frozen < STAGE0_CHECKS_SINCE;
    for (const message of checkStage0(s.stage0 ?? null, s.readRun)) (stage0Late ? warnings : errors).push({ section: 'Stage 0', message });
  }
  if (SMALLER.test([...(s.arms ?? []), ...(s.bars ?? [])].join('\n')) && !(s.bars ?? []).some(l => /regression test/i.test(l))) add('Bars', 'an arm asks for a smaller change or less code, so "regression test added" is a co-primary bar (a shorter diff can come from skipping the test)');
  const answers = (s.heldOut ?? []).map(l => /^\s*(?:[-*]\s+)?answers(?: on the task machine)?:(.*)$/i.exec(l)?.[1]).find(v => v !== undefined);
  if (s.heldOut?.length && !filled(answers?.trim().replace(/^`(.*)`$/, '$1'))) add('Held-out exposure', 'answers: how each task machine was checked, before any session, for answers the agent could read there');
  const grader = (s.heldOut ?? []).map(l => /^\s*(?:[-*]\s+)?grader:(.*)$/i.exec(l)?.[1]?.trim().replace(/^`(.*)`$/, '$1')).find(v => v !== undefined);
  if (s.heldOut?.length && !(s.frozen && s.frozen < GRADER_CHECK_SINCE) && !(grader && (/^none\b/i.test(grader) || filled(grader)))) add('Held-out exposure', 'grader: how a grader that runs git in the agent\'s repo treats that repo as hostile (eval-plan/SKILL.md, "A grader treats the agent\'s repo as hostile"), or none when no grader runs git there');
  return { paid, interim_required, stage0_required, errors, warnings };
}

/**
 * R116 (Garry, 2026-11-21): no gpt-4o, and no model lib/pricing.ts marks
 * `superseded_by`, in any role a plan chooses: an arm, the judge, a reader or
 * a simulator (docs/TESTING_INTERNALS.md#frontier-models-under-test), with no
 * exception in a new plan. A preregistration frozen before
 * MODEL_GENERATIONS_SINCE keeps its models. One frozen before
 * HISTORICAL_MODELS_SINCE keeps the point releases marked then, and a
 * competitor system's built-in model through its `vendor-default: <model>
 * <system>` line in `## Models`; the check records it and results --check
 * wants the results to name it.
 */
export const MODEL_GENERATIONS_SINCE = '2026-11-21';
export type ModelRole = 'arm' | 'judge' | 'reader' | 'simulator';
export interface ModelUse { model: string; role: ModelRole; loadout?: string }
/** What dry-run and pilot start read from `--prereg <file>`: its `## Models` lines and `frozen:` date, so a vendor-default line and a freeze date count there as in prereg --check. */
export interface PlanModels { file: string; frozen: string | null; models: string[] | null }
export interface ModelGenerationCheck { ok: boolean; exempt: boolean; refused: Array<{ model: string; role: ModelRole; replacement: string }>; exceptions: Array<{ model: string; system: string; roles: ModelRole[] }>; errors: string[] }
export function checkModelGenerations(o: { arms: string[]; judge?: string | null; labellers?: string[]; models?: string[] | null; frozen?: string | null }): ModelGenerationCheck {
  if (o.frozen && o.frozen < MODEL_GENERATIONS_SINCE) return { ok: true, exempt: true, refused: [], exceptions: [], errors: [] };
  const list = (v: string) => v.split(/[\s,]+/).map(m => m.replace(/^`|`$/g, '')).filter(m => m && !PLACEHOLDER.test(m));
  const uses: ModelUse[] = [...o.arms.map(a => ({ model: a.split('#')[0]!, loadout: a.split('#')[1], role: 'arm' as const })), ...list(o.judge ?? '').map(model => ({ model, role: 'judge' as const })), ...(o.labellers ?? []).map(model => ({ model, role: 'reader' as const }))];
  const errors: string[] = [];
  const exceptions: ModelGenerationCheck['exceptions'] = [];
  for (const line of o.models ?? []) {
    const m = /^\s*(?:[-*]\s+)?(readers?|simulators?|vendor-default):(.*)$/i.exec(line);
    if (!m) continue;
    const key = m[1]!.toLowerCase().replace(/s$/, '');
    if (key !== 'vendor-default') { uses.push(...list(m[2]!).map(model => ({ model, role: key as ModelRole }))); continue; }
    if (!o.frozen || o.frozen >= HISTORICAL_MODELS_SINCE) { errors.push(`vendor-default: ${m[2]!.trim() || '(empty)'} keeps a historical model only in a plan frozen before ${HISTORICAL_MODELS_SINCE}; a new run tests the system on a current model`); continue; }
    const [model = '', ...rest] = m[2]!.trim().split(/\s+/);
    const system = rest.join(' ').replace(/^(?:[—–:|-]+|in|for)\s+/i, '').trim();
    if (!model || !filled(system)) errors.push(`vendor-default: ${m[2]!.trim() || '(empty)'} needs the model and the competitor system that ships it as its default, such as "vendor-default: gpt-4o-mini Mem0 1.2 as shipped"`);
    else exceptions.push({ model: model.replace(/^`|`$/g, '').split('#')[0]!, system, roles: [] });
  }
  const bare = (m: string) => m.toLowerCase().replace(/^(?:[a-z-]+[/:])+/, '');
  const word = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');
  const refused: ModelGenerationCheck['refused'] = [];
  for (const use of uses) {
    const replacement = currentReplacement(use.model, o.frozen);
    if (!replacement) continue;
    const exception = use.role === 'arm' && use.loadout ? exceptions.find(e => bare(e.model) === bare(use.model) && word(e.system).startsWith(word(use.loadout!)) && word(use.loadout!) !== '') : undefined;
    if (exception) { if (!exception.roles.includes('arm')) exception.roles.push('arm'); continue; }
    if (!refused.some(r => r.model === use.model && r.role === use.role)) refused.push({ model: use.model, role: use.role, replacement });
  }
  return { ok: !refused.length && !errors.length, exempt: false, refused, exceptions, errors };
}
export const modelGenerationProblems = (c: ModelGenerationCheck) => [...c.refused.map(r => `${r.model} as ${r.role} is an older generation; use ${r.replacement} (R116)`), ...c.errors];
export const renderModelGenerations = (c: ModelGenerationCheck) => [
  ...c.refused.map(r => `MODEL_GENERATION: refused ${r.model} role=${r.role} replacement=${r.replacement} (R116, docs/TESTING_INTERNALS.md#frontier-models-under-test)`),
  ...c.exceptions.map(e => `MODEL_EXCEPTION: ${e.model} vendor-default system=${JSON.stringify(e.system)} roles=${e.roles.join(',') || 'declared'} (the results must name it)`),
].map(l => `${l}\n`).join('');

export interface DecisionsCheck { outcomes: Array<{ result: string; action: string }>; errors: string[] }
/** `## Decisions`: one `if <result>: <what we do>` line per possible result, at least two, and not all the same action. */
export function checkDecisions(body: string[] | null): DecisionsCheck {
  const outcomes: DecisionsCheck['outcomes'] = [];
  for (const line of body ?? []) {
    const m = /^\s*(?:[-*]\s+)?if\s+(.+?):\s*(.*)$/i.exec(line);
    if (m) outcomes.push({ result: m[1]!.trim(), action: m[2]!.trim() });
  }
  if (!body?.length) return { outcomes, errors: [] };
  const errors: string[] = [];
  if (outcomes.length < 2) errors.push('needs one "if <result>: <what we do>" line per possible result, at least two');
  for (const o of outcomes) if (PLACEHOLDER.test(o.action)) errors.push(`if ${o.result}: names no action`);
  const actions = new Set(outcomes.map(o => o.action.toLowerCase().replace(/\s+/g, ' ')));
  if (outcomes.length >= 2 && actions.size === 1) errors.push('every result leads to the same action, so the eval changes nothing; do not run it');
  return { outcomes, errors };
}

export interface ModelLabeller { model: string; anchors: number | null; anchor_pass: number | null; anchors_digest: string | null }
export interface ScoringCheck { judge: string | null; labels: number | null; agreement: number | null; errors: string[]; per_arm?: boolean; min_labels?: number; min_panel_families?: number; max_cant_tell_pct?: number; labeller?: ModelLabeller | null }
/**
 * `## Scoring`: `judge: none` or the judge model; a model judge needs `labels:`
 * (at least judgeMinLabels(frozen): 100, or 40 for a plan frozen before 2026-11-22) and `agreement:` (a kappa bar of at least 0.6) and a family no
 * arm shares. Two or more arms need `paired: yes`, `interval: 95%` and `mdd:`,
 * the smallest difference the run can detect. `labels-by:` is people when absent;
 * a model there is a third-family labeller under R126 (MODEL_LABELLER_DEFAULT).
 */
export function checkScoring(body: string[] | null, arms: string[], frozen: string | null = null): ScoringCheck {
  const min_labels = judgeMinLabels(frozen);
  const min_panel_families = panelMinFamilies(frozen);
  const max_cant_tell_pct = panelMaxCantTellPct(frozen);
  if (!body?.length) return { judge: null, labels: null, agreement: null, errors: [], min_labels, min_panel_families, max_cant_tell_pct };
  const kv = keyValues(body);
  const judge = kv.judge || null;
  const labels = firstNumber(kv.labels);
  const agreement = firstNumber(kv.agreement);
  const errors: string[] = [];
  let labeller: ModelLabeller | null = null;
  if (!judge) errors.push('no judge: line (judge: none, or the judge model)');
  else if (judge.toLowerCase() !== 'none') {
    const by = (kv['labels-by'] ?? 'people').trim();
    if (!(LABEL_SOURCES as readonly string[]).includes(by.toLowerCase())) {
      labeller = { model: by, anchors: firstNumber(kv.anchors), anchor_pass: firstNumber(kv['anchor-pass']), anchors_digest: /^[0-9a-f]{64}$/i.test(kv['anchors-digest'] ?? '') ? kv['anchors-digest']!.toLowerCase() : null };
      errors.push(...labellerErrors(labeller, kv, judge, arms, min_panel_families));
    }
    if (labels === null || labels < min_labels) errors.push(`labels: needs at least ${min_labels} ${labeller ? '' : 'hand-'}labelled outputs the judge is checked against${min_labels > JUDGE_MIN_LABELS ? ` (${JUDGE_MIN_LABELS} only for a plan frozen before ${JUDGE_LABELS_RAISED_SINCE})` : ''}`);
    if (agreement === null || agreement < JUDGE_MIN_KAPPA || agreement > 1) errors.push(`agreement: needs a kappa bar from ${JUDGE_MIN_KAPPA} to 1`);
    const family = modelFamily(judge);
    for (const arm of [...new Set(arms)]) if (modelFamily(arm) === family) errors.push(`judge ${judge} is the same model family (${family}) as arm ${arm}; use a judge from another family`);
  }
  if (new Set(arms).size >= 2) {
    if (!/^yes\b/i.test(kv.paired ?? '')) errors.push('paired: yes (every comparison is reported on paired items)');
    if (firstNumber(kv.interval) !== 95) errors.push('interval: 95% (the interval every comparison is reported with)');
    if (PLACEHOLDER.test(kv.mdd ?? '')) errors.push('mdd: the smallest difference this run can detect, stated before the run');
  }
  return { judge, labels, agreement, errors, per_arm: /^yes\b/i.test(kv['per-arm'] ?? ''), min_labels, min_panel_families, max_cant_tell_pct, labeller };
}

/**
 * A blind model panel as labeller (`labels-by: panel <provider/model>, ...`), code judges only, with the same anchors:
 * each provider family carries 1.0 vote, split evenly among its models, and the judge's own family gets none. A row's
 * label is the one holding a strict majority of the panel's family weight, else "can't tell"; can't-tell rows leave the
 * kappa pairs, and more than PANEL_MAX_CANT_TELL_PCT of them fails the check.
 */
export const PANEL_MIN_FAMILIES = 3;
export const PANEL_MIN_FAMILIES_LEGACY = 2;
export const PANEL_MAX_CANT_TELL_PCT = 15;
export const PANEL_MAX_CANT_TELL_PCT_LEGACY = 20; // pregate-literal: PANEL_MAX_CANT_TELL_PCT=20 legacy cap for plans frozen before PANEL_RULES_RAISED_SINCE
/** R138: plans frozen on or after this date (or without frozen:) require 3+ panel families and <= 15% can't tell; earlier plans keep 2 families and 20%. */
export const PANEL_RULES_RAISED_SINCE = '2026-12-01';
export const panelMinFamilies = (frozen: string | null) => (frozen !== null && frozen < PANEL_RULES_RAISED_SINCE ? PANEL_MIN_FAMILIES_LEGACY : PANEL_MIN_FAMILIES);
export const panelMaxCantTellPct = (frozen: string | null) => (frozen !== null && frozen < PANEL_RULES_RAISED_SINCE ? PANEL_MAX_CANT_TELL_PCT_LEGACY : PANEL_MAX_CANT_TELL_PCT);
export const CANT_TELL = "can't tell";
const MODEL_ID = /^[a-z0-9][a-z0-9.-]*\/(?:[a-z0-9][a-z0-9.-]*\/)?[a-z0-9][a-z0-9.:-]*$/i;
/** The models of a `panel <model>, <model>, ...` labels-by value; null when it names no panel. */
export function panelModels(by: string): string[] | null {
  const m = /^panel\s+(.+)$/i.exec(by.trim());
  return m ? [...new Set(m[1]!.split(',').map(s => s.trim().replace(/^`(.*)`$/, '$1').toLowerCase()).filter(Boolean))] : null;
}
const normProvider = (s: string) => s.replace(/[^a-z0-9]/g, '');
const ROUTE_TAGS = /:(?:free|beta|nitro|exacto|extended|online|floor|thinking)$/;
const BEDROCK_PREFIX = /^(?:(?:us|eu|ap|apac|ca|sa|me|af|global)\.)?([a-z0-9-]+)\.([a-z0-9][a-z0-9.:-]*)$/;
const bedrockLab = (tail: string): { lab: string; model: string } | null => {
  const m = BEDROCK_PREFIX.exec(tail);
  if (!m) return null;
  const p = normProvider(m[1]!);
  const lab = PROVIDER_ALIASES[p] ?? p;
  return KNOWN_LABS.has(lab) ? { lab, model: m[2]!.replace(/-v\d+:\d+$/, '') } : null;
};
const bareModel = (model: string) => {
  const tail = model.toLowerCase().split('#')[0]!.split('/').pop()!;
  const br = bedrockLab(tail);
  return (br ? br.model : tail).replace(ROUTE_TAGS, '');
};
const knownPanelLab = (model: string): string | null => {
  const tail = model.toLowerCase().split('#')[0]!.split('/').pop()!;
  const br = bedrockLab(tail);
  if (br) return br.lab;
  if (bareModel(model) === 'particle-1') return 'deepseek';
  const lab = modelFamily(model);
  return KNOWN_LABS.has(lab) ? lab : null;
};
const opaqueRoutedModel = (model: string) => {
  const parts = model.split('#')[0]!.toLowerCase().split('/');
  if (parts.length < 2 || !MODEL_ROUTERS.test(normProvider(parts[0]!))) return false;
  if (knownPanelLab(model) !== null) return false;
  return parts.length === 2 || MODEL_ROUTERS.test(normProvider(parts[1]!));
};
/** A panel model's provider family: normalized lab or provider prefix (so aliases like mistral/ and mistralai/, or particle-1 and deepseek, share one vote). */
export const panelFamily = (model: string) => {
  const lab = knownPanelLab(model);
  if (lab) return lab;
  const parts = model.split('#')[0]!.toLowerCase().split('/');
  let rawProvider = parts.length >= 2 ? normProvider(parts[0]!) : '';
  if (MODEL_ROUTERS.test(rawProvider)) rawProvider = parts.length >= 3 && !MODEL_ROUTERS.test(normProvider(parts[1]!)) ? normProvider(parts[1]!) : '';
  const provider = PROVIDER_ALIASES[rawProvider] ?? rawProvider;
  return provider || modelFamily(model);
};
const isJudgeExcluded = (model: string, judge: string) => panelFamily(model) === panelFamily(judge) || bareModel(model) === bareModel(judge);
function panelDuplicates(models: string[]): string[] {
  const first = new Map<string, string>();
  const dups: string[] = [];
  for (const m of models) {
    const canon = bareModel(m);
    const prev = first.get(canon);
    if (prev) dups.push(`${m} duplicates ${prev}`);
    else first.set(canon, m);
  }
  return dups;
}
/** Each panel model's vote weight: 1.0 per provider family, split evenly across deduplicated models; the judge's family and opaque router ids are left out. */
export function panelWeights(models: string[], judge: string): Map<string, number> {
  const byFamily = new Map<string, string[]>();
  const seen = new Set<string>();
  for (const m of models) {
    const canon = bareModel(m);
    if (isJudgeExcluded(m, judge) || opaqueRoutedModel(m) || seen.has(canon)) continue;
    seen.add(canon);
    const fam = panelFamily(m);
    byFamily.set(fam, [...(byFamily.get(fam) ?? []), m]);
  }
  return new Map([...byFamily.values()].flatMap(ms => ms.map(m => [m, 1 / ms.length] as [string, number])));
}
/** The label holding a strict majority of the panel's family weight, else CANT_TELL. */
export function panelLabel(votes: Record<string, unknown>, weights: Map<string, number>): string {
  const total = [...weights.values()].reduce((s, w) => s + w, 0);
  const tally = new Map<string, number>();
  for (const [model, w] of weights) { const v = votes[model]; if (scalar(v)) tally.set(String(v), (tally.get(String(v)) ?? 0) + w); }
  return [...tally].find(([, w]) => w > total / 2 + 1e-9)?.[0] ?? CANT_TELL;
}
const panelFamilies = (weights: Map<string, number>) => new Set([...weights.keys()].map(panelFamily)).size;
/** The models a labeller line names (a panel's models, or the one labeller), for the model-generation check. */
export const labellerModels = (l: ModelLabeller | null | undefined) => (l ? panelModels(l.model) ?? [l.model] : []);

/** R126: what a model labeller in `## Scoring` needs before its labels can stand in for people's. */
function labellerErrors(l: ModelLabeller, kv: Record<string, string>, judge: string, arms: string[], minFamilies = PANEL_MIN_FAMILIES): string[] {
  const panel = panelModels(l.model);
  if (panel && !panel.every(m => MODEL_ID.test(m))) return ['labels-by: a panel names each model as <provider>/<model>, comma-separated: panel <provider/model>, <provider/model>, ...'];
  if (!panel && !MODEL_ID.test(l.model)) return [`labels-by: says people, construction or rule, or for a judge that grades code names a third-family model as <provider>/<model>, such as ${MODEL_LABELLER_DEFAULT} (R126)`];
  const errors: string[] = [];
  if (!/^code\b/i.test(kv['label-kind'] ?? '')) errors.push(`label-kind: code (model-made labels count only for a judge that grades code; labels for anything else, quality and taste included, come from people, construction or a rule) (R126, R124)`);
  if (panel) {
    const opaque = panel.filter(opaqueRoutedModel);
    if (opaque.length) errors.push(`labels-by: ${opaque.join(', ')} uses a router prefix without a recognizable provider family; name the lab (<provider>/<model> or <router>/<provider>/<model>)`);
    const dups = panelDuplicates(panel);
    if (dups.length) errors.push(`labels-by: panel lists the same model through multiple routes (${dups.join(', ')}); list each model once`);
    const families = panelFamilies(panelWeights(panel, judge));
    if (families < minFamilies) errors.push(`labels-by: the panel needs models from at least ${minFamilies} provider families once the judge's family (${panelFamily(judge)}) is left out; it has ${families}`);
  } else {
    const family = modelFamily(l.model);
    const families = [modelFamily(judge), ...new Set(arms.map(modelFamily))];
    if (families.includes(family)) errors.push(`labels-by: ${l.model} is the same model family (${family}) as the judge or an arm; the labeller comes from a third family`);
    const geminiInPlay = families.includes(modelFamily(MODEL_LABELLER_DEFAULT));
    if (!DEFAULT_LABELLERS.includes(l.model.toLowerCase()) && !geminiInPlay && !filled(kv['labeller-fallback'])) errors.push(`labels-by: ${MODEL_LABELLER_DEFAULT} labels unless Gemini is the judge or an arm, or a labeller-fallback: line names the run where it missed its anchor pass line`);
  }
  if (!/^yes\b/i.test(kv.blind ?? '')) errors.push('blind: yes (the labeller sees each output with no judge verdict and no arm name)');
  if (l.anchors === null || l.anchors < 1 || !filled(kv.anchors)) errors.push('anchors: <n> frozen known-answer anchors (items whose label is fixed by construction) the labeller answers before its labels count, and where they are frozen');
  if (l.anchor_pass === null || l.anchor_pass < 1 || (l.anchors !== null && l.anchor_pass > l.anchors)) errors.push('anchor-pass: <k>, how many anchors the labeller must answer right before its labels count (1 to the anchors: count)');
  if (l.anchors_digest === null) errors.push('anchors-digest: the 64-hex digest gstack-eval-plan anchors --hash prints for the frozen anchor ids and expected answers, so the answers are scored against the set frozen with the plan');
  return errors;
}

export interface AnchorCheck { labeller: string; n: number; right: number; need_n: number | null; need_right: number | null; frozen: boolean }
export interface PanelCheck { models: string[]; excluded: string[]; families: number; rows: number; cant_tell: number; max_cant_tell_pct?: number }
export interface JudgeLabelCheck { ok: boolean; judge: string; n: number; kappa: number | null; need_n: number; need_kappa: number; problems: string[]; arms: Array<{ arm: string; n: number; kappa: number | null }>; labels_by?: string; anchors?: AnchorCheck | null; panel?: PanelCheck }

/** Cohen's kappa over paired categorical labels; null when chance agreement is total (every label one class). */
export function cohensKappa(pairs: Array<[string, string]>): number | null {
  if (!pairs.length) return null;
  const n = pairs.length;
  const a = new Map<string, number>(); const b = new Map<string, number>();
  let agree = 0;
  for (const [h, j] of pairs) { a.set(h, (a.get(h) ?? 0) + 1); b.set(j, (b.get(j) ?? 0) + 1); if (h === j) agree++; }
  const pe = [...a.keys()].reduce((s, k) => s + (a.get(k)! / n) * ((b.get(k) ?? 0) / n), 0);
  return pe === 1 ? null : (agree / n - pe) / (1 - pe);
}

const scalar = (v: unknown) => (typeof v === 'string' && v.trim() !== '') || typeof v === 'number' || typeof v === 'boolean';
/** The anchor rows of a JSONL file: `{"id", "expected"}`, plus `"label"` (the labeller's answer) when `answered`. */
function anchorRows(text: string, answered: boolean) {
  const rows: Array<{ id: string; expected: string; label: string }> = [];
  const problems: string[] = [];
  const ids = new Set<string>();
  text.split('\n').forEach((line, i) => {
    if (!line.trim()) return;
    let row: { id?: unknown; expected?: unknown; label?: unknown } | null = null;
    try { row = JSON.parse(line); } catch { row = null; }
    if (!row || typeof row !== 'object' || ![row.id, row.expected, ...(answered ? [row.label] : [])].every(scalar)) { problems.push(`anchors line ${i + 1}: needs {"id", "expected"${answered ? ', "label"' : ''}}, each a string, number or boolean`); return; }
    const id = String(row.id);
    if (ids.has(id)) { problems.push(`anchor ${id} appears twice`); return; }
    ids.add(id);
    rows.push({ id, expected: String(row.expected), label: String(row.label) });
  });
  return { rows, problems };
}
/** sha256 of the anchor ids and expected answers, order-free: what `anchors-digest:` freezes in the plan. */
export const anchorSetDigest = (rows: Array<{ id: string; expected: string }>) =>
  createHash('sha256').update(rows.map(r => JSON.stringify([r.id, r.expected])).sort().join('\n')).digest('hex');
/** `gstack-eval-plan anchors --hash`: the digest of a frozen anchor file of `{"id", "expected"}` rows. */
export function hashAnchors(text: string): { n: number; sha256: string; problems: string[] } {
  const { rows, problems } = anchorRows(text, false);
  return { n: rows.length, sha256: anchorSetDigest(rows), problems };
}

/**
 * Score the labeller's answers on the frozen known-answer anchors, JSONL rows `{"id", "expected", "label"}` whose ids
 * and expected answers must hash to the plan's `anchors-digest:`. A "can't tell" or any other answer is a miss.
 */
export function checkAnchors(l: ModelLabeller, anchorsText: string | null, labelIds: Set<string>): { check: AnchorCheck | null; problems: string[] } {
  if (anchorsText === null) return { check: null, problems: [`labels-by: ${l.model} is a model; pass --anchors <file> with its answers on the ${l.anchors ?? 'preregistered'} frozen known-answer anchors, and its labels count only at anchor-pass: ${l.anchor_pass ?? '?'} or better (R126)`] };
  const { rows, problems } = anchorRows(anchorsText, true);
  for (const r of rows) if (labelIds.has(r.id)) problems.push(`anchor ${r.id} is also a label row; anchors do not count toward the labels`);
  if (anchorSetDigest(rows) !== l.anchors_digest) problems.push(`the anchor ids and expected answers hash to ${anchorSetDigest(rows)}, not the frozen anchors-digest ${l.anchors_digest ?? '(none)'}; score the labeller on the anchors frozen with the plan`);
  const right = rows.filter(r => r.label === r.expected && !(r.label === CANT_TELL && panelModels(l.model))).length;
  const check: AnchorCheck = { labeller: l.model, n: rows.length, right, need_n: l.anchors, need_right: l.anchor_pass, frozen: anchorSetDigest(rows) === l.anchors_digest };
  if (l.anchors !== null && rows.length !== l.anchors) problems.push(`${rows.length} anchors answered, the plan froze ${l.anchors}`);
  if (l.anchor_pass === null || right < l.anchor_pass) problems.push(`${l.model} answered ${right} of ${rows.length} anchors right, below the pass line ${l.anchor_pass ?? '?'}; its labels do not count`);
  return { check, problems };
}

/**
 * A panel's label rows carry `"votes": {"<model>": "<label>"}` where a single labeller's carry the label; this writes the
 * panel's label into `field` ("human" on label rows, "label" on anchor rows) so the single-labeller checks read every row,
 * line for line. A row without a vote from every weighted model is a problem and reads as CANT_TELL.
 */
function panelRows(text: string, weights: Map<string, number>, field: 'human' | 'label', what: string): { text: string; problems: string[] } {
  const problems: string[] = [];
  const lines = text.split('\n').map((line, i) => {
    let row: Record<string, unknown> | null = null;
    try { row = line.trim() ? JSON.parse(line) : null; } catch { row = null; }
    if (!row || typeof row !== 'object') return line;
    const { votes, ...rest } = row;
    const lower = votes && typeof votes === 'object' ? Object.fromEntries(Object.entries(votes).map(([k, v]) => [k.toLowerCase(), v])) : null;
    const absent = lower ? [...weights.keys()].filter(m => !scalar(lower[m])) : [];
    if (!lower) problems.push(`${what} line ${i + 1}: a panel row carries "votes": {"<model>": "<label>"}, one per panel model`);
    else if (absent.length) problems.push(`${what} line ${i + 1}: no vote from ${absent.join(', ')}`);
    return JSON.stringify({ ...rest, [field]: lower && !absent.length ? panelLabel(lower, weights) : CANT_TELL });
  });
  return { text: lines.join('\n'), problems };
}

/** Score the preregistered judge against a JSONL file of `{"id", "human", "judge"}` rows (with a model labeller, its labels sit in "human" and its anchor answers pass separately; with a panel, each row's "votes" decide it). */
export function checkJudgeLabels(scoring: ScoringCheck, labelsText: string, planArms: string[] = [], anchorsText: string | null = null): JudgeLabelCheck {
  const need_n = Math.max(scoring.min_labels ?? JUDGE_RAISED_MIN_LABELS, scoring.labels ?? 0);
  const need_kappa = Math.max(JUDGE_MIN_KAPPA, scoring.agreement ?? 0);
  const problems: string[] = [];
  const panelList = scoring.labeller && scoring.judge ? panelModels(scoring.labeller.model) : null;
  const minPanelFamilies = scoring.min_panel_families ?? PANEL_MIN_FAMILIES;
  const maxCantTellPct = scoring.max_cant_tell_pct ?? PANEL_MAX_CANT_TELL_PCT;
  let panel: PanelCheck | undefined;
  if (panelList) {
    const weights = panelWeights(panelList, scoring.judge!);
    const opaque = panelList.filter(opaqueRoutedModel);
    const dups = panelDuplicates(panelList);
    if (!panelList.every(m => MODEL_ID.test(m))) problems.push('labels-by: a panel names each model as <provider>/<model>');
    if (opaque.length) problems.push(`labels-by: ${opaque.join(', ')} uses a router prefix without a recognizable provider family; name the lab (<provider>/<model> or <router>/<provider>/<model>)`);
    if (dups.length) problems.push(`labels-by: panel lists the same model through multiple routes (${dups.join(', ')}); list each model once`);
    if (panelFamilies(weights) < minPanelFamilies) problems.push(`labels-by: the panel needs models from at least ${minPanelFamilies} provider families once the judge's family (${panelFamily(scoring.judge!)}) is left out; it has ${panelFamilies(weights)}`);
    const labelled = panelRows(labelsText, weights, 'human', 'labels');
    labelsText = labelled.text;
    problems.push(...labelled.problems);
    if (anchorsText !== null) { const answered = panelRows(anchorsText, weights, 'label', 'anchors'); anchorsText = answered.text; problems.push(...answered.problems); }
    panel = { models: [...weights.keys()], excluded: panelList.filter(m => isJudgeExcluded(m, scoring.judge!)), families: panelFamilies(weights), rows: 0, cant_tell: 0, max_cant_tell_pct: maxCantTellPct };
  }
  const pairs: Array<[string, string]> = [];
  const ids = new Set<string>();
  const byArm = new Map<string, Array<[string, string]>>();
  const cantByArm = new Map<string, { rows: number; cant_tell: number }>();
  let unarmed = 0;
  labelsText.split('\n').forEach((line, i) => {
    if (!line.trim()) return;
    let row: { id?: unknown; human?: unknown; judge?: unknown; arm?: unknown } | null = null;
    try { row = JSON.parse(line); } catch { row = null; }
    if (!row || typeof row !== 'object' || ![row.id, row.human, row.judge].every(v => (typeof v === 'string' && v.trim() !== '') || typeof v === 'number' || typeof v === 'boolean')) { problems.push(`line ${i + 1}: needs {"id", "human", "judge"}, each a string, number or boolean`); return; }
    if (ids.has(String(row.id))) { problems.push(`id ${String(row.id)} is labelled twice`); return; }
    ids.add(String(row.id));
    const arm = typeof row.arm === 'string' && row.arm.trim() ? row.arm.trim() : null;
    if (panel) {
      const cant = String(row.human) === CANT_TELL;
      panel.rows++; if (cant) panel.cant_tell++;
      const a = cantByArm.get(arm ?? '') ?? { rows: 0, cant_tell: 0 };
      cantByArm.set(arm ?? '', { rows: a.rows + 1, cant_tell: a.cant_tell + (cant ? 1 : 0) });
      if (cant) { if (!arm) unarmed++; return; }
    }
    pairs.push([String(row.human), String(row.judge)]);
    if (arm) byArm.set(arm, [...(byArm.get(arm) ?? []), [String(row.human), String(row.judge)]]); else unarmed++;
  });
  const overCantTell = (c: { rows: number; cant_tell: number }) => c.rows > 0 && 100 * c.cant_tell > maxCantTellPct * c.rows;
  if (panel && overCantTell(panel)) problems.push(`the panel can't tell ${panel.cant_tell} of ${panel.rows} rows, above ${maxCantTellPct}%; a judge checked only on the rows the panel agrees on hides its hard cases`);
  if (panel && scoring.per_arm) for (const [arm, c] of cantByArm) if (arm && overCantTell(c)) problems.push(`arm ${arm}: the panel can't tell ${c.cant_tell} of its ${c.rows} rows, above ${maxCantTellPct}%`);
  const kappa = cohensKappa(pairs);
  if (pairs.length < need_n) problems.push(`${pairs.length} labelled outputs, needs ${need_n}`);
  if (pairs.length && kappa === null) problems.push('every label is one class, so agreement is undefined; label outputs of every kind the judge scores');
  else if (kappa !== null && kappa < need_kappa) problems.push(`kappa ${kappa.toFixed(2)} is below the bar ${need_kappa}`);
  const arms = [...byArm].map(([arm, p]) => ({ arm, n: p.length, kappa: cohensKappa(p) }));
  if (scoring.per_arm && unarmed) problems.push(`per-arm: yes needs an "arm" on every label row; ${unarmed} have none`);
  const planned = [...new Set(planArms)];
  if (scoring.per_arm) {
    const unlabelled = planned.filter(a => !byArm.has(a));
    const unknown = [...byArm.keys()].filter(a => planned.length && !planned.includes(a));
    if (unlabelled.length) problems.push(`per-arm: yes needs labels from every arm in ## Arms; no rows for ${unlabelled.join(', ')}`);
    if (unknown.length) problems.push(`label rows name arms that are not in ## Arms: ${unknown.join(', ')}`);
  }
  if (scoring.per_arm) for (const a of arms) if (a.kappa === null || a.kappa < need_kappa) problems.push(`arm ${a.arm}: kappa ${a.kappa === null ? 'undefined' : a.kappa.toFixed(2)} on its ${a.n} labels is below the bar ${need_kappa}; the judge does not pass on this arm's outputs`);
  if (!scoring.labeller) return { ok: problems.length === 0, judge: scoring.judge ?? 'none', n: pairs.length, kappa, need_n, need_kappa, problems, arms };
  const anchors = checkAnchors(scoring.labeller, anchorsText, ids);
  problems.push(...anchors.problems);
  return { ok: problems.length === 0, judge: scoring.judge ?? 'none', n: pairs.length, kappa, need_n, need_kappa, problems, arms, labels_by: scoring.labeller.model, anchors: anchors.check, ...(panel ? { panel } : {}) };
}

const formatPanelShare = (cantTell: number, rows: number, maxPct: number) => {
  if (!rows) return '0';
  if ((100 * cantTell) % rows === 0) return String((100 * cantTell) / rows);
  const pct = (100 * cantTell) / rows;
  if (100 * cantTell > maxPct * rows) {
    const d1 = pct.toFixed(1);
    if (Number(d1) > maxPct) return d1;
    const d2 = pct.toFixed(2);
    return Number(d2) > maxPct ? d2 : `>${maxPct}`;
  }
  return pct.toFixed(1);
};
export const renderJudgeLabels = (c: JudgeLabelCheck) => (c.panel ? `JUDGE_PANEL: families=${c.panel.families} models=${c.panel.models.join(',')}${c.panel.excluded.length ? ` excluded=${c.panel.excluded.join(',')}` : ''} cant_tell=${c.panel.cant_tell}/${c.panel.rows} share=${formatPanelShare(c.panel.cant_tell, c.panel.rows, c.panel.max_cant_tell_pct ?? PANEL_MAX_CANT_TELL_PCT)}% max=${c.panel.max_cant_tell_pct ?? PANEL_MAX_CANT_TELL_PCT}%\n` : '') + (c.anchors ? `JUDGE_ANCHORS: ${c.anchors.need_right !== null && c.anchors.right >= c.anchors.need_right && c.anchors.n === c.anchors.need_n && c.anchors.frozen ? 'ok' : 'missed'} labeller=${c.anchors.labeller} right=${c.anchors.right}/${c.anchors.n} pass=${c.anchors.need_right ?? '?'} frozen=${c.anchors.frozen ? 'match' : 'mismatch'}\n` : '') + c.arms.map(a => `JUDGE_ARM: ${a.arm} n=${a.n} kappa=${a.kappa === null ? 'undefined' : a.kappa.toFixed(2)} bar=${c.need_kappa}\n`).join('') + `JUDGE_AGREEMENT: ${c.ok ? 'ok' : 'unchecked'} judge=${c.judge} n=${c.n}/${c.need_n} kappa=${c.kappa === null ? 'undefined' : c.kappa.toFixed(2)} bar=${c.need_kappa}${c.labels_by ? ` labels_by=${c.labels_by}` : ''}\n` + (c.labels_by ? `JUDGE_RESULTS_LINE: ${thirdModelLine(c.labels_by, c.judge)}\n` : '');
