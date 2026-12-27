/**
 * pregate/types — the shapes every pre-gate check shares (plan C8). One check
 * per file under lib/pregate/checks/, registered in lib/pregate/index.ts.
 */
import type { PregateCheck, PregateFile } from '../headless-artifacts';
import type { Registry } from '../regen';
import type { RunSource } from '../run-evidence';
import type { PregateConfig } from './config';
import type { Lane } from './workflows';

export type CheckStatus = PregateCheck['status'];
export type Stage = 'preflight' | 'tests';

export interface TouchedFile {
  path: string;
  /** A = added, M = modified, D = deleted, R = renamed (from `renamedFrom`). */
  status: 'A' | 'M' | 'D' | 'R';
  renamedFrom?: string;
  /** True when the change is only in the working tree (uncommitted or untracked). */
  uncommitted: boolean;
}

export interface PregateContext {
  repoRoot: string;
  /** Base branch name without `origin/`. */
  base: string;
  baseRef: string;
  baseSha: string;
  /** merge-base of origin/<base> and HEAD: the diff anchor. */
  mergeBase: string;
  head: string;
  /** Working-tree content fingerprint at the start of the run (bin/gstack-wtree). */
  wtree: string;
  touched: TouchedFile[];
  config: PregateConfig;
  configLabel: string;
  /** Where the policy came from: the base branch, the unreviewed head, the user-owned file, or nowhere (defaults). */
  configKind: 'base' | 'head' | 'user' | 'none';
  /** A `--policy-from head` run with no base or user policy: the head file is a bootstrap, so its `[]` declarations on test folders drop nothing. */
  headBootstrap?: boolean;
  /** The active policy has a `dependencies`, `empty_lanes`, `selection` or `local` key (config LANE_KEYS); false keeps the no-policy lane verdicts. Absent counts as declared. */
  policyDeclaresLanes?: boolean;
  /** This run's scratch directory under the state root (lib/pregate/run-scratch.ts): logs and scan files, never os.tmpdir(). */
  scratch: string;
  /** The policy file to edit: the user-owned path when it is the active policy, else `.gstack/pregate.json`. */
  configFile: string;
  /** sha256 of the user-owned policy's bytes when it is active; recorded as `inputs.policy` (a base copy is pinned by `inputs.base`). */
  configDigest?: string;
  /** The user-owned policy path looked for and absent under the defaults; recorded so verify can tell when one appears. */
  absentUserPolicy?: string;
  /** Set with `absentUserPolicy` when a former bucket of this project (gstack-slug's FORMER_SLUGS) still holds a pregate.json this run does not read. */
  formerUserPolicy?: { slug: string; path: string };
  registry: Registry;
  registryLabel: string;
  lanes: Lane[];
  platform: NodeJS.Platform;
  allowRepoCommands: boolean;
  timeoutMs: number;
  /** Where timeoutMs came from: `--timeout`, `--step-timeout`, `timeout_s from <policy>`, `step_timeout_s from <policy>`, or the 600 s default. */
  timeoutSource?: string;
  /** No output and no CPU activity for this long kills a test-tier process group (`--stall-timeout`, `stall_timeout_s`); 0 disables. */
  stallTimeoutMs: number;
  /** Live stderr lines: per-file progress, heartbeats, the stage result. */
  progress: (line: string) => void;
  /** CPU count and `gstack-config test_backend`: under 8 cores a configured remote gate records an obligation instead of running locally. */
  cores: number;
  testBackend: string;
  policyFrom: 'base' | 'head';
  /** `--from-run`: a Free Tests run whose tree.json files count as passed for this tree (lanes, lib/run-evidence.ts verifyFromRun), with the base branch's run check or why it could not be built. The CI carry sets `runs`, every profile's verified run at this tree (`ref` is the remote gate's, else the first), and their files count together. */
  fromRun?: { ref: string; check: RunSource | { error: string }; runs?: Array<{ ref: string; profile: string }> };
  /** `--no-ci-carry`: false skips the tests stage's automatic --from-run and same-tree guard reuse (lib/ci-carry.ts). */
  ciCarry?: boolean;
  /** Repo-local prior pregate records (current output, .gstack/tmp/pregate.json, .gstack/tmp/pregate-guards.json) eligible for strict same-tree guard reuse and failure veto. */
  priorPregateFiles?: PregateFile[];
  /** Veto-only prior pregate records (.git/gstack/pregate-*.json and the by-tree mirror); never grant reuse, only veto stale passes. */
  vetoPregateFiles?: PregateFile[];
  /** True when any existing prior/veto pregate file was unreadable or corrupt, disabling guard reuse fail-closed. */
  guardReuseBlocked?: boolean;
  /** Live loader called inside guardsCheck right before reuse lookup so concurrent writes during earlier stage-1 checks are visible. */
  loadGuardReuseFiles?: () => { prior: PregateFile[]; veto: PregateFile[]; blocked: boolean };
  /** `--remote`: run the declared remote gate now, under this spend cap. */
  remote: { spendCapUsd: number } | null;
  env: NodeJS.ProcessEnv;
  /** `--explain`: checks append provenance lines here. */
  explain: string[];
}

export interface RemoteObligation {
  /** `<workflow file>/<job id>`. */
  lane: string;
  platform: string;
  workflow: string;
  job: string;
  /** Test files this machine cannot run that the touched files select. */
  tests: string[];
  /** What clears it: a run URL or an evidence-bundle lane label, recorded by `gstack-pregate clear`. */
  receipt: string | null;
  cleared_by?: string;
  /** The exact command that discharges the obligation (a small machine's remote gate). */
  command?: string;
}

export interface CheckResult extends PregateCheck {
  stage: Stage;
  /** The input identity the check ran against (tree, selection, registry source). */
  inputs: Record<string, string>;
  /** Exact command or edit an author runs; present on fail/warn/incomplete. */
  fix?: string;
  /** Result code the detail line ends with. */
  code?: string;
  /** Per-file or per-item lines for the table body. */
  lines?: string[];
  /** Byte range inside `log` for the failing subprocess chunk (in-memory only; omitted from pregate.json). */
  logRange?: { start: number; end: number };
  remote?: RemoteObligation[];
  /** Declared test-tree / local_skip globs deferred to their own CI tier (attached before --from-run reuse filtering). */
  deferred?: string[];
  /** True when the original lane selection had zero local tests and only deferred/remote tiers. */
  deferredOnly?: boolean;
  /** Selected local test files dropped because the declared runner does not support their language (not run, not covered, not owned by CI). */
  unsupported?: string[];
  /** True when the declared runner dropped every selected local test file so no local test ran. */
  unsupportedOnly?: boolean;
  /** With `cause: 'environment'` (declared on PregateCheck): the kind and the line that proves it. */
  environment?: EnvironmentCause;
}

export type EnvironmentKind = 'missing-binary' | 'arg-limit' | 'network' | 'quota' | 'disk' | 'runtime' | 'tool';
/** How the cause was established: `launch` (the command could not start, its binary is off PATH, the runtime or a gstack tool refused), or `output` (a rule matched the command's text before any test was counted, which the diff's own output could have written). */
export type EnvironmentProof = 'launch' | 'output';
export interface EnvironmentCause { kind: EnvironmentKind; evidence: string; proof: EnvironmentProof }

export interface CheckDef {
  id: string;
  stage: Stage;
  tier: 1 | 2;
  /** `secrets` and required lanes can never be downgraded to warn. */
  downgradable: boolean;
  /** True when the check executes commands the repo declares (pin files or its test runner). */
  needsRepoCommands: boolean;
  run(ctx: PregateContext): CheckResult | Promise<CheckResult>;
}
