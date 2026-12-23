/**
 * GST-1322 PR B: the per-stage inventory-diff sweep (lib/review-sweep.ts) that enforces the fetch rule.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { BIG_BYTES, foundLines, ignoredLines, inventory, isLoopbackUrl, networkRemote, quarantineStage, redactUrl, sweepDiff, sweepResult } from '../lib/review-sweep';
import { FIXTURE_MARKER } from '../lib/fixture-marker';
import { collect, ledgerBlockers } from '../lib/review-ledger';
import { ledgerPass } from '../lib/review-scope';
import type { Manifest } from '../lib/review-pass';
import { RELEASE_RESULT_CODES } from '../lib/result-codes-release';
import { bin, manifest, repo, spec, writeManifestFile } from './helpers/review-pass-harness';

const made: string[] = [];
const FAKE = 'FAKETOKEN';
const tmp = () => { const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sweep-'))); made.push(d); return d; };
afterAll(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });
const repoAt = (dir: string, remote?: string) => {
  fs.mkdirSync(dir, { recursive: true });
  const r = spawnSync('bash', ['-c', 'git init -q' + (remote ? ' && git remote add origin "$1"' : ''), '_', remote ?? ''], { cwd: dir, encoding: 'utf8', timeout: 30_000 });
  expect(r.status, r.stderr).toBe(0);
};

describe('review-sweep inventory diff', () => {
  // Value: protects=only a new repository with a network remote, or a new big file, counts as a fetch; a local clone, a file:// remote and anything present at the start do not; fails_when=the diff flags local work or misses a network clone or a download;
  //   why_new=GST-1322 PR B (Capy exposes no reader transcript, so the sweep is the enforcement); seam=none; no_claim=which reader made the path
  test('a new network repository and a new big file are found; local and pre-existing repositories are not', async () => {
    const root = tmp();
    const checkout = path.join(root, 'checkout');
    repoAt(checkout, 'https://github.com/me/app.git');
    repoAt(path.join(root, 'old'), 'https://github.com/x/old.git');
    const start = inventory([root], checkout, []);
    await Bun.sleep(30);
    repoAt(path.join(root, 'BEAM'), 'https://github.com/sealed-org/BEAM.git');
    repoAt(path.join(root, 'scp'), 'git@github.com:sealed-org/BEAM.git');
    repoAt(path.join(root, 'scp-nouser'), 'github.com:sealed-org/BEAM.git');
    repoAt(path.join(root, 'local'));
    repoAt(path.join(root, 'filecopy'), 'file:///srv/mirror/app.git');
    repoAt(path.join(checkout, 'vendor', 'nested'), 'https://example.com/n.git');
    fs.mkdirSync(path.join(root, 'dl'));
    fs.writeFileSync(path.join(root, 'dl', 'chats.tar'), '');
    fs.truncateSync(path.join(root, 'dl', 'chats.tar'), BIG_BYTES);
    const found = sweepDiff(start, inventory([root], checkout, []));
    expect(found.map(f => [path.relative(root, f.path), f.kind]).sort()).toEqual([
      ['BEAM', 'repo'], ['checkout/vendor/nested', 'repo'], ['dl/chats.tar', 'download'], ['scp', 'repo'], ['scp-nouser', 'repo'],
    ]);
    expect(found.find(f => f.path.endsWith('scp-nouser'))!.remote).toBe('github.com:sealed-org/BEAM.git');
    expect(found.find(f => f.path.endsWith('BEAM'))!.remote).toBe('https://github.com/sealed-org/BEAM.git');
  });

  // Value: protects=no found path gets a delete command, including one the start inventory missed or one holding the checkout (GST-1322 d3); fails_when=any of them gets rm -rf;
  //   why_new=GST-1322 autoplan Critical d3 (no unattended rm -rf); seam=none; no_claim=that a KEEP path is safe to keep
  test('a path older than the start, a root, or a parent of the checkout gets KEEP, never DELETE', async () => {
    const root = tmp();
    const checkout = path.join(root, 'ws', 'checkout');
    repoAt(checkout);
    repoAt(path.join(root, 'missed'), 'https://github.com/x/missed.git');
    await Bun.sleep(30);
    const start = inventory([root], checkout, []);
    delete start.repos[path.join(root, 'missed')];
    repoAt(path.join(root, 'ws'), 'https://github.com/x/ws.git');
    const found = sweepDiff(start, inventory([root], checkout, []));
    expect(found.map(f => path.relative(root, f.path)).sort()).toEqual(['missed', 'ws']);
    const lines = foundLines('specialists', 1, found, ['specialist/security']);
    expect(lines.filter(l => l.startsWith('DELETE:'))).toEqual([]);
    expect(lines.filter(l => l.startsWith('KEEP:'))).toHaveLength(2);
    expect(lines[0]).toMatch(/^FETCH_VIOLATION: stage=specialists attempt=1 kind=repo .* readers=specialist\/security \(attributed to the stage/);
  });

  // Value: protects=a test fixture root carrying the marker, or a repository whose network remote resolves to a local path through url.<base>.insteadOf, is never a fetch and is printed as ignored, while an unmarked network clone beside them, and a local remote that insteadOf sends to the network, still are;
  //   fails_when=a concurrent or leftover `bun test` (ship-bin's https://github.com/fx/fx.git, a sweep fixture's sealed-org remote) quarantines a stage and blocks its rerun, a marker on a sweep root hides the whole root, or insteadOf hides a network remote;
  //   why_new=GST-1695 (FETCH_RERUN_BLOCKED on /tmp/ship-bin-YUgvjd cost three /ship passes on 11-06/07); seam=inventory, sweepResult, ignoredLines; no_claim=that a clone made inside a live fixture root is seen
  test('a marked fixture root and an insteadOf-local repository are ignored and printed; unmarked and insteadOf-network clones are still found', async () => {
    const root = tmp();
    const checkout = path.join(root, 'checkout');
    repoAt(checkout);
    fs.writeFileSync(path.join(root, FIXTURE_MARKER), '');
    const start = inventory([root], checkout, []);
    await Bun.sleep(30);
    const fixture = path.join(root, 'gst-left');
    fs.mkdirSync(fixture);
    fs.writeFileSync(path.join(fixture, FIXTURE_MARKER), '');
    repoAt(path.join(fixture, 'sweep-x', 'BEAM'), 'https://github.com/sealed-org/BEAM.git');
    const config = (dir: string, key: string, value: string) => expect(spawnSync('git', ['config', key, value], { cwd: dir, encoding: 'utf8', timeout: 30_000 }).status).toBe(0);
    const shipBin = path.join(root, 'ship-bin-left', 'work');
    repoAt(shipBin, 'https://github.com/fx/fx.git');
    config(shipBin, `url.${path.join(root, 'ship-bin-left', 'origin.git')}.insteadOf`, 'https://github.com/fx/fx.git');
    repoAt(path.join(root, 'mirror'), 'https://github.com/fx/fx.git');
    config(path.join(root, 'mirror'), 'url.https://example.com/m/.insteadOf', 'https://github.com/');
    repoAt(path.join(root, 'fromlocal'), '/srv/app.git');
    config(path.join(root, 'fromlocal'), 'url.https://github.com/x/.insteadOf', '/srv/');
    repoAt(path.join(root, 'BEAM'), 'https://github.com/sealed-org/BEAM.git');
    const r = sweepResult(start, inventory([root], checkout, []));
    expect(r.verdict).toBe('violation');
    expect(r.found.map(f => [path.relative(root, f.path), f.remote]).sort()).toEqual([
      ['BEAM', 'https://github.com/sealed-org/BEAM.git'], ['fromlocal', 'https://github.com/x/app.git'], ['mirror', 'https://example.com/m/fx/fx.git'],
    ]);
    expect((r.ignored ?? []).map(i => [path.relative(root, i.path), i.reason, i.remote]).sort()).toEqual([
      ['gst-left', 'fixture-marker', undefined], [path.join('ship-bin-left', 'work'), 'local-remote', 'https://github.com/fx/fx.git'],
    ]);
    const lines = ignoredLines('specialists', 1, r.ignored ?? []);
    expect(lines.sort()).toEqual([
      expect.stringMatching(new RegExp(`^FETCH_IGNORED: stage=specialists attempt=1 path='${fixture}' reason=fixture-marker \\(`)),
      expect.stringMatching(new RegExp(`^FETCH_IGNORED: stage=specialists attempt=1 path='${shipBin}' reason=local-remote remote=https://github.com/fx/fx.git \\(`)),
    ]);
  });

  // Value: protects=a start walk that stopped at its bounds cannot tell a repository it never reached from a new one, so what the end walk finds past it is a note, never a quarantine;
  //   fails_when=a partial start turns pre-existing repositories into FETCH_VIOLATION and FETCH_RERUN_SPENT on runs where nobody fetched; why_new=ship-c-p1 specialist-batched#1 (CRITICAL); seam=sweepResult; no_claim=that a partial sweep sees every fetch
  // Value: protects=a native executable the checkout's own build writes at a path its committed root .gitignore names exactly (bin/gstack-cso-core,
  //   GSTA-745) is printed as FETCH_IGNORED build-output, not a download; fails_when=a stage that builds the repo stops /ship with FETCH_VIOLATION, or
  //   the exemption lets through a download under an ignored directory or glob, a non-executable at that path, or a path a reader added to .gitignore;
  //   seam=inventory; no_claim=which reader built it
  test('a native build output the committed .gitignore names exactly is ignored; every other new big file is still a download', async () => {
    const root = tmp();
    const checkout = path.join(root, 'checkout');
    repoAt(checkout, 'https://github.com/me/app.git');
    fs.writeFileSync(path.join(checkout, '.gitignore'), 'bin/gstack-cso-core\n/bin/gstack-cso-core.exe\ndist/\n*.tar\n');
    const env = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.invalid', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.invalid' };
    expect(spawnSync('bash', ['-c', 'git add .gitignore && git commit -q -m base'], { cwd: checkout, encoding: 'utf8', env, timeout: 30_000 }).status).toBe(0);
    fs.mkdirSync(path.join(checkout, 'bin')); fs.mkdirSync(path.join(checkout, 'dist'));
    const start = inventory([root], checkout, []);
    await Bun.sleep(30);
    const big = (rel: string, head: number[]) => { const p = path.join(checkout, rel); fs.writeFileSync(p, Buffer.from(head)); fs.truncateSync(p, BIG_BYTES); return p; };
    const elf = [0x7f, 0x45, 0x4c, 0x46];
    const core = big('bin/gstack-cso-core', elf);
    const exe = big('bin/gstack-cso-core.exe', [0x4d, 0x5a, 0x90, 0x00]);
    const found = [big('dist/blob.bin', elf), big('bin/chats.tar', elf), big('bin/notes.txt', [0x68, 0x69, 0x0a, 0x0a])];
    const r = sweepResult(start, inventory([root], checkout, []));
    expect(r.found.map(f => f.path).sort()).toEqual([...found].sort());
    expect([...r.ignored!].sort((a, b) => a.path < b.path ? -1 : 1)).toEqual([{ path: core, reason: 'build-output' as const }, { path: exe, reason: 'build-output' as const }]);
    expect(ignoredLines('specialists', 1, r.ignored!)[0]).toContain('reason=build-output');
    fs.rmSync(core); fs.writeFileSync(core, 'not a binary\n'); fs.truncateSync(core, BIG_BYTES);
    fs.appendFileSync(path.join(checkout, '.gitignore'), 'bin/notes.txt\n');
    const later = sweepResult(start, inventory([root], checkout, []));
    expect(later.found.map(f => f.path).sort()).toEqual([...found, core, exe].sort());
    expect(later.ignored ?? []).toEqual([]);
  });

  // Value: protects=a byte-identical copy of the runtime running the sweep (process.execPath; gstack-evals#463 copies its own bun to /tmp/hm-hold-*/.bun/bin/bun)
  //   is printed as FETCH_IGNORED host-runtime, not a download; fails_when=a test that copies the host's bun stops /ship with FETCH_VIOLATION and FETCH_RERUN_BLOCKED,
  //   or the exemption lets through a binary named bun whose bytes differ (one flipped byte, one appended byte) or a copy swapped for other bytes later;
  //   why_new=GST-3959; seam=inventory; no_claim=a copy of any other runtime, an older bun or a runtime whose own path was rewritten during the stage
  test.skipIf(fs.statSync(process.execPath).size < BIG_BYTES)('a byte-identical copy of the host runtime is ignored; a modified binary named bun is still a download', async () => {
    const root = tmp();
    const checkout = path.join(root, 'checkout');
    repoAt(checkout);
    const start = inventory([root], checkout, []);
    await Bun.sleep(30);
    const bun = (hold: string) => { const p = path.join(root, hold, '.bun', 'bin', 'bun'); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.copyFileSync(process.execPath, p); return p; };
    const copy = bun('hm-hold-a'), flipped = bun('hm-hold-b'), grown = bun('hm-hold-c');
    const fd = fs.openSync(flipped, 'r+');
    try { const b = Buffer.alloc(1); fs.readSync(fd, b, 0, 1, BIG_BYTES - 1); b[0] = b[0]! ^ 0xff; fs.writeSync(fd, b, 0, 1, BIG_BYTES - 1); } finally { fs.closeSync(fd); }
    fs.appendFileSync(grown, Buffer.from([0]));
    const r = sweepResult(start, inventory([root], checkout, []));
    expect(r.found.map(f => [f.path, f.kind]).sort()).toEqual([[flipped, 'download'], [grown, 'download']].sort());
    expect(r.ignored).toEqual([{ path: copy, reason: 'host-runtime' }]);
    expect(ignoredLines('specialists', 1, r.ignored!)[0]).toContain('reason=host-runtime');
    const mid = inventory([root], checkout, []);
    fs.rmSync(copy); fs.writeFileSync(copy, ''); fs.truncateSync(copy, BIG_BYTES);
    expect(sweepResult(mid, inventory([root], checkout, [])).found.map(f => f.path)).toEqual([copy]);
  });

  // Value: protects=a build output already on disk when a stage starts is never counted, as on main where it sat in start.big;
  //   fails_when=an uncommitted .gitignore edit or a git timeout at the end walk moves it from ignored to big and the stage is voided as FETCH_VIOLATION;
  //   why_new=ship-4672 p1/red-team#1; seam=sweepDiff; no_claim=files the stage itself wrote
  test('a build output ignored at the start of a stage and big at its end is not a download', () => {
    const core = '/r/checkout/bin/gstack-cso-core';
    const start = { at: 1, roots: ['/r'], repos: {}, big: {}, ignored: { [core]: { reason: 'build-output' as const } } };
    const r = sweepResult(start, { at: 2, roots: ['/r'], repos: {}, big: { [core]: BIG_BYTES }, ignored: {} });
    expect([r.verdict, r.found]).toEqual(['clean', []]);
  });

  // Value: protects=strictly parsed loopback URLs (http/https/git on 127.0.0.1, localhost, [::1]) are treated as non-network local test fixtures and print FETCH_IGNORED, while spoofed hosts, non-loopback IPs, SCP/SSH forms, helpers, dual-remote repos, and insteadOf-to-network rewrites still trigger FETCH_VIOLATION;
  //   fails_when=a test suite creating temporary git clones against a local loopback test server triggers a false-positive FETCH_VIOLATION, or any spoofed/remote URL bypasses the fetch rule;
  //   why_new=peer test suites cloning against http://127.0.0.1:<port>/... in /tmp triggered false-positive FETCH_VIOLATION; seam=networkRemote, remotes, inventory, sweepResult, ignoredLines; no_claim=that local services cannot proxy to remote networks
  test('loopback git URLs (127.0.0.1, localhost, [::1]) sweep clean as FETCH_IGNORED; spoofed, SSH/SCP, helper and remote URLs still trigger FETCH_VIOLATION', async () => {
    const loopbackUrls = [
      'http://127.0.0.1:41234/v1/apps/sample/git',
      'http://127.0.0.1:41234/test/repo.git',
      'https://127.0.0.1:8443/test/repo.git',
      'git://127.0.0.1:9418/test/repo.git',
      'http://localhost:41234/test/repo.git',
      'HTTP://LOCALHOST:41234/test/repo.git',
      'https://localhost/test/repo.git',
      'git://localhost/test/repo.git',
      'http://[::1]:41234/test/repo.git',
      'https://[::1]:8443/test/repo.git',
      'git://[::1]:9418/test/repo.git',
      'http://[::1]/test/repo.git',
      `http://ci-bot:${FAKE}@127.0.0.1:41234/test/auth.git?tok=${FAKE}`,
    ];
    for (const u of loopbackUrls) expect([u, isLoopbackUrl(u), networkRemote(u)]).toEqual([u, true, false]);

    const nonLoopbackUrls = [
      'http://127.0.0.1.evil.com/repo.git',
      'http://localhost.evil.com/repo.git',
      'http://sub.localhost/repo.git',
      'http://localhost./repo.git',
      'http://127.0.0.1@evil.com/repo.git',
      ['http://127.0.0.1', '80@evil.com/repo.git'].join(':'),
      'http://user@evil.com@127.0.0.1/repo.git',
      'http://user%40evil.com@127.0.0.1:41234/repo.git',
      'http://127.0.0.1\\@evil.com/repo.git',
      'git://evil.com\\@127.0.0.1/repo.git',
      'git://user@127.0.0.1:9418/repo.git',
      'http:127.0.0.1/repo.git',
      'http://127.0.0.1:0/repo.git',
      'http://127.0.0.1:99999/repo.git',
      'http://127.0.0.2:41234/repo.git',
      'http://127.1/repo.git',
      'http://0.0.0.0:41234/repo.git',
      'http://10.0.0.1/repo.git',
      'http://169.254.169.254/latest/meta-data',
      'https://github.com/org/repo.git',
      'git@127.0.0.1:org/repo.git',
      'git@localhost:org/repo.git',
      '127.0.0.1:org/repo.git',
      '[::1]:r.git',
      'ssh://127.0.0.1/repo.git',
      'git+ssh://127.0.0.1/repo.git',
      'persistent-https::http://127.0.0.1:41234/repo.git',
      'ext::git-upload-pack http://127.0.0.1:41234/repo.git',
    ];
    for (const u of nonLoopbackUrls) expect([u, isLoopbackUrl(u), networkRemote(u)]).toEqual([u, false, true]);

    const root = tmp();
    const checkout = path.join(root, 'checkout');
    repoAt(checkout);
    const start = inventory([root], checkout, []);
    await Bun.sleep(30);
    repoAt(path.join(root, 'lb-ipv4'), 'http://127.0.0.1:41234/v1/apps/sample/git');
    repoAt(path.join(root, 'lb-host'), 'http://localhost:41234/test/repo.git');
    repoAt(path.join(root, 'lb-ipv6'), 'http://[::1]:41234/test/repo.git');
    repoAt(path.join(root, 'lb-auth'), `http://ci-bot:${FAKE}@127.0.0.1:41234/test/auth.git?tok=${FAKE}`);
    const cleanEnd = inventory([root], checkout, []);
    const cleanRes = sweepResult(start, cleanEnd);
    expect([cleanRes.verdict, cleanRes.found]).toEqual(['clean', []]);
    expect((cleanRes.ignored ?? []).map(i => [path.relative(root, i.path), i.reason, i.remote]).sort()).toEqual([
      ['lb-auth', 'loopback-remote', 'http://127.0.0.1:41234/test/auth.git?<redacted>'],
      ['lb-host', 'loopback-remote', 'http://localhost:41234/test/repo.git'],
      ['lb-ipv4', 'loopback-remote', 'http://127.0.0.1:41234/v1/apps/sample/git'],
      ['lb-ipv6', 'loopback-remote', 'http://[::1]:41234/test/repo.git'],
    ]);
    const igLines = ignoredLines('specialists', 1, cleanRes.ignored ?? []);
    expect(igLines.every(l => l.includes('reason=loopback-remote'))).toBe(true);
    expect(JSON.stringify([cleanEnd, cleanRes, igLines])).not.toMatch(/FAKETOKEN|ci-bot/);

    const mid = inventory([root], checkout, []);
    await Bun.sleep(30);
    repoAt(path.join(root, 'spoof-suffix'), 'http://127.0.0.1.evil.com/repo.git');
    repoAt(path.join(root, 'spoof-userinfo'), 'http://127.0.0.1@evil.com/repo.git');
    repoAt(path.join(root, 'real-gh'), 'https://github.com/org/repo.git');
    repoAt(path.join(root, 'priv-10'), 'http://10.0.0.1/repo.git');
    repoAt(path.join(root, 'imds'), 'http://169.254.169.254/latest/meta-data');
    repoAt(path.join(root, 'scp-lb'), 'git@127.0.0.1:org/repo.git');
    const dual = path.join(root, 'dual-remote');
    repoAt(dual, 'http://127.0.0.1:41234/test/repo.git');
    expect(spawnSync('git', ['remote', 'add', 'upstream', 'https://github.com/org/repo.git'], { cwd: dual, encoding: 'utf8', timeout: 30_000 }).status).toBe(0);
    const rewritten = path.join(root, 'insteadof-net');
    repoAt(rewritten, 'http://127.0.0.1:41234/org/repo.git');
    expect(spawnSync('git', ['config', 'url.https://github.com/.insteadOf', 'http://127.0.0.1:41234/'], { cwd: rewritten, encoding: 'utf8', timeout: 30_000 }).status).toBe(0);
    const badRes = sweepResult(mid, inventory([root], checkout, []));
    expect(badRes.verdict).toBe('violation');
    expect(badRes.found.map(f => path.relative(root, f.path)).sort()).toEqual([
      'dual-remote', 'imds', 'insteadof-net', 'priv-10', 'real-gh', 'scp-lb', 'spoof-suffix', 'spoof-userinfo',
    ]);
  });

  // Value: protects=only a build output is excused at its start path; fails_when=a fixture-marker, local-remote or loopback-remote directory swapped for a big
  //   download at the same path reads clean; why_new=ship-4672 p2/outside-voice#1; seam=sweepDiff; no_claim=a build output replaced in place
  test('an ignored directory swapped for a big file at the same path is still a download', () => {
    for (const reason of ['fixture-marker', 'local-remote', 'loopback-remote'] as const) {
      const dir = '/r/fixtures/root';
      const r = sweepResult({ at: 1, roots: ['/r'], repos: {}, big: {}, ignored: { [dir]: { reason } } }, { at: 2, roots: ['/r'], repos: {}, big: { [dir]: BIG_BYTES }, ignored: {} });
      expect([r.verdict, r.found.map(f => f.path)]).toEqual(['violation', [dir]]);
    }
  });

  test('a partial start inventory makes what the end walk finds a partial note, not a violation', () => {
    const root = tmp();
    const checkout = path.join(root, 'checkout');
    repoAt(checkout);
    repoAt(path.join(root, 'old'), 'https://github.com/x/old.git');
    const start = { ...inventory([root], checkout, []), partial: 'past 20s' };
    delete start.repos[path.join(root, 'old')];
    const end = inventory([root], checkout, []);
    expect(sweepDiff(start, end).map(f => path.relative(root, f.path))).toEqual(['old']);
    const r = sweepResult(start, end);
    expect([r.verdict, r.partial, r.found.length]).toEqual(['partial', 'past 20s', 1]);
    expect(sweepResult({ ...start, partial: undefined }, end).verdict).toBe('violation');
    expect(sweepResult(null, null)).toEqual({ found: [], verdict: 'partial', partial: 'no start inventory' });
  });
});

