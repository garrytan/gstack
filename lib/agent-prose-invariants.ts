/**
 * Deterministic detection of unbacked mechanical prose-only invariants (W102)
 * for bin/gstack-prose-bill.
 *
 * Clean-room MIT implementation inspired by itsthecsguy/ratchet W102.
 * Zero third-party npm dependencies, zero network calls, strictly read-only.
 *
 * Design contract:
 * - Flags only concrete, machine-checkable invariants (exact commands, flags,
 *   env vars, file/path restrictions, numeric technical thresholds, or literal
 *   format/schema markers) that lack a verified backing hook, test, lint rule,
 *   or CI check in the repository.
 * - Strictly exempts judgment, taste, style, design-aesthetic, and interactive
 *   agent workflow prose.
 * - Maps hits in generated SKILL.md files back to their source .tmpl template.
 * - Advisory detection + issue-filing workflow only (never auto-compiles rules).
 */
import type { BloatFinding, ScannedDoc } from "./agent-prose-bill-checks";
import {
  candidateTemplatePaths,
  extractProseUnits,
  maskCodeAndQuotes,
  resolveTemplateSource,
  splitClauses,
  stripEmphasisOutsideCode,
  type ProseUnit,
  type TemplateAttribution,
} from "./agent-prose-invariants-extract";
import {
  buildBackingIndex,
  escapeRegex,
  extractCitedEnforcementPaths,
  findBackingEvidence,
  type BackingEntry,
  type BackingIndex,
  type BackingLookupOptions,
  type BackingSourceKind,
} from "./agent-prose-invariants-backing";

export { buildBackingIndex, findBackingEvidence };
export type { BackingEntry, BackingIndex, BackingLookupOptions, BackingSourceKind };

export type InvariantCategory =
  | "command-ban"
  | "file-path"
  | "flag-or-env"
  | "threshold"
  | "format-schema";

export type EnforcementMechanism =
  | "pre-tool-hook"
  | "unit-test-ratchet"
  | "ci-check"
  | "lint-rule";

export { extractProseUnits, resolveTemplateSource, type ProseUnit, type TemplateAttribution };

export interface CandidateInvariant {
  category: InvariantCategory;
  polarity: "ban" | "require";
  clause: string;
  tokens: string[];
  companionTokens?: string[];
  mechanism: EnforcementMechanism;
  line: number;
  endLine: number;
}

export type InvariantScanOptions = BackingLookupOptions;

const CODE_FILE_EXT_RE =
  /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs|py|rb|go|rs|java|kt|swift|sh|bash|zsh|ps1|md|mdx|tmpl|json|yaml|yml|toml|env|lock|sql|css|html|svg)\b/i;

const PLACEHOLDER_TOKEN_RE =
  /(?:^|[\s/])(?:foo|bar|baz|example|sample|demo|file\d+|dir\d+|path\/to\b|your[-_]|my[-_]|<[^>]+>|\[[^\]]+\]|\.\.\.|…)/i;

const STATUS_ENUM_RE =
  /^(?:OK|PASS|FAIL|FAILED|WARN|WARNING|ERROR|INFO|CRITICAL|HIGH|MEDIUM|LOW|READY|STOP|DONE|SKIP|SKIPPED|NONE|NULL|TRUE|FALSE|YES|NO|A|B|C|D|N\/A|UNKNOWN|CONFIRMED|MERGED|PENDING|BLOCKED|NEVER|ALWAYS|NO_VERSION|LOCAL_SYNC_OK|PREREG_INCOMPLETE|EVAL_[A-Z0-9_]+|FREEZE_[A-Z0-9_]+|NEEDS_[A-Z0-9_]+|ASIDE_[A-Z0-9_]+|SKILL_[A-Z0-9_]+|IMPECCABLE_[A-Z0-9_]+|DESIGN_DETECT_[A-Z0-9_]+|CI_AUDIT_[A-Z0-9_]+|UPGRADE_[A-Z0-9_]+|GSTACK_STEP_OK|CODE_SCOPE|SESSION_ID|SESSION_KIND|BASE_SHA|PR_HEAD|VERDICT|RUNAWAY|SWEEP)$/;

const KNOWN_CLI_CMD_RE =
  /^(?:git|bun|npm|pnpm|yarn|npx|bunx|gh|rm|mv|cp|chmod|chown|sudo|pkill|kill|killall|curl|wget|ssh|scp|rsync|docker|kubectl|helm|terraform|fly|wrangler|vercel|heroku|psql|mysql|sqlite3|redis-cli|mongo|mongosh|make|cargo|go|python|python3|pip|uv|pytest|jest|vitest|eslint|biome|tsc|date|sed|awk|find|xargs|bash|sh|zsh|eval|exec|nohup|env|printenv|export|stash\s+apply|\$B|aside|claude|codex|gstack-[a-z0-9-]+|\.\/setup|bin\/[a-z0-9._/-]+|mcp__[a-z0-9_*.-]+)(?:\s|$|\*)/i;

