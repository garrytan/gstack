import { HARD_MAX_OUTPUT_BYTES, PortError } from './types';

/** Config sections for plan hints, the parity oracle, and the gap ratchet. */
function gateSectionSchemas(): Record<string, unknown> {
  return {
    plan_hints: {
      type: 'object',
      additionalProperties: false,
      properties: {
        co_land: { type: 'array', items: { type: 'array', minItems: 2, items: { type: 'string', minLength: 1 } } },
        land_after: {
          type: 'array',
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['path', 'after'],
            properties: { path: { type: 'string', minLength: 1 }, after: { type: 'string', minLength: 1 } },
          },
        },
      },
    },
    parity: {
      type: 'object',
      additionalProperties: false,
      properties: {
        arm_cmd: { $ref: '#/$defs/commandSpec' },
        cases_file: { type: 'string', minLength: 1 },
        line_endings: { enum: ['exact', 'lf'] },
        expiry_warn_days: { type: 'integer', minimum: 1 },
        refusal_pattern: { type: 'string', minLength: 1 },
        tolerances: { type: 'array', items: { type: 'object' } },
      },
    },
    gaps: {
      type: 'object',
      additionalProperties: false,
      properties: {
        baseline_file: { type: 'string', minLength: 1 },
        accept_new_rows: { enum: ['never', 'label', 'codeowners'] },
        accept_known_gap_rows: { enum: ['never', 'label', 'codeowners'] },
        accept_label: { type: 'string', minLength: 1 },
      },
    },
    guards: {
      type: 'object',
      additionalProperties: false,
      properties: {
        accept_revert_label: { type: ['string', 'null'], minLength: 1 },
      },
    },
  };
}

function configSchema(): Record<string, unknown> {
  return {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    title: 'gstack-port configuration (.gstack/port.json)',
    type: 'object',
    additionalProperties: false,
    required: ['schema_version', 'base_branch', 'trunk_branch', 'paths'],
    properties: {
      schema_version: { const: 1 },
      base_branch: { type: 'string', minLength: 1 },
      trunk_branch: { type: 'string', minLength: 1 },
      paths: {
        type: 'object',
        additionalProperties: false,
        required: ['port_paths'],
        properties: {
          port_paths: { type: 'array', minItems: 1, items: { type: 'string', minLength: 1 } },
          port_named_globs: { type: 'array', items: { type: 'string', minLength: 1 } },
          shared_paths: { type: 'array', items: { type: 'string', minLength: 1 } },
          test_globs: { type: 'array', items: { type: 'string', minLength: 1 } },
          fixture_globs: { type: 'array', items: { type: 'string', minLength: 1 } },
          lockfile_globs: { type: 'array', items: { type: 'string', minLength: 1 } },
          strict_globs: { type: 'array', items: { type: 'string', minLength: 1 } },
          guard_globs: { type: 'array', items: { type: 'string', minLength: 1 } },
          binary_source_allow_globs: { type: 'array', items: { type: 'string', minLength: 1 } },
        },
      },
      limits: {
        type: 'object',
        additionalProperties: false,
        properties: {
          cap_source_lines: { type: 'integer', minimum: 1, default: 5000 },
          line_count_mode: { enum: ['changed', 'added'], default: 'changed' },
          max_open_slices: { type: 'integer', minimum: 1, default: 4 },
          gap_warn_slices: { type: 'integer', minimum: 1, default: 2 },
          sync_hours: { type: 'number', exclusiveMinimum: 0, default: 4 },
          ref_stale_hours: { type: 'number', exclusiveMinimum: 0, default: 12 },
          max_base_behind: { type: ['integer', 'null'], minimum: 0, default: 0 },
        },
      },
      arms: {
        type: 'object',
        additionalProperties: false,
        required: ['reference_arm', 'port_arms'],
        properties: {
          reference_arm: { type: 'string', minLength: 1 },
          port_arms: { type: 'array', minItems: 1, items: { type: 'string', minLength: 1 } },
        },
      },
      ci_parity: {
        type: 'object',
        additionalProperties: false,
        required: ['globs'],
        properties: {
          globs: { type: 'array', minItems: 1, items: { type: 'string', minLength: 1 } },
          require_per_slice: { type: 'boolean', default: true },
          workflow_globs: { type: 'array', items: { type: 'string', minLength: 1 } },
        },
      },
      member_map: { type: 'array', items: { $ref: '#/$defs/member' } },
      member_map_file: { type: 'string', minLength: 1 },
      commands: {
        type: 'object',
        additionalProperties: false,
        properties: {
          setup_cmd: { $ref: '#/$defs/commandSpec' },
          build_cmd: { $ref: '#/$defs/commandSpec' },
          deps_cmd: { $ref: '#/$defs/commandSpec' },
          parity_test_cmd: { $ref: '#/$defs/commandSpec' },
          gap_cmd: { $ref: '#/$defs/commandSpec' },
          mutants_cmd: { $ref: '#/$defs/commandSpec' },
          env_passthrough: { type: 'array', items: { type: 'string', minLength: 1 } },
          max_output_bytes: { type: 'integer', minimum: 1024, maximum: HARD_MAX_OUTPUT_BYTES },
          timeout_ms: { type: 'integer', minimum: 1 },
          build_cache_env: { type: 'object', additionalProperties: { type: 'string' } },
          edges_cmd: { $ref: '#/$defs/commandSpec' },
          verify_cmd: { $ref: '#/$defs/commandSpec' },
          smoke_cmd: { $ref: '#/$defs/commandSpec' },
          verify_scope: { enum: ['all', 'port_paths'] },
          verify_skips_tests: { type: 'boolean' },
        },
      },
      ...gateSectionSchemas(),
      audit: {
        type: 'object',
        additionalProperties: false,
        properties: {
          mutants_file: { type: 'string', minLength: 1 },
          timeout_ms: { type: 'integer', minimum: 1 },
          build_cache_env: { type: 'object', additionalProperties: { type: 'string' } },
          arm_env_var: { type: 'string', minLength: 1 },
        },
      },
    },
    $defs: {
      commandSpec: {
        type: 'object',
        additionalProperties: false,
        required: ['argv'],
        properties: {
          argv: { type: 'array', minItems: 1, items: { type: 'string', minLength: 1 } },
          cwd: { type: 'string', minLength: 1 },
          timeout_ms: { type: 'integer', minimum: 1 },
          env: { type: 'object', additionalProperties: { type: 'string' } },
          bun_config: { type: 'string', minLength: 1 },
        },
      },
      member: {
        type: 'object',
        additionalProperties: false,
        required: ['id', 'paths'],
        properties: {
          id: { type: 'string', minLength: 1 },
          paths: { type: 'array', minItems: 1, items: { type: 'string', minLength: 1 } },
          depends_on: { type: 'array', items: { type: 'string', minLength: 1 } },
          parity_files: { type: 'array', items: { type: 'string', minLength: 1 } },
          strict: { type: 'boolean' },
          description: { type: 'string' },
        },
      },
    },
  };
}

