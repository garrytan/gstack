/**
 * Owned detached browser settlement fixture for scripts/test-free-shards.ts:
 * a real daemon/leaf process tree with browse state, a sibling shard's tree,
 * and the runner's settlement after success, failure, timeout, cancellation
 * and every ownership-mismatch mode. The modes are split across two test
 * files so the packer can balance them (each mode spawns real processes).
 */
import { expect, test } from 'bun:test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { readPidStartTime } from '../../browse/src/xvfb';
import type { eligibleFreeRetryFiles as EligibleFreeRetryFiles } from '../../scripts/test-free-shards';

const ROOT = path.resolve(import.meta.dir, '../..');

export const SETTLEMENT_MODE_GROUPS = {
  lifecycle: ['success', 'failure', 'timeout', 'cancel', 'cancel-force', 'cancel-double-signal', 'cancel-cold-probes', 'settle-cold-probes', 'settle-partial-capture', 'settle-slow-exit', 'cancel-vanishing-record',
    'identity-probe-exit'],
  ownership: ['endpoint-mix', 'full-state-mix', 'terminal-mix', 'chromium-mix', 'replaced-pid', 'stale-child-start', 'replaced-start',
    'exit-environment-race', 'exit-mm-empty-environ', 'live-empty-environ', 'unavailable-environment', 'directory-remove-failure'],
} as const;

