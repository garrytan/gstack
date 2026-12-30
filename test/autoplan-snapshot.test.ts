import { afterEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { chmodSync, copyFileSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, readdirSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { checkImplementation, createSnapshot, prepareMethodology, extractImplementationPlan, isImmutableReadOnlyMode } from '../bin/gstack-autoplan-snapshot';
import { runtimeRootPrelude } from '../scripts/resolvers/runtime-root';
import { toShellPath } from '../scripts/resolvers/types';
import { HOST_PATHS, type TemplateContext } from '../scripts/resolvers/types';
import { ALL_HOST_CONFIGS } from '../hosts';
import { E2E_TOUCHFILES } from './helpers/touchfiles';
import { expectMentions } from './helpers/prompt-structure';

const ROOT = resolve(import.meta.dir, '..');
const TOOL = join(ROOT, 'bin/gstack-autoplan-snapshot.ts');
function methodology(phase: string, restore: string) {
  return prepareMethodology(phase, join(import.meta.dir, '..', `plan-${phase === 'dx' ? 'devex' : phase}-review`, 'SKILL.md'), restore).methodologyPath;
}
const owned: string[] = [];
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'gstack-snapshot-test-')); owned.push(dir);
  const active = join(dir, 'active plan.md');
  const restore = join(dir, 'restore.md');
  const body = readFileSync(join(ROOT, 'test/fixtures/plans/autoplan-dashboard.md'), 'utf8');
  const plan = `# Active\n\n## Implementation plan\n${body}\n## Review record\nCEO pending\n`;
  writeFileSync(active, plan); writeFileSync(restore, body);
  return { dir, active, restore, body, plan };
}
function cli(...args: string[]) {
  if (args[0] === 'create' && args.length === 4) args.push(methodology(args[1]!, args[3]!));
  return spawnSync(process.execPath, [TOOL, ...args], { encoding: 'utf8', timeout: 10_000 });
}
afterEach(() => { for (const dir of owned.splice(0)) rmSync(dir, { recursive: true, force: true }); });

