/**
 * Pure zero-dependency JSONL transcript parser for Claude Code and Codex CLI
 * sessions, plus shell read-target extraction.
 *
 * Pure Node/Bun builtins only (zero third-party dependencies).
 */
import * as path from 'node:path';

export type TranscriptFormat = 'claude' | 'codex';
export type InstructionTier = 'always-on' | 'scoped' | 'on-demand' | 'reference-doc';

const ALWAYS_ON_BASENAMES = new Set([
  'agents.md',
  'claude.md',
  'gemini.md',
  'codex.md',
  '.cursorrules',
  '.windsurfrules',
  '.clinerules',
  'copilot-instructions.md',
]);

export function classifyInstructionTier(relPath: string, fileContent?: string): InstructionTier | null {
  const norm = normalizePosix(relPath);
  const lower = norm.toLowerCase();
  const base = path.posix.basename(lower);
  if (
    base === 'skill.md'
    || base === 'skill.md.tmpl'
    || /(?:^|\/)(?:\.claude|\.codex|\.agents)\/skills\//.test(lower)
    || /(?:^|\/)skills\/[^/]+\/skill\.md$/.test(lower)
  ) {
    return 'on-demand';
  }
  if (lower === '.github/copilot-instructions.md' || (!lower.includes('/') && ALWAYS_ON_BASENAMES.has(base))) {
    return 'always-on';
  }
  if (lower.startsWith('.cursor/rules/') && (base.endsWith('.mdc') || base.endsWith('.md'))) {
    if (fileContent && /^alwaysApply:\s*true\b/m.test(fileContent)) return 'always-on';
    return 'scoped';
  }
  if (
    ALWAYS_ON_BASENAMES.has(base)
    || lower.startsWith('.claude/rules/')
    || lower.startsWith('.github/instructions/')
    || ((lower.startsWith('.claude/') || lower.startsWith('.codex/') || lower.startsWith('.agents/'))
      && (base.endsWith('.md') || base.endsWith('.mdc') || base.endsWith('.txt')))
  ) {
    return 'scoped';
  }
  if (
    (lower.startsWith('docs/adr/') || lower.startsWith('docs/architecture/'))
    && (base.endsWith('.md') || base.endsWith('.mdx') || base.endsWith('.txt'))
  ) {
    return 'reference-doc';
  }
  return null;
}

export class UnknownTranscriptShapeError extends Error {
  readonly code = 'UNKNOWN_TRANSCRIPT_SHAPE';
  constructor(message: string) {
    super(message);
    this.name = 'UnknownTranscriptShapeError';
  }
}

export interface ParsedToolCall {
  id: string;
  line: number;
  name: string;
  input: Record<string, unknown>;
  workdir?: string;
  output: string;
  hasResult: boolean;
  isError: boolean;
}

export interface ParsedTranscript {
  format: TranscriptFormat;
  sessionId: string | null;
  parentSessionId: string | null;
  cwds: string[];
  subagent: boolean;
  toolCalls: ParsedToolCall[];
  passiveFiles: string[];
  injectedPassiveFiles: string[];
  injectedSkills: string[];
  slashSkills: string[];
}

const SHELL_TOOLS = new Set(['Bash', 'exec_command', 'shell', 'shell_command', 'local_shell']);
export const READ_FAILURE_RE = /No such file|cannot open|can't read|cannot access|Permission denied|Is a directory|Cannot find path|ENOENT|EACCES/i;
const EXIT_CODE_RE = /(?:^|\n)Process exited with code (\d+)/;
const READ_CMD_RE = /^(?:.*[\\/])?(cat|sed|head|tail|nl|less|more|bat|awk|grep|rg|Get-Content)$/;
const CLAUDE_META_RE = /^\s*<(?:local-command-stdout|local-command-stderr|system-reminder|task-notification|user-prompt-submit-hook|user_instructions|bash-input|bash-stdout|bash-stderr)\b/;
const CODEX_META_RE = /^\s*(?:<(?:environment_context|user_instructions|INSTRUCTIONS|skill|hook_prompt|subagent_notification|turn_aborted|user_shell_command|codex_internal_context|context_window_guidance|image_resize_notice|side_conversation)\b|# AGENTS\.md instructions)/;
const SKILL_INJECTION_RE = /<skill>\s*<name>([^<]*)<\/name>\s*<path>([^<]+)<\/path>/g;
const COMMAND_NAME_RE = /<command-name>\s*\/?([^<\s]+)\s*<\/command-name>/g;
const ENV_CWD_RE = /<cwd>([^<]+)<\/cwd>/;

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

export function normalizePosix(p: string): string {
  return p.replace(/\\/g, '/').replace(/^\.\//, '');
}

function contentText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const item of content) {
    if (isObject(item) && typeof item.text === 'string') parts.push(item.text);
  }
  return parts.join('\n');
}

