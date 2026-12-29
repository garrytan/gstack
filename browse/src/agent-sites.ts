/**
 * Which sites a paired agent may use.
 *
 * `mayUse` is the one place that decides. Everything that loads a page, reads
 * one, or hands out something that came from one asks it: before a request
 * (site-guard.ts, `assertSite`), and again about what is really there before a
 * result leaves (site-guard.ts, `visibleEntry`). Only a token with `domains` is
 * limited; for everyone else each function here answers yes.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { isPathWithin } from './platform';
import { checkDomain, type TokenInfo } from './token-registry';

type Client = TokenInfo | null | undefined;

interface OutputFile { before: string; writer: string | undefined; shared: boolean }

interface CommandScope {
  info: Client;
  /** Files this command said it would write, and what was there before. */
  files: Map<string, OutputFile>;
  /** A URL was turned away while this command ran. */
  refused: boolean;
}

/** Thrown for a URL outside the running agent's sites. Never names the site: a redirect may have led there. */
export class SiteRefusal extends Error {}

const commands = new AsyncLocalStorage<CommandScope | null>();

export function isLimited(info: Client): info is TokenInfo {
  return Boolean(info && info.clientId !== 'root' && info.domains && info.domains.length > 0);
}

const siteOf = (url: string) => (/^blob:/i.test(url) ? url.slice('blob:'.length) : url);

/** A document that belongs to some site, as opposed to blank, inline or browser pages. */
export function hasSite(url: string): boolean {
  return /^https?:/i.test(siteOf(url));
}

/** Blank, inline or failed: a document that comes from no other place. */
export const isInline = (url: string) => url === '' || /^(about:(blank|srcdoc)|data:|javascript:|blob:null|chrome-error:)/i.test(url);