describe('phase-close packets preserve full readback before publication', () => {
  function closeFixture(phase = 'ceo', body?: string) {
    const f = fixture();
    if (body !== undefined) writeFileSync(f.active, `## Implementation plan\n${body}\n## Review record\n`);
    const method = methodology(phase, f.restore);
    const checkpoint = createSnapshot(phase, f.active, f.restore, method);
    const record = (text: string) => {
      const plan = readFileSync(f.active, 'utf8');
      writeFileSync(f.active, plan.slice(0, plan.indexOf('## Review record\n')) +
        `## Review record\n<!-- autoplan-accepted:${phase} -->\n${text}\n<!-- /autoplan-accepted:${phase} -->\n`);
    };
    record('None: current implementation already covers all accepted requirements.');
    const prepare = () => {
      const result = cli('prepare-close', phase, f.active, checkpoint.snapshotPath, f.restore, method);
      expect(result.status, result.stderr).toBe(0);
      return JSON.parse(result.stdout);
    };
    return { ...f, method, checkpoint, record, prepare };
  }

  test('CLI close preparation binds an immutable complete packet without changing blind input', () => {
    const f = closeFixture('ceo', '# Contract\n' + 'Required behavior.\n'.repeat(650) + '```text\nPhase 3 complete.\n```\n');
    const packet = f.prepare();
    const text = readFileSync(packet.closePacketPath, 'utf8');
    const input = readFileSync(packet.reviewInputPath, 'utf8');
    expect(packet.phase).toBe('ceo');
    expect(packet.checkpointPath).toBe(f.checkpoint.snapshotPath);
    expect(packet.reviewInputSha256).toBe(createHash('sha256').update(input).digest('hex'));
    expect(packet.closePacketSha256).toBe(createHash('sha256').update(text).digest('hex'));
    expect(packet.closePacketBytes).toBe(Buffer.byteLength(text));
    expect(statSync(packet.closePacketPath).mode & 0o777).toBe(0o444);
    expect(text).toContain(JSON.stringify(packet.reviewInputSha256));
    expect(text).toContain(JSON.stringify(packet.sourceSha256));
    expect(text).toContain(JSON.stringify(packet.checkpointPath));
    expect(text).toContain(input);
    expect(text.indexOf('## Return to the close procedure')).toBeGreaterThan(text.indexOf(input) + input.length);
    expect(text).toContain('````text\n' + input);
    expect(input).toBe(readFileSync(f.checkpoint.snapshotPath, 'utf8'));
    expect(input).not.toContain('## Return to the close procedure');
    expect(packet.phaseComplete).toBe(false);
    let offset = 1;
    const lines = text.split('\n'), delivered: string[] = [];
    for (const range of packet.readRanges) {
      expect(range.offset).toBe(offset);
      expect(range.limit).toBeLessThanOrEqual(600);
      delivered.push(...lines.slice(range.offset - 1, range.endLine));
      offset = range.endLine + 1;
    }
    expect(offset).toBe(lines.length + 1);
    expect(delivered.join('\n')).toBe(text);
    expect(packet.readRanges.length).toBeGreaterThan(1);
  });

  test.each([
    ['ceo', '1', '6', ['2']],
    ['design', '2', 'rows in the completed design litmus scorecard', ['2.5', '3']],
    ['dx', '2.5', '6', ['3']],
    ['eng', '3', '6', ['4']],
  ])('%s close supplies bound report data without publishing or advancing', (phase, number, total, next) => {
    const packet = closeFixture(phase as string).prepare();
    const text = readFileSync(packet.closePacketPath, 'utf8');
    const binding = JSON.parse(text.split('Binding: ')[1]!.split('\n')[0]!);
    expect(packet.report.number).toBe(number);
    expect(packet.report.total).toBe(total);
    expect([...packet.report.next.matchAll(/Phase (\d+(?:\.\d+)?)/g)].map(m => m[1])).toEqual(next);
    expect(packet.report.includeDxMetrics).toBe(phase === 'dx');
    expect(binding.report).toEqual(packet.report);
    expect(binding.phase).toBe(phase);
    const continuation = text.slice(text.indexOf('## Return to the close procedure'));
    const verify = continuation.indexOf('**Verify the current implementation.**');
    const publish = continuation.indexOf('**Publish the parent report.**');
    const message = continuation.indexOf(`**Phase ${number} complete.**`);
    const driver = continuation.indexOf('**Return to the driver.**');
    expect(verify).toBeGreaterThanOrEqual(0);
    expect(publish).toBeGreaterThan(verify);
    expect(message).toBeGreaterThan(publish);
    expect(driver).toBeGreaterThan(message);
    const verification = continuation.slice(verify, publish).replace(/\s+/g, ' ');
    expect(verification).toContain("Match a completed native review's INPUT to its voice snapshot");
    expectMentions(verification, [['no', 'unavailable/disabled', 'completion']], 'verification');
    expectMentions(verification, [['before', 'publication', 'checkpoint']], 'verification');
    expectMentions(verification, [['do not', 'read-back', 'sentence']], 'verification');
    const publication = continuation.slice(publish, driver).replace(/\s+/g, ' ');
    expect(publication).toContain('After successful verification, SEND the filled template below now as visible parent assistant text');
    expectMentions(publication, [['before', 'next-phase', 'operation']], 'publication');
    expectMentions(publication, [['not', 'completed', 'unfilled']], 'publication');
    expect(publication).toContain('Outside review: <completed: N concerns / unavailable / disabled>. Native subagent: <completed: N issues / unavailable>.');
    expect(publication).toContain(`Consensus: <N/A (voice coverage missing) | X/${total} native+outside confirmed; Y disagreements → gate>.`);
    expect(publication).toContain(`Passing to <applicable ${packet.report.next}>.`);
    expect(publication.includes('DX overall: <score>/10. TTHW: <observed> min → <target> min.')).toBe(phase === 'dx');
    expect(publication).not.toContain('completed: 0');
    expect(publication).not.toContain('```');
    const continuationAfterMessage = continuation.slice(driver).replace(/\s+/g, ' ');
    expectMentions(continuationAfterMessage, [['only', 'sending', 'actual']], 'continuationAfterMessage');
    expectMentions(continuationAfterMessage, [['never', 'applicable', 'completion']], 'continuationAfterMessage');
    expect(continuationAfterMessage).toContain('Saving a report in ACTIVE_PLAN or printing it through Bash does not publish it');
    expect(packet.phaseComplete).toBe(false);
  });

  test('many inline code spans do not overflow the fence maximum calculation', () => {
    const packet = closeFixture('ceo', '# Contract\n' + '`code` '.repeat(150_000) + '\n').prepare();
    const implementation = readFileSync(packet.reviewInputPath, 'utf8');
    expect(readFileSync(packet.closePacketPath, 'utf8')).toContain('```text\n' + implementation + '```');
    expect(packet.phaseComplete).toBe(false);
  });

  test('late amendments regenerate the entire packet against the fixed checkpoint', () => {
    const f = closeFixture(), first = f.prepare();
    const firstBytes = readFileSync(first.closePacketPath, 'utf8');
    f.record('- Accepted late correction: hide badge during retry-pending as well as loading and errors.');
    const second = f.prepare();
    expect(second.closePacketPath).not.toBe(first.closePacketPath);
    expect(second.checkpointPath).toBe(first.checkpointPath);
    expect(second.sourceSha256).not.toBe(first.sourceSha256);
    expect(second.reviewInputSha256).not.toBe(first.reviewInputSha256);
    expect(readFileSync(second.closePacketPath, 'utf8')).toContain('hide badge during retry-pending');
    expect(readFileSync(first.closePacketPath, 'utf8')).toBe(firstBytes);
    expect(first.phaseComplete).toBe(false);
    expect(second.phaseComplete).toBe(false);
    const generic = cli('amend-input', 'ceo', f.active, f.checkpoint.snapshotPath, f.restore, f.method);
    expect(generic.status, generic.stderr).toBe(0);
    const input = JSON.parse(generic.stdout);
    expect(input.closePacketPath).toBeUndefined();
    expect(readFileSync(input.reviewInputPath, 'utf8')).toBe(readFileSync(second.reviewInputPath, 'utf8'));
  });
});


