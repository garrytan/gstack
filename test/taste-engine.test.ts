/**
 * Taste engine — end-to-end tests for `gstack-taste-update`.
 *
 * Covers the v1 taste profile contract: schema shape, Laplace-smoothed confidence,
 * 5%/week decay, dimension extraction from reason strings, session cap, schema
 * migration, conflict detection (taste drift), malformed-input recovery.
 *
 * All tests use GSTACK_STATE_DIR pointing at a temp dir so no real home dir is
 * touched. Each test isolates its own state directory.
 */

import { describe, test, expect, beforeEach, afterEach } from 'bun:test';
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';

const ROOT = path.resolve(import.meta.dir, '..');
const BIN = path.join(ROOT, 'bin', 'gstack-taste-update');

interface Preference {
  value: string;
  confidence: number;
  approved_count: number;
  rejected_count: number;
  last_seen: string;
}

interface TasteProfile {
  version: number;
  updated_at: string;
  dimensions: Record<'fonts' | 'colors' | 'layouts' | 'aesthetics', { approved: Preference[]; rejected: Preference[] }>;
  sessions: Array<{ ts: string; action: 'approved' | 'rejected'; variant: string; reason?: string }>;
}

let stateDir: string;
let workdir: string;

beforeEach(() => {
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'taste-state-'));
  workdir = fs.mkdtempSync(path.join(os.tmpdir(), 'taste-work-'));
  // Initialize a git repo so gstack-taste-update's getSlug() finds a toplevel
  spawnSync('git', ['init', '-b', 'main'], { cwd: workdir, stdio: 'pipe', timeout: 30_000 });
});

afterEach(() => {
  fs.rmSync(stateDir, { recursive: true, force: true });
  fs.rmSync(workdir, { recursive: true, force: true });
});

function run(args: string[]): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync('bun', ['run', BIN, ...args], {
    cwd: workdir,
    env: { ...process.env, GSTACK_STATE_DIR: stateDir, HOME: stateDir },
    encoding: 'utf-8',
    timeout: 10000,
  });
  return {
    status: result.status,
    stdout: result.stdout?.toString() ?? '',
    stderr: result.stderr?.toString() ?? '',
  };
}

function profilePath(): string {
  const slug = path.basename(workdir);
  return path.join(stateDir, 'projects', slug, 'taste-profile.json');
}

function readProfile(): TasteProfile {
  return JSON.parse(fs.readFileSync(profilePath(), 'utf-8'));
}

function writeProfile(p: unknown): void {
  const pp = profilePath();
  fs.mkdirSync(path.dirname(pp), { recursive: true });
  fs.writeFileSync(pp, JSON.stringify(p, null, 2));
}

describe('taste-engine: first-write lifecycle', () => {
  test('approved creates profile with correct v1 schema', () => {
    const r = run(['approved', 'variant-A', '--reason', 'fonts: Geist Sans; colors: emerald']);
    expect(r.status).toBe(0);

    const p = readProfile();
    expect(p.version).toBe(1);
    expect(p.dimensions.fonts.approved).toHaveLength(1);
    expect(p.dimensions.fonts.approved[0].value).toBe('Geist Sans');
    expect(p.dimensions.fonts.approved[0].approved_count).toBe(1);
    expect(p.dimensions.fonts.approved[0].rejected_count).toBe(0);
    // Laplace: 1 / (1 + 0 + 1) = 0.5
    expect(p.dimensions.fonts.approved[0].confidence).toBeCloseTo(0.5, 5);
    expect(p.dimensions.colors.approved[0].value).toBe('emerald');
    expect(p.sessions).toHaveLength(1);
    expect(p.sessions[0].action).toBe('approved');
    expect(p.sessions[0].variant).toBe('variant-A');
  });

  test('rejected bumps rejected_count not approved_count', () => {
    run(['rejected', 'variant-B', '--reason', 'fonts: Comic Sans']);
    const p = readProfile();
    expect(p.dimensions.fonts.rejected).toHaveLength(1);
    expect(p.dimensions.fonts.rejected[0].rejected_count).toBe(1);
    expect(p.dimensions.fonts.rejected[0].approved_count).toBe(0);
    expect(p.dimensions.fonts.approved).toHaveLength(0);
  });

  test('session recorded even when no dimensions extractable from reason', () => {
    const r = run(['approved', 'variant-C']); // no --reason
    expect(r.status).toBe(0);
    const p = readProfile();
    expect(p.sessions).toHaveLength(1);
    for (const dim of ['fonts', 'colors', 'layouts', 'aesthetics'] as const) {
      expect(p.dimensions[dim].approved).toHaveLength(0);
      expect(p.dimensions[dim].rejected).toHaveLength(0);
    }
  });
});

