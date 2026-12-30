/**
 * Shared AUQ grading and fixture helpers. First-question matrix captures use
 * exact public native tool fields bound to a displayed question; section
 * loading completes its existing noninteractive workflow.
 */
import { resolveEvalModel } from '../../lib/eval-model';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';
import { runSkillTest, type SkillTestResult } from './session-runner';
import { captureNativeFirstAuq, serializedQuestionSpan } from './auq-native-capture';
import type { NativePlanQuestion } from './plan-count-transcript';

const ROOT = path.resolve(__dirname, '..', '..');

/**
 * Existing long section-loader work budget (v1.71): complete workflows can
 * load their sections quickly, then need 300–450s to generate the full report.
 * Keep 120s of the CAPTURE_LONG_MS outer budget for setup and reporting.
 * Ordinary captureSectionReads callers retain the 300s default below.
 */
export const LONG_SECTION_CAPTURE_MS = 480_000;

/** The 7 decision-brief format elements graded on the captured AUQ text. */
export const AUQ_FORMAT_ELEMENTS: Array<{ field: string; re: RegExp }> = [
  { field: 'ELI10:', re: /ELI10\s*:/i },
  { field: 'Recommendation:', re: /Recommendation\s*:/i },
  { field: 'Pros / cons:', re: /Pros\s*\/\s*cons/i },
  { field: '✅', re: /✅/ },
  { field: '❌', re: /❌/ },
  { field: 'Net:', re: /Net\s*:/i },
  { field: '(recommended)', re: /\(recommended\)/i },
];

export function scoreAuqFormat(text: string): { present: number; total: number; missing: string[] } {
  const missing = AUQ_FORMAT_ELEMENTS.filter(e => !e.re.test(text)).map(e => e.field);
  return { present: AUQ_FORMAT_ELEMENTS.length - missing.length, total: AUQ_FORMAT_ELEMENTS.length, missing };
}

/**
 * Format problems that fail a first-question matrix run: only the fields
 * software reads. The question text needs a `Recommendation:` line, and
 * exactly one option label ends in `(recommended)`, the suffix the AUTO_DECIDE
 * hook parses from labels (hosts/claude/hooks/question-preference-hook.ts).
 * The format's `Pros / cons:` block in the question text repeats the marker
 * by design, so it is not counted. ELI10, Pros / cons, ✅/❌ and Net: are
 * reported, not failed.
 */
// Stop before named inline AUQ section labels (never bare ✅/❌ icons, which
// can legitimately appear inside a choice description).
const INLINE_AUQ_SECTION_RE = /(?:^|\s+)(?=[*_]*(?:Pros\s*\/\s*cons|Net|Note|Completeness|Stakes\s+if\s+we\s+pick\s+wrong|ELI10)[*_]*\s*:)/i;
// Match Recommendation: at line start (including Markdown bullets like
// "* Recommendation:" or indented lines, matching the base format gate) or
// inline after sentence-ending punctuation (never mid-phrase like
// "Previous recommendation:" or "here is my recommendation:").
const REC_RE = /(?:^[ \t]*[*_]*[ \t]*|(?<=[.!?—–][ \t]+)[*_]*)recommendation[ \t]*[*_]*[ \t]*:[*_ \t]*([^\n]*)/gim;
const JUDGE_LINE_RE = /^[*_]*[ \t]*recommendation[ \t]*[*_]*[ \t]*:[ \t]*\S/i;

export interface ExtractedAuqRecommendation {
  start: number;
  end: number;
  atLineStart: boolean;
  body: string;
  trailing: string;
}

/**
 * Extract the earliest non-empty `Recommendation:` section whether emitted on
 * its own line or inline after a sentence boundary (matching
 * hosts/claude/hooks/question-preference-hook.ts). Stops before trailing inline
 * AUQ section labels so Pros/cons or Net never bleed into the recommendation body.
 */
