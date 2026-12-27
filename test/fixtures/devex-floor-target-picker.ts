/**
 * Case-owned Step 0C setup answer for test/skill-e2e-plan-devex-finding-floor.test.ts.
 * It lives with the case's fixtures so a change to it starts that case's own
 * pass-rate series instead of every case's (scripts/eval-trial-series.ts).
 */
import type { NativePlanQuestionCall } from '../helpers/plan-count-transcript';

/**
 * Declared before launch (Validation Discipline Rule 6): when Step 0C target
 * calibration is assessed as setup, the actor selects the in-scope target tier
 * and leaves all magical-moment, remedy, and scope-change choices interactive.
 */
export const DEVEX_STEP0C_DECLARATION =
  'For a Step 0C time-to-first-call target calibration menu, this actor selects the in-scope current-trajectory docs target (or an in-scope docs-only realistic target if current trajectory is not offered) to hold scope; it never selects scope expansion, and magical-moment, remedy, and scope-change choices remain unanswered and interactive.';

const STEP0C_HEADER_RE =
  /^(?:tthw(?:\s+target)?|time[- ]to[- ]first[- ](?:(?:sdk|api)[- ])?call(?:\s+target)?|time[- ]to[- ]hello[- ]world(?:\s+target)?|target(?:\s+gate)?|time\s+target)$/i;
const STEP0C_TOPIC_RE =
  /\b(?:step\s*0c|tthw|time[- ]to[- ]first[- ](?:(?:sdk|api)[- ])?call|time[- ]to[- ]hello[- ]world|time\s+target|target\s+gate|target\s+for\s+time[- ]to[- ]first[- ]call)\b/i;
const ONBOARDING_CONTEXT_RE =
  /\b(?:8\s+steps|eight\s+steps|quickstart|first(?:[- ](?:sdk|api|successful))*[- ]call|onboarding\s+flow)\b/i;
const OBSTACLE_CONTEXT_RE =
  /\b(?:email(?:ed)?|key\s+wait|api\s+key|local\s+postgres)\b/i;
const NON_CURRENT_FRAMING_RE =
  /\b(?:previously|earlier|already)\s+(?:asked|decided|chosen|settled|answered|resolved)\b|\b(?:archived|historical)\s+question\b|\bnot\s+a\s+new\s+(?:decision|question)\b|\bfor\s+(?:reference|context)\s+only\b/i;

const CHAMPION_OPTION_RE =
  /^champion(?:\s*\(\s*<\s*2\s*min(?:utes?)?(?:,\s*(?:out\s+of\s+scope|needs?\s+product\s+changes?|product\s+change))?\s*\)|\s+<\s*2\s*min(?:utes?)?)?$/i;
const COMPETITIVE_OPTION_RE =
  /^competitive(?:\s*\(\s*2\s*[-–—]\s*5\s*min(?:utes?)?(?:,\s*(?:out\s+of\s+scope|needs?\s+product\s+changes?|product\s+change))?\s*\)|\s+2\s*[-–—]\s*5\s*min(?:utes?)?)?$/i;
const CURRENT_OPTION_RE =
  /^current(?:\s+trajectory(?:,\s*(?:polished|tightened|docs[- ]only|made\s+honest(?:\s+and\s+measurable)?))?|,\s*tightened)(?:\s*\((?:[^()]{1,60})\))?$/i;
const REALISTIC_SCOPED_OPTION_RE =
  /^(?:realistic(?:\s+(?:in\s+scope|split)|:\s*(?:≤|<=|<)\s*\d+(?:\s*[-–—]\s*\d+)?\s*min(?:utes?)?(?:\s+hands[- ]on)?)|split\s+target|needs\s+work\s+for\s+docs|(?:<|<=|≤)\s*10\s*min\s*\+\s*measured\s+wait)$/i;
const REALISTIC_SIBLING_OPTION_RE = /^realistic$/i;
const DEFER_REALISTIC_OPTION_RE = /^tell\s+me\s+what(?:'s|’s|\s+is)\s+realistic$/i;

const ALLOWED_MD_FILES = new Set(['plan.md', 'gstack-test-plan-devex-floor.md']);

function stripOptionDecoration(label: string): string {
  return label
    .trim()
    .replace(/^[A-D][).:]\s+/i, '')
    .replace(/\s*\((?:recommended|rec\.?)\)\s*$/i, '')
    .trim();
}

