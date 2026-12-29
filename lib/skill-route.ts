/**
 * skill-route — deterministic prompt-to-skill routing (GST-1088, lane A).
 *
 * The UserPromptSubmit hook (hosts/claude/hooks/skill-route-hook.ts) and
 * `gstack-skill-route --explain` score a prompt against the `triggers:` lists
 * in the installed skills' SKILL.md frontmatter. No model call, no network:
 * the same prompt and the same installed skills always give the same route.
 *
 * Also home to what the skill hooks share: the on/off switches
 * (skill_routing, skill_contracts, destructive_guard and the gates), the installed-skills directory, the
 * bounded stdin reader and the trace log under $GSTACK_STATE_ROOT/hooks/.
 * Docs: docs/skill-routing-and-contracts.md.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { atomicWriteSync } from './fs-atomic';
import { frontmatterList } from './skill-triggers';
import { readConfigKey, resolveStateRoot } from './state-root';

/** A route needs at least this share of a trigger's content words (2 of 3, 3 of 4; both of 2). */
export const ROUTE_THRESHOLD = 0.66;
/**
 * A prompt longer than the two windows is scored on its first PROMPT_HEAD_CHARS and last PROMPT_TAIL_CHARS
 * characters, where the request usually sits; a log or file pasted between them is not scored, so its words
 * cannot match everything.
 */
export const PROMPT_HEAD_CHARS = 4000;
export const PROMPT_TAIL_CHARS = 1000;
const FRONTMATTER_MAX_BYTES = 16 * 1024;
const MAX_SKILLS = 256;
const MAX_TRIGGER_CHARS = 200;
const TRACE_MAX_BYTES = 1024 * 1024;
const FAILURE_SESSIONS_KEPT = 64;

export type SwitchName = 'skill_routing' | 'skill_contracts' | 'destructive_guard' | 'ceo_review_gate';
export const SWITCH_ENV: Record<SwitchName, string> = {
  skill_routing: 'GSTACK_SKILL_ROUTING',
  skill_contracts: 'GSTACK_SKILL_CONTRACTS',
  destructive_guard: 'GSTACK_DESTRUCTIVE_GUARD',
  ceo_review_gate: 'GSTACK_CEO_REVIEW_GATE',
};

/** Each switch's one default. setup, gstack-config and gstack-skill-route read it through `gstack-skill-route --default <switch>`; the hooks read it here. */
export const SWITCH_DEFAULT: Record<Exclude<SwitchName, 'destructive_guard'>, 'on' | 'off'> & { destructive_guard: 'on' | 'off' | 'wipes' } = {
  skill_routing: 'off',
  skill_contracts: 'off',
  destructive_guard: 'wipes',
  ceo_review_gate: 'off',
};

export function normalizeSwitch(raw: string | null | undefined): 'on' | 'off' | null {
  const v = String(raw ?? '').trim().toLowerCase();
  if (['on', 'yes', 'y', 'true', '1'].includes(v)) return 'on';
  if (['off', 'no', 'n', 'false', '0', 'skip'].includes(v)) return 'off';
  return null;
}

const isWipes = (raw: string | null | undefined): boolean => String(raw ?? '').trim().toLowerCase() === 'wipes';

export interface SwitchReading { on: boolean; source: string; invalid?: string }

/** A config.yaml that exists but cannot be read as a file: the person's choice is unknown. */
function configUnreadable(env: NodeJS.ProcessEnv): boolean {
  const file = path.join(resolveStateRoot(env), 'config.yaml');
  try {
    fs.accessSync(file, fs.constants.R_OK);
    return !fs.statSync(file).isFile();
  } catch (e) {
    return (e as NodeJS.ErrnoException)?.code !== 'ENOENT';
  }
}

/**
 * env GSTACK_SKILL_ROUTING / GSTACK_SKILL_CONTRACTS > config key > SWITCH_DEFAULT. An unrecognized value takes the
 * default, as setup does. An unreadable config is off whatever the default: it may hold an off the person set.
 */
export function readSkillSwitch(name: SwitchName, env: NodeJS.ProcessEnv = process.env): SwitchReading {
  const fallback = SWITCH_DEFAULT[name] !== 'off';
  const envName = SWITCH_ENV[name];
  const raw = env[envName];
  if (name === 'destructive_guard' && isWipes(raw || readConfigKey(name, env))) return { on: true, source: raw ? `env ${envName}` : `config ${name}` };
  if (raw !== undefined && raw !== '') {
    const v = normalizeSwitch(raw);
    return v ? { on: v === 'on', source: `env ${envName}` } : { on: fallback, source: `env ${envName}`, invalid: raw };
  }
  const cfg = readConfigKey(name, env);
  if (cfg === null) return configUnreadable(env) ? { on: false, source: 'config unreadable' } : { on: fallback, source: 'default' };
  const v = normalizeSwitch(cfg);
  return v ? { on: v === 'on', source: `config ${name}` } : { on: fallback, source: `config ${name}`, invalid: cfg };
}

/**
 * What the every-session destructive-command check refuses: every command /careful names ('on'), or only a wipe of a
 * disk, the home folder, or a system or personal folder ('wipes', the default). An unrecognized value takes the
 * default; a config.yaml that cannot be read counts as 'off', since the person may have turned it off there.
 */
export function readGuardMode(env: NodeJS.ProcessEnv = process.env): 'on' | 'off' | 'wipes' {
  const sw = readSkillSwitch('destructive_guard', env);
  if (!sw.on) return 'off';
  const raw = env[SWITCH_ENV.destructive_guard] || readConfigKey('destructive_guard', env);
  return normalizeSwitch(raw) === 'on' ? 'on' : 'wipes';
}

/** The host a skill hook runs under: codex when its Codex wrapper (hosts/codex/hooks) set GSTACK_HOOK_HOST, else Claude Code. */
export type HookHost = 'claude' | 'codex';
export const hookHost = (env: NodeJS.ProcessEnv = process.env): HookHost => (env.GSTACK_HOOK_HOST === 'codex' ? 'codex' : 'claude');

/** Where Codex reads skills: GSTACK_INSTALLED_SKILLS_DIR, else ${CODEX_HOME:-~/.codex}/skills. */
export function codexSkillsDir(env: NodeJS.ProcessEnv = process.env): string {
  if (env.GSTACK_INSTALLED_SKILLS_DIR) return env.GSTACK_INSTALLED_SKILLS_DIR;
  return path.join(env.CODEX_HOME || path.join(env.HOME || os.homedir(), '.codex'), 'skills');
}

/** Where Claude Code reads skills: GSTACK_INSTALLED_SKILLS_DIR, else ${CLAUDE_CONFIG_DIR:-~/.claude}/skills. */
export function installedSkillsDir(env: NodeJS.ProcessEnv = process.env): string {
  if (env.GSTACK_INSTALLED_SKILLS_DIR) return env.GSTACK_INSTALLED_SKILLS_DIR;
  return path.join(env.CLAUDE_CONFIG_DIR || path.join(env.HOME || os.homedir(), '.claude'), 'skills');
}

/** The frontmatter between the leading `---` lines, read from at most the first 16 KiB; null without one. */
export function readFrontmatter(file: string): string | null {
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(FRONTMATTER_MAX_BYTES);
    const text = buf.subarray(0, fs.readSync(fd, buf, 0, FRONTMATTER_MAX_BYTES, 0)).toString('utf8').replace(/\r\n/g, '\n');
    if (!text.startsWith('---\n')) return null;
    const end = text.indexOf('\n---', 4);
    return end < 0 ? null : text.slice(4, end);
  } finally {
    fs.closeSync(fd);
  }
}

