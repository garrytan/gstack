#!/usr/bin/env bun
/**
 * Starts a run the way gstack 1.113.1.0 and earlier started `next --kind feature`: one merged Eng reviewer, two or
 * three seats when the plan was high risk. No current flag starts one, but a run directory from an older version must
 * still open and finish, so the tests that pin that path build it here and let the shipped command continue it.
 *
 *   bun test/helpers/older-lean-run.ts <next|run> --out <dir> --plan <file> --kind feature [the flags next takes]
 */
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { initRun, type InitOptions } from '../../lib/autoplan-run';
import { shadowSwitch } from '../../lib/autoplan-shadow';
import type { AmbitionLevel, CrossfireMode } from '../../lib/autoplan-crossfire';
import { writeState, type RunState } from '../../lib/autoplan-state';

const AUTOPLAN = path.resolve(import.meta.dir, '..', '..', 'bin', 'gstack-autoplan');
export const OLDER_LEAN_RUN = path.resolve(import.meta.dir, 'older-lean-run.ts');

export function initOlderLeanRun(o: InitOptions): RunState {
  // An explicit mode skips the two-voice minimum --full gives a small plan; the older run started one reader there.
  const state = initRun({ ...o, full: true, crossfireExplicit: true });
  for (const p of ['ceo', 'design', 'dx']) state.phases[p] = { skipped: 'covered by the merged eng review (lean run)', native: { status: 'skipped' }, outside: { status: 'skipped' } };
  delete state.phases.eng;
  state.phase_order = ['eng'];
  state.required_phases = ['eng'];
  state.carry_forward = false;
  state.lean = { kind: 'feature', source: 'flag', ...(o.base ? { base: o.base } : {}) };
  if (o.maxRounds === undefined && state.crossfire?.size_risk !== 'high_risk_irreversible') state.max_rounds = 1;
  writeState(state);
  return state;
}

/** The script to spawn for these arguments: this one for `next` or `run` with `--kind feature`, the shipped command for the rest. */
export const olderLeanBin = (args: string[]): string => (['next', 'run'].includes(args[0]!) && args[args.indexOf('--kind') + 1] === 'feature' && args.includes('--plan') ? OLDER_LEAN_RUN : AUTOPLAN);

if (import.meta.main) {
  const [verb, ...rest] = process.argv.slice(2);
  const flag = (n: string): string | undefined => rest.find(a => a.startsWith(`${n}=`))?.slice(n.length + 1) ?? (rest.includes(n) ? rest[rest.indexOf(n) + 1] : undefined);
  const num = (n: string) => (flag(n) === undefined ? undefined : Number(flag(n)));
  const has = (n: string) => rest.includes(n);
  const out = path.resolve(flag('--out')!);
  if (!fs.existsSync(path.join(out, 'run.json'))) {
    const crossfire = flag('--crossfire') as CrossfireMode | undefined;
    const ambition = flag('--ambition') as AmbitionLevel | undefined;
    initOlderLeanRun({
      plan: flag('--plan')!, out, cwd: process.cwd(), base: flag('--base'), outsideEnabled: !has('--no-outside'), spendCap: num('--spend-cap') ?? null, maxRounds: num('--max-rounds'),
      shadow: shadowSwitch({ outsideEnabled: !has('--no-outside'), ceoOnly: false }, process.env).shadow, crossfire, ambition,
      scope: { ui: has('--ui') ? true : has('--no-ui') ? false : undefined, ...(ambition ? { ambition } : {}), ...(crossfire ? { crossfire } : {}) },
    });
  }
  const r = spawnSync('bun', [AUTOPLAN, verb!, ...rest], { stdio: 'inherit', timeout: 300_000 });
  process.exit(r.status ?? 1);
}
