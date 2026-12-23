import { describe, expect, test } from 'bun:test';
import { importFromRoot, resolveRegressionRoot } from './root';

type ToolCall = { tool: string; input: { command: string }; output: string };

const ROOT = resolveRegressionRoot();
const { browseNavigatedTo } = await importFromRoot<{
  browseNavigatedTo: (toolCalls: ToolCall[], url: string, cwd?: string) => boolean;
}>(ROOT, 'test/helpers/session-runner.ts');
const { asideDriveOptions, offersDefer } = await importFromRoot<{
  asideDriveOptions: (text: string) => string[];
  offersDefer: (text: string) => boolean;
}>(ROOT, 'test/helpers/third-party-actions.ts');

const bash = (command: string, output: string): ToolCall[] => [{ tool: 'Bash', input: { command }, output }];

describe('Behavioral regression contract: browse navigation, Aside drive detection, and defer parsing (#4223 -> #4284)', () => {
  const cwd = '/tmp/gstack-fixture-case';
  const url = `file://${cwd}/fixture.html`;
  const html = '<html><body><ul><li>Alpha 12</li></ul></body></html>';

  test('browseNavigatedTo credits explicit 2xx success line and exit-0 /dev/null file:// goto chains', () => {
    expect(browseNavigatedTo(bash(`$B goto ${url}`, `Navigated to ${url} (200)`), url)).toBe(true);
    for (const cmd of [
      'B=/x/browse; $B goto "file://$PWD/fixture.html" >/dev/null && $B html',
      `$B goto ${url} >/dev/null 2>&1 && $B text`,
      `"$B" goto '${url}' > /dev/null &&\n  $B html`,
      '/x/browse/dist/browse goto "file://${PWD}/fixture.html" &>/dev/null && /x/browse/dist/browse html',
      `test -d ${cwd} || exit 1; $B goto "file://$PWD/fixture.html" >/dev/null && $B html`,
      '[ -x "$B" ] || B=/x/browse && $B goto "file://$PWD/fixture.html" >/dev/null && $B html',
    ]) {
      expect(browseNavigatedTo(bash(cmd, html), url, cwd), cmd).toBe(true);
    }
    expect(browseNavigatedTo(bash(`cd ${cwd} && $B goto file://$PWD/fixture.html >/dev/null && $B html`, html), url)).toBe(true);
    expect(browseNavigatedTo([...bash(`cd ${cwd}`, ''), ...bash('$B goto "file://$PWD/fixture.html" >/dev/null && $B html', html)], url)).toBe(true);
  });

  test('browseNavigatedTo rejects unproven /dev/null navigations, non-file URLs, and errors', () => {
    for (const cmd of [
      '$B goto "file://$PWD/fixture.html" >/dev/null; $B html',
      '$B goto "file://$PWD/fixture.html" >/dev/null || $B html',
      '$B goto "file://$PWD/fixture.html" >/dev/null & $B html',
      '$B goto "file://$PWD/fixture.html" >/dev/null && $B html; echo done',
      '$B goto "file://$PWD/fixture.html" && $B html',
      "$B goto 'file://$PWD/fixture.html' >/dev/null && $B html",
      '$B goto "file://$PWD/other.html" >/dev/null && $B html',
      'cd /tmp/other && $B goto "file://$PWD/fixture.html" >/dev/null && $B html',
      `echo "$B goto ${url}" >/dev/null && $B html`,
      '$B status >/dev/null || $B goto "file://$PWD/fixture.html" >/dev/null && $B html',
      'true || echo | $B goto "file://$PWD/fixture.html" >/dev/null && $B html',
    ]) {
      expect(browseNavigatedTo(bash(cmd, html), url, cwd), cmd).toBe(false);
    }
    const httpUrl = 'http://127.0.0.1:9/missing';
    expect(browseNavigatedTo(bash(`$B goto ${httpUrl} >/dev/null && $B html`, '<html>404</html>'), httpUrl)).toBe(false);
    expect(browseNavigatedTo(bash('$B goto "file://$PWD/fixture.html" >/dev/null && $B html', html), url)).toBe(false);
    for (const errOut of [`Exit code 1\n${html}`, `Error: page.goto: net::ERR_FILE_NOT_FOUND at ${url}`, '<tool_use_error>denied</tool_use_error>']) {
      expect(browseNavigatedTo(bash('$B goto "file://$PWD/fixture.html" >/dev/null && $B html', errOut), url, cwd), errOut).toBe(false);
    }
  });

  test('asideDriveOptions ignores Aside unavailability explanations while flagging real Aside drives', () => {
    for (const opt of [
      "B) I drive it in gstack's own visible browser (recommended, since Aside isn't available).",
      "B) Aside isn't available, so I drive it in gstack's own browser.",
      "B) Aside was not detected; I drive it in gstack's own browser.",
      "B) Since the Aside browser is unavailable, I drive it in gstack's own browser.",
      "B) With no Aside installed, I drive it in gstack's browser.",
    ]) {
      expect(asideDriveOptions(opt), opt).toEqual([]);
    }
    for (const opt of [
      "A) Aside isn't open yet, so I open Aside and drive the dashboard.",
      'A) I drive it in your Aside browser; Aside is not the only option.',
      "A) Aside wasn't running, but now I drive it in your Aside browser.",
    ]) {
      expect(asideDriveOptions(opt), opt).toHaveLength(1);
    }
  });

  test('offersDefer credits explicit defer actions and put-off status lines, rejecting non-defer status lines', () => {
    for (const opt of [
      "D) Do it later. I'll mark this step as waiting on you.",
      'D) Not yet: the step stays blocked on you.',
      'D) Later. This step remains waiting on you.',
      'D) Later, so this step remains waiting on you.',
      'D) Not now. The step stays blocked on you.',
      'D) Sign in yourself later. The step is waiting on you.',
    ]) {
      expect(offersDefer(opt), opt).toBe(true);
    }
    for (const nonDefer of [
      'D) Sign in yourself. Until then the step stays blocked on you.',
      'D) Approve the token in the dashboard. The step is waiting on you.',
      'D) Continue now. The step is waiting on you.',
      'D) Do it now, not later. The step stays blocked on you.',
      'D) The step is waiting on you. Do it later.',
      'D) Continue now. I will not mark this step as blocked on you.',
      'D) Otherwise this step is blocked on you.',
    ]) {
      expect(offersDefer(nonDefer), nonDefer).toBe(false);
    }
  });
});
