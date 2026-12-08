import type { CheckSummary, Finding } from '../types';
import type { WorkflowJob, WorkflowStep } from '../yaml';
import type { StaticCheckContext } from './ci01-premium-labels';
import { isPrGatingJob } from './pr-scope';

/** Cache actions that cover every installer in a job (Nix store caches hold whatever the job builds). */
const GENERIC_CACHE_ACTIONS = new Set([
  'determinatesystems/magic-nix-cache-action',
  'cachix/install-nix-action',
]);

/** Dedicated cache actions and the one installer each serves. */
const INSTALLER_CACHE_ACTIONS: Record<string, string> = {
  'swatinem/rust-cache': 'cargo',
  'taiki-e/cache-cargo-install-action': 'cargo',
  'mozilla-actions/sccache-action': 'cargo',
};

/** Setup actions with a built-in dependency cache option and the installers that option serves. */
const SETUP_ACTION_INSTALLERS: Record<string, readonly string[]> = {
  'actions/setup-node': ['npm', 'pnpm', 'yarn'],
  'pnpm/action-setup': ['pnpm'],
  'actions/setup-python': ['pip', 'poetry'],
};

/** What an actions/cache `path:` must mention to hold the given installer's downloads. */
const CACHE_PATH_HINTS: Record<string, RegExp> = {
  npm: /npm|node_modules/i,
  pnpm: /pnpm|node_modules/i,
  yarn: /yarn|node_modules/i,
  pip: /pip|venv|site-packages|pypoetry/i,
  poetry: /poetry|venv|pip/i,
  bundler: /bundle|gems?\b/i,
  cargo: /cargo|target|rustup/i,
  go: /go-build|go\/pkg|gopath|gocache|gomodcache|\/go\b/i,
  composer: /composer|vendor/i,
};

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

function isEnabled(value: unknown): boolean {
  return value !== undefined && value !== false && String(value).trim() !== '' && String(value).trim().toLowerCase() !== 'false';
}

/**
 * Does this step cache the given installer's dependencies? A cache for something else
 * (Playwright browsers, build output, another language) must not hide an uncached install.
 * An actions/cache step whose path is missing or a pure expression is given the benefit of the doubt.
 */
function stepCachesInstaller(step: WorkflowStep, installer: string): boolean {
  if (!step.uses) return false;
  const action = step.uses.trim().split('@')[0]!.toLowerCase();
  if (GENERIC_CACHE_ACTIONS.has(action)) return true;
  if (INSTALLER_CACHE_ACTIONS[action] !== undefined) return INSTALLER_CACHE_ACTIONS[action] === installer;
  if (action === 'actions/cache' || action === 'actions/cache/restore') {
    const cachePath = typeof step.with?.path === 'string' ? step.with.path.trim() : '';
    if (!cachePath || /^\$\{\{[^}]*\}\}$/.test(cachePath)) return true;
    return CACHE_PATH_HINTS[installer]?.test(cachePath) ?? false;
  }
  if (action === 'ruby/setup-ruby') return installer === 'bundler' && isEnabled(step.with?.['bundler-cache']);
  if (action === 'actions/setup-go') {
    // actions/setup-go v4+ enables Go module/build caching by default unless cache: false.
    return installer === 'go' && String(step.with?.cache ?? true).toLowerCase() !== 'false';
  }
  const served = SETUP_ACTION_INSTALLERS[action];
  if (!served || !served.includes(installer)) return false;
  const cacheOpt = step.with?.cache;
  // A literal cache: npm|pnpm|yarn|pip|poetry names one installer; any other enabled value is taken as covering.
  if (typeof cacheOpt === 'string' && served.includes(cacheOpt.trim().toLowerCase())) {
    return cacheOpt.trim().toLowerCase() === installer;
  }
  return isEnabled(cacheOpt ?? step.with?.['cache-dependency-path'] ?? step.with?.['enable-cache']);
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
      for (const step of job.steps) {
        const hit = detectNonFastInstallStep(step);
        if (!hit) continue;
        sawInstallJob = true;
        if (job.steps.some((s) => stepCachesInstaller(s, hit.installer))) continue;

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
          evidence: `PR-gating job "${job.id}" runs ${hit.installer} install without an actions/cache or setup-action built-in cache for ${hit.installer}.`,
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
