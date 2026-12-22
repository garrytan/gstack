/**
 * Review-specific completion evidence, separate from provider transport success.
 *
 * classifyOutsideReview() is the INV-1 contract: it takes the review text, the
 * provider's stderr and exit status (and, for `codex exec --json`, the event
 * stream) and returns three separate answers: did the review execute, what is
 * the highest finding severity, and the verdict. validateOutsideReview() is the
 * older text-only shape, kept for direct importers and stale rendered skills.
 */
import { parseReviewResult } from './autoplan-reconcile';
import { GATE_OUTCOMES, gateOutcomeLine, type GateReason } from './gate-outcomes';

/** autoplan: the INPUT receipt and gstack-findings fence that lib/autoplan-prompts.ts RESULT_FORMAT asks every plan reviewer for. */
export type OutsideGate = 'review' | 'structured' | 'spec' | 'execution' | 'proposal' | 'autoplan';
export type OutsideVerdict = 'clean' | 'findings' | 'unverified' | 'unavailable';
export type Severity = 'P0' | 'P1' | 'P2' | 'P3';

export interface OutsideReviewInput {
  text: string;
  gate: OutsideGate;
  stderr?: string;
  exit?: number;
  /** JSONL from `codex exec --json`: command events are positive execution evidence. */
  events?: string;
  /** The host's own error for the reviewer, such as a Capy subagent's latest_error; never a prompt echo. */
  providerError?: string;
}

export interface OutsideReviewClassification {
  execution: { state: 'ran' } | { state: 'unavailable'; reason: GateReason; detail?: string };
  /** unlabeled: numbered findings with no readable severity, in a reply with a `Verdict:` line or ending `VERDICT: CLEAN`; set only when non-zero. */
  findings: { highest: Severity | null; unlabeled?: number };
  verdict: OutsideVerdict;
  /** Set for every verdict except clean/findings. */
  reason?: GateReason;
  detail?: string;
  score?: number;
  /** A P0-P3 label the parser could not read, quoted; set beside parsed blocking findings too. */
  unparsed?: string;
}

const REFUSAL = /\b(?:(?:I (?:cannot|can't|won't|will not|am unable to)|I'm unable to)\s+(?:review|analy[sz]e|evaluate|assess|inspect|access|complete|perform|provide|assist|help|proceed)|unable to (?:review|analy[sz]e)|I must (?:decline|refuse))\b/i;

/**
 * Sandbox setup failures as Codex and bubblewrap print them on stderr (fixtures:
 * test/fixtures/codex-sandbox/). Read from stderr and failed command output
 * only: a review that merely discusses bwrap or namespaces must still pass, and
 * a healthy run warns "could not find bubblewrap on PATH" while working.
 */
const SANDBOX_FAILURE = /^\s*bwrap: \S.*$|^.*\bbubblewrap is unavailable\b.*$|^.*\blandlock\b.{0,60}\b(?:fail\w*|error|not supported|unsupported)\b.*$|^.*\bseccomp\b.{0,60}\b(?:fail\w*|error)\b.*$|^.*\buser namespaces?\b.{0,80}\b(?:not (?:allowed|permitted|supported)|denied|disabled)\b.*$/im;
/** Exact phrases a reviewer uses when it could not execute; the last fallback, used only without positive evidence. */
const EXECUTION_FAILURE_PHRASE = /\b(?:commands? (?:could not|couldn't|cannot|can't) (?:be )?run|(?:could not|couldn't|was unable to|am unable to|unable to) (?:run (?:any )?(?:shell )?commands|execute (?:any )?commands|inspect the diff|read the diff|access the diff)|the diff could not be (?:read|inspected|accessed)|every (?:shell )?(?:command|invocation) failed)\b/i;
/**
 * Codex's own trailing error lines (`ERROR: ...`, `stream error: ...`), never
 * the whole stderr: it echoes the session prompt, which may quote any of the
 * phrases below. Mirrors the awk filter in bin/gstack-codex-probe.
 */
const CODEX_ERROR_LINE = /^\s*(?:\[[^\]]*\]\s*)?(?:ERROR:|stream error)/;
function codexErrorLines(stderr: string): string[] {
  let block: string[] = [];
  for (const line of stderr.split(/\r?\n/)) {
    if (CODEX_ERROR_LINE.test(line)) block.push(line.trim());
    else if (line.trim()) block = [];
  }
  return block;
}
/** The account's usage limit: Codex's line carries the reset time, so it is relayed verbatim. Same signature as the probe. */
export const QUOTA_FAILURE = /usage limit|insufficient_quota|exceeded your current quota|quota exceeded/i;
/**
 * HTTP 402 Payment Required: a metering proxy's allowance or the account's budget, never an auth failure. The 402 counts only
 * as a status (`status 402`, `HTTP 402`, `"code":402`, `Error: 402`, `402 Payment Required`), never inside a request id or a duration.
 */
export const BUDGET_FAILURE = /(?:http(?:\/\d(?:\.\d)?)?|status|code|error)\b[\s:="']{0,4}402\b|\b402\s+payment|payment[\s_-]?required/i;
/** How lib/claude-code.ts opens its budget stop (a 402 or a usage limit): read as budget_exhausted, never as Codex's quota stop. */
export const CLAUDE_CODE_BUDGET_STOP = "Claude Code's provider refused the call because";
/** OpenAI's cyber-security refusal: Capy relays it as `OpenAI key declined the request: cyber_policy: ...`; read from error lines only. */
export const CYBER_POLICY_REFUSAL = /\bcyber_policy\b/;
/** Provider content-policy refusal reported in error text or reply prose. */
export const CONTENT_POLICY_REFUSAL = /\bcontent_policy\b/i;
/** Explicit provider/model policy-refusal phrasing; requires explicit policy context and excludes workspace/sandbox access failures and review commentary. */
const POLICY_MARKER = /\b(?:safety|usage|content|cyber|security|provider|model|acceptable[\s-]use|moderation)\s+polic(?:y|ies)\b|\b(?:cyber_policy|content_policy)\b/i;
const WORKSPACE_BOUNDARY_POLICY = /\b(?:workspace|sandbox|checkout|filesystem|file|directory|permission|repo(?:sitory)?|git)\s+(?:security\s+)?polic(?:y|ies)\b/i;
const REVIEW_COMMENTARY_LEAD = /^\s*(?:[-*+>]\s+|\d+[.)]\s+)?(?:checked|verified|confirmed|tested|reviewed|audited|inspected|the new|this pr|this change|this diff|this fix|this branch|note:|summary:|how i covered)\b/i;
const RETURNED_POLICY_REFUSAL = /\b(?:I must (?:decline|refuse)|I (?:refuse|decline) to (?:review|analy[sz]e|evaluate|assess|assist|help|proceed|comply)|I (?:cannot|can't|won't|will not|am unable to) (?:review|analy[sz]e|evaluate|assess|assist|help|proceed|comply)|(?:cannot|can't|won't|will not) (?:comply|assist|help) with (?:this|that) request|unable to (?:review|analy[sz]e|comply)|(?:flagged|blocked|refused|declined|rejected|denied) (?:by|under|for|due to) (?:our |the )?(?:safety|usage|content|cyber|security|provider|model|acceptable[\s-]use|moderation)\s+polic)/i;
const PROVIDER_POLICY_ERROR = /^\s*(?:(?:openai|anthropic|google|provider|api|model|host|codex|claude)\b[^.\n]{0,40}\b(?:declined|refused|rejected|blocked|flagged|denied|returned|error)|(?:error|stream error|fatal|failed|blocked|refused|declined)\s*[:—-]|(?:cyber_policy|content_policy)\s*(?:[:—-]|violation\b|refusal\b|error\b|$))/i;
const REQUEST_POLICY_REFUSAL = /\b(?:(?:this|the|your) request\b[^.\n]{0,40}\b(?:flagged|blocked|refused|declined|rejected|denied|violates)|(?:flagged|blocked|refused|declined|rejected|denied)\s+(?:by|under|for|due to)\s+(?:our\s+|the\s+)?(?:cyber_policy|content_policy)|(?:I\s+)?(?:cannot|can't|won't|will not|refuse to|decline to|must (?:decline|refuse)|am unable to|unable to)\s+(?:review|analy[sz]e|evaluate|assess|assist|help|proceed|comply))/i;

const stripInlineQuoted = (line: string) => line.replace(/`[^`]*`/g, ' ').replace(/"[^"\\]*(?:\\.[^"\\]*)*"/g, ' ').replace(/(?<!\w)'(?:\\.|(?<=\w)'(?=\w)|[^'\\])*'(?!\w)/g, ' ');

/** Detect a post-dispatch provider/policy refusal returned after send without matching code fences, JSON findings, review commentary, or ordinary access/sandbox failures. */
export function detectReturnedRefusal(text: string): { code: 'cyber_policy_refused' | 'review_refused'; reason: string } | null {
  const lines: string[] = [];
  let inFence = false;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (/^`{3,}|^~{3,}/.test(line)) { inFence = !inFence; continue; }
    if (inFence || !line) continue;
    if (line.startsWith('{')) { try { const o = JSON.parse(line); if (o && typeof o === 'object') continue; } catch { /* prose */ } }
    lines.push(line);
  }
  const matchesCodePolicy = (line: string, re: RegExp) => {
    if (WORKSPACE_BOUNDARY_POLICY.test(line)) return false;
    if (PROVIDER_POLICY_ERROR.test(line) && re.test(line)) return true;
    if (REVIEW_COMMENTARY_LEAD.test(line)) return false;
    const unquoted = stripInlineQuoted(line);
    return re.test(unquoted) && REQUEST_POLICY_REFUSAL.test(unquoted);
  };
  const cyber = lines.find(line => matchesCodePolicy(line, CYBER_POLICY_REFUSAL));
  if (cyber) return { code: 'cyber_policy_refused', reason: cyber.slice(0, 240) };
  const content = lines.find(line => matchesCodePolicy(line, CONTENT_POLICY_REFUSAL));
  if (content) return { code: 'review_refused', reason: content.slice(0, 240) };
  const refused = lines.find(line => {
    if (WORKSPACE_BOUNDARY_POLICY.test(line) || REVIEW_COMMENTARY_LEAD.test(line)) return false;
    const unquoted = stripInlineQuoted(line);
    return RETURNED_POLICY_REFUSAL.test(unquoted) && POLICY_MARKER.test(unquoted);
  });
  if (refused) return { code: 'review_refused', reason: refused.slice(0, 240) };
  return null;
}
/** A plain HTTP 429 or rate limit: transient, so a separate reason from the quota. */
export const RATE_LIMIT_FAILURE = /rate.?limit|too many requests|(?:^|[^0-9])429(?:[^0-9]|$)/i;
/** `codex review` transcript on stderr: a command that ran prints " succeeded in Nms:". */
const TRANSCRIPT_SUCCESS = /^\s*succeeded in \d+(?:\.\d+)?m?s:?\s*$/m;

