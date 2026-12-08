import type { CheckSummary, Finding } from '../types';
import type { WorkflowJob, WorkflowStep } from '../yaml';
import type { StaticCheckContext } from './ci01-premium-labels';
import { isPrGatingJob } from './pr-scope';

const DEDICATED_CACHE_ACTIONS = new Set([
  'actions/cache',
  'actions/cache/restore',
  'swatinem/rust-cache',
  'taiki-e/cache-cargo-install-action',
  'mozilla-actions/sccache-action',
  'determinatesystems/magic-nix-cache-action',
  'cachix/install-nix-action',
]);

const SETUP_ACTIONS_WITH_CACHE_OPT = new Set([
  'actions/setup-node',
  'actions/setup-python',
  'actions/setup-java',
  'actions/setup-dotnet',
  'oven-sh/setup-bun',
  'pnpm/action-setup',
]);

const RUNNER_TEMP_BOOTSTRAP_RE = /(?:\$\{?RUNNER_TEMP\}?|\$\{\{\s*runner\.temp\s*\}\})/i;

interface InstallerMatch {
  installer: string;
  lockfileHint: string;
}

const NON_FAST_INSTALLER_PATTERNS: Array<{ re: RegExp; installer: string; lockfileHint: string }> = [
  { re: /(?:^|[;&|\n])\s*npm\s+(?:ci(?=\s|$|[;&|])|install(?!(?:\s+--?[^\s;&|]+)*\s+(?:-g|--global)(?=\s|$|[;&|]))(?=\s|$|[;&|]))/m, installer: 'npm', lockfileHint: 'actions/setup-node with cache: npm (package-lock.json)' },
  { re: /(?:^|[;&|\n])\s*pnpm\s+(?:i|install)(?=\s|$|[;&|])/m, installer: 'pnpm', lockfileHint: 'actions/setup-node with cache: pnpm (pnpm-lock.yaml)' },
  { re: /(?:^|[;&|\n])\s*yarn(?:\s+install)?(?=\s+--|\s*$|\s*[;&|])/m, installer: 'yarn', lockfileHint: 'actions/setup-node with cache: yarn (yarn.lock)' },
  { re: /(?:^|[;&|\n])\s*(?:pip3?|python3?\s+-m\s+pip)\s+install\b[^\n]*(?:-r\b|--requirement\b|-e\b|\.(?:\s|$|[;&|]))/m, installer: 'pip', lockfileHint: 'actions/setup-python with cache: pip (requirements*.txt / pyproject.toml)' },
  { re: /(?:^|[;&|\n])\s*poetry\s+install(?=\s|$|[;&|])/m, installer: 'poetry', lockfileHint: 'actions/setup-python with cache: poetry (poetry.lock)' },
  { re: /(?:^|[;&|\n])\s*bundle\s+install(?=\s|$|[;&|])/m, installer: 'bundler', lockfileHint: 'ruby/setup-ruby with bundler-cache: true (Gemfile.lock)' },
  { re: /(?:^|[;&|\n])\s*cargo\s+(?:build|test|check|fetch|clippy)(?=\s|$|[;&|])/m, installer: 'cargo', lockfileHint: 'Swatinem/rust-cache or actions/cache keyed on hashFiles("**/Cargo.lock")' },
  { re: /(?:^|[;&|\n])\s*go\s+(?:build|test|mod\s+download)(?=\s|$|[;&|])/m, installer: 'go', lockfileHint: 'actions/setup-go with cache: true (go.sum)' },
  { re: /(?:^|[;&|\n])\s*composer\s+install(?=\s|$|[;&|])/m, installer: 'composer', lockfileHint: 'actions/cache keyed on hashFiles("composer.lock")' },
];