describe('methodology preparation is a required snapshot input', () => {
  test('all phases return an exact contiguous schedule through the final partial chunk', () => {
    const f = fixture();
    for (const phase of ['ceo', 'design', 'dx', 'eng']) {
      const skill = join(ROOT, `plan-${phase === 'dx' ? 'devex' : phase}-review`, 'SKILL.md');
      const method = prepareMethodology(phase, skill, f.restore);
      const lines = readFileSync(method.methodologyPath, 'utf8').split('\n');
      expect(method.readRanges.length).toBe(Math.ceil(method.lines / 600));
      let next = 1;
      const delivered: string[] = [];
      for (const range of method.readRanges) {
        expect(range.offset).toBe(next);
        expect(range.limit).toBeGreaterThan(0);
        expect(range.limit).toBeLessThanOrEqual(600);
        expect(range.endLine).toBe(range.offset + range.limit - 1);
        delivered.push(...lines.slice(range.offset - 1, range.endLine));
        next = range.endLine + 1;
      }
      expect(next).toBe(method.lines + 1);
      expect(delivered.join('\n')).toBe(readFileSync(method.methodologyPath, 'utf8'));
      expect(method.readRanges.at(-1)!.limit).toBe((method.lines - 1) % 600 + 1);
    }
  });

  test('actual Y three-argument create cannot return a native dispatch for any phase', () => {
    const f = fixture();
    const before = readdirSync(f.dir).sort();
    for (const phase of ['ceo', 'design', 'dx', 'eng']) {
      const result = spawnSync(process.execPath, [TOOL, 'create', phase, f.active, f.restore], {
        encoding: 'utf8', timeout: 10_000,
      });
      expect(result.status, phase).toBe(1);
      expect(result.stdout).toBe('');
      expect(result.stderr).toContain('METHODOLOGY_PATH');
      expect(() => createSnapshot(phase, f.active, f.restore, undefined as unknown as string)).toThrow('METHODOLOGY_PATH');
    }
    expect(readdirSync(f.dir).sort()).toEqual(before);
    expect(readFileSync(f.active, 'utf8')).toBe(f.plan);
    expect(readFileSync(f.restore, 'utf8')).toBe(f.body);
  });

  test('main-only, foreign-phase and foreign-restore artifacts fail before publication', () => {
    const f = fixture();
    const otherRestore = join(f.dir, 'other-restore.md'); writeFileSync(otherRestore, f.body);
    const candidates = [join(ROOT, 'plan-ceo-review/SKILL.md'), methodology('design', f.restore), methodology('ceo', otherRestore)];
    for (const candidate of candidates) {
      const before = readdirSync(f.dir).sort();
      expect(() => createSnapshot('ceo', f.active, f.restore, candidate)).toThrow();
      expect(readdirSync(f.dir).sort()).toEqual(before);
    }
    expect(readFileSync(f.active, 'utf8')).toBe(f.plan);
  });

  test('altered manifest identities and bundle bytes cannot authorize snapshot publication', () => {
    for (const kind of ['phase', 'restore', 'hash', 'lines', 'read-ranges', 'source-offset', 'source-hash', 'bundle']) {
      const f = fixture(); const method = methodology('ceo', f.restore);
      const manifestPath = join(method, '..', 'methodology.json');
      const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
      if (kind === 'bundle') {
        chmodSync(method, 0o600); writeFileSync(method, readFileSync(method, 'utf8') + '\n'); chmodSync(method, 0o444);
      } else {
        if (kind === 'phase') manifest.phase = 'eng';
        if (kind === 'restore') manifest.restoreSha256 = '0'.repeat(64);
        if (kind === 'hash') manifest.sha256 = '0'.repeat(64);
        if (kind === 'lines') manifest.lines--;
        if (kind === 'read-ranges') manifest.readRanges.pop();
        if (kind === 'source-offset') manifest.sources[0].startByte++;
        if (kind === 'source-hash') manifest.sources[0].sha256 = '0'.repeat(64);
        chmodSync(manifestPath, 0o600); writeFileSync(manifestPath, JSON.stringify(manifest)); chmodSync(manifestPath, 0o444);
      }
      const before = readdirSync(f.dir).sort();
      expect(() => createSnapshot('ceo', f.active, f.restore, method), kind).toThrow();
      expect(readdirSync(f.dir).sort()).toEqual(before);
      expect(readFileSync(f.active, 'utf8')).toBe(f.plan);
      expect(readFileSync(f.restore, 'utf8')).toBe(f.body);
    }
  });

  test('source changes after preparation require a new bundle', () => {
    const f = fixture(); const installed = join(f.dir, 'installed'); mkdirSync(join(installed, 'sections'), { recursive: true });
    const entry = join(installed, 'SKILL.md'); const section = join(installed, 'sections/review-sections.md');
    copyFileSync(join(ROOT, 'plan-design-review/SKILL.md'), entry);
    copyFileSync(join(ROOT, 'plan-design-review/sections/review-sections.md'), section);
    const method = prepareMethodology('design', entry, f.restore).methodologyPath;
    writeFileSync(section, readFileSync(section, 'utf8') + '\nAdditional methodology.\n');
    const before = readdirSync(f.dir).sort();
    expect(() => createSnapshot('design', f.active, f.restore, method)).toThrow('changed');
    expect(readdirSync(f.dir).sort()).toEqual(before);
    const fresh = prepareMethodology('design', entry, f.restore);
    const result = createSnapshot('design', f.active, f.restore, fresh.methodologyPath);
    expect(result.methodology.sha256).toBe(fresh.sha256);
    expect(readFileSync(method, 'utf8')).not.toContain('Additional methodology.');
  });

  test('matching preparation binds metadata without changing the blind native input', () => {
    const f = fixture(); const method = prepareMethodology('ceo', join(ROOT, 'plan-ceo-review/SKILL.md'), f.restore);
    const first = createSnapshot('ceo', f.active, f.restore, method.methodologyPath);
    const next = createSnapshot('ceo', f.active, f.restore, method.methodologyPath);
    expect(first.snapshotPath).not.toBe(next.snapshotPath);
    expect(first.methodology.methodologyPath).toBe(method.methodologyPath);
    expect(first.methodology.sha256).toBe(method.sha256);
    expect(first.methodology.bytes).toBe(method.bytes);
    expect(first.methodology.lines).toBe(method.lines);
    expect(readFileSync(first.snapshotPath, 'utf8')).toBe(extractImplementationPlan(f.plan));
    expect(first.nativePrompt.endsWith(extractImplementationPlan(f.plan))).toBe(true);
    expect(first.nativePrompt).not.toContain(method.methodologyPath);
    expect(first.nativePrompt).not.toContain('CEO pending');
  });

  test('native prompt range reaches Claude Read EOF, including the final empty line', () => {
    const f = fixture();
    // The actual Y child obeyed the old supplied limit and lost only the final LF.
    // This models the installed Read line-slice serialization, not LLM behavior.
    for (const tail of ['Last requirement.\n', 'Last requirement.']) {
      writeFileSync(f.active, `## Implementation plan\n${tail}\n## Review record\n`);
      const result = createSnapshot('ceo', f.active, f.restore, methodology('ceo', f.restore));
      const lines = result.nativePrompt.split('\n');
      const loaded = lines.slice(0, result.nativePromptLines).join('\n');
      expect(loaded).toBe(result.nativePrompt);
      expect(Buffer.byteLength(loaded)).toBe(result.nativePromptBytes);
      expect(lines.slice(0, result.nativePromptLines - 1).join('\n')).not.toBe(result.nativePrompt);
    }
  });

  test('umask 0077 and restrictive read-only modes (0400/0440/0404/0444) pass methodology, snapshot, and close flows', () => {
    if (process.platform === 'win32') return;
    const f = fixture();
    const runUmask077 = (...args: string[]) => spawnSync(
      'bash',
      ['-c', 'umask 0077; exec "$@"', '_', process.execPath, '--no-env-file', '--config=/dev/null', '--tsconfig-override=/dev/null', TOOL, ...args],
      { encoding: 'utf8', timeout: 15_000 },
    );
    for (const phase of ['ceo', 'design', 'dx', 'eng']) {
      const skill = join(ROOT, `plan-${phase === 'dx' ? 'devex' : phase}-review`, 'SKILL.md');
      const prepared = runUmask077('methodology', phase, skill, f.restore);
      expect(prepared.status, prepared.stderr).toBe(0);
      const manifest = JSON.parse(prepared.stdout);
      const manifestPath = join(manifest.methodologyPath, '..', 'methodology.json');
      expect(lstatSync(manifest.methodologyPath).mode & 0o7777).toBe(0o400);
      expect(lstatSync(manifestPath).mode & 0o7777).toBe(0o400);

      const created = runUmask077('create', phase, f.active, f.restore, manifest.methodologyPath);
      expect(created.status, created.stderr).toBe(0);
      const snapshot = JSON.parse(created.stdout);
      expect(lstatSync(snapshot.snapshotPath).mode & 0o7777).toBe(0o400);
      expect(lstatSync(snapshot.sourceSnapshotPath).mode & 0o7777).toBe(0o400);
      expect(lstatSync(snapshot.nativePromptPath).mode & 0o7777).toBe(0o400);
      expect(lstatSync(join(snapshot.snapshotPath, '..', 'snapshot.json')).mode & 0o7777).toBe(0o400);
    }

    const ceoSkill = join(ROOT, 'plan-ceo-review', 'SKILL.md');
    const ceoPrepared = runUmask077('methodology', 'ceo', ceoSkill, f.restore);
    expect(ceoPrepared.status, ceoPrepared.stderr).toBe(0);
    const ceoMethod = JSON.parse(ceoPrepared.stdout).methodologyPath as string;
    const ceoCreated = runUmask077('create', 'ceo', f.active, f.restore, ceoMethod);
    expect(ceoCreated.status, ceoCreated.stderr).toBe(0);
    const ceoCheckpoint = JSON.parse(ceoCreated.stdout);
    writeFileSync(f.active, f.plan + '<!-- autoplan-accepted:ceo -->\nNone: retain current behavior.\n<!-- /autoplan-accepted:ceo -->\n');
    const closed = runUmask077('prepare-close', 'ceo', f.active, ceoCheckpoint.snapshotPath, f.restore, ceoMethod);
    expect(closed.status, closed.stderr).toBe(0);
    expect(lstatSync(JSON.parse(closed.stdout).closePacketPath).mode & 0o7777).toBe(0o400);

    for (const mode of [0o400, 0o440, 0o404, 0o444]) {
      const m = methodology('ceo', f.restore);
      const mp = join(m, '..', 'methodology.json');
      chmodSync(m, mode);
      chmodSync(mp, mode);
      expect(createSnapshot('ceo', f.active, f.restore, m).methodology.methodologyPath, mode.toString(8)).toBe(m);
    }
  });

  test('writable, executable, special-bit, unreadable, and symlink methodology files stay rejected', () => {
    if (process.platform === 'win32') return;
    const f = fixture();
    const badModes = [0o600, 0o644, 0o464, 0o446, 0o500, 0o555, 0o4444, 0o2444, 0o000, 0o044];
    for (const which of ['methodology.md', 'methodology.json'] as const) {
      for (const mode of badModes) {
        const m = methodology('ceo', f.restore);
        const target = which === 'methodology.md' ? m : join(m, '..', 'methodology.json');
        chmodSync(target, mode);
        try {
          const observed = lstatSync(target).mode & 0o7777;
          if (mode === 0o2444 && observed !== mode) continue;
          expect(observed).toBe(mode);
          expect(() => createSnapshot('ceo', f.active, f.restore, m), `${which} 0${mode.toString(8)}`)
            .toThrow('Expected immutable regular methodology files');
        } finally {
          chmodSync(target, 0o400);
        }
      }
    }

    const mLink = methodology('ceo', f.restore);
    const mdCopy = join(f.dir, 'method-copy.md');
    copyFileSync(mLink, mdCopy);
    chmodSync(mdCopy, 0o400);
    unlinkSync(mLink);
    symlinkSync(mdCopy, mLink);
    expect(() => createSnapshot('ceo', f.active, f.restore, mLink)).toThrow();

    const mJsonLink = methodology('ceo', f.restore);
    const manifestPath = join(mJsonLink, '..', 'methodology.json');
    const jsonCopy = join(f.dir, 'manifest-copy.json');
    copyFileSync(manifestPath, jsonCopy);
    chmodSync(jsonCopy, 0o400);
    unlinkSync(manifestPath);
    symlinkSync(jsonCopy, manifestPath);
    expect(() => createSnapshot('ceo', f.active, f.restore, mJsonLink)).toThrow('Expected immutable regular methodology files');
  });

  test('isImmutableReadOnlyMode accepts only owner-readable read-only modes without write, exec, or special bits', () => {
    for (const base of [0, 0o100000]) {
      for (const allowed of [0o400, 0o440, 0o404, 0o444]) {
        expect(isImmutableReadOnlyMode(base | allowed), `0${(base | allowed).toString(8)}`).toBe(true);
      }
      for (const rejected of [
        0o000, 0o004, 0o040, 0o044,
        0o600, 0o644, 0o464, 0o446, 0o420, 0o402,
        0o500, 0o555, 0o410, 0o401,
        0o1444, 0o2444, 0o4444, 0o4400, 0o2400, 0o1400,
      ]) {
        expect(isImmutableReadOnlyMode(base | rejected), `0${(base | rejected).toString(8)}`).toBe(false);
      }
    }
  });
});