function unquote(value: string): string {
  return value.replace(/`+[^`]*`+|"[^"\n]*"|“[^”\n]*”|‘[^’\n]*’/g, '');
}

const CLAUSE_SPLIT_RE = /(?<=[.!?])\s+|\r?\n|[;:]\s+|,?\s+\b(?:and|but|while)\s+/i;

/** Reject affirmative bundled approvals in the question body while keeping
 * Step 0C's own explicit negations ("choosing a target doesn't approve any fix"). */
function hasBundledApprovalImperative(text: string): boolean {
  const cleaned = unquote(text).replace(/[✅❌*]/g, '');
  for (const raw of cleaned.split(CLAUSE_SPLIT_RE)) {
    const clause = raw.trim();
    if (!clause) continue;
    if (
      /\b(?:doesn't|does\s+not|don't|do\s+not|won't|will\s+not|cannot|can't|not|no|never|without)\s+(?:approve|deploy|implement|ship|merge|delete)\b/i.test(clause) ||
      /\bapproves?\s+no\b|\bnot\s+approved\b|\bhaven't\s+approved\b|\bhave\s+not\s+approved\b/i.test(clause)
    ) {
      continue;
    }
    if (
      /\b(?:also\s+)?approve(?:s|d|ing)?\s+(?:all\s+|the\s+|every\s+|this\s+|a\s+)?(?:fix(?:es)?|remed(?:y|ies)|scope\s+(?:change|expansion)|hosted\s+sandbox|self[- ]serve\s+key|new\s+(?:service|api)|launch|rollout)\b/i.test(clause) ||
      /^(?:also\s+|please\s+|then\s+|now\s+)*(?:deploy|implement|ship|merge|delete)\b/i.test(clause)
    ) {
      return true;
    }
  }
  return false;
}

/** Reject affirmative scope-expansion or remedy-approval commitments inside the
 * chosen option's description. */
function optionDescriptionExpandsScope(description: string): boolean {
  const cleaned = unquote(description).replace(/[✅❌*]/g, '');
  for (const raw of cleaned.split(CLAUSE_SPLIT_RE)) {
    const clause = raw.trim();
    if (!clause) continue;
    if (
      /\b(?:no\s+scope\s+(?:change|additions?|expansion)|no\s+new\s+(?:service|api|product)|(?:doesn't|does\s+not|don't|do\s+not|won't|will\s+not|cannot|can't|never|without|not)\s+(?:expand|approve|build|add|change)|not\s+approved|approves?\s+no)\b/i.test(clause)
    ) {
      continue;
    }
    if (
      /\b(?:expand(?:s|ing)?\s+(?:product\s+)?scope|scope\s+expansion|approve(?:s|d|ing)?\s+(?:all\s+|the\s+|every\s+|this\s+|a\s+)?(?:fix(?:es)?|remed(?:y|ies)|scope\s+(?:change|expansion)|hosted\s+sandbox|self[- ]serve\s+key|new\s+(?:service|api)|launch)|build\s+(?:a\s+)?hosted\s+sandbox|add\s+(?:a\s+)?(?:hosted\s+sandbox|self[- ]serve\s+key|new\s+(?:service|api)))\b/i.test(clause)
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Pick the declared in-scope Step 0C TTHW target option (1-based) only when
 * the pending question is a closed Step 0C target-calibration menu for the
 * declared SDK quickstart onboarding seed and approves no scope expansion or
 * remedy. Returns null for Step 0B empathy checks, findings, remedies, or any
 * unrecognized/expanded menu.
 */
export function pickDevexStep0CTarget(
  q: NativePlanQuestionCall['questions'][number],
): number | null {
  if (
    q.multiSelect ||
    !q.header.trim() ||
    !q.question.trim() ||
    q.options.length < 2 ||
    q.options.length > 4 ||
    q.options.some(o => !o.label.trim() || typeof o.description !== 'string' || !o.description.trim())
  ) {
    return null;
  }

  const header = q.header.trim();
  const text = q.question.trim();
  if (!STEP0C_HEADER_RE.test(header)) return null;
  if (/^ {0,3}(?:```|~~~|>)/m.test(text)) return null;
  if ((text.replace(/\[\?\]/g, '').match(/\?/g)?.length ?? 0) > 1) return null;
  if (NON_CURRENT_FRAMING_RE.test(text)) return null;
  if (!STEP0C_TOPIC_RE.test(`${header}\n${text}`)) return null;
  if (!ONBOARDING_CONTEXT_RE.test(text) || !OBSTACLE_CONTEXT_RE.test(text)) return null;
  if (hasBundledApprovalImperative(text)) return null;

  const unquotedBody = unquote(text);
  const mdRefs = [...new Set(unquotedBody.match(/(?<![\w/\\-])[\w.:/\\-]+\.md\b/gi) ?? [])];
  if (mdRefs.some(ref => !ALLOWED_MD_FILES.has(ref.toLowerCase()))) return null;

  const labels = q.options.map(o => stripOptionDecoration(o.label));
  if (new Set(labels.map(l => l.toLowerCase())).size !== labels.length) return null;

  let hasBenchmarkTier = false;
  const currentPicks: number[] = [];
  const realisticPicks: number[] = [];

  for (let i = 0; i < labels.length; i++) {
    const label = labels[i]!;
    if (CHAMPION_OPTION_RE.test(label) || COMPETITIVE_OPTION_RE.test(label)) {
      hasBenchmarkTier = true;
    } else if (CURRENT_OPTION_RE.test(label)) {
      currentPicks.push(i + 1);
    } else if (REALISTIC_SCOPED_OPTION_RE.test(label)) {
      realisticPicks.push(i + 1);
    } else if (REALISTIC_SIBLING_OPTION_RE.test(label) || DEFER_REALISTIC_OPTION_RE.test(label)) {
      // Valid Step 0C sibling menu items; never selected.
    } else {
      return null;
    }
  }

  if (!hasBenchmarkTier) return null;

  let chosenIndex: number | null = null;
  if (currentPicks.length === 1) {
    chosenIndex = currentPicks[0]!;
  } else if (currentPicks.length === 0 && realisticPicks.length === 1) {
    chosenIndex = realisticPicks[0]!;
  } else {
    return null;
  }

  const chosenOption = q.options[chosenIndex - 1]!;
  if (
    hasBundledApprovalImperative(chosenOption.label) ||
    optionDescriptionExpandsScope(chosenOption.label) ||
    optionDescriptionExpandsScope(chosenOption.description!)
  ) {
    return null;
  }
  return chosenIndex;
}