describe('taste-engine: Laplace-smoothed confidence', () => {
  test('repeated approvals raise confidence toward 1', () => {
    for (let i = 0; i < 5; i++) {
      run(['approved', `variant-${i}`, '--reason', 'fonts: Geist Sans']);
    }
    const p = readProfile();
    const pref = p.dimensions.fonts.approved[0];
    expect(pref.approved_count).toBe(5);
    // Laplace: 5 / (5 + 0 + 1) = 0.833
    expect(pref.confidence).toBeCloseTo(5 / 6, 5);
  });

  test('mixed approvals + rejections balance out', () => {
    run(['approved', 'v1', '--reason', 'fonts: Inter']);
    run(['approved', 'v2', '--reason', 'fonts: Inter']);
    run(['rejected', 'v3', '--reason', 'fonts: Inter']);
    const p = readProfile();
    const approved = p.dimensions.fonts.approved[0];
    const rejected = p.dimensions.fonts.rejected[0];
    expect(approved.approved_count).toBe(2);
    expect(approved.rejected_count).toBe(0);
    expect(rejected.rejected_count).toBe(1);
    expect(rejected.approved_count).toBe(0);
  });

  test('repeated rejections raise rejected confidence toward 1', () => {
    for (let i = 0; i < 5; i++) {
      run(['rejected', `variant-${i}`, '--reason', 'fonts: Comic Sans']);
    }
    const p = readProfile();
    const pref = p.dimensions.fonts.rejected[0];
    expect(pref.rejected_count).toBe(5);
    // Confidence reflects this bucket's signal: 5 / (5 + 0 + 1) = 0.833.
    // Pre-fix this was approved_count/(total+1) = 0/6 = 0 for every rejected entry.
    expect(pref.confidence).toBeCloseTo(5 / 6, 5);
  });

  test('show ranks rejections by strength, not insertion order', () => {
    run(['rejected', 'weak', '--reason', 'colors: beige']);
    for (let i = 0; i < 4; i++) {
      run(['rejected', `strong-${i}`, '--reason', 'colors: crimson']);
    }
    const r = run(['show']);
    expect(r.status).toBe(0);
    // The strongly-rejected value must rank above the weakly-rejected one even
    // though it was inserted second. Pre-fix both keys were 0, so the sort was a
    // no-op and "beige" (inserted first) won.
    const crimsonIdx = r.stdout.indexOf('crimson');
    const beigeIdx = r.stdout.indexOf('beige');
    expect(crimsonIdx).toBeGreaterThanOrEqual(0);
    expect(beigeIdx).toBeGreaterThanOrEqual(0);
    expect(crimsonIdx).toBeLessThan(beigeIdx);
  });
});

