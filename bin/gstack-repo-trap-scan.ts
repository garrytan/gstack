#!/usr/bin/env -S bun --no-env-file --config=/dev/null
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
import { formatRepoTrapReport, scanRepo, ScanUsageError } from '../lib/repo-trap-scan';

const USAGE = 'Usage: gstack-doctor --scan-repo [path] [--json]';

const args = process.argv.slice(2);
let json = false;
let targetPath: string | null = null;
let endOfFlags = false;

for (let i = 0; i < args.length; i++) {
  const arg = args[i]!;
  if (!endOfFlags) {
    if (arg === '-h' || arg === '--help') {
      console.log(USAGE);
      process.exit(0);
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
      console.error(`gstack-doctor --scan-repo: unknown option '${arg}'`);
      console.error(USAGE);
      process.exit(2);
    }
  }
  if (targetPath !== null) {
    console.error(`gstack-doctor --scan-repo: unexpected extra argument '${arg}'`);
    console.error(USAGE);
    process.exit(2);
  }
  targetPath = arg;
}

try {
  const result = scanRepo(targetPath ?? process.cwd());
  if (json) {
    process.stdout.write(JSON.stringify(result, null, 2) + '\n');
  } else {
    process.stdout.write(formatRepoTrapReport(result));
  }
  process.exit(result.ok ? 0 : 1);
} catch (err) {
  if (err instanceof ScanUsageError) {
    console.error(`gstack-doctor --scan-repo: ${err.message}`);
    process.exit(2);
  }
  console.error(`gstack-doctor --scan-repo: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}