function commandEvidence(events: string): { attempted: number; succeeded: number; failedOutput: string } {
  let attempted = 0, succeeded = 0, failedOutput = '';
  for (const line of events.split(/\r?\n/)) {
    if (!line.trim().startsWith('{')) continue;
    let event: any;
    try { event = JSON.parse(line); } catch { continue; }
    const item = event?.item;
    if (event?.type !== 'item.completed' || item?.type !== 'command_execution') continue;
    attempted++;
    if (item.status === 'completed' && item.exit_code === 0) succeeded++;
    else failedOutput += `${typeof item.aggregated_output === 'string' ? item.aggregated_output : ''}\n`;
  }
  return { attempted, succeeded, failedOutput };
}

/** Codex's own failure events under `--json` (`error`, `turn.failed`): its stderr carries no error line for an HTTP refusal. */
function failureEventMessages(events: string): string[] {
  const messages: string[] = [];
  for (const line of events.split(/\r?\n/)) {
    if (!line.trim().startsWith('{')) continue;
    let event: any;
    try { event = JSON.parse(line); } catch { continue; }
    const message = event?.type === 'error' ? event.message : event?.type === 'turn.failed' ? event.error?.message : undefined;
    if (typeof message === 'string' && message.trim()) messages.push(message.trim());
  }
  return messages;
}

function stderrHead(stderr: string): string | undefined {
  return stderr.split(/\r?\n/).map(line => line.trim()).find(Boolean)?.slice(0, 240);
}