function mutantsSchema(): Record<string, unknown> {
  return {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    title: 'gstack-port declarative mutant catalog',
    type: 'object',
    required: ['mutants'],
    properties: {
      mutants: {
        type: 'array',
        items: {
          type: 'object',
          required: ['id', 'file'],
          properties: {
            id: { type: 'string', minLength: 1 },
            file: { type: 'string', minLength: 1 },
            description: { type: 'string' },
            find: { type: 'string' },
            replace: { type: 'string' },
            patch: { type: 'string' },
            equivalent: { type: 'boolean' },
            equivalent_reason: { type: 'string' },
            timeout_ms: { type: 'integer', minimum: 1 },
            arm: { type: 'string' },
          },
        },
      },
    },
  };
}

function memberMapSchema(): Record<string, unknown> {
  return {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    title: 'gstack-port external member map',
    type: 'array',
    items: {
      type: 'object',
      additionalProperties: false,
      required: ['id', 'paths'],
      properties: {
        id: { type: 'string', minLength: 1 },
        paths: { type: 'array', minItems: 1, items: { type: 'string', minLength: 1 } },
        depends_on: { type: 'array', items: { type: 'string', minLength: 1 } },
        parity_files: { type: 'array', items: { type: 'string', minLength: 1 } },
        strict: { type: 'boolean' },
        description: { type: 'string' },
      },
    },
  };
}

function envelopeSchema(kind: string): Record<string, unknown> {
  return {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    title: `gstack-port ${kind} JSON output envelope`,
    type: 'object',
    required: ['schema_version', 'command', 'ok', 'exit_code', 'config_source', 'trust', 'refs'],
    properties: {
      schema_version: { const: 1 },
      command: { type: 'string' },
      ok: { type: 'boolean' },
      exit_code: { enum: [0, 1, 2, 3, 4, 70] },
      config_source: { type: 'string' },
      trust: { enum: ['base', 'worktree'] },
      refs: {
        type: 'object',
        required: ['base', 'base_sha', 'trunk', 'trunk_sha', 'shallow'],
        properties: {
          base: { type: ['string', 'null'] },
          base_sha: { type: ['string', 'null'] },
          trunk: { type: ['string', 'null'] },
          trunk_sha: { type: ['string', 'null'] },
          shallow: { type: 'boolean' },
        },
      },
      warnings: { type: 'array', items: { type: 'string' } },
      structured_warnings: {
        type: 'array',
        items: {
          type: 'object',
          required: ['code', 'message'],
          properties: { code: { type: 'string' }, message: { type: 'string' } },
        },
      },
      result: { type: 'object' },
      error: { type: 'object' },
    },
  };
}

export function getPortJsonSchema(kind: string): Record<string, unknown> {
  if (kind === 'config') return configSchema();
  if (kind === 'mutants') return mutantsSchema();
  if (kind === 'member-map') return memberMapSchema();
  if (['envelope', 'plan', 'cut', 'status', 'check-slice', 'sync', 'audit'].includes(kind)) {
    return envelopeSchema(kind);
  }
  throw new PortError(
    'PORT_USAGE',
    `unknown schema kind "${kind}" (expected config, mutants, member-map, envelope, plan, cut, status, check-slice, sync, or audit)`,
  );
}