describe('Autoplan phase snapshot continuity', () => {
  test('short native dispatch binds the complete immutable file for each phase', () => {
    const f = fixture();
    for (const phase of ['ceo', 'design', 'dx', 'eng']) {
      const result = cli('create', phase, f.active, f.restore);
      expect(result.status, result.stderr).toBe(0);
      const generated = JSON.parse(result.stdout);
      expect(generated.nativeDispatchPrompt).toBeString();
      expect(generated.nativeDispatchPrompt).toContain(`Read file: ${JSON.stringify(generated.nativePromptPath)}`);
      expect(generated.nativeDispatchPrompt).toContain('FIRST tool action');
      expect(generated.nativeDispatchPrompt).toContain('line 1 through EOF');
      expectMentions(generated.nativeDispatchPrompt, [['until', 'successful', 'continue']], 'generated.nativeDispatchPrompt');
      expect(generated.nativeDispatchPrompt).toContain('Execute every criterion');
      expect(generated.nativeDispatchPrompt).toContain(`INPUT: ${phase} ${generated.sha256}`);
      expect(generated.nativeDispatchPrompt).toContain(generated.nativePromptSha256);
      expect(generated.nativeDispatchPrompt).toContain(`${generated.nativePromptBytes} UTF-8 bytes`);
      expect(generated.nativePromptBytes).toBe(Buffer.byteLength(generated.nativePrompt));
      // Match Claude Read's totalLines, including the empty split after a final LF.
      expect(generated.nativePromptLines).toBe(generated.nativePrompt.split('\n').length);
      expect(generated.nativeDispatchPrompt).not.toContain('Mutations already require CSRF tokens');
      expect(Buffer.byteLength(generated.nativeDispatchPrompt)).toBeLessThan(1600);
      const manifest = JSON.parse(readFileSync(join(generated.nativePromptPath, '..', 'snapshot.json'), 'utf8'));
      expect(manifest.nativeDispatchPrompt).toBe(generated.nativeDispatchPrompt);
      expect(manifest.nativePromptLines).toBe(generated.nativePromptLines);
      expect(manifest.nativePromptBytes).toBe(generated.nativePromptBytes);
    }
  });

  test('a standalone file reader can recover all criteria and late plan bytes from only the dispatch', () => {
    // This is transport evidence with a deterministic child, not evidence that
    // a model followed the instruction. Paid validation must inspect its own child.
    const f = fixture();
    const location = join(f.dir, process.platform === 'win32' ? '資料 with spaces' : '資料 "quoted" with spaces');
    mkdirSync(location);
    const restore = join(location, 'original.md'); writeFileSync(restore, f.body);
    const body = f.body + '\n' + Array.from({ length: 2200 }, (_, i) => `Contract ${i}: preserve the entire input.\r\n`).join('') + 'LAST REQUIREMENT: tenant isolation + CSRF. 🧪\n';
    writeFileSync(f.active, `## Implementation plan\n${body}## Review record\nPRIVATE PRIOR REVIEW\n`);
    const created = cli('create', 'ceo', f.active, restore);
    expect(created.status, created.stderr).toBe(0);
    const generated = JSON.parse(created.stdout);
    expect(generated.nativeDispatchPrompt).toBeString();
    const child = spawnSync(process.execPath, ['-e', `
      const dispatch = await Bun.stdin.text();
      const matched = /^Read file: (.+)$/m.exec(dispatch);
      if (!matched) throw new Error('Dispatch has no complete file path');
      const content = require('node:fs').readFileSync(JSON.parse(matched[1]), 'utf8');
      process.stdout.write(JSON.stringify({ content, bytes: Buffer.byteLength(content),
        sha256: require('node:crypto').createHash('sha256').update(content).digest('hex') }));
    `], { input: generated.nativeDispatchPrompt, encoding: 'utf8', timeout: 10_000 });
    expect(child.status, child.stderr).toBe(0);
    const read = JSON.parse(child.stdout);
    expect(read.content).toBe(generated.nativePrompt);
    expect(read.bytes).toBe(generated.nativePromptBytes);
    expect(read.sha256).toBe(generated.nativePromptSha256);
    expect(read.content.endsWith(body)).toBe(true);
    expectMentions(read.content, [['without', 'alternatives', 'sufficient']], 'read.content');
    expect(read.content).toContain('LAST REQUIREMENT: tenant isolation + CSRF. 🧪');
    expect(read.content).not.toContain('PRIVATE PRIOR REVIEW');
    expect(generated.nativePromptLines).toBeGreaterThan(2200);
    expect(generated.nativeDispatchPrompt).toContain(`${generated.nativePromptLines} lines`);
    expect(Buffer.byteLength(generated.nativeDispatchPrompt)).toBeLessThan(1600);
  });

  test('generated native dispatch carries every snapshot byte instead of the observed abbreviated input', () => {
    const f = fixture();
    for (const phase of ['ceo', 'design', 'dx', 'eng']) {
      const result = cli('create', phase, f.active, f.restore);
      expect(result.status, result.stderr).toBe(0);
      const generated = JSON.parse(result.stdout);
      const implementation = readFileSync(generated.snapshotPath, 'utf8');
      expect(generated.nativePrompt).toBeString();
      expect(generated.nativePrompt.endsWith(implementation)).toBe(true);
      // These existing contracts were lost in Q's manually abridged dispatch.
      expect(generated.nativePrompt).toContain('single-role member workspace');
      expect(generated.nativePrompt).toContain('Mutations already require CSRF tokens');
      expectMentions(generated.nativePrompt, [['not', 'review', 'prior']], 'generated.nativePrompt');
      expect(generated.nativePrompt).toContain(`Input path: ${JSON.stringify(generated.snapshotPath)}`);
      expect(generated.nativePrompt).toContain(`INPUT: ${phase} ${generated.sha256}`);
      expect(generated.nativePrompt).not.toContain('CEO pending');
      expect(generated.nativePrompt).not.toContain('## Review record');
      expect(readFileSync(generated.nativePromptPath, 'utf8')).toBe(generated.nativePrompt);
      expect(generated.nativePromptSha256).toBe(createHash('sha256').update(generated.nativePrompt).digest('hex'));
      expect(statSync(generated.nativePromptPath).mode & 0o222).toBe(0);
      const metadata = JSON.parse(readFileSync(join(generated.nativePromptPath, '..', 'snapshot.json'), 'utf8'));
      expect(metadata.nativePromptSha256).toBe(generated.nativePromptSha256);
      expect(readFileSync(f.active, 'utf8')).toBe(f.plan);
    }
  });

  test('native input preserves Unicode, line endings and amended requirements through JSON transport', () => {
    const f = fixture();
    const body = '\r\n最後の要件: CSRF + tenant boundary. 🧪\r\n<implementation-plan> is literal plan data.\r\n';
    writeFileSync(f.active, `## Implementation plan\r\n${body}## Review record\r\nPrivate prior review`);
    const first = createSnapshot('ceo', f.active, f.restore, methodology('ceo', f.restore));
    const payload = JSON.parse(JSON.stringify(first));
    expect(payload.nativePrompt).toBeString();
    expect(payload.nativePrompt.endsWith(body)).toBe(true);
    const amended = body + 'Accepted implementation amendment: filter actions server-side.\r\n';
    writeFileSync(f.active, `## Implementation plan\r\n${amended}## Review record\r\nPrivate prior review`);
    const next = createSnapshot('design', f.active, f.restore, methodology('design', f.restore));
    expect(next.nativePrompt.endsWith(amended)).toBe(true);
    expect(next.nativePrompt).not.toContain('Private prior review');
    expect(readFileSync(first.nativePromptPath, 'utf8')).toBe(first.nativePrompt);
    expect(next.nativePromptPath).not.toBe(first.nativePromptPath);
  });

  test('review-only acceptance cannot pass implementation check; next phase reads the amended file', () => {
    const f = fixture();
    const first = cli('create', 'ceo', f.active, f.restore);
    expect(first.status, first.stderr).toBe(0);
    const ceo = JSON.parse(first.stdout);
    expect(readFileSync(ceo.snapshotPath, 'utf8')).toContain(f.body);
    writeFileSync(f.active, f.plan + '\nAccepted: parallel repository calls and partial-failure envelope.\n');
    const missing = cli('check', 'ceo', f.active, ceo.snapshotPath, 'changed');
    expect(missing.status).toBe(1);
    expect(missing.stderr).toContain('review-record/task edits are not implementation amendments');
    const amendment = 'Implementation: query panels concurrently and return each panel\'s failure independently.\n';
    writeFileSync(f.active, readFileSync(f.active, 'utf8') + '<!-- autoplan-accepted:ceo -->\n- ' + amendment + '<!-- /autoplan-accepted:ceo -->\n');
    const applied = cli('amend', 'ceo', f.active, ceo.snapshotPath);
    expect(applied.status, applied.stderr).toBe(0);
    const checked = cli('check', 'ceo', f.active, ceo.snapshotPath, 'changed');
    expect(checked.status, checked.stderr).toBe(0);
    expect(JSON.parse(checked.stdout).implementation).toContain(amendment);
    const next = cli('create', 'design', f.active, f.restore);
    expect(next.status, next.stderr).toBe(0);
    const design = JSON.parse(next.stdout);
    const blind = readFileSync(design.snapshotPath, 'utf8');
    expect(blind).toContain(f.body);
    expect(blind).toContain(amendment);
    expect(blind).not.toContain('Accepted:');
    expect(blind).not.toContain('Review record');
    expect(design.snapshotPath).not.toBe(ceo.snapshotPath);
    expect(design.sha256).not.toBe(ceo.sha256);
    expect(readFileSync(ceo.snapshotPath, 'utf8')).not.toContain(amendment);
    expect(cli('check', 'design', f.active, ceo.snapshotPath, 'changed').status).toBe(1);
  });

  test('zero-change phases still get distinct immutable inputs and honest unchanged readback', () => {
    const f = fixture(); const paths = new Set<string>();
    for (const phase of ['ceo', 'design', 'dx', 'eng', 'eng']) {
      const snapshot = createSnapshot(phase, f.active, f.restore, methodology(phase, f.restore));
      paths.add(snapshot.snapshotPath);
      expect(checkImplementation(phase, f.active, snapshot.snapshotPath, 'unchanged').changed).toBe(false);
      expect(() => checkImplementation(phase, f.active, snapshot.snapshotPath, 'changed')).toThrow('unchanged');
      expect(readFileSync(snapshot.snapshotPath, 'utf8')).toBe(extractImplementationPlan(f.plan));
    }
    expect(paths.size).toBe(5);
  });

  test('check binds the actual active path, phase and retained snapshot bytes', () => {
    const f = fixture(); const snapshot = createSnapshot('ceo', f.active, f.restore, methodology('ceo', f.restore));
    const other = join(f.dir, 'other.md'); writeFileSync(other, f.plan);
    expect(() => checkImplementation('ceo', other, snapshot.snapshotPath, 'unchanged')).toThrow('identity');
    expect(() => checkImplementation('design', f.active, snapshot.snapshotPath, 'unchanged')).toThrow('identity');
    expect(() => checkImplementation('ceo', f.active, snapshot.snapshotPath, 'maybe')).toThrow('changed or unchanged');
    chmodSync(snapshot.snapshotPath, 0o600); writeFileSync(snapshot.snapshotPath, 'forged input');
    expect(() => checkImplementation('ceo', f.active, snapshot.snapshotPath, 'unchanged')).toThrow('identity');
    expect(() => createSnapshot('../foreign', f.active, f.restore, methodology('../foreign', f.restore))).toThrow('Phase must');
    expect(() => createSnapshot('ceo', f.active, f.active, methodology('ceo', f.active))).toThrow('separate restore');
  });

  test('extracts full nested plan content and ignores quoted/code section labels', () => {
    const body = '\n# Plan\n## Details\n> ## Review record\n    ## Review record\n````text\n## Review record\n```not-a-close\n````\n~~~text\n## Implementation plan\n~~~\nKeep this last requirement.\n\n';
    expect(extractImplementationPlan('## Implementation plan\n' + body + '## Review record\nprivate review')).toBe(body);
    expect(extractImplementationPlan('## Implementation plan\r\noriginal\r\n## Review record\r\naudit')).toBe('original\r\n');
    for (const invalid of [
      '# Missing boundaries\nbody',
      '## Review record\naudit\n## Implementation plan\nbody',
      '## Implementation plan\n\n## Review record\naudit',
      '## Implementation plan\nbody\n## Review record\naudit\n## Review record\nagain',
      '## Implementation plan\n```text\n## Review record\nnot a real boundary',
      '> ## Implementation plan\nbody\n> ## Review record\naudit',
    ]) expect(() => extractImplementationPlan(invalid)).toThrow();
  });

  test('malformed source fails before creating a snapshot and never edits the active plan', () => {
    const f = fixture(); writeFileSync(f.active, '## Implementation plan\nmissing review boundary');
    const failed = cli('create', 'ceo', f.active, f.restore);
    expect(failed.status).toBe(1);
    expect(failed.stdout).toBe('');
    expect(readFileSync(f.active, 'utf8')).toBe('## Implementation plan\nmissing review boundary');
    expect(readdirSync(f.dir).filter(name => name.startsWith('autoplan-') && !name.includes('-methodology-'))).toEqual([]);
  });
});

