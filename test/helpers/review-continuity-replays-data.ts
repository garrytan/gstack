/**
 * Offline replay datasets for test/review-continuity-replays.test.ts.
 *
 * Kept under test/helpers/ (consumed only by free tests) so adding or editing
 * these offline characterization fixtures never touches test/helpers/free-fixtures-data.ts
 * or expands paid PR eval selection.
 */

export interface RebaseChainScenario {
  readonly task_id: string;
  readonly chain_branches: readonly [string, string, string, string];
  readonly feature_file: string;
  readonly main_advance_file: string;
  readonly secondary_file: string;
  readonly unresolved_finding: {
    readonly id: string;
    readonly file: string;
    readonly line: number;
    readonly fingerprint: string;
    readonly severity: 'CRITICAL';
    readonly summary: string;
    readonly blocking: true;
    readonly action: 'open';
  };
}

export const PR_CHAIN_5626_5637_DATA: { readonly rebase_scenario: RebaseChainScenario } = {
  rebase_scenario: {
    task_id: 'TASK-REBASE-5637',
    chain_branches: [
      'feat/continuity-chain-5626',
      'feat/continuity-chain-5632',
      'feat/continuity-chain-5635',
      'feat/continuity-chain-5637',
    ],
    feature_file: 'src/service.ts',
    main_advance_file: 'docs/release-notes.md',
    secondary_file: 'src/notes.ts',
    unresolved_finding: {
      id: 'p1/specialist-batched#1',
      file: 'src/service.ts',
      line: 2,
      fingerprint: 'src/service.ts:2:missing-null-guard',
      severity: 'CRITICAL',
      summary: 'missing null check before dereference',
      blocking: true,
      action: 'open',
    },
  },
};

export interface FindingsRowFixture {
  readonly id: string;
  readonly ledger_id: string;
  readonly fingerprint: string;
  readonly path: string;
  readonly line: number;
  readonly severity: 'critical' | 'informational';
  readonly blocking: boolean;
  readonly action: 'open' | 'fixed';
  readonly disposition: 'open' | 'fixed';
  readonly raised_by: string;
  readonly locus: 'diff';
}

export const FINDINGS_CONTRACT_5630_5633_DATA = {
  open_findings_rows: [
    {
      id: 'p1/specialist-batched#1',
      ledger_id: 'p1/specialist-batched#1',
      fingerprint: 'src/render.ts:1:render-bug',
      path: 'src/render.ts',
      line: 1,
      severity: 'critical',
      blocking: true,
      action: 'open',
      disposition: 'open',
      raised_by: 'specialist-batched',
      locus: 'diff',
    },
    {
      id: 'p1/red-team#1',
      ledger_id: 'p1/red-team#1',
      fingerprint: 'src/probe.ts:1:probe-note',
      path: 'src/probe.ts',
      line: 1,
      severity: 'informational',
      blocking: false,
      action: 'fixed',
      disposition: 'fixed',
      raised_by: 'red-team',
      locus: 'diff',
    },
  ] satisfies readonly FindingsRowFixture[],
  resolved_findings_rows: [
    {
      id: 'p1/specialist-batched#1',
      ledger_id: 'p1/specialist-batched#1',
      fingerprint: 'src/render.ts:1:render-bug',
      path: 'src/render.ts',
      line: 1,
      severity: 'critical',
      blocking: true,
      action: 'fixed',
      disposition: 'fixed',
      raised_by: 'specialist-batched',
      locus: 'diff',
    },
    {
      id: 'p1/red-team#1',
      ledger_id: 'p1/red-team#1',
      fingerprint: 'src/probe.ts:1:probe-note',
      path: 'src/probe.ts',
      line: 1,
      severity: 'informational',
      blocking: false,
      action: 'fixed',
      disposition: 'fixed',
      raised_by: 'red-team',
      locus: 'diff',
    },
  ] satisfies readonly FindingsRowFixture[],
  commit_trailers: [
    'Review-Finding: p1/specialist-batched#1 reader=specialist-batched',
    'Review-Finding: p1/red-team#1 reader=red-team',
  ] as const,
  voice_reconciliation: {
    head1: '1111111111111111111111111111111111111111',
    tree1: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    head2: '2222222222222222222222222222222222222222',
    tree2: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
  },
};

export type CandidateRelation =
  | 'same_head_same_tree'
  | 'new_head_same_tree_amend'
  | 'strict_descendant_new_tree_clean'
  | 'unrelated_non_ancestor_clean';

export interface StopKindSpec {
  readonly id: string;
  readonly source: 'stop' | 'cap-refusal';
  readonly reason: string;
  readonly explicit_human_stop: boolean;
  readonly reversible_opt_out: boolean;
  readonly expect_hard_permanent: boolean;
  readonly expect_permanent: boolean;
  readonly expect_unconditional_permanent: boolean;
  readonly expect_reversible_cap: boolean;
  readonly expect_preserved_machine_local: boolean;
  readonly expect_blocked_by_relation: Record<CandidateRelation, boolean>;
}