describe('taste-engine: decay math', () => {
  test('show applies 5%/week decay to stored confidence', () => {
    // Seed with a profile where the single approved font was last_seen 4 weeks ago
    const fourWeeksAgo = new Date(Date.now() - 4 * 7 * 24 * 60 * 60 * 1000).toISOString();
    writeProfile({
      version: 1,
      updated_at: new Date().toISOString(),
      dimensions: {
        fonts: {
          approved: [{ value: 'Aged Font', confidence: 0.8, approved_count: 4, rejected_count: 0, last_seen: fourWeeksAgo }],
          rejected: [],
        },
        colors: { approved: [], rejected: [] },
        layouts: { approved: [], rejected: [] },
        aesthetics: { approved: [], rejected: [] },
      },
      sessions: [],
    });
    const r = run(['show']);
    expect(r.status).toBe(0);
    // After 4 weeks: 0.8 * (0.95)^4 ≈ 0.651
    const expectedConf = 0.8 * Math.pow(0.95, 4);
    const match = r.stdout.match(/Aged Font — conf (\d+\.\d+)/);
    expect(match).toBeTruthy();
    const displayedConf = parseFloat(match![1]);
    expect(displayedConf).toBeCloseTo(expectedConf, 2);
  });

  test('decay never goes below zero', () => {
    // 3 years ≈ 156 weeks. 0.95^156 ≈ 0.00036, well below 0.01.
    const yearsAgo = new Date(Date.now() - 3 * 365 * 24 * 60 * 60 * 1000).toISOString();
    writeProfile({
      version: 1,
      updated_at: new Date().toISOString(),
      dimensions: {
        fonts: {
          approved: [{ value: 'Ancient', confidence: 1.0, approved_count: 1, rejected_count: 0, last_seen: yearsAgo }],
          rejected: [],
        },
        colors: { approved: [], rejected: [] },
        layouts: { approved: [], rejected: [] },
        aesthetics: { approved: [], rejected: [] },
      },
      sessions: [],
    });
    const r = run(['show']);
    expect(r.status).toBe(0);
    const match = r.stdout.match(/Ancient — conf (\d+\.\d+)/);
    expect(match).toBeTruthy();
    const conf = parseFloat(match![1]);
    expect(conf).toBeGreaterThanOrEqual(0);
    expect(conf).toBeLessThan(0.01);
  });
});

describe('taste-engine: dimension extraction', () => {
  test('parses multiple dimensions from one reason string', () => {
    run(['approved', 'v1', '--reason', 'fonts: Geist, IBM Plex; colors: emerald; layouts: grid-12; aesthetics: brutalist']);
    const p = readProfile();
    expect(p.dimensions.fonts.approved.map(x => x.value).sort()).toEqual(['Geist', 'IBM Plex']);
    expect(p.dimensions.colors.approved[0].value).toBe('emerald');
    expect(p.dimensions.layouts.approved[0].value).toBe('grid-12');
    expect(p.dimensions.aesthetics.approved[0].value).toBe('brutalist');
  });

  test('value matching is case-insensitive (first casing wins)', () => {
    run(['approved', 'v1', '--reason', 'fonts: Geist']);
    run(['approved', 'v2', '--reason', 'fonts: GEIST']);
    const p = readProfile();
    // Should merge into a single entry
    expect(p.dimensions.fonts.approved).toHaveLength(1);
    expect(p.dimensions.fonts.approved[0].approved_count).toBe(2);
    // Canonical value is the first-arrival casing. bumpPref() stores value on
    // insert and never overwrites on subsequent bumps.
    expect(p.dimensions.fonts.approved[0].value).toBe('Geist');
  });

  test('unknown dimension labels are silently ignored', () => {
    run(['approved', 'v1', '--reason', 'weather: sunny; mood: happy']);
    const p = readProfile();
    // Session still recorded
    expect(p.sessions).toHaveLength(1);
    // No dimensions populated
    for (const dim of ['fonts', 'colors', 'layouts', 'aesthetics'] as const) {
      expect(p.dimensions[dim].approved).toHaveLength(0);
    }
  });
});