const OWNERSHIP_ACTOR = `
import * as fs from 'fs';
import * as path from 'path';
import { spawn } from 'child_process';
import { spyOn } from 'bun:test';
import { readPidStartTime } from ${JSON.stringify(path.join(ROOT, 'browse/src/xvfb.ts'))};
const [role, directory, mode, name = 'owned'] = process.argv.slice(2);
const file = (suffix) => path.join(directory, name + suffix);
const wait = async (filename) => {
  const deadline = Date.now() + 5000;
  while (!fs.existsSync(filename)) {
    if (Date.now() > deadline) throw new Error('fixture readiness deadline');
    await Bun.sleep(10);
  }
};
const write = (filename, value) => {
  fs.mkdirSync(path.dirname(filename), {recursive:true});
  fs.writeFileSync(filename + '.tmp', JSON.stringify(value));
  fs.renameSync(filename + '.tmp', filename);
};
const identity = (pid) => ({pid, start: readPidStartTime(pid), ticks: process.platform === 'linux'
  ? fs.readFileSync('/proc/' + pid + '/stat', 'utf8').split(') ')[1].trim().split(/\\s+/)[19] : null});
if (role === 'leaf') {
  setInterval(() => {}, 1000);
} else if (role === 'daemon') {
  const children = [0,1].map(index => spawn(process.execPath, [import.meta.filename, 'leaf', directory, mode, name], {
    detached:true, stdio:'ignore', env:process.env,
  }));
  await Bun.sleep(50);
  const owned = [identity(process.pid), ...children.map(child => identity(child.pid))];
  const server = Bun.serve({hostname:'127.0.0.1', port:0, fetch() {
    fs.appendFileSync(file('.http'), 'request\\n'); return new Response('ok');
  }});
  const state = {pid:process.pid, instanceId:name + '-' + process.pid, port:server.port, token:crypto.randomUUID(),
    chromiumPid:owned[1].pid, chromiumStartTime:owned[1].start};
  const agent = {pid:owned[2].pid, startTime:owned[2].start, gen:'fixture', ownerPid:process.pid, ownerStartTime:owned[0].start};
  write(process.env.BROWSE_STATE_FILE, state);
  write(path.join(path.dirname(process.env.BROWSE_STATE_FILE), 'terminal-agent-pid'), agent);
  write(file('.ready'), {owned, state, agent, stateFile:process.env.BROWSE_STATE_FILE});
  process.on('SIGTERM', () => {});
  process.on('SIGINT', () => {
    write(file('.interrupted'), {at:Date.now()});
    if (mode === 'cancel-force') return;
    const current = JSON.parse(fs.readFileSync(path.join(path.dirname(process.env.BROWSE_STATE_FILE), 'terminal-agent-pid'), 'utf8'));
    try { process.kill(current.pid, 'SIGTERM'); } catch {}
    for (const child of children) try { child.kill('SIGTERM'); } catch {}
    if (mode === 'settle-slow-exit') return;
    const finish = () => {
      fs.rmSync(process.env.BROWSE_STATE_FILE, {force:true});
      fs.rmSync(path.join(path.dirname(process.env.BROWSE_STATE_FILE), 'terminal-agent-pid'), {force:true});
      process.exit(0);
    };
    if (mode === 'cancel-cold-probes') setTimeout(finish, 2200);
    else if (mode === 'cancel-vanishing-record') {
      const until = Date.now() + 3000;
      const awaitObserver = () => fs.existsSync(file('.vanished')) || Date.now() > until ? finish() : setTimeout(awaitObserver, 10);
      awaitObserver();
    }
    else if (mode === 'exit-environment-race' || mode === 'exit-mm-empty-environ') setTimeout(finish, 200);
    else finish();
  });
} else if (role === 'shard') {
  if (mode === 'settle-partial-capture') await Bun.sleep(1150);
  const daemon = spawn(process.execPath, [import.meta.filename, 'daemon', directory, mode], {
    detached:true, stdio:'ignore', env:process.env,
  });
  daemon.unref();
  await wait(file('.ready'));
  if (!mode.endsWith('cold-probes') && mode !== 'settle-partial-capture') await Bun.sleep(400);
  const own = JSON.parse(fs.readFileSync(file('.ready'), 'utf8'));
  if (mode.includes('mix') || mode === 'replaced-pid') {
    const sibling = JSON.parse(fs.readFileSync(path.join(directory, 'sibling.ready'), 'utf8'));
    if (mode === 'endpoint-mix') write(process.env.BROWSE_STATE_FILE, {...own.state, port:sibling.state.port, token:sibling.state.token});
    if (mode === 'full-state-mix') {
      write(process.env.BROWSE_STATE_FILE, sibling.state);
      write(path.join(path.dirname(process.env.BROWSE_STATE_FILE), 'terminal-agent-pid'), sibling.agent);
    }
    if (mode === 'terminal-mix') write(path.join(path.dirname(process.env.BROWSE_STATE_FILE), 'terminal-agent-pid'),
      {...sibling.agent, ownerPid:own.state.pid, ownerStartTime:own.owned[0].start});
    if (mode === 'chromium-mix') write(process.env.BROWSE_STATE_FILE,
      {...own.state, chromiumPid:sibling.state.chromiumPid, chromiumStartTime:sibling.state.chromiumStartTime});
    if (mode === 'replaced-pid') write(process.env.BROWSE_STATE_FILE, {...own.state, pid:sibling.state.pid});
  }
  if (mode === 'stale-child-start') write(process.env.BROWSE_STATE_FILE, {...own.state, chromiumStartTime:'stale'});
  if (mode === 'replaced-start') write(file('.replace-start'), true);
  if (mode === 'settle-partial-capture') {
    fs.writeFileSync(file('.stall-pid'), String(own.owned[2].pid));
    fs.writeFileSync(file('.stall-until'), String(Date.now() + 5500));
  }
  write(file('.shard-ready'), true);
  if (mode === 'timeout' || mode.startsWith('cancel')) await new Promise(() => {});
  console.log('Ran 3 tests across 1 files. [12.00ms]');
  process.exit(mode === 'failure' ? 3 : 0);
} else if (role === 'harness') {
  if (mode === 'settle-cold-probes' || mode === 'settle-partial-capture') Object.defineProperty(process, 'platform', {value:'darwin'});
  let spy;
  if (['replaced-start', 'exit-environment-race', 'exit-mm-empty-environ', 'live-empty-environ', 'unavailable-environment', 'settle-slow-exit'].includes(mode)) {
    const original = fs.readFileSync;
    spy = spyOn(fs, 'readFileSync').mockImplementation((filename, ...args) => {
      const value = original(filename, ...args);
      if (mode === 'settle-slow-exit' && String(filename).endsWith('/environ') && fs.existsSync(file('.interrupted'))) Bun.sleepSync(300);
      if (String(filename).endsWith('/environ') && fs.existsSync(file('.ready'))
        && (mode === 'unavailable-environment' || mode === 'live-empty-environ'
          || (mode === 'exit-environment-race' || mode === 'exit-mm-empty-environ') && fs.existsSync(file('.interrupted')))) {
        const own = JSON.parse(original(file('.ready'), 'utf8'));
        if (String(filename) === '/proc/' + own.state.pid + '/environ') {
          fs.appendFileSync(file('.denials'), mode.endsWith('empty-environ') ? 'empty\\n' : 'denied\\n');
          if (mode.endsWith('empty-environ')) return '';
          throw Object.assign(new Error('controlled unavailable environment ' + own.state.token), {code:'EACCES', path:String(filename)});
        }
      }
      if (String(filename).endsWith('/stat') && (fs.existsSync(file('.replace-start')) || mode === 'exit-mm-empty-environ' && fs.existsSync(file('.interrupted')))) {
        const own = JSON.parse(original(file('.ready'), 'utf8'));
        if (String(filename) === '/proc/' + own.state.pid + '/stat') {
          const split = value.lastIndexOf(') ') + 2;
          const fields = value.slice(split).trim().split(/\\s+/);
          if (mode === 'exit-mm-empty-environ') fields[6] = String(Number(fields[6]) | 4);
          else fields[19] = String(Number(fields[19]) + 1);
          return value.slice(0, split) + fields.join(' ');
        }
      }
      return value;
    });
  } else if (mode === 'cancel-vanishing-record') {
    // The daemon removes its state file on SIGINT: one existence check sees it,
    // and it is gone before the record is read.
    const original = fs.existsSync;
    spy = spyOn(fs, 'existsSync').mockImplementation((filename) => {
      if (original(file('.interrupted')) && original(file('.ready')) && !original(file('.vanished'))
        && String(filename) === JSON.parse(fs.readFileSync(file('.ready'), 'utf8')).stateFile) {
        fs.rmSync(String(filename), {force:true});
        fs.writeFileSync(file('.vanished'), 'true');
        return true;
      }
      return original(filename);
    });
  } else if (mode === 'directory-remove-failure') {
    const original = fs.rmSync;
    spy = spyOn(fs, 'rmSync').mockImplementation((filename, ...args) => {
      if (fs.existsSync(file('.ready'))) {
        const own = JSON.parse(fs.readFileSync(file('.ready'), 'utf8'));
        if (String(filename) === path.dirname(path.dirname(own.stateFile))) {
          throw Object.assign(new Error('controlled directory removal failure'), {code:'EACCES'});
        }
      }
      return original(filename, ...args);
    });
  }
  try {
    const {runFreeShard} = await import(${JSON.stringify(path.join(ROOT, 'scripts/test-free-shards.ts'))});
    const {sharedFreeHome} = await import(${JSON.stringify(path.join(ROOT, 'scripts/lib/free-home-guard.ts'))});
    const result = await runFreeShard(['ownership-fixture'], 1, 1, {
      rootDir:${JSON.stringify(ROOT)}, quiet:true, log:() => {}, wallTimeoutMs:mode === 'timeout' ? 1200 : 15000,
      homeGuard:sharedFreeHome,
      env:process.env.GSTACK_FIXTURE_PATH ? {...process.env, PATH:process.env.GSTACK_FIXTURE_PATH} : process.env,
      commandFor:() => ({command:process.execPath, args:[import.meta.filename, 'shard', directory, mode]}),
    });
    write(file('.result'), result);
  } finally { spy?.mockRestore(); }
}
`;