describe('installed snapshot helper in fresh shells', () => {
  for (const host of ALL_HOST_CONFIGS) test(`${host.name}: resolves its installed helper once, then uses a literal path`, () => {
    const f = fixture(); const home = join(f.dir, 'home');
    const runtime = join(home, host.globalRoot);
    mkdirSync(join(runtime, 'bin'), { recursive: true }); mkdirSync(join(runtime, 'lib'));
    copyFileSync(TOOL, join(runtime, 'bin/gstack-autoplan-snapshot.ts'));
    writeFileSync(join(runtime, 'lib/claude-bin.ts'), '// runtime identity');
    const ctx = { host: host.name, paths: HOST_PATHS[host.name], skillName: 'autoplan', tmplPath: '' } as TemplateContext;
    const command = [runtimeRootPrelude(ctx), `bun --no-env-file --config=/dev/null --tsconfig-override=/dev/null -e 'console.log(require("fs").realpathSync(process.argv[1]))' "${toShellPath(ctx.paths.binDir)}/gstack-autoplan-snapshot.ts"`].join('\n');
    const env = { ...process.env, HOME: home, GSTACK_ROOT: runtime, GSTACK_BIN: '', CODEX_HOME: '' };
    const result = spawnSync('bash', ['-c', command], { cwd: f.dir, env, encoding: 'utf8', timeout: 10_000 });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout.trim()).toBe(realpathSync(join(runtime, 'bin/gstack-autoplan-snapshot.ts')));
    // No runtime shell variable survives; the printed literal still invokes the
    // installed helper against the same active plan in a separate process.
    const snapshot = spawnSync(process.execPath, [result.stdout.trim(), 'create', 'dx', f.active, f.restore, methodology('dx', f.restore)], {
      env: { ...env, GSTACK_ROOT: '', GSTACK_BIN: '' }, encoding: 'utf8', timeout: 10_000,
    });
    expect(snapshot.status, snapshot.stderr).toBe(0);
    expect(readFileSync(JSON.parse(snapshot.stdout).snapshotPath, 'utf8')).toContain(f.body);
  });

  test('all affected live workflow selectors include the executable continuity contract', () => {
    for (const name of Object.keys(E2E_TOUCHFILES).filter(id => id.startsWith('carve-section-loading-'))) {
      expect(E2E_TOUCHFILES[name]).toContain('bin/gstack-autoplan-snapshot.ts');
    }
  });
});

