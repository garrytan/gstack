import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  SafeReportRootError,
  assertNoUserSymlinks,
  assertOwnedPath,
  assertSafeReportRoot,
  readRegularFileBounded,
} from '../safe-report-root';
import { assertAdapterSucceeded, redactCompleteOutput, runAdapterCommand } from './exec';
import { readBaseBlob } from './git';
import { PortError, type LoadedPortConfig, type MutantSpec, type MutantVerdict } from './types';

const MAX_MUTANTS_BYTES = 2 * 1024 * 1024;
const MAX_JOURNAL_BYTES = 16 * 1024 * 1024;

export interface JournalHeader {
  type: 'header';
  schema_version: 1;
  run_id: string;
  tree_oid: string;
  head_oid: string;
  config_sha: string;
  catalog_sha: string;
  expected_ids: string[];
  created_at: string;
}

export interface JournalEntry {
  type: 'result';
  verdict: MutantVerdict;
}

export function sha256Hex(text: string): string {
  return crypto.createHash('sha256').update(text).digest('hex');
}

export function validateMutantSpecs(raw: unknown, source: string): MutantSpec[] {
  const arr = Array.isArray(raw) ? raw : (raw as Record<string, unknown>)?.mutants;
  if (!Array.isArray(arr) || arr.length === 0) {
    throw new PortError('PORT_CONFIG_INVALID', `mutants catalog from ${source} must contain a non-empty mutants array`);
  }
  const seen = new Set<string>();
  const out: MutantSpec[] = [];
  for (let i = 0; i < arr.length; i++) {
    const item = arr[i];
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new PortError('PORT_CONFIG_INVALID', `mutant[${i}] in ${source} must be an object`);
    }
    const rec = item as Record<string, unknown>;
    const rawId = typeof rec.id === 'string' ? rec.id.trim() : '';
    const id = rawId ? redactCompleteOutput(rawId, false) : '';
    const file = typeof rec.file === 'string' ? rec.file.trim() : '';
    if (!id) throw new PortError('PORT_CONFIG_INVALID', `mutant[${i}].id must be a non-empty string`);
    if (!file || path.isAbsolute(file) || file.split(/[\\/]/).includes('..')) {
      throw new PortError('PORT_UNSAFE_PATH', `mutant "${id}" file "${file}" must be a safe repo-relative path`);
    }
    if (seen.has(id)) {
      throw new PortError('PORT_CONFIG_INVALID', `duplicate mutant id "${id}" in ${source}`);
    }
    seen.add(id);
    const equivalent = rec.equivalent === true;
    if (!equivalent && typeof rec.find !== 'string' && typeof rec.patch !== 'string') {
      throw new PortError('PORT_CONFIG_INVALID', `mutant "${id}" must declare find+replace, patch, or equivalent: true`);
    }
    if (typeof rec.find === 'string' && typeof rec.replace !== 'string') {
      throw new PortError('PORT_CONFIG_INVALID', `mutant "${id}" declares find without string replace`);
    }
    out.push({
      id,
      file,
      description: typeof rec.description === 'string' ? redactCompleteOutput(rec.description, false) : undefined,
      find: typeof rec.find === 'string' ? rec.find : undefined,
      replace: typeof rec.replace === 'string' ? rec.replace : undefined,
      patch: typeof rec.patch === 'string' ? rec.patch : undefined,
      equivalent,
      equivalent_reason: typeof rec.equivalent_reason === 'string' ? redactCompleteOutput(rec.equivalent_reason, false) : undefined,
      timeout_ms: typeof rec.timeout_ms === 'number' && Number.isInteger(rec.timeout_ms) && rec.timeout_ms > 0 ? rec.timeout_ms : undefined,
      arm: typeof rec.arm === 'string' && rec.arm.trim() ? rec.arm.trim() : undefined,
    });
  }
  return out;
}