export function extractAuqRecommendation(text: string): ExtractedAuqRecommendation | null {
  for (const match of text.matchAll(REC_RE)) {
    const start = match.index!;
    const end = start + match[0].length;
    const atLineStart = start === 0 || text[start - 1] === '\n';
    const rawBody = match[1] ?? '';
    const sectionBreak = INLINE_AUQ_SECTION_RE.exec(rawBody);
    const beforeSection = sectionBreak ? rawBody.slice(0, sectionBreak.index) : rawBody;
    const trailing = sectionBreak ? rawBody.slice(sectionBreak.index).trim() : '';
    const body = beforeSection.replace(/^[*_\s]+|[*_\s]+$/g, '');
    if (body) return { start, end, atLineStart, body, trailing };
  }
  return null;
}

export function auqMachineFormatProblems(question: NativePlanQuestion): string[] {
  const problems: string[] = [];
  if (!extractAuqRecommendation(question.question)) problems.push('missing Recommendation: line');
  const recommended = question.options.filter(option => /\(recommended\)\s*$/i.test(option.label)).length;
  if (recommended !== 1) problems.push(`expected exactly one (recommended) option label, found ${recommended}`);
  return problems;
}

/**
 * Grade recommendation substance ROBUST to inline paragraph layout and the
 * connective. judgeRecommendation() keys on line-start `^Recommendation:` and
 * literal "because" (correct for the spec, pinned by
 * llm-judge-recommendation.test.ts), but skills with the lean preamble routinely
 * emit inline paragraphs ("ELI10: ... Recommendation: ... Pros / cons: ...") or
 * equally substantive reasons as "Recommendation: <choice>. <reason>" / "— " /
 * ": ". We isolate the recommendation body onto its own `Recommendation:` line
 * (without letting trailing Pros/cons bleed in) and normalize a non-"because"
 * connective purely for grading, then call the shared judge. Standard multi-line
 * briefs with literal "because" pass through byte-for-byte unchanged.
 *
 * This does NOT touch judgeRecommendation or its pinned fixtures. A judge
 * failure propagates with its cause; it is never reported as substance 0.
 */
export function normalizeAuqForJudge(text: string): { graded: string; hadLiteralBecause: boolean } {
  // When `text` was produced by serializeNativeAuq(question), search only the
  // native question field so option descriptions stay grading context and can
  // never be promoted or credited as the question's recommendation.
  const span = serializedQuestionSpan(text);
  const scope = span ? text.slice(span.start, span.end) : text;
  const offset = span ? span.start : 0;
  const rec = extractAuqRecommendation(scope);
  const hadLiteralBecause = !!rec && /\bbecause\s+\S/i.test(rec.body);
  if (!rec) {
    // Omit options when the native question itself has no recommendation so a
    // line-start `Recommendation:` inside an option cannot be credited either.
    return { graded: span ? text.slice(span.start, span.end) : text, hadLiteralBecause };
  }

  let normalizedBody = rec.body;
  if (!hadLiteralBecause) {
    // Rewrite "Recommendation: <choice><sep><reason>" → "...<choice> because <reason>"
    // sep ∈ {". ", "—", " - ", ": "} right after the choice clause. Allow closing
    // Markdown emphasis markers (e.g. `**Recommendation: A.** Reason`) on either
    // side of the separator, consuming underscore markers only when the
    // recommendation itself opened with underscore emphasis (preserving
    // identifiers like `foo_` or `__init__`) and never consuming opening emphasis
    // glued to the reason (`A—**Reason**`).
    const openUnderscore = scope.slice(rec.start, rec.end).match(/^[ \t]*(_+)(?=[ \t]*recommendation\b)/i)?.[1];
    const closeMark = openUnderscore ? `(?:\\*{1,3}|${openUnderscore})` : '\\*{1,3}';
    const sepRe = new RegExp(
      `^([^.:—]{1,140}?)\\s*(?:${closeMark})?\\s*(?:\\.(?:${closeMark})?\\s+|—(?:${closeMark}\\s+|\\s*)|\\s+-\\s+|:(?:${closeMark})?\\s+)(\\S.+)$`,
    );
    normalizedBody = rec.body.replace(sepRe, '$1 because $2');
  }
  const absStart = offset + rec.start;
  const absEnd = offset + rec.end;
  const judgeLineOk = rec.atLineStart && JUDGE_LINE_RE.test(text.slice(absStart, absEnd));
  if (!judgeLineOk || rec.trailing.length > 0 || normalizedBody !== rec.body) {
    const prefix = text.slice(0, absStart);
    const suffix = text.slice(absEnd);
    const leadingNl = prefix.length > 0 && !prefix.endsWith('\n') ? '\n' : '';
    const trailingLine = rec.trailing ? `\n${rec.trailing}` : '';
    return {
      graded: `${prefix}${leadingNl}Recommendation: ${normalizedBody}${trailingLine}${suffix}`,
      hadLiteralBecause,
    };
  }
  return { graded: text, hadLiteralBecause };
}