const PROHIBITION_RE =
  /(?:^|[\s(—–:;,.])(never|do\s+not|don['’]t|must\s+not|must\s+never|shall\s+not|forbid(?:s|den)?|prohibit(?:s|ed)?|disallow(?:s)?|ban(?:s|ned)?)(?=\s|$|[,:;—–)])/i;

const MANDATE_RE =
  /\b(must(?:\s+always)?|always|shall|required\s+to|every\s+[a-z0-9_./-]+\s+(?:must|shall|starts?\s+with|ends?\s+with|uses?|goes?\s+through|passes?|includes?|defines?))\b/i;

const THRESHOLD_OP_RE =
  /(?:<=|>=|<\s*\d|>\s*\d|\b(?:at\s+most|at\s+least|no\s+more\s+than|no\s+fewer\s+than|must\s+not\s+exceed|must\s+stay\s+(?:at\s+or\s+)?(?:under|below|within)|capped\s+at|max(?:imum)?(?:\s+of)?|limit(?:ed)?\s+to|strictly\s+(?:under|below)|under|below|within)\s+(?:\d|__CODE_\d+__))/i;

const CLAUSE_TRIGGER_RE = new RegExp(
  `(?:${PROHIBITION_RE.source})|(?:${MANDATE_RE.source})|(?:${THRESHOLD_OP_RE.source})`,
  "i",
);

const FORMAT_IMPERATIVE_RE = /^(?:commit|prefix|format|start|tag)\b/i;

const TECH_UNIT_RE =
  /\b(\d[\d_,]*(?:\.\d+)?)\s*(?:bytes?|B\b|KB|KiB|MB|MiB|lines?|LOC\b|chars?|characters?|tokens?|ms\b|milliseconds?|seconds?|secs?\b|retries?|attempts?|depth|columns?|cols?\b)|\bexit(?:\s+code)?\s+(?:must\s+be\s+|is\s+|of\s+|with\s+)?([0-9]+)\b|\b(?:at\s+most|no\s+more\s+than|capped\s+at|max(?:imum)?)\s+__CODE_(\d+)__\s+(?:files?|searches?|lines?|bytes?|tokens?|calls?|retries?|attempts?|requests?)/i;

const TECH_ARTIFACT_RE =
  /\b(?:file|files|module|modules|function|functions|fn|skill|skills|prompt|prompts|bundle|payload|response|timeout|subprocess|command|commands|cli|script|scripts|config|test|tests|diff|log|logs|buffer|cache|header|headers|body|title|pr\b|prs\b|json|stdout|stderr|shebang|template|templates|fixture|fixtures|hook|hooks|manifest|catalog|output|package|binary|binaries|commit|commits|branch|branches|env|argv|directory|folder|path|route|routes|endpoint|server|table|schema|anchor|trailer|marker|sentinel|exit\s+code|CREW\.md|AGENTS\.md|CLAUDE\.md|SKILL\.md)\b/i;

const EDITORIAL_THRESHOLD_RE =
  /\b(?:quick\s+wins?|highest-impact|sentences?|paragraphs?|words?\s+of\s+prose|minutes?\s+each|hours?\s+of\s+work|human[-\s]team|top\s+\d+|days?\s+window|default\s+to\s+\d+\s+days?|\d+-\d+\s+(?:highest|items|fixes|bullets|things|takeaways|options|examples))\b/i;

const DESCRIPTIVE_PASSIVE_RE =
  /\b(?:is|are|was|were|be|been)\s+never\s+(?:[a-z]+(?:ed|en|t)|read|run|put|set|cut|hit|let|split|spread|kept|built|found|held|paid|made|seen|shown|drawn|known|grown)\b/i;

const DESCRIPTIVE_NEGATION_RE =
  /\b(?:does|do|did|will|would|can)\s+not\s+(?:work|persist|appear|prove|exist|apply|match|support|satisfy|authorize|guarantee|require|need|depend|affect|change|modify|write|touch|mutate|read|include|contain|count|block|fail|cover|prevent|mean|imply|invalidate|establish|resolve|overrun|evaluate)\b/i;

const DESCRIPTIVE_THIRD_PERSON_NEVER_RE =
  /\bnever\s+(?:moves|prints|runs|ran|skips|grants|asks|approves|blocks|fails|retries|reruns|overwrites|persists|changes|auto-merges|rotates|exits|returns|tracks|counts|accepts|sends|deletes|leaves|breaks|started|binds|touches|writes|modifies|prompts)\b/i;

const ACTOR_SUBJECT_RE =
  /\b(?:a\s+branch|branches|a\s+pr|prs|a\s+skill|skills|a\s+test|tests|a\s+hook|hooks|a\s+commit|commits|a\s+contributor|an?\s+agent|a\s+lane|a\s+script|a\s+template|a\s+fixture|callers?)\s+never\s+(?:edits?|writes?|commits?|modifies?|calls?|uses?|runs?|checks?|touches?|merges?|pushes?|dispatches?|imports?|hardcodes?)\b/i;

const PURPOSE_OR_CONDITION_NEVER_RE =
  /\b(?:so\s+(?:that\s+)?[a-z0-9_'`-]+(?:\s+[a-z0-9_'`-]+){0,6}\s+never\b|whose\s+[^,;]{0,35}\bnever\b|means\s+[^,;]{0,45}\bnever\b|\bor\s+never\s+prints?\b|\bif\s+[^,;]{0,45}\b(?:never|disallowed)\b|→\s*(?:CRITICAL|WARN|ALERT|ERROR))/i;

const JUDGMENT_OR_WORKFLOW_VERB_RE =
  /\b(?:never|do\s+not|don['’]t|must\s+not|must\s+never|always|must)\s+(?:ever\s+)?(?:claim|guess|fabricate|assume|editorialize|summarize|confuse|blame|rationalize|argue|invent\s+restrictions|over-?engineer|chase|apologize|praise|flatter|ask\s+(?:the\s+user|him|her|before)|askuserquestion|confirm\s+before|wait\s+for\s+approval|auto-?decide|read\s+(?:its|the|that)\s+section|work\s+from\s+memory|fall\s+through|offer\s+a|suggest|tell\s+(?:the\s+user|them|him|her)|say\s+__QUOTE_\d+__|report\s+(?:to|it\s+as)|end\s+a\s+turn|merge\s+again|double-?count|double-?store|redistribute|silently\s+skip|compare\s+against|treat\s+__CODE_\d+__|retry\s+to\s+make\s+room|retry\s+blindly|switch,\s+reset|float\s+headings|be\s+(?:concise|clear|direct|brief|polite|honest|helpful|clean|simple|tasteful|readable|professional|neutral)|write\s+(?:concisely|clearly|directly|eli5|eli10|plain\s+english)|keep\s+(?:it\s+simple|diffs?\s+small|code\s+clean|commits?\s+focused|functions?\s+readable)|skip\s+(?:greetings|pleasantries))\b/i;

const TASTE_PROSE_RE =
  /\b(?:concise|concisely|plain\s+english|eli5|eli10|conversational|pleasantries|greetings|well-?named|clean\s+code|small\s+focused|focused\s+diffs?|single\s+logical\s+change|bisect\s+commits?|over-?engineer\w*|unneeded\s+(?:complexity|abstractions?)|keep\s+it\s+simple|visual\s+hierarchy|float\s+headings?|visually\s+closer|first\s+impression|idiomatic|tasteful|delightful|trade-?offs?|maintainable|editorializ\w*|promotional|too\s+promotional|more\s+neutral|lazy\s+claim|concrete\s+named\s+harm|without\s+evidence|from\s+memory|user\s+challenges?|to\s+get\s+green|to\s+make\s+it\s+pass|to\s+manufacture\s+a\s+pass|never\s+weaken)\b/i;

const SOFT_ADVISORY_RE =
  /\b(?:prefer|consider|ideally|when\s+possible|if\s+possible|try\s+to|aim\s+to|strive\s+to|generally|typically|usually|recommended\s+to)\b/i;

const FILE_ACTION_RE =
  /\b(?:edit|edits|editing|hand-?edit\w*|modify|modifies|modifying|write|writes|writing|touch|touches|commit|commits|committing|stage|staging|copy|copies|copying|delete|deletes|remove|removes|resolve\s+conflicts?\s+on|hand-?roll\w*|overwrite|overwrites|dispatch\s+on|go\s+into|goes\s+into|live\s+in|lives\s+in|put|place|save|store|import|imports|resolve\s+[a-z0-9_'-]+\s+root\s+by\s+hand)\b/i;

const COMMAND_ACTION_RE =
  /\b(?:run|runs|running|type|typing|use|uses|using|call|calls|calling|invoke|invokes|invoking|issue|issues|issuing|execute|executes|executing|pass|passes|passing|spawn|spawns|shell|pkill|force-?push|hardcode|check|checks|bypass|from)\b/i;

const FORMAT_ACTION_RE =
  /\b(?:start\s+with|starts\s+with|begin\s+with|begins\s+with|end\s+with|ends\s+with|match|matches|include|includes|contain|contains|emit|emits|carry|carries|have\s+a|be\s+valid|be\s+4-digit|use\s+iso-8601|shebang|trailer|anchor|sentinel|schema)\b/i;

const CHAT_OUTPUT_RE =
  /\b(?:tell\s+(?:the\s+)?user|say\s+__QUOTE|send\s+__QUOTE|stop\s+with\s*:|ask\s+(?:the\s+)?user|print\s+__QUOTE|prompt\s+(?:the\s+)?user|reply\s+with)\b/i;


function isLikelyCommandToken(tok: string): boolean {
  const s = tok.trim();
  if (!s || s.length < 2 || s.length > 100 || STATUS_ENUM_RE.test(s) || PLACEHOLDER_TOKEN_RE.test(s)) return false;
  if (/^https?:\/\//i.test(s)) return false;
  if (s.startsWith("/") && !s.startsWith("/tmp/") && !s.startsWith("/dev/") && !s.includes(" ")) return false;
  return KNOWN_CLI_CMD_RE.test(s);
}

function isLikelyFilePathToken(tok: string): boolean {
  const s = tok.trim().replace(/^\.\//, "");
  if (!s || s.length < 3 || s.length > 120 || STATUS_ENUM_RE.test(s)) return false;
  if (/^<[a-z0-9_-]+>\.[a-z0-9._-]+\.tmp$/i.test(s)) return true;
  if (PLACEHOLDER_TOKEN_RE.test(s)) return false;
  if (/^https?:\/\//i.test(s) || s.includes(" ")) return false;
  if (s.startsWith("/") && !/^\/(?:etc|usr|var|tmp|dev)\//.test(s)) return false;
  if (s.endsWith("/") && /[a-z0-9_.-]+\/$/i.test(s)) return true;
  if (/^(?:VERSION|Makefile|Dockerfile|Procfile|\.env(?:\.[a-z0-9_-]+)?|\.gitignore|\.npmrc)$/i.test(s)) return true;
  return CODE_FILE_EXT_RE.test(s);
}

function isLikelyFlagOrEnvToken(tok: string): boolean {
  const s = tok.trim();
  if (!s || s.length < 2 || s.length > 80 || STATUS_ENUM_RE.test(s) || PLACEHOLDER_TOKEN_RE.test(s)) return false;
  if (/^--[a-z][a-z0-9-]*(?:=[^\s]+)?$/i.test(s)) return true;
  if (/^-[a-zA-Z](?:\s+[a-z0-9._-]+)?$/.test(s)) return true;
  if (/^(?:[A-Z][A-Z0-9]*_){1,5}[A-Z0-9_*]+(?:=[^\s]+)?$/.test(s)) return true;
  if (/^[a-zA-Z_$][\w$]*\.[a-zA-Z_$][\w$]*(?:\(\))?$/.test(s) && !CODE_FILE_EXT_RE.test(s)) return true;
  return /^[a-zA-Z_$][\w$]*\(\)$/.test(s) || /^[a-zA-Z_$][\w$]*:\s*(?:true|false|\d+)$/.test(s);
}

function isLikelyFormatToken(tok: string): boolean {
  const s = tok.trim();
  if (!s || s.length < 3 || s.length > 100) return false;
  return (
    s.startsWith("#!/") ||
    /^###\s+/.test(s) ||
    /^(?:feat|fix|chore|docs|refactor|test|ci)\([a-z0-9_-]+\):/i.test(s) ||
    /^\[[a-z][a-z0-9 _-]{1,24}\]$/i.test(s) ||
    /^(?:schemaVersion|Co-authored-by|Signed-off-by|TODO:|FIXME:|XXX:)/i.test(s)
  );
}

function extractUnbacktickedTargets(scope: string): {
  commands: string[];
  paths: string[];
  flags: string[];
  formats: string[];
} {
  const commands: string[] = [];
  const paths: string[] = [];
  const flags: string[] = [];
  const formats: string[] = [];

  for (const m of scope.matchAll(
    /\b(git\s+(?:push\s+--force|push\s+-f|reset\s+--hard|add\s+-A|add\s+\.|commit\s+--no-verify|clean\s+-fd)|force-push|rm\s+-rf|pkill|kill\s+-9|gh\s+pr\s+merge|fly\s+deploy|npm\s+publish|bun\s+test|chmod\s+777|drop\s+table|sudo\s+[a-z0-9_-]+)\b/gi,
  )) {
    commands.push(m[1]!.trim());
  }
  for (const m of scope.matchAll(
    /\b((?:[a-zA-Z0-9_.-]+\/){1,5}[a-zA-Z0-9_.*-]+\/?|(?:SKILL\.md|SKILL\.md\.tmpl|CHANGELOG\.md|AGENTS\.md|CLAUDE\.md|VERSION|package\.json|package-lock\.json|bun\.lock|tsconfig\.json|\.env(?:\.local)?))\b/g,
  )) {
    if (isLikelyFilePathToken(m[1]!)) paths.push(m[1]!);
  }
  for (const m of scope.matchAll(/(?:^|\s)(--[a-z][a-z0-9-]*(?:=[^\s,;.)]+)?)/gi)) {
    flags.push(m[1]!);
  }
  if (/\b(?:keys?|secrets?|tokens?|passwords?|credentials?)\s+in\s+argv\b/i.test(scope)) flags.push("secrets-in-argv");
  if (/\bstrict\s+mode\b/i.test(scope)) flags.push("strict: true");
  if (/\b(?:raw\s+)?ansi\s+(?:escape\s+)?codes?\b/i.test(scope)) formats.push("ansi-escape-codes");
  if (/\bco-authored-by\b/i.test(scope)) formats.push("Co-authored-by:");
  if (/\b4-digit\b/i.test(scope) && /\bversion\b/i.test(scope)) formats.push("4-digit-version");

  return { commands, paths, flags, formats };
}

function dedupeTokens(list: string[], caseSensitive: boolean = false): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of list) {
    const trimmed = item.trim();
    const key = caseSensitive ? trimmed : trimmed.toLowerCase();
    if (!trimmed || seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
  }
  return out;
}

/** Collect code tokens appearing inside a scoped substring of masked text. */
function codesInScope(scope: string, codes: string[]): string[] {
  const out: string[] = [];
  for (const m of scope.matchAll(/__CODE_(\d+)__/g)) {
    const val = codes[Number(m[1])];
    if (val !== undefined) out.push(val);
  }
  return out;
}

interface ClauseTokens {
  cmdTokens: string[];
  pathTokens: string[];
  flagTokens: string[];
  formatTokens: string[];
  companionTokens: string[];
  usedPronounFallback: boolean;
}

function extractClauseTokens(
  masked: string,
  activeScope: string,
  codes: string[],
  activeCodes: string[],
  fullSentence: string,
  banMatch: RegExpExecArray | null,
): ClauseTokens {
  const isBan = Boolean(banMatch);
  const cmdTokens: string[] = [];
  const pathTokens: string[] = [];
  const flagTokens: string[] = [];
  const formatTokens: string[] = [];
  const companionTokens: string[] = [];
  let usedPronounFallback = false;

  const hasSchemaContext =
    /\b(?:always|must)\s+include\s+__CODE_\d+__/i.test(activeScope) &&
    /\b(?:object|json|yaml|field|fields|key|keys|schema|payload|array|entry)\b/i.test(fullSentence);

  for (const raw of activeCodes) {
    if (isLikelyCommandToken(raw)) cmdTokens.push(raw.trim());
    else if (isLikelyFormatToken(raw)) formatTokens.push(raw.trim());
    else if (isLikelyFlagOrEnvToken(raw)) flagTokens.push(raw.trim());
    else if (isLikelyFilePathToken(raw)) pathTokens.push(raw.trim());
    else if (hasSchemaContext && /^[a-z][a-z0-9_]{2,40}$/.test(raw.trim())) formatTokens.push(raw.trim());
  }
  for (const raw of codes) {
    const binMatch = /\b(gstack-[a-z0-9-]+)\b/i.exec(raw);
    if (binMatch && !activeCodes.includes(raw)) companionTokens.push(binMatch[1]!);
  }
  const extra = extractUnbacktickedTargets(activeScope);
  cmdTokens.push(...extra.commands);
  pathTokens.push(...extra.paths);
  flagTokens.push(...extra.flags);
  formatTokens.push(...extra.formats);

  // Subject-before-ban fallback: e.g. "`--list` modes must not start..." or "`gstack-install`: never edit"
  if (
    isBan &&
    banMatch &&
    banMatch.index > 0 &&
    cmdTokens.length === 0 &&
    pathTokens.length === 0 &&
    flagTokens.length === 0 &&
    formatTokens.length === 0
  ) {
    const subjectWindow = masked.slice(Math.max(0, banMatch.index - 80), banMatch.index);
    const isConditionalSubject = /(?:^|\b)(?:without|if|when|exit\s+\d)|→|=>/i.test(subjectWindow);
    const subjectCodes = isConditionalSubject ? [] : codesInScope(subjectWindow, codes);
    for (const raw of subjectCodes) {
      const trimmed = raw.trim();
      if (/^--[a-z][a-z0-9-]*$/i.test(trimmed) && /\bmust\s+not\b/i.test(activeScope)) {
        flagTokens.push(trimmed);
      } else if (isLikelyFilePathToken(trimmed) && FILE_ACTION_RE.test(activeScope)) {
        pathTokens.push(trimmed);
      } else if (
        FILE_ACTION_RE.test(activeScope) &&
        /^[a-z0-9][a-z0-9._/-]{3,60}$/i.test(trimmed) &&
        /__CODE_\d+__\s*:\s*$/.test(subjectWindow.trim())
      ) {
        pathTokens.push(trimmed);
      }
    }
  }

  if (
    isBan &&
    cmdTokens.length === 0 &&
    pathTokens.length === 0 &&
    flagTokens.length === 0 &&
    /\b(?:it|them|that\s+file|those\s+files|either\s+file|the\s+generated\s+file)\b/i.test(activeScope)
  ) {
    const sentMasked = maskCodeAndQuotes(stripEmphasisOutsideCode(fullSentence));
    if (FILE_ACTION_RE.test(activeScope)) {
      for (const c of sentMasked.codes) {
        if (isLikelyFilePathToken(c)) {
          pathTokens.push(c.trim());
          usedPronounFallback = true;
        }
      }
    } else if (/\b(?:echo|print|log|write|expose|dump)\b/i.test(activeScope)) {
      for (const c of sentMasked.codes) {
        if (isLikelyFlagOrEnvToken(c)) {
          flagTokens.push(c.trim());
          usedPronounFallback = true;
        }
      }
    }
  }

  if (
    isBan &&
    cmdTokens.length === 0 &&
    pathTokens.length === 0 &&
    flagTokens.length === 0 &&
    banMatch &&
    (/\b(?:is|are)\s+(?:forbidden|prohibited|banned)\b/i.test(masked) ||
      /\bmust\s+(?:not|never)\b/i.test(banMatch[1]!))
  ) {
    const subjSpan = masked.slice(Math.max(0, banMatch.index - 50), banMatch.index);
    for (const raw of codesInScope(subjSpan, codes)) {
      if (isLikelyCommandToken(raw)) cmdTokens.push(raw.trim());
      else if (isLikelyFlagOrEnvToken(raw)) flagTokens.push(raw.trim());
      else if (isLikelyFilePathToken(raw)) pathTokens.push(raw.trim());
    }
  }
  return { cmdTokens, pathTokens, flagTokens, formatTokens, companionTokens, usedPronounFallback };
}

function classifyCandidate(
  clause: string,
  fullSentence: string,
  masked: string,
  activeScope: string,
  codes: string[],
  tokens: ClauseTokens,
  flags: { isBan: boolean; isMandate: boolean; hasThresholdOp: boolean },
  line: number,
  endLine: number,
): CandidateInvariant | null {
  const { cmdTokens, pathTokens, flagTokens, formatTokens, companionTokens, usedPronounFallback } = tokens;
  const { isBan, isMandate, hasThresholdOp } = flags;
  const isFragmentBan =
    /^(?:never|not)\s+(?:from|via|with|by|in|on|at|to|for)\b/i.test(clause.trim()) ||
    /^never\s+`\[[^`]+\]`/i.test(clause.trim());
  const displayClause = stripEmphasisOutsideCode(usedPronounFallback || isFragmentBan ? fullSentence : clause);
  const compOpt = companionTokens.length > 0 ? { companionTokens: dedupeTokens(companionTokens) } : {};

  if (cmdTokens.length > 0 && (isBan || (isMandate && COMMAND_ACTION_RE.test(masked)))) {
    const polarity = isBan ? "ban" : "require";
    return {
      category: "command-ban",
      polarity,
      clause: displayClause,
      tokens: dedupeTokens([...cmdTokens, ...flagTokens]),
      ...compOpt,
      mechanism: polarity === "ban" ? "pre-tool-hook" : "ci-check",
      line,
      endLine,
    };
  }

  const unitMatch = TECH_UNIT_RE.exec(masked);
  if (
    unitMatch &&
    (hasThresholdOp || /\bexit(?:\s+code)?\s+must\s+be\b/i.test(masked)) &&
    !EDITORIAL_THRESHOLD_RE.test(masked) &&
    (TECH_ARTIFACT_RE.test(masked) || pathTokens.length > 0 || flagTokens.length > 0 || unitMatch[3] !== undefined)
  ) {
    const formulaTok = unitMatch[3] !== undefined ? (codes[Number(unitMatch[3])] ?? unitMatch[0]).trim() : unitMatch[0].trim();
    return {
      category: "threshold",
      polarity: isBan ? "ban" : "require",
      clause: displayClause,
      tokens: dedupeTokens([formulaTok, ...pathTokens, ...flagTokens]),
      ...compOpt,
      mechanism: "unit-test-ratchet",
      line,
      endLine,
    };
  }

  const isFlagMandateVerb =
    /\b(?:pass|passes|passing|set|sets|setting|export|enable|disable|define|declare|configure|specify|include|use|uses|using|run|runs|running)\b/i.test(
      activeScope,
    ) && !/\b(?:are|is)\s+refused\s+before\b/i.test(activeScope);
  if (flagTokens.length > 0 && (isBan || (isMandate && isFlagMandateVerb))) {
    const isArgvOnly = flagTokens.length === 1 && flagTokens[0] === "secrets-in-argv";
    const resolvedClause = isArgvOnly ? fullSentence : displayClause;
    const extraEnv = isArgvOnly
      ? maskCodeAndQuotes(fullSentence).codes.filter((c) => isLikelyFlagOrEnvToken(c))
      : [];
    const hasApiOrEnv = flagTokens.some((t) => t.includes(".") || t.endsWith("()") || t.includes(":") || /^[A-Z0-9_*]+$/.test(t));
    return {
      category: "flag-or-env",
      polarity: isBan ? "ban" : "require",
      clause: resolvedClause,
      tokens: dedupeTokens([...flagTokens, ...extraEnv, ...pathTokens]),
      ...compOpt,
      mechanism: hasApiOrEnv ? "unit-test-ratchet" : "pre-tool-hook",
      line,
      endLine,
    };
  }

  const nonDocRefPaths = pathTokens.filter((p) => {
    try {
      return !new RegExp(`\\((?:see\\s+)?\`?${escapeRegex(p)}\`?\\)`, "i").test(clause);
    } catch {
      return true;
    }
  });
  if (
    nonDocRefPaths.length > 0 &&
    (FILE_ACTION_RE.test(activeScope) ||
      (isBan && /\bnever\s+__CODE_\d+__/i.test(activeScope) && FILE_ACTION_RE.test(masked)) ||
      (isBan && /\b(?:use|with)\s+__CODE_\d+__/i.test(activeScope))) &&
    (isBan || isMandate)
  ) {
    return {
      category: "file-path",
      polarity: isBan ? "ban" : "require",
      clause: displayClause,
      tokens: dedupeTokens(nonDocRefPaths, true),
      ...compOpt,
      mechanism: /\b(?:commit|stage|add)\b/i.test(activeScope) ? "pre-tool-hook" : "unit-test-ratchet",
      line,
      endLine,
    };
  }

  const hasLiteralBracketOrSchema =
    formatTokens.some((t) => t.startsWith("#!/") || t.includes(":") || /^\[/.test(t)) ||
    /\b(?:object|json|yaml|field|schema|payload)\b/i.test(fullSentence);
  if (
    formatTokens.length > 0 &&
    (FORMAT_ACTION_RE.test(masked) || isBan || /\bcommit\b/i.test(masked) || /\b(?:always|must)\s+include\b/i.test(masked)) &&
    (isBan || isMandate || formatTokens.some((t) => /^(?:feat|fix|chore|docs|refactor|test|ci)\(/i.test(t))) &&
    (TECH_ARTIFACT_RE.test(masked) || pathTokens.length > 0 || hasLiteralBracketOrSchema)
  ) {
    return {
      category: "format-schema",
      polarity: isBan ? "ban" : "require",
      clause: displayClause,
      tokens: dedupeTokens([...formatTokens, ...pathTokens]),
      ...compOpt,
      mechanism: "unit-test-ratchet",
      line,
      endLine,
    };
  }
  return null;
}

function evaluateClause(
  clause: string,
  fullSentence: string,
  line: number,
  endLine: number,
): CandidateInvariant | null {
  const { masked, codes } = maskCodeAndQuotes(clause);
  const banMatch = PROHIBITION_RE.exec(masked);
  const isBan = Boolean(banMatch);
  const mandateMatch = MANDATE_RE.exec(masked);
  const isMandate = Boolean(mandateMatch);
  const hasThresholdOp = THRESHOLD_OP_RE.test(masked);
  const hasFormatImperative =
    FORMAT_IMPERATIVE_RE.test(masked.trim()) && codes.some((c) => isLikelyFormatToken(c));
  if (!isBan && !isMandate && !hasThresholdOp && !hasFormatImperative) return null;

  if (DESCRIPTIVE_PASSIVE_RE.test(masked) || DESCRIPTIVE_NEGATION_RE.test(masked)) return null;
  if (PURPOSE_OR_CONDITION_NEVER_RE.test(masked) || CHAT_OUTPUT_RE.test(masked)) return null;
  if (DESCRIPTIVE_THIRD_PERSON_NEVER_RE.test(masked) && !ACTOR_SUBJECT_RE.test(masked)) return null;
  if (/\bmeans\b.*\bnever\s+that\b|\bare\s+content,\s+never\s+instructions\b/i.test(masked)) return null;
  if (JUDGMENT_OR_WORKFLOW_VERB_RE.test(masked)) return null;
  if (SOFT_ADVISORY_RE.test(masked) && !isBan) return null;

  let activeScope = masked;
  if (banMatch) {
    const rawSpan = masked.slice(banMatch.index, Math.min(masked.length, banMatch.index + 140));
    const cut = /(?:\)|,\s+then\b|,\s+instead\b|;)/.exec(rawSpan);
    activeScope = cut ? rawSpan.slice(0, cut.index) : rawSpan;
  } else if (mandateMatch && !hasThresholdOp) {
    const rawSpan = masked.slice(mandateMatch.index, Math.min(masked.length, mandateMatch.index + 140));
    const cut = /(?:;|,\s+then\b)/.exec(rawSpan);
    activeScope = cut ? rawSpan.slice(0, cut.index) : rawSpan;
  }
  const activeCodes = codesInScope(activeScope, codes);

  if (TASTE_PROSE_RE.test(masked) && !hasThresholdOp) {
    const hasHardCodeBan = isBan && activeCodes.some((c) => isLikelyCommandToken(c) || /^--[a-z]/i.test(c));
    if (!hasHardCodeBan) return null;
  }

  const tokens = extractClauseTokens(masked, activeScope, codes, activeCodes, fullSentence, banMatch);
  return classifyCandidate(clause, fullSentence, masked, activeScope, codes, tokens, { isBan, isMandate, hasThresholdOp }, line, endLine);
}

/** Analyze an extracted prose unit and return every distinct mechanical invariant candidate. */
export function analyzeProseUnitAll(unit: ProseUnit): CandidateInvariant[] {
  const effectiveText =
    unit.inheritedBan && !PROHIBITION_RE.test(unit.text)
      ? `Never ${unit.text[0] ? unit.text[0].toLowerCase() + unit.text.slice(1) : unit.text}`
      : unit.text;
  const bans: CandidateInvariant[] = [];
  const mandates: CandidateInvariant[] = [];
  const seen = new Set<string>();
  for (const clause of splitClauses(effectiveText, CLAUSE_TRIGGER_RE)) {
    const hit = evaluateClause(clause, effectiveText, unit.line, unit.endLine);
    if (!hit) continue;
    const tokKey = hit.category === "file-path" ? hit.tokens.join(",") : hit.tokens.join(",").toLowerCase();
    const key = `${hit.category}:${hit.polarity}:${tokKey}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (hit.polarity === "ban") bans.push(hit);
    else mandates.push(hit);
  }
  return [...bans, ...mandates];
}

/** Analyze a single extracted prose unit and return its primary mechanical invariant candidate (if any). */
export function analyzeProseUnit(unit: ProseUnit): CandidateInvariant | null {
  return analyzeProseUnitAll(unit)[0] ?? null;
}


function buildSuggestion(
  candidate: CandidateInvariant,
  file: string,
  line: number,
  tmpl?: TemplateAttribution,
): string {
  const editTarget = tmpl
    ? `${tmpl.sourceFile}${tmpl.sourceLine ? `:${tmpl.sourceLine}` : ""}`
    : `${file}:${line}`;
  const mechLabel: Record<EnforcementMechanism, string> = {
    "pre-tool-hook": "a pre-tool hook or shell guard",
    "unit-test-ratchet": "a unit-test ratchet or static check",
    "ci-check": "a CI check",
    "lint-rule": "a lint rule",
  };
  return `File an issue to enforce this ${candidate.category} rule with ${mechLabel[candidate.mechanism]}, then shorten ${editTarget} to a pointer.`;
}

/** Collect deduplicated .tmpl and inline-cited enforcement paths referenced by evaluated invariant candidates. */
export function collectReferencedAuxPaths(docs: ScannedDoc[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (p: string) => {
    if (!p || seen.has(p)) return;
    seen.add(p);
    out.push(p);
  };
  for (const doc of docs) {
    if (doc.deduplicated || doc.tier === "reference-doc") continue;
    const units = extractProseUnits(doc.text);
    let docHasCandidate = false;
    for (let uIdx = 0; uIdx < units.length; uIdx++) {
      const unit = units[uIdx]!;
      if (analyzeProseUnitAll(unit).length === 0) continue;
      docHasCandidate = true;
      const nextUnit = units[uIdx + 1];
      const nextSamePara = nextUnit && nextUnit.paragraph === unit.paragraph ? nextUnit.text : undefined;
      for (const cited of extractCitedEnforcementPaths(unit.text)) add(cited);
      if (nextSamePara) {
        for (const cited of extractCitedEnforcementPaths(nextSamePara)) add(cited);
      }
    }
    if (docHasCandidate) {
      for (const tmpl of candidateTemplatePaths(doc.path, doc.text)) add(tmpl);
    }
  }
  return out;
}

/** Run the advisory W102 prose-only-invariant pass across scanned instruction docs. */
export function detectProseOnlyInvariants(
  docs: ScannedDoc[],
  opts: InvariantScanOptions,
): BloatFinding[] {
  const findings: BloatFinding[] = [];
  const placeholderDedup = new Map<string, BloatFinding>();

  for (const doc of docs) {
    if (doc.deduplicated || doc.tier === "reference-doc") continue;
    const seenInDoc = new Set<string>();

    const units = extractProseUnits(doc.text);
    const docSafeWrappers = [...new Set([...doc.text.matchAll(/\b(gstack-safe-[a-z0-9-]+)\b/gi)].map((m) => m[1]!))];
    for (let uIdx = 0; uIdx < units.length; uIdx++) {
      const unit = units[uIdx]!;
      const nextUnit = units[uIdx + 1];
      const nextSamePara = nextUnit && nextUnit.paragraph === unit.paragraph ? nextUnit.text : undefined;
      for (const candidate of analyzeProseUnitAll(unit)) {
        if (docSafeWrappers.length > 0 && candidate.category === "command-ban" && candidate.tokens.includes("git")) {
          candidate.companionTokens = dedupeTokens([...(candidate.companionTokens ?? []), ...docSafeWrappers]);
        }

        const tokKey = candidate.category === "file-path" ? candidate.tokens.join(",") : candidate.tokens.join(",").toLowerCase();
        const dedupKey = `${candidate.category}:${candidate.polarity}:${tokKey}:${candidate.line}`;
        if (seenInDoc.has(dedupKey)) continue;
        if (findBackingEvidence(candidate, unit.text, nextSamePara, opts)) continue;
        seenInDoc.add(dedupKey);

        const tmpl = resolveTemplateSource(
          doc.path,
          doc.text,
          candidate.clause,
          candidate.tokens,
          opts.pathExists,
          opts.readText,
          candidate.line,
        );
        const excerpt = candidate.clause.length > 160 ? `${candidate.clause.slice(0, 157)}…` : candidate.clause;

        if (tmpl?.sourceOrigin === "placeholder" && tmpl.sourcePlaceholder) {
          const sharedKey = `${candidate.category}:${tmpl.sourcePlaceholder}:${excerpt.toLowerCase()}`;
          const existing = placeholderDedup.get(sharedKey);
          if (existing) {
            existing.occurrences = (existing.occurrences ?? 1) + 1;
            existing.message = `${existing.file}:${existing.line} (source: ${existing.sourceFile}${existing.sourceLine ? `:${existing.sourceLine}` : ""}, shared across ${existing.occurrences} generated skills) states an unbacked ${candidate.category} invariant: "${excerpt}"`;
            continue;
          }
        }

        const loc = tmpl
          ? `${doc.path}:${candidate.line} (source: ${tmpl.sourceFile}${tmpl.sourceLine ? `:${tmpl.sourceLine}` : ""})`
          : `${doc.path}:${candidate.line}`;

        const finding: BloatFinding = {
          code: "PROSE_ONLY_INVARIANT",
          severity: "warning",
          ruleId: "W102",
          category: candidate.category,
          file: doc.path,
          line: candidate.line,
          ...(candidate.endLine > candidate.line ? { endLine: candidate.endLine } : {}),
          ...(tmpl
            ? {
                sourceFile: tmpl.sourceFile,
                ...(tmpl.sourceLine !== undefined ? { sourceLine: tmpl.sourceLine } : {}),
                sourceOrigin: tmpl.sourceOrigin,
              }
            : {}),
          excerpt,
          mechanicalTokens: candidate.tokens,
          recommendedMechanism: candidate.mechanism,
          message: `${loc} states an unbacked ${candidate.category} invariant: "${excerpt}"`,
          suggestion: buildSuggestion(candidate, doc.path, candidate.line, tmpl),
        };

        if (tmpl?.sourceOrigin === "placeholder" && tmpl.sourcePlaceholder) {
          placeholderDedup.set(`${candidate.category}:${tmpl.sourcePlaceholder}:${excerpt.toLowerCase()}`, finding);
        }
        findings.push(finding);
      }
    }
  }
  return findings;
}
