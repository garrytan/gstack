/**
 * Runs the `run:` steps of one workflow job the way GitHub's Linux runner does, so a test can see what the real steps
 * decide: each step is its own `bash -e` script, a step without `if:` is skipped after a failure, `!cancelled()` runs
 * anyway, and the job fails when any step failed. `uses:` steps are the caller's to prepare. An expression or `if:`
 * this does not know throws, so an edited workflow cannot pass here unread.
 */
import * as fs from 'node:fs';
import { spawnSync } from 'node:child_process';

export interface StepRun { name: string; outcome: 'success' | 'failure' | 'skipped'; output: string }
export interface JobRun { conclusion: 'success' | 'failure'; steps: StepRun[]; warnings: string[] }

export function runWorkflowJob(o: { workflow: string; job: string; cwd: string; env: NodeJS.ProcessEnv; expressions: Record<string, string>; replace?: Record<string, string> }): JobRun {
  const job = (Bun.YAML.parse(fs.readFileSync(o.workflow, 'utf8')) as any).jobs[o.job];
  if (job['continue-on-error'] !== undefined) throw new Error(`${o.job} sets continue-on-error`);
  const value = (text: string) => text.replace(/\$\{\{\s*([\s\S]*?)\s*\}\}/g, (_, e: string) => {
    if (!(e in o.expressions)) throw new Error(`no value for the expression ${e}`);
    return o.expressions[e]!;
  });
  const steps: StepRun[] = [];
  let failed = false;
  for (const step of job.steps) {
    if (step.run === undefined) continue;
    if (step['continue-on-error'] !== undefined || step.shell !== undefined) throw new Error(`${step.name} sets continue-on-error or shell`);
    const condition = String(step.if ?? 'success()').replace(/^\$\{\{\s*|\s*\}\}$/g, '');
    if (condition !== 'success()' && condition !== '!cancelled()') throw new Error(`unknown if: ${condition}`);
    if (failed && condition === 'success()') { steps.push({ name: step.name, outcome: 'skipped', output: '' }); continue; }
    const env = Object.fromEntries(Object.entries(step.env ?? {}).map(([k, v]) => [k, value(String(v))]));
    const r = spawnSync('bash', ['-e', '-c', o.replace?.[step.name] ?? value(step.run)], { cwd: o.cwd, env: { ...o.env, ...env }, encoding: 'utf8', timeout: 120_000, maxBuffer: 64 * 1024 * 1024 });
    failed ||= r.status !== 0;
    steps.push({ name: step.name, outcome: r.status === 0 ? 'success' : 'failure', output: r.stdout + r.stderr });
  }
  const warnings = steps.flatMap(s => s.output.split('\n').filter(l => l.startsWith('::warning ')));
  return { conclusion: failed ? 'failure' : 'success', steps, warnings };
}
