/**
 * /captain comes with the default install, on Capy and everywhere else, on every
 * host. It used to be registered only on a Capy machine, so everyone else who
 * asked for it got "Unknown command: /captain". Someone who turned it off, or has
 * a captain skill of their own, keeps that.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { bunIsolationArgs } from '../lib/bun-isolation';

const ROOT = path.resolve(import.meta.dir, '..');
const BINS = ['gstack-config', 'gstack-lock.sh', 'gstack-path-spelling.sh', 'gstack-relink', 'gstack-patch-names', 'gstack-skill-name.sh', 'gstack-state-root.sh', 'gstack-install-registry.sh'];

let tmp: string;
let home: string;
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-crew-skills-'));
  home = path.join(tmp, 'home');
  fs.mkdirSync(home);
});
afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

describe('gstack-relink registers /captain', () => {
  let install: string;
  let skills: string;
  const relink = () => spawnSync('bash', [path.join(install, 'bin', 'gstack-relink')], {
    encoding: 'utf8',
    timeout: 60_000,
    env: {
      ...process.env, HOME: home, CAPY_MACHINE_CONFIG: '', GSTACK_HOME: path.join(tmp, 'state'), GSTACK_STATE_ROOT: '', GSTACK_STATE_DIR: '',
      GSTACK_INSTALL_DIR: install, GSTACK_SKILLS_DIR: skills, GSTACK_SETUP_RUNNING: '',
    },
  });

  beforeEach(() => {
    install = path.join(tmp, 'gstack');
    skills = path.join(tmp, 'skills');
    fs.mkdirSync(path.join(install, 'bin'), { recursive: true });
    for (const b of BINS) {
      fs.copyFileSync(path.join(ROOT, 'bin', b), path.join(install, 'bin', b));
      fs.chmodSync(path.join(install, 'bin', b), 0o755);
    }
    for (const skill of ['captain', 'ship']) {
      fs.mkdirSync(path.join(install, skill));
      fs.writeFileSync(path.join(install, skill, 'SKILL.md'), `---\nname: ${skill}\ndescription: test\n---\n# ${skill}\n`);
    }
    fs.mkdirSync(skills, { recursive: true });
  });

  test('without Capy captain links like any skill', () => {
    const r = relink();
    expect(r.status, r.stderr).toBe(0);
    expect(fs.existsSync(path.join(skills, 'captain', 'SKILL.md'))).toBe(true);
    expect(fs.existsSync(path.join(skills, 'gstack-ship', 'SKILL.md'))).toBe(true);
  });

  test('a captain skill of the user\'s own stays as it is', () => {
    fs.mkdirSync(path.join(skills, 'captain'));
    const own = '---\nname: captain\ndescription: mine\n---\nmy own captain\n';
    fs.writeFileSync(path.join(skills, 'captain', 'SKILL.md'), own);
    expect(relink().status).toBe(0);
    expect(fs.readFileSync(path.join(skills, 'captain', 'SKILL.md'), 'utf8')).toBe(own);
  });
});

describe('the harness registrar registers /captain', () => {
  const lib = path.join(ROOT, 'lib', 'harness-register.ts');
  const sourceNames = (env: Record<string, string> = {}) => {
    const probe = `const { sourceSkills, TARGETS } = await import(${JSON.stringify(lib)}); for (const t of ['dots', 'hermes']) console.log(t + ':' + sourceSkills(TARGETS[t], ${JSON.stringify(ROOT)}, process.env.SCRATCH).map(s => s.name).join(' '));`;
    const r = spawnSync(process.execPath, [...bunIsolationArgs(), '-e', probe], {
      encoding: 'utf8', timeout: 120_000, env: { ...process.env, HOME: home, CAPY_MACHINE_CONFIG: '', SCRATCH: path.join(tmp, 'scratch'), ...env },
    });
    expect(r.status, r.stderr).toBe(0);
    return Object.fromEntries(r.stdout.trim().split('\n').map(l => [l.slice(0, l.indexOf(':')), l.slice(l.indexOf(':') + 1).split(' ')]));
  };

  test('without Capy both renders carry captain by default, and not for someone who turned it off', () => {
    const { dots, hermes } = sourceNames();
    expect(dots).toContain('captain');
    expect(hermes).toContain('gstack-captain');
    const state = path.join(tmp, 'state');
    fs.mkdirSync(state);
    fs.writeFileSync(path.join(state, 'config.yaml'), 'disabled_skills: captain\n');
    const off = sourceNames({ GSTACK_STATE_ROOT: state });
    expect(off.dots).not.toContain('captain');
    expect(off.dots).toContain('review');
  }, 120_000);
});
