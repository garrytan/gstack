/** The codes gstack stops a branch with for good, each as it can open a stop's reason. */
export const LASTING_CODES = [
  'stop_critical_defect', 'stop_captain_rescope', 'stop_churning', 'stop_severe_regression', 'stop_scope_drift', 'stop_anti_hindsight_violation',
  'stop_counter_reset', 'stop_objective_cost_ceiling', 'stop_objective_elapsed_ceiling', 'stop_retroactive_unlock_forbidden',
  'anti_hindsight_violation', 'invalid_persisted_policy', 'invalid_project_slug',
] as const;
