/**
 * Chromium sandbox policy and the one error for a sandbox that cannot start.
 *
 * On Linux the sandbox needs unprivileged user namespaces. gstack turns it off only
 * where we already know it cannot start (root, CI, a container, a browser on
 * a Windows network share) or where the user asked
 * (GSTACK_CHROMIUM_NO_SANDBOX=1). Everywhere else it stays on, and when
 * Chromium then aborts with "No usable sandbox" the launch fails with
 * CHROMIUM_SANDBOX_HELP instead of retrying without the sandbox: turning it
 * off is the user's call, because it changes what a hostile page can reach.
 * Windows has the one exception: see checkWindowsSandbox().
 */
import * as fs from 'fs';
import { chromium } from 'playwright';

export const CHROMIUM_SANDBOX_HELP = 'Chromium could not start its sandbox: this Linux host does not let unprivileged users create user namespaces (Ubuntu 23.10+ AppArmor policy, a container\'s seccomp profile, or user.max_user_namespaces=0). Fix it one of two ways: allow them (on Ubuntu, `sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0` or an AppArmor profile for Chromium, per the link in Chromium\'s message; elsewhere, raise user.max_user_namespaces), or set GSTACK_CHROMIUM_NO_SANDBOX=1 to run Chromium without its sandbox. Use that only for pages you trust: without the sandbox, a page that exploits a Chromium bug can reach your files and accounts.';

const BLANK_PAGE_TIMEOUT_MS = 10_000;

const WINDOWS_FIRST_PAGE_HELP = "Chromium started, but its first page crashed. On Windows that can mean something blocks Chromium's sandbox, for example security software. To check, set GSTACK_CHROMIUM_NO_SANDBOX=1 and run it again. Keep that only for pages you trust: without the sandbox, a page that exploits a Chromium bug can reach your files and accounts.";

/**
 * Hosts known to lack unprivileged user namespaces: root, CI, or a container
 * (CONTAINER set, or Docker's /.dockerenv).
 */
export function sandboxBlockedByHost(exists: (p: string) => boolean = fs.existsSync): boolean {
  const isRoot = typeof process.getuid === 'function' && process.getuid() === 0;
  return Boolean(process.env.CI || process.env.CONTAINER || isRoot || exists('/.dockerenv'));
}

const WINDOWS_SANDBOX_OFF = "Chromium's sandbox does not work on this computer, so browse runs without it: a page that exploits a Chromium bug can reach your files and accounts. Open only pages you trust.";

let windowsCheck: Promise<void> | undefined;
let windowsSandboxFails = false;

/** The line people see when checkWindowsSandbox() turned the sandbox off, else null. */
export function windowsSandboxNotice(): string | null {
  return windowsSandboxFails ? WINDOWS_SANDBOX_OFF : null;
}

/**
 * Windows only: something on the computer, such as security software, can keep
 * sandboxed pages from starting. Turn the sandbox off for this process when a
 * blank page crashes with it, opens without it, and crashes with it again. One
 * that is only slow never counts: a page open in another browser can slow the
 * whole computer down. This runs once, before the process opens its first page, in a separate browser
 * with an empty profile: a website must never be able to turn the sandbox off,
 * so never call it, or retry a launch without the sandbox, after a page loaded.
 */
export function checkWindowsSandbox(executablePath?: string): Promise<void> {
  return windowsCheck ??= (async () => {
    if (process.platform !== 'win32' || !shouldEnableChromiumSandbox()) return;
    const blankPage = (chromiumSandbox: boolean) => openBlankPage({ chromiumSandbox, ...(executablePath ? { executablePath } : {}) });
    windowsSandboxFails = await blankPage(true) === 'crashed' && await blankPage(false) === 'opened' && await blankPage(true) === 'crashed';
  })();
}

/** Its own deadline: Playwright can need 20 s to give up on a launch that hangs, whatever `timeout` says. */
async function openBlankPage(options: { chromiumSandbox: boolean; executablePath?: string }): Promise<'opened' | 'crashed' | 'slow'> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const slow = new Promise<'slow'>((resolve) => { timer = setTimeout(resolve, BLANK_PAGE_TIMEOUT_MS, 'slow'); });
  const crashed = (err: unknown) => err instanceof Error && err.name === 'TimeoutError' ? 'slow' as const : 'crashed' as const;
  const opening = chromium.launch({ ...options, timeout: BLANK_PAGE_TIMEOUT_MS, handleSIGINT: false, handleSIGTERM: false, handleSIGHUP: false }).then(async (browser) => {
    const result = await Promise.race([slow, browser.newPage().then(() => 'opened' as const, crashed)]);
    void browser.close().catch(() => {});
    return result;
  }).catch(crashed);
  const result = await Promise.race([opening, slow]);
  clearTimeout(timer);
  return result;
}

/** Windows cannot start sandboxed pages from a network share, mapped drives included. */
function browserOnNetworkShare(): boolean {
  try {
    return fs.realpathSync.native(process.env.GSTACK_CHROMIUM_PATH || chromium.executablePath()).startsWith('\\\\');
  } catch {
    return false;
  }
}

/**
 * Decide whether Playwright should request Chromium's sandbox.
 *
 * Returns false when GSTACK_CHROMIUM_NO_SANDBOX=1 (#1562), on hosts
 * sandboxBlockedByHost() names, and on Windows for a browser on a network share
 * or where checkWindowsSandbox() found that sandboxed pages do not start.
 *
 * When false, Playwright auto-adds --no-sandbox to the launch args. When true,
 * Playwright does NOT add --no-sandbox, which keeps Chromium's "unsupported
 * command-line flag" yellow infobar from appearing on every headed launch.
 */
export function shouldEnableChromiumSandbox(exists: (p: string) => boolean = fs.existsSync): boolean {
  if (process.env.GSTACK_CHROMIUM_NO_SANDBOX === '1') return false;
  if (process.platform === 'win32' && (windowsSandboxFails || browserOnNetworkShare())) return false;
  return !sandboxBlockedByHost(exists);
}

/** Chromium's "No usable sandbox" abort found in launch output, as CHROMIUM_SANDBOX_HELP with Chromium's own line below it; null for any other failure. */
export function sandboxFailure(output: string): string | null {
  const raw = output.split('\n').find((line) => line.includes('No usable sandbox'));
  return raw ? `${CHROMIUM_SANDBOX_HELP}\n${raw.trim().replace(/^- /, '')}` : null;
}

/** Catch for a launch and, in handoff(), its first pages: a sandbox failure becomes the actionable error; anything else is rethrown as it was. */
export function explainSandboxFailure(err: unknown): never {
  const message = err instanceof Error ? err.message : String(err);
  const windowsPageCrash = process.platform === 'win32' && message.includes('Target crashed') && shouldEnableChromiumSandbox();
  const explained = windowsPageCrash ? `${WINDOWS_FIRST_PAGE_HELP}\n${message}` : sandboxFailure(message);
  throw explained ? new Error(explained, { cause: err }) : err;
}