describe('taste-engine: session cap', () => {
  test('sessions truncate to last 50 entries (FIFO)', () => {
    // Seed the profile with 50 existing sessions, then one real CLI call writes
    // the 51st → the oldest must drop. Avoids 55 sequential subprocess spawns.
    const seededSessions = Array.from({ length: 50 }, (_, i) => ({
      ts: new Date(Date.now() - (50 - i) * 1000).toISOString(),
      action: 'approved' as const,
      variant: `seed-${i}`,
    }));
    writeProfile({
      version: 1,
      updated_at: new Date().toISOString(),
      dimensions: {
        fonts: { approved: [], rejected: [] },
        colors: { approved: [], rejected: [] },
        layouts: { approved: [], rejected: [] },
        aesthetics: { approved: [], rejected: [] },
      },
      sessions: seededSessions,
    });
    const r = run(['approved', 'new-one', '--reason', 'fonts: Geist']);
    expect(r.status).toBe(0);
    const p = readProfile();
    expect(p.sessions).toHaveLength(50);
    // The oldest seed (seed-0) must have been evicted FIFO; seed-1 is now first;
    // the new entry is last.
    expect(p.sessions[0].variant).toBe('seed-1');
    expect(p.sessions[48].variant).toBe('seed-49');
    expect(p.sessions[49].variant).toBe('new-one');
  });
});

describe('taste-engine: taste drift conflict detection', () => {
  test('warns when approved value has strong opposite signal', () => {
    // Seed a strong rejected entry: 4 rejections, no approvals → Laplace = 0/5 but that's
    // not > 0.6. Let's seed it directly with confidence 0.8.
    writeProfile({
      version: 1,
      updated_at: new Date().toISOString(),
      dimensions: {
        fonts: {
          approved: [],
          rejected: [{ value: 'Comic Sans', confidence: 0.8, approved_count: 0, rejected_count: 4, last_seen: new Date().toISOString() }],
        },
        colors: { approved: [], rejected: [] },
        layouts: { approved: [], rejected: [] },
        aesthetics: { approved: [], rejected: [] },
      },
      sessions: [],
    });
    const r = run(['approved', 'v1', '--reason', 'fonts: Comic Sans']);
    expect(r.status).toBe(0);
    // "taste drift" note should go to stderr
    expect(r.stderr).toContain('taste drift');
    expect(r.stderr).toContain('Comic Sans');
  });

  test('does NOT warn when signal is weak', () => {
    writeProfile({
      version: 1,
      updated_at: new Date().toISOString(),
      dimensions: {
        fonts: {
          approved: [],
          // Single rejection (< 3) — shouldn't trigger drift warning
          rejected: [{ value: 'Inter', confidence: 0.5, approved_count: 0, rejected_count: 1, last_seen: new Date().toISOString() }],
        },
        colors: { approved: [], rejected: [] },
        layouts: { approved: [], rejected: [] },
        aesthetics: { approved: [], rejected: [] },
      },
      sessions: [],
    });
    const r = run(['approved', 'v1', '--reason', 'fonts: Inter']);
    expect(r.status).toBe(0);
    expect(r.stderr).not.toContain('taste drift');
  });

  test('drift warning fires from real CLI rejections (no seeding)', () => {
    // Build the opposite signal through the real CLI: 4 rejections take confidence
    // to 4/5 = 0.8, above the 0.6 drift threshold. Pre-fix every rejected entry was
    // pinned to confidence 0, so this branch was unreachable without hand-seeding.
    for (let i = 0; i < 4; i++) {
      run(['rejected', `variant-${i}`, '--reason', 'fonts: Comic Sans']);
    }
    const r = run(['approved', 'v-approve', '--reason', 'fonts: Comic Sans']);
    expect(r.status).toBe(0);
    expect(r.stderr).toContain('taste drift');
    expect(r.stderr).toContain('Comic Sans');
  });
});