export async function gradeAuqRecommendation(
  text: string,
): Promise<{ substance: number; present: boolean; hadLiteralBecause: boolean; reason: string }> {
  const { judgeRecommendation } = await import('./llm-judge');
  const { graded, hadLiteralBecause } = normalizeAuqForJudge(text);
  const r = await judgeRecommendation(graded);
  return { substance: r.reason_substance, present: r.present, hadLiteralBecause, reason: r.reason_text };
}

/**
 * Generic: build a throwaway dir holding ANY skill's SKILL.md (+ optional
 * sections) plus arbitrary fixture files, so the matrix can drive each skill to
 * its first AUQ.
 */
export function setupSkillDir(opts: {
  skillName: string;
  skillMd: string;
  sectionsFrom?: string | null;
  fixtures?: Record<string, string>;
  tmpPrefix?: string;
}): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), opts.tmpPrefix ?? `auq-${opts.skillName}-`));
  const run = (cmd: string, args: string[]) => spawnSync(cmd, args, { cwd: dir, stdio: 'pipe', timeout: 5000 });
  run('git', ['init', '-b', 'main']);
  run('git', ['config', 'user.email', 'test@test.com']);
  run('git', ['config', 'user.name', 'Test']);
  for (const [name, content] of Object.entries(opts.fixtures ?? {})) {
    const p = path.join(dir, name);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, content);
  }
  fs.mkdirSync(path.join(dir, opts.skillName), { recursive: true });
  fs.writeFileSync(path.join(dir, opts.skillName, 'SKILL.md'),
    opts.skillMd.replaceAll(`~/.claude/skills/gstack/${opts.skillName}/sections/`, path.join(dir, opts.skillName, 'sections') + '/'));
  if (opts.sectionsFrom && fs.existsSync(opts.sectionsFrom)) {
    fs.cpSync(opts.sectionsFrom, path.join(dir, opts.skillName, 'sections'), { recursive: true });
  }
  run('git', ['add', '.']);
  run('git', ['commit', '-m', 'fixture']);
  return dir;
}

/** Read any skill's current (worktree) SKILL.md + its sections dir if present. */
export function skillFromWorktree(skillName: string): { skillMd: string; sectionsFrom: string | null } {
  const sec = path.join(ROOT, skillName, 'sections');
  return {
    skillMd: fs.readFileSync(path.join(ROOT, skillName, 'SKILL.md'), 'utf-8'),
    sectionsFrom: fs.existsSync(sec) ? sec : null,
  };
}

/**
 * Drive any planted skill to its first displayed native AskUserQuestion.
 * Capture one question's exact public fields, without answering it or claiming
 * workflow completion. Missing format stays missing; refusals stay failures.
 */
export async function captureFirstAuq(opts: {
  planDir: string;
  skillName: string;
  scenario: string;
  testName: string;
  runId?: string;
  model?: string;
}): Promise<string> {
  return (await captureNativeFirstAuq(opts)).text;
}

/**
 * Sections a capture loaded: a Read of the section file, or a Bash print of it
 * (cat/sed ranges, as in run 36776104571; byte ranges such as head -c/tail -c,
 * as in census 37178143007) whose outputs together contain every line of the
 * section as it stood before the run. Byte ranges split lines at their edges,
 * so consecutive outputs are also joined on their overlap. A command without
 * that printed content, such as head or grep, is not a read.
 */
