/**
 * Result codes for the browse daemon's tabs: tab recovery, per-session tabs
 * (#1961) and phone emulation with touch input (#3058). Kept beside
 * lib/result-codes.ts (which spreads this table into RESULT_CODES) so the
 * owner module stays within the module-size ratchet; the same rules apply:
 * one stable docs/troubleshooting.md anchor, a summary and a fix clause each.
 */
import type { ResultCode } from './result-codes';

export const BROWSE_RESULT_CODES = {
  // Fix wave 2026-10-15, PR 1a (items 7 and 11).
  BROWSE_TAB_UNRECOVERABLE: {
    anchor: 'browse-tab-unrecoverable',
    summary: 'every tab was closed outside browse and a new one could not be opened, because the browser or its context is gone',
    fix: 'run `browse restart` (`$B restart` in a gstack skill); `browse status` and `browse stop` keep working',
  },
  // Per-session tabs (#1961).
  BROWSE_SESSION_INVALID: {
    anchor: 'browse-session-invalid',
    summary: 'the session name is not 1-64 letters, digits, dots, colons, underscores or dashes',
    fix: 'pick a name like agent-1 (BROWSE_SESSION=agent-1 or --session agent-1)',
  },
  BROWSE_SESSION_ROOT_ONLY: {
    anchor: 'browse-session-root-only',
    summary: 'only the local root token may name a session; paired and scoped agents get their own tab with newtab',
    fix: 'drop the session field and run newtab, then pass its tabId on every command',
  },
  BROWSE_SESSION_TAB_RESET: {
    anchor: 'browse-session-tab-reset',
    summary: 'this session\'s tab was closed (by closetab, the window, or the idle sweep), so the page it was reading is gone',
    fix: 'open the page again with `browse goto <url>` in the same session, then snapshot again before using @refs',
  },
  BROWSE_SESSION_LIMIT: {
    anchor: 'browse-session-limit',
    summary: 'every session slot is running a command, so no idle session could be closed to make room',
    fix: 'retry when a command finishes, or raise BROWSE_MAX_SESSIONS (default 16)',
  },
  // Phone emulation and touch (#3058).
  BROWSE_DEVICE_UNKNOWN: {
    anchor: 'browse-device-unknown',
    summary: 'no Playwright device has that name, so nothing on the tab changed',
    fix: '$B device --list',
  },
  BROWSE_DEVICE_CDP_FAILED: {
    anchor: 'browse-device-cdp-failed',
    summary: 'Chromium refused a device emulation call on this tab',
    fix: '$B device off',
  },
  BROWSE_TOUCH_NO_DEVICE: {
    anchor: 'browse-touch-no-device',
    summary: 'touch input needs a phone profile on this tab first',
    fix: '$B device "iPhone 15"',
  },
  // Sandboxed headless $B run-code over scoped CDP.
  RUN_CODE_NO_SCRIPT: {
    anchor: 'browse-run-code-no-script',
    summary: 'no script was passed to $B run-code (bare calls never read stdin implicitly)',
    fix: "pass inline JS ($B run-code 'return page.title()'), '-' for stdin, or --file <path>",
  },
  RUN_CODE_USAGE: {
    anchor: 'browse-run-code-usage',
    summary: 'invalid flag, timeout range, --out path, or --file input to $B run-code',
    fix: "use --timeout <1000..120000>, --out <dir>, --json, and one script input",
  },
  RUN_CODE_NESTED: {
    anchor: 'browse-run-code-nested',
    summary: 'run-code cannot be nested inside chain, tab-each, or POST /batch',
    fix: 'invoke $B run-code directly outside chain, tab-each, or /batch',
  },
  RUN_CODE_SYNTAX: {
    anchor: 'browse-run-code-syntax',
    summary: 'the JavaScript passed to $B run-code failed to parse before execution started',
    fix: 'fix the syntax error at the reported script:LINE:COL and re-run',
  },
  RUN_CODE_SCRIPT_ERROR: {
    anchor: 'browse-run-code-script-error',
    summary: 'the script threw an exception or Playwright locator error during execution',
    fix: 'inspect the reported locator/overlay diagnostics and verify tab state with $B snapshot -i before retrying',
  },
  RUN_CODE_TIMEOUT: {
    anchor: 'browse-run-code-timeout',
    summary: 'run-code exceeded its daemon-owned wall-clock deadline and the worker was terminated',
    fix: 'verify tab state with $B snapshot -i / $B url, split the flow, or raise --timeout up to 120000 ms',
  },
  RUN_CODE_MEMORY: {
    anchor: 'browse-run-code-memory',
    summary: 'the run-code worker exceeded the 512 MB RSS limit and was terminated',
    fix: 'verify tab state, reduce buffered script data, or write large outputs via saveArtifact',
  },
  RUN_CODE_BUSY: {
    anchor: 'browse-run-code-busy',
    summary: 'all 4 concurrent run-code worker slots are currently occupied',
    fix: 'wait 2 seconds and retry up to 3 times, or fall back to discrete $B verbs',
  },
  RUN_CODE_TAB_BUSY: {
    anchor: 'browse-run-code-tab-busy',
    summary: 'the target tab already holds an active run-code lease',
    fix: 'wait 2 seconds and retry up to 3 times, or target another tab with --tab-id <N>',
  },
  RUN_CODE_TAB_NOT_FOUND: {
    anchor: 'browse-run-code-tab-not-found',
    summary: 'the requested --tab-id does not exist (run-code never falls back silently to another tab)',
    fix: 'run $B tabs and pass an existing --tab-id <N>',
  },
  RUN_CODE_TAB_CLOSED: {
    anchor: 'browse-run-code-tab-closed',
    summary: 'the target tab was closed while run-code was executing',
    fix: 'open a new tab with $B newtab <url> and inspect external side effects before retrying',
  },
  RUN_CODE_TAB_QUARANTINED: {
    anchor: 'browse-run-code-tab-quarantined',
    summary: 'the tab stopped responding after a terminated run-code execution and was quarantined',
    fix: 'close and recreate the tab with $B closetab --tab-id <N> && $B newtab <url>',
  },
  RUN_CODE_DENIED: {
    anchor: 'browse-run-code-denied',
    summary: 'run-code is restricted to local root headless sessions and authorized origins',
    fix: 'use discrete $B verbs ($B snapshot -i) for scoped/paired/tunnel callers or navigate to an allowed origin',
  },
  RUN_CODE_HEADED_UNSUPPORTED: {
    anchor: 'browse-run-code-headed-unsupported',
    summary: 'run-code is disabled on headed user browser profiles in v1',
    fix: 'use discrete $B verbs ($B snapshot -i) in headed mode or run against a headless local daemon',
  },
  RUN_CODE_WINDOWS_UNSUPPORTED: {
    anchor: 'browse-run-code-windows-unsupported',
    summary: 'run-code worker execution is not supported on Windows in v1 (minimal support tier)',
    fix: 'use discrete $B verbs ($B goto, $B snapshot -i, $B click, $B fill) on Windows',
  },
  RUN_CODE_CONTENT_BLOCKED: {
    anchor: 'browse-run-code-content-blocked',
    summary: 'content security filters withheld run-code output after the script already executed',
    fix: 'inspect tab state with $B snapshot -i / $B url and do not blindly replay mutations',
  },
  RUN_CODE_ARTIFACT_LIMIT: {
    anchor: 'browse-run-code-artifact-limit',
    summary: 'saved artifacts or bridged downloads exceeded the 20-file / 50 MB cap or failed to persist',
    fix: 'reconcile confirmed saved paths on disk and keep artifacts within 20 files and 50 MB',
  },
  RUN_CODE_WORKER_FAILED: {
    anchor: 'browse-run-code-worker-failed',
    summary: 'the run-code worker failed to spawn, attach over scoped CDP, or crashed unexpectedly',
    fix: 'inspect the saved trace path, check $B status, and verify Bun/Playwright setup with ./setup',
  },
  RUN_CODE_IPC_BACKPRESSURE: {
    anchor: 'browse-run-code-ipc-backpressure',
    summary: 'worker IPC exceeded the 16 MB inbound frame or 32 MB outbound queue limit',
    fix: 'verify tab state, reduce high-frequency DOM/network output, and split the run',
  },
  RUN_CODE_OUTCOME_UNKNOWN: {
    anchor: 'browse-run-code-outcome-unknown',
    summary: 'transport connection dropped or timed out after dispatching run-code, so it was not replayed',
    fix: 'verify actual state with $B snapshot -i --tab-id <N> / $B url --tab-id <N> and inspect the client trace before retrying',
  },
} as const satisfies Record<string, ResultCode>;