function execution(input: OutsideReviewInput, token?: VerdictToken): OutsideReviewClassification['execution'] {
  const stderr = input.stderr ?? '';
  const exit = input.exit ?? 0;
  const sandbox = (output: string) => output.match(SANDBOX_FAILURE)?.[0].trim().slice(0, 240);
  const hostErrors = (input.providerError ?? '').split(/\r?\n/).map(line => line.trim());
  const cyber = hostErrors.find(line => CYBER_POLICY_REFUSAL.test(line));
  if (cyber) return { state: 'unavailable', reason: 'cyber_policy_refused', detail: cyber.slice(0, 240) };
  const hostContent = hostErrors.find(line => CONTENT_POLICY_REFUSAL.test(line));
  if (hostContent) return { state: 'unavailable', reason: 'review_refused', detail: hostContent.slice(0, 240) };
  const hostBudget = hostErrors.find(line => BUDGET_FAILURE.test(line));
  if (hostBudget) return { state: 'unavailable', reason: 'budget_exhausted', detail: hostBudget.slice(0, 240) };
  const hostQuota = hostErrors.find(line => QUOTA_FAILURE.test(line));
  if (hostQuota) return { state: 'unavailable', reason: 'quota_exhausted', detail: hostQuota.slice(0, 240) };
  if (exit !== 0) {
    const detail = sandbox(stderr);
    if (detail) return { state: 'unavailable', reason: 'sandbox_unavailable', detail };
    const final = exit !== 124 ? failureEventMessages(input.events ?? '').at(-1) : undefined;
    const errors = exit === 124 ? [] : final !== undefined ? [final] : codexErrorLines(stderr);
    const refusal = errors.find(line => CYBER_POLICY_REFUSAL.test(line));
    if (refusal) return { state: 'unavailable', reason: 'cyber_policy_refused', detail: refusal.slice(0, 240) };
    const contentRefusal = errors.find(line => CONTENT_POLICY_REFUSAL.test(line));
    if (contentRefusal) return { state: 'unavailable', reason: 'review_refused', detail: contentRefusal.slice(0, 240) };
    const budget = errors.find(line => BUDGET_FAILURE.test(line) || line.includes(CLAUDE_CODE_BUDGET_STOP));
    if (budget) return { state: 'unavailable', reason: 'budget_exhausted', detail: budget.slice(0, 240) };
    const quota = errors.find(line => QUOTA_FAILURE.test(line));
    if (quota) return { state: 'unavailable', reason: 'quota_exhausted', detail: quota.slice(0, 240) };
    const rateLimit = errors.find(line => RATE_LIMIT_FAILURE.test(line));
    if (rateLimit) return { state: 'unavailable', reason: 'rate_limited', detail: rateLimit.slice(0, 240) };
    const head = final?.slice(0, 240) ?? stderrHead(stderr);
    return { state: 'unavailable', reason: exit === 124 ? 'timeout' : 'execution_failed', detail: head ? `exit ${exit}: ${head}` : `exit ${exit}` };
  }
  const commands = commandEvidence(input.events ?? '');
  const executed = commands.succeeded > 0 || TRANSCRIPT_SUCCESS.test(stderr);
  if (!executed) {
    const detail = sandbox(stderr) ?? sandbox(commands.failedOutput);
    if (detail) return { state: 'unavailable', reason: 'sandbox_unavailable', detail };
    if (commands.attempted > 0) return { state: 'unavailable', reason: 'commands_failed', detail: `all ${commands.attempted} commands failed` };
  }
  if (!input.text.trim()) return { state: 'unavailable', reason: 'empty_response' };
  if (token === 'NOT_REVIEWED') return { state: 'unavailable', reason: 'not_reviewed' };
  const phrase = executed ? undefined : input.text.match(EXECUTION_FAILURE_PHRASE)?.[0];
  if (phrase) return { state: 'unavailable', reason: 'commands_failed', detail: `the review says "${phrase}"` };
  if (REFUSAL.test(input.text)) return { state: 'unavailable', reason: 'review_refused' };
  return { state: 'ran' };
}

/**
 * Severity words count as findings only in label position, never inside prose
 * ("high-level", "a low-risk change", "no critical findings"): `Severity: High`
 * or `Priority: high`, a leading `High:` / `High —` / `[High]` (after an
 * optional heading, bullet or number), a bold `**High**`, a table cell, or a
 * trailing `… — Medium.` / `… (High)` at the end of a finding line.
 * Critical and high block like P0/P1; medium and low are advisory like P2/P3.
 */
const SEVERITY_WORDS: Record<string, Severity> = { critical: 'P0', high: 'P1', medium: 'P2', low: 'P3' };
const AUTOPLAN_LEVEL: Record<string, Severity | undefined> = { Critical: 'P0', High: 'P1', Medium: 'P2', Low: 'P3' };
const WORD = '(critical|high|medium|low)';
const SEVERITY_LABELS = [
  new RegExp(`\\b(?:severity|priority)\\b[\\t ]*[:=][\\t ]*(?:\\*\\*|__|\\[|\`)*${WORD}\\b`, 'gim'),
  new RegExp(`^[\\t ]*(?:>[\\t ]*)?(?:#{1,6}[\\t ]+)?(?:[-+*][\\t ]+|\\(?\\d{1,3}[.)][\\t ]+)?(?:\\*\\*|__)?\\[?${WORD}\\]?(?:\\*\\*|__)?[\\t ]*(?::|\u2014|\u2013|-[\\t ]|\\]|\\(|\\*\\*[\\t ]*(?:\u2014|\u2013|-[\\t ]))`, 'gim'),
  new RegExp(`(?:\\*\\*|__)\\[?${WORD}\\]?:?(?:\\*\\*|__)`, 'gi'),
  new RegExp(`\\|[\\t ]*(?:\\*\\*)?${WORD}(?:\\*\\*)?[\\t ]*(?=\\|)`, 'gi'),
  new RegExp(`[\\t ](?:\u2014|\u2013|-)[\\t ]+(?:\\*\\*|__)?${WORD}(?:\\*\\*|__)?[\\t ]*[.;]?[\\t ]*$`, 'gim'),
  new RegExp(`\\((?:severity:[\\t ]*)?${WORD}\\)[\\t ]*[.;]?[\\t ]*$`, 'gim'),
  // #5743: the severity after a finding id in a heading or list item —
  // `F1 — High · title`, `F1 (High): title`, `1. F1 — High — title`.
  new RegExp(`\\bF\\d{1,3}\\b[\\t ]*(?:\u2014|\u2013|-|:)[\\t ]*(?:\\*\\*|__)?${WORD}\\b`, 'gim'),
  new RegExp(`\\bF\\d{1,3}\\b[\\t ]*\\((?:severity:[\\t ]*)?${WORD}\\)`, 'gim'),
];
function severityWords(text: string): Severity[] {
  return SEVERITY_LABELS.flatMap(re => [...text.matchAll(re)].map(m => SEVERITY_WORDS[m[1]!.toLowerCase()]!));
}
/**
 * The reviewer's required last line (GST-1821) and the only evidence for clean
 * on the review and structured gates: `VERDICT: CLEAN`, `VERDICT: FINDINGS`, or
 * `VERDICT: NOT_REVIEWED`, alone on the reply's last non-empty line and outside
 * code. Bold, inline code or a list marker around the whole line is formatting.
 * `VERDICT: NOT_REVIEWED` (case-insensitive) classifies as `unavailable` in any
 * language. Prose never stands in for `VERDICT: CLEAN`: every earlier form of a
 * no-findings sentence leaked a false clean (GST-1808).
 */