function shellLineFromInput(input: Record<string, unknown>): string | null {
  for (const candidate of [input.command, input.cmd]) {
    if (typeof candidate === 'string') return candidate;
    if (Array.isArray(candidate) && candidate.every((x) => typeof x === 'string')) {
      return candidate.join(' ');
    }
  }
  return null;
}

export function isCodexRolloutText(text: string): boolean {
  for (const raw of text.split('\n')) {
    if (!raw.trim()) continue;
    let rec: unknown;
    try { rec = JSON.parse(raw); } catch { return false; }
    return isObject(rec) && rec.type === 'session_meta' && isObject(rec.payload);
  }
  return false;
}

function extractCodexParentId(payload: Record<string, unknown>): string | null {
  const pick = (obj: unknown, keys: string[]): string | null => {
    if (!isObject(obj)) return null;
    for (const k of keys) {
      if (typeof obj[k] === 'string' && obj[k].trim()) return obj[k].trim();
    }
    return null;
  };
  const direct = pick(payload, ['parent_session_id', 'parent_thread_id', 'parent_id']);
  if (direct) return direct;
  if (isObject(payload.source)) {
    const fromSrc = pick(payload.source, ['parent_session_id', 'parent_thread_id', 'parent_id']);
    if (fromSrc) return fromSrc;
    if (isObject(payload.source.subagent)) {
      const sub = payload.source.subagent;
      const fromSub = pick(sub, ['parent_session_id', 'parent_thread_id', 'parent_id']);
      if (fromSub) return fromSub;
      if (isObject(sub.thread_spawn)) {
        const fromSpawn = pick(sub.thread_spawn, ['parent_thread_id', 'parent_session_id', 'parent_id']);
        if (fromSpawn) return fromSpawn;
      }
    }
  }
  return null;
}

