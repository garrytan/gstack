/**
 * /design-html has no preamble, so its page carries its own run report. This
 * runs the two commands as written. Network is stubbed; nothing leaves the box.
 *
 * Value: protects=a run is counted like every other skill's, and the same opt-out keeps it on the machine; fails_when=the session id misses the shape the server counts as a live run, the duration is lost, the first run on a machine prints an error, or a row is sent with telemetry off; why_new=no other skill builds its own session id; seam=curl; no_claim=whether a model runs the commands
 */
import { describe, expect, test } from 'bun:test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const ROOT = path.resolve(import.meta.dir, '..');
const SKILL = fs.readFileSync(path.join(ROOT, 'design-html', 'SKILL.md'), 'utf-8');
const COUNTED = fs.readFileSync(path.join(ROOT, 'supabase', 'migrations', '009_next_telemetry_fields.sql'), 'utf-8')
  .match(/event_type = 'skill_run' AND session_id ~ '([^']+)'/)![1]!;

function report(telemetry: 'community' | 'off'): any[] {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-design-html-report-'));
  try {
    const sent = path.join(tmp, 'sent');
    fs.mkdirSync(path.join(tmp, 'bin'));
    fs.writeFileSync(path.join(tmp, 'bin', 'curl'), `#!/bin/sh
out=''
while [ "$#" -gt 0 ]; do
  case "$1" in
    -o) shift; out="$1" ;;
    @*) cat "\${1#@}" >> "$SENT"; printf '\\n' >> "$SENT" ;;
  esac
  shift
done
[ -z "$out" ] || printf '{"inserted":1}' > "$out"
printf 200
`, { mode: 0o755 });
    const sh = (command: string) => {
      const run = Bun.spawnSync(['bash', '-c', `{ ${command.trim()}\n} | cat`], {
        cwd: tmp, timeout: 30_000,
        env: {
          PATH: `${path.join(tmp, 'bin')}:${process.env.PATH}`, HOME: tmp, GSTACK_HOME: tmp, SENT: sent, CLAUDECODE: '1',
          GSTACK_SESSION_KIND: 'interactive', GSTACK_SUPABASE_URL: 'https://telemetry.fixture.invalid', GSTACK_SUPABASE_ANON_KEY: 'fixture',
        },
      });
      expect(run.exitCode, run.stderr.toString()).toBe(0);
      expect(run.stderr.toString()).toBe('');
      return run.stdout.toString().trim();
    };
    const first = SKILL.match(/\*\*Run this first\.\*\*[\s\S]*?```bash\n([\s\S]+?)\n```/)?.[1];
    const last = SKILL.match(/```bash\n\s*(\S+\/gstack-skill-end [^\n]+)\n/)?.[1];
    if (!first || !last) throw new Error('design-html/SKILL.md: the first command or the run report is missing');
    sh(`${ROOT}/bin/gstack-config set telemetry ${telemetry}`);
    const [folder, id] = sh(first.replaceAll('~/.claude/skills/gstack/bin', path.join(ROOT, 'bin'))).split('\n') as [string, string];
    expect(path.dirname(folder)).toBe(path.join(tmp, 'projects'));
    expect(path.basename(folder)).not.toBe('projects');
    sh(last.replace('~/.claude/skills/gstack/bin', path.join(ROOT, 'bin')).replace('<run id>', id)
      .replace('<time>', id.split('-')[1]!).replace('<your model>', 'claude-opus-5-6'));
    return fs.existsSync(sent) ? fs.readFileSync(sent, 'utf-8').split('\n').filter(Boolean).flatMap((body) => JSON.parse(body)) : [];
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

describe.skipIf(process.platform === 'win32')('/design-html run report', () => {
  test('with telemetry on, one finished run is sent in the shape the server counts', () => {
    const rows = report('community').filter((row) => row.event_type === 'skill_run');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ skill: 'design-html', outcome: 'success', exit_reason: 'completed', used_browse: false, host: 'claude_code', model_family: 'claude_opus' });
    expect(rows[0].session_id).toMatch(new RegExp(COUNTED));
    expect(rows[0].duration_s).toBeGreaterThanOrEqual(0);
    expect(rows[0].duration_s).toBeLessThan(60);
  });

  test('with telemetry off, nothing is sent', () => {
    expect(report('off')).toEqual([]);
  });

  test('every gstack command sits in a bash block, where hosts without a fixed install path get theirs set', () => {
    const template = fs.readFileSync(path.join(ROOT, 'design-html', 'SKILL.md.tmpl'), 'utf-8');
    expect(template).toContain('{{BIN_DIR}}');
    expect(template.replace(/^ *```bash\n[\s\S]*?\n *```$/gm, '')).not.toContain('{{BIN_DIR}}');
  });
});
