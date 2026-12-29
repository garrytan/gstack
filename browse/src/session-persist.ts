/**
 * Opt-in session-state persistence (#778, #2193, #1128, #1129).
 *
 * Portions copyright (c) 2026 Sina Matian, time-attack/gstack (GStack 2), MIT.
 *
 * With BROWSE_PERSIST_STATE=1, the headless daemon snapshots cookies +
 * per-tab URL/localStorage/sessionStorage to <stateDir>/session-state.json
 * on an interval and at clean shutdown, and restores it on the next launch.
 * Kills the auth-lost-on-restart class: a crash or binary-version
 * auto-restart no longer silently logs the user out of everything.
 *
 * Default OFF: cookies on disk (0600) are a real cost the user must opt
 * into. Headed mode is excluded — the persistent Chromium profile already
 * owns that state, and replaying tabs would clobber the user's window.
 *
 * Disk shape (version 1): { version, savedAt, cookies, pages[{url,
 * isActive, storage}] }. loadedHtml and owner are NEVER persisted — same
 * in-memory-only invariant as `state save|load` (meta-commands.ts): a
 * tampered file must not smuggle HTML past load-html's checks or forge tab
 * ownership.
 */

import * as fs from 'fs';
import type { BrowserManager, BrowserState } from './browser-manager';
import { writeSecureFile } from './file-permissions';
import { safeUnlinkQuiet } from './error-handling';
import { classifyAddress } from './url-validation';

/** Rename a corrupt state file to .corrupt (forensic artifact) — best effort. */
function quarantineCorrupt(filePath: string): void {
  try {
    fs.renameSync(filePath, `${filePath}.corrupt`);
  } catch {
    safeUnlinkQuiet(filePath);
  }
}

export const SESSION_STATE_FILE = 'session-state.json';
export const SESSION_STATE_VERSION = 1;

/** Config gate. Documented in browse/SKILL.md ("Session persistence"). */
export function isSessionPersistEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.BROWSE_PERSIST_STATE === '1';
}

