import * as fs from 'fs';
import * as path from 'path';
import type { AdapterRunResult } from './exec';
import type { CommandSpec } from './types';
import { verifyCmdRequiresFullExit } from './verify-cmd-check';

const RUNTIME_CRASH_RE =
  /(?:^\s+at\s+(?:.*\()?[^()\n]+:\d+(?::\d+)?\)?\s*$|^Traceback \(most recent call last\):|^thread '[^']*' panicked at|^panic:|\bFATAL ERROR:|\bJavaScript heap out of memory\b|\b(?:SyntaxError|ReferenceError|TypeError|RangeError|URIError|UnhandledPromiseRejection):)/m;

const LINKER_LINE_RE =
  /(?:^\s*(?:[^\s:]*[/\\])?(?:ld(?:\.[a-z0-9._-]+)?|lld(?:-link)?|gold|collect2|link(?:\.exe)?)\s*:|\b(?:cannot find -l\S+|undefined reference to\b|undefined symbol\b|unresolved external symbol\b|multiple definition of\b|linker command failed\b|linking with\b.*\bfailed\b|symbol\(s\) not found\b|library not found for\b|ld returned \d+ exit status\b))/i;

const FILELESS_COMPILER_ERROR_RE =
  /(?:^\s*error\s+TS\d+:|^\s*(?:(?:[^\s:]*[/\\])?(?:cc|gcc|g\+\+|clang|clang\+\+|c\+\+|javac|go|tsc|mypy|pyright|swiftc|dotnet)\s*:\s*)?fatal\s+error\s*:|^\s*(?:[^\s:]*[/\\])?(?:cc|gcc|g\+\+|clang|clang\+\+|c\+\+|javac|go|tsc)\s*:\s*error\s*:)/i;

const RUST_ERROR_HEADER_RE = /^\s*error(?:\[E\d+\])?:/;
const RUST_WARNING_HEADER_RE = /^\s*warning(?:\[[^\]]+\])?:/;
const RUST_SUMMARY_ERROR_RE = /^\s*error:\s+(?:aborting due to|could not compile\b)/i;

export function isExistingWorktreeFile(worktreeDir: string, rel: string): boolean {
  if (!rel || path.isAbsolute(rel) || rel.startsWith('node_modules/') || rel.includes('/node_modules/') || rel.split('/').includes('..')) {
    return false;
  }
  try {
    return fs.statSync(path.join(worktreeDir, rel)).isFile();
  } catch {
    return false;
  }
}

export function compilerErrorPaths(
  output: string,
  worktreeDir: string,
  resolve: (candidate: string) => string | null,
): { resolved: Set<string>; hasUnresolved: boolean } {
  const resolved = new Set<string>();
  let hasUnresolved = false;
  const text = output.split(worktreeDir + '/').join('').split(worktreeDir + '\\').join('');
  const hasRustError = /^error(?:\[E\d+\])?:/m.test(text);
  let pendingRustError = false;
  let rustDiagKind: 'error' | 'warning' | null = null;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.length > 2000 ? rawLine.slice(0, 2000) : rawLine;
    if (RUST_WARNING_HEADER_RE.test(line)) {
      if (pendingRustError) {
        hasUnresolved = true;
        pendingRustError = false;
      }
      rustDiagKind = 'warning';
      continue;
    }
    if (RUST_ERROR_HEADER_RE.test(line)) {
      if (RUST_SUMMARY_ERROR_RE.test(line)) {
        rustDiagKind = null;
        continue;
      }
      if (pendingRustError) hasUnresolved = true;
      pendingRustError = true;
      rustDiagKind = 'error';
      continue;
    }
    const rawRustSpan = hasRustError ? /^\s*-->\s*([^:\r\n]+?):\d+(?::\d+)?/.exec(line) : null;
    if (rawRustSpan && rustDiagKind === 'warning') continue;
    const rustSpan = rawRustSpan;
    const m =
      /^\s*(.+?)\(\d+,\d+\):\s*error\b/i.exec(line) ??
      /^\s*([^:\r\n]+?):\d+(?::\d+)?:\s*(?:fatal\s+)?error\b/i.exec(line) ??
      rustSpan;
    if (m) {
      if (rustSpan) pendingRustError = false;
      const clean = m[1]!.trim().replace(/\\/g, '/').replace(/^\.\//, '');
      if (!clean) { hasUnresolved = true; continue; }
      if (clean.startsWith('node_modules/') || clean.includes('/node_modules/')) continue;
      if (clean.split('/').includes('..')) { hasUnresolved = true; continue; }
      const hit = resolve(clean);
      if (hit) resolved.add(hit);
      else hasUnresolved = true;
      continue;
    }
    if (LINKER_LINE_RE.test(line) || FILELESS_COMPILER_ERROR_RE.test(line)) {
      hasUnresolved = true;
    }
  }
  if (pendingRustError) hasUnresolved = true;
  return { resolved, hasUnresolved };
}

export function failsInVerifyScope(opts: {
  verifyScope: 'all' | 'port_paths' | undefined;
  verifyCmd?: CommandSpec;
  res: AdapterRunResult;
  output: string;
  worktreeDir: string;
  resolve: (candidate: string) => string | null;
  diagnosticPaths: Iterable<string>;
  isCounted: (relPath: string) => boolean;
}): boolean {
  if ((opts.verifyScope ?? 'all') === 'all' || (opts.verifyCmd && verifyCmdRequiresFullExit(opts.verifyCmd))) return true;
  if (opts.res.signalCode !== null || opts.res.exitCode === null || opts.res.exitCode >= 128 || opts.res.stdoutTruncated || opts.res.stderrTruncated) return true;
  if (RUNTIME_CRASH_RE.test(opts.output)) return true;
  for (const p of opts.diagnosticPaths) if (opts.isCounted(p)) return true;
  const { resolved, hasUnresolved } = compilerErrorPaths(opts.output, opts.worktreeDir, opts.resolve);
  if (hasUnresolved || resolved.size === 0) return true;
  return [...resolved].some((p) => opts.isCounted(p));
}