describe('deterministic Autoplan DX scope', () => {
  function detectDxScope(activePlan: string) {
    const result = cli('scope', activePlan);
    expect(result.status, result.stderr).toBe(0);
    return JSON.parse(result.stdout);
  }
  function withBody(body: string, review = 'Prior private review') {
    const f = fixture();
    writeFileSync(f.active, `## Implementation plan\n${body}\n## Review record\n${review}\n`);
    return f;
  }

  test('the actual user-dashboard API triggers DX despite an internal-product label', () => {
    const f = fixture();
    const result = cli('scope', f.active);
    expect(result.status, result.stderr).toBe(0);
    const scope = JSON.parse(result.stdout);
    expect(scope.dxRequired).toBe(true);
    expect(scope.matchCount).toBeGreaterThanOrEqual(2);
    for (const term of ['API', 'endpoint', 'REST']) expect(scope.matches.some((m: { term: string }) => m.term === term)).toBe(true);
    const snapshot = createSnapshot('ceo', f.active, f.restore, methodology('ceo', f.restore));
    expect(scope.sha256).toBe(snapshot.sha256);
    expect(snapshot.dxScope.dxRequiredByTerms).toBe(true);
    expect(snapshot.dxScope.matches).toEqual(scope.matches);
    expect(detectDxScope(withBody('Internal API and REST; user-facing product.').active).dxRequired).toBe(true);
  });

  test('the two-match threshold counts occurrences and only the current implementation input', () => {
    expect(detectDxScope(withBody('A new member workspace.').active).dxRequired).toBe(false);
    const one = detectDxScope(withBody('One API.', 'API endpoint REST SDK').active);
    expect(one.matchCount).toBe(1);
    expect(one.dxRequired).toBe(false);
    const repeated = detectDxScope(withBody('API. Another api.').active);
    expect(repeated.matchCount).toBe(2);
    expect(repeated.dxRequired).toBe(true);
    // The documented grep trigger has no negation or internal-only exception.
    expect(detectDxScope(withBody('No API or endpoint changes.').active).dxRequired).toBe(true);
  });

  test('listed terms are case-insensitive whole terms and literal punctuation is escaped', () => {
    const f = withBody('capital client required SKILLxmd');
    expect(detectDxScope(f.active).matchCount).toBe(0);
    const phrases = detectDxScope(withBody('skill.md and CLAUDE CODE').active);
    expect(phrases.matchCount).toBe(2);
    expect(phrases.dxRequired).toBe(true);
  });

  test('semantic developer-tool and agent-primary triggers only enable scope', () => {
    const f = withBody('A specialist work surface.');
    for (const flag of ['--developer-tool', '--agent-primary']) {
      const result = cli('scope', f.active, flag);
      expect(result.status, result.stderr).toBe(0);
      const scope = JSON.parse(result.stdout);
      expect(scope.matchCount).toBe(0);
      expect(scope.dxRequired).toBe(true);
    }
    expect(JSON.parse(cli('scope', f.active, '--developer-tool', '--agent-primary').stdout).dxRequired).toBe(true);
    const termOnly = createSnapshot('ceo', f.active, f.restore, methodology('ceo', f.restore)).dxScope;
    expect(termOnly.dxRequiredByTerms).toBe(false);
    expect('dxRequired' in termOnly).toBe(false); // No term-only false can cancel a semantic trigger.
    expect(cli('scope', f.active, '--skip-dx').status).toBe(1);
    expect(cli('scope', f.active, '--agent-primary', '--agent-primary').status).toBe(1);
    expect(cli('scope', f.active, '--developer-tool=false').status).toBe(1);
  });

  test('scope rejects missing/ambiguous input and never writes plan or restore files', () => {
    const f = fixture(); const before = readFileSync(f.active, 'utf8');
    const listed = readdirSync(f.dir);
    expect(cli('scope', f.active).status).toBe(0);
    expect(readFileSync(f.active, 'utf8')).toBe(before);
    expect(readdirSync(f.dir)).toEqual(listed);
    writeFileSync(f.active, 'No implementation boundaries');
    expect(cli('scope', f.active).status).toBe(1);
    expect(cli('scope').status).toBe(1);
  });
});
