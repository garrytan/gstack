#!/usr/bin/env -S bun --no-env-file --config=/dev/null --tsconfig-override=/dev/null
/**
 * gstack-repo-trap-scan — static, read-only scanner for supply-chain and
 * prompt-injection traps in untrusted repositories (invoked by
 * `bin/gstack-doctor --scan-repo [path] [--json]`).
 *
 * Usage:
 *   gstack-repo-trap-scan [--json] [--] [path]
 *
 * Exit codes:
 *   0  clean (0 findings, 0 warnings)
 *   1  findings detected or fail-closed warning (unreadable/truncated/malformed)
 *   2  usage error (invalid flag, extra argument, or missing/non-directory path)
 */
import { formatRepoTrapJson, formatRepoTrapReport, scanRepo, ScanUsageError } from '../lib/repo-trap-scan';

const USAGE = 'Usage: gstack-doctor --scan-repo [path] [--json]';

function main(): void {
  const args = process.argv.slice(2);
  let json = false;
  let targetPath: string | null = null;
  let endOfFlags = false;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (!endOfFlags) {
      if (arg === '-h' || arg === '--help') {
        process.stdout.write(USAGE + '\n');
        process.exitCode = 0;
        return;
      }
      if (arg === '--json') {
        json = true;
        continue;
      }
      if (arg === '--') {
        endOfFlags = true;
        continue;
      }
      if (arg.startsWith('-')) {
        process.stderr.write(`gstack-doctor --scan-repo: unknown option '${arg}'\n${USAGE}\n`);
        process.exitCode = 2;
        return;
      }
    }
    if (targetPath !== null) {
      process.stderr.write(`gstack-doctor --scan-repo: unexpected extra argument '${arg}'\n${USAGE}\n`);
      process.exitCode = 2;
      return;
    }
    targetPath = arg;
  }

  try {
    const result = scanRepo(targetPath ?? process.cwd());
    const output = json ? formatRepoTrapJson(result) : formatRepoTrapReport(result);
    process.stdout.write(output);
    process.exitCode = result.ok ? 0 : 1;
  } catch (err) {
    if (err instanceof ScanUsageError) {
      process.stderr.write(`gstack-doctor --scan-repo: ${err.message}\n`);
      process.exitCode = 2;
      return;
    }
    process.stderr.write(`gstack-doctor --scan-repo: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
  }
}

main();