function jobHasDependencyCache(job: WorkflowJob): boolean {
  for (const step of job.steps) {
    if (!step.uses) continue;
    const action = step.uses.trim().split('@')[0]!.toLowerCase();
    if (DEDICATED_CACHE_ACTIONS.has(action)) return true;
    if (action.startsWith('gradle/actions/setup-gradle')) return true;
    if (action === 'ruby/setup-ruby') {
      const bc = step.with?.['bundler-cache'];
      if (bc === true || String(bc ?? '').toLowerCase() === 'true') return true;
    }
    if (action === 'actions/setup-go') {
      const c = step.with?.cache;
      // actions/setup-go v4+ enables Go module/build caching by default unless cache: false.
      if (c === undefined || c === true || String(c).toLowerCase() !== 'false') return true;
    }
    if (SETUP_ACTIONS_WITH_CACHE_OPT.has(action)) {
      const c = step.with?.cache ?? step.with?.['cache-dependency-path'] ?? step.with?.['enable-cache'];
      if (c !== undefined && c !== false && String(c).trim() !== '' && String(c).trim().toLowerCase() !== 'false') {
        return true;
      }
    }
  }
  return false;
}

function stripShellCommentLines(script: string): string {
  return script
    .split(/\r?\n/)
    .filter((line) => !line.trimStart().startsWith('#'))
    .join('\n');
}

function detectNonFastInstallStep(step: WorkflowStep): InstallerMatch | null {
  if (!step.run) return null;
  const cleaned = stripShellCommentLines(step.run);
  // Exempt RUNNER_TEMP tool-bootstrap installs (such as installing gstack CLI into $RUNNER_TEMP).
  if (RUNNER_TEMP_BOOTSTRAP_RE.test(cleaned)) return null;
  for (const p of NON_FAST_INSTALLER_PATTERNS) {
    if (p.re.test(cleaned)) {
      return { installer: p.installer, lockfileHint: p.lockfileHint };
    }
  }
  return null;
}

/** Build a canonical suppression key for runtime CI-14 install-duration verification. */
export function ci14StaticJobKey(repo: string | undefined, file: string, jobId: string): string {
  return `${(repo ?? '').toLowerCase()}::${file}::${jobId}`;
}

/** Extract (workflowPath, jobId) from a static CI-14 missing-cache finding fingerprint. */
export function extractCi14StaticJobRef(finding: Finding): { file: string; jobId: string } | null {
  if (finding.id !== 'CI-14' || !finding.fingerprint.endsWith(':missing-cache')) return null;
  const m = finding.fingerprint.match(/:jobs\.([^:]+):[^:]+:missing-cache$/);
  if (!m) return null;
  return { file: finding.file, jobId: m[1]! };
}

/**
 * CI-14 (static): PR-gating job runs a non-fast dependency installer without lockfile-keyed caching.
 * Statically exempts fast native installers (bun install, uv sync) and RUNNER_TEMP tool bootstraps.
 */
export function runCi14Static(ctx: StaticCheckContext): { summary: CheckSummary; findings: Finding[] } {
  const findings: Finding[] = [];
  let sawInstallJob = false;

  for (const wf of ctx.workflows) {
    for (const job of Object.values(wf.jobs)) {
      if (!isPrGatingJob(wf, job)) continue;
      const hasCache = jobHasDependencyCache(job);

      for (const step of job.steps) {
        const hit = detectNonFastInstallStep(step);
        if (!hit) continue;
        sawInstallJob = true;
        if (hasCache) break;

        findings.push({
          id: 'CI-14',
          fingerprint: `CI-14:${wf.file}:jobs.${job.id}:${step.stableId}:missing-cache`,
          severity: 'medium',
          status: 'open',
          category: 'cache-missing',
          title: `Uncached ${hit.installer} dependency install in PR-gating job "${job.id}"`,
          file: wf.file,
          key_path: `jobs.${job.id}.steps[${step.index}].run`,
          line: step.line ?? job.line,
          evidence: `PR-gating job "${job.id}" runs ${hit.installer} install without actions/cache or setup-action built-in cache.`,
          recommendation: `Add lockfile-keyed dependency caching (${hit.lockfileHint}) and verify install latency drops under gstack-ci-audit speed.`,
        });
        break;
      }
    }
  }

  return {
    summary: {
      id: 'CI-14',
      status: !sawInstallJob ? 'not_applicable' : findings.length > 0 ? 'findings' : 'pass',
      findings_count: findings.length,
      note: !sawInstallJob ? 'No PR-gating non-fast dependency install steps found.' : undefined,
    },
    findings,
  };
}
