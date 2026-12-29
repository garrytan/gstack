import type { CommandSpec } from './types';

/** Expands {name} placeholders inside a command's declared env values, so a run can point HOME or a data root at a fresh directory. */
export function expandSpecEnv(spec: CommandSpec, vars: Readonly<Record<string, string>>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(spec.env ?? {})) {
    out[key] = value.replace(/\{([a-zA-Z0-9_]+)\}/g, (whole, name: string) => vars[name] ?? whole);
  }
  return out;
}