function ownershipProcessAlive(identity: { pid: number; start: string; ticks: string | null }): boolean {
  if (process.platform === 'linux') {
    try {
      const raw = fs.readFileSync(`/proc/${identity.pid}/stat`, 'utf8');
      const fields = raw.slice(raw.lastIndexOf(') ') + 2).trim().split(/\s+/);
      return fields[0] !== 'Z' && fields[0] !== 'X' && fields[19] === identity.ticks;
    } catch { return false; }
  }
  return readPidStartTime(identity.pid) === identity.start;
}

/** The caller passes the runner's retry-eligibility rule: an unattributed settlement failure must never be retried. */
export function registerOwnedBrowserSettlementCases(modes: readonly string[], { eligibleFreeRetryFiles }: { eligibleFreeRetryFiles: typeof EligibleFreeRetryFiles }): void {
  for (const mode of modes) {
    const probeShim = mode.endsWith('cold-probes') || mode === 'settle-partial-capture' || mode === 'identity-probe-exit';
    test.skipIf(process.platform === 'win32' || ((['cancel-double-signal', 'replaced-start', 'exit-environment-race', 'exit-mm-empty-environ', 'live-empty-environ', 'unavailable-environment', 'settle-slow-exit', 'cancel-vanishing-record'].includes(mode) || probeShim) && process.platform !== 'linux'))(mode, async () => {
      const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'free-owned-browser-'));
      const actor = path.join(directory, 'actor.ts');
      fs.writeFileSync(actor, OWNERSHIP_ACTOR);
      const probeLog = path.join(directory, 'probes.jsonl');
      const bin = path.join(directory, 'bin');
      if (mode.endsWith('cold-probes')) {
        fs.mkdirSync(bin);
        for (const tool of ['ps', 'pgrep']) {
          const realTool = Bun.which(tool);
          if (!realTool) throw new Error(`missing required probe tool: ${tool}`);
          const shim = [
            '#!/bin/sh',
            'set -u',
            `log=${JSON.stringify(probeLog)}`,
            'delay=0.35',
            String.raw`dq='"'`,
            String.raw`bs='\'`,
            'args_json=""',
            'for a in "$@"; do',
            '  [ "$a" = "lstart=" ] && delay=1.7',
            '  case "$a" in',
            String.raw`    *"$bs"*|*"$dq"*) esc=$(printf '%s' "$a" | sed 's/\\/\\\\/g; s/"/\\"/g') ;;`,
            '    *) esc=$a ;;',
            '  esac',
            '  if [ -n "$args_json" ]; then args_json="$args_json,$dq$esc$dq"; else args_json="$dq$esc$dq"; fi',
            'done',
            String.raw`printf '{"event":"start","pid":%d,"parent":%d,"at":%s,"args":[%s]}\n' "$$" "$PPID" "$(date +%s%3N)" "$args_json" >> "$log"`,
            'sleep "$delay" </dev/null >/dev/null 2>&1',
            `timeout 1 ${JSON.stringify(realTool)} "$@"`,
            'code=$?',
            String.raw`printf '{"event":"complete","pid":%d,"parent":%d,"at":%s,"args":[%s]}\n' "$$" "$PPID" "$(date +%s%3N)" "$args_json" >> "$log"`,
            'exit "$code"',
            '',
          ].join('\n');
          fs.writeFileSync(path.join(bin, tool), shim, { mode: 0o755 });
        }
      } else if (mode === 'settle-partial-capture') {
        // CI runs 47987314996 and 47316810743: slow probes prevented capture() from reaching the
        // second leaf before forceAt (5000ms), after which forced settlement skipped capture and
        // left the uncaptured leaf alive. Stall probes for owned[2] until forceAt so the forced
        // recovery pass must finish discovering and killing the remaining descendant tree.
        fs.mkdirSync(bin);
        const realPs = Bun.which('ps');
        if (!realPs) throw new Error('missing required probe tool: ps');
        fs.writeFileSync(path.join(bin, 'ps'), [
          '#!/bin/sh',
          'set -u',
          `pid_file=${JSON.stringify(path.join(directory, 'owned.stall-pid'))}`,
          `until_file=${JSON.stringify(path.join(directory, 'owned.stall-until'))}`,
          'if [ -f "$pid_file" ] && [ -f "$until_file" ]; then',
          '  target=$(cat "$pid_file")',
          '  until=$(cat "$until_file")',
          '  now=$(date +%s%3N)',
          '  if [ "$now" -lt "$until" ]; then',
          '    for a in "$@"; do',
          '      if [ "$a" = "$target" ]; then sleep 0.6 </dev/null >/dev/null 2>&1; break; fi',
          '    done',
          '  fi',
          'fi',
          `exec ${JSON.stringify(realPs)} "$@"`,
          '',
        ].join('\n'), { mode: 0o755 });
      } else if (mode === 'identity-probe-exit') {
        // Run 44850005025 (quick-bun-default, 41729a02): an owned browser child exited while the runner's
        // `ps -o lstart=` identity probe ran, and the shard failed with 'native process identity unavailable'.
        // This ps kills the recorded Chromium child during its first identity probe, then answers as the real ps.
        fs.mkdirSync(bin);
        fs.writeFileSync(path.join(bin, 'ps'), `#!/usr/bin/env bun
  import * as fs from 'node:fs';
  const args = process.argv.slice(2);
  const ready = ${JSON.stringify(path.join(directory, 'owned.ready'))};
  const marker = ${JSON.stringify(path.join(directory, 'owned.probe-exit'))};
  const pid = Number(args[args.indexOf('-p') + 1]);
  if (args.includes('lstart=') && !fs.existsSync(marker) && fs.existsSync(ready) && JSON.parse(fs.readFileSync(ready, 'utf8')).state.chromiumPid === pid) {
    process.kill(pid, 'SIGKILL');
    for (const until = Date.now() + 1000; Date.now() < until; await Bun.sleep(5)) {
      try { if (/\\) [ZX] /.test(fs.readFileSync('/proc/' + pid + '/stat', 'utf8'))) break; } catch { break; }
    }
    fs.writeFileSync(marker, String(pid));
  }
  process.exit(await Bun.spawn([${JSON.stringify(Bun.which('ps'))}, ...args], {stdout:'inherit', stderr:'inherit', timeout:1000}).exited);
  `, { mode: 0o755 });
      }
      const waitFor = async (filename: string) => {
        const deadline = Date.now() + 8000;
        while (!fs.existsSync(filename)) {
          if (Date.now() > deadline) throw new Error('ownership fixture did not become ready');
          await Bun.sleep(10);
        }
      };
      const processes: ReturnType<typeof Bun.spawn>[] = [];
      try {
        const sibling = Bun.spawn([process.execPath, actor, 'daemon', directory, 'sibling', 'sibling'], {
          env: { ...process.env, BROWSE_STATE_FILE: path.join(directory, 'sibling-state', 'browse.json'), GSTACK_FREE_SHARD_ID: 'sibling' },
          stdout: 'ignore', stderr: 'ignore',
        });
        processes.push(sibling);
        await waitFor(path.join(directory, 'sibling.ready'));
        const harness = Bun.spawn([process.execPath, actor, 'harness', directory, mode], {
          env: probeShim ? { ...process.env, PATH: bin + path.delimiter + process.env.PATH, GSTACK_FIXTURE_PATH: process.env.PATH } : process.env,
          stdout: 'ignore', stderr: 'pipe',
        });
        processes.push(harness);
        const stderr = new Response(harness.stderr).text();
        await waitFor(path.join(directory, 'owned.shard-ready'));
        const readyAt = Date.now();
        let cancelledAt: number | undefined;
        if (mode.startsWith('cancel')) {
          cancelledAt = Date.now();
          harness.kill('SIGTERM');
          if (mode === 'cancel-double-signal') { await Bun.sleep(30); harness.kill('SIGTERM'); }
        }
        const watchdog = setTimeout(() => harness.kill('SIGKILL'), 20000);
        let exit: number;
        try { exit = await harness.exited; } finally { clearTimeout(watchdog); }
        const output = await stderr;
        expect({ exit, output }).toEqual({ exit: mode.startsWith('cancel') ? 143 : 0, output: expect.any(String) });
        const own = JSON.parse(fs.readFileSync(path.join(directory, 'owned.ready'), 'utf8'));
        const other = JSON.parse(fs.readFileSync(path.join(directory, 'sibling.ready'), 'utf8'));
        if (mode === 'cancel-double-signal') {
          await Bun.sleep(100);
          expect(own.owned.map(ownershipProcessAlive)).toEqual([false, false, false]);
          expect(other.owned.map(ownershipProcessAlive)).toEqual([true, true, true]);
          return;
        }
        const result = JSON.parse(fs.readFileSync(path.join(directory, 'owned.result'), 'utf8'));
        expect(output).not.toContain(own.state.token);
        expect(output).not.toContain(other.state.token);
        const invalid = ['full-state-mix', 'terminal-mix', 'chromium-mix', 'replaced-pid', 'stale-child-start', 'replaced-start',
          'live-empty-environ', 'unavailable-environment', 'directory-remove-failure', 'settle-cold-probes', 'settle-partial-capture'].includes(mode);
        expect(result.status, output).toBe(mode === 'timeout' ? 'timed-out' : invalid || mode === 'failure' || mode.startsWith('cancel') ? 'failed' : 'passed');
        expect(result.unattributedFailures, output).toBe(invalid || mode === 'timeout' || mode.startsWith('cancel') ? 1 : 0);
        // Run 13 (feaa28d) and a 16-vCPU stress run: the cancelled daemon's state file
        // vanished between the existence check and the read ('browser ownership unavailable').
        if (mode === 'cancel-vanishing-record') expect(fs.existsSync(path.join(directory, 'owned.vanished'))).toBe(true);
        if (mode === 'identity-probe-exit') expect(fs.existsSync(path.join(directory, 'owned.probe-exit'))).toBe(true);
        if (invalid) {
          expect(fs.existsSync(path.dirname(own.stateFile))).toBe(true);
          expect(fs.existsSync(path.join(directory, 'owned.interrupted'))).toBe(mode === 'directory-remove-failure');
          expect(eligibleFreeRetryFiles([result])).toBeNull();
        } else {
          await Bun.sleep(100);
          expect(fs.existsSync(path.dirname(path.dirname(own.stateFile)))).toBe(false);
          expect(fs.existsSync(path.join(directory, 'owned.interrupted'))).toBe(true);
        }
        if (cancelledAt !== undefined) {
          const interruption = JSON.parse(fs.readFileSync(path.join(directory, 'owned.interrupted'), 'utf8'));
          expect(interruption.at - cancelledAt).toBeLessThan(mode === 'cancel-cold-probes' ? 2500 : 1000);
          expect(Date.now() - cancelledAt).toBeLessThan(mode === 'cancel-cold-probes' ? 6500 : 7000);
        }
        if (mode.endsWith('cold-probes')) {
          if (mode === 'settle-cold-probes') expect(Date.now() - readyAt).toBeLessThan(10400);
          const before = fs.readFileSync(probeLog, 'utf8');
          const probes = before.trim().split('\n').map(line => JSON.parse(line));
          const starts = probes.filter(row => row.event === 'start');
          expect(starts.length).toBeGreaterThan(0);
          if (mode === 'cancel-cold-probes') {
            expect(starts.every(row => row.at >= cancelledAt!)).toBe(true);
            expect(probes.filter(row => row.event === 'complete').length).toBe(3);
          }
          for (const probe of starts) {
            expect(fs.existsSync('/proc/' + probe.pid)).toBe(false);
            const completed = probes.find(row => row.pid === probe.pid && row.event === 'complete');
            if (completed) expect(completed.at - probe.at).toBeLessThan(probe.args.includes('lstart=') ? 2000 : 500);
          }
          await Bun.sleep(300);
          expect(fs.readFileSync(probeLog, 'utf8')).toBe(before);
        }
        expect(own.owned.map(ownershipProcessAlive)).toEqual(mode === 'unavailable-environment' || mode === 'live-empty-environ'
          ? [true, true, true] : [mode === 'replaced-start', false, false]);
        expect(other.owned.map(ownershipProcessAlive)).toEqual([true, true, true]);
        expect(fs.existsSync(path.join(directory, 'sibling.interrupted'))).toBe(false);
        expect(fs.existsSync(path.join(directory, 'sibling.http'))).toBe(false);
        expect(fs.existsSync(path.join(directory, 'owned.http'))).toBe(false);
        if (['exit-environment-race', 'exit-mm-empty-environ', 'live-empty-environ', 'unavailable-environment'].includes(mode)) expect(fs.existsSync(path.join(directory, 'owned.denials'))).toBe(true);
      } finally {
        for (const name of ['owned', 'sibling']) {
          const receipt = path.join(directory, `${name}.ready`);
          if (!fs.existsSync(receipt)) continue;
          const metadata = JSON.parse(fs.readFileSync(receipt, 'utf8'));
          for (const identity of metadata.owned) if (ownershipProcessAlive(identity)) process.kill(identity.pid, 'SIGKILL');
          const ownedRoot = path.dirname(path.dirname(metadata.stateFile));
          if (name === 'owned' && path.dirname(ownedRoot) === fs.realpathSync(os.tmpdir())
            && /^gstack-free-shard-[A-Za-z0-9]+$/.test(path.basename(ownedRoot))
            && fs.existsSync(ownedRoot) && fs.realpathSync(ownedRoot) === ownedRoot) {
            fs.rmSync(ownedRoot, { recursive: true, force: true });
          }
        }
        for (const child of processes) {
          if (child.exitCode === null) child.kill('SIGKILL');
          await child.exited;
        }
        fs.rmSync(directory, { recursive: true, force: true });
      }
    }, 30000);
  }
}