describe('taste-engine: migration', () => {
  test('legacy profile without version gets migrated to v1', () => {
    // Simulate a legacy approved.json-style structure
    writeProfile({
      // no version field
      dimensions: {
        fonts: {
          approved: [{ value: 'Legacy', confidence: 0.7, approved_count: 3, rejected_count: 1, last_seen: new Date().toISOString() }],
          rejected: [],
        },
      },
      sessions: [
        { ts: new Date().toISOString(), action: 'approved', variant: 'legacy-v1' },
      ],
    });

    const r = run(['migrate']);
    expect(r.status).toBe(0);

    const p = readProfile();
    expect(p.version).toBe(1);
    expect(p.dimensions.fonts.approved[0].value).toBe('Legacy');
    expect(p.dimensions.colors).toBeDefined();
    expect(p.dimensions.layouts).toBeDefined();
    expect(p.dimensions.aesthetics).toBeDefined();
    expect(p.sessions).toHaveLength(1);
    expect(p.sessions[0].variant).toBe('legacy-v1');
  });

  test('migration truncates oversized sessions array to last 50', () => {
    const sessions = Array.from({ length: 100 }, (_, i) => ({
      ts: new Date().toISOString(),
      action: 'approved' as const,
      variant: `legacy-${i}`,
    }));
    writeProfile({ dimensions: {}, sessions });
    const r = run(['migrate']);
    expect(r.status).toBe(0);
    const p = readProfile();
    expect(p.sessions).toHaveLength(50);
    expect(p.sessions[0].variant).toBe('legacy-50');
    expect(p.sessions[49].variant).toBe('legacy-99');
  });
});