function extractPassiveInfo(text: string): { mentioned: string[]; injected: string[] } {
  const mentioned: string[] = [];
  const injected: string[] = [];
  for (const m of text.matchAll(/#\s+(AGENTS|CLAUDE)\.md\s+instructions\s+for\s+([^\n]+)/gi)) {
    const fname = `${m[1].toUpperCase()}.md`;
    const rawDir = (m[2] ?? '').trim().replace(/^['"`]|['"`]:?$/g, '').replace(/[\\/]+$/, '');
    const resolved = rawDir && rawDir !== '.'
      ? `${rawDir.replace(/\\/g, '/')}/${fname}`
      : fname;
    mentioned.push(resolved);
    injected.push(resolved);
  }
  for (const m of text.matchAll(/Contents\s+of\s+([^\s()]+(?:AGENTS|CLAUDE|GEMINI|CODEX|SKILL)\.md)\b/gi)) {
    if (m[1]) {
      const f = normalizePosix(m[1].trim());
      mentioned.push(f);
      injected.push(f);
    }
  }
  const mentionRe = /\b((?:\.cursor\/rules\/[^\s'"<>]+\.mdc|\.github\/copilot-instructions\.md|\.cursorrules|AGENTS\.md|CLAUDE\.md|GEMINI\.md))\b/gi;
  for (const m of text.matchAll(mentionRe)) {
    if (m[1]) mentioned.push(normalizePosix(m[1].trim()));
  }
  return { mentioned, injected };
}

function parseCodexCallInput(payload: Record<string, unknown>, line: number): Record<string, unknown> {
  if (payload.type === 'custom_tool_call') {
    return isObject(payload.input) ? payload.input : { input: payload.input };
  }
  if (isObject(payload.arguments)) return payload.arguments;
  if (typeof payload.arguments === 'string') {
    let parsed: unknown;
    try {
      parsed = JSON.parse(payload.arguments);
    } catch {
      throw new UnknownTranscriptShapeError(`line ${line}: function_call arguments are not valid JSON`);
    }
    if (!isObject(parsed)) {
      throw new UnknownTranscriptShapeError(`line ${line}: function_call arguments must be a JSON object`);
    }
    return parsed;
  }
  throw new UnknownTranscriptShapeError(`line ${line}: function_call missing arguments object`);
}

function parseCodexTranscript(text: string): ParsedTranscript {
  const records: Array<{ line: number; type: string; payload: Record<string, unknown> }> = [];
  for (const [idx, raw] of text.split('\n').entries()) {
    if (!raw.trim()) continue;
    let rec: unknown;
    try {
      rec = JSON.parse(raw);
    } catch {
      throw new UnknownTranscriptShapeError(`line ${idx + 1}: malformed JSONL record`);
    }
    if (!isObject(rec) || typeof rec.type !== 'string') {
      throw new UnknownTranscriptShapeError(`line ${idx + 1}: Codex rollout record must be an object with string "type"`);
    }
    if ((rec.type === 'session_meta' || rec.type === 'response_item') && !isObject(rec.payload)) {
      throw new UnknownTranscriptShapeError(`line ${idx + 1}: ${rec.type} record missing payload object`);
    }
    if (isObject(rec.payload)) records.push({ line: idx + 1, type: rec.type, payload: rec.payload });
  }

  const outputs = new Map<string, string>();
  for (const { type, payload } of records) {
    if (
      type === 'response_item'
      && (payload.type === 'function_call_output' || payload.type === 'custom_tool_call_output')
      && typeof payload.call_id === 'string'
    ) {
      const rawOut = isObject(payload.output) ? payload.output.content : payload.output;
      outputs.set(payload.call_id, contentText(rawOut));
    }
  }

  let sessionId: string | null = null;
  let parentSessionId: string | null = null;
  let subagent = false;
  let messages = 0;
  const cwds = new Set<string>();
  const toolCalls: ParsedToolCall[] = [];
  const passiveFiles = new Set<string>();
  const injectedPassiveFiles = new Set<string>();
  const injectedSkills = new Set<string>();

  for (const { line, type, payload } of records) {
    if (type === 'session_meta') {
      if (sessionId === null && typeof payload.id === 'string') sessionId = payload.id;
      if (typeof payload.cwd === 'string' && payload.cwd.trim()) cwds.add(payload.cwd.trim());
      if (isObject(payload.source) && 'subagent' in payload.source) {
        subagent = true;
        if (parentSessionId === null) parentSessionId = extractCodexParentId(payload);
      }
      continue;
    }
    if (type !== 'response_item') continue;
    if (payload.type === 'message') {
      if (!Array.isArray(payload.content)) {
        throw new UnknownTranscriptShapeError(`line ${line}: message content is not an array`);
      }
      messages++;
      const body = contentText(payload.content);
      if (payload.role === 'user' && body) {
        const cwdMatch = ENV_CWD_RE.exec(body);
        if (cwdMatch?.[1]) cwds.add(cwdMatch[1].trim());
        for (const m of body.matchAll(SKILL_INJECTION_RE)) {
          if (m[2]) injectedSkills.add(normalizePosix(m[2].trim()));
        }
        if (CODEX_META_RE.test(body)) {
          const info = extractPassiveInfo(body);
          for (const f of info.mentioned) passiveFiles.add(f);
          for (const f of info.injected) injectedPassiveFiles.add(f);
        }
      }
    } else if ((payload.type === 'function_call' || payload.type === 'custom_tool_call') && typeof payload.name === 'string') {
      const id = String(payload.call_id ?? '');
      const input = parseCodexCallInput(payload, line);
      const hasResult = outputs.has(id);
      const out = outputs.get(id) ?? '';
      const exitMatch = EXIT_CODE_RE.exec(out);
      const isError = Boolean(exitMatch && exitMatch[1] !== '0');
      const workdir = typeof input.workdir === 'string' && input.workdir.trim() ? input.workdir.trim() : undefined;
      const shellCmd = SHELL_TOOLS.has(payload.name) ? shellLineFromInput(input) : null;
      toolCalls.push({
        id,
        line,
        name: shellCmd !== null ? 'Bash' : payload.name,
        input: shellCmd !== null ? { command: shellCmd } : input,
        ...(workdir ? { workdir } : {}),
        output: out,
        hasResult,
        isError,
      });
    }
  }
  if (messages === 0) {
    throw new UnknownTranscriptShapeError('Codex rollout has no response_item message records');
  }
  return {
    format: 'codex',
    sessionId,
    parentSessionId,
    cwds: [...cwds],
    subagent,
    toolCalls,
    passiveFiles: [...passiveFiles],
    injectedPassiveFiles: [...injectedPassiveFiles],
    injectedSkills: [...injectedSkills],
    slashSkills: [],
  };
}

function parseClaudeTranscript(text: string, includeSidechain: boolean): ParsedTranscript {
  let sessionId: string | null = null;
  let nonEmpty = 0;
  let messages = 0;
  let skippedSidechain = 0;
  const cwds = new Set<string>();
  const pendingCalls: Array<{ id: string; line: number; name: string; input: Record<string, unknown>; workdir?: string }> = [];
  const results = new Map<string, { text: string; isError: boolean }>();
  const passiveFiles = new Set<string>();
  const injectedPassiveFiles = new Set<string>();
  const slashSkills = new Set<string>();

  for (const [idx, raw] of text.split('\n').entries()) {
    if (!raw.trim()) continue;
    nonEmpty++;
    let rec: unknown;
    try {
      rec = JSON.parse(raw);
    } catch {
      throw new UnknownTranscriptShapeError(`line ${idx + 1}: malformed JSONL record`);
    }
    if (!isObject(rec)) {
      throw new UnknownTranscriptShapeError(`line ${idx + 1}: transcript line must be a JSON object`);
    }
    if (rec.isSidechain === true && !includeSidechain) {
      if (rec.type === 'user' || rec.type === 'assistant') skippedSidechain++;
      continue;
    }
    const recCwd = typeof rec.cwd === 'string' && rec.cwd.trim() ? rec.cwd.trim() : undefined;
    if (recCwd) cwds.add(recCwd);
    if (typeof rec.sessionId === 'string') sessionId = rec.sessionId;
    if (rec.type !== 'user' && rec.type !== 'assistant') continue;
    const line = idx + 1;
    if (!isObject(rec.message)) {
      throw new UnknownTranscriptShapeError(`line ${line}: ${rec.type} record missing message object`);
    }
    const content = rec.message.content;
    if (typeof content !== 'string' && !Array.isArray(content)) {
      throw new UnknownTranscriptShapeError(`line ${line}: message content is neither string nor block array`);
    }
    messages++;
    const blocks = typeof content === 'string' ? [{ type: 'text', text: content }] : content;
    for (const block of blocks) {
      if (!isObject(block)) continue;
      if (rec.type === 'assistant' && block.type === 'tool_use' && typeof block.name === 'string') {
        pendingCalls.push({
          id: String(block.id ?? ''),
          line,
          name: block.name,
          input: isObject(block.input) ? block.input : {},
          ...(recCwd ? { workdir: recCwd } : {}),
        });
      } else if (rec.type === 'user' && block.type === 'tool_result') {
        results.set(String(block.tool_use_id ?? ''), {
          text: contentText(block.content),
          isError: block.is_error === true,
        });
      } else if (rec.type === 'user' && block.type === 'text' && typeof block.text === 'string') {
        for (const m of block.text.matchAll(COMMAND_NAME_RE)) {
          if (m[1]) slashSkills.add(m[1].trim().toLowerCase());
        }
        if (rec.isMeta === true || CLAUDE_META_RE.test(block.text)) {
          const info = extractPassiveInfo(block.text);
          for (const f of info.mentioned) passiveFiles.add(f);
          for (const f of info.injected) injectedPassiveFiles.add(f);
        }
      }
    }
  }
  if (nonEmpty === 0) throw new UnknownTranscriptShapeError('Transcript file is empty');
  if (messages === 0 && skippedSidechain > 0) {
    throw new UnknownTranscriptShapeError('Transcript contains only sidechain/subagent records');
  }
  if (messages === 0) throw new UnknownTranscriptShapeError('Transcript contains no user or assistant message records');

  const toolCalls: ParsedToolCall[] = pendingCalls.map((c) => {
    const hasResult = results.has(c.id);
    const res = results.get(c.id);
    return { ...c, output: res?.text ?? '', hasResult, isError: res?.isError ?? false };
  });
  return {
    format: 'claude',
    sessionId,
    parentSessionId: null,
    cwds: [...cwds],
    subagent: false,
    toolCalls,
    passiveFiles: [...passiveFiles],
    injectedPassiveFiles: [...injectedPassiveFiles],
    injectedSkills: [],
    slashSkills: [...slashSkills],
  };
}

export function parseSessionTranscript(text: string, opts: { includeSidechain?: boolean } = {}): ParsedTranscript {
  if (isCodexRolloutText(text)) return parseCodexTranscript(text);
  return parseClaudeTranscript(text, opts.includeSidechain === true);
}

export function splitShellCommands(line: string): string[] {
  const out: string[] = [];
  let cur = '';
  let quote = '';
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === '\\' && quote !== "'" && i + 1 < line.length) {
      cur += c + line[++i];
      continue;
    }
    if (quote) {
      if (c === quote) quote = '';
      cur += c;
      continue;
    }
    if (c === "'" || c === '"') {
      quote = c;
      cur += c;
      continue;
    }
    if ((c === '&' || c === '|') && line[i + 1] === c) {
      out.push(cur);
      cur = '';
      i++;
      continue;
    }
    if (c === ';' || c === '|' || c === '\n') {
      out.push(cur);
      cur = '';
      continue;
    }
    cur += c;
  }
  out.push(cur);
  return out;
}

function unquoteToken(tok: string): string {
  if ((tok.startsWith('"') && tok.endsWith('"')) || (tok.startsWith("'") && tok.endsWith("'"))) {
    return tok.slice(1, -1);
  }
  return tok;
}

export function tokenizeCommand(cmd: string): string[] {
  const raw = cmd.match(/(?:[^\s'"]+|'[^']*'|"(?:\\.|[^"\\])*")+/g) ?? [];
  return raw.map(unquoteToken);
}

function optionTakesValue(prog: string, flag: string): { takesArg: boolean; suppliesPattern: boolean } {
  if (prog === 'head' || prog === 'tail') {
    return { takesArg: /^-(?:[nc]|-lines|-bytes)$/.test(flag), suppliesPattern: false };
  }
  if (prog === 'sed') {
    const isExpr = /^-(?:[ef]|-expression|-file)$/.test(flag);
    return { takesArg: isExpr, suppliesPattern: isExpr };
  }
  if (prog === 'awk') {
    const isProgFile = flag === '-f' || flag === '--file';
    return { takesArg: isProgFile || flag === '-v' || flag === '-F', suppliesPattern: isProgFile };
  }
  if (prog === 'grep' || prog === 'rg') {
    const isPat = /^-(?:[ef]|-regexp|-file)$/.test(flag);
    const takesVal = isPat || /^-(?:[mABCg]|-max-count|-glob|-type|-t)$/.test(flag);
    return { takesArg: takesVal, suppliesPattern: isPat };
  }
  return { takesArg: false, suppliesPattern: false };
}

function findShellCommandIndex(words: string[]): number {
  let i = 0;
  while (i < words.length) {
    const raw = words[i];
    const w = i === 0 ? raw.replace(/^\(+/, '') : raw;
    if (!w) { i++; continue; }
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(w)) { i++; continue; }
    if (w === '!' || w === 'time' || w === 'nohup' || w === 'command' || w === 'builtin' || w === 'exec') {
      i++;
      while (i < words.length && words[i].startsWith('-')) i++;
      continue;
    }
    if (w === 'env') {
      i++;
      while (i < words.length) {
        if (words[i] === '-u' || words[i] === '-C' || words[i] === '-S') { i += 2; continue; }
        if (words[i].startsWith('-') || /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i])) { i++; continue; }
        break;
      }
      continue;
    }
    if (w === 'nice' || w === 'stdbuf' || w === 'sudo') {
      i++;
      while (i < words.length && words[i].startsWith('-')) {
        if (/^-(?:[nuiogUCP]|-adjustment|-user|-group)$/.test(words[i])) i += 2;
        else i++;
      }
      continue;
    }
    if (w === 'timeout') {
      i++;
      while (i < words.length && words[i].startsWith('-')) {
        if (/^-(?:[ks]|-kill-after|-signal)$/.test(words[i])) i += 2;
        else i++;
      }
      if (i < words.length) i++;
      continue;
    }
    return i;
  }
  return -1;
}

export function extractShellReadTargets(command: string): Array<{ file: string; isLastSingle: boolean }> {
  const cmds = splitShellCommands(command).map((c) => c.trim()).filter(Boolean);
  const targets: Array<{ file: string; isLastSingle: boolean }> = [];
  cmds.forEach((cmd, idx) => {
    const words = tokenizeCommand(cmd);
    const progIdx = findShellCommandIndex(words);
    if (progIdx < 0) return;
    const execWord = progIdx === 0 ? words[0].replace(/^\(+/, '') : words[progIdx];
    const m = READ_CMD_RE.exec(execWord);
    if (!m) return;
    const prog = m[1];
    let skipNextArg = false;
    let expectPattern = prog === 'sed' || prog === 'awk' || prog === 'grep' || prog === 'rg';
    const cmdFiles: string[] = [];
    for (let i = progIdx + 1; i < words.length; i++) {
      const w = words[i];
      if (skipNextArg) { skipNextArg = false; continue; }
      if (/^\d*[<>]/.test(w)) {
        if (/^\d*[<>]+&?$/.test(w)) skipNextArg = true;
        continue;
      }
      if (w.startsWith('-')) {
        const opt = optionTakesValue(prog, w);
        if (opt.suppliesPattern) expectPattern = false;
        if (opt.takesArg) skipNextArg = true;
        continue;
      }
      if (/^\+?\d+$/.test(w)) continue;
      if (expectPattern) { expectPattern = false; continue; }
      cmdFiles.push(w);
    }
    const isLast = idx === cmds.length - 1;
    for (const file of cmdFiles) {
      targets.push({ file, isLastSingle: isLast && cmdFiles.length === 1 });
    }
  });
  return targets;
}

export function shellReadFailed(
  output: string,
  file: string,
  isLastSingle: boolean,
  isError: boolean,
  allFiles: string[] = [file],
): boolean {
  if (isLastSingle && isError) return true;
  if (!output) return false;
  const base = path.posix.basename(normalizePosix(file));
  const others = allFiles
    .filter((f) => f !== file)
    .map((f) => ({ raw: f, base: path.posix.basename(normalizePosix(f)) }));
  for (const line of output.split('\n')) {
    if (!READ_FAILURE_RE.test(line)) continue;
    const mentionsSelf = line.includes(file) || line.includes(base);
    if (mentionsSelf) return true;
    const mentionsOther = others.some((o) => line.includes(o.raw) || line.includes(o.base));
    if (mentionsOther) continue;
    if (!/[\\/]/.test(line)) return true;
  }
  return false;
}
