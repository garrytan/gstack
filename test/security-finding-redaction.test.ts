/**
 * Security findings stay out of public text (GST-3076): a PR body, its receipt block and every line gstack prints for one
 * carry no finding location (`path:line`) and no reason when the finding is security class (category security, auth,
 * secret or red-team). The public form is an opaque id and "security finding, details recorded privately"; the fingerprint
 * and reason stay in the private approval record or the local review files. Every other finding prints as before.
 * Synthetic fixtures only.
 */
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { EXIT } from '../lib/headless-artifacts';
import { EXIT as POST_EXIT, runPost, type PostEnv } from '../lib/gstack-post';
import { securityFingerprints } from '../lib/security-findings';
import { RELEASE, shipFixture, type ShipFx } from './helpers/ship-bin-fixture';

setDefaultTimeout(90_000);
const BIN = path.dirname(RELEASE);
const ships: ShipFx[] = [];
afterEach(() => { while (ships.length) ships.pop()!.cleanup(); });
const SECRET_REASON = 'session token logged by the retry handler';
const leaks = (text: string, where: string, reason: string) => [text.includes(where), text.includes(reason)];

// Value: protects=gstack-post never sends a body that carries a raw security fingerprint to GitHub; fails_when=it posts one,
//   or refuses a body with a non-security fingerprint; seam=runPost before any gh call
describe('gstack-post', () => {
  const post = (body: string) => {
    const calls: string[][] = [], err: string[] = [];
    const env: PostEnv = {
      run(cmd, args) {
        calls.push([cmd, ...args]);
        if (cmd === 'git' && args[0] === 'remote') return { status: 0, stdout: 'git@github.com:acme/widget.git\n', stderr: '' };
        if (cmd === 'cfg') return { status: 0, stdout: 'public\n', stderr: '' };
        return { status: cmd === 'git' ? 1 : 0, stdout: '', stderr: '' };
      },
      readFile: () => body, out: () => {}, err: t => { err.push(t); },
    };
    return { code: runPost(['pr-comment', '7', '--body-file', 'b.md'], env, 'cfg'), posted: calls.some(c => c[0] === 'gh' && c[1] === 'pr' && c[2] === 'comment'), err: err.join('') };
  };
  test('a raw security fingerprint is refused; another fingerprint posts', () => {
    const sec = post('Left open: `src/net/retry.ts:42:security`.\n');
    expect([sec.code, sec.posted, sec.err]).toEqual([POST_EXIT.refused, false, expect.stringContaining('security finding')]);
    const other = post('Left open: `src/a.ts:3:naming`.\n');
    expect([other.code, other.posted]).toEqual([POST_EXIT.posted, true]);
    expect(post('Left open: `src/x.ts:4:Auth`.\n').posted).toBe(false);
    expect(post('Left open: `src/x.ts:4:cross-cutting`.\n').posted).toBe(false);
    expect(post('Moves the check into `crate::auth`.\n').posted).toBe(true);
  });
});

