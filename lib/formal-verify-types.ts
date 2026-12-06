/**
 * Shared types, verdict enums, exit codes, and constants for gstack-formal-verify.
 * Zero external dependencies (Node/Bun builtins only).
 */

export type DetectableToolName = 'tlc' | 'lean' | 'z3' | 'kani';
export type FormalToolName = DetectableToolName | 'cmd';
export type ToolSelection = FormalToolName | 'auto';

export type RunVerdict =
  | 'PROVED'
  | 'COUNTEREXAMPLE'
  | 'TIMEOUT'
  | 'TOOL_ERROR'
  | 'UNAVAILABLE';

export type VacuityVerdict =
  | 'NON_VACUOUS'
  | 'VACUOUS_PASS'
  | 'SPEC_FAILED'
  | 'MUTANT_INCONCLUSIVE'
  | 'UNAVAILABLE';

export type VacuityViolationCode =
  | 'LEAN_SORRY'
  | 'LEAN_SORRY_WARNING'
  | 'LEAN_UNALLOWLISTED_AXIOM'
  | 'LEAN_NO_PROOF_OBLIGATIONS'
  | 'LEAN_AXIOM_PROBE_FAILED'
  | 'TLC_ZERO_DISTINCT_STATES'
  | 'TLC_ZERO_STATES_GENERATED'
  | 'TLC_MISSING_STATE_COUNTS'
  | 'Z3_ASSERT_FALSE'
  | 'Z3_MISSING_CHECK_SAT'
  | 'Z3_NO_ASSERTIONS'
  | 'Z3_CONTRADICTORY_ASSUMPTIONS'
  | 'Z3_ASSUMPTION_PROBE_INCONCLUSIVE'
  | 'Z3_OUTPUT_SPOOF_COMMAND'
  | 'Z3_UNSUPPORTED_INCLUDE'
  | 'Z3_VACUOUS_ASSUMING'
  | 'KANI_ASSUME_FALSE'
  | 'KANI_ZERO_CHECKS'
  | 'KANI_MISSING_CHECK_COUNTS'
  | 'KANI_UNREACHABLE_ASSERTIONS'
  | 'CUSTOM_VACUITY_VIOLATION';

export interface VacuityViolation {
  code: VacuityViolationCode;
  message: string;
  line?: number;
  detail?: string;
}

export interface ToolDetectionEntry {
  tool: DetectableToolName;
  available: boolean;
  version: string | null;
  executable: string | null;
  auxiliary?: Record<string, string | null>;
  install_hint: string;
  env_override: string;
  error?: string | null;
  probeTimedOut?: boolean;
}

export interface DetectResult {
  schema_version: 1;
  kind: 'detect';
  generated_at: string;
  available_tools: DetectableToolName[];
  missing_tools: DetectableToolName[];
  tools: Record<DetectableToolName, ToolDetectionEntry>;
  fallback_guidance: string | null;
}

export interface VerificationStats {
  states_generated?: number;
  distinct_states?: number;
  states_left?: number;
  depth?: number;
  harnesses_checked?: number;
  checks_failed?: number;
  checks_total?: number;
}

export interface VacuityReport {
  passed: boolean;
  violations: VacuityViolation[];
  assumption_consistency?: 'consistent' | 'contradictory' | 'skipped' | 'inconclusive';
}

export interface CounterexampleReport {
  present: boolean;
  summary: string | null;
  truncated: boolean;
}

export interface FormalVerifyReceipt {
  schema_version: 1;
  kind: 'run';
  generated_at: string;
  tool: FormalToolName;
  tool_version: string | null;
  tool_path: string | null;
  spec_path: string;
  spec_sha256: string;
  config_path: string | null;
  config_sha256: string | null;
  allow_axioms: string[];
  bounds: string | null;
  timeout_sec: number;
  elapsed_ms: number;
  exit_code: number | null;
  verdict: RunVerdict;
  reason_code: string | null;
  vacuity: VacuityReport;
  stats: VerificationStats | null;
  counterexample: CounterexampleReport;
  output_excerpt: string;
  install_hint?: string | null;
  receipt_sha256: string;
  hmac_sha256?: string;
}

export interface VacuityCheckReceipt {
  schema_version: 1;
  kind: 'vacuity-check';
  generated_at: string;
  tool: FormalToolName;
  tool_version: string | null;
  spec_path: string;
  spec_sha256: string;
  mutant_path: string;
  mutant_sha256: string;
  verdict: VacuityVerdict;
  reason: string;
  spec_run: FormalVerifyReceipt;
  mutant_run: FormalVerifyReceipt | null;
  receipt_sha256: string;
  hmac_sha256?: string;
}

export interface ExecOutcome {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
  spawnError: string | null;
  stdout: string;
  stderr: string;
  elapsedMs: number;
}

export interface RunOptions {
  tool: ToolSelection;
  spec: string;
  root?: string;
  config?: string;
  timeoutSec?: number;
  bounds?: string;
  out?: string;
  noReceipt?: boolean;
  cmd?: string;
  cmdArgs?: string[];
  allowAxioms?: string[];
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
}

export interface VacuityCheckOptions extends RunOptions {
  mutant: string;
}

export interface RunResult {
  receipt: FormalVerifyReceipt;
  receiptPath: string | null;
  exitCode: number;
}

export interface VacuityCheckResult {
  receipt: VacuityCheckReceipt;
  receiptPath: string | null;
  exitCode: number;
}

export const DETECTABLE_TOOLS: readonly DetectableToolName[] = ['tlc', 'lean', 'z3', 'kani'] as const;

export const EXIT_CODES = {
  OK: 0,
  FAILED: 1,
  ERROR: 2,
  USAGE: 3,
  UNAVAILABLE: 4,
} as const;

export const DEFAULT_TIMEOUT_SEC = 30;
export const MIN_TIMEOUT_SEC = 1;
export const MAX_TIMEOUT_SEC = 3600;
export const MAX_EXCERPT_CHARS = 4096;
export const DETECT_PROBE_TIMEOUT_MS = 5_000;

export const TOOL_INSTALL_HINTS: Record<DetectableToolName, { hint: string; envOverride: string }> = {
  tlc: {
    hint: 'Install Java 17+ and download tla2tools.jar (https://github.com/tlaplus/tlaplus/releases) or install a tlc wrapper on PATH.',
    envOverride: 'GSTACK_FORMAL_TLC_BIN / GSTACK_FORMAL_TLA2TOOLS_JAR',
  },
  lean: {
    hint: 'Install Lean 4 via elan: https://lean-lang.org/install/',
    envOverride: 'GSTACK_FORMAL_LEAN_BIN / GSTACK_FORMAL_LAKE_BIN',
  },
  z3: {
    hint: 'Install Z3 via brew install z3, apt install z3, or https://github.com/Z3Prover/z3/releases',
    envOverride: 'GSTACK_FORMAL_Z3_BIN',
  },
  kani: {
    hint: 'Install Kani for Rust: cargo install --locked kani-verifier && cargo kani setup',
    envOverride: 'GSTACK_FORMAL_KANI_BIN',
  },
};

export const PBT_FALLBACK_GUIDANCE =
  'No formal verifier detected. Install one above, pass --cmd for a custom verifier adapter, or use property-based testing (fast-check, hypothesis, proptest, rapid) to test invariants.';
