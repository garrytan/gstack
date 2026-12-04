/**
 * Static and offline pins for `bun run test:ubicloud` (scripts/ubicloud/).
 * The VM path needs a Ubicloud token and costs money, so it is exercised by
 * hand; these checks keep its environment from drifting away from the
 * required CI free lane it mirrors, and prove it fails before any network
 * call when the token is absent.
 */
import { describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fakeVm, gitSrc, killSession, until, vmDirs } from './helpers/ubi-runner-fake-vm';

const ROOT = resolve(import.meta.dir, '..');
const DIR = join(ROOT, 'scripts/ubicloud');
const read = (rel: string) => readFileSync(join(ROOT, rel), 'utf8');

type Step = { uses?: string; run?: string; with?: Record<string, unknown>; env?: Record<string, string> };
const workflow = Bun.YAML.parse(read('.github/workflows/free-tests.yml')) as { jobs: Record<string, { steps: Step[] }> };
const freeSuite = workflow.jobs['free-suite'].steps;

describe('ubicloud free-suite runner', () => {
  test('setup pins the same Bun version as the CI free-suite job', () => {
    const ciBun = freeSuite.find(step => step.uses?.startsWith('oven-sh/setup-bun'))?.with?.['bun-version'];
    expect(ciBun).toBeDefined();
    expect(read('scripts/ubicloud/setup-free-suite.sh')).toContain(`BUN_VERSION=${ciBun}\n`);
  });

  test('setup performs the CI job’s build steps', () => {
    const setup = read('scripts/ubicloud/setup-free-suite.sh');
    for (const command of ['bun install --frozen-lockfile', 'bun run gen:skill-docs --host all', 'bun run vendor:xterm',
      'bash browse/scripts/build-node-server.sh', 'bun run build:gates']) {
      expect(freeSuite.some(step => step.run?.includes(command))).toBe(true);
      expect(setup).toContain(command);
    }
    expect(setup).toContain('chrome-sandbox');
    expect(setup).toContain('kernel.apparmor_restrict_unprivileged_userns=0');
  });

  test('the wrapper runs the suite under Xvfb with the CI lane’s strictness knobs', () => {
    const ciEnv = freeSuite.find(step => step.run?.includes('bun run test:free'))?.env ?? {};
    const wrapper = read('scripts/ubicloud/test-free.sh');
    expect(ciEnv.GSTACK_EXPECT_BINARIES).toBe('1');
    expect(ciEnv.GSTACK_FREE_RETRY_FLAKY).toBe('1');
    expect(wrapper).toContain('-s "${UBI_SIZE:-standard-16}"'); // pregate-literal: DEFAULT_SIZE="${UBI_SIZE:-standard-16}" test-free.sh intentionally requests 16 vCPUs
    expect(wrapper).toContain('--env GSTACK_EXPECT_BINARIES=1');
    expect(wrapper).toContain('--env GSTACK_FREE_RETRY_FLAKY=1');
    expect(wrapper).toContain('--env GSTACK_FLAKE_LEDGER=/tmp/gstack-free-test-flake-ledger.jsonl');
    expect(wrapper).toContain('--pull "/tmp/gstack-free-test-*:$logs"');
    expect(wrapper).toContain('--pull "work/$(basename "$root")/.context/free-test-logs:$logs"');
    expect(wrapper).toContain('xvfb-run -a bun run test:free');
    expect(JSON.parse(read('package.json')).scripts['test:ubicloud']).toBe('bash scripts/ubicloud/test-free.sh');
  });

  test('remote commands force umask 022 and teardown is trapped on exit', () => {
    const runner = read('scripts/ubicloud/ubi-runner.sh');
    expect(runner).toContain('"umask 022; $*"');
    // Armed before the create request and shielded from a second signal (record-before-create teardown, plan E2).
    expect(runner).toContain(`trap 'run_teardown "$?"' EXIT`);
    expect(runner.indexOf(`trap 'run_teardown "$?"' EXIT`)).toBeLessThan(runner.indexOf('cmd_up "${up_args[@]}" >/dev/null'));
    const teardown = runner.slice(runner.indexOf('run_teardown() {'), runner.indexOf('\n}\n', runner.indexOf('run_teardown() {')));
    expect(teardown.indexOf('trap "" INT TERM HUP QUIT')).toBeLessThan(teardown.indexOf('cmd_down "$RUN_VM"'));
  });

  test('pull retrieves the retained free-test logs and skips a glob that matches nothing', () => {
    const root = mkdtempSync(join(tmpdir(), 'ubi-pull-'));
    try {
      const remoteHome = join(root, 'remote'), bin = join(root, 'bin'), state = join(root, 'state'), local = join(root, 'local');
      mkdirSync(join(remoteHome, 'work/gstack/.context/free-test-logs'), { recursive: true });
      mkdirSync(join(remoteHome, 'tmp'), { recursive: true });
      writeFileSync(join(remoteHome, 'work/gstack/.context/free-test-logs/gstack-free-test-shard-11.log'), 'shard 11 log\n');
      mkdirSync(join(state, 'fake-vm'), { recursive: true });
      writeFileSync(join(state, 'fake-vm/env'), 'IP=192.0.2.1\n');
      mkdirSync(bin);
      writeFileSync(join(bin, 'ssh'), `#!/usr/bin/env bash\ncd ${JSON.stringify(remoteHome)} && exec bash -c "\${@: -1}"\n`);
      chmodSync(join(bin, 'ssh'), 0o755);
      const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, UBICLOUD_API_KEY: 'offline', UBI_RUNNER_STATE: state };
      const pull = (from: string) => Bun.spawnSync(['bash', join(DIR, 'ubi-runner.sh'), 'pull', 'fake-vm', from, local], { env, timeout: 10_000 });
      const empty = pull(join(remoteHome, 'tmp/gstack-free-test-*'));
      expect(empty.exitCode).toBe(0);
      expect(empty.stderr.toString()).toContain('pull: nothing matches');
      const logs = pull('work/gstack/.context/free-test-logs');
      expect(logs.exitCode).toBe(0);
      expect(readFileSync(join(local, 'free-test-logs/gstack-free-test-shard-11.log'), 'utf8')).toBe('shard 11 log\n');
      expect(existsSync(join(local, 'gstack-free-test-*'))).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  // Value: protects=a pull that cannot reach the VM fails, so a caller never keeps a stale copy as fresh; fails_when=an ssh failure in the existence check reads as "nothing matches" and exits 0 again; why_new=only a reachable VM was tested; seam=none; no_claim=real ssh error codes beyond 255
  test('pull exits non-zero when ssh fails, and only a reachable VM with no match counts as nothing to pull (GST-1441)', () => {
    const root = mkdtempSync(join(tmpdir(), 'ubi-pull-'));
    try {
      const bin = join(root, 'bin'), state = join(root, 'state');
      mkdirSync(join(state, 'fake-vm'), { recursive: true });
      writeFileSync(join(state, 'fake-vm/env'), 'IP=192.0.2.1\n');
      mkdirSync(bin);
      writeFileSync(join(bin, 'ssh'), '#!/usr/bin/env bash\necho "ssh: connect to host 192.0.2.1 port 22: Connection timed out" >&2\nexit 255\n');
      chmodSync(join(bin, 'ssh'), 0o755);
      const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, UBICLOUD_API_KEY: 'offline', UBI_RUNNER_STATE: state };
      const r = Bun.spawnSync(['bash', join(DIR, 'ubi-runner.sh'), 'pull', 'fake-vm', 'work/results', join(root, 'local')], { env, timeout: 10_000 });
      expect(r.exitCode).not.toBe(0);
      expect(r.stderr.toString()).toContain('pull failed: could not check work/results on fake-vm (exit 255)');
      expect(r.stderr.toString()).not.toContain('nothing matches');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  // Value: protects=the Ubicloud key never appears in curl's argv (visible to every local user in ps) and the pinned curl still sends it; fails_when=the key goes back on the command line, or -H @file stops delivering it; why_new=the key's argv exposure was never checked; seam=none; no_claim=curl builds older than 7.55, which lack -H @file
  test('the API key reaches curl as a header file, never in its argv, and real curl still sends it (GST-1441)', async () => {
    const root = mkdtempSync(join(tmpdir(), 'ubi-key-'));
    const key = 'sekrit-ubi-key-4711';
    try {
      const bin = join(root, 'bin'), argv = join(root, 'argv.log'), hdr = join(root, 'hdr.log');
      mkdirSync(bin);
      writeFileSync(join(bin, 'curl'), `#!/usr/bin/env bash
printf '%s\\n' "$*" >> ${JSON.stringify(argv)}
out=""; prev=""
for a in "$@"; do
  [ "$prev" = -o ] && out=$a
  [ "$prev" = -H ] && case $a in @*) cat "\${a#@}" >> ${JSON.stringify(hdr)} ;; esac
  prev=$a
done
cat >/dev/null; printf '' > "$out"; printf 200
`);
      chmodSync(join(bin, 'curl'), 0o755);
      const base = { ...process.env, UBICLOUD_API_KEY: key, UBI_RUNNER_STATE: join(root, 'state') };
      const faked = Bun.spawnSync(['bash', join(DIR, 'ubi-runner.sh'), 'cli', 'vm', 'list'], { env: { ...base, PATH: `${bin}:${process.env.PATH}` }, timeout: 10_000 });
      expect(faked.exitCode, faked.stderr.toString()).toBe(0);
      expect(readFileSync(argv, 'utf8')).not.toContain(key);
      expect(readFileSync(hdr, 'utf8')).toBe(`Authorization: Bearer ${key}\n`);
      let seen = '';
      const server = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch(req) { seen = req.headers.get('authorization') ?? ''; return new Response('eu-central-h1 vm-a\n'); } });
      try {
        const real = Bun.spawn(['bash', join(DIR, 'ubi-runner.sh'), 'cli', 'vm', 'list'], { env: { ...base, UBICLOUD_API_URL: `http://127.0.0.1:${server.port}` }, stdout: 'pipe', stderr: 'pipe', timeout: 20_000 });
        expect(await real.exited).toBe(0);
        expect(await new Response(real.stdout).text()).toBe('eu-central-h1 vm-a\n');
        expect(seen).toBe(`Bearer ${key}`);
      } finally { server.stop(true); }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('refuses to start without UBICLOUD_API_KEY, before any network call', () => {
    const env = { ...process.env, UBICLOUD_API_URL: 'http://127.0.0.1:9' } as Record<string, string | undefined>;
    delete env.UBICLOUD_API_KEY;
    const result = Bun.spawnSync(['bash', join(DIR, 'ubi-runner.sh'), 'list'], { env, timeout: 10_000 });
    expect(result.exitCode).toBe(1);
    expect(result.stderr.toString()).toContain('UBICLOUD_API_KEY is not set');
    expect(result.stdout.toString()).toBe('');
  });

  test('up and run accept only the storage sizes Ubicloud offers, before any API call; UBI_ALLOWED_STORAGE widens the list', () => {
    const root = mkdtempSync(join(tmpdir(), 'ubi-storage-'));
    try {
      const bin = join(root, 'bin'), log = join(root, 'curl.log');
      mkdirSync(bin);
      writeFileSync(join(bin, 'curl'), `#!/usr/bin/env bash\necho "curl $*" >> ${JSON.stringify(log)}\necho 000\n`);
      chmodSync(join(bin, 'curl'), 0o755);
      const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, UBICLOUD_API_KEY: 'offline', UBI_RUNNER_STATE: join(root, 'state'), UBI_VM_RECORD: join(root, 'vms.tsv'), UBI_OWNER: 't' };
      const ubi = (args: string[], extra: Record<string, string> = {}) => Bun.spawnSync(['bash', join(DIR, 'ubi-runner.sh'), ...args], { env: { ...env, ...extra }, timeout: 10_000 });
      for (const args of [['up', '-S', '100'], ['run', '--storage', '1000', '--', 'true'], ['up', '-S', '']]) {
        const r = ubi(args);
        expect(r.exitCode).toBe(1);
        expect(r.stderr.toString()).toContain('(allowed: 320 640; set UBI_ALLOWED_STORAGE when Ubicloud adds sizes)');
      }
      expect(existsSync(log)).toBe(false);
      for (const [size, extra] of [['320', {}], ['1280', { UBI_ALLOWED_STORAGE: '320 640 1280' }]] as const) {
        const accepted = ubi(['run', '-S', size, '--bogus'], extra);
        expect(accepted.stderr.toString()).toContain('run: unknown option --bogus');
      }
      expect(existsSync(log)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('ubi-runner teardown is confirmed and never sweeps other runners by default', () => {
  /**
   * Fake Ubicloud API: `vm list` returns `listed`; `vm <loc>/<name> show` is 200
   * while the name is listed and 404 after a successful destroy; `destroy`
   * returns `destroy`. Every call body is appended to calls.log. Flag files
   * beside listed change one answer: listed.destroy-fails (one name per line)
   * answers those names' destroy with 500, listed.list-status answers the list
   * with that HTTP status, and listed.list-cut makes curl exit 28 after a 200,
   * as a list cut off mid-transfer does.
   */
  function fakeApi(mode: { destroy: number; listed: string; owner?: string }) {
    const root = mkdtempSync(join(tmpdir(), 'ubi-down-'));
    const bin = join(root, 'bin'), state = join(root, 'state'), log = join(root, 'calls.log'), record = join(root, 'vms.tsv');
    mkdirSync(bin); mkdirSync(join(state, 'vm-a'), { recursive: true });
    writeFileSync(join(state, 'vm-a/env'), 'NAME=vm-a\nLOCATION=eu-central-h1\nSIZE=standard-16\nIP=192.0.2.1\nCREATED=yes\nCREATE_AT=0\nCREATE_PID=1\n');
    writeFileSync(join(root, 'listed'), mode.listed);
    writeFileSync(join(bin, 'curl'), `#!/usr/bin/env bash
out=""; while [ $# -gt 0 ]; do [ "$1" = -o ] && out=$2; shift; done
body=$(cat); echo "$body" >> ${JSON.stringify(log)}
listed=${JSON.stringify(join(root, 'listed'))}
name=$(printf '%s' "$body" | sed -n 's/.*"vm", *"[^/"]*\\/\\([^"]*\\)".*/\\1/p')
case "$body" in
  *destroy*) : > "$out"; code=${mode.destroy}; if grep -qx "$name" "$listed.destroy-fails" 2>/dev/null; then code=500; fi; if [ $code = 200 ]; then grep -v " $name$" "$listed" > "$listed.tmp"; mv "$listed.tmp" "$listed"; fi; printf '%s' $code ;;
  *'"list"'*) cat "$listed" > "$out"; if [ -f "$listed.list-status" ]; then cat "$listed.list-status"; else printf 200; fi; [ ! -f "$listed.list-cut" ] || exit 28 ;;
  *'"show"'*) if grep -q " $name$" "$listed"; then printf 'state: running\nsize: standard-16\nip4: 192.0.2.1\n' > "$out"; printf 200; else : > "$out"; printf 404; fi ;;
  *) : > "$out"; printf 200 ;;
esac
`);
    chmodSync(join(bin, 'curl'), 0o755);
    const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, UBICLOUD_API_KEY: 'offline', UBI_RUNNER_STATE: state, UBI_POLL_SECONDS: '1', UBI_VM_RECORD: record, UBI_OWNER: mode.owner ?? 'thrd1', UBI_REAP: '1' };
    const run = (...args: string[]) => Bun.spawnSync(['bash', join(DIR, 'ubi-runner.sh'), ...args], { env, timeout: 90_000 });
    const runWith = (extra: Record<string, string>, ...args: string[]) => Bun.spawnSync(['bash', join(DIR, 'ubi-runner.sh'), ...args], { env: { ...env, ...extra }, timeout: 90_000 });
    return { root, run, runWith, record, listed: join(root, 'listed'), calls: () => (existsSync(log) ? readFileSync(log, 'utf8') : '') };
  }

  test('down fails when the destroy request fails', () => {
    const f = fakeApi({ destroy: 500, listed: 'eu-central-h1 vm-a\n' });
    try {
      const r = f.run('down', 'vm-a');
      expect(r.exitCode).not.toBe(0);
      expect(r.stderr.toString()).toContain('FAILED to destroy eu-central-h1/vm-a');
    } finally { rmSync(f.root, { recursive: true, force: true }); }
  });

  // Value: protects=down -l naming another location than the VM's local record refuses before any API call and keeps the record and its key, so a typo never erases a live VM's state; fails_when=the explicit location wins over the record, or the record is removed on a 404 from the wrong location; why_new=down -l now reaches a record whose location can differ; seam=none; no_claim=real Ubicloud (fake curl)
  test('down -l with a location other than the recorded one refuses and keeps the local state; the matching location destroys', () => {
    const f = fakeApi({ destroy: 200, listed: 'eu-central-h1 vm-a\n' });
    try {
      const wrong = f.run('down', 'vm-a', '-l', 'us-east-a2');
      expect(wrong.exitCode).toBe(1);
      expect(wrong.stderr.toString()).toContain('down: vm-a is recorded in eu-central-h1, not us-east-a2; nothing destroyed and its local state kept');
      expect(existsSync(join(f.root, 'state', 'vm-a', 'env'))).toBe(true);
      expect(f.calls()).toBe('');
      const right = f.run('down', 'vm-a', '-l', 'eu-central-h1');
      expect(right.exitCode, right.stderr.toString()).toBe(0);
      expect(right.stderr.toString()).toContain('destroyed eu-central-h1/vm-a');
    } finally { rmSync(f.root, { recursive: true, force: true }); }
  });

  test('down succeeds only once the VM is no longer listed, and forgets its scratch record', () => {
    const f = fakeApi({ destroy: 200, listed: 'eu-central-h1 vm-a\neu-central-h1 other-vm\n' });
    try {
      writeFileSync(f.record, 'vm-a\teu-central-h1\tthrd1\t2026-10-10T00:00:00Z\t1\nubirun-other-1000000000-aa\teu-central-h1\tother\t2026-10-10T00:00:00Z\t2\n');
      const r = f.run('down', 'vm-a');
      expect(r.exitCode).toBe(0);
      expect(r.stderr.toString()).toContain('destroyed eu-central-h1/vm-a');
      expect(readFileSync(f.record, 'utf8')).toBe('ubirun-other-1000000000-aa\teu-central-h1\tother\t2026-10-10T00:00:00Z\t2\n');
    } finally { rmSync(f.root, { recursive: true, force: true }); }
  });

  test('gc defaults to 4h (UBI_GC_HOURS=4), spares VMs inside their TTL plus 10-minute grace, and UBI_GC_HOURS=0 / gc 0 do nothing', () => {
    const now = Math.floor(Date.now() / 1000);
    const oldTtlLess = `ubirun-thrd1-${now - 5 * 3600}-aaaa`;
    const oldExpired = `ubirun-thrd1-${now - 5 * 3600}-eeee-t3`;
    const oldExpiredInGrace = `ubirun-thrd1-${now - 4 * 3600 - 120}-gggg-t4`;
    const oldLiveTtl = `ubirun-thrd1-${now - 5 * 3600}-live-t7`;
    const freshOwn = `ubirun-thrd1-${now - 2 * 3600}-bbbb`;
    const oldOther = `ubirun-other-${now - 5 * 3600}-cccc-t1`;
    const untagged = 'ubirun-1000000000-deadbeef';
    const listed = [oldTtlLess, oldExpired, oldExpiredInGrace, oldLiveTtl, freshOwn, oldOther, untagged].map(n => `eu-central-h1 ${n}\n`).join('');
    const f = fakeApi({ destroy: 200, listed });
    try {
      expect(f.runWith({ UBI_GC_HOURS: '0' }, 'gc').exitCode).toBe(0);
      expect(f.run('gc', '0').exitCode).toBe(0);
      expect(f.calls()).toBe('');
      const r = f.run('gc');
      expect(r.exitCode, r.stderr.toString()).toBe(0);
      expect(r.stderr.toString()).toContain(`destroying stale eu-central-h1/${oldTtlLess} (owner thrd1, older than 4h)`);
      expect(r.stderr.toString()).toContain(`destroying stale eu-central-h1/${oldExpired} (owner thrd1, older than 4h)`);
      const destroyed = f.calls().split('\n').filter(l => l.includes('destroy')).map(l => l.match(/ubirun-[a-z0-9-]+/)?.[0]).sort();
      expect(destroyed).toEqual([oldTtlLess, oldExpired].sort());
      for (const kept of [oldExpiredInGrace, oldLiveTtl, freshOwn, oldOther, untagged]) expect(readFileSync(f.listed, 'utf8')).toContain(kept);
    } finally { rmSync(f.root, { recursive: true, force: true }); }
  });

  // Value: protects=up runs the default 4h owner-age sweep (UBI_GC_HOURS=4) on this owner's TTL-less and past-grace expired VMs while sparing VMs still inside their declared -t<hours> TTL or ten-minute REAP_GRACE window, and UBI_GC_HOURS=0 disables only gc while leaving TTL reap on; fails_when=default UBI_GC_HOURS drifts back to 0, gc destroys a live VM inside its TTL or 10m grace (e.g. a sibling VM pulling artifacts), or UBI_GC_HOURS=0 stops TTL reap; why_new=default UBI_GC_HOURS moved from 0 to 4 and cmd_gc must respect -t<hours> expiry plus REAP_GRACE; seam=none; no_claim=real Ubicloud API (fake curl)
  test('up runs the default 4h owner-age sweep while sparing VMs inside their TTL or 10m grace; UBI_GC_HOURS=0 disables gc while keeping TTL reap', () => {
    const now = Math.floor(Date.now() / 1000);
    const oldTtlLess = `ubirun-thrd1-${now - 5 * 3600}-aaaa`;
    const oldExpiredInGrace = `ubirun-thrd1-${now - 4 * 3600 - 120}-gggg-t4`;
    const oldLiveTtl = `ubirun-thrd1-${now - 5 * 3600}-live-t7`;
    const expired = 'ubirun-thrd1-1000000000-hhhh-t1';
    const freshOwn = `ubirun-thrd1-${now - 2 * 3600}-bbbb`;
    const oldOther = `ubirun-other-${now - 5 * 3600}-cccc-t1`;
    const listed = [oldTtlLess, oldExpiredInGrace, oldLiveTtl, expired, freshOwn, oldOther].map(n => `eu-central-h1 ${n}\n`).join('');
    const f1 = fakeApi({ destroy: 200, listed });
    try {
      const r = f1.runWith({ UBI_LEGACY_HOURS: '24', UBI_QUOTA_VCPUS: '1' }, 'up');
      expect(r.exitCode).toBe(1);
      expect(r.stderr.toString()).toContain(`destroying stale eu-central-h1/${oldTtlLess} (owner thrd1, older than 4h)`);
      const destroyed = f1.calls().split('\n').filter(l => l.includes('destroy')).map(l => l.match(/ubirun-[a-z0-9-]+/)?.[0]).sort();
      expect(destroyed).toEqual([expired, oldTtlLess].sort());
      for (const kept of [oldExpiredInGrace, oldLiveTtl, freshOwn, oldOther]) expect(readFileSync(f1.listed, 'utf8')).toContain(kept);
    } finally { rmSync(f1.root, { recursive: true, force: true }); }
    const f2 = fakeApi({ destroy: 200, listed });
    try {
      const r = f2.runWith({ UBI_GC_HOURS: '0', UBI_LEGACY_HOURS: '24', UBI_QUOTA_VCPUS: '1' }, 'up');
      expect(r.exitCode).toBe(1);
      const destroyed = f2.calls().split('\n').filter(l => l.includes('destroy')).map(l => l.match(/ubirun-[a-z0-9-]+/)?.[0]).sort();
      expect(destroyed).toEqual([expired]);
      for (const kept of [oldTtlLess, oldExpiredInGrace, oldLiveTtl, freshOwn, oldOther]) expect(readFileSync(f2.listed, 'utf8')).toContain(kept);
    } finally { rmSync(f2.root, { recursive: true, force: true }); }
  }, 30_000);

  test('gc destroys only this owner’s stale VMs: another owner’s and untagged legacy names are never touched', () => {
    const listed = 'eu-central-h1 ubirun-thrd1-1000000000-aaaa\neu-central-h1 ubirun-other-1000000000-bbbb\neu-central-h1 ubirun-1000000000-cccc\neu-central-h1 ubirun-thrd1-9999999999-dddd\n';
    const f = fakeApi({ destroy: 200, listed });
    try {
      const r = f.run('gc', '1');
      expect(r.exitCode).toBe(0);
      const destroyed = f.calls().split('\n').filter(l => l.includes('destroy'));
      expect(destroyed).toHaveLength(1);
      expect(destroyed[0]).toContain('ubirun-thrd1-1000000000-aaaa');
      expect(f.calls()).not.toMatch(/destroy.*ubirun-other/);
      expect(f.calls()).not.toMatch(/destroy.*ubirun-1000000000-cccc/);
    } finally { rmSync(f.root, { recursive: true, force: true }); }
  });

  test('list --mine shows this owner’s VMs only; owner tags are lowercase letters and digits, kept in full up to 31, starting with a letter', () => {
    const f = fakeApi({ destroy: 200, listed: 'eu-central-h1 ubirun-thrd1-1000000000-aaaa\neu-north-h1 ubirun-other-1000000000-bbbb\neu-central-h1 ubirun-1000000000-cccc\n' });
    try {
      const mine = f.run('list', '--mine');
      expect(mine.exitCode).toBe(0);
      expect(mine.stdout.toString()).toBe('eu-central-h1  ubirun-thrd1-1000000000-aaaa\n');
      const owner = Bun.spawnSync(['bash', join(DIR, 'ubi-runner.sh'), 'owner'], { env: { ...process.env, UBI_OWNER: '12-Capy_Thread-ABCDEFGH', UBI_RUNNER_STATE: f.root }, timeout: 10_000 });
      expect(owner.stdout.toString().trim()).toBe('u12capythreadabcdefgh');
      const long = Bun.spawnSync(['bash', join(DIR, 'ubi-runner.sh'), 'owner'], { env: { ...process.env, UBI_OWNER: 'a'.repeat(32), UBI_RUNNER_STATE: f.root }, timeout: 10_000 });
      expect(long.exitCode).toBe(1);
      expect(long.stderr.toString()).toContain('UBI_OWNER is 32 characters once lowercased to letters and digits');
      expect(long.stderr.toString()).toContain('(UBI_OWNER_TOO_LONG)');
    } finally { rmSync(f.root, { recursive: true, force: true }); }
  });

  // Value: protects=owners that share their first 12 characters never reap each other's VMs, and a longer owner's VMs from runner copies that cut the owner to 12 still get reaped by the machine that recorded them; fails_when=owner_id cuts the owner again (#3748), the name parser stops at 12 characters, or the cut form is read as this owner without this machine's record; why_new=the old owner case pinned the cut itself and no case had two owners sharing a prefix; seam=none; no_claim=VMs a machine created under the cut form and whose record it lost (they stay to their owner's TTL, counted as another owner's)
  test('owners sharing a 12-character prefix reap only their own expired VMs; a VM named under the old cut form is reaped only when this machine recorded it (#3748)', () => {
    const listed = ['ubirun-gstackminder1-1000000000-aaaa-t1', 'ubirun-gstackminder2-1000000000-bbbb-t1', 'ubirun-gstackminder-1000000000-cccc-t1', 'ubirun-gstackminder-1000000000-dddd-t1'].map(n => `eu-central-h1 ${n}\n`).join('');
    const f = fakeApi({ destroy: 200, listed, owner: 'gstackminder1' });
    try {
      // cccc: an older copy (five columns) recorded it under the cut owner; dddd: this copy recorded it for the 12-character owner gstackminder (sixth column full).
      writeFileSync(f.record, 'ubirun-gstackminder-1000000000-cccc-t1\teu-central-h1\tgstackminder\t2001-09-09T01:46:40Z\t1\nubirun-gstackminder-1000000000-dddd-t1\teu-central-h1\tgstackminder\t2001-09-09T01:46:40Z\t2\tfull\n');
      expect(f.run('list', '--mine').stdout.toString()).toBe('eu-central-h1  ubirun-gstackminder1-1000000000-aaaa-t1\neu-central-h1  ubirun-gstackminder-1000000000-cccc-t1\n');
      const reap = f.run('reap');
      expect(reap.exitCode).toBe(0);
      const destroyed = f.calls().split('\n').filter(l => l.includes('destroy')).map(l => l.match(/ubirun-[a-z0-9-]+/)?.[0]).sort();
      expect(destroyed).toEqual(['ubirun-gstackminder-1000000000-cccc-t1', 'ubirun-gstackminder1-1000000000-aaaa-t1']);
      expect(reap.stderr.toString()).toContain('reap: left 2 expired VMs of other owners; only their owners reap them');
      const recover = Bun.spawnSync(['bash', join(DIR, 'ubi-runner.sh'), 'recover', '--dir', join(f.root, 'bundles')], { env: { ...process.env, UBICLOUD_API_KEY: 'offline', UBI_RUNNER_STATE: join(f.root, 'state'), UBI_OWNER: 'gstackminder1' }, timeout: 10_000 });
      expect(recover.stderr.toString()).not.toContain('--owner must be an owner tag');
      expect(recover.stderr.toString()).toContain('recover: no bundles under');
      expect(recover.exitCode).toBe(0);
    } finally { rmSync(f.root, { recursive: true, force: true }); }
  });

  test('up reaps this owner\'s expired TTL VMs first and leaves another owner\'s, names its own VM with -t<hours>, and the quota preflight refuses before any create request', () => {
    const listed = 'eu-central-h1 ubirun-thrd1-1000000000-hhhh-t1\neu-central-h1 ubirun-peer-9999999999-cccc\n';
    const f = fakeApi({ destroy: 200, listed });
    try {
      const r = Bun.spawnSync(['bash', join(DIR, 'ubi-runner.sh'), 'up'], { env: { ...process.env, PATH: `${join(f.root, 'bin')}:${process.env.PATH}`, UBICLOUD_API_KEY: 'offline', UBI_RUNNER_STATE: join(f.root, 'state'), UBI_POLL_SECONDS: '1', UBI_VM_RECORD: f.record, UBI_OWNER: 'thrd1', UBI_QUOTA_VCPUS: '19' }, timeout: 90_000 });
      expect(r.exitCode).toBe(1);
      const err = r.stderr.toString();
      expect(err).toMatch(/reaping expired eu-central-h1\/ubirun-thrd1-1000000000-hhhh-t1 \(owner thrd1; its TTL ended \d+ min ago\)/);
      expect(err).toMatch(/quota preflight refused eu-central-h1\/ubirun-thrd1-\d{10}-[0-9a-f]{8}-t3 \(standard-4\): it needs 4 vCPUs and the project's VMs already use 16 of 19/);
      expect(err).toContain('create refused before any request: vCPU quota exhausted');
      const destroyed = f.calls().split('\n').filter(l => l.includes('destroy'));
      expect(destroyed).toHaveLength(1);
      expect(destroyed[0]).toContain('ubirun-thrd1-1000000000-hhhh-t1');
      expect(f.calls()).not.toContain('"create"');
      expect(existsSync(f.record)).toBe(false);
    } finally { rmSync(f.root, { recursive: true, force: true }); }
  });

  test('UBI_REAP=0 skips the reap and UBI_TTL_HOURS sets the name\'s TTL; reap destroys this owner\'s expired TTLs and old TTL-less names, never unexpired, recent, another owner\'s expired or TTL-less, untagged or foreign ones', () => {
    const now = Math.floor(Date.now() / 1000);
    const listed = `eu-central-h1 ubirun-other-1000000000-bbbb-t1\neu-central-h1 ubirun-thrd1-9999999999-dddd-t1\neu-central-h1 ubirun-thrd1-1000000000-aaaa\neu-central-h1 ubirun-1000000000-cccc\neu-central-h1 ubirun-thrd1-${now - 3 * 3600}-eeee\neu-central-h1 ubirun-gbra240-1000000000-gggg\neu-central-h1 team-db-1000000000-ffff\n`;
    const f = fakeApi({ destroy: 200, listed });
    try {
      const up = Bun.spawnSync(['bash', join(DIR, 'ubi-runner.sh'), 'up'], { env: { ...process.env, PATH: `${join(f.root, 'bin')}:${process.env.PATH}`, UBICLOUD_API_KEY: 'offline', UBI_RUNNER_STATE: join(f.root, 'state'), UBI_POLL_SECONDS: '1', UBI_VM_RECORD: f.record, UBI_OWNER: 'thrd1', UBI_QUOTA_VCPUS: '112', UBI_REAP: '0', UBI_TTL_HOURS: '7' }, timeout: 90_000 });
      expect(up.exitCode).toBe(1);
      expect(up.stderr.toString()).toMatch(/quota preflight refused eu-central-h1\/ubirun-thrd1-\d{10}-[0-9a-f]{8}-t7 \(standard-4\): it needs 4 vCPUs and the project's VMs already use 112 of 112/);
      expect(f.calls()).not.toContain('destroy');
      const reap = f.run('reap');
      expect(reap.exitCode).toBe(0);
      expect(reap.stderr.toString()).toMatch(/reaping TTL-less eu-central-h1\/ubirun-thrd1-1000000000-aaaa \(owner thrd1; \d+h old, legacy sweep at 4h\)/);
      const destroyed = f.calls().split('\n').filter(l => l.includes('destroy')).map(l => l.match(/ubirun-[a-z0-9-]+|team-db-[a-z0-9-]+/)?.[0]).sort();
      expect(destroyed).toEqual(['ubirun-thrd1-1000000000-aaaa']);
      expect(reap.stderr.toString()).toContain('reap: left 1 expired VMs of other owners; only their owners reap them');
      expect(f.run('reap').stderr.toString()).toContain('reap: no expired VMs');
      // Value: protects=UBI_LEGACY_HOURS sets reap's bound for TTL-less ubirun names (a 3h-old name is spared at 4h, reaped at 2h); fails_when=reap ignores UBI_LEGACY_HOURS and keeps a fixed bound; why_new=only the default bound and the validation are tested; seam=none; no_claim=real Ubicloud list and destroy (fake curl)
      const lowered = Bun.spawnSync(['bash', join(DIR, 'ubi-runner.sh'), 'reap'], { env: { ...process.env, PATH: `${join(f.root, 'bin')}:${process.env.PATH}`, UBICLOUD_API_KEY: 'offline', UBI_RUNNER_STATE: join(f.root, 'state'), UBI_POLL_SECONDS: '1', UBI_VM_RECORD: f.record, UBI_OWNER: 'thrd1', UBI_LEGACY_HOURS: '2' }, timeout: 90_000 });
      expect(lowered.exitCode).toBe(0);
      expect(lowered.stderr.toString()).toMatch(/reaping TTL-less eu-central-h1\/ubirun-thrd1-\d{10}-eeee \(owner thrd1; 3h old, legacy sweep at 2h\)/);
      expect(f.calls()).toMatch(/ubirun-thrd1-\d{10}-eeee[^\n]*destroy/);
      // Value: protects=the legacy sweep never destroys another lane's or an untagged TTL-less VM (GST-324: 22 gbra240 eval VMs lost); fails_when=the sweep matches any owner again; why_new=the cross-owner sweep destroyed a paid eval; seam=none; no_claim=real Ubicloud list and destroy (fake curl)
      expect(f.calls()).not.toMatch(/(team-db|dddd|gggg|cccc|bbbb)[^\n]*destroy/);
      const ownerless = Bun.spawnSync(['bash', join(DIR, 'ubi-runner.sh'), 'reap'], { env: { ...process.env, PATH: `${join(f.root, 'bin')}:${process.env.PATH}`, UBICLOUD_API_KEY: 'offline', UBI_RUNNER_STATE: join(f.root, 'state'), UBI_POLL_SECONDS: '1', UBI_VM_RECORD: f.record, UBI_OWNER: '', UBI_LEGACY_HOURS: '1' }, timeout: 90_000 });
      expect(ownerless.exitCode).toBe(0);
      expect(ownerless.stderr.toString()).not.toContain('reaping TTL-less');
    } finally { rmSync(f.root, { recursive: true, force: true }); }
  }, 30_000);

  // Value: protects=reap and every up destroy only the caller's own VMs, never another owner's, even one whose TTL ran out (the 2026-10-30 owner-scoped-deletes rule; GST-324 lost 22 of gbrain's eval VMs to a cross-owner sweep); fails_when=reap judges another owner's VM by its TTL again; why_new=the old cases asserted the cross-owner TTL reap this rule forbids; seam=none; no_claim=real Ubicloud list and destroy (fake curl)
  test('reap and up destroy only the caller\'s own expired VMs: another owner\'s and an untagged expired VM survive (GST-573)', () => {
    const listed = 'eu-central-h1 ubirun-other-1000000000-bbbb-t1\neu-central-h1 ubirun-1000000000-cccc-t1\neu-central-h1 ubirun-thrd1-1000000000-hhhh-t1\n';
    const f = fakeApi({ destroy: 200, listed });
    try {
      const reap = f.run('reap');
      expect(reap.exitCode).toBe(0);
      expect(reap.stderr.toString()).toMatch(/reaping expired eu-central-h1\/ubirun-thrd1-1000000000-hhhh-t1 \(owner thrd1; its TTL ended \d+ min ago\)/);
      expect(reap.stderr.toString()).toContain('reap: left 2 expired VMs of other owners; only their owners reap them');
      const destroyed = f.calls().split('\n').filter(l => l.includes('destroy'));
      expect(destroyed).toHaveLength(1);
      expect(destroyed[0]).toContain('ubirun-thrd1-1000000000-hhhh-t1');
      const up = Bun.spawnSync(['bash', join(DIR, 'ubi-runner.sh'), 'up'], { env: { ...process.env, PATH: `${join(f.root, 'bin')}:${process.env.PATH}`, UBICLOUD_API_KEY: 'offline', UBI_RUNNER_STATE: join(f.root, 'state'), UBI_POLL_SECONDS: '1', UBI_VM_RECORD: f.record, UBI_OWNER: 'thrd1', UBI_QUOTA_VCPUS: '1' }, timeout: 90_000 });
      expect(up.stderr.toString()).toContain('create refused before any request');
      expect(up.stderr.toString()).toContain('reap: left 2 expired VMs of other owners; only their owners reap them');
      expect(up.stderr.toString()).not.toMatch(/reaping[^\n]*(ubirun-other|ubirun-1000000000-cccc)/);
      expect(f.calls().split('\n').filter(l => l.includes('destroy'))).toHaveLength(1);
      for (const name of ['ubirun-other-1000000000-bbbb-t1', 'ubirun-1000000000-cccc-t1']) expect(readFileSync(join(f.root, 'listed'), 'utf8')).toContain(name);
    } finally { rmSync(f.root, { recursive: true, force: true }); }
  }, 90_000);

  // Value: protects=a project with no VMs (Ubicloud answers vm list with a bare newline) reads as empty everywhere vm_rows feeds; fails_when=a blank list row becomes a VM named "-" again and reap dies on it or usage asks to show it; why_new=every fake list in this file had at least one VM, so #3678 shipped green; seam=none; no_claim=the real API's empty-body shape (taken from #3678's reading of ubi_cli.rb)
  test('an empty project (vm list answers a bare or blank line) has no VMs: reap destroys nothing and exits 0, usage prints total 0 0, list --mine prints nothing (#3678)', () => {
    for (const listed of ['\n', '  \n']) {
      const f = fakeApi({ destroy: 200, listed });
      try {
        const reap = f.run('reap');
        expect(reap.stderr.toString()).toContain('reap: no expired VMs');
        expect(reap.stderr.toString()).not.toContain('invalid VM name');
        expect(reap.exitCode).toBe(0);
        const usage = f.run('usage');
        expect(usage.exitCode).toBe(0);
        expect(usage.stdout.toString()).toBe('OWNER           VMS  VCPUS\ntotal             0      0\n');
        expect(f.run('list', '--mine').stdout.toString()).toBe('');
        expect(f.calls()).not.toContain('destroy');
        expect(f.calls()).not.toContain('"show"');
      } finally { rmSync(f.root, { recursive: true, force: true }); }
    }
  });

  const destroyedNames = (calls: string) => calls.split('\n').filter(l => l.includes('destroy')).map(l => l.match(/ubirun-[a-z0-9-]+|team-db-[a-z0-9-]+/)?.[0]).sort();
  const sweepLines = (out: string) => out.split('\n').filter(l => l.startsWith('UBI_SWEEP'));
  const futureDay = () => new Date(Date.now() + 30 * 86_400_000).toISOString().slice(0, 10);

  // Value: protects=sweep is the only cross-owner delete, so it lists by default, destroys only with --apply, honours UBI_REAP=0, and takes only owner-tagged ubirun names whose own TTL ended past the ten-minute grace; fails_when=sweep destroys without --apply, under UBI_REAP=0, or touches a TTL-less, untagged, in-grace, unexpired or non-ubirun VM; why_new=sweep is new; seam=none; no_claim=real Ubicloud list and destroy (fake curl)
  test('sweep lists every owner\'s expired ubirun VMs and destroys nothing without --apply or under UBI_REAP=0; --apply destroys exactly those, and a rerun finds nothing', () => {
    const now = Math.floor(Date.now() / 1000);
    const listed = ['ubirun-other-1000000000-bbbb-t1', 'ubirun-thrd1-1000000000-hhhh-t1', `ubirun-peer-${now - 3600 - 300}-gggg-t1`, 'ubirun-peer-9999999999-dddd-t1',
      'ubirun-other-1000000000-aaaa', 'ubirun-1000000000-cccc-t1', 'team-db-1000000000-ffff-t1', 'ubirun-blue-1000000000-t1', 'ubirun-blue-1000000000-aaaa-t000'].map(n => `eu-central-h1 ${n}\n`).join('');
    const f = fakeApi({ destroy: 200, listed, owner: 'sweeper' });
    try {
      const dry = f.run('sweep');
      expect(dry.exitCode, dry.stderr.toString()).toBe(0);
      const lines = sweepLines(dry.stdout.toString());
      expect(lines).toHaveLength(3);
      expect(lines[0]).toMatch(/^UBI_SWEEP: candidate eu-central-h1\/ubirun-other-1000000000-bbbb-t1 owner=other ttl_ended_min=\d+$/);
      expect(lines[1]).toMatch(/^UBI_SWEEP: candidate eu-central-h1\/ubirun-thrd1-1000000000-hhhh-t1 owner=thrd1 ttl_ended_min=\d+$/);
      expect(lines[2]).toBe('UBI_SWEEP_SUMMARY: candidates=2 destroyed=0 failed=0 kept=0');
      expect(dry.stderr.toString()).toContain('sweep: dry run, nothing destroyed (add --apply to destroy the candidates)');
      const held = f.runWith({ UBI_REAP: '0' }, 'sweep', '--apply');
      expect(held.exitCode).toBe(0);
      expect(held.stderr.toString()).toContain('sweep: UBI_REAP=0, so --apply runs as a dry run');
      expect(held.stdout.toString()).toContain('UBI_SWEEP_SUMMARY: candidates=2 destroyed=0 failed=0 kept=0');
      expect(f.calls()).not.toContain('destroy');
      const apply = f.run('sweep', '--apply');
      expect(apply.exitCode, apply.stderr.toString()).toBe(0);
      expect(sweepLines(apply.stdout.toString())).toEqual([
        'UBI_SWEEP: destroyed eu-central-h1/ubirun-other-1000000000-bbbb-t1 owner=other',
        'UBI_SWEEP: destroyed eu-central-h1/ubirun-thrd1-1000000000-hhhh-t1 owner=thrd1',
        'UBI_SWEEP_SUMMARY: candidates=2 destroyed=2 failed=0 kept=0',
      ]);
      expect(destroyedNames(f.calls())).toEqual(['ubirun-other-1000000000-bbbb-t1', 'ubirun-thrd1-1000000000-hhhh-t1']);
      for (const n of ['gggg-t1', 'dddd-t1', 'ubirun-other-1000000000-aaaa', 'ubirun-1000000000-cccc-t1', 'team-db-1000000000-ffff-t1', 'ubirun-blue-1000000000-t1', 'ubirun-blue-1000000000-aaaa-t000']) expect(readFileSync(f.listed, 'utf8')).toContain(n);
      const again = f.run('sweep', '--apply');
      expect(again.exitCode).toBe(0);
      expect(again.stdout.toString()).toContain('UBI_SWEEP_SUMMARY: candidates=0 destroyed=0 failed=0 kept=0');
      expect(destroyedNames(f.calls())).toHaveLength(2);
    } finally { rmSync(f.root, { recursive: true, force: true }); }
  }, 60_000);

  // Value: protects=a keep-file entry with a future until spares the VM it names (exact or prefix), and a past or missing until spares nothing; fails_when=prefix matching, the until comparison or the missing-until rule breaks; why_new=sweep is new; seam=none; no_claim=real Ubicloud list and destroy (fake curl)
  test('sweep --apply spares keep-file entries with a future until, by exact name or prefix; a past or missing until spares nothing', () => {
    const future = futureDay();
    const listed = ['ubirun-evala-1000000000-aaaa-t1', 'ubirun-evalb-1000000000-bbbb-t1', 'ubirun-evalb-1000000001-cccc-t1', 'ubirun-evalc-1000000000-dddd-t1', 'ubirun-evald-1000000000-eeee-t1']
      .map(n => `eu-central-h1 ${n}\n`).join('');
    const f = fakeApi({ destroy: 200, listed, owner: 'sweeper' });
    try {
      const keep = join(f.root, 'keep.txt');
      writeFileSync(keep, `# VMs to keep past their TTL\nubirun-evala-1000000000-aaaa-t1 until=${future} reason=counted run\n\n  ubirun-evalb- until=${future} reason=shards of one eval\nubirun-evalc- until=2020-01-01 reason=finished long ago\nubirun-evald- reason=no date given\r\n`);
      const r = f.run('sweep', '--apply', '--keep-file', keep);
      expect(r.exitCode, r.stderr.toString()).toBe(0);
      const out = r.stdout.toString();
      for (const n of ['evala-1000000000-aaaa-t1 owner=evala', 'evalb-1000000000-bbbb-t1 owner=evalb', 'evalb-1000000001-cccc-t1 owner=evalb']) expect(out).toContain(`UBI_SWEEP: kept eu-central-h1/ubirun-${n} until=${future}\n`);
      expect(out).toContain('UBI_SWEEP_SUMMARY: candidates=2 destroyed=2 failed=0 kept=3');
      expect(destroyedNames(f.calls())).toEqual(['ubirun-evalc-1000000000-dddd-t1', 'ubirun-evald-1000000000-eeee-t1']);
      expect(r.stderr.toString()).toContain("sweep: keep entry 'ubirun-evalc-' matches ubirun-evalc-1000000000-dddd-t1, but its until is missing or past, so it does not keep it");
      expect(r.stderr.toString()).toContain("sweep: keep entry 'ubirun-evald-' matches ubirun-evald-1000000000-eeee-t1, but its until is missing or past");
    } finally { rmSync(f.root, { recursive: true, force: true }); }
  }, 60_000);

  // Value: protects=sweep caps unkept -t<hours> TTLs at 24h by default so long TTL names cannot outlive 24h without a valid keep-file entry, while kept entries with a future until, VMs under 24h (or inside the 10-minute grace), and UBI_SWEEP_MAX_TTL_HOURS=0 are preserved; fails_when=sweep ignores the 24h cap, destroys a kept >24h VM, skips the 10-minute grace, or breaks UBI_SWEEP_MAX_TTL_HOURS validation; why_new=unkept 24h TTL cap is new; seam=none; no_claim=real Ubicloud list and destroy (fake curl)
  test('sweep caps unkept -t<hours> TTLs at 24h while sparing keep-file entries with a future until, VMs under 24h + grace, and UBI_SWEEP_MAX_TTL_HOURS=0', () => {
    const now = Math.floor(Date.now() / 1000);
    const future = futureDay();
    const unkeptOver24 = `ubirun-evala-${now - 25 * 3600}-aaaa-t48`;
    const keptOver24 = `ubirun-evalb-${now - 25 * 3600}-bbbb-t60`;
    const staleKeptOver24 = `ubirun-evalc-${now - 25 * 3600}-cccc-t48`;
    const inGrace24 = `ubirun-evald-${now - 24 * 3600 - 300}-dddd-t48`;
    const under24 = `ubirun-evale-${now - 20 * 3600}-eeee-t48`;
    const exact24Under = `ubirun-evalf-${now - 20 * 3600}-ffff-t24`;
    const listed = [unkeptOver24, keptOver24, staleKeptOver24, inGrace24, under24, exact24Under].map(n => `eu-central-h1 ${n}\n`).join('');
    const f = fakeApi({ destroy: 200, listed, owner: 'sweeper' });
    try {
      const keep = join(f.root, 'keep.txt');
      writeFileSync(keep, `${keptOver24} until=${future} reason=long eval\n${staleKeptOver24} until=2020-01-01 reason=expired keep\n`);

      for (const bad of ['04', '1000', 'abc', '-1']) {
        const r = f.runWith({ UBI_SWEEP_MAX_TTL_HOURS: bad }, 'sweep');
        expect(r.exitCode, bad).toBe(1);
        expect(r.stderr.toString(), bad).toContain('UBI_SWEEP_MAX_TTL_HOURS must be 0 (disable cap) or a whole number of hours from 1 to 999');
      }
      expect(f.runWith({ UBI_SWEEP_MAX_TTL_HOURS: 'bad' }, 'owner').exitCode).toBe(0);
      expect(f.calls()).toBe('');

      const uncapped = f.runWith({ UBI_SWEEP_MAX_TTL_HOURS: '0' }, 'sweep', '--apply', '--keep-file', keep);
      expect(uncapped.exitCode, uncapped.stderr.toString()).toBe(0);
      expect(uncapped.stdout.toString()).toContain('UBI_SWEEP_SUMMARY: candidates=0 destroyed=0 failed=0 kept=0');
      expect(destroyedNames(f.calls())).toEqual([]);

      const dry = f.run('sweep', '--keep-file', keep);
      expect(dry.exitCode, dry.stderr.toString()).toBe(0);
      expect(sweepLines(dry.stdout.toString())).toEqual([
        expect.stringMatching(new RegExp(`^UBI_SWEEP: candidate eu-central-h1/${unkeptOver24} owner=evala ttl_ended_min=\\d+$`)),
        `UBI_SWEEP: kept eu-central-h1/${keptOver24} owner=evalb until=${future}`,
        expect.stringMatching(new RegExp(`^UBI_SWEEP: candidate eu-central-h1/${staleKeptOver24} owner=evalc ttl_ended_min=\\d+$`)),
        'UBI_SWEEP_SUMMARY: candidates=2 destroyed=0 failed=0 kept=1',
      ]);
      expect(dry.stderr.toString()).toContain(`sweep: capping unkept eu-central-h1/${unkeptOver24} TTL at 24h`);
      expect(dry.stderr.toString()).toContain(`sweep: capping unkept eu-central-h1/${staleKeptOver24} TTL at 24h`);
      expect(dry.stderr.toString()).not.toContain(`capping unkept eu-central-h1/${keptOver24}`);

      const apply = f.run('sweep', '--apply', '--keep-file', keep);
      expect(apply.exitCode, apply.stderr.toString()).toBe(0);
      expect(sweepLines(apply.stdout.toString())).toEqual([
        `UBI_SWEEP: destroyed eu-central-h1/${unkeptOver24} owner=evala`,
        `UBI_SWEEP: kept eu-central-h1/${keptOver24} owner=evalb until=${future}`,
        `UBI_SWEEP: destroyed eu-central-h1/${staleKeptOver24} owner=evalc`,
        'UBI_SWEEP_SUMMARY: candidates=2 destroyed=2 failed=0 kept=1',
      ]);
      expect(destroyedNames(f.calls())).toEqual([unkeptOver24, staleKeptOver24].sort());
      for (const spared of [keptOver24, inGrace24, under24, exact24Under]) expect(readFileSync(f.listed, 'utf8')).toContain(spared);
    } finally { rmSync(f.root, { recursive: true, force: true }); }
  }, 60_000);

  // Value: protects=sweep fails closed: a keep-file it cannot read or with any malformed line stops it before the VM list, so a typo never turns a kept VM into a deleted one; fails_when=a bad line is skipped, an unreadable file reads as empty, or the check runs after a destroy; why_new=sweep is new; seam=none; no_claim=real Ubicloud list and destroy (fake curl)
  test('sweep refuses an unreadable or malformed keep-file before any API call (UBI_SWEEP_KEEP_INVALID)', () => {
    const f = fakeApi({ destroy: 200, listed: 'eu-central-h1 ubirun-other-1000000000-bbbb-t1\n', owner: 'sweeper' });
    try {
      const bad = ['ubirun-x until=2026-12-05T18:00Z reason=time of day', 'owner=gbx1 | until=2099-01-01 | reason=other format', 'ubirun-x reason=later until=2099-01-01',
        'ubirun-x until=2099-13-01 reason=no such month', 'ubirun-x until=2099-02-29 reason=no such day', '# kept\rubirun-x until=2099-01-01 reason=carriage returns only', 'ubirun-x until=2099-04-31 reason=no such day', 'UBIRUN-X until=2099-01-01', 'ubirun-x until=2099-01-01 because'];
      for (const [i, line] of bad.entries()) {
        const keep = join(f.root, `keep-${i}.txt`);
        writeFileSync(keep, `ubirun-ok until=2099-01-01 reason=fine\n${line}\n`);
        const r = f.run('sweep', '--apply', '--keep-file', keep);
        expect(r.exitCode, line).toBe(1);
        expect(r.stderr.toString(), line).toContain('nothing destroyed (UBI_SWEEP_KEEP_INVALID)');
        expect(r.stderr.toString(), line).toContain(`line 2`);
      }
      for (const path of [join(f.root, 'missing.txt'), f.root]) {
        const r = f.run('sweep', '--apply', '--keep-file', path);
        expect(r.exitCode).toBe(1);
        expect(r.stderr.toString()).toContain(`sweep: keep-file '${path}' is missing or unreadable; nothing destroyed (UBI_SWEEP_KEEP_INVALID)`);
      }
      const twice = f.run('sweep', '--apply', '--keep-file', join(f.root, 'keep-0.txt'), '--keep-file', join(f.root, 'keep-1.txt'));
      expect(twice.exitCode).toBe(1);
      expect(twice.stderr.toString()).toContain('sweep: --keep-file given twice; put every entry in one file; nothing destroyed (UBI_SWEEP_KEEP_INVALID)');
      expect(f.calls()).toBe('');
      const noPath = f.run('sweep', '--keep-file');
      expect(noPath.exitCode).toBe(1);
      expect(noPath.stderr.toString()).toContain('sweep: --keep-file needs a path');
    } finally { rmSync(f.root, { recursive: true, force: true }); }
  });

  // Value: protects=sweep destroys nothing when the VM list fails, comes back cut mid-transfer, or has an unreadable line; fails_when=a failed or partial list is read as the project's VMs; why_new=sweep is new, and api() read a cut 200 as complete; seam=none; no_claim=the real API's failure shapes beyond these three
  test('sweep destroys nothing when the VM list fails, is cut off mid-transfer, or has an unreadable line (UBI_SWEEP_LIST_FAILED)', () => {
    for (const flaw of ['status', 'cut', 'garbled'] as const) {
      const f = fakeApi({ destroy: 200, listed: 'eu-central-h1 ubirun-other-1000000000-bbbb-t1\n' + (flaw === 'garbled' ? 'eu-central-h1 ubirun-other-1000000000-cccc-t1 extra\n' : ''), owner: 'sweeper' });
      try {
        if (flaw === 'status') writeFileSync(f.listed + '.list-status', '500');
        if (flaw === 'cut') writeFileSync(f.listed + '.list-cut', '');
        const r = f.run('sweep', '--apply');
        expect(r.exitCode, flaw).toBe(1);
        expect(r.stderr.toString(), flaw).toContain("sweep: could not list the project's VMs, or the list came back cut; nothing destroyed (UBI_SWEEP_LIST_FAILED)");
        expect(r.stdout.toString(), flaw).not.toContain('UBI_SWEEP');
        expect(f.calls(), flaw).not.toContain('destroy');
      } finally { rmSync(f.root, { recursive: true, force: true }); }
    }
  });

  // Value: protects=a sweep whose destroys partly fail reports it (failed=<n>, exit 1) and a rerun destroys only what is still listed; fails_when=one failed destroy aborts the rest, is counted as destroyed, exits 0, or a rerun redoes finished work; why_new=sweep is new; seam=none; no_claim=real Ubicloud destroy failures (fake curl)
  test('sweep --apply with one failed destroy still destroys the rest, prints failed=1 and exits 1; a rerun destroys only the leftover', () => {
    const names = ['ubirun-evala-1000000000-aaaa-t1', 'ubirun-evalb-1000000000-bbbb-t1', 'ubirun-evalc-1000000000-cccc-t1'];
    const f = fakeApi({ destroy: 200, listed: names.map(n => `eu-central-h1 ${n}\n`).join(''), owner: 'sweeper' });
    try {
      writeFileSync(f.listed + '.destroy-fails', names[1] + '\n');
      const keep = join(f.root, 'keep.txt');
      writeFileSync(keep, '# nothing kept\n');
      const first = f.run('sweep', '--apply', '--keep-file', keep);
      expect(first.exitCode).toBe(1);
      expect(sweepLines(first.stdout.toString())).toEqual([
        `UBI_SWEEP: destroyed eu-central-h1/${names[0]} owner=evala`, `UBI_SWEEP: failed eu-central-h1/${names[1]} owner=evalb`,
        `UBI_SWEEP: destroyed eu-central-h1/${names[2]} owner=evalc`, 'UBI_SWEEP_SUMMARY: candidates=3 destroyed=2 failed=1 kept=0',
      ]);
      expect(first.stderr.toString()).toContain(`sweep: 1 of 3 expired VMs could not be destroyed; rerun sweep --apply --keep-file ${keep}\n`);
      rmSync(f.listed + '.destroy-fails');
      const rerun = f.run('sweep', '--apply');
      expect(rerun.exitCode, rerun.stderr.toString()).toBe(0);
      expect(sweepLines(rerun.stdout.toString())).toEqual([`UBI_SWEEP: destroyed eu-central-h1/${names[1]} owner=evalb`, 'UBI_SWEEP_SUMMARY: candidates=1 destroyed=1 failed=0 kept=0']);
      expect(readFileSync(f.listed, 'utf8')).toBe('');
      expect(f.run('sweep', '--apply').stdout.toString()).toContain('UBI_SWEEP_SUMMARY: candidates=0 destroyed=0 failed=0 kept=0');
    } finally { rmSync(f.root, { recursive: true, force: true }); }
  }, 60_000);

  // Value: protects=an owner whose VM another caller swept finds it gone and clears its stale record: down exits 0, attach names the VM as gone instead of an API error, and a rerun of the same command starts fresh and finishes; fails_when=the stale record reads as unknown (UBI_ATTACH_UNKNOWN), is left behind, or blocks the rerun; why_new=sweep is the first path that destroys another owner's VM; seam=none; no_claim=real Ubicloud and ssh (fake API and fake VM)
  test('after another caller sweeps an owner\'s expired VMs, the owner\'s down, attach and rerun settle each stale record as gone', async () => {
    const f = fakeVm();
    try {
      const repo = gitSrc(f);
      const names = ['aaaa', 'bbbb', 'cccc'].map(s => `ubirun-thrd1-1000000000-${s}-t1`);
      const own = { UBI_REAP: '0' };
      const kept = f.run(['run', '--keep', '-n', names[0]!, '--src', repo, '--', 'echo run0'], own);
      expect(kept.exitCode, kept.stderr.toString()).toBe(0);
      // A runner killed mid-command leaves its run record and VM, as a sleeping machine does.
      for (const [i, n] of names.slice(1).entries()) {
        writeFileSync(join(f.root, `make-slow${i}.sh`), 'echo begin; sleep 30\n');
        const a = f.spawn(['run', '-n', n, '--src', repo, '--', `make slow${i}`], own);
        await until(() => existsSync(join(f.state, n, 'command.out')) && readFileSync(join(f.state, n, 'command.out'), 'utf8').includes('begin'), 30_000);
        process.kill(a.pid, 'SIGKILL');
        await a.exited;
        await killSession(f, 'command');
        expect(existsSync(join(f.state, n, 'run'))).toBe(true);
      }
      expect(vmDirs(f).sort()).toEqual(names);
      for (const n of names) expect(readFileSync(f.record, 'utf8')).toContain(n);
      const sweep = f.run(['sweep', '--apply'], { UBI_REAP: '1', UBI_OWNER: 'sweeper', UBI_RUNNER_STATE: join(f.root, 'sweeper-state'), UBI_VM_RECORD: join(f.root, 'sweeper.tsv') });
      expect(sweep.exitCode, sweep.stderr.toString()).toBe(0);
      expect(sweep.stdout.toString()).toContain('UBI_SWEEP_SUMMARY: candidates=3 destroyed=3 failed=0 kept=0');
      expect(f.listed()).toBe('');
      const down = f.run(['down', names[0]!]);
      expect(down.exitCode, down.stderr.toString()).toBe(0);
      expect(down.stderr.toString()).toContain(`gone: eu-central-h1/${names[0]} (never existed or already destroyed)`);
      const attach = f.run(['attach', names[1]!], own);
      expect(attach.exitCode).toBe(1);
      expect(attach.stderr.toString()).toContain(`attach: ${names[1]} no longer exists; rerun the original command to start fresh`);
      expect(attach.stderr.toString()).not.toContain('UBI_ATTACH_UNKNOWN');
      writeFileSync(join(f.root, 'make-slow1.sh'), 'echo rerun-done\n');
      const rerun = f.run(['run', '-n', names[2]!, '--src', repo, '--', 'make slow1'], own);
      expect(rerun.exitCode, rerun.stderr.toString()).toBe(0);
      expect(rerun.stderr.toString()).toContain(`run record for ${names[2]}: the VM is gone; starting a new one`);
      expect(rerun.stdout.toString()).toContain('rerun-done');
      expect(rerun.stderr.toString()).toContain(`UBICLOUD: left=0 owner=thrd1 vm=${names[2]}`);
      expect(vmDirs(f)).toEqual([]);
      expect(existsSync(f.record) ? readFileSync(f.record, 'utf8') : '').toBe('');
      expect(f.listed()).toBe('');
    } finally { rmSync(f.root, { recursive: true, force: true }); }
  }, 120_000);

  test('up and run refuse without UBI_OWNER before any API call; list, usage, reap and down still work without it', () => {
    const f = fakeApi({ destroy: 200, listed: 'eu-central-h1 vm-a\n', owner: '' });
    try {
      for (const args of [['up'], ['run', '--', 'true']]) {
        const r = f.run(...args);
        expect(r.exitCode).toBe(1);
        expect(r.stderr.toString()).toContain('UBI_OWNER is not set: every VM must carry its owner; export UBI_OWNER=<your thread or session code>');
        expect(r.stderr.toString()).toContain('(UBI_OWNER_REQUIRED)');
      }
      expect(f.calls()).toBe('');
      for (const args of [['list'], ['usage'], ['reap']]) expect(f.run(...args).exitCode).toBe(0);
      expect(f.run('down', 'vm-a').exitCode).toBe(0);
    } finally { rmSync(f.root, { recursive: true, force: true }); }
  });

  test('the watchdog kills a silent remote command with exit 124 and the last output, and the heartbeat reports progress', () => {
    const f = fakeApi({ destroy: 200, listed: 'eu-central-h1 vm-a\n' });
    try {
      const ssh = join(f.root, 'bin/ssh');
      writeFileSync(ssh, '#!/usr/bin/env bash\ncase "${*: -1}" in *pkill*) echo "$*" >> ' + JSON.stringify(join(f.root, 'cancel.log')) + '; exit 0 ;; esac\necho "line one"; echo "warn one" >&2; sleep 15\n');
      chmodSync(ssh, 0o755);
      const env = { ...process.env, PATH: `${join(f.root, 'bin')}:${process.env.PATH}`, UBICLOUD_API_KEY: 'offline', UBI_RUNNER_STATE: join(f.root, 'state'), UBI_POLL_SECONDS: '1', UBI_OWNER: 'thrd1' };
      const hung = Bun.spawnSync(['bash', join(DIR, 'ubi-runner.sh'), 'ssh', 'vm-a', 'sleep 15'], { env: { ...env, UBI_IDLE_TIMEOUT: '2' }, timeout: 60_000 });
      expect(hung.exitCode).toBe(124);
      expect(hung.stdout.toString()).toBe('line one\n');
      const err = hung.stderr.toString();
      expect(err).toContain('warn one');
      expect(err).toMatch(/watchdog: ssh printed nothing for \d+s \(UBI_IDLE_TIMEOUT=2\); killing it. Last output:/);
      expect(err.indexOf('line one')).toBeGreaterThan(err.indexOf('Last output:'));
      expect(readFileSync(join(f.root, 'state/vm-a/ssh.log'), 'utf8')).toContain('line one');
      expect(readFileSync(join(f.root, 'cancel.log'), 'utf8')).toMatch(/sid=\$\(cat ~\/\.ubirun-ssh-\d+\.sid .*pkill -TERM -s/);
      writeFileSync(ssh, '#!/usr/bin/env bash\nfor i in 1 2 3 4 5 6; do echo "tick $i"; sleep 0.5; done\n');
      const beating = Bun.spawnSync(['bash', join(DIR, 'ubi-runner.sh'), 'ssh', 'vm-a', 'true'], { env: { ...env, UBI_IDLE_TIMEOUT: '0', UBI_HEARTBEAT: '1' }, timeout: 60_000 });
      expect(beating.exitCode).toBe(0);
      expect(beating.stdout.toString()).toContain('tick 6');
      expect(beating.stderr.toString()).toMatch(/heartbeat: ssh \d+s elapsed, last output \d+s ago/);
      expect(f.calls()).toBe('');
    } finally { rmSync(f.root, { recursive: true, force: true }); }
  }, 30_000);

  test('verify runs only a committed .gstack/ubicloud.json and resolves its setup script against --src, before any API call', () => {
    const f = fakeApi({ destroy: 200, listed: '' });
    try {
      const src = join(f.root, 'repo');
      mkdirSync(join(src, '.gstack'), { recursive: true });
      const missing = f.run('verify', '--src', src);
      expect(missing.exitCode).toBe(1);
      expect(missing.stderr.toString()).toContain(`verify: no ${src}/.gstack/ubicloud.json; commit one`);
      writeFileSync(join(src, '.gstack/ubicloud.json'), JSON.stringify({ setup: 'scripts/boot.sh' }));
      const noCommand = f.run('verify', '--src', src);
      expect(noCommand.exitCode).toBe(1);
      expect(noCommand.stderr.toString()).toContain('names no command and none was given after --');
      writeFileSync(join(src, '.gstack/ubicloud.json'), JSON.stringify({ setup: 'scripts/boot.sh', command: 'make verify', size: 'standard-8' }));
      const noSetup = f.run('verify', '--src', src);
      expect(noSetup.exitCode).toBe(1);
      expect(noSetup.stderr.toString()).toContain(`setup script not found: ${src}/scripts/boot.sh`);
      writeFileSync(join(src, '.gstack/ubicloud.json'), '{');
      expect(f.run('verify', '--src', src).stderr.toString()).toContain('is not valid JSON');
      expect(f.calls()).toBe('');
    } finally { rmSync(f.root, { recursive: true, force: true }); }
  });

  test('bin/gstack-ubi is a thin entry point: it execs the runner beside it and forwards every argument', () => {
    const wrapper = read('bin/gstack-ubi');
    expect(wrapper).toContain('exec bash "$here/../scripts/ubicloud/ubi-runner.sh" "$@"');
    const help = Bun.spawnSync(['bash', join(ROOT, 'bin/gstack-ubi'), 'help'], { env: { ...process.env, UBI_RUNNER_STATE: mkdtempSync(join(tmpdir(), 'ubi-help-')) }, timeout: 10_000 });
    expect(help.exitCode).toBe(0);
    expect(help.stdout.toString()).toContain('usage: ubi-runner.sh <command> [args]');
    const owner = Bun.spawnSync(['bash', join(ROOT, 'bin/gstack-ubi'), 'owner'], { env: { ...process.env, UBI_OWNER: 'lane7', UBI_RUNNER_STATE: mkdtempSync(join(tmpdir(), 'ubi-owner-')) }, timeout: 10_000 });
    expect(owner.stdout.toString().trim()).toBe('lane7');
  });

test('pack ships a linked worktree with a self-contained .git on the checked-out branch, carrying its index', () => {
    const d = mkdtempSync(join(tmpdir(), 'ubi-pack-'));
    try {
      const sh = (cmd: string, cwd: string) => { const r = Bun.spawnSync(['bash', '-c', cmd], { cwd, timeout: 30_000, env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } }); expect(r.exitCode).toBe(0); return r.stdout.toString(); };
      sh('git init -q main && cd main && echo a > a && git add a && git commit -qm one && git branch feat && git worktree add -q ../wt feat', d);
      sh('echo b > b && git add b && git commit -qm two && echo u > u && echo ignored > ig && echo ig > .gitignore', join(d, 'wt'));
      expect(readFileSync(join(d, 'wt/.git'), 'utf8')).toStartWith('gitdir:');
      sh(`bash ${JSON.stringify(join(DIR, 'ubi-runner.sh'))} pack . > ../pack.tgz && mkdir ../vm && tar -xzf ../pack.tgz -C ../vm`, join(d, 'wt'));
      expect(existsSync(join(d, 'vm/.git/HEAD'))).toBe(true);
      expect(lstatSync(join(d, 'vm/.git')).isDirectory()).toBe(true);
      expect(existsSync(join(d, 'vm/ig'))).toBe(false);
      expect(sh('git rev-parse --abbrev-ref HEAD && git status --short && git log --oneline | wc -l', join(d, 'vm')).replace(/\s+/g, ' ').trim()).toBe('feat ?? .gitignore ?? u 2');
      const wtree = (cwd: string) => sh(`bash ${JSON.stringify(join(ROOT, 'bin/gstack-wtree'))}`, cwd).trim();
      expect(wtree(join(d, 'vm'))).toBe(wtree(join(d, 'wt')));
    } finally { rmSync(d, { recursive: true, force: true }); }
  }, 60_000);

  // Value: protects=sync and pack of a subdirectory of a git checkout (gstack-evals' launch.sh syncs quick/laneb/runner) ship that subdirectory's working files; fails_when=pack fetches refs from a path below the work tree's root, which git's local transport refuses, or ships the whole repository's .git so the VM sees every file outside the subdirectory as deleted; why_new=every pack test packs a work tree's root or a plain directory; seam=none
  test('pack of a subdirectory of a checkout or a linked worktree ships its tracked, edited and untracked files without a .git', () => {
    const d = mkdtempSync(join(tmpdir(), 'ubi-pack-subdir-'));
    try {
      const sh = (cmd: string, cwd: string) => { const r = Bun.spawnSync(['bash', '-c', cmd], { cwd, timeout: 30_000, env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } }); expect(r.exitCode, `${cmd}\n${r.stderr.toString()}`).toBe(0); return r.stdout.toString(); };
      sh('git init -q repo && cd repo && echo top > top && mkdir -p sub/nested && echo a > sub/a && echo b > sub/nested/b && echo g > sub/gone && echo "*.log" > sub/.gitignore && git add -A && git commit -qm one && git worktree add -q ../wt', d);
      const tree = (dir: string) => sh('find . -type f | sort', dir).split('\n').filter(Boolean);
      for (const checkout of ['repo', 'wt']) {
        const sub = join(d, checkout, 'sub');
        sh('echo edited > a && rm gone && echo n > new && echo x > x.log', sub);
        const vm = join(d, `vm-${checkout}`);
        sh(`mkdir ${JSON.stringify(vm)} && bash ${JSON.stringify(join(DIR, 'ubi-runner.sh'))} pack sub | tar -xzf - -C ${JSON.stringify(vm)}`, join(d, checkout));
        expect(tree(vm)).toEqual(['./.gitignore', './a', './nested/b', './new']);
        expect(readFileSync(join(vm, 'a'), 'utf8')).toBe('edited\n');
      }
      // A subdirectory the checkout ignores lists no files; pack refuses it instead of shipping an empty archive.
      sh('echo scratch/ > .gitignore && mkdir -p scratch/job && echo s > scratch/job/f', join(d, 'repo'));
      const ignored = Bun.spawnSync(['bash', join(DIR, 'ubi-runner.sh'), 'pack', 'scratch/job'], { cwd: join(d, 'repo'), timeout: 30_000 });
      expect(ignored.exitCode).toBe(1);
      expect(ignored.stderr.toString()).toContain('pack: git lists no files under');
    } finally { rmSync(d, { recursive: true, force: true }); }
  }, 60_000);

  test('pack snapshots a plain checkout without reading its live .git: remotes resolve, a detached HEAD gets a branch, and git running beside it cannot fail the tar', () => {
    const d = mkdtempSync(join(tmpdir(), 'ubi-pack-live-'));
    try {
      const sh = (cmd: string, cwd: string) => { const r = Bun.spawnSync(['bash', '-c', cmd], { cwd, timeout: 60_000, env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } }); expect(r.exitCode, r.stderr.toString()).toBe(0); return r.stdout.toString(); };
      sh('git init -q --bare origin.git && git clone -q origin.git src 2>/dev/null && cd src && echo a > a && git add a && git commit -qm one && git push -q origin HEAD:main && echo b > b && git add b && git commit -qm two && git push -q origin HEAD:main && git checkout -q --detach && echo c > c && echo s > staged && git add staged && echo i > inta && git add -N inta', d);
      const src = join(d, 'src');
      const pack = `bash ${JSON.stringify(join(DIR, 'ubi-runner.sh'))} pack .`;
      // Twenty seconds of index.lock, worktree and ref churn in the checkout while pack runs three times.
      const churn = Bun.spawn(['bash', '-c', 'end=$((SECONDS+20)); while [ $SECONDS -lt $end ]; do git update-index -q --refresh; git worktree add -q ../wt HEAD >/dev/null 2>&1; git worktree remove --force ../wt >/dev/null 2>&1; git update-ref refs/heads/churn HEAD; git update-ref -d refs/heads/churn; done'], { cwd: src, stdout: 'ignore', stderr: 'ignore' });
      try {
        for (const i of [1, 2, 3]) sh(`${pack} > ../pack-${i}.tgz`, src);
      } finally { churn.kill(); }
      sh('mkdir vm && tar -xzf pack-3.tgz -C vm', d);
      const vm = join(d, 'vm');
      expect(lstatSync(join(vm, '.git')).isDirectory()).toBe(true);
      const head = sh('git rev-parse HEAD', src).trim();
      expect(sh('git rev-parse HEAD && git rev-parse --abbrev-ref HEAD && git rev-parse origin/main && git config --get remote.origin.url && git status --short', vm).split('\n').filter(Boolean))
        .toEqual([head, `detached-${head.slice(0, 12)}`, head, join(d, 'origin.git'), ' A inta', 'A  staged', '?? c']);
      // The staged blob and the intent-to-add entry's empty blob are behind no ref; the snapshot carries them, so the VM can read and write-tree them.
      expect(sh('git fsck --no-progress 2>&1; git diff --cached --name-only', vm).trim()).toBe('staged');
      const wtree = (cwd: string) => sh(`bash ${JSON.stringify(join(ROOT, 'bin/gstack-wtree'))}`, cwd).trim();
      expect(wtree(vm)).toBe(wtree(src));
      // The snapshot carries no hook path or other local config from the source checkout.
      expect(sh('git config --local --list', vm)).not.toContain('hooksPath');
      // A failed pack leaves no object copy behind in TMPDIR, and a branch's upstream rides along with its remote.
      sh('mkdir ../tmpd && git checkout -q -b topic && git branch -q --set-upstream-to=origin/main topic', src);
      const broken = Bun.spawnSync(['bash', '-c', `rm -f .git/index && TMPDIR=../tmpd ${pack} > ../pack-broken.tgz; echo rc=$?; ls ../tmpd`], { cwd: src, timeout: 60_000 });
      expect(broken.stderr.toString()).toContain('.git/index');
      expect(broken.stdout.toString().trim()).toBe('rc=1');
      // A gitlink in the index (a submodule commit this object store lacks) is not packed, and a valueless
      // remote key (`[remote "origin"] mirror`) replays as true.
      sh('git reset -q && git update-index --add --cacheinfo 160000,1111111111111111111111111111111111111111,sub && printf \'[remote "origin"]\\n\\tmirror\\n\' >> .git/config', src);
      sh('mkdir vm2 && ' + pack.replace('pack .', 'pack src') + ' | tar -xzf - -C vm2', d);
      expect(sh('git rev-parse --abbrev-ref @{u} && git config --bool --get remote.origin.mirror && git ls-files -s sub | cut -c1-6', join(d, 'vm2')).split('\n').filter(Boolean)).toEqual(['origin/main', 'true', '160000']);
    } finally { rmSync(d, { recursive: true, force: true }); }
  }, 90_000);

  // Value: protects=pack snapshots a checkout while git beside it is mid-way through writing or deleting a ref (two Free Tests reds on 2026-11-17, runs 44063454800 and 44050883970, from the churn test above); fails_when=pack asks upload-pack for every ref, which advertises a ref it cannot read with a null id, and the fetch then fails "not our ref 0000…"; why_new=the churn test hits that window about once in 600 fetches, an empty loose ref file is the same state held still; seam=none
  test('pack skips a ref git cannot read (an empty loose ref file) and still ships every readable ref', () => {
    const d = mkdtempSync(join(tmpdir(), 'ubi-pack-broken-ref-'));
    try {
      const sh = (cmd: string, cwd: string) => { const r = Bun.spawnSync(['bash', '-c', cmd], { cwd, timeout: 30_000, env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } }); expect(r.exitCode, `${cmd}\n${r.stderr.toString()}`).toBe(0); return r.stdout.toString(); };
      sh('git init -q -b main src && cd src && echo a > a && git add a && git commit -qm one && git tag -a v1 -m v1 && git branch side && : > .git/refs/heads/broken', d);
      sh(`mkdir vm && bash ${JSON.stringify(join(DIR, 'ubi-runner.sh'))} pack src | tar -xzf - -C vm`, d);
      const head = sh('git rev-parse HEAD', join(d, 'src')).trim();
      expect(sh('git for-each-ref --format="%(refname) %(objectname)" refs/heads && git rev-parse v1^{commit}', join(d, 'vm')).split('\n').filter(Boolean))
        .toEqual([`refs/heads/main ${head}`, `refs/heads/side ${head}`, head]);
    } finally { rmSync(d, { recursive: true, force: true }); }
  }, 60_000);

  // Value: protects=pack never lets macOS tar add AppleDouble ._* entries (files with extended attributes), which the VM's tree check would count as untracked files and fail the run with UBI_VM_TREE_MISMATCH; fails_when=a tar call in pack runs without COPYFILE_DISABLE=1; why_new=only Apple's tar reads the variable, so no Linux run can see the ._* entries themselves; seam=PATH (a tar shim records its environment, then runs the real tar); no_claim=Apple tar's metadata behavior itself (checked by hand on a Mac)
  test('pack runs every tar with COPYFILE_DISABLE=1, for a checkout and for a plain directory', () => {
    const d = mkdtempSync(join(tmpdir(), 'ubi-pack-copyfile-'));
    try {
      const realTar = Bun.which('tar');
      expect(realTar).toBeTruthy();
      mkdirSync(join(d, 'bin'));
      writeFileSync(join(d, 'bin/tar'), `#!/usr/bin/env bash\necho "COPYFILE_DISABLE=${'$'}{COPYFILE_DISABLE:-unset}" >> ${JSON.stringify(join(d, 'tar.log'))}\nexec ${JSON.stringify(realTar)} "$@"\n`);
      chmodSync(join(d, 'bin/tar'), 0o755);
      const env = { ...process.env, PATH: `${join(d, 'bin')}:${process.env.PATH}`, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
      const sh = (cmd: string) => { const r = Bun.spawnSync(['bash', '-c', cmd], { cwd: d, env, timeout: 30_000 }); expect(r.exitCode, r.stderr.toString()).toBe(0); };
      sh(`git init -q repo && cd repo && echo a > a && git add a && git commit -qm one && bash ${JSON.stringify(join(DIR, 'ubi-runner.sh'))} pack . > ../repo.tgz`);
      sh(`mkdir plain && echo p > plain/p && bash ${JSON.stringify(join(DIR, 'ubi-runner.sh'))} pack plain > plain.tgz`);
      const lines = readFileSync(join(d, 'tar.log'), 'utf8').trim().split('\n');
      expect(lines.length).toBe(3);
      expect(lines.every(l => l === 'COPYFILE_DISABLE=1')).toBe(true);
    } finally { rmSync(d, { recursive: true, force: true }); }
  });

  test('up records the VM in the scratch file before the create request is sent', () => {
    const runner = read('scripts/ubicloud/ubi-runner.sh');
    const create = runner.indexOf('code=$(api "$dir/create.err" "${args[@]}")');
    expect(create).toBeGreaterThan(0);
    expect(runner.indexOf('record_vm "$name" "$location"')).toBeLessThan(create);
    expect(runner).toContain('$HOME/.capy/work/ubi-runner/vms.tsv');
  });
});