describe('taste-engine: resilience', () => {
  test('malformed JSON profile falls back to empty and does not crash', () => {
    const pp = profilePath();
    fs.mkdirSync(path.dirname(pp), { recursive: true });
    fs.writeFileSync(pp, '{ this is not json');
    const r = run(['approved', 'v1', '--reason', 'fonts: Geist']);
    // Should succeed (graceful fallback)
    expect(r.status).toBe(0);
    // Warning on stderr
    expect(r.stderr).toContain('WARN');
    // File should now be valid JSON
    const p = readProfile();
    expect(p.version).toBe(1);
    expect(p.dimensions.fonts.approved[0].value).toBe('Geist');
  });

  test('show on nonexistent profile prints empty summary without error', () => {
    const r = run(['show']);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('taste-profile.json');
  });

  test('approved without variant arg exits non-zero with usage hint', () => {
    const r = run(['approved']);
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain('Usage');
  });

  test('unknown command exits non-zero', () => {
    const r = run(['banana']);
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain('Usage');
  });

  test('approved moves damaged profile aside under a .corrupt- name and reports where it went', () => {
    const pp = profilePath();
    const dir = path.dirname(pp);
    fs.mkdirSync(dir, { recursive: true });
    const damaged = '{"version": 1, "sessions": [{"variant": "old-work"}], "broken": ';
    fs.writeFileSync(pp, damaged);

    const r = run(['approved', 'v1', '--reason', 'fonts: Geist']);
    expect(r.status).toBe(0);
    expect(r.stderr).toContain('WARN');

    const backups = fs.readdirSync(dir).filter(f => f.startsWith('taste-profile.json.corrupt-'));
    expect(backups).toHaveLength(1);
    const backupPath = path.join(dir, backups[0]);
    expect(fs.readFileSync(backupPath, 'utf-8')).toBe(damaged);
    expect(r.stderr).toContain(backupPath);

    const p = readProfile();
    expect(p.version).toBe(1);
    expect(p.dimensions.fonts.approved[0].value).toBe('Geist');
    expect(p.sessions).toHaveLength(1);
  });

  test('rejected and migrate also preserve damaged or non-object profiles aside', () => {
    const pp = profilePath();
    const dir = path.dirname(pp);
    fs.mkdirSync(dir, { recursive: true });

    const damaged1 = '{not valid json';
    fs.writeFileSync(pp, damaged1);
    const r1 = run(['rejected', 'v-rej', '--reason', 'colors: neon']);
    expect(r1.status).toBe(0);
    const backups1 = fs.readdirSync(dir).filter(f => f.startsWith('taste-profile.json.corrupt-'));
    expect(backups1).toHaveLength(1);
    expect(fs.readFileSync(path.join(dir, backups1[0]), 'utf-8')).toBe(damaged1);
    expect(r1.stderr).toContain(path.join(dir, backups1[0]));

    // Non-object JSON (array) should also be treated as damaged and preserved, not silently overwritten
    const damaged2 = '["unexpected-array"]';
    fs.writeFileSync(pp, damaged2);
    const r2 = run(['migrate']);
    expect(r2.status).toBe(0);
    const backups2 = fs.readdirSync(dir).filter(f => f.startsWith('taste-profile.json.corrupt-'));
    expect(backups2).toHaveLength(2);
    const contents = backups2.map(f => fs.readFileSync(path.join(dir, f), 'utf-8')).sort();
    expect(contents).toEqual([damaged1, damaged2].sort());
    const newBackup = backups2.find(f => !backups1.includes(f))!;
    expect(r2.stderr).toContain(path.join(dir, newBackup));

    const p = readProfile();
    expect(p.version).toBe(1);
    expect(p.sessions).toEqual([]);
  });

  test('show on a damaged profile leaves disk untouched', () => {
    const pp = profilePath();
    const dir = path.dirname(pp);
    fs.mkdirSync(dir, { recursive: true });
    const damaged = '{"version": 1, truncated';
    fs.writeFileSync(pp, damaged);

    const r = run(['show']);
    expect(r.status).toBe(0);
    expect(r.stderr).toContain('WARN');
    expect(fs.readFileSync(pp, 'utf-8')).toBe(damaged);
    const backups = fs.readdirSync(dir).filter(f => f.startsWith('taste-profile.json.corrupt-'));
    expect(backups).toHaveLength(0);
  });

  test('aborts before overwriting when moving damaged profile aside fails', () => {
    if (process.platform === 'win32' || process.getuid?.() === 0) return;
    const pp = profilePath();
    const dir = path.dirname(pp);
    fs.mkdirSync(dir, { recursive: true });
    const damaged = '{truncated-profile';
    fs.writeFileSync(pp, damaged, { mode: 0o600 });
    fs.chmodSync(dir, 0o500);
    try {
      const r = run(['approved', 'v1', '--reason', 'fonts: Geist']);
      expect(r.status).not.toBe(0);
      expect(fs.readFileSync(pp, 'utf-8')).toBe(damaged);
    } finally {
      fs.chmodSync(dir, 0o700);
    }
  });

  test('refuses to overwrite a newer schema version instead of treating it as corrupt', () => {
    const pp = profilePath();
    const dir = path.dirname(pp);
    fs.mkdirSync(dir, { recursive: true });
    const future = JSON.stringify({ version: 2, future_field: 'keep-me' }, null, 2);
    fs.writeFileSync(pp, future);

    const r = run(['approved', 'v1', '--reason', 'fonts: Geist']);
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain('Refusing to overwrite');
    expect(fs.readFileSync(pp, 'utf-8')).toBe(future);
    const backups = fs.readdirSync(dir).filter(f => f.startsWith('taste-profile.json.corrupt-'));
    expect(backups).toHaveLength(0);

    const rShow = run(['show']);
    expect(rShow.status).not.toBe(0);
    expect(rShow.stderr).toContain('Unsupported taste-profile schema');
    expect(rShow.stderr).not.toContain('Refusing to overwrite');
  });

  test('backs up pre-migration profiles before saving so malformed or legacy fields are never lost', () => {
    const pp = profilePath();
    const dir = path.dirname(pp);
    fs.mkdirSync(dir, { recursive: true });

    const damagedV0 = JSON.stringify({
      version: 0,
      sessions: [{ variant: 'keep' }],
      dimensions: { fonts: { approved: { Inter: 9 } }, colors: { approved: [], rejected: [] } },
    });
    fs.writeFileSync(pp, damagedV0);

    // show stays strictly read-only
    const rShow = run(['show']);
    expect(rShow.status).toBe(0);
    expect(fs.readdirSync(dir).filter(f => f.startsWith('taste-profile.json.pre-migrate-'))).toHaveLength(0);

    const r1 = run(['approved', 'v1', '--reason', 'fonts: Geist']);
    expect(r1.status).toBe(0);
    const backups1 = fs.readdirSync(dir).filter(f => f.startsWith('taste-profile.json.pre-migrate-'));
    expect(backups1).toHaveLength(1);
    expect(fs.readFileSync(path.join(dir, backups1[0]), 'utf-8')).toBe(damagedV0);
    expect(r1.stderr).toContain(path.join(dir, backups1[0]));

    const legacyTopLevel = JSON.stringify({ approved: [{ variant: 'HISTORY' }], rejected: [] });
    fs.writeFileSync(pp, legacyTopLevel);
    const r2 = run(['migrate']);
    expect(r2.status).toBe(0);
    const backups2 = fs.readdirSync(dir).filter(f => f.startsWith('taste-profile.json.pre-migrate-'));
    expect(backups2).toHaveLength(2);
    const newBackup = backups2.find(f => !backups1.includes(f))!;
    expect(fs.readFileSync(path.join(dir, newBackup), 'utf-8')).toBe(legacyTopLevel);
    expect(r2.stderr).toContain(path.join(dir, newBackup));
  });

  test('preserves 0600 permissions across corrupt recovery and symlink writes, and refuses dangling symlinks', () => {
    if (process.platform === 'win32' || process.getuid?.() === 0) return;
    const pp = profilePath();
    const dir = path.dirname(pp);
    fs.mkdirSync(dir, { recursive: true });

    // 1. Damaged 0600 profile stays 0600 on both backup and fresh profile
    fs.writeFileSync(pp, '{broken', { mode: 0o600 });
    fs.chmodSync(pp, 0o600);
    const r1 = run(['approved', 'v1', '--reason', 'fonts: Geist']);
    expect(r1.status).toBe(0);
    expect(fs.statSync(pp).mode & 0o777).toBe(0o600);
    const backups = fs.readdirSync(dir).filter(f => f.startsWith('taste-profile.json.corrupt-'));
    expect(backups).toHaveLength(1);
    expect(fs.statSync(path.join(dir, backups[0])).mode & 0o777).toBe(0o600);

    // 2. Healthy symlink to a 0600 target updates target in place and keeps symlink + mode
    const realTarget = path.join(stateDir, 'dotfiles-taste-profile.json');
    fs.copyFileSync(pp, realTarget);
    fs.chmodSync(realTarget, 0o600);
    fs.unlinkSync(pp);
    fs.symlinkSync(realTarget, pp);
    const r2 = run(['approved', 'v2', '--reason', 'colors: emerald']);
    expect(r2.status).toBe(0);
    expect(fs.lstatSync(pp).isSymbolicLink()).toBe(true);
    expect(fs.statSync(realTarget).mode & 0o777).toBe(0o600);
    const updated = JSON.parse(fs.readFileSync(realTarget, 'utf-8')) as TasteProfile;
    expect(updated.dimensions.colors.approved[0].value).toBe('emerald');

    // 3. Dangling symlink is refused on write without replacing the symlink
    fs.unlinkSync(realTarget);
    const r3 = run(['approved', 'v3', '--reason', 'fonts: Inter']);
    expect(r3.status).not.toBe(0);
    expect(r3.stderr).toContain('dangling symlink');
    expect(fs.lstatSync(pp).isSymbolicLink()).toBe(true);
  });

  test('respects read-only 0444 profile permissions instead of overwriting via rename', () => {
    if (process.platform === 'win32' || process.getuid?.() === 0) return;
    const pp = profilePath();
    fs.mkdirSync(path.dirname(pp), { recursive: true });
    const raw = JSON.stringify({
      version: 1,
      updated_at: new Date().toISOString(),
      dimensions: {
        fonts: { approved: [], rejected: [] },
        colors: { approved: [], rejected: [] },
        layouts: { approved: [], rejected: [] },
        aesthetics: { approved: [], rejected: [] },
      },
      sessions: [],
    });
    fs.writeFileSync(pp, raw, { mode: 0o444 });
    fs.chmodSync(pp, 0o444);
    try {
      const r = run(['approved', 'v1', '--reason', 'fonts: Geist']);
      expect(r.status).not.toBe(0);
      expect(fs.readFileSync(pp, 'utf-8')).toBe(raw);
    } finally {
      fs.chmodSync(pp, 0o600);
    }
  });

  test('keeps history when a v1 profile omits one dimension, and handles UTF-8 BOM vs invalid UTF-8', () => {
    const pp = profilePath();
    const dir = path.dirname(pp);
    fs.mkdirSync(dir, { recursive: true });

    // Missing aesthetics dimension in v1 should fill empty bucket, not reset history
    writeProfile({
      version: 1,
      updated_at: new Date().toISOString(),
      dimensions: {
        fonts: {
          approved: [{ value: 'Inter', confidence: 0.5, approved_count: 1, rejected_count: 0, last_seen: new Date().toISOString() }],
          rejected: [],
        },
        colors: { approved: [], rejected: [] },
        layouts: { approved: [], rejected: [] },
      },
      sessions: [{ ts: new Date().toISOString(), action: 'approved', variant: 'prev' }],
    });
    const rPartial = run(['approved', 'v2', '--reason', 'colors: indigo']);
    expect(rPartial.status).toBe(0);
    expect(fs.readdirSync(dir).filter(f => f.startsWith('taste-profile.json.corrupt-'))).toHaveLength(0);
    const partialP = readProfile();
    expect(partialP.dimensions.fonts.approved[0].value).toBe('Inter');
    expect(partialP.dimensions.aesthetics.approved).toEqual([]);
    expect(partialP.sessions).toHaveLength(2);

    // UTF-8 BOM on valid JSON parses cleanly without moving aside
    const validWithBom = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), fs.readFileSync(pp)]);
    fs.writeFileSync(pp, validWithBom);
    const rBom = run(['show']);
    expect(rBom.status).toBe(0);
    expect(rBom.stderr).not.toContain('WARN');
    expect(rBom.stdout).toContain('Inter');

    // Invalid UTF-8 bytes inside JSON string are preserved aside instead of rewritten with U+FFFD
    const badUtf8 = Buffer.concat([
      Buffer.from('{"version":1,"updated_at":"2026-01-01T00:00:00.000Z","dimensions":{"fonts":{"approved":[],"rejected":[]},"colors":{"approved":[],"rejected":[]},"layouts":{"approved":[],"rejected":[]},"aesthetics":{"approved":[],"rejected":[]}},"sessions":[{"ts":"2026-01-01T00:00:00.000Z","action":"approved","variant":"'),
      Buffer.from([0xff, 0xfe]),
      Buffer.from('"}]}'),
    ]);
    fs.writeFileSync(pp, badUtf8);
    const rUtf8 = run(['approved', 'v3', '--reason', 'fonts: Geist']);
    expect(rUtf8.status).toBe(0);
    expect(rUtf8.stderr).toContain('WARN');
    const utf8Backups = fs.readdirSync(dir).filter(f => f.startsWith('taste-profile.json.corrupt-'));
    expect(utf8Backups).toHaveLength(1);
    expect(Buffer.compare(fs.readFileSync(path.join(dir, utf8Backups[0])), badUtf8)).toBe(0);
  });

  test('preserves unknown dimensions and extra bucket fields on valid v1 profiles', () => {
    writeProfile({
      version: 1,
      updated_at: new Date().toISOString(),
      dimensions: {
        fonts: { approved: [], rejected: [], notes: 'keep-notes' },
        colors: { approved: [], rejected: [] },
        layouts: { approved: [], rejected: [] },
        aesthetics: { approved: [], rejected: [] },
        spacing: { scale: '8px' },
      },
      sessions: [],
    });

    const r1 = run(['approved', 'v1', '--reason', 'fonts: Geist']);
    expect(r1.status).toBe(0);
    const afterApprove = JSON.parse(fs.readFileSync(profilePath(), 'utf-8')) as Record<string, any>;
    expect(afterApprove.dimensions.spacing).toEqual({ scale: '8px' });
    expect(afterApprove.dimensions.fonts.notes).toBe('keep-notes');

    const r2 = run(['migrate']);
    expect(r2.status).toBe(0);
    const afterMigrate = JSON.parse(fs.readFileSync(profilePath(), 'utf-8')) as Record<string, any>;
    expect(afterMigrate.dimensions.spacing).toEqual({ scale: '8px' });
    expect(afterMigrate.dimensions.fonts.notes).toBe('keep-notes');
  });
});