/** The decision. A blank page holds nothing; any other page without a site is refused. */
export function mayUse(info: Client, url: string): boolean {
  if (!isLimited(info)) return true;
  if (url === '' || /^about:blank([?#]|$)/i.test(url)) return true;
  return hasSite(url) && checkDomain(info, siteOf(url));
}

/** The agent whose command is running, when it is limited to certain sites. */
export function limitedClient(): TokenInfo | null {
  const info = commands.getStore()?.info;
  return isLimited(info) ? info : null;
}

/** Called for each URL browse is about to load or fetch, redirect steps included. */
export function assertSite(url: string): void {
  if (!mayUse(limitedClient(), url)) refuseSite();
}

export function refuseSite(): never {
  const scope = commands.getStore();
  if (scope) scope.refused = true;
  throw new SiteRefusal('That address, or one it redirects to, is outside your allowed sites.');
}

/** For work a command sets off that isn't the agent's own, such as bringing everybody's tabs back. */
export function withoutSiteLimit<T>(work: () => Promise<T>): Promise<T> {
  return commands.run(null, work);
}

// ─── What the logs may show ─────────────────────────────────

const openerSites = new WeakMap<object, string[]>();

/** A window was opened from a page showing `sites`; null when no page opened it. */
export function openedFrom(page: object, sites: string[] | null): void {
  if (sites) openerSites.set(page, sites);
  else openerSites.delete(page);
}

/** Whose page this is. A blank window shows whatever its opener wrote into it, so it counts as the opener's too. */
export function pageSites(page: { url?(): string }): string[] {
  const url = page.url?.() || 'unknown:';
  return hasSite(url) ? [url] : [url.slice(0, 64), ...(openerSites.get(page) ?? [])];
}

/** Sites with a document on the page right now; kept with a log entry or a snapshot. */
export function sitesOn(page: { url?(): string; frames?(): Array<{ url?(): string }> }): string[] {
  const sites = new Set<string>();
  const add = (url: string) => {
    if (hasSite(url)) sites.add(new URL(siteOf(url)).origin);
    else sites.add(url.slice(0, 64));
  };
  for (const url of pageSites(page)) add(url);
  for (const frame of page.frames?.() ?? []) {
    const url = frame.url?.() ?? 'unknown:';
    if (!isInline(url)) add(url);
  }
  return [...sites];
}

/** May the running agent see this log entry? Entries that don't say where they came from stay hidden. */
export function visibleEntry(
  entry: { sites?: string[]; tabId?: number; url?: string },
  ownerOf: (tabId: number) => string | null,
): boolean {
  const info = limitedClient();
  if (!info) return true;
  if (!entry.sites?.every((site) => mayUse(info, site))) return false;
  if (entry.url && !isInline(entry.url) && !mayUse(info, entry.url)) return false;
  return info.tabPolicy !== 'own-only' || (entry.tabId !== undefined && ownerOf(entry.tabId) === info.clientId);
}

export function visibleCookie(cookie: { domain: string }): boolean {
  return mayUse(limitedClient(), `https://${cookie.domain.replace(/^\./, '')}/`);
}

// ─── Files browse wrote ─────────────────────────────────────

const NOBODY = '';
const writers = new Map<string, string>();
/** Commands writing a file right now. */
const writing = new Map<string, OutputFile[]>();

function fingerprint(file: string): string {
  try {
    const stat = fs.statSync(file);
    return stat.isFile() ? `${stat.ino}:${stat.size}:${stat.mtimeMs}` : '';
  } catch {
    return '';
  }
}

const fold = (file: string) => (process.platform === 'win32' ? file.toLowerCase() : file);

const realFile = (file: string) => {
  try { return fold(fs.realpathSync.native(file)); } catch { /* not written yet */ }
  try { return fold(path.join(fs.realpathSync.native(path.dirname(file)), path.basename(file))); } catch { return fold(file); }
};

/** The running command is about to write `file` (a resolved path). Until it is done, the file is nobody's. */
export function noteOutput(file: string): void {
  const files = commands.getStore()?.files;
  const real = realFile(file);
  if (!files || files.has(real)) return;
  const others = writing.get(real) ?? [];
  const output = { before: fingerprint(real), writer: writers.get(real), shared: others.length > 0 };
  for (const other of others) other.shared = true;
  writing.set(real, [...others, output]);
  files.set(real, output);
  writers.set(real, NOBODY);
}

/** A file two commands wrote at once stays nobody's: whose it is can't be told. */
function settleOutput(real: string, output: OutputFile, client: string): void {
  const others = (writing.get(real) ?? []).filter((other) => other !== output);
  if (others.length > 0) writing.set(real, others);
  else writing.delete(real);
  if (output.shared) return;
  const after = fingerprint(real);
  if (after && after !== output.before) writers.set(real, client);
  else if (output.writer === undefined) writers.delete(real);
  else writers.set(real, output.writer);
}

const stateDirs = new Set<string>();

/** Where the daemon keeps its logs, saved sessions and own token. */
export function keepStateDirPrivate(dir: string): void {
  stateDirs.add(realFile(path.resolve(dir)));
}

/** Subfolders of a state directory that only the daemon uses: saved sessions, a browser profile, state kept outside a synced project. */
const DAEMON_FOLDERS = new Set(['browse-states', 'browse-state', 'extensions', 'chromium-profile']);

/** Every .gstack folder above `real`: another project's daemon keeps its state there. */
function gstackFoldersAbove(real: string): string[] {
  const found: string[] = [];
  for (let dir = path.dirname(real); dir !== path.dirname(dir); dir = path.dirname(dir)) {
    if (path.basename(dir).toLowerCase() === '.gstack') found.push(dir);
  }
  return found;
}

/** A daemon's own file: directly in a state directory, or in one of the folders it keeps there. A Mac takes these names in any case. */
export function isDaemonFile(file: string): boolean {
  const real = realFile(file);
  return ownFiles.has(real) || [...stateDirs, ...gstackFoldersAbove(real)].some((dir) => {
    if (!isPathWithin(real, dir)) return false;
    const [first, ...rest] = path.relative(dir, real).split(path.sep);
    return rest.length === 0 || DAEMON_FOLDERS.has(first.toLowerCase());
  });
}

const ownFiles = new Set<string>();

/** Files with a key of the daemon in them: nobody else's, whoever wrote there last. */
export function keepFilePrivate(file: string): void {
  ownFiles.add(realFile(path.resolve(file)));
}

const isPaired = (info: Client): info is TokenInfo => Boolean(info && info.clientId !== 'root');

const NOT_YOURS = 'That file belongs to browse or to another of its clients.';

/** The running agent may not write over the daemon's own files, nor put one there. */
export function assertWritableOutput(file: string): void {
  if (isPaired(commands.getStore()?.info ?? null) && isDaemonFile(file)) throw new Error(NOT_YOURS);
}

/**
 * May the running agent read this (resolved) file? The daemon's own files are
 * the owner's alone. An agent limited to certain sites gets nothing else from
 * the state directories either, nor what browse wrote for somebody else.
 */
export function assertReadableOutput(file: string): void {
  const info = commands.getStore()?.info;
  if (!isPaired(info)) return;
  const real = realFile(file);
  if (!ownFiles.has(real)) {
    if (writers.get(real) === info.clientId) return;
    if (!isDaemonFile(real) && (!isLimited(info) || (!writers.has(real) && ![...stateDirs].some((dir) => isPathWithin(real, dir))))) return;
  }
  throw new Error(NOT_YOURS);
}

/** GET /file: not the daemon's own files, and an agent limited to certain sites gets only what its own commands wrote. */
export function mayFetchFile(info: Client, file: string): boolean {
  if (!isPaired(info)) return true;
  const real = realFile(file);
  if (ownFiles.has(real)) return false;
  return writers.get(real) === info.clientId || (!isLimited(info) && !isDaemonFile(real));
}

/** Run one command as `info`; afterwards the files it really changed are its own, or nobody's when it failed. */
export async function runAsClient<R extends { status: number }>(
  info: Client,
  work: (scope: Readonly<CommandScope>) => Promise<R>,
): Promise<R> {
  const scope: CommandScope = { info, files: new Map(), refused: false };
  let ok = false;
  try {
    const result = await commands.run(scope, () => work(scope));
    ok = result.status === 200;
    return result;
  } finally {
    for (const [file, output] of scope.files) settleOutput(file, output, ok ? info?.clientId ?? 'root' : NOBODY);
  }
}