export const STOP_LOOP_PARITY_MATRIX_DATA = {
  oscillating_sequences: {
    six_pass_oscillation: [11, 6, 2, 4, 5, 5] as const,
    four_pass_rebound: [2, 1, 4, 3] as const,
  },
  candidate_relations: [
    'same_head_same_tree',
    'new_head_same_tree_amend',
    'strict_descendant_new_tree_clean',
    'unrelated_non_ancestor_clean',
  ] as readonly CandidateRelation[],
  stop_kinds: [
    {
      id: 'stop_captain_rescope',
      source: 'stop',
      reason: 'stop_captain_rescope: blocking count increased',
      explicit_human_stop: false,
      reversible_opt_out: false,
      expect_hard_permanent: true,
      expect_permanent: true,
      expect_unconditional_permanent: false,
      expect_reversible_cap: false,
      expect_preserved_machine_local: false,
      expect_blocked_by_relation: {
        same_head_same_tree: true,
        new_head_same_tree_amend: true,
        strict_descendant_new_tree_clean: false,
        unrelated_non_ancestor_clean: true,
      },
    },
    {
      id: 'stop_churning',
      source: 'cap-refusal',
      reason: 'stop_churning: repeated churn on unchanged surface',
      explicit_human_stop: false,
      reversible_opt_out: false,
      expect_hard_permanent: false,
      expect_permanent: false,
      expect_unconditional_permanent: false,
      expect_reversible_cap: false,
      expect_preserved_machine_local: true,
      expect_blocked_by_relation: {
        same_head_same_tree: true,
        new_head_same_tree_amend: true,
        strict_descendant_new_tree_clean: false,
        unrelated_non_ancestor_clean: false,
      },
    },
    {
      id: 'pr_round_cap_fixed2',
      source: 'cap-refusal',
      reason: 'PR_ROUND_CAP: reached the 2-round review cap (2/2) under review_cap_mode=fixed2',
      explicit_human_stop: false,
      reversible_opt_out: true,
      expect_hard_permanent: false,
      expect_permanent: false,
      expect_unconditional_permanent: false,
      expect_reversible_cap: true,
      expect_preserved_machine_local: false,
      expect_blocked_by_relation: {
        same_head_same_tree: true,
        new_head_same_tree_amend: true,
        strict_descendant_new_tree_clean: false,
        unrelated_non_ancestor_clean: false,
      },
    },
    {
      id: 'explicit_human_stop',
      source: 'stop',
      reason: 'owner requested stop pending redesign',
      explicit_human_stop: true,
      reversible_opt_out: false,
      expect_hard_permanent: true,
      expect_permanent: true,
      expect_unconditional_permanent: true,
      expect_reversible_cap: false,
      expect_preserved_machine_local: false,
      expect_blocked_by_relation: {
        same_head_same_tree: true,
        new_head_same_tree_amend: true,
        strict_descendant_new_tree_clean: true,
        unrelated_non_ancestor_clean: true,
      },
    },
    {
      id: 'stop_critical_defect_open',
      source: 'stop',
      reason: 'stop_critical_defect: unresolved security blocker',
      explicit_human_stop: false,
      reversible_opt_out: false,
      expect_hard_permanent: true,
      expect_permanent: true,
      expect_unconditional_permanent: true,
      expect_reversible_cap: false,
      expect_preserved_machine_local: false,
      expect_blocked_by_relation: {
        same_head_same_tree: true,
        new_head_same_tree_amend: true,
        strict_descendant_new_tree_clean: true,
        unrelated_non_ancestor_clean: true,
      },
    },
    {
      id: 'stop_anti_hindsight_violation',
      source: 'stop',
      reason: 'stop_anti_hindsight_violation: future timestamp detected',
      explicit_human_stop: false,
      reversible_opt_out: false,
      expect_hard_permanent: true,
      expect_permanent: true,
      expect_unconditional_permanent: true,
      expect_reversible_cap: false,
      expect_preserved_machine_local: false,
      expect_blocked_by_relation: {
        same_head_same_tree: true,
        new_head_same_tree_amend: true,
        strict_descendant_new_tree_clean: true,
        unrelated_non_ancestor_clean: true,
      },
    },
  ] satisfies readonly StopKindSpec[],
};

export const UNFINISHED_OBLIGATION_5544_DATA = {
  branch: 'feat/main-sync-obligation-guard',
  feature_file: 'src/auditor.ts',
  sync_conflict_file: 'src/ratchet-snapshot.ts',
  open_finding: {
    id: 'p1/specialist-batched#1',
    file: 'src/auditor.ts',
    line: 5,
    fingerprint: 'src/auditor.ts:5:unchecked-exit-code',
    severity: 'CRITICAL' as const,
    summary: 'unchecked subprocess exit code',
    blocking: true as const,
    action: 'open' as const,
  },
};