/** Persist interval (ms). Env override exists for tests. */
export function sessionPersistIntervalMs(env: NodeJS.ProcessEnv = process.env): number {
  const parsed = parseInt(env.BROWSE_PERSIST_INTERVAL_MS || '', 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 30_000;
}

/** How long a command waits for the saved tabs. One page that never answers takes 15s; the CLI gives up at 30s. */
export const SESSION_RESTORE_WAIT_MS = 20_000;
export const SESSION_RESTORE_BUSY = 'Your saved tabs are still loading after the browser restart, so this command did not run. Run it again in a few seconds.';
/** These answer without a tab, so a slow saved page can't hold them up. */
export const WITHOUT_SAVED_TABS = new Set(['status', 'stop', 'restart']);

/** Whether `work` settled within `ms`. */
export async function settledWithin(work: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<false>((resolve) => { timer = setTimeout(() => resolve(false), ms); });
  try {
    return await Promise.race([work.then(() => true, () => true), late]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Serialize a BrowserState to the on-disk v1 shape. Strips loadedHtml,
 * loadedHtmlWaitUntil, and owner (in-memory-only invariants).
 */
export function serializeSessionState(state: BrowserState): string {
  return JSON.stringify({
    version: SESSION_STATE_VERSION,
    savedAt: new Date().toISOString(),
    cookies: state.cookies,
    pages: state.pages.map((p) => ({
      url: p.url,
      isActive: p.isActive,
      storage: p.storage,
    })),
  }, null, 2);
}

/**
 * True when a cookie domain points at an internal-network target a tampered
 * state file could use to reach localhost services, *.internal hosts, or
 * cloud metadata: `localhost`, `*.internal`, and any address literal that
 * url-validation's classifyAddress calls loopback or blocked (127.0.0.0/8,
 * ::1, 169.254.0.0/16, 100.100.100.200, fe80::/10, fc00::/7, and their
 * mapped and numeric spellings). Leading-dot domain
 * variants (`.127.0.0.1`) are normalized before matching. Single source of
 * truth for the persistence restore path here AND `state load`
 * (meta-commands.ts).
 */
export function isInternalCookieDomain(domain: string): boolean {
  const d = domain.startsWith('.') ? domain.slice(1) : domain;
  if (d === 'localhost' || d.endsWith('.internal')) return true;
  const kind = classifyAddress(d);
  return kind === 'blocked' || kind === 'loopback';
}

/**
 * Cookie hygiene shared with `state load` (meta-commands.ts): drop malformed
 * cookies and internal-network domains (see isInternalCookieDomain).
 */
export function filterSessionCookies(cookies: unknown[]): BrowserState['cookies'] {
  return cookies.filter((c: any) => {
    if (typeof c !== 'object' || !c) return false;
    if (typeof c.name !== 'string' || typeof c.value !== 'string') return false;
    if (typeof c.domain !== 'string' || !c.domain) return false;
    return !isInternalCookieDomain(c.domain);
  }) as BrowserState['cookies'];
}

/**
 * Parse + validate the on-disk shape into a BrowserState. Returns null for
 * anything malformed (corrupt JSON, wrong version, missing arrays).
 * loadedHtml/owner are stripped unconditionally even if present on disk.
 */
export function deserializeSessionState(raw: string): BrowserState | null {
  let data: any;
  try {
    data = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!data || data.version !== SESSION_STATE_VERSION) return null;
  if (!Array.isArray(data.cookies) || !Array.isArray(data.pages)) return null;
  return {
    cookies: filterSessionCookies(data.cookies),
    pages: data.pages.map((p: any) => ({
      url: typeof p?.url === 'string' ? p.url : '',
      isActive: Boolean(p?.isActive),
      storage: p?.storage && typeof p.storage === 'object'
        ? {
            localStorage: typeof p.storage.localStorage === 'object' && p.storage.localStorage ? p.storage.localStorage : {},
            sessionStorage: typeof p.storage.sessionStorage === 'object' && p.storage.sessionStorage ? p.storage.sessionStorage : {},
          }
        : null,
      // NEVER accept loadedHtml / loadedHtmlWaitUntil / owner from disk.
    })),
  };
}

/**
 * Snapshot the live session to disk (0600). No-op outside launched
 * (headless) mode — the headed persistent profile owns its own state.
 * `stillWanted` is asked once the tabs are read: a read that outlasts shutdown's
 * deadline sees the tabs close and must not replace the good snapshot.
 */
export async function persistSessionState(bm: BrowserManager, filePath: string, stillWanted = () => true): Promise<void> {
  if (bm.getConnectionMode() !== 'launched') return;
  const state = await bm.saveState();
  if (!stillWanted()) return;
  // Atomic replace: stage the new snapshot beside the target, then rename
  // over it. A crash mid-write must never destroy the previous good
  // snapshot — surviving crashes is the point of this feature.
  const tmpPath = `${filePath}.tmp`;
  writeSecureFile(tmpPath, serializeSessionState(state));
  try {
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    safeUnlinkQuiet(tmpPath);
    throw err;
  }
}

/**
 * Restore a persisted session into a freshly launched manager. Returns the
 * restored (already-filtered) state so callers can log counts without an
 * extra saveState() round-trip, or null when there was nothing to restore
 * (missing file, or corrupt data — which is warned, quarantined, and skipped
 * rather than blocking launch). restoreState re-validates every URL before
 * navigating.
 */
export async function restoreSessionState(bm: BrowserManager, filePath: string): Promise<BrowserState | null> {
  let raw: string;
  try {
    raw = fs.readFileSync(filePath, 'utf-8');
  } catch (err: any) {
    if (err?.code === 'ENOENT') return null;
    throw err;
  }
  const state = deserializeSessionState(raw);
  if (!state) {
    // Boot fresh, keep the evidence: the corrupt file moves to .corrupt so a
    // 3-week-later bug report is reconstructable from the artifact.
    console.warn(`[browse] SESSION_STATE_INVALID: corrupt ${filePath} moved to .corrupt; starting fresh`);
    quarantineCorrupt(filePath);
    return null;
  }
  // launch() opens one blank tab; replace it rather than restoring alongside.
  await bm.closeAllPages();
  await bm.restoreState(state);
  return state;
}