export function frontmatterName(frontmatter: string, fallback: string): string {
  const m = /^name:\s*(.+)$/m.exec(frontmatter);
  return m ? m[1].trim().replace(/^["']|["']$/g, '') : fallback;
}

const MAX_TRIGGERS = 12;
/** Trigger text the hook may quote in its line: letters, digits, spaces and . , ' ? ! / - only, so it cannot leave its quotes or add markup or shell characters. */
const TRIGGER_TEXT = /^[A-Za-z0-9 ,.'?!\/-]+$/;
const SKILL_NAME = /^[A-Za-z0-9_][A-Za-z0-9_:-]{0,63}$/;
/** At most this many skills are named in one hook line. */
export const MAX_ROUTES = 2;
const GSTACK_ROOT = path.resolve(import.meta.dir, '..');

/** Source checkout behind an install root: follows a copied runtime root's .source-path (setup _link_runtime_dists) so Windows Codex installs find source SKILL.md triggers and contracts. */
export function resolveGstackSourceRoot(root: string = GSTACK_ROOT): string {
  const marker = path.join(root, '.source-path');
  try {
    const st = fs.lstatSync(marker);
    if (st.isFile() && !st.isSymbolicLink()) {
      const line = fs.readFileSync(marker, 'utf8').split(/\r?\n/, 1)[0]?.trim();
      if (line && path.isAbsolute(line) && fs.statSync(line).isDirectory()) return line;
    }
  } catch { /* no .source-path or unreadable: stay on root */ }
  return root;
}

/** gstack is true when the skill's directory holds .gstack-owned or its SKILL.md resolves into gstack's checkout. */
export interface InstalledSkill { name: string; file: string; frontmatter: string; triggers: string[]; gstack?: boolean }

/**
 * The alias skills ./setup installs beside the generated ones (_install_alias_skill_md, the connect-chrome link). A
 * skill built from a gstack-style template carries the same generated-file banner, so names, not the banner, decide.
 */
const GSTACK_ALIASES = ['_gstack-command', 'connect-chrome'];
let templateNames: Set<string> | null = null;
/** The skills gstack's checkout generates (a directory with SKILL.md.tmpl, and the root gstack skill) and its aliases. */
function gstackSkillNames(): Set<string> {
  if (templateNames) return templateNames;
  templateNames = new Set(GSTACK_ALIASES);
  const srcRoot = resolveGstackSourceRoot();
  try {
    for (const d of fs.readdirSync(srcRoot)) if (fs.existsSync(path.join(srcRoot, d, 'SKILL.md.tmpl'))) templateNames.add(d);
    if (fs.existsSync(path.join(srcRoot, 'SKILL.md.tmpl'))) templateNames.add('gstack');
  } catch { /* no checkout beside this file */ }
  return templateNames;
}
const baseName = (name: string) => name.toLowerCase().replace(/^gstack[-:]/, '');
/** One of gstack's own skills: marked at install, or named like a skill gstack's checkout generates. */
export const isGstackSkill = (s: InstalledSkill) => s.gstack === true || gstackSkillNames().has(baseName(s.name));

function ownedByGstack(dir: string, file: string): boolean {
  if (fs.existsSync(path.join(dir, '.gstack-owned'))) return true;
  try {
    const realFile = fs.realpathSync(file);
    for (const candidate of [GSTACK_ROOT, resolveGstackSourceRoot()]) {
      const rel = path.relative(fs.realpathSync(candidate), realFile);
      if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) return true;
    }
    return false;
  } catch {
    return false;
  }
}

/** Every installed skill with frontmatter, sorted by directory; `problems` names skills whose triggers the hook will not use. */
export function scanInstalledSkills(dir: string): { skills: InstalledSkill[]; problems: string[] } {
  const skills: InstalledSkill[] = [];
  const problems: string[] = [];
  let entries: string[];
  try {
    entries = fs.readdirSync(dir).sort().slice(0, MAX_SKILLS);
  } catch {
    return { skills, problems: [`skills directory unreadable: ${dir}`] };
  }
  for (const entry of entries) {
    const file = path.join(dir, entry, 'SKILL.md');
    let frontmatter: string | null;
    try {
      frontmatter = readFrontmatter(file);
    } catch {
      continue;
    }
    if (frontmatter === null) continue;
    const name = frontmatterName(frontmatter, entry);
    const gstack = ownedByGstack(path.join(dir, entry), file);
    let triggers: string[] = [];
    if (/^triggers:/m.test(frontmatter)) {
      triggers = frontmatterList(`---\n${frontmatter}\n---`, 'triggers');
      const problem = !SKILL_NAME.test(name) ? 'a name outside letters, digits, _ : and -'
        : !triggers.length || triggers.some(t => !t || t.length > MAX_TRIGGER_CHARS) ? 'malformed triggers'
        : triggers.length > MAX_TRIGGERS ? `more than ${MAX_TRIGGERS} triggers`
        : triggers.some(t => !TRIGGER_TEXT.test(t)) ? "trigger text outside letters, digits, spaces and . , ' ? ! / -" : '';
      if (problem) {
        problems.push(`${SKILL_NAME.test(name) ? name : entry.slice(0, 64)}: ${problem}`);
        triggers = [];
      }
      const short = isGstackSkill({ name, file, frontmatter, triggers, gstack }) ? [] : triggers.filter(t => contentTokens(t).length < 2);
      if (short.length) {
        problems.push(`${name}: skipped ${short.map(t => `"${t}"`).join(', ')}: another installed skill's trigger needs two content words, so one word cannot claim a prompt`);
        triggers = triggers.filter(t => !short.includes(t));
      }
    }
    skills.push({ name, file, frontmatter, triggers, gstack });
  }
  return { skills, problems };
}

/**
 * Codex's skills, as scanInstalledSkills reads them. Each gstack skill (a gstack-<name> directory) keeps the name its
 * installed SKILL.md gives, the one Codex lists and mentions it by (gstack-review/ holds name: review, so $review), or
 * its directory when that name is missing or unusable. Codex renders keep only name and description, so a gstack
 * skill without triggers takes them from the same skill's Claude render in this checkout.
 */
export function scanCodexSkills(dir: string): { skills: InstalledSkill[]; problems: string[] } {
  const { skills, problems } = scanInstalledSkills(dir);
  const srcRoot = resolveGstackSourceRoot();
  return {
    problems,
    skills: skills.map(s => {
      const entry = path.basename(path.dirname(s.file));
      if (!entry.startsWith('gstack-') || !isGstackSkill({ ...s, name: entry })) return s;
      let triggers = s.triggers;
      if (!triggers.length) {
        try {
          const fm = readFrontmatter(path.join(srcRoot, entry.slice('gstack-'.length), 'SKILL.md'));
          if (fm && /^triggers:/m.test(fm)) triggers = frontmatterList(`---\n${fm}\n---`, 'triggers');
        } catch { /* no Claude render beside this file: the skill routes on nothing */ }
      }
      return { ...s, name: SKILL_NAME.test(s.name) ? s.name : entry, triggers, gstack: true };
    }),
  };
}

const STOPWORDS = new Set(('a an the this that these those it its i me my we our us you your he she they them their ' +
  'is are was were be been being am do does did done to of in on at by for from with as into onto about and or but ' +
  'so if then than just please can could would should will shall may might must some any all here there now ' +
  'up out over get got let lets want need make sure ok okay hey hi').split(' '));

/** Lowercase, light stemming: plural s/es, -ing and -ed, with a doubled final consonant undone. */
export function stem(word: string): string {
  let w = word.toLowerCase().replace(/'s$/, '');
  if (w.length > 4 && /(?:xes|sses|shes|ches|zes)$/.test(w)) w = w.slice(0, -2);
  else if (w.length > 3 && w.endsWith('s') && !w.endsWith('ss') && !w.endsWith('us')) w = w.slice(0, -1);
  if (w.length > 5 && w.endsWith('ing')) w = w.slice(0, -3);
  else if (w.length > 4 && w.endsWith('ed')) w = w.slice(0, -2);
  if (/([b-df-hj-np-tv-z])\1$/.test(w) && !/(?:ll|ss|zz|ff)$/.test(w)) w = w.slice(0, -1);
  return w;
}

/** Words, with paths and identifiers (site-packages, src/review.ts, max_retries) kept whole so their parts never match a trigger; "pull request(s)" normalizes to "pr". */
const words = (text: string) => text.toLowerCase().replace(/\bpull[- ]requests?\b/g, 'pr').match(/[a-z0-9]+(?:[-_./\\][a-z0-9]+)*(?:'[a-z]+)?/g) ?? [];

/**
 * Words a bug report uses for the defect itself, scored as "bug": a report says "raises TypeError" or "fails"
 * far more often than "bug". Exception names (ValueError, RuntimeException) count too.
 */
const DEFECT_WORDS = new Set(['bug', 'error', 'exception', 'traceback', 'crash', 'fail', 'failure', 'broken', 'regression',
  'incorrect', 'incorrectly', 'wrong', 'defect']);
const concept = (stemmed: string) => DEFECT_WORDS.has(stemmed) || /^[a-z]{3,}(?:error|exception)$/.test(stemmed) ? 'bug' : stemmed;

export function tokens(text: string): string[] {
  return words(text).map(w => concept(stem(w)));
}

export function contentTokens(text: string): string[] {
  return [...new Set(words(text).filter(w => !STOPWORDS.has(w)).map(w => concept(stem(w))))];
}

/** A fence line (CommonMark): up to three spaces, then three or more backticks or tildes, then its info string. */
const FENCE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
/** A blank line: an inline code span never crosses one. */
const PARAGRAPH_BREAK = /(\n[ \t]*\n)/;

/**
 * A prompt split into its prose and its Markdown code, as CommonMark reads them: fenced code blocks (an unclosed fence
 * runs to the end) and inline code spans (a backtick run closed by the next run of the same length in its paragraph; an
 * unmatched run is prose). A command quoted in backticks names the command; it does not ask for anything, so triggers
 * match the prose only (#4564). Each run looks up its closer once, so a long prompt full of unmatched runs stays linear. An inline
 * span that matches keep stays in the prose as plain text.
 */
export function splitCode(prompt: string, keep?: RegExp): { prose: string; code: string } {
  const prose: string[] = [];
  const code: string[] = [];
  let fence = '';
  for (const line of prompt.split('\n')) {
    const m = FENCE.exec(line);
    if (fence) {
      if (m && m[1][0] === fence[0] && m[1].length >= fence.length && !m[2].trim()) fence = '';
      else code.push(line);
      prose.push(m === null && keep?.test(line) ? line : '');
    } else if (m && !(m[1][0] === '`' && m[2].includes('`'))) {
      fence = m[1];
      prose.push('');
    } else prose.push(line);
  }
  const text = prose.join('\n').split(PARAGRAPH_BREAK).map(part => {
    const runs = [...part.matchAll(/`+/g)];
    const closer: (number | undefined)[] = [];
    const nextOfLength = new Map<number, number>();
    for (let i = runs.length - 1; i >= 0; i--) {
      closer[i] = nextOfLength.get(runs[i][0].length);
      nextOfLength.set(runs[i][0].length, i);
    }
    let out = '';
    let at = 0;
    for (let i = 0; i < runs.length; i++) {
      const close = closer[i];
      if (close === undefined) continue;
      const open = runs[i];
      const inner = part.slice(open.index + open[0].length, runs[close].index);
      code.push(inner);
      out += `${part.slice(at, open.index)}${keep?.test(inner) ? inner : ' '}`;
      at = runs[close].index + runs[close][0].length;
      i = close;
    }
    return out + part.slice(at);
  }).join('');
  return { prose: text, code: code.join('\n') };
}

const PASTED_TAG_NAME = 'pr[-_](?:title|body|description|diff|summary)|pull[-_]request|commit[-_]message|commits?|blockquote|quoted?|diff|patch|pr';
const PASTED_TAG_TOKEN = new RegExp(`<(\\/?)(${PASTED_TAG_NAME})(?:\\s[^<>\\n]{0,200})?>`, 'gi');
const SYSTEM_WRAPPER_TAG = 'system[-_](?:instruction|reminder)|side[-_]sessions[-_]event';
const SYSTEM_WRAPPER_TOKEN = new RegExp(`<(?:(\\/)(${SYSTEM_WRAPPER_TAG})(?:\\s[^<>\\n]{0,200})?|(${SYSTEM_WRAPPER_TAG})(?:\\s[^<>\\n]{0,200}|\\/)?)>`, 'gi');
const SYSTEM_WRAPPER_CLOSER = new RegExp(`(?:</(?:${SYSTEM_WRAPPER_TAG})(?:\\s[^<>\\n]{0,200})?>|<(?:${SYSTEM_WRAPPER_TAG})(?:\\s[^<>\\n]{0,200})?/>)`, 'i');
const BLOCKQUOTE_LINE = /^ {0,3}>/;
const HR_LINE = /^ {0,3}(?:---+|===+|\*\*\*+)\s*$/;
const DIFF_START = /^(?:diff --git |@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@)/;
const DIFF_BODY = /^(?:diff --git |index [0-9a-f]+\.\.[0-9a-f]+|old mode |new mode |deleted file |new file |similarity index |rename (?:from|to) |Binary files |--- |\+\+\+ |@@ -\d|[+\- \\])/;
const DIFF_RESUME = /^(?:diff --git |Index: \S|index [0-9a-f]+\.\.[0-9a-f]+|old mode |new mode |deleted file |new file |similarity index |rename (?:from|to) |Binary files |--- |\+\+\+ |@@ -\d|[+\\]|-(?! ))/;
const GIT_COMMIT_START = /^commit (?:[0-9a-f]{7,40}|[0-9a-f]{64})\b/;
// A 64-hex id takes one space: sha256sum prints a digest, then two spaces or a space and an asterisk.
const GIT_ONELINE = /^(?:[0-9a-f]{7,40}\s+|[0-9a-f]{64} (?!\*))\S/;
const CONVENTIONAL_COMMIT = /^(?:fix|feat|chore|refactor|perf|test|docs|ci|build|style|revert|bugfix|hotfix)(?:\([^)\n]{1,80}\))?!?:\s+\S/i;
const EXPLICIT_PR_LABEL = /^(?:(?:pr|pull\s+request)\s*(?:#\d+\s*[:\u2014\u2013-]|\b(?:title|subject|body|description|summary|diff|changes|context|metadata|details|info)\b\s*:)|commit\s+(?:title|subject|message|diff)\s*:)/i;
const EXPLICIT_PR_HEADING = /^(?:(?:pr|pull\s+request)(?:\s+#\d+|\s+(?:title|subject|body|description|summary|diff|changes|context|metadata|details|info))?|commit\s+(?:title|subject|message)|diff)\s*:?$/i;
const PR_HEADER_LABEL = /^(?:title|subject|pr|pull\s+request|commit)\s*:/i;
const REVIEW_PASTE_LABEL = /^(?:title|subject|description|body|summary|changes|diff|patch|author|branch|base(?:\s+branch)?|head(?:\s+branch)?|repo(?:sitory)?|files?(?:\s+changed)?|changed\s+files|commits?|pr|pull\s+request|test\s+plan|testing|motivation|background|context)\s*:/i;
const REVIEW_PASTE_HEADING = /^(?:title|subject|description|body|summary|changes|what\s+changed|diff|patch|test\s+plan|testing|motivation|background|context|files?\s+changed|changed\s+files|commits?|checklist|problem|root\s+cause|bug|fix(?:es)?|solution|steps?\s+to\s+reproduce|reproduction|before\s+merging|how\s+(?:i\s+fixed\s+it|to\s+test|to\s+verify)|verification|screenshots?|related\s+issues?)\s*:?$/i;
const THIRD_PERSON_PR = /^(?:this\s+(?:pr|pull\s+request|change|patch|commit|branch|diff)\b|(?:fixes|closes|resolves)\s+#\d+)/i;
const THIRD_PERSON_PR_ANY = /\b(?:this|the)\s+(?:pr|pull\s+request|change|patch|commit|branch|diff)\s+(?:adds|fixes|updates|removes|changes|introduces|implements|refactors|resolves|prevents|replaces|handles)\b|\b(?:fixes|closes|resolves)\s+#\d+/i;
const READ_ONLY_REVIEW = /\b(?:do\s+not|don'?t)\s+(?:edit|modify|change|fix)\b|\bread[- ]only\b/i;
const USER_DIRECTIVE_START = /^(?:please|also|then|and|can\s+you|could\s+you|would\s+you|will\s+you|let'?s|make\s+sure|make\s+the\s+tests|run\s+the\s+checks|focus|check|don'?t|do\s+not|note\s*:|after|once|next|finally|instead)\b/i;
const USER_DIRECTIVE_INLINE = /\b(?:please|can\s+you|could\s+you|would\s+you|let'?s|fix\s+(?:it|this|that)|make\s+the\s+tests\s+pass|run\s+the\s+checks)\b/i;
const LABEL_FOLLOW_UP = /^(?:(?:then|after\s+(?:that|the\s+review|reviewing)|once\s+(?:done|you)|next|finally),?\s+(?:please\s+)?(?:fix|make|run|check|review|test)\b|also,?\s+(?:please|fix|make|run|check|review|test|the\s+build)\b)/i;
const FOLLOW_UP_DIRECTIVE = /^(?:(?:please|can\s+you|could\s+you|would\s+you|let'?s)\b|(?:then|after\s+(?:that|the\s+review|reviewing)|once\s+(?:done|you)|next|finally),?\s+(?:please\s+)?(?:fix|make|run|check|review|test)\b|also,?\s+(?:please|fix|make|run|check|review|test|the\s+build)\b|(?:make\s+the\s+tests\s+pass|run\s+the\s+checks)\b)/i;
const REVIEW_CONTEXT = /\b(?:code\s+review|pre-landing\s+review|(?:review(?:ing)?|look(?:ing)?\s+over|check(?:ing)?|audit(?:ing)?|inspect(?:ing)?)\b[^.!?\n]{0,80}\b(?:pr|pull[- ]requests?|diff|patch|changes?|commits?|branch|code))\b/i;
const IMPERATIVE_REVIEW_LINE = /^(?:(?:(?:your\s+)?task|instructions?|request)\s*:\s*)?(?:(?:please|now|can\s+you|could\s+you|would\s+you|let'?s)\s+)?(?:(?:do|run|perform|give(?:\s+me)?)\s+(?:a\s+)?)?(?:code\s+review|pre-landing\s+review|review\s+(?:this|the|my)\s+(?:pr|pull[- ]request|changes?|diff)|review\s+pr\b|look\s+over\s+(?:this|the|my)\s+diff|check\s+(?:this|the|my)\s+diff)\b/i;
const DESCRIPTIVE_FIX = /\b(?:(?:this|the)\s+(?:pr|pull[- ]request|change|patch|commit|diff)|it|that|which)\s+fixes\b|\bbug\s+fix(?:es)?\b/gi;
const stripMdPrefix = (line: string) =>
  line.trim().replace(/^#{1,6}\s+/, '').replace(/^[-*]\s+/, '').replace(/^(?:\*\*|__)([^\n]{1,200}?)(?:\*\*|__)/, '$1').trim();

const closesFence = (fm: RegExpExecArray | null, open: string) => !!fm && fm[1][0] === open[0] && fm[1].length >= open.length && !fm[2].trim();
const opensFence = (fm: RegExpExecArray | null) => !!fm && !(fm[1][0] === '`' && fm[2].includes('`'));

/** Character ranges of matched inline backtick code spans within one line in strict linear time. */
function inlineCodeRanges(line: string): Array<[number, number]> {
  if (!line.includes('`')) return [];
  const runs = [...line.matchAll(/`+/g)];
  if (runs.length < 2) return [];
  const nextOfLength = new Map<number, number>();
  const closer: (number | undefined)[] = [];
  for (let i = runs.length - 1; i >= 0; i--) {
    closer[i] = nextOfLength.get(runs[i][0].length);
    nextOfLength.set(runs[i][0].length, i);
  }
  const ranges: Array<[number, number]> = [];
  for (let i = 0; i < runs.length; i++) {
    const close = closer[i];
    if (close === undefined) continue;
    ranges.push([runs[i].index!, runs[close].index! + runs[close][0].length]);
    i = close;
  }
  return ranges;
}

/** Stateful O(1)-amortized check for ascending token positions against ascending disjoint ranges. */
function rangeCursor(ranges: Array<[number, number]>): (pos: number) => boolean {
  let idx = 0;
  return (pos: number) => {
    while (idx < ranges.length && ranges[idx]![1] <= pos) idx++;
    return idx < ranges.length && pos >= ranges[idx]![0];
  };
}

/** Advance nested tag state across one line in strict linear time without trimming per token. */
function consumeTagLine(
  line: string,
  pastedTag: string,
  pastedDepth: number,
  remainingCloses: Map<string, number>,
): { line: string; pastedTag: string; pastedDepth: number } {
  if (!line.includes('<')) return { line: pastedTag ? '' : line, pastedTag, pastedDepth };
  const toks = [...line.matchAll(PASTED_TAG_TOKEN)];
  if (!toks.length) return { line: pastedTag ? '' : line, pastedTag, pastedDepth };
  let rebuilt = '';
  let pos = pastedTag ? line.length : 0;
  for (const tok of toks) {
    const isClose = !!tok[1];
    const tag = tok[2].toLowerCase();
    if (isClose) {
      const rem = remainingCloses.get(tag) ?? 0;
      if (rem > 0) remainingCloses.set(tag, rem - 1);
      if (pastedTag === tag) {
        pastedDepth--;
        if (pastedDepth === 0) {
          pastedTag = '';
          pos = tok.index! + tok[0].length;
        }
      }
    } else if (tok[0].endsWith('/>')) {
      if (!pastedTag) {
        rebuilt += line.slice(pos, tok.index!) + ' ';
        pos = tok.index! + tok[0].length;
      }
    } else if (!pastedTag) {
      if ((remainingCloses.get(tag) ?? 0) > 0) {
        rebuilt += line.slice(pos, tok.index!) + ' ';
        pastedTag = tag;
        pastedDepth = 1;
        pos = line.length;
      }
    } else if (tag === pastedTag && (remainingCloses.get(tag) ?? 0) > pastedDepth) {
      pastedDepth++;
    }
  }
  return { line: pastedTag ? rebuilt : rebuilt + line.slice(pos), pastedTag, pastedDepth };
}

/**
 * Strip pasted PR titles, descriptions, diffs, commit logs, blockquotes, and explicit pasted-content tags so user-intent
 * checks (trigger scoring, FIX_WORD, and defect detection for /review) read the user's own request rather than pasted material.
 * Runs in strict linear time while staying CommonMark code-fence aware.
 */
export function stripPastedContent(prompt: string): string {
  const lines = prompt.split('\n');
  const remainingCloses = new Map<string, number>();
  const nextNonBlank = new Array<number>(lines.length).fill(-1);
  for (let i = lines.length - 1, nextNb = -1; i >= 0; i--) {
    nextNonBlank[i] = nextNb;
    if (lines[i].trim()) nextNb = i;
    if (lines[i].includes('</')) {
      for (const m of lines[i].matchAll(PASTED_TAG_TOKEN)) {
        if (m[1]) {
          const tag = m[2].toLowerCase();
          remainingCloses.set(tag, (remainingCloses.get(tag) ?? 0) + 1);
        }
      }
    }
  }
  const hasAnyClose = remainingCloses.size > 0;
  const drainCloses = (line: string) => {
    if (!hasAnyClose || !line.includes('</')) return;
    for (const m of line.matchAll(PASTED_TAG_TOKEN)) {
      if (m[1]) {
        const tag = m[2].toLowerCase();
        const rem = remainingCloses.get(tag) ?? 0;
        if (rem > 0) remainingCloses.set(tag, rem - 1);
      }
    }
  };
  const out: string[] = [];
  let userFence = '', pastedFence = '', firstKept = '', prevKept = '';
  let pastedTag = '', pastedDepth = 0;
  let pastedMode: '' | 'leading' | 'rule' | 'label' = '';
  let inDiff = false, inCommit = false, inReview = false, inReadOnlyReview = false, prevBlank = true, prevColon = false;

  const keepLine = (line: string) => {
    out.push(line);
    if (!line.trim()) { prevBlank = true; return; }
    if (!firstKept) firstKept = line;
    if (!inReview && REVIEW_CONTEXT.test(prevKept ? `${prevKept.slice(-120)} ${line}` : line)) inReview = true;
    if (!inReadOnlyReview && READ_ONLY_REVIEW.test(line)) inReadOnlyReview = true;
    prevKept = line;
    prevBlank = false;
    prevColon = line.trimEnd().endsWith(':');
  };
  const isPastedTitle = (idx: number) => {
    const raw = lines[idx].trim();
    if (!raw || raw.length > 160 || /[.?!]$/.test(raw) || USER_DIRECTIVE_START.test(raw) || USER_DIRECTIVE_INLINE.test(raw)) return false;
    const nb = lines[idx + 1] !== undefined && !lines[idx + 1].trim() ? nextNonBlank[idx + 1] : -1;
    if (nb < 0) return prevColon && inReadOnlyReview;
    const nextTrim = lines[nb].trim();
    if (IMPERATIVE_REVIEW_LINE.test(nextTrim) || USER_DIRECTIVE_START.test(nextTrim)) return false;
    const nextPlain = stripMdPrefix(nextTrim);
    if (THIRD_PERSON_PR_ANY.test(nextTrim) || EXPLICIT_PR_LABEL.test(nextPlain) || REVIEW_PASTE_LABEL.test(nextPlain)
      || DIFF_START.test(nextTrim) || GIT_COMMIT_START.test(nextTrim)) return true;
    return inReadOnlyReview;
  };
  for (let i = 0; i < lines.length; i++) {
    let line = lines[i];
    const fm = pastedTag ? null : FENCE.exec(line);
    if (userFence) { if (closesFence(fm, userFence)) userFence = ''; drainCloses(line); out.push(line); continue; }
    if (pastedFence) { if (closesFence(fm, pastedFence)) pastedFence = ''; drainCloses(line); continue; }
    if (hasAnyClose && (pastedTag || line.includes('<'))) {
      const res = consumeTagLine(line, pastedTag, pastedDepth, remainingCloses);
      pastedTag = res.pastedTag;
      pastedDepth = res.pastedDepth;
      if (pastedTag) {
        if (!pastedMode && res.line.trim()) keepLine(res.line);
        prevBlank = true;
        continue;
      }
      line = res.line;
      if (!line.trim() && lines[i].trim()) { prevBlank = true; continue; }
    }
    const fmLine = line === lines[i] ? fm : FENCE.exec(line);
    if (pastedMode) {
      if (opensFence(fmLine)) { pastedFence = fmLine![1]; continue; }
      if (HR_LINE.test(line)) {
        const afterHr = nextNonBlank[i] >= 0 ? lines[nextNonBlank[i]].trim() : '';
        if (pastedMode !== 'label' || FOLLOW_UP_DIRECTIVE.test(afterHr) || IMPERATIVE_REVIEW_LINE.test(afterHr)) {
          pastedMode = ''; prevBlank = true; prevColon = false; continue;
        }
        prevBlank = true; continue;
      }
      if (!line.trim()) { prevBlank = true; continue; }
      const trimmed = line.trim();
      const exitsMode = pastedMode === 'leading'
        ? IMPERATIVE_REVIEW_LINE.test(trimmed)
        : pastedMode === 'label'
          ? (LABEL_FOLLOW_UP.test(trimmed) || (!inReview && IMPERATIVE_REVIEW_LINE.test(trimmed)))
          : (FOLLOW_UP_DIRECTIVE.test(trimmed) || (!inReview && IMPERATIVE_REVIEW_LINE.test(trimmed)));
      if (prevBlank && exitsMode) pastedMode = '';
      else { prevBlank = false; continue; }
    }
    if (opensFence(fmLine)) { userFence = fmLine![1]; out.push(line); prevBlank = false; prevColon = false; continue; }
    if (BLOCKQUOTE_LINE.test(line)) { prevBlank = true; continue; }
    if (inDiff) {
      if (!line.trim()) {
        if (nextNonBlank[i] >= 0 && DIFF_RESUME.test(lines[nextNonBlank[i]])) continue;
        inDiff = false; prevBlank = true; continue;
      }
      if (DIFF_BODY.test(line)) continue;
      inDiff = false;
    }
    if (DIFF_START.test(line)
      || (/^Index: \S/.test(line) && /^={3,}/.test(lines[i + 1] ?? ''))
      || (/^--- (?:\S+\/|\S+\.\w+|\/dev\/null)/.test(line) && /^\+\+\+ /.test(lines[i + 1] ?? ''))) {
      inDiff = true; prevBlank = true; continue;
    }
    if (inCommit) {
      if (!line.trim() || /^(?:Author|Date|Merge):\s/.test(line) || /^(?: {4}|\t)/.test(line)) continue;
      inCommit = false;
    }
    if (GIT_COMMIT_START.test(line) && lines.slice(i + 1, i + 4).some(l => /^Author:\s/.test(l))) {
      inCommit = true; prevBlank = true; continue;
    }
    const plain = stripMdPrefix(line);
    const isHeading = /^ {0,3}#{1,6}\s+\S/.test(line);
    const isH1 = /^ {0,3}#\s+\S/.test(line);
    const isExplicitPr = EXPLICIT_PR_LABEL.test(plain) || (isHeading && EXPLICIT_PR_HEADING.test(plain));
    const isReviewHeading = isHeading && (isH1 || REVIEW_PASTE_HEADING.test(plain) || CONVENTIONAL_COMMIT.test(plain));
    if (HR_LINE.test(line)) {
      if (firstKept && (inReview || prevColon)) { pastedMode = 'rule'; prevBlank = true; continue; }
      const firstPlain = stripMdPrefix(firstKept);
      const afterHr = nextNonBlank[i] >= 0 ? lines[nextNonBlank[i]].trim() : '';
      if (firstKept && afterHr && (EXPLICIT_PR_LABEL.test(firstPlain) || PR_HEADER_LABEL.test(firstPlain) || CONVENTIONAL_COMMIT.test(firstPlain))
        && (IMPERATIVE_REVIEW_LINE.test(afterHr) || REVIEW_CONTEXT.test(afterHr))) {
        out.length = 0; firstKept = ''; prevKept = ''; inReview = false; inReadOnlyReview = false; prevBlank = true; prevColon = false; continue;
      }
      keepLine(line); continue;
    }
    if (isExplicitPr) { pastedMode = firstKept ? 'label' : 'leading'; prevBlank = false; continue; }
    if (firstKept && inReview && (REVIEW_PASTE_LABEL.test(plain) || isReviewHeading
      || ((prevBlank || prevColon) && (CONVENTIONAL_COMMIT.test(plain) || THIRD_PERSON_PR.test(plain) || GIT_ONELINE.test(plain) || isPastedTitle(i))))) {
      pastedMode = 'label'; prevBlank = false; continue;
    }
    keepLine(line);
  }
  return out.join('\n');
}

/** Strip inline quoted titles and colon-introduced PR titles from prose already stripped of Markdown code. */
function stripInlineQuoted(prose: string): string {
  return prose.split('\n').map(line => {
    const unquoted = line.replace(/"[^"\n]+"|\u201c[^\u201d\n]+\u201d/g, ' ');
    const colon = unquoted.indexOf(':');
    if (colon <= 0) return unquoted;
    const before = unquoted.slice(0, colon);
    const after = unquoted.slice(colon + 1).trim();
    if (!after || !REVIEW_CONTEXT.test(before) || words(before).some(w => FIX_WORD.test(w))) return unquoted;
    const isDirective = USER_DIRECTIVE_START.test(after) || USER_DIRECTIVE_INLINE.test(after);
    const numberedPr = /\b(?:pr|pull[- ]request)\s*#\d+\s*$/i.test(before) && !isDirective;
    const titleLike = /^[A-Z]/.test(after) && !isDirective;
    return CONVENTIONAL_COMMIT.test(after) || numberedPr || titleLike ? before : unquoted;
  }).join('\n');
}

/**
 * Strip host-injected system wrapper blocks (<system_instruction>, <system-instruction>, <system-reminder>,
 * <system_reminder>, <side-sessions-event>, <side_sessions_event>) in strict linear time via stack-based tag
 * pairing while respecting CommonMark code fences and inline code spans, leaving unclosed tags intact and
 * preserving all user text outside the blocks (#4971, #4990).
 */
export function stripSystemWrappers(prompt: string): string {
  if (!prompt.includes('<') || !SYSTEM_WRAPPER_CLOSER.test(prompt)) return prompt;
  type TagTok = { tag: string; kind: 'open' | 'close' | 'self'; start: number; end: number; lineStart: boolean };
  const toks: TagTok[] = [];
  const remainingCloses = new Map<string, number>();
  let userFence = '';
  let lineStartOffset = 0;
  let hasSelf = false;
  for (const line of prompt.split('\n')) {
    if (userFence) {
      if (closesFence(FENCE.exec(line), userFence)) userFence = '';
    } else {
      const fm = FENCE.exec(line);
      if (opensFence(fm)) {
        userFence = fm![1];
      } else if (line.includes('<')) {
        const inCode = rangeCursor(inlineCodeRanges(line));
        let prevEnd = 0;
        let prevWasClose = false;
        for (const m of line.matchAll(SYSTEM_WRAPPER_TOKEN)) {
          const idx = m.index!;
          if (inCode(idx)) continue;
          const tag = (m[2] ?? m[3]).toLowerCase();
          const kind = m[1] ? 'close' : m[0].endsWith('/>') ? 'self' : 'open';
          const lineStart = (prevEnd === 0 || prevWasClose) && !line.slice(prevEnd, idx).trim();
          prevEnd = idx + m[0].length;
          prevWasClose = kind === 'close';
          toks.push({ tag, kind, start: lineStartOffset + idx, end: lineStartOffset + prevEnd, lineStart });
          if (kind === 'close') remainingCloses.set(tag, (remainingCloses.get(tag) ?? 0) + 1);
          else if (kind === 'self') hasSelf = true;
        }
      }
    }
    lineStartOffset += line.length + 1;
  }
  if (!remainingCloses.size && !hasSelf) return prompt;
  const stacks = new Map<string, { items: Array<{ start: number; lineStart: boolean }>; lineStarts: number }>();
  const spans: Array<[number, number]> = [];
  for (const tok of toks) {
    if (tok.kind === 'self') {
      spans.push([tok.start, tok.end]);
    } else if (tok.kind === 'open') {
      if ((remainingCloses.get(tok.tag) ?? 0) <= 0) continue;
      let st = stacks.get(tok.tag);
      if (!st) { st = { items: [], lineStarts: 0 }; stacks.set(tok.tag, st); }
      st.items.push({ start: tok.start, lineStart: tok.lineStart });
      if (tok.lineStart) st.lineStarts++;
    } else {
      const rem = remainingCloses.get(tok.tag) ?? 0;
      if (rem > 0) remainingCloses.set(tok.tag, rem - 1);
      const st = stacks.get(tok.tag);
      if (!st || !st.items.length) continue;
      if (st.items.length > rem && st.lineStarts > 0 && !st.items[st.items.length - 1]!.lineStart) {
        while (st.items.length > rem && !st.items[st.items.length - 1]!.lineStart) st.items.pop();
      }
      const open = st.items.pop()!;
      if (open.lineStart) st.lineStarts--;
      spans.push([open.start, tok.end]);
    }
  }
  if (!spans.length) return prompt;
  spans.sort((a, b) => a[0] - b[0]);
  const merged: Array<[number, number]> = [];
  for (const [s, e] of spans) {
    const prev = merged[merged.length - 1];
    if (prev && s <= prev[1]) prev[1] = Math.max(prev[1], e);
    else merged.push([s, e]);
  }
  let rebuilt = '';
  let cursor = 0;
  for (const [s, e] of merged) {
    const sep = s > 0 && e < prompt.length && !/\s/.test(prompt[s - 1]!) && !/\s/.test(prompt[e]!) ? ' ' : '';
    rebuilt += prompt.slice(cursor, s) + sep;
    cursor = e;
  }
  return rebuilt + prompt.slice(cursor);
}

/** The user's own request text, prose, and code, excluding system wrappers, pasted PR/diff/quoted blocks and inline PR titles. */
function requestParts(prompt: string): { request: string; prose: string; code: string } {
  const request = stripPastedContent(stripSystemWrappers(prompt));
  const { prose, code } = splitCode(request);
  return { request, prose: stripInlineQuoted(prose), code };
}

/** The text a prompt is scored on: all of it, or its head and tail windows when it is longer than both. */
export function promptWindow(prompt: string): string {
  if (prompt.length <= PROMPT_HEAD_CHARS + PROMPT_TAIL_CHARS) return prompt;
  return `${prompt.slice(0, PROMPT_HEAD_CHARS)}\n${prompt.slice(-PROMPT_TAIL_CHARS)}`;
}

export interface RouteCandidate { skill: string; score: number; matched: number; trigger: string; file: string; gstack: boolean }

/** A lone content word specific enough to route on by itself: five or more letters, not a question word. */
const SPECIFIC_WORD = /^(?!(?:what|which|where|whose)$)[a-z0-9]{5,}$/;
/** How close, in words, a trigger made only of everyday words must sit when it matches out of order. */
export const EVERYDAY_SPAN = 8;

/**
 * True when the phrase's content words appear in text in order with only stopwords between them, and a gap the phrase
 * fills with stopwords is filled with stopwords: "review my PR" holds "review this pr", but "the test site" does not hold
 * "test the site".
 */
function holdsWords(text: string, phrase: string): boolean {
  const pw = words(phrase);
  const want = pw.flatMap((w, i) => STOPWORDS.has(w) ? [] : [{ token: concept(stem(w)), gap: i > 0 && STOPWORDS.has(pw[i - 1]) && pw.slice(0, i).some(p => !STOPWORDS.has(p)) }]);
  const seq = words(text);
  return want.length > 0 && seq.some((w, start) => {
    if (STOPWORDS.has(w) || concept(stem(w)) !== want[0].token) return false;
    let j = start + 1;
    for (const { token, gap } of want.slice(1)) {
      const from = j;
      while (j < seq.length && STOPWORDS.has(seq[j])) j++;
      if (j >= seq.length || concept(stem(seq[j])) !== token || (gap && j === from)) return false;
      j++;
    }
    return true;
  });
}

const SENTENCE_BREAK = /[.!?;]+(?:\s|$)|\n+/;
const CLAUSE_BREAK = /[.!?;]+(?:\s|$)|\n+|,\s+(?:(?:and\s+)?then|but|while|where|when|because|since|although|though)\b/i;

/**
 * Largest subset of content words appearing within span consecutive tokens of a single clause, and whether
 * some best-size window holds those words in the trigger's own order.
 */
function bestWindowMatch(clauses: string[][], content: string[], span: number): { shared: string[]; ordered: boolean } {
  const index = new Map(content.map((w, idx) => [w, idx]));
  let bestShared: string[] = [];
  let bestValid = false;
  let bestOrdered = false;
  for (const seq of clauses) {
    for (let i = 0; i < seq.length; i++) {
      if (!index.has(seq[i])) continue;
      const seen = new Set<string>();
      const end = Math.min(seq.length, i + span);
      for (let j = i; j < end; j++) if (index.has(seq[j])) seen.add(seq[j]);
      const shared = content.filter(w => seen.has(w));
      const valid = shared.length === content.length || shared.some(w => w !== 'bug' && SPECIFIC_WORD.test(w));
      const scoreLen = valid ? shared.length : 0;
      const bestScoreLen = bestValid ? bestShared.length : 0;
      if (scoreLen < bestScoreLen) continue;
      let k = 0;
      for (let j = i; j < end && k < shared.length; j++) if (seq[j] === shared[k]) k++;
      const ordered = k === shared.length;
      const better = scoreLen > bestScoreLen
        || (scoreLen === bestScoreLen && shared.length > bestShared.length)
        || (scoreLen === bestScoreLen && shared.length === bestShared.length && valid && !bestValid)
        || (scoreLen === bestScoreLen && shared.length === bestShared.length && valid === bestValid && ordered && !bestOrdered);
      if (better) {
        bestShared = shared;
        bestValid = valid;
        bestOrdered = ordered;
        if (bestShared.length === content.length && bestOrdered) return { shared: bestShared, ordered: true };
      }
    }
  }
  return { shared: bestShared, ordered: bestOrdered };
}

/**
 * Every skill whose best trigger shares a content word with the window (promptWindow) of the prompt's prose (splitCode), best first
 * (score, matched words, name). A trigger's score is 1 when its whole phrase appears within one sentence of the prompt, else the
 * share of its content words (stopwords dropped, lightly stemmed, defect words read as "bug") that appear together within
 * EVERYDAY_SPAN words of a single clause (or across the window for a defect trigger on a bug report). A trigger whose content
 * words collapse to one word ("make it green", "is it green") scores only on its whole phrase (#4971), and a partial match
 * still needs a specific word other than "bug" among the words it shares.
 */
/** Read-only review/inspection skills win score ties over edit-making skills such as /build-check. */
const READ_ONLY_SKILLS = new Set([
  'review', 'plan-ceo-review', 'plan-eng-review', 'plan-design-review',
  'plan-devex-review', 'devex-review',
]);
const isReadOnlySkill = (c: RouteCandidate) => c.gstack && READ_ONLY_SKILLS.has(baseName(c.skill));

function scoreRequest(parts: { request: string; prose: string }, skills: InstalledSkill[]): RouteCandidate[] {
  const scored = promptWindow(parts.prose);
  const sentenceTokens = scored.split(SENTENCE_BREAK).map(tokens).filter(s => s.length > 0);
  const clauseTokens = scored.split(CLAUSE_BREAK).map(tokens).filter(s => s.length > 0);
  const promptSeq = ` ${sentenceTokens.map(s => s.join(' ')).join(' \0 ')} `;
  const promptSet = new Set(contentTokens(scored));
  const reported = bugReport(parts.request);
  const out: RouteCandidate[] = [];
  for (const skill of skills) {
    let best: RouteCandidate | null = null;
    let bestPhrase = false;
    for (const trigger of skill.triggers) {
      const content = contentTokens(trigger);
      if (!content.length) continue;
      const phrase = promptSeq.includes(` ${tokens(trigger).join(' ')} `);
      const singleContent = content.length === 1;
      const bugMatch = reported && content.includes('bug') && promptSet.has('bug');
      const shared = phrase ? content
        : bugMatch ? content.filter(w => promptSet.has(w))
        : singleContent ? []
        : bestWindowMatch(clauseTokens, content, EVERYDAY_SPAN).shared;
      const matched = shared.length;
      const thinPartial = matched < content.length && !shared.some(w => w !== 'bug' && SPECIFIC_WORD.test(w));
      const score = phrase ? 1 : singleContent || thinPartial || matched === 0 ? 0 : Math.round((matched / content.length) * 100) / 100;
      const tie = !!best && score === best.score && (matched > best.matched || (matched === best.matched && phrase && !bestPhrase));
      if (score > 0 && (!best || score > best.score || tie)) {
        best = { skill: skill.name, score, matched, trigger, file: skill.file, gstack: isGstackSkill(skill) };
        bestPhrase = phrase;
      }
    }
    if (best) out.push(best);
  }
  return out.sort((a, b) => b.score - a.score
    || Number(b.gstack) - Number(a.gstack)
    || Number(isReadOnlySkill(b)) - Number(isReadOnlySkill(a))
    || b.matched - a.matched
    || a.skill.localeCompare(b.skill));
}

export function scorePrompt(prompt: string, skills: InstalledSkill[]): RouteCandidate[] {
  return scoreRequest(requestParts(prompt), skills);
}

/**
 * gstack's own skills the hook may route to: plan-v2 decision 4's discovery targets. Run D's prompts showed routing
 * every gstack skill's triggers false-routes most non-fit prompts (docs/skill-routing-and-contracts.md). Any other
 * installed skill that lists triggers routes too (GST-3123): no host but gstack reads `triggers:`, so a skill
 * that writes them is asking gstack to route it.
 */
export const ROUTED_SKILLS = ['review', 'build-check', 'digital-twin'];
const isRouted = (s: InstalledSkill) => !isGstackSkill(s) || ROUTED_SKILLS.includes(baseName(s.name));

/**
 * A trigger that claims bug reports: the defect and fixing it, and nothing else, as "fix this bug" and "reproduce the bug in a
 * test" do. The hook names no skill on one (gstack-evals#426: naming the bug-fix skill on bug reports fixed no more bugs); a
 * trigger that names its own target ("fix lint errors", "fix postgres bugs") claims only that kind of fix and still routes.
 */
const FIX_VERBS = ['fix', 'debug', 'repair', 'reproduce'];
const GENERIC_CLAIM_WORDS = new Set(['bug', 'test', ...FIX_VERBS]);
const claimsBugReports = (trigger: string) => {
  const content = contentTokens(trigger);
  return content.includes('bug') && content.some(w => FIX_VERBS.includes(w)) && content.every(w => GENERIC_CLAIM_WORDS.has(w));
};

/**
 * Signs that a prompt reports a defect (bugReport). One strong sign is enough: a word for what went wrong, an exception
 * name (ValueError), the verb fix, an issue template's expected or actual heading, a failure verb (fails, failed to,
 * doesn't work), a "should X, not Y" or "should X, but Y" correction, a regression (started with 0.19, used to work), a
 * security hole or lost data. Feature requests use error, exception and failure as nouns ("add error handling", "a custom
 * exception class"), so those words, a negated verb, "should" or "must", "instead of" and a word for an unwanted outcome
 * (lost, ignored, dropped, twice) are weak signs, and a bug report needs two different ones.
 */
const SYMPTOM_STEMS = new Set(['bug', 'crash', 'traceback', 'regression', 'broken', 'broke', 'wrong', 'incorrect', 'incorrectly', 'defect',
  'hang', 'stuck', 'freeze', 'freezes', 'leak', 'corrupt', 'imprecise', 'inaccurate', 'unexpected', 'unexpectedly', 'weird', 'strange',
  'glitch', 'mismatch', 'typo', 'silently'].map(stem));
const STRONG_SIGN = new RegExp(String.raw`\b(?:expected (?:behaviou?r|result|output|value)|actual (?:behaviou?r|result|output)|what did you expect`
  + String.raw`|what happened|steps to reproduce|to reproduce|reproducible|correct (?:output|result|value|answer|behaviou?r)|fails|failing`
  + String.raw`|fail(?:ed)? to|(?:does|do|did)(?: not|n't) work|not working|no longer|used to (?:work|be|return)|as it did in`
  + String.raw`|(?:started|began|regressed) (?:with|in|after|since) v?\d|security (?:problem|issue|hole|flaw|bug)|vulnerab\w*|data loss`
  + String.raw`|los(?:e|es|t|ing) (?:\w+ ){0,2}data)\b|(?:^|[\s(])(?:expected|actual)(?: behaviou?r)?:|\bshould\b[^.!?]*(?:, not\b|\binstead of\b|\bbut\b)`);
const WEAK_SIGNS = [/\b(?:errors?|exceptions?|failures?|failed)\b/,
  /\b(?:(?:does|do|did|is|are|was|were|can|could|will|would)(?: not|n't)|cannot|can't|won't|never)\b/,
  /\b(?:should|must)\b/, /\binstead of\b/,
  /\b(?:los(?:es|t|ing)|gone|ignored|ignores|drops|dropped|dropping|twice|duplicated?|truncated|half-written|wipes|wiped|resets)\b/];

/** A strong sign in lowercased prose: a symptom word, an exception name as a word, or a STRONG_SIGN phrase. */
const defectSign = (text: string) => words(text).some(w => SYMPTOM_STEMS.has(stem(w)) || /^[a-z]{3,}(?:error|exception)$/.test(w))
  || STRONG_SIGN.test(text);

/**
 * A feature request's title: the prose's first line, or the first line inside the prose's first lone opening tag such as <task>
 * when the prose outside that tag names no defect, standing alone (a blank line, the prompt's edge or a lone tag on each side),
 * whose first word, after any leading #, asks for something new and is followed by a space or a colon, the way gstack-evals
 * draws its non-fit tasks. Its body may name an error or a failing case (GEVA-558: 13 of 27 feature-titled tasks routed as bug
 * reports), so it is no bug report unless the title names a defect (any strong or weak sign, the verb fix, or an error status
 * it returns), the body asks for a fix, or the body follows an issue template (steps to reproduce, expected or actual behavior).
 * A title whose feature word leads a noun phrase and a statement verb (NOUN_LED: "Support page shows a blank screen", "New users
 * see a blank dashboard") states a symptom and asks for nothing.
 */
const FEATURE_TITLE = /^(?:\[?feature(?: request)?\]?|feat(?:\([^)]*\))?:|enhancement|add|adds|adding|support|allow|implement|introduce|provide|expose|new)(?=[\s:]|$)/i;
const NOUN_LED = new RegExp(String.raw`^(?:feature|support|new|add|allow|expose)\s+(?!(?:a|an|the|for|us)\s)(?:to\s+)?`
  + String.raw`(?:(?!(?:that|which|who|whose|where|when|if|so|to)\s)[\w-]+\s+){1,3}(?:(?:is|are|was|were|has|have|had|do|does|did|sees?|shows?|loads?`
  + String.raw`|returns?|redirects?|displays?|renders?|opens?|closes?|stays?|appears?|disappears?|keeps?|looks?|says?|prints?|takes?|goes|gets?)\b`
  + String.raw`|[a-z]+(?:[^s\W]s|ed)\s+(?:a|an|the|no|nothing)\b)`, 'i');
const LONE_TAG = /^\s*<\/?[A-Za-z][\w-]*>\s*$/;
const ERROR_STATUS = /\b(?:returns?|returning|gives?|giving|throws?|responds? with)\s+(?:an?\s+)?(?:http\s+)?[45]\d\d\b/;
const TEMPLATE_SIGN = /\b(?:steps to reproduce|(?:expected|actual) (?:behaviou?r|result|output))\b|(?:^|\n)\s*(?:expected|actual):/;
const lowered = (text: string) => text.toLowerCase().replace(/[\u2019`]/g, "'").replace(/\s+/g, ' ');
function featureTitled(prose: string): boolean {
  if (TEMPLATE_SIGN.test(prose.toLowerCase())) return false;
  const lines = prose.split('\n');
  const edge = (l: string | undefined) => l === undefined || !l.trim() || LONE_TAG.test(l);
  const namesDefect = (raw: string) => {
    const text = lowered(raw);
    return defectSign(text) || WEAK_SIGNS.some(re => re.test(text)) || words(text).some(w => FIX_WORD.test(w)) || ERROR_STATUS.test(text);
  };
  const titled = (i: number) => {
    const line = lines[i];
    if (line === undefined || LONE_TAG.test(line) || !edge(lines[i - 1]) || !edge(lines[i + 1])) return false;
    const title = line.trim().replace(/^#+\s*/, '');
    return FEATURE_TITLE.test(title) && !NOUN_LED.test(title) && !namesDefect(title);
  };
  const first = lines.findIndex(l => l.trim());
  if (first < 0) return false;
  if (titled(first)) return true;
  const open = lines.findIndex(l => LONE_TAG.test(l));
  if (open < 0 || lines[open].trim().startsWith('</')) return false;
  const close = lines.findIndex((l, i) => i > open && l.trim() === `</${lines[open].trim().slice(1)}`);
  const outside = [...lines.slice(0, open), ...(close < 0 ? [] : lines.slice(close + 1))].join('\n');
  return titled(lines.findIndex((l, i) => i > open && l.trim())) && !namesDefect(outside);
}

/** The verb fix, as a prompt asks for one. */
const FIX_WORD = /^(?:re-)?fix(?:es|ing)?$/;

/** An exception name as code writes it (ValueError, KeyError, NullPointerException); a helper such as handleError is not one. */
const EXCEPTION_NAME = /\b[A-Z][A-Za-z0-9]*(?:Error|Exception)\b/;

/**
 * What the window (promptWindow) of the prompt's prose (splitCode) reports: a defect (one strong sign or two different weak
 * ones) and whether it asks for a fix (the verb fix), both false under a feature title (featureTitled). Its code counts only
 * for an exception name, since a pasted traceback or a quoted `KeyError` reports one; a flag such as `--fix` or the word
 * broken in a log does not.
 */
function reportSigns(prompt: string, preSplit?: { prose: string; code: string }): { defect: boolean; fix: boolean } {
  const { prose, code } = preSplit ?? splitCode(prompt);
  const text = promptWindow(prose).toLowerCase().replace(/[\u2019`]/g, "'").replace(/\s+/g, ' ');
  const fix = words(text).some(w => FIX_WORD.test(w));
  if (!fix && featureTitled(promptWindow(splitCode(prompt, EXCEPTION_NAME).prose))) return { defect: false, fix: false };
  return {
    defect: EXCEPTION_NAME.test(promptWindow(code)) || defectSign(text) || WEAK_SIGNS.filter(re => re.test(text)).length >= 2,
    fix,
  };
}

/** True when the prompt reads as a bug report: it reports a defect or asks for a fix (reportSigns). */
export function bugReport(prompt: string): boolean {
  const { defect, fix } = reportSigns(stripSystemWrappers(prompt));
  return defect || fix;
}

export type RouteDecision =
  | { route: RouteCandidate; routes: RouteCandidate[]; candidates: RouteCandidate[] }
  | { route: null; reason: 'slash-command' | 'skill-mention' | 'agent-message' | 'empty' | 'mention' | 'below-threshold'; candidates: RouteCandidate[] };

/**
 * The wrappers Claude Code puts around a turn no person typed: a message from another session (`<cross-session-message from=…>`),
 * a background agent's or command's hand-back (`<task-notification>`), and a subagent's hand-back, which arrives under the line
 * `Another Claude session sent a message:` in an `<agent-message from=…>` block (#4801). UserPromptSubmit fires for all of them,
 * and its payload has no field that tells them from a typed prompt (anthropics/claude-code#94675), so the wrapper is the sign (#4423).
 */
const AGENT_HEADER = 'Another Claude session sent a message:';
const AGENT_TAG = /^<(cross-session-message|task-notification|agent-message)[\s>]/;

export type PromptKind = 'typed' | 'agent-message' | 'cross-session-message' | 'task-notification';

/** Who sent the prompt, read from its wrapper at the start: a person (typed) or an agent (the wrapper's tag). The hook logs it as kind=. */
export function promptKind(prompt: string): PromptKind {
  const trimmed = stripSystemWrappers(prompt).trim();
  const rest = trimmed.startsWith(AGENT_HEADER) ? trimmed.slice(AGENT_HEADER.length).trimStart() : trimmed;
  const tag = AGENT_TAG.exec(rest)?.[1] as PromptKind | undefined;
  return tag ?? (rest === trimmed ? 'typed' : 'agent-message');
}

/**
 * A request for the work, not a mention or past-tense report of it (#4802, #4971, #4990). A trigger that is only a noun
 * phrase ("code review", "pre-landing review"), a trigger whose words appear only out of order ("pr review", "the checks
 * already run"), a non-bug trigger whose leading imperative word is a stopword ("make the tests pass") without a live
 * literal phrase, a non-bug match whose action verb only appears in past-tense or inflected form ("load test (65 of 65)
 * passed", "I reviewed my changes", "CI runs a check"), or any non-bug match in a prompt longer than PROMPT_HEAD_CHARS
 * names or reports the work without necessarily asking for it. Such a match routes only when a clause holding a live
 * (non-past-tense) match asks for the work (ASK_CUE in the same segment, opening with the trigger as a command, or a bare
 * noun-phrase shorthand like "code review" or "pr review?").
 */
const nounPhrase = (trigger: string) => words(trigger).every(w => !STOPWORDS.has(w));
const leadingStopword = (trigger: string) => {
  const first = words(trigger)[0];
  return !!first && STOPWORDS.has(first);
};
const isPastEd = (w: string, base: string) => w.length > 4 && w.endsWith('ed') && !base.endsWith('ed');
const isInflectedVerb = (w: string, base: string) => w !== base && (/(?:ing|ed)$/.test(w) || (w.endsWith('s') && !w.endsWith('ss')));
const ASK_CUE = new RegExp(String.raw`\bplease\b(?!\s+(?:do\s+not|don'?t|never)\b)|\b(?:can|could|would|will) (?:you|we)\b|\blet'?s\b|\b(?:i|we) (?:really )?(?:need|want|would like)\b`
  + String.raw`|\b(?:i|we)'d like\b|^(?:(?:ok(?:ay)?|now|then|so|and|also|hey|hi|first|next|help (?:me|us)),? )*(?:do|run|give|start|begin|perform|get|kick off|request)\b(?!n't| not\b)`
  + String.raw`|^(?:can|could|would)\s+(?:(?!not\b|never\b)\S+\s+){1,5}be\s+[a-z]{3,}ed\b`);
const LEAD_IN = /^(?:(?:ok(?:ay)?|now|then|so|and|also|hey|hi|first|next|finally|after\s+that|once\s+done|help\s+(?:me|us)),?\s+)+/i;
const THANKS = new Set(['thanks', 'thank', 'thx', 'pls', 'plz']);
const OBJECT_WORDS = new Set(['in', 'on', 'for', 'of', 'at', 'to', 'from', 'with', 'across', 'this', 'that', 'these', 'those', 'the', 'a', 'an',
  'my', 'our', 'your', 'it', 'all', 'please', 'now', 'before', 'after', 'yet']);
const STOPWORD_PAST: Record<string, string> = { make: 'made', get: 'got', do: 'did', is: 'was', are: 'were' };
const PAST_OR_STATE_AUX = new Set(['was', 'were', 'been', 'has', 'had', 'got', 'is', 'are', "haven't", "hasn't", "hadn't", "isn't", "aren't", "wasn't", "weren't", 'already', 'never', 'just', 'previously', 'recently', 'earlier']);
const PASSIVE_SCAN_STOP = new Set(['why', 'how', 'whether', 'because', 'since', 'although', 'though', 'if', 'which', 'what', 'that', 'who', 'when', 'where', 'was', 'were', 'has', 'had', 'been', 'is', 'are', 'got', 'did', 'made', 'and', 'or', 'to', "haven't", "hasn't", "hadn't", "isn't", "aren't", "wasn't", "weren't"]);
const PASSIVE_SUBJECT_PRONOUNS = new Set(['i', 'we', 'he', 'she', 'they']);
const PASSIVE_OBJ_PRONOUNS = new Set(['it', 'this', 'that', 'them', 'these', 'those']);
const PASSIVE_DET = new Set(['the', 'a', 'an', 'this', 'that', 'these', 'those', 'my', 'our', 'your', 'its', 'their', 'his', 'her', 'all', 'every', 'each']);
const PASSIVE_PREP = new Set(['before', 'after', 'to', 'for', 'on', 'in', 'at', 'by', 'with', 'from', 'into', 'onto', 'out', 'off', 'up', 'down']);
const PASSIVE_ADVERBS = new Set(['also', 'already', 'just', 'never', 'really', 'definitely', 'still', 'actually', 'probably', 'quickly', 'soon', 'now', 'only', 'even', 'always', 'often']);
const PASSIVE_CAUSATIVE_GOV = new Set(['get', 'have', 'need', 'want']);
const PASSIVE_TO_BE_GOV = new Set(['need', 'want']);
const MODAL_BE_GOV = new Set(['can', 'could', 'would', 'should']);
const COORD_ASK_CUE = new RegExp(
  String.raw`\b(?:please|pls|plz|let's|lets|can you|could you|would you|will you|can we|could we|should we|help (?:me|us)|go ahead|time to)\b`
  + String.raw`|^(?:(?:ok(?:ay)?|now|then|so|and|also|hey|hi|first|next|help (?:me|us)),? )*(?:do|run|give|start|begin|perform|get|kick off|request)\b(?!n't| not\b)`
  + String.raw`|^(?:can|could|would)\s+(?:(?!not\b|never\b)\S+\s+){1,5}be\s+[a-z]{3,}ed\b`);
const NEGATION_BEFORE_PHRASE = new Set(["don't", "didn't", 'never', 'not', 'cannot', "can't", "won't", "wouldn't", "shouldn't"]);
const PAST_INF_BEFORE_PHRASE = new Set(['had', 'used', 'needed', 'wanted', 'tried', 'managed', 'decided']);
const DECLARATIVE_BEFORE_LEAD = new Set(['i', 'we', 'they', 'he', 'she', 'it', 'this', 'that', 'these', 'those', 'which', 'who', 'will', 'would', 'should', 'could', 'might', 'may', 'must']);
const SUBORDINATE_BREAK = /[\s:,]+(?:why|how|whether|because|since|although|though|now\s+that)\b|\b(?:explain(?:ing|ed)?|not(?:e|ed|ing)|remember(?:ed|ing)?|mention(?:ed|ing)?|summariz(?:e|ed|ing)|understand(?:ing)?|know(?:ing)?|knew|hear(?:d|ing)?|notic(?:e|ed|ing)|saw|found|say(?:s|ing)?|said|stat(?:e|ed|ing)|report(?:s|ed|ing)?)\s+that\b/i;
const ADJACENT_PLEASE = /^(?:please|pls|plz)[.!?]*$/i;
const PAST_NARRATIVE_FRAME = /\b(?:had|used|needed|wanted|tried|managed|decided)\s+to\b/i;

/** Like holdsWords, anchored at index 0 of said; returns the token index right after the match, or -1. */
function holdsWordsAtStart(said: string[], phrase: string): number {
  const pw = words(phrase);
  const firstPhrase = pw[0];
  const firstSaid = said[0];
  if (!firstPhrase || !firstSaid) return -1;
  let start = 0;
  if (STOPWORDS.has(firstPhrase)) {
    if (concept(stem(firstSaid)) !== concept(stem(firstPhrase))) return -1;
    start = 1;
    while (start < said.length && STOPWORDS.has(said[start])) start++;
  }
  const want = pw.flatMap((w, i) => STOPWORDS.has(w) ? [] : [{ token: concept(stem(w)), gap: i > 0 && STOPWORDS.has(pw[i - 1]) && pw.slice(0, i).some(p => !STOPWORDS.has(p)) }]);
  if (!want.length || start >= said.length || STOPWORDS.has(said[start]) || concept(stem(said[start])) !== want[0].token) return -1;
  let j = start + 1;
  for (const { token, gap } of want.slice(1)) {
    const from = j;
    while (j < said.length && STOPWORDS.has(said[j])) j++;
    if (j >= said.length || concept(stem(said[j])) !== token || (gap && j === from)) return -1;
    j++;
  }
  return j;
}

/** True when an -ed verb at verbIdx is a live passive causative request ("get my code reviewed", "can it be deployed"), not past tense. */
function isPassiveCausative(rawWords: string[], toks: string[], verbIdx: number, verbStem: string, wantSet: Set<string>): boolean {
  if (verbIdx === 0) return false;
  const prev = rawWords[verbIdx - 1];
  if (PAST_OR_STATE_AUX.has(prev)) return false;
  const needToBe = prev === 'be' && verbIdx >= 2 && rawWords[verbIdx - 2] === 'to';
  const needModalBe = prev === 'be' && !needToBe;
  const isGetPassive = prev === 'get' || prev === 'gets';
  const objEnd = needToBe ? verbIdx - 2 : (needModalBe || isGetPassive) ? verbIdx - 1 : verbIdx;
  if (objEnd < 2) return false;
  if ((needModalBe || needToBe) && (rawWords[objEnd - 1] === 'not' || rawWords[objEnd - 1] === 'never')) return false;
  for (let k = objEnd - 1; k >= 0; k--) {
    const w = rawWords[k];
    if (PASSIVE_SCAN_STOP.has(w)) return false;
    const isWouldLike = (!needModalBe && !isGetPassive)
      && w === 'like' && k > 0 && (rawWords[k - 1] === 'would' || rawWords[k - 1].endsWith("'d"));
    const isMakeSure = isGetPassive && ((w === 'sure' && k > 0 && rawWords[k - 1] === 'make') || w === 'ensure');
    const isGov = isGetPassive ? isMakeSure
      : needToBe ? (PASSIVE_TO_BE_GOV.has(w) || isWouldLike)
      : needModalBe ? MODAL_BE_GOV.has(w)
      : (PASSIVE_CAUSATIVE_GOV.has(w) || isWouldLike);
    if (!isGov) continue;
    const spanLen = objEnd - k - 1;
    if (spanLen < 1 || spanLen > 5) return false;
    let hasWantObj = false;
    let hasPronObj = false;
    let hasDetNounObj = false;
    const startsWithDet = PASSIVE_DET.has(rawWords[k + 1]);
    for (let m = k + 1; m < objEnd; m++) {
      const mw = rawWords[m];
      if (PASSIVE_SUBJECT_PRONOUNS.has(mw)) return false;
      if (toks[m] !== verbStem && wantSet.has(toks[m])) hasWantObj = true;
      else if (PASSIVE_OBJ_PRONOUNS.has(mw)) hasPronObj = true;
      else if (startsWithDet && m > k + 1 && !STOPWORDS.has(mw) && !PASSIVE_DET.has(mw) && !mw.endsWith('ly') && !PASSIVE_ADVERBS.has(mw)) hasDetNounObj = true;
    }
    if (!hasWantObj && !hasPronObj && !hasDetNounObj) return false;
    if (!hasWantObj && verbIdx + 1 < rawWords.length
      && toks[verbIdx + 1] !== verbStem && wantSet.has(toks[verbIdx + 1])
      && !PASSIVE_PREP.has(rawWords[verbIdx + 1])) return false;
    const negCheckIdx = (isWouldLike || (isMakeSure && w === 'sure')) ? k - 1 : k;
    if (negCheckIdx > 0 && NEGATION_BEFORE_PHRASE.has(rawWords[negCheckIdx - 1])) return false;
    for (let m = k + 1; m < verbIdx; m++) {
      if (NEGATION_BEFORE_PHRASE.has(rawWords[m])) return false;
    }
    return true;
  }
  return false;
}

/** True when a single clause or segment holds a trigger match that does not rely on past-tense verb forms (#4990). */
function holdsLiveTriggerMatch(text: string, trigger: string, want: string[], lead: string[], threshold: number): boolean {
  const rawWords = words(text);
  if (!rawWords.length) return false;
  const toks = rawWords.map(w => concept(stem(w)));
  const tw = words(trigger);
  const firstTrigger = tw[0] ?? '';
  const stopwordLed = STOPWORDS.has(firstTrigger);
  if (want.length <= 1) {
    for (let p = 0; p <= toks.length - lead.length; p++) {
      if (lead.every((w, k) => toks[p + k] === w)
        && tw.every((w, k) => !isPastEd(rawWords[p + k], w))
        && (!stopwordLed || rawWords[p] === firstTrigger)) return true;
    }
    return false;
  }
  const wantSet = new Set(want);
  const isNoun = nounPhrase(trigger);
  const leadVerbStem = !stopwordLed && !isNoun && firstTrigger ? concept(stem(firstTrigger)) : '';
  const baseForToken = new Map<string, string>();
  for (const w of tw) {
    if (!STOPWORDS.has(w)) baseForToken.set(concept(stem(w)), w);
  }
  const pastOfLead = stopwordLed ? STOPWORD_PAST[firstTrigger] : undefined;
  for (let i = 0; i < toks.length; i++) {
    if (!wantSet.has(toks[i])) continue;
    if (stopwordLed) {
      let governedByPast = false;
      for (let k = Math.max(0, i - 3); k < i; k++) {
        const w = rawWords[k];
        if (w === firstTrigger || (firstTrigger === 'make' && w === 'get')) { governedByPast = false; continue; }
        if (w === pastOfLead || (firstTrigger === 'make' && w === 'got')) governedByPast = true;
      }
      if (governedByPast) continue;
    }
    const end = Math.min(toks.length, i + EVERYDAY_SPAN);
    const liveShared: string[] = [];
    for (const tok of want) {
      const base = baseForToken.get(tok) ?? tok;
      let hasLive = false;
      for (let j = i; j < end; j++) {
        if (toks[j] !== tok) continue;
        if (!isPastEd(rawWords[j], base)
          || (!stopwordLed && (isNoun || tok === leadVerbStem) && isPassiveCausative(rawWords, toks, j, tok, wantSet))) {
          hasLive = true;
          break;
        }
      }
      if (hasLive) liveShared.push(tok);
    }
    if (!liveShared.length) continue;
    if (liveShared.length < want.length && !liveShared.some(w => w !== 'bug' && SPECIFIC_WORD.test(w))) continue;
    if (Math.round((liveShared.length / want.length) * 100) / 100 >= threshold) return true;
  }
  return false;
}

/** True when a clause holds a trigger's literal base-form phrase outside negation, past narrative, or declarative subject framing. */
function hasLiteralBasePhrase(window: string, trigger: string): boolean {
  const tw = words(trigger);
  const lead = tokens(trigger);
  if (!tw.length) return false;
  return window.split(CLAUSE_BREAK).some(raw => {
    const clause = lowered(raw).trim();
    if (!clause) return false;
    return clause.split(/,\s+/).some(seg => {
      const main = seg.split(SUBORDINATE_BREAK)[0]?.trim() ?? '';
      if (!main) return false;
      const rawWords = words(main);
      const toks = rawWords.map(w => concept(stem(w)));
      for (let p = 0; p <= toks.length - lead.length; p++) {
        if (!lead.every((w, k) => toks[p + k] === w)) continue;
        if (rawWords[p] !== tw[0] || !tw.every((w, k) => !isPastEd(rawWords[p + k], w))) continue;
        if (p > 0 && (NEGATION_BEFORE_PHRASE.has(rawWords[p - 1]) || DECLARATIVE_BEFORE_LEAD.has(rawWords[p - 1]))) continue;
        if (p >= 2 && rawWords[p - 1] === 'to' && PAST_INF_BEFORE_PHRASE.has(rawWords[p - 2])) continue;
        return true;
      }
      return false;
    });
  });
}

function holdsTriggerMatch(text: string, want: string[], lead: string[], threshold: number): boolean {
  const sentSeq = ` ${tokens(text).join(' ')} `;
  if (sentSeq.includes(` ${lead.join(' ')} `)) return true;
  if (want.length <= 1) return false;
  const clauses = text.split(CLAUSE_BREAK).map(tokens).filter(s => s.length > 0);
  const { shared } = bestWindowMatch(clauses, want, EVERYDAY_SPAN);
  if (shared.length < want.length && !shared.some(w => w !== 'bug' && SPECIFIC_WORD.test(w))) return false;
  return Math.round((shared.length / want.length) * 100) / 100 >= threshold;
}

function startsWithCommand(clause: string, trigger: string, lead: string[]): boolean {
  const trimmed = clause.trim().replace(LEAD_IN, '');
  const said = words(trimmed);
  const head = said[0];
  if (!head) return false;
  if (!nounPhrase(trigger)) {
    const firstTrigger = words(trigger)[0];
    const assigned = /^(?:you're|you\s+are)\s+(?:(?:now|currently)\s+)?([a-z]+ing)\b/i.exec(trimmed);
    if (assigned && firstTrigger && !STOPWORDS.has(firstTrigger)
      && concept(stem(assigned[1])) === concept(stem(firstTrigger))) return true;
    if (head !== firstTrigger && /(?:ing|ed|s)$/.test(head) && !/ss$/.test(head)) return false;
    if (lead.every((w, k) => said[k] !== undefined && concept(stem(said[k])) === w)) return true;
    if (holdsWordsAtStart(said, trigger) > 0) return true;
    if (head === firstTrigger && STOPWORDS.has(firstTrigger)) {
      const firstContent = contentTokens(trigger)[0];
      if (!firstContent) return false;
      let idx = 1;
      while (idx < said.length && STOPWORDS.has(said[idx])) idx++;
      for (let mods = 0; idx < said.length && mods <= 2; idx++, mods++) {
        if (STOPWORDS.has(said[idx])) break;
        if (concept(stem(said[idx])) === firstContent) return true;
      }
    }
    return false;
  }
  return lead.every((w, k) => said[k] !== undefined && concept(stem(said[k])) === w)
    && (said.length === lead.length || OBJECT_WORDS.has(said[lead.length]));
}

function asksForWork(window: string, trigger: string, threshold = ROUTE_THRESHOLD): boolean {
  const want = contentTokens(trigger);
  const wantSet = new Set(want);
  const lead = tokens(trigger);
  const stopwordLed = leadingStopword(trigger);
  const isBareShorthand = (seg: string) => {
    if (stopwordLed) return false;
    const rw = words(seg);
    return rw.length > 0 && rw.every(w => wantSet.has(concept(stem(w))) || THANKS.has(w));
  };
  const isNounTrigger = nounPhrase(trigger);
  const checkCoordinated = (text: string, inSubordinate: boolean): boolean => {
    if (PAST_NARRATIVE_FRAME.test(text)) return false;
    return text.split(/\s+and\s+/).slice(1).some(part =>
      holdsLiveTriggerMatch(part, trigger, want, lead, threshold)
      && (inSubordinate
        ? (COORD_ASK_CUE.test(part) || (!isNounTrigger && startsWithCommand(part, trigger, lead)))
        : (ASK_CUE.test(part) || startsWithCommand(part, trigger, lead))));
  };
  const asksInSegment = (seg: string, adjacentPlease: boolean): boolean => {
    const subParts = seg.split(SUBORDINATE_BREAK).map(s => s.trim());
    if (subParts.length > 1) {
      const mainPart = subParts[0];
      if (mainPart && holdsLiveTriggerMatch(mainPart, trigger, want, lead, threshold)) {
        if (isBareShorthand(mainPart)) return true;
        if (ASK_CUE.test(mainPart) || adjacentPlease) return true;
        if (startsWithCommand(mainPart, trigger, lead)) return true;
        return checkCoordinated(mainPart, false);
      }
      return subParts.slice(1).some(p => !!p && checkCoordinated(p, true));
    }
    if (isBareShorthand(seg)) return true;
    if (ASK_CUE.test(seg) || adjacentPlease) return true;
    if (startsWithCommand(seg, trigger, lead)) return true;
    return checkCoordinated(seg, false);
  };
  return window.split(CLAUSE_BREAK).some(raw => {
    const clause = lowered(raw).trim();
    if (!clause || !holdsLiveTriggerMatch(clause, trigger, want, lead, threshold)) return false;
    const segs = clause.split(/,\s+/).map(s => s.trim()).filter(Boolean);
    if (segs.length > 1) {
      let anySegMatched = false;
      for (let i = 0; i < segs.length; i++) {
        if (!holdsLiveTriggerMatch(segs[i], trigger, want, lead, threshold)) continue;
        anySegMatched = true;
        const adjPlease = (i > 0 && ADJACENT_PLEASE.test(segs[i - 1]))
          || (i + 1 < segs.length && ADJACENT_PLEASE.test(segs[i + 1]));
        if (asksInSegment(segs[i], adjPlease)) return true;
      }
      if (anySegMatched) return false;
    }
    return asksInSegment(clause, false);
  });
}

/**
 * A prompt that already names a command is never routed: `/` on both hosts, and Codex's `$skill` mention there. Nor is a message
 * another agent or session sent (promptKind): it reports work, and asks the person's session for nothing. Another installed
 * skill's trigger that claims bug reports (claimsBugReports) routes nothing. A report of a defect is not a request to find bugs, so /review is not named for it unless it holds one of its triggers'
 * words in order and never asks for a fix (holdsWords: "review my PR, the login page is broken") (GSTA-759: three long reports
 * went to a testing skill). Any
 * other prompt goes to the skills whose triggers reach the threshold. All of this reads the prompt's prose, never its Markdown
 * code (splitCode), except that an exception name in code reports a bug.
 */
export function routePrompt(prompt: string, skills: InstalledSkill[], threshold = ROUTE_THRESHOLD, host: HookHost = 'claude'): RouteDecision {
  const unwrapped = stripSystemWrappers(prompt);
  const trimmed = unwrapped.trim();
  if (!trimmed) return { route: null, reason: 'empty', candidates: [] };
  if (trimmed.startsWith('/')) return { route: null, reason: 'slash-command', candidates: [] };
  if (host === 'codex' && trimmed.startsWith('$')) return { route: null, reason: 'skill-mention', candidates: [] };
  if (promptKind(trimmed) !== 'typed') return { route: null, reason: 'agent-message', candidates: [] };
  const routed = skills.filter(isRouted).map(s => isGstackSkill(s) ? s : { ...s, triggers: s.triggers.filter(t => !claimsBugReports(t)) });
  const parts = requestParts(unwrapped);
  const candidates = scoreRequest(parts, routed);
  const window = promptWindow(parts.prose);
  const userAsksFix = words(window.replace(DESCRIPTIVE_FIX, ' ')).some(w => FIX_WORD.test(w));
  const asks = () => !userAsksFix
    && routed.some(s => isGstackSkill(s) && baseName(s.name) === 'review' && s.triggers.some(t => holdsWords(window, t)));
  const defect = reportSigns(parts.request, parts).defect || (userAsksFix && reportSigns(unwrapped).defect);
  const findsOnly = (c: RouteCandidate) => !asks() && defect && c.gstack && baseName(c.skill) === 'review';
  const reported = bugReport(parts.request);
  const longPrompt = parts.prose.length > PROMPT_HEAD_CHARS;
  const rawClauses = window.split(CLAUSE_BREAK).map(raw => lowered(raw).trim()).filter(Boolean);
  const clauses = rawClauses.map(tokens).filter(s => s.length > 0);
  const sentenceSeq = ` ${window.split(SENTENCE_BREAK).map(tokens).filter(s => s.length > 0).map(s => s.join(' ')).join(' \0 ')} `;
  const promptSet = new Set(contentTokens(window));
  const isBugMatch = (trigger: string) => reported && contentTokens(trigger).includes('bug') && promptSet.has('bug');
  const outOfOrder = (trigger: string) => {
    const content = contentTokens(trigger);
    if (content.length < 2 || isBugMatch(trigger)) return false;
    if (sentenceSeq.includes(` ${tokens(trigger).join(' ')} `)) return false;
    return !bestWindowMatch(clauses, content, EVERYDAY_SPAN).ordered;
  };
  const missingLeadingStopword = (trigger: string) =>
    !isBugMatch(trigger) && leadingStopword(trigger) && !hasLiteralBasePhrase(window, trigger);
  const hasPastTenseOnlyMatch = (trigger: string) => {
    if (isBugMatch(trigger)) return false;
    const want = contentTokens(trigger);
    const lead = tokens(trigger);
    return !rawClauses.some(c => holdsLiveTriggerMatch(c, trigger, want, lead, threshold));
  };
  const hasInflectedOnlyVerb = (trigger: string) => {
    if (nounPhrase(trigger) || isBugMatch(trigger) || leadingStopword(trigger)) return false;
    const first = words(trigger)[0];
    if (!first) return false;
    const verbStem = concept(stem(first));
    const want = contentTokens(trigger);
    if (!want.includes(verbStem)) return false;
    const lead = tokens(trigger);
    const matching = rawClauses.filter(c => holdsTriggerMatch(c, want, lead, threshold));
    if (!matching.length) return false;
    return matching.every(c => !words(c).some(w => concept(stem(w)) === verbStem && !isInflectedVerb(w, first)));
  };
  const mentionOnly = (trigger: string) =>
    (nounPhrase(trigger) || outOfOrder(trigger) || (longPrompt && !isBugMatch(trigger))
      || missingLeadingStopword(trigger) || hasPastTenseOnlyMatch(trigger) || hasInflectedOnlyVerb(trigger))
    && !asksForWork(window, trigger, threshold);
  const nonTestTwin = (c: RouteCandidate) =>
    c.gstack && baseName(c.skill) === 'digital-twin' && !/\b(?:tests?|testing|e2e|end[- ]to[- ]end|twins?|fakes?|verify|verifying)\b/i.test(window);
  const mentioned = candidates.filter(c => c.score >= threshold && !findsOnly(c) && !nonTestTwin(c) && mentionOnly(c.trigger));
  const rescored = (s: InstalledSkill) => mentioned.some(c => c.skill === s.name && c.file === s.file) ? { ...s, triggers: s.triggers.filter(t => !mentionOnly(t)) } : s;
  const asked = mentioned.length ? scoreRequest(parts, routed.map(rescored)) : candidates;
  const routes = asked.filter((c, i) => c.score >= threshold && !findsOnly(c) && !nonTestTwin(c) && asked.findIndex(o => o.skill === c.skill) === i)
    .slice(0, MAX_ROUTES);
  if (routes.length) return { route: routes[0], routes, candidates };
  return { route: null, reason: mentioned.length ? 'mention' : 'below-threshold', candidates };
}

export type HintVariant = 'name' | 'step' | 'contract';
export const HINT_VARIANTS: HintVariant[] = ['name', 'step', 'contract'];
/** The default line (d6 pilot); GSTACK_SKILL_ROUTE_HINT selects another variant for the pilot. */
export const DEFAULT_HINT_VARIANT: HintVariant = 'name';

export function hintVariant(env: NodeJS.ProcessEnv = process.env): HintVariant {
  const v = (env.GSTACK_SKILL_ROUTE_HINT || '').trim().toLowerCase();
  return (HINT_VARIANTS as string[]).includes(v) ? v as HintVariant : DEFAULT_HINT_VARIANT;
}

/** The one additionalContext line: its source, its off switch, the skill (or two), and the ask to say gstack routed it. */
export function hintLine(route: RouteCandidate, extra = '', also?: RouteCandidate, host: HookHost = 'claude'): string {
  if (host === 'codex') return codexHintLine(route, extra, also);
  const s = `/${route.skill}`;
  const matched = (r: RouteCandidate) => `the installed /${r.skill} trigger "${r.trigger.replace(/["\s]+/g, ' ').trim()}"`;
  const head = `gstack skill routing (UserPromptSubmit hook; matched ${matched(route)}${also ? ` and ${matched(also)}` : ''}; off: gstack-config set skill_routing off): `;
  const ask = also
    ? `this request fits ${s} or /${also.skill}. Run the one that fits better with the Skill tool before you start (${s} if both fit), and tell the user in one sentence which skill gstack routed this to.`
    : `this request fits ${s}. Run ${s} with the Skill tool before you start, and tell the user in one sentence that gstack routed this to ${s}.`;
  return head + ask + (extra.trim() ? ` ${extra.replace(/\s+/g, ' ').trim()}` : '');
}

/** hintLine's Codex wording: skills by their Codex names (gstack-review), read and followed rather than run with the Skill tool. */
function codexHintLine(route: RouteCandidate, extra: string, also?: RouteCandidate): string {
  const matched = (r: RouteCandidate) => `the installed ${r.skill} trigger "${r.trigger.replace(/["\s]+/g, ' ').trim()}"`;
  const head = `gstack skill routing (UserPromptSubmit hook; matched ${matched(route)}${also ? ` and ${matched(also)}` : ''}; off: gstack-config set skill_routing off): `;
  const ask = also
    ? `this request fits the ${route.skill} or ${also.skill} skill. Read and follow the one that fits better before you start (${route.skill} if both fit), and tell the user in one sentence which skill gstack routed this to.`
    : `this request fits the ${route.skill} skill. Read and follow the ${route.skill} skill before you start, and tell the user in one sentence that gstack routed this to ${route.skill}.`;
  return head + ask + (extra.trim() ? ` ${extra.replace(/\s+/g, ' ').trim()}` : '');
}

/** First sentence under a skill body's first "Step 1", "Phase 1" or "How to work" heading, plain text, at most 200 chars; '' without one. */
export function firstStep(skillMd: string): string {
  const m = /^#{2,3}\s+(?:Step\s*0*1\b|Phase\s*0*1\b|How to work\b).*$/im.exec(skillMd);
  if (!m) return '';
  const para = skillMd.slice(m.index + m[0].length).split(/\n\s*\n/).map(p => p.trim())
    .find(p => p && !p.startsWith('```') && !p.startsWith('#'));
  if (!para) return '';
  const plain = para.replace(/[*_`]/g, '').replace(/\s+/g, ' ');
  const sentence = (/^.*?[.!?](?=\s|$)/.exec(plain)?.[0] ?? plain).trim();
  return sentence.length > 200 ? `${sentence.slice(0, 197).replace(/\s+\S*$/, '')}...` : sentence;
}

export interface BoundedStdin { text: string; overCap: boolean }

/** A hook payload: returns at EOF, at the first complete JSON value, at the deadline, or as soon as it passes capBytes. */
export function readStdinBounded(capBytes: number, ms: number, stream: NodeJS.ReadStream = process.stdin): Promise<BoundedStdin> {
  return new Promise((resolve) => {
    let buf = '';
    let bytes = 0;
    let settled = false;
    const done = (overCap: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      stream.removeAllListeners('data');
      try { stream.destroy(); } catch { /* already closed */ }
      resolve({ text: overCap ? '' : buf, overCap });
    };
    const timer = setTimeout(() => done(false), ms);
    stream.on('data', (chunk: Buffer | string) => {
      const b = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
      bytes += b.length;
      if (bytes > capBytes) { done(true); return; }
      buf += b.toString('utf8');
      try { JSON.parse(buf); done(false); } catch { /* keep reading */ }
    });
    stream.on('end', () => done(false));
    stream.on('error', () => done(false));
  });
}

export type TraceHook = 'skill-route' | 'skill-contract' | 'ceo-review-gate';

export function traceLogPath(hook: TraceHook, env: NodeJS.ProcessEnv = process.env): string {
  return path.join(resolveStateRoot(env), 'hooks', `${hook}.log`);
}

const traceValue = (v: string | number | boolean) => {
  const s = String(v).replace(/[\r\n\t]+/g, ' ');
  return /[\s"=]/.test(s) ? JSON.stringify(s) : s;
};

/**
 * Append one trace line to $GSTACK_STATE_ROOT/hooks/<hook>.log (rotated to .log.1 past 1 MiB). A failure also
 * bumps the session's count in <hook>.failures.json and the line carries `failures=<n>`. Never throws, never
 * writes stderr, never logs prompt text.
 */
export function appendHookTrace(hook: TraceHook, sessionId: string, fields: Record<string, string | number | boolean>,
  failed = false, env: NodeJS.ProcessEnv = process.env): void {
  try {
    const log = traceLogPath(hook, env);
    const dir = path.dirname(log);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const sid = sessionId.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 64) || 'unknown';
    const parts = [`session=${sid}`, ...Object.entries(fields).map(([k, v]) => `${k}=${traceValue(v)}`)];
    if (failed) {
      const counter = path.join(dir, `${hook}.failures.json`);
      let sessions: Record<string, number> = {};
      try {
        const parsed = JSON.parse(fs.readFileSync(counter, 'utf8'));
        if (parsed && typeof parsed.sessions === 'object' && parsed.sessions) sessions = parsed.sessions;
      } catch { /* first failure, or a corrupt counter that starts over */ }
      const n = (Number(sessions[sid]) || 0) + 1;
      delete sessions[sid];
      sessions[sid] = n;
      const kept = Object.fromEntries(Object.entries(sessions).slice(-FAILURE_SESSIONS_KEPT));
      atomicWriteSync(counter, `${JSON.stringify({ sessions: kept })}\n`, { mode: 0o600 });
      parts.push(`failures=${n}`);
    }
    try {
      if (fs.statSync(log).size > TRACE_MAX_BYTES) fs.renameSync(log, `${log}.1`);
    } catch { /* no log yet */ }
    fs.appendFileSync(log, `${new Date().toISOString()} ${parts.join(' ')}\n`, { mode: 0o600 });
  } catch {
    // tracing is best-effort; a hook never fails because its log did
  }
}
