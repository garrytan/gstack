/**
 * Turns a run whose Design review is open or finished into the run gstack 1.115.0.0 and earlier left for a plan with a
 * developer-experience review: the same phase under the name dx. No current flag starts one, but a run directory from an
 * older version must still open, revise and finish.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';

export function asOlderDxRun(out: string): void {
  const rename = (s: string) => s.replaceAll('design-', 'dx-').replaceAll('"phase":"design"', '"phase":"dx"');
  for (const name of fs.readdirSync(out)) if (name.startsWith('design-')) fs.renameSync(path.join(out, name), path.join(out, rename(name)));
  for (const name of fs.readdirSync(out)) if (name.endsWith('.jsonl')) {
    const file = path.join(out, name);
    fs.writeFileSync(file, rename(fs.readFileSync(file, 'utf8')));
  }
  const file = path.join(out, 'run.json');
  const run = JSON.parse(rename(JSON.stringify(JSON.parse(fs.readFileSync(file, 'utf8')))));
  run.phases.dx = run.phases.design;
  run.phases.design = { skipped: 'no UI scope', native: { status: 'skipped' }, outside: { status: 'skipped' } };
  run.phase_order = ['ceo', 'dx', 'eng'];
  run.required_phases = ['ceo', 'dx', 'eng'];
  delete run.scope_flags;
  run.scope = { ...run.scope, ui: false, ui_matches: 0, dx: true, dx_matches: 0, developer_tool: true, agent_primary: false, cli_flags: ['--no-ui', '--developer-tool'], sources: { ui: 'flag', dx: 'flag' } };
  fs.writeFileSync(file, JSON.stringify(run, null, 2) + '\n');
}