describe('review-sweep quarantine and printed paths (GST-1322 PR B /ship pass 1)', () => {
  // Value: protects=a quarantined reader's findings leave every consumer of the ledger's ids, so review-scope summary (REVIEW_LOOP) still runs after a fetch violation;
  //   fails_when=ledgerBlockers throws "collected id … is missing from merged.jsonl" or ledgerPass still counts the quarantined ids; why_new=ship-b-p1 red-team#1 (CRITICAL, reproduced);
  //   seam=collect, quarantineStage, ledgerBlockers, ledgerPass; no_claim=that the rerun's findings are judged
  test('a quarantined reader with a CRITICAL leaves ledgerBlockers and ledgerPass', () => {
    const out = tmp();
    const ledger = path.join(out, 'review-ledger.jsonl');
    const merged = path.join(out, 'merged.jsonl');
    const reply = path.join(out, 'security.txt');
    fs.writeFileSync(reply, '1. **CRITICAL**: a.ts:3 leaks a token\nBlocks: yes\n');
    const c = collect(ledger, 'specialist/security', fs.readFileSync(reply, 'utf8'), merged, reply);
    expect(c.lines.map(l => l.id)).toEqual(['specialist/security#1']);
    expect(ledgerBlockers(ledger).map(b => b.id)).toEqual(['specialist/security#1']);
    const m = { pass: 'p1', out, ledger, merged, readers: [{ reader: 'specialist/security', role: 'specialist', name: 'security', title: 'security', stage: 'specialists', state: 'collected', output: reply }] } as unknown as Manifest;
    quarantineStage(m, 'specialists', 1);
    expect(ledgerBlockers(ledger)).toEqual([]);
    expect(ledgerPass(ledger).ids).toEqual([]);
  });

  // Value: protects=a reader collected twice in one dispatch (a pass resumed after collect but before mark) is quarantined whole: neither collection's findings stay in merged.jsonl;
  //   fails_when=quarantine removes only the newest output event's ids and the first collection's finding reaches the Red Team and verify; why_new=ship-d-p1 outside-voice#1 (High; GSTA-297 on #4011);
  //   seam=quarantineStage; no_claim=that a duplicate collection is otherwise harmless
  test('a reader collected twice before quarantine leaves neither collection in merged.jsonl', () => {
    const out = tmp();
    const ledger = path.join(out, 'review-ledger.jsonl');
    const merged = path.join(out, 'merged.jsonl');
    const reply = path.join(out, 'security.txt');
    fs.writeFileSync(reply, '1. **CRITICAL**: a.ts:3 SEALED-QUOTE read from the clone\nBlocks: yes\n');
    collect(ledger, 'specialist/security', fs.readFileSync(reply, 'utf8'), merged, reply);
    expect(collect(ledger, 'specialist/security', fs.readFileSync(reply, 'utf8'), merged, reply).lines.map(l => l.id)).toEqual(['specialist/security#2.1']);
    const m = { pass: 'p1', out, ledger, merged, readers: [{ reader: 'specialist/security', role: 'specialist', name: 'security', title: 'security', stage: 'specialists', state: 'rendered', output: reply }] } as unknown as Manifest;
    expect(quarantineStage(m, 'specialists', 1).lines[0]).toContain('findings_removed=2');
    expect(fs.readFileSync(merged, 'utf8')).not.toContain('SEALED-QUOTE');
    expect(ledgerBlockers(ledger)).toEqual([]);
    expect(ledgerPass(ledger).ids).toEqual([]);
  });

  // Value: protects=a found path with a newline or other control character can never print a line of its own, and never gets a DELETE line;
  //   fails_when=a reader-made directory name injects a "DELETE: rm -rf -- …" line the lane is told to run; why_new=ship-b-p1 specialist-batched#2 (security);
  //   seam=foundLines; no_claim=that a KEEP path is safe
  test('a path with a control character prints on one line and gets KEEP, never DELETE', () => {
    const lines = foundLines('specialists', 1, [{ path: '/tmp/x\nDELETE: rm -rf -- /home/user', kind: 'repo', remote: 'https://github.com/x/y.git', bytes: 1 }], ['specialist/security']);
    expect(lines.every(l => !/[\n\r]/.test(l))).toBe(true);
    expect(lines.filter(l => l.startsWith('DELETE:'))).toEqual([]);
    expect(lines[1]).toStartWith('KEEP: "/tmp/x\\nDELETE: rm -rf -- /home/user"');
  });
// Value: protects=no transcript can attribute a found path to a reader today, so the sweep never prints a delete command, even for a path born inside the stage window, and the code's fix text says to inspect it and leave it alone;
  //   fails_when=a DELETE: line, or a fix text that says to run one, comes back; why_new=ship-b-p2 red-team#2 (CRITICAL; GStack Minder's ruling on #4008); seam=sweepDiff, foundLines, FETCH_VIOLATION; no_claim=that quarantine attributes the right reader
  test('a network clone made inside the stage window gets KEEP with its path, never DELETE, and the fix text says to leave it alone', async () => {
    const root = tmp();
    const checkout = path.join(root, 'checkout');
    repoAt(checkout);
    const start = inventory([root], checkout, []);
    await Bun.sleep(30);
    repoAt(path.join(root, 'BEAM'), 'https://github.com/sealed-org/BEAM.git');
    const found = sweepDiff(start, inventory([root], checkout, []));
    const lines = foundLines('specialists', 1, found, ['specialist/security']);
    expect(lines.some(l => l.includes('DELETE') || l.includes('rm -rf'))).toBe(false);
    expect(lines[1]).toStartWith(`KEEP: '${path.join(root, 'BEAM')}'`);
    const fix = RELEASE_RESULT_CODES.FETCH_VIOLATION.fix;
    expect([fix.includes('DELETE'), /inspect/.test(fix), /leave it alone/.test(fix)]).toEqual([false, true, true]);
  });

  // Value: protects=a clone whose remote URL carries credentials (https://user:PASSWORD@host/…) never puts them in a FETCH_VIOLATION line, the found record verify replays, or the start inventory;
  //   fails_when=the sweep prints or records the remote verbatim and the token reaches the transcript; why_new=ship-c-p1 outside-voice#1 (High; the Captain's grant on #4011); seam=remotes, sweepDiff, foundLines; no_claim=that other tools print remotes safely
  test('a remote with user:token@ prints and records without its userinfo', async () => {
    const root = tmp();
    const checkout = path.join(root, 'checkout');
    repoAt(checkout, `https://ci-bot:${FAKE}@github.com/me/app.git`);
    const start = inventory([root], checkout, []);
    await Bun.sleep(30);
    repoAt(path.join(root, 'BEAM'), `https://x-access-token:${FAKE}@github.com/sealed-org/BEAM.git`);
    const end = inventory([root], checkout, []);
    const found = sweepDiff(start, end);
    const lines = foundLines('specialists', 1, found, ['specialist/security']);
    expect(lines[0]).toContain(' remote=https://github.com/sealed-org/BEAM.git ');
    expect(JSON.stringify([start, end, found, lines])).not.toMatch(/FAKETOKEN|ci-bot|x-access-token/);
  });
// Value: protects=a remote value that is not a URL (or git's user@host:path form) is recorded and printed as <redacted>, never raw;
  //   fails_when=an unparseable value with credentials (a git transport form, a broken authority) is stored verbatim; why_new=GSTA-297 (fail-closed redaction on #4011); seam=redactUrl; no_claim=that <redacted> remotes are detected as network clones
  test('remote values redact fail-closed: userinfo and query go, unparseable values read <redacted>, plain URLs and scp forms stay', () => {
    expect(redactUrl(`https://bot:${FAKE}@github.com/sealed-org/BEAM.git#x`)).toBe('https://github.com/sealed-org/BEAM.git#x');
    expect(redactUrl('https://FAKETOKEN@github.com/x/y.git')).toBe('https://github.com/x/y.git');
    expect(redactUrl(`ssh://git:${FAKE}@example.com:2222/x/y.git`)).toBe('ssh://example.com:2222/x/y.git');
    expect(redactUrl('https://github.com/x/y.git?private_token=FAKETOKEN')).toBe('https://github.com/x/y.git?<redacted>');
    expect(redactUrl(`persistent-https::https://bot:${FAKE}@github.com/x/y.git`)).toBe('<redacted>');
    expect(redactUrl(`https://bot:${FAKE}@x@[bad/x`)).toBe('<redacted>');
    expect(redactUrl('/srv/mirror/app.git')).toBe('<redacted>');
    for (const plain of ['https://github.com/sealed-org/BEAM.git', 'https://github.com/sealed-org/PLAIN.git#x', 'git@github.com:sealed-org/BEAM.git', 'github.com:sealed-org/BEAM.git', 'file:///srv/mirror/app.git']) expect(redactUrl(plain)).toBe(plain);
  });

  // Value: protects=a remote is classified as network on its raw value, so a form redaction shows as <redacted> still counts as a fetch;
  //   fails_when=a clone whose remote is `user@host:~/repo`, `host:path`, `[::1]:path`, a `<transport>::` helper or an unlisted scheme is treated as local; why_new=ship-d-p1 outside-voice#2 (High) and adversarial-native#5; seam=networkRemote, remotes; no_claim=that every git transport is listed
  test('remotes are classified on the raw value: every ssh, helper and scheme form is network, local paths and file: are not', async () => {
    for (const net of ['github.com:sealed-org/BEAM.git', 'git@host:~/repo', `bot:${FAKE}@host:r.git`, '[::1]:r.git', 'persistent-https::https://github.com/x/y.git', 'git+ssh://host/r.git', 'https://github.com/x/y.git']) expect([net, networkRemote(net)]).toEqual([net, true]);
    for (const local of ['/srv/mirror/app.git', '../app.git', './a:b', 'C:/repos/app.git', 'file:///srv/mirror/app.git', 'FILE:/x']) expect([local, networkRemote(local)]).toEqual([local, false]);
    const root = tmp();
    const checkout = path.join(root, 'checkout');
    repoAt(checkout);
    const start = inventory([root], checkout, []);
    await Bun.sleep(30);
    repoAt(path.join(root, 'tilde'), `bot:${FAKE}@host:~/sealed.git`);
    const found = sweepDiff(start, inventory([root], checkout, []));
    expect(found.map(f => [path.relative(root, f.path), f.remote])).toEqual([['tilde', '<redacted>']]);
  });
});