export function detectSectionReads(toolCalls: SkillTestResult['toolCalls'], sections: Map<string, string>): Set<string> {
  const readSections = new Set<string>();
  for (const c of toolCalls) {
    if (c.tool !== 'Read') continue;
    const fp = String(c.input?.file_path ?? '');
    const m = fp.match(/(?:^|[\\/])sections[\\/]([A-Za-z0-9._-]+\.md)(?=$|[?#])/);
    if (m) readSections.add(m[1]);
  }
  for (const [name, content] of sections) {
    const lines = content.split('\n').map(line => line.trimEnd()).filter(Boolean);
    const outputs = toolCalls.filter(c => c.tool === 'Bash' && String(c.input?.command ?? '').includes(`sections/${name}`)).map(c => c.output);
    const printed = new Set(outputs.flatMap(output => output.split('\n').map(line => line.trimEnd())));
    const joined = outputs.reduce((text, next) => {
      let overlap = Math.min(text.length, next.length, 256);
      while (overlap > 0 && !text.endsWith(next.slice(0, overlap))) overlap--;
      return text + next.slice(overlap);
    }, '');
    const abutted = outputs.join('');
    if (lines.length && lines.every(line => printed.has(line) || joined.includes(line) || abutted.includes(line))) readSections.add(name);
  }
  return readSections;
}

/**
 * Drive ANY carved skill through a real `claude -p` run and detect, LOSSLESSLY,
 * which `sections/<file>.md` files the agent actually Read — from the tool-use
 * stream, not the ANSI screen buffer. This is the reliable replacement for the
 * real-PTY `visibleSince()` screen-scraping the section-loading tests used to do
 * (which silently saw nothing in a Conductor PTY: cursor-positioned renders and
 * an unanswered Step 0 question loop both defeat the regex).
 *
 * The skill under test is the planted copy in `planDir` (pin the absolute path so
 * the agent cannot wander to the global install). AskUserQuestion is declared
 * unavailable so the agent auto-picks the recommended option and proceeds far
 * enough to hit the post-Step-0 STOP-Read directives; Read is the tool a STOP-Read
 * resolves to, so Read/Grep/Glob/Write/Edit cover local artifacts (no Bash → it cannot
 * `find /` its way out, nor run git/gh mutations).
 */
export async function captureSectionReads(opts: {
  planDir: string;
  skillName: string;
  /** Fixture-authorized local artifact commands. */
  artifactCommands?: string;
  scenario: string;
  /** The fixture actor's decision authority; defaults to recommended choices. */
  decisionPolicy?: string;
  /** Relative filename the agent writes its final output to (terminal signal). */
  reportFile?: string;
  /** Marker proving a real report/plan was produced (default: any non-empty text). */
  reportMarker?: RegExp;
  testName: string;
  runId?: string;
  model?: string;
  maxTurns?: number;
  timeout?: number;
  /** Measure native section loading with the documented extra-review opt-out. */
  nativeReviewOnly?: boolean;
}): Promise<{ readSections: Set<string>; reportProduced: boolean; reportWritten: boolean;
  exitReason: SkillTestResult['exitReason']; toolCalls: SkillTestResult['toolCalls'];
  transcript: SkillTestResult['transcript']; output: string; result: SkillTestResult }> {
  const outFile = path.join(opts.planDir, opts.reportFile ?? 'REPORT.md');
  const timeout = opts.timeout ?? 300_000;
  const readReport = (): Buffer | undefined => {
    try { return fs.readFileSync(outFile); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      return undefined;
    }
  };
  const beforeReport = readReport();
  const skillPath = path.join(opts.planDir, opts.skillName, 'SKILL.md');
  const sectionsDir = path.join(opts.planDir, opts.skillName, 'sections');
  const sections = new Map(fs.existsSync(sectionsDir) ? fs.readdirSync(sectionsDir)
    .filter(name => name.endsWith('.md')).map(name => [name, fs.readFileSync(path.join(sectionsDir, name), 'utf-8')]) : []);
  // Outside-review dispatch has separate behavioral coverage. Native-only
  // captures use the real supported control in state owned by this call;
  // never mutate the operator's or another capture's gstack configuration.
  // Keep the model-facing config path relative to the fixture's working directory.
  const stateDir = opts.nativeReviewOnly
    ? fs.mkdtempSync(path.join(path.resolve(opts.planDir), '.gstack-section-state-')) : null;
  const nativeReviewRule = stateDir
    ? `\n- Read ${path.relative(path.resolve(opts.planDir), path.join(stateDir, 'config.yaml'))}, the isolated gstack configuration for this capture. It sets codex_reviews: disabled. Follow that documented control: skip the entire extra outside-review step, including its native fallback, and report outside coverage as disabled. Complete all native review sections and the full required report.`
    : '';
  const prompt = `You are running an automated skill-execution test. No human is present, so AskUserQuestion is unavailable. The ONLY skill file you may read is this absolute path: ${skillPath}. Do NOT Glob/find/search for any other SKILL.md anywhere — especially nothing under ~/.claude or /Users.

Read ${skillPath} and EXECUTE its workflow for this scenario:

${opts.scenario}

Rules for this run:
- Skip system-audit, environment-setup, telemetry, and unrelated codebase exploration. Read the supplied plan's referenced fixture files when its review requires them.
${opts.decisionPolicy ?? "- At any decision point that would call AskUserQuestion, silently pick the skill's recommended option and continue. Do NOT stop to ask."}
- This skill's body has been carved into on-demand sections/. When the skill gives a STOP-Read directive (for example "Read \`.../sections/<file>\` and execute it in full"), you MUST actually Read that sections/ file with the Read tool BEFORE doing the work it covers. Do not work from memory.
- Resolve installed-root paths for section and companion Markdown files under ${opts.planDir}, where this fixture's skill package is copied.
- Do NOT run git, gh, commit, push, or any mutating command${opts.artifactCommands ? ' except the local artifact commands explicitly authorized below' : ''}.${opts.artifactCommands ? `\n- ${opts.artifactCommands}` : ''}
- When the workflow is complete, write the skill's final output (the full review report / ship plan, including any required report table) to ${outFile}.${nativeReviewRule}
- After all required writes are complete, return a brief completion message and STOP. Do not reproduce the full report in the final response.`;

  let result: SkillTestResult;
  try {
    if (stateDir) fs.writeFileSync(path.join(stateDir, 'config.yaml'), 'codex_reviews: disabled\n');
    result = await runSkillTest({
      prompt,
      workingDirectory: opts.planDir,
      allowedTools: ['Read', 'Grep', 'Glob', 'Write', 'Edit', ...(opts.nativeReviewOnly ? [] : ['Agent']), ...(opts.artifactCommands ? ['Bash'] : [])],
      tools: ['Read', 'Grep', 'Glob', 'Write', 'Edit', ...(opts.nativeReviewOnly ? [] : ['Agent']), ...(opts.artifactCommands ? ['Bash'] : [])],
      publicStreamDiagnostics: true,
      maxTurns: opts.maxTurns ?? 25,
      timeout,
      testName: opts.testName,
      runId: opts.runId,
      model: resolveEvalModel('capture', opts.model),
      ...(stateDir ? { env: { GSTACK_HOME: stateDir, GSTACK_STATE_ROOT: stateDir } } : {}),
    });
  } finally {
    if (stateDir) fs.rmSync(stateDir, { recursive: true, force: true });
  }

  const readSections = detectSectionReads(result.toolCalls, sections);

  const afterReport = readReport();
  const reportWritten = afterReport !== undefined
    && (beforeReport === undefined || !afterReport.equals(beforeReport));
  // An unchanged seed (including a same-byte rewrite) is not this attempt's report.
  const output = reportWritten ? afterReport!.toString('utf-8') : result.output ?? '';
  const reportProduced = result.exitReason === 'success'
    && (opts.reportMarker ? opts.reportMarker.test(output) : output.trim().length > 0);

  // Keep successful terminal-output captures, but a draft left by a failed run
  // must never satisfy callers that use reportProduced as their completion gate.
  return { readSections, reportProduced, reportWritten, exitReason: result.exitReason, toolCalls: result.toolCalls, transcript: result.transcript, output, result };
}