export async function loadMutantsCatalog(opts: {
  repoRoot: string;
  worktreeDir?: string;
  loaded: LoadedPortConfig;
  mutantsFileOverride?: string;
  allowRepoCommands: boolean;
  maxOutputBytes: number;
}): Promise<{ mutants: MutantSpec[]; catalogSha: string }> {
  const { repoRoot, loaded } = opts;
  if (loaded.effectiveCi && opts.mutantsFileOverride) {
    throw new PortError('PORT_USAGE', '--mutants-file is refused in CI mode (must come from base config)');
  }
  const filePath = opts.mutantsFileOverride ?? loaded.config.audit?.mutants_file;
  if (filePath) {
    let rawText: string;
    let source: string;
    if (loaded.trust === 'base' && !opts.mutantsFileOverride) {
      if (path.isAbsolute(filePath) || filePath.split(/[\\/]/).includes('..')) {
        throw new PortError('PORT_UNSAFE_PATH', `audit.mutants_file "${filePath}" escapes repository root`);
      }
      const blob = readBaseBlob(repoRoot, loaded.baseSha, filePath, MAX_MUTANTS_BYTES);
      if (!blob.found) {
        throw new PortError('PORT_CONFIG_INVALID', `audit.mutants_file "${filePath}" not found at ${loaded.baseRef}`);
      }
      rawText = blob.content;
      source = `base@${loaded.baseSha.slice(0, 12)}:${filePath}`;
    } else {
      let target: string;
      try {
        const safeRoot = assertSafeReportRoot(repoRoot);
        target = assertOwnedPath(safeRoot, filePath);
      } catch (err) {
        throw new PortError('PORT_UNSAFE_PATH', err instanceof SafeReportRootError ? err.message : (err as Error).message);
      }
      if (!fs.existsSync(target)) {
        throw new PortError('PORT_CONFIG_INVALID', `mutants file not found: ${filePath}`);
      }
      const bounded = readRegularFileBounded(target, MAX_MUTANTS_BYTES);
      if (bounded.oversize) {
        throw new PortError('PORT_CONFIG_INVALID', `mutants file exceeds ${MAX_MUTANTS_BYTES} bytes`);
      }
      rawText = bounded.data.toString('utf8');
      source = filePath;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawText);
    } catch (err) {
      throw new PortError('PORT_CONFIG_INVALID', `invalid mutants JSON in ${source}: ${(err as Error).message}`);
    }
    const mutants = validateMutantSpecs(parsed, source);
    return { mutants, catalogSha: sha256Hex(JSON.stringify(mutants)) };
  }

  const mutantsCmd = loaded.config.commands?.mutants_cmd;
  if (!mutantsCmd) {
    throw new PortError('PORT_CONFIG_INVALID', 'audit requires audit.mutants_file (or --mutants-file) or commands.mutants_cmd');
  }
  const run = await runAdapterCommand({
    name: 'commands.mutants_cmd',
    spec: mutantsCmd,
    cwd: opts.worktreeDir ?? repoRoot,
    allowRepoCommands: opts.allowRepoCommands,
    configProvenance: loaded.trust === 'base' ? 'base' : 'candidate',
    vars: { base: loaded.baseSha, trunk: loaded.trunkSha ?? loaded.trunkRef },
    envPassthrough: loaded.config.commands?.env_passthrough,
    timeoutMs: loaded.config.commands?.timeout_ms,
    maxOutputBytes: opts.maxOutputBytes,
  });
  assertAdapterSucceeded('commands.mutants_cmd', run, opts.maxOutputBytes);
  let parsed: unknown;
  try {
    parsed = JSON.parse(run.stdoutRaw.toString('utf8'));
  } catch (err) {
    throw new PortError('PORT_ADAPTER_FAILED', `commands.mutants_cmd returned invalid JSON: ${(err as Error).message}`);
  }
  const mutants = validateMutantSpecs(parsed, 'commands.mutants_cmd');
  return { mutants, catalogSha: sha256Hex(JSON.stringify(mutants)) };
}

export function loadResumeJournal(
  stateDir: string,
  resumeArg: string | true,
  expected: { treeOid: string; configSha: string; catalogSha: string; expectedIds: string[] },
): { runId: string; journalPath: string; completed: Map<string, MutantVerdict> } {
  let journalPath: string;
  if (typeof resumeArg === 'string' && resumeArg.trim().length > 0) {
    const safeId = resumeArg.trim();
    if (!/^[a-zA-Z0-9._-]+$/.test(safeId)) {
      throw new PortError('PORT_USAGE', `invalid --resume run_id: "${safeId}"`);
    }
    journalPath = path.join(stateDir, `audit-${safeId}.jsonl`);
  } else {
    const files = fs
      .readdirSync(stateDir)
      .filter((f) => f.startsWith('audit-') && f.endsWith('.jsonl'))
      .map((f) => ({ f, mtime: fs.statSync(path.join(stateDir, f)).mtimeMs }))
      .sort((a, b) => b.mtime - a.mtime);
    if (files.length === 0) {
      throw new PortError('PORT_AUDIT_RESUME_MISMATCH', `no prior audit journal found under ${stateDir}`);
    }
    journalPath = path.join(stateDir, files[0]!.f);
  }
  if (!fs.existsSync(journalPath)) {
    throw new PortError('PORT_AUDIT_RESUME_MISMATCH', `audit journal not found: ${journalPath}`);
  }
  const safePath = assertNoUserSymlinks(journalPath);
  const bounded = readRegularFileBounded(safePath, MAX_JOURNAL_BYTES);
  if (bounded.oversize) {
    throw new PortError('PORT_AUDIT_RESUME_MISMATCH', 'audit journal exceeds max size');
  }
  const lines = bounded.data.toString('utf8').split(/\r?\n/).filter((l) => l.trim().length > 0);
  if (lines.length === 0) {
    throw new PortError('PORT_AUDIT_RESUME_MISMATCH', 'audit journal is empty');
  }
  let header: JournalHeader;
  try {
    header = JSON.parse(lines[0]!) as JournalHeader;
  } catch (err) {
    throw new PortError('PORT_AUDIT_RESUME_MISMATCH', `invalid journal header: ${(err as Error).message}`);
  }
  const sameIds =
    Array.isArray(header.expected_ids) &&
    header.expected_ids.length === expected.expectedIds.length &&
    [...header.expected_ids].sort().join('\0') === [...expected.expectedIds].sort().join('\0');

  if (
    header.type !== 'header' ||
    header.tree_oid !== expected.treeOid ||
    header.config_sha !== expected.configSha ||
    header.catalog_sha !== expected.catalogSha ||
    !sameIds
  ) {
    throw new PortError(
      'PORT_AUDIT_RESUME_MISMATCH',
      `journal ${header.run_id ?? path.basename(journalPath)} inputs differ from current tree/config/catalog/mutant IDs`,
    );
  }

  const completed = new Map<string, MutantVerdict>();
  for (let i = 1; i < lines.length; i++) {
    try {
      const rec = JSON.parse(lines[i]!) as JournalEntry;
      if (rec.type === 'result' && rec.verdict?.id) {
        completed.set(rec.verdict.id, rec.verdict);
      }
    } catch {
      // Ignore partial trailing crash line.
    }
  }
  return { runId: header.run_id, journalPath: safePath, completed };
}