describe('review-sweep and Capy platform state (GST-3359)', () => {
  const home = (dir: string) => {
    const h = path.join(dir, 'home');
    fs.mkdirSync(path.join(h, '.capy', 'drive-engine', 'loc'), { recursive: true });
    fs.mkdirSync(path.join(h, '.capy', 'work'), { recursive: true });
    fs.mkdirSync(path.join(h, 'dl'), { recursive: true });
    fs.writeFileSync(path.join(h, '.capy', 'drive-engine', 'loc', 'state.db'), 'x');
    fs.writeFileSync(path.join(h, 'dl', 'old.bin'), 'x');
    return h;
  };
  const sweepStage = (dir: string, env: NodeJS.ProcessEnv, during: () => void) => {
    const m = manifest([spec('security')]);
    made.push(m.out);
    const f = writeManifestFile(m);
    const run = (phase: string) => bin(dir, env, ['sweep', '--manifest', f, '--stage', 'specialists', '--phase', phase]);
    const start = run('start');
    expect(start.status, start.stderr).toBe(0);
    during();
    const end = run('end');
    expect(end.status, end.stderr).toBe(0);
    return end.stdout;
  };

  // Value: protects=Capy's own drive sync database, present at the stage's start and grown past BIG_BYTES during it, is neither a fetch nor a FETCH_RERUN_BLOCKED path, through the registered sweep command with HOME as Capy sets it;
  //   fails_when=~/.capy/drive-engine/<location>/state.db crossing 100 MB quarantines the stage and blocks every later stage of the pass; why_new=GST-3359 (GEVA-558 on gstack-evals#393 at 1.102.1.0);
  //   seam=gstack-review-dispatch sweep --phase start/end, inventory's drive-engine database exemption; no_claim=that a download a reader names state.db under ~/.capy/drive-engine is seen
  test('Capy\'s drive sync database growing past the line during a stage is not a download', () => {
    const { dir, env } = repo();
    made.push(dir);
    const real = fs.realpathSync(dir);
    const h = home(real);
    const out = sweepStage(real, { ...env, HOME: h, GSTACK_SWEEP_ROOTS: real }, () => fs.truncateSync(path.join(h, '.capy', 'drive-engine', 'loc', 'state.db'), BIG_BYTES + 1));
    expect(out).toContain('FETCH_SWEEP: clean stage=specialists attempt=1 found=0');
    expect(out).not.toContain('FETCH_VIOLATION');
  });

  // Value: protects=the exemption is the drive sync engine's database files only: a stage that downloads a new big file under ~/.capy/drive-engine, ~/.capy/work or home, or writes an existing small file past the line, is still a violation;
  //   fails_when=the drive-engine exemption widens to the whole folder, to ~/.capy/work, to ~/.capy, or to every file present at the start; why_new=GST-3359 deny control (the guard changes additively against main);
  //   seam=gstack-review-dispatch sweep --phase end; no_claim=that a download under 100 MB is seen
  test('a real large download under ~/.capy/drive-engine or ~/.capy/work, and a file the stage wrote past the line, are still violations', () => {
    const { dir, env } = repo();
    made.push(dir);
    const real = fs.realpathSync(dir);
    const h = home(real);
    const out = sweepStage(real, { ...env, HOME: h, GSTACK_SWEEP_ROOTS: real }, () => {
      fs.writeFileSync(path.join(h, '.capy', 'work', 'chats.tar'), '');
      fs.truncateSync(path.join(h, '.capy', 'work', 'chats.tar'), BIG_BYTES);
      fs.truncateSync(path.join(h, 'dl', 'old.bin'), BIG_BYTES);
      fs.writeFileSync(path.join(h, '.capy', 'drive-engine', 'loc', 'repo.tar'), '');
      fs.truncateSync(path.join(h, '.capy', 'drive-engine', 'loc', 'repo.tar'), BIG_BYTES);
    });
    const found = out.split('\n').filter(l => l.startsWith('FETCH_VIOLATION:'));
    expect(found.map(l => /kind=(\w+) path='([^']*)'/.exec(l)!.slice(1).join(' ')).sort()).toEqual([
      `download ${path.join(h, '.capy', 'drive-engine', 'loc', 'repo.tar')}`, `download ${path.join(h, '.capy', 'work', 'chats.tar')}`, `download ${path.join(h, 'dl', 'old.bin')}`,
    ]);
    expect(out).toContain('FETCH_SWEEP: violation stage=specialists attempt=1 found=3');
  });

  // Value: protects=through the registered sweep command, a stage during which a test copies the runtime the command runs on into the temp dir sweeps clean
  //   with a FETCH_IGNORED host-runtime line, while the same copy with one appended byte is still a violation; fails_when=gstack-evals#463's hold test
  //   (GST-3959) stops /ship again, or the exemption reaches a binary that is not byte-identical; seam=gstack-review-dispatch sweep --phase start/end;
  //   no_claim=a copy of a runtime other than the one the sweep command runs on
  test.skipIf(fs.statSync(process.execPath).size < BIG_BYTES)('a copy of the runtime the sweep runs on is not a download; the same copy with one more byte is', () => {
    const { dir, env } = repo();
    made.push(dir);
    const real = fs.realpathSync(dir);
    const h = home(real);
    const runEnv = { ...env, HOME: h, GSTACK_SWEEP_ROOTS: real };
    const exe = spawnSync('bash', ['-c', 'exec bun --no-env-file --config=/dev/null --tsconfig-override=/dev/null -e "process.stdout.write(process.execPath)"'], { cwd: real, env: runEnv, encoding: 'utf8', timeout: 30_000 }).stdout;
    expect(fs.statSync(exe).size).toBeGreaterThanOrEqual(BIG_BYTES);
    const copy = (hold: string) => { const p = path.join(real, hold, '.bun', 'bin', 'bun'); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.copyFileSync(exe, p); return p; };
    const clean = sweepStage(real, runEnv, () => copy('hm-hold-a'));
    expect(clean).toContain('FETCH_SWEEP: clean stage=specialists attempt=1 found=0');
    expect(clean).toContain(`FETCH_IGNORED: stage=specialists attempt=1 path='${path.join(real, 'hm-hold-a', '.bun', 'bin', 'bun')}' reason=host-runtime`);
    const dirty = sweepStage(real, runEnv, () => fs.appendFileSync(copy('hm-hold-b'), Buffer.from([0])));
    expect(dirty).toContain(`kind=download path='${path.join(real, 'hm-hold-b', '.bun', 'bin', 'bun')}'`);
    expect(dirty).toContain('FETCH_SWEEP: violation stage=specialists attempt=1 found=1');
  });

  // Value: protects=through the registered sweep command, a stage during which a local test creates a git clone against a loopback HTTP server sweeps clean with FETCH_IGNORED loopback-remote, while a spoofed host still triggers FETCH_VIOLATION;
  //   fails_when=gstack-review-dispatch sweep --phase end quarantines a clean stage over a loopback test clone, or misses a spoofed loopback-looking remote;
  //   why_new=registered-CLI end-to-end proof for loopback test remotes; seam=gstack-review-dispatch sweep --phase start/end; no_claim=that other remote URLs are allowed
  test('a loopback test clone made during a stage sweeps clean through the CLI; a spoofed loopback remote triggers FETCH_VIOLATION', () => {
    const { dir, env } = repo();
    made.push(dir);
    const real = fs.realpathSync(dir);
    const h = home(real);
    const runEnv = { ...env, HOME: h, GSTACK_SWEEP_ROOTS: real };
    const clean = sweepStage(real, runEnv, () => {
      repoAt(path.join(real, 'loopback-clone'), 'http://127.0.0.1:41234/test/repo.git');
    });
    expect(clean).toContain('FETCH_SWEEP: clean stage=specialists attempt=1 found=0');
    expect(clean).toContain(`FETCH_IGNORED: stage=specialists attempt=1 path='${path.join(real, 'loopback-clone')}' reason=loopback-remote remote=http://127.0.0.1:41234/test/repo.git`);
    expect(clean).not.toContain('FETCH_VIOLATION');
    const dirty = sweepStage(real, runEnv, () => {
      repoAt(path.join(real, 'spoof-clone'), 'http://127.0.0.1@evil.com/repo.git');
    });
    expect(dirty).toContain(`FETCH_VIOLATION: stage=specialists attempt=1 kind=repo path='${path.join(real, 'spoof-clone')}' remote=http://evil.com/repo.git`);
    expect(dirty).toContain('FETCH_SWEEP: violation stage=specialists attempt=1 found=1');
    const globalCfg = path.join(real, 'global.gitconfig');
    fs.writeFileSync(globalCfg, '[url "https://github.com/"]\n\tinsteadOf = http://127.0.0.1:41234/\n');
    const globalRewrite = sweepStage(real, { ...runEnv, GIT_CONFIG_GLOBAL: globalCfg }, () => {
      repoAt(path.join(real, 'global-rewrite-clone'), 'http://127.0.0.1:41234/org/repo.git');
    });
    expect(globalRewrite).toContain(`FETCH_VIOLATION: stage=specialists attempt=1 kind=repo path='${path.join(real, 'global-rewrite-clone')}' remote=https://github.com/org/repo.git`);
    expect(globalRewrite).toContain('FETCH_SWEEP: violation stage=specialists attempt=1 found=1');
    const incFile = path.join(real, 'included-remote.gitconfig');
    fs.writeFileSync(incFile, '[remote "upstream"]\n\turl = https://github.com/org/included.git\n');
    const incHit = sweepStage(real, runEnv, () => {
      const d = path.join(real, 'include-clone');
      repoAt(d, 'http://127.0.0.1:41234/test/repo.git');
      fs.appendFileSync(path.join(d, '.git', 'config'), `\n[include]\n\tpath = ${incFile}\n`);
    });
    expect(incHit).toContain(`FETCH_VIOLATION: stage=specialists attempt=1 kind=repo path='${path.join(real, 'include-clone')}' remote=https://github.com/org/included.git`);
    const incIfHit = sweepStage(real, runEnv, () => {
      const d = path.join(real, 'includeif-clone');
      repoAt(d, 'http://127.0.0.1:41234/test/repo.git');
      fs.appendFileSync(path.join(d, '.git', 'config'), `\n[includeIf "gitdir:${real}/"]\n\tpath = ${incFile}\n`);
    });
    expect(incIfHit).toContain(`FETCH_VIOLATION: stage=specialists attempt=1 kind=repo path='${path.join(real, 'includeif-clone')}' remote=https://github.com/org/included.git`);
    const loopToLocal = sweepStage(real, runEnv, () => {
      const d = path.join(real, 'loop-to-local');
      repoAt(d, 'http://127.0.0.1:41234/test/repo.git');
      expect(spawnSync('git', ['config', `url.${path.join(real, 'mirror')}/.insteadOf`, 'http://127.0.0.1:41234/'], { cwd: d, encoding: 'utf8', timeout: 30_000 }).status).toBe(0);
    });
    expect(loopToLocal).toContain('FETCH_SWEEP: clean stage=specialists attempt=1 found=0');
    expect(loopToLocal).toContain(`FETCH_IGNORED: stage=specialists attempt=1 path='${path.join(real, 'loop-to-local')}' reason=local-remote remote=http://127.0.0.1:41234/test/repo.git`);
    const brokenCfg = path.join(real, 'broken.gitconfig');
    fs.writeFileSync(brokenCfg, '[broken\n');
    const failClosed = sweepStage(real, { ...runEnv, GIT_CONFIG_GLOBAL: brokenCfg }, () => {
      repoAt(path.join(real, 'broken-cfg-clone'), 'http://127.0.0.1:41234/test/repo.git');
    });
    expect(failClosed).toContain(`FETCH_VIOLATION: stage=specialists attempt=1 kind=repo path='${path.join(real, 'broken-cfg-clone')}' remote=<config-unreadable>`);
    expect(failClosed).toContain('FETCH_SWEEP: violation stage=specialists attempt=1 found=1');
  });

  // Value: protects=remotes() stays immune to inherited GIT_CONFIG, ignores linked worktrees without config.worktree, never falsely flags remote-less scratch repos on broken global config, fails closed on tied equal-length insteadOf rules, and still reads v99 format repos;
  //   fails_when=GIT_CONFIG hides a clone, git worktree add triggers a false FETCH_VIOLATION, a broken ~/.gitconfig flags git init, tied insteadOf picks a local rewrite over network, or v99 config skips remotes;
  //   why_new=regression proofs for remotes() config isolation and tie-breaking; seam=gstack-review-dispatch sweep --phase start/end; no_claim=that other git config keys are evaluated
  test('remotes() isolates GIT_CONFIG, ignores linked worktrees, tolerates broken global config on remote-less repos, fails closed on tied insteadOf and reads v99 repos', () => {
    const { dir, env } = repo();
    made.push(dir);
    const real = fs.realpathSync(dir);
    const h = home(real);
    const runEnv = { ...env, HOME: h, GSTACK_SWEEP_ROOTS: real };
    const brokenCfg = path.join(real, 'broken.gitconfig');
    fs.writeFileSync(brokenCfg, '[broken\n');
    const scratchUnderBroken = sweepStage(real, { ...runEnv, GIT_CONFIG_GLOBAL: brokenCfg }, () => {
      repoAt(path.join(real, 'scratch-no-remote'));
    });
    expect(scratchUnderBroken).toContain('FETCH_SWEEP: clean stage=specialists attempt=1 found=0');
    const emptyCfg = path.join(real, 'empty.gitconfig');
    fs.writeFileSync(emptyCfg, '');
    const gitConfigEnvBypass = sweepStage(real, { ...runEnv, GIT_CONFIG: emptyCfg }, () => {
      repoAt(path.join(real, 'env-override-clone'), 'https://github.com/org/repo.git');
    });
    expect(gitConfigEnvBypass).toContain(`FETCH_VIOLATION: stage=specialists attempt=1 kind=repo path='${path.join(real, 'env-override-clone')}' remote=https://github.com/org/repo.git`);
    const worktreeClean = sweepStage(real, runEnv, () => {
      expect(spawnSync('git', ['remote', 'add', 'origin', 'https://github.com/org/existing.git'], { cwd: real, encoding: 'utf8', timeout: 30_000 }).status).toBe(0);
      expect(spawnSync('git', ['worktree', 'add', '-q', '-b', 'wt-check', path.join(real, 'linked-wt')], { cwd: real, encoding: 'utf8', timeout: 30_000 }).status).toBe(0);
    });
    expect(worktreeClean).toContain('FETCH_SWEEP: clean stage=specialists attempt=1 found=0');
    const tiedInsteadOf = sweepStage(real, runEnv, () => {
      const d = path.join(real, 'tied-insteadof');
      repoAt(d, 'http://127.0.0.1:41234/org/repo.git');
      fs.appendFileSync(
        path.join(d, '.git', 'config'),
        `\n[url "${path.join(real, 'mirror')}/"]\n\tinsteadOf = http://127.0.0.1:41234/\n[url "https://github.com/"]\n\tinsteadOf = http://127.0.0.1:41234/\n`,
      );
    });
    expect(tiedInsteadOf).toContain(`FETCH_VIOLATION: stage=specialists attempt=1 kind=repo path='${path.join(real, 'tied-insteadof')}' remote=https://github.com/org/repo.git`);
    const v99 = sweepStage(real, runEnv, () => {
      const d = path.join(real, 'v99-clone');
      repoAt(d, 'https://github.com/org/v99.git');
      const cfgPath = path.join(d, '.git', 'config');
      fs.writeFileSync(cfgPath, fs.readFileSync(cfgPath, 'utf8').replace(/repositoryformatversion = \d+/, 'repositoryformatversion = 99'));
    });
    expect(v99).toContain(`FETCH_VIOLATION: stage=specialists attempt=1 kind=repo path='${path.join(real, 'v99-clone')}' remote=https://github.com/org/v99.git`);
  });
});