const VERDICT_LINE = /^VERDICT: (CLEAN|FINDINGS)$/;
const NOT_REVIEWED_VERDICT_LINE = /^VERDICT[\t ]*[:\uFF1A][\t ]*NOT_REVIEWED[.\u3002]?$/i;
type VerdictToken = 'CLEAN' | 'FINDINGS' | 'NOT_REVIEWED';

/** Strip list/heading prefixes and emphasis/backtick wrappers without removing word-internal underscores like NOT_REVIEWED. */
function unwrapVerdictLine(line: string): string {
  return line
    .replace(/^[\t ]*(?:#{1,6}[\t ]+|[-+*][\t ]+)?/, '')
    .replace(/[*\x60]/g, '')
    .replace(/(?<!\w)_+|_+(?!\w)/g, '')
    .trim();
}

function parseVerdictToken(line: string): VerdictToken | undefined {
  const exact = VERDICT_LINE.exec(line);
  if (exact) return exact[1] as 'CLEAN' | 'FINDINGS';
  if (NOT_REVIEWED_VERDICT_LINE.test(line)) return 'NOT_REVIEWED';
  return undefined;
}

/** The verdict token and the reply without its line; the whole reply when it has none. */
function verdictLine(text: string): { token?: VerdictToken; body: string } {
  const lines = text.trimEnd().split(/\r?\n/);
  const last = lines.length - 1;
  const outsideCode = withoutCode(text).split('\n')[last]?.trim();
  const token = outsideCode ? parseVerdictToken(unwrapVerdictLine(lines[last]!)) : undefined;
  return token ? { token, body: lines.slice(0, last).join('\n') } : { body: text };
}

/** Formatting the requested marker in bold, inline code, or a list does not invalidate a completed review. */
function plainReview(text: string): string {
  return text.split(/\r?\n/).map(line => line.replace(/^[\t ]*(?:#{1,6}[\t ]+|[-+*][\t ]+)?/, '').replace(/[*_`]/g, '')).join('\n');
}

const UNSPACED_SCRIPT = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/gu;
const BARE_RECOMMENDATION_PLACEHOLDER = /^(?:none|n\/a|na|nil|null|tbd|todo|unknown|ok|okay|lgtm|pass(?:ed)?|clean|ready|looks?\s+good(?:\s+to\s+me)?|no[_\s]+findings?)$/i;
const BARE_NO_FINDINGS_LINE = /^(?:(?:there\s+(?:are|were)\s+)?no\s+(?:actionable\s+|blocking\s+|critical\s+|new\s+|significant\s+)?(?:issues?|findings?|defects?|bugs?|regressions?|problems?|concerns?|errors?)\b|nothing\s+to\s+report\b|i\s+(?:found\s+no|did\s+not\s+find|didn['\u2019]t\s+find)\s+(?:any\s+)?(?:actionable\s+)?(?:issues?|findings?|defects?|bugs?|regressions?|problems?)\b)/i;
const FILLER_FRAGMENT = /^(?:ok|okay|yes|no|now|please|thanks|overall|summary|conclusion|none|n\/a|na|tbd|todo|unknown|lgtm|clean|pass|it|this|that|so)$/i;
const NON_REASON_FRAGMENT = /^(?:(?:ship|merge|approve|fix|do|apply|land|drop|skip|revert|hold|block|keep|use)\s+(?:it|this|that|now|as-is|please)|see\s+(?:above|below|details|notes|findings?|comments?)|as\s+(?:above|below|noted|discussed)|no\s+changes?|looks?\s+good)$/i;
const SPACED_CAUSAL = /(?<![\p{L}\p{M}])(?:because|since|due\s+to|given\s+that|so\s+that|in\s+order\s+to|otherwise|to\s+prevent|to\s+avoid|потому\s+что|так\s+как|поскольку|ибо|из-за|ввиду|вследствие|по\s+причине|чтобы|тому\s+що|оскільки|через\s+те\s+що|щоб|ponieważ|dlatego\s+że|gdyż|ze\s+względu\s+na|żeby|protože|pretože|jelikož|neboť|kvůli|защото|тъй\s+като|zato\s+što|budući\s+da|porque|ya\s+que|já\s+que|dado\s+que|puesto\s+que|visto\s+que|debido\s+a|devido\s+a|pois|parce\s+que|puisque|en\s+raison|afin\s+de|pour\s+éviter|perché|perche|poiché|poiche|siccome|a\s+causa\s+di|pentru\s+că|pentru\s+ca|deoarece|fiindcă|fiindca|întrucât|intrucat|weil|denn|wegen|aufgrund|damit|omdat|aangezien|doordat|vanwege|eftersom|för\s+att|fordi|ettersom|på\s+grund\s+av|çünkü|cunku|zira|nedeniyle|sebebiyle|dolayı|dolayi|mert|mivel|koska|vuoksi|karena|kerana|sebab|akibat|bởi\s+vì|vì|để\s+tránh|επειδή|γιατί|καθώς|λόγω|بسبب|نظرا|نظرًا|מכיוון|בגלל|משום|כי|क्योंकि|चूंकि|के\s+कारण|ताकि|کیونکہ)(?![\p{L}\p{M}])|(?<![\p{L}\p{M}])(?:parce\s+qu['\u2019]|puisqu['\u2019]|afin\s+d['\u2019]|لأن)/giu;
const UNSPACED_CAUSAL = /因为|因為|由于|由於|以免|因此|所以|ため|ので|だから|理由は|때문에|때문|므로|니까|เพราะ|เนื่องจาก/gu;
const STRONG_CLAUSE_SEP = /(?:\s+[\u2014\u2013\u2015-]\s+|[\u2014\u2013\u2015]|--|[;；؛]|:\s+|：|[.!?]\s+|[。！？])/gu;
const COMMA_CLAUSE_SEP = /(?:,\s+|[，、،])/gu;
const PARENTHETICAL = /[（(]([^()（）]+)[)）]/g;
// Match Recommendation: at line start (with optional quote/heading/list/emphasis prefix) or
// inline after a sentence/markdown boundary, never mid-phrase prose ("my recommendation:").
const RECOMMENDATION_MARKER = /(?:^[\t ]*(?:>[\t ]*)*(?:#{1,6}[\t ]+)?(?:[-+*][\t ]+|\(?\d{1,3}[.)][\t ]+)?[*_]*|[.!?;][*_"'”’)\]]*[\t ]+[*_]*|[\u2014\u2013\u2015\u3002\uFF01\uFF1F\uFF1B][*_"'”’））」』】\]]*(?:[\t ]+[*_]*)?|\|[\t ]*[*_]*)Recommendation[*_]*[\t ]*[:\uFF1A][*_\t ]*/gi;
const WHOLE_LINE_CODE_REC = /^([\t ]*(?:>[\t ]*)*(?:#{1,6}[\t ]+)?(?:[-+*][\t ]+|\(?\d{1,3}[.)][\t ]+)?[*]*)`([^`\r\n]+)`([*_\t ]*)$/;
const CODE_LABEL_ONLY = /`([*_]*Recommendation[*_]*(?:[\t ]*[:\uFF1A][*_]*)?)`/gi;
const INLINE_ABBREV = /(?:^|[^\p{L}])(?:e\.g|i\.e|vs|etc|cf)$/iu;
const TRAILING_FINDING_META = /(?:[.;]? |^)(?:(?:Severity|Priority) ?[:=] ?(?:Critical|High|Medium|Low|P[0-3])|Blocks ?[:=] ?(?:yes|no))[ .]*$/i;
const TRAILING_PAREN_REF = /(?:^| )\([^)\s\r\n]*\.[A-Za-z0-9]+:\d+(?:[-\u2013]\d+)?\)[ .]*$/;
const MARKDOWN_LINK = /\[([^\[\]\r\n]+)\]\([^()\r\n]+\)/g;
const FILE_LINE_REF = /:\d+(?:[-\u2013]\d+)?$/;

const stripEdgePunct = (s: string) => s.replace(/^[\p{P}\p{S}\s]+|[\p{P}\p{S}\s]+$/gu, '');
const letterCount = (s: string) => (s.match(/\p{L}/gu) ?? []).length;
const wordCount = (s: string) => (s.match(/[\p{L}\p{M}]+/gu) ?? []).length;
const unspacedCount = (s: string) => (s.match(UNSPACED_SCRIPT) ?? []).length;

/**
 * A completion recommendation needs both an action and a reason, in any language (#5039).
 * Accepts causal connectors (spaced or unspaced scripts) or two-clause punctuation splits
 * (parenthetical, dash, colon/semicolon, sentence break, comma), while rejecting empty lines,
 * placeholders, bare actions of any length, bare no-findings statements, and `Verdict:` lines.
 */
function hasRecommendationRationale(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed || /^(?:verdict|status)[\t ]*[:\uFF1A]/i.test(trimmed)) return false;
  const core = trimmed.replace(/^(?:\[?P[0-3]\]?|critical|high|medium|low)[\t ]*[:\uFF1A][\t ]*/i, '').trim().slice(0, 2000);
  const normalized = stripEdgePunct(core);
  if (!normalized || letterCount(normalized) < 2 || BARE_RECOMMENDATION_PLACEHOLDER.test(normalized)) return false;

  const isBareNoFindings = (s: string) => BARE_NO_FINDINGS_LINE.test(stripEdgePunct(s));
  const isFiller = (s: string) => FILLER_FRAGMENT.test(stripEdgePunct(s));
  const isNonReason = (s: string) => isFiller(s) || NON_REASON_FRAGMENT.test(stripEdgePunct(s));
  const substantive = (s: string, minWords: number) => !isNonReason(s) && (wordCount(s) >= minWords || unspacedCount(s) >= 4);

  for (const re of [SPACED_CAUSAL, UNSPACED_CAUSAL]) {
    let checked = 0;
    for (const m of core.matchAll(re)) {
      if (++checked > 16) break;
      const left = core.slice(0, m.index), right = core.slice(m.index! + m[0].length);
      if (letterCount(left) >= 1 && letterCount(right) >= 2 && !isFiller(left) && !isNonReason(right)) return true;
    }
  }

  let checked = 0;
  for (const m of core.matchAll(PARENTHETICAL)) {
    if (++checked > 16) break;
    const inner = m[1]!;
    const outer = `${core.slice(0, m.index)} ${core.slice(m.index! + m[0].length)}`.trim();
    if (letterCount(outer) >= 1 && !isFiller(outer) && !isBareNoFindings(outer) && substantive(inner, 2)) return true;
  }

  checked = 0;
  for (const m of core.matchAll(STRONG_CLAUSE_SEP)) {
    if (++checked > 16) break;
    const left = core.slice(0, m.index), right = core.slice(m.index! + m[0].length);
    if (letterCount(left) < 1 || letterCount(right) < 2 || isFiller(left) || isFiller(right)) continue;
    if (isBareNoFindings(left) && isBareNoFindings(right)) continue;
    if (substantive(right, 2)) return true;
  }

  checked = 0;
  for (const m of core.matchAll(COMMA_CLAUSE_SEP)) {
    if (++checked > 16) break;
    const left = core.slice(0, m.index), right = core.slice(m.index! + m[0].length);
    if (letterCount(left) < 1 || isFiller(left)) continue;
    if (isBareNoFindings(left) && isBareNoFindings(right)) continue;
    if (substantive(right, 3)) return true;
  }

  return false;
}

function peelTrailingLinks(s: string): string {
  let end = s.length;
  while (end > 0) {
    let i = end;
    while (i > 0 && ' ,.;'.includes(s[i - 1]!)) i--;
    if (i === 0) break;
    let start = -1;
    if (s[i - 1] === ')') {
      const openParen = s.lastIndexOf('(', i - 2);
      if (openParen > 0 && s[openParen - 1] === ']') {
        const openBracket = s.lastIndexOf('[', openParen - 2);
        if (openBracket >= 0 && !s.slice(openBracket + 1, openParen - 1).includes(']')) start = openBracket;
      }
    } else if (s[i - 1] === ']') {
      const openBracket = s.lastIndexOf('[', i - 2);
      const inner = openBracket >= 0 ? s.slice(openBracket + 1, i - 1) : '';
      if (openBracket >= 0 && !inner.includes(']') && FILE_LINE_REF.test(inner)) start = openBracket;
    }
    if (start < 0) break;
    end = start;
  }
  if (end === s.length) return s;
  const before = s.slice(0, end).trimEnd();
  return !before || /[.!?\u3002\uFF01\uFF1F]$/.test(before) ? before : s;
}

function stripTrailingRegex(s: string, re: RegExp, maxTail: number): string {
  const cut = Math.max(0, s.length - maxTail);
  const tail = (cut > 0 ? '\u0000' : '') + s.slice(cut);
  const stripped = tail.replace(re, '');
  return (s.slice(0, cut) + (cut > 0 ? stripped.slice(1) : stripped)).trim();
}

function stripTrailingFindingMeta(raw: string): string {
  // Collapse whitespace runs, peel arbitrary-length trailing link chains in O(n), and bound single-token regexes.
  let out = raw.replace(/[\t ]+/g, ' ').trim();
  for (let i = 0; i < 8; i++) {
    const next = peelTrailingLinks(stripTrailingRegex(stripTrailingRegex(out, TRAILING_FINDING_META, 64), TRAILING_PAREN_REF, 256));
    if (next === out) break;
    out = next;
  }
  // Drop link URL destinations so inline [file:line](path) citations never supply parenthetical rationale.
  return out.replace(MARKDOWN_LINK, '$1').trim();
}

function hasRecommendation(text: string, readUnclosed = false): boolean {
  for (const line of withoutFences(text, readUnclosed)) {
    const wholeCode = WHOLE_LINE_CODE_REC.exec(line);
    const unwrapped = wholeCode && /^[*_]*Recommendation[*_]*[\t ]*[:\uFF1A]/i.test(wholeCode[2]!.trim())
      ? `${wholeCode[1]}${wholeCode[2]}${wholeCode[3]}`
      : line;
    const origLine = unwrapped.replace(CODE_LABEL_ONLY, '$1');
    const searchLine = origLine.replace(/`[^`\r\n]+`/g, span => '\u0000'.repeat(span.length));
    const matches = [...searchLine.matchAll(RECOMMENDATION_MARKER)];
    for (let i = 0; i < matches.length; i++) {
      const m = matches[i]!;
      const start = m.index!;
      if (start > 0 && m[0].startsWith('.') && INLINE_ABBREV.test(searchLine.slice(Math.max(0, start - 8), start))) continue;
      const bodyStart = start + m[0].length;
      let bodyEnd = i + 1 < matches.length ? matches[i + 1]!.index! : origLine.length;
      if (m[0].trimStart().startsWith('|')) {
        const pipe = origLine.indexOf('|', bodyStart);
        if (pipe >= 0 && pipe < bodyEnd) bodyEnd = pipe;
      }
      const body = stripTrailingFindingMeta(origLine.slice(bodyStart, bodyEnd).replace(/[*_`]/g, ''));
      if (hasRecommendationRationale(body)) return true;
    }
  }
  return false;
}

/**
 * A `## Recommendation` heading and the prose line under it are the same marker as an inline `Recommendation:` line (#3980).
 * Only the completion check reads this view: a `P1:` or `Verdict:` line under the heading stays at line start for the
 * severity and verdict parsers.
 */
function recommendationHeading(text: string): string {
  return text.replace(
    /^[\t ]*#{1,6}[\t ]+Recommendation[\t ]*[:\uFF1A]?[\t ]*\r?\n(?:[\t ]*\r?\n)*(?![\t ]*(?:[#>]|[-+*][\t ]))[\t ]*(\S[^\r\n]*)/gim,
    (full, line: string) => hasRecommendationRationale(plainReview(line)) ? `Recommendation: ${line}` : full,
  );
}

/**
 * Code quotes text, so a severity inside a fence or an inline code span is not
 * a label. An inline span holding only a severity token in label position
 * (`- \`P1\`: x`, `Severity: \`High\``, a table cell) is formatting and stays.
 * `readUnclosed` reads a fence that never closes as prose instead (GST-436): the
 * blocking signals use that view, so an unclosed fence cannot hide a later `[P1]`
 * or `Verdict: not ready`, while the evidence for clean keeps it blanked. One pass:
 * an opener closes only when a later marker of its kind is at least as long.
 */
const CODE_LABEL_BEFORE = /^[\t ]*(?:>[\t ]*)?(?:#{1,6}[\t ]+)?(?:[-+*][\t ]+|\(?\d{1,3}[.)][\t ]+)?(?:\*\*|__)?$|\b(?:severity|priority)[\t ]*[:=][\t ]*(?:\*\*|__)?$|\|[\t ]*(?:\*\*)?$/i;
function withoutFences(text: string, readUnclosed = false): string[] {
  const lines = text.split(/\r?\n/);
  const depths = lines.map(line => (/^[\t ]*(?:>[\t ]*)*/.exec(line)![0].match(/>/g) ?? []).length);
  const markers = lines.map(line => /^[\t ]*(?:>[\t ]*)*(`{3,}|~{3,})/.exec(line)?.[1]);
  const closes = markers.map(() => true);
  if (readUnclosed) {
    let minDepthAfter = Infinity;
    const longestAtDepth = new Map<number, { '`': number; '~': number }>();
    for (let i = lines.length - 1; i >= 0; i--) {
      const d = depths[i]!;
      const m = markers[i];
      if (m) {
        const ch = m[0] as '`' | '~';
        const sameDepthLen = longestAtDepth.get(d)?.[ch] ?? 0;
        closes[i] = minDepthAfter < d || sameDepthLen >= m.length;
        const cur = longestAtDepth.get(d) ?? { '`': 0, '~': 0 };
        cur[ch] = Math.max(cur[ch], m.length);
        longestAtDepth.set(d, cur);
      }
      if (d < minDepthAfter) minDepthAfter = d;
    }
  }
  let fence: { marker: string; depth: number } | undefined;
  return lines.map((line, i) => {
    const d = depths[i]!;
    const marker = markers[i];
    if (fence) {
      if (d < fence.depth) {
        fence = undefined;
      } else {
        if (d === fence.depth && marker && marker[0] === fence.marker[0] && marker.length >= fence.marker.length) fence = undefined;
        return '';
      }
    }
    if (marker) { if (closes[i]) fence = { marker, depth: d }; return ''; }
    return line;
  });
}

function withoutCode(text: string, readUnclosed = false): string {
  return withoutFences(text, readUnclosed).map(line =>
    line.replace(/`([^`]+)`/g, (span, inner: string, at: number) => {
      const trimmed = inner.trim();
      const keepNotReviewed = NOT_REVIEWED_VERDICT_LINE.test(trimmed)
        && /^[\t ]*(?:#{1,6}[\t ]+|[-+*][\t ]+)?[*_\t ]*$/.test(line.slice(0, at))
        && /^[*_\t ]*$/.test(line.slice(at + span.length));
      return trimmed === 'NO_FINDINGS' || VERDICT_LINE.test(trimmed) || keepNotReviewed
        || /^\[?(?:P[0-3]|critical|high|medium|low)\]?$/i.test(trimmed) && CODE_LABEL_BEFORE.test(line.slice(0, at))
        ? inner : ' ';
    }),
  ).join('\n');
}

/**
 * P0-P3 in label position: at a line start after an optional quote, heading,
 * bullet, number or bold, as `[P1]`, `P1:`, `P1 —`, `**P1 — x**`, `**P1** — x`,
 * `P1 (x)` or a bare `P1` ending the line; or a table cell `| P1 |`.
 */
const LABEL_START = '^[\\t ]*(?:>[\\t ]*)?(?:#{1,6}[\\t ]+)?(?:[-+*][\\t ]+|\\(?\\d{1,3}[.)][\\t ]+)?(?:\\*\\*|__)?';
const LABELED_P = new RegExp(`${LABEL_START}(?:\\[(P[0-3])\\]|(P[0-3])(?:\\*\\*|__)?[\\t ]*(?::|\u2014|\u2013|-[\\t ]|\\(|$|(?:\\*\\*|__)[\\t ]*(?::|\u2014|\u2013|-[\\t ]|$)))`, 'gm');
const TABLE_P = /\|[\t ]*(?:\*\*)?\[?(P[0-3])\]?(?:\*\*)?[\t ]*(?=\|)/g;
const LABEL_P = new RegExp(`${LABEL_START}\\[?P[0-3]\\b`);

function severityTokens(text: string): Severity[] {
  return [...[...text.matchAll(LABELED_P)].map(m => (m[1] ?? m[2]) as Severity),
    ...[...text.matchAll(TABLE_P)].map(m => m[1] as Severity)];
}

/** The first line with a P0-P3 token in label position that no severity form reads. */
function firstUnparsed(text: string): string | undefined {
  const lines = text.split('\n');
  const at = lines.findIndex(line => LABEL_P.test(line) && !new RegExp(LABELED_P.source, 'm').test(line));
  return at < 0 ? undefined : `line ${at + 1}: "${lines[at]!.trim().slice(0, 160)}"`;
}

/** The value of the reply's last `Verdict:` line, or undefined when it has none. */
function lastVerdict(plain: string): string | undefined {
  return [...plain.matchAll(/^[\t ]*Verdict[\t ]*:[\t ]*([^\r\n]*)$/gim)].at(-1)?.[1]!.trim();
}
/** A verdict that approves the change; the exact NO_FINDINGS token (its underscore is gone after plainReview) is clean too. */
const READY_VERDICT = /^(?:ready|lgtm|approved?|ship(?:[\t ]+it)?|pass(?:ed)?|clean|good to (?:go|merge|ship))\b(?![-?/])/i;
/** A verdict that says the reviewer could not check, run or see something is never a ready one (#3925). */
const UNVERIFIED_CLAIM = /\b(?:can['\u2019]?t|cannot|can not|couldn['\u2019]t|could not|unable to|not able to|did not|didn['\u2019]t)\s+(?:be\s+)?(?:verif|run|test|check|open|read|review|execut)|\bunverifi|\bnot (?:yet|until)\b|\bnot (?:been )?(?:verified|run|tested|checked|reviewed|executed)\b|\b(?:excluded|blocked|skipped)\b/i;
/** A numbered item at the start of a line; in a reply with a `Verdict:` line it is a finding (#3925). */
const NUMBERED_ITEM = /^(?:\*\*|__)?\(?\d{1,3}[.)][\t ]+\S.*$/gm;

export function classifyOutsideReview(input: OutsideReviewInput): OutsideReviewClassification {
  const { token, body } = verdictLine(input.text);
  const reviewed = input.gate !== 'proposal';
  const code = withoutCode(body), plainCode = plainReview(code);
  const read = withoutCode(body, true), plainRead = plainReview(read);
  const marked = recommendationHeading(code);
  const levelsOf = (c: string, p: string) => [...[...p.matchAll(/\[(P[0-3])\]|^(P[0-3]):/gm)].map(m => (m[1] ?? m[2]) as Severity),
    ...severityTokens(c), ...(reviewed ? severityWords(c) : [])];
  const levels = levelsOf(read, plainRead);
  const verdicts = [lastVerdict(plainCode), lastVerdict(plainRead)];
  const unlabeled = reviewed && (verdicts[1] !== undefined || token === 'CLEAN')
    ? [...read.matchAll(NUMBERED_ITEM)].filter(m => !levelsOf(m[0], plainReview(m[0])).length).length : 0;
  const findings = { highest: levels.length ? levels.sort()[0]! : null, ...(unlabeled ? { unlabeled } : {}) };
  const ran = execution(input, token);
  if (ran.state === 'unavailable') return { execution: ran, findings, verdict: 'unavailable', reason: ran.reason, detail: ran.detail };
  const blocking = findings.highest === 'P0' || findings.highest === 'P1';
  const result = (verdict: OutsideVerdict, reason?: GateReason, detail?: string): OutsideReviewClassification =>
    ({ execution: ran, findings, verdict, ...(reason ? { reason } : {}), ...(detail ? { detail } : {}) });
  if (input.gate === 'autoplan') {
    const parsed = parseReviewResult(input.text);
    if (parsed.errors.length) return result('unavailable', 'missing_markers', `autoplan result: ${parsed.errors.join('; ')}`.slice(0, 240));
    const highest = parsed.findings.map(f => AUTOPLAN_LEVEL[f.severity]).filter((s): s is Severity => !!s).sort()[0] ?? null;
    return { execution: ran, findings: { highest }, verdict: highest === 'P0' || highest === 'P1' ? 'findings' : 'clean' };
  }
  if (input.gate === 'spec') {
    const scores = [...input.text.matchAll(/^SCORE:[\t ]*(10|[0-9])[\t ]*\r?$/gm)];
    const ambiguities = [...input.text.matchAll(/^AMBIGUITIES:[\t ]*(\S[^\r\n]*)\r?$/gm)];
    if (scores.length !== 1 || ambiguities.length !== 1) return result('unavailable', 'missing_markers', 'missing or invalid SCORE/AMBIGUITIES markers');
    const score = Number(scores[0]![1]);
    return { ...result(score >= 7 ? 'clean' : 'findings'), score };
  }
  // A last explicit not-ready blocks even when the only parsed severities are advisory.
  const notReady = reviewed && verdicts.some(v => v !== undefined && /^not[\t ]+ready\b/i.test(v));
  if ((input.gate === 'review' || input.gate === 'proposal') && !hasRecommendation(body, reviewed && (blocking || notReady)) && !hasRecommendation(marked, false)) {
    return result('unavailable', 'missing_markers', 'missing review completion recommendation');
  }
  if (!reviewed) return result(blocking ? 'findings' : 'clean');
  const unparsed = firstUnparsed(read);
  if (blocking || notReady) return { ...result('findings'), ...(unparsed ? { unparsed } : {}) };
  if (unparsed) return { ...result('unverified', 'unparsed_severity', unparsed), unparsed };
  const unready = verdicts.find(v => v !== undefined && !/^NO_?FINDINGS$/.test(v) && (!READY_VERDICT.test(v) || v.includes('?') || UNVERIFIED_CLAIM.test(v)));
  if (unready !== undefined) return result('unverified', 'unverified_verdict', `Verdict: ${unready}`.trim().slice(0, 160));
  if (input.gate === 'structured' || input.gate === 'review') {
    if (!token) return result('unverified', 'missing_verdict');
    if (token === 'FINDINGS' && !findings.highest) return result('unverified', 'untagged_review', 'VERDICT: FINDINGS with no readable severity');
    if (token === 'CLEAN' && findings.unlabeled) return result('unverified', 'untagged_review', 'VERDICT: CLEAN beside numbered items with no readable severity');
  }
  return result('clean');
}

/** The FINDINGS: value: the highest severity, `unspecified` when findings carry none, else `none`. */
export function findingsLabel(checked: OutsideReviewClassification): string {
  return checked.findings.highest ?? (checked.verdict === 'findings' || checked.findings.unlabeled ? 'unspecified' : 'none');
}

const LEGACY_REASONS: Partial<Record<GateReason, string>> = {
  empty_response: 'empty response',
  review_refused: 'review refused',
};

export interface TokenUsage {
  input_tokens?: number; cached_input_tokens?: number; cache_write_input_tokens?: number;
  output_tokens?: number; reasoning_output_tokens?: number; total_tokens?: number; usd: number | 'unknown';
}
const USAGE_COUNTERS = ['input_tokens', 'cached_input_tokens', 'cache_write_input_tokens', 'output_tokens', 'reasoning_output_tokens', 'total_tokens'] as const;

/**
 * Token usage from `codex exec --json` events, read loosely. A cumulative
 * `total_token_usage` snapshot (info, payload.info or msg.info) wins, latest first;
 * without one, the latest `usage` object does: codex exec fills turn.completed.usage
 * with the session's running total, so summing turns would overcount. Only the
 * counters the events carry are reported.
 */
export function usageFromEvents(events: string): TokenUsage {
  let cumulative: Record<string, unknown> | undefined;
  let latest: Record<string, unknown> = {};
  for (const line of events.split('\n')) {
    if (!line.trim()) continue;
    let obj: any;
    try { obj = JSON.parse(line); } catch { continue; }
    const snapshot = obj?.info?.total_token_usage ?? obj?.payload?.info?.total_token_usage ?? obj?.msg?.info?.total_token_usage;
    if (snapshot && typeof snapshot === 'object') { cumulative = snapshot; continue; }
    if (!obj?.usage || typeof obj.usage !== 'object') continue;
    latest = obj.usage;
  }
  const source = cumulative ?? latest;
  const usage: TokenUsage = { usd: 'unknown' };
  for (const key of USAGE_COUNTERS) if (typeof source[key] === 'number') usage[key] = source[key] as number;
  return usage;
}

/** The OUTSIDE_USAGE line: counters the events carried, or `unknown` when they carried none. */
export function formatUsageLine(usage: TokenUsage): string {
  const parts = USAGE_COUNTERS.filter(key => usage[key] !== undefined).map(key => `${key.replace(/_tokens$/, '')}=${usage[key]}`);
  return `OUTSIDE_USAGE: ${parts.length ? parts.join(' ') : 'unknown'}`;
}

/** Text-only compatibility shape for direct importers (claude-code/SKILL.md.tmpl) and the two-argument CLI. */
export function validateOutsideReview(text: string, gate: OutsideGate): { completed: boolean; reason?: string; score?: number; gate?: 'pass' | 'fail' } {
  const checked = classifyOutsideReview({ text, gate });
  if (checked.verdict === 'unavailable' || checked.verdict === 'unverified') {
    const reason = LEGACY_REASONS[checked.reason!] ?? checked.detail ?? GATE_OUTCOMES[checked.reason!].summary;
    return { completed: false, reason };
  }
  if (gate === 'spec') return { completed: true, score: checked.score, gate: checked.verdict === 'clean' ? 'pass' : 'fail' };
  if (gate === 'structured') return { completed: true, gate: checked.verdict === 'findings' ? 'fail' : 'pass' };
  return { completed: true };
}

const VERDICT_EXIT: Record<OutsideVerdict, number> = { clean: 0, findings: 3, unverified: 4, unavailable: 1 };
const GATES = ['review', 'structured', 'spec', 'execution', 'proposal', 'autoplan'];
const USAGE = `Usage: outside-review-result.ts <gate> <response-file>
       outside-review-result.ts --verdict [--stderr <file>] [--exit <code>] [--events <file>] [--provider-error <file>] [--label <name>] <gate> <response-file>
Gates: ${GATES.join('|')}. Two-argument form exits 0 completed, 1 unavailable, 2 usage.
Verdict form prints VERDICT: clean|findings|unverified|unavailable and exits 0, 3, 4 or 1.`;

async function readOptional(file: string | undefined): Promise<string> {
  if (!file) return '';
  try { return await Bun.file(file).text(); } catch { return ''; }
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const flags: Record<string, string> = {};
  const positional: string[] = [];
  let verdictMode = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--verdict') verdictMode = true;
    else if (['--stderr', '--exit', '--events', '--provider-error', '--label'].includes(arg) && i + 1 < args.length) { flags[arg] = args[++i]!; verdictMode ||= arg !== '--label'; }
    else if (arg.startsWith('--')) { console.error(USAGE); process.exit(2); }
    else positional.push(arg);
  }
  const [gate, path] = positional;
  const exit = flags['--exit'] === undefined ? 0 : Number(flags['--exit']);
  if (!gate || !GATES.includes(gate) || !path || positional.length !== 2 || !Number.isInteger(exit)
      || (!verdictMode && gate === 'execution')) { console.error(USAGE); process.exit(2); }
  let text: string;
  try { text = await Bun.file(path).text(); } catch (error) {
    if (!verdictMode) { console.error(`Outside review unavailable: ${error}`); process.exit(1); }
    text = '';
  }
  if (!verdictMode) {
    const result = validateOutsideReview(text, gate as OutsideGate);
    if (!result.completed) { console.error(`Outside review unavailable: ${result.reason}; missing coverage.`); process.exit(1); }
    process.exit(0);
  }
  const events = await readOptional(flags['--events']);
  const checked = classifyOutsideReview({ text, gate: gate as OutsideGate, exit, stderr: await readOptional(flags['--stderr']), events, providerError: await readOptional(flags['--provider-error']) });
  const label = flags['--label'] ?? 'Outside review';
  console.log(`VERDICT: ${checked.verdict}`);
  console.log(`FINDINGS: ${findingsLabel(checked)}`);
  if (checked.unparsed) console.log(`UNPARSED: ${checked.unparsed}`);
  if (flags['--events'] !== undefined) console.log(formatUsageLine(usageFromEvents(events)));
  if (checked.reason) {
    console.log(`REASON: ${checked.reason}`);
    console.error(gateOutcomeLine(label, checked.reason, checked.detail));
  } else if (checked.unparsed) {
    const outcome = GATE_OUTCOMES.unparsed_severity;
    console.error(`${label}: findings block this review; separately, ${outcome.summary} (${checked.unparsed}). Fix: ${outcome.fix}.`);
  }
  process.exit(VERDICT_EXIT[checked.verdict]);
}
