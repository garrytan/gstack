import type { Page } from 'playwright';
import {
  CookieImportError, assertCookieDatabase, cookieDomainMatches, importCookies, importCookiesViaCdp,
  listDomains, listProfiles, normalizeCookieDomain, resolveBrowserInfo, withCookieReadRetry,
  type ProfileEntry,
} from './cookie-import-browser';
import { clearCookieTargetStorage, validateCookieAuthOptions, validateCookieStorageSupport, verifyCookieAuthentication, type CookieAuthVerificationOptions } from './cookie-auth-verification';

export interface CookieImportTarget {
  page: Page;
  url: string;
}

export interface CookieImportOptions {
  browser: string;
  domains?: string[];
  profile?: string;
  all?: boolean;
  clearStorage?: boolean;
  verifyAuth?: boolean;
}

const activeImports = new WeakSet<object>();

export function parseCookieImportArgs(args: string[]): CookieImportOptions {
  const options: CookieImportOptions = { browser: 'comet' };
  let browserSet = false;
  const seen = new Set<string>();
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (!arg.startsWith('--')) {
      if (browserSet) throw new CookieImportError('Specify only one source browser.', 'bad_request');
      options.browser = arg;
      browserSet = true;
      continue;
    }
    if (seen.has(arg)) throw new CookieImportError('Duplicate cookie-import option.', 'bad_request');
    seen.add(arg);
    if (arg === '--domain' || arg === '--profile') {
      const value = args[++i];
      if (!value || value.startsWith('--')) throw new CookieImportError('Cookie-import option requires a value.', 'bad_request');
      if (arg === '--domain') options.domains = [normalizeCookieDomain(value)];
      else options.profile = value;
    } else if (arg === '--all') options.all = true;
    else if (arg === '--clear-storage') options.clearStorage = true;
    else if (arg === '--verify-auth') options.verifyAuth = true;
    else throw new CookieImportError('Unknown cookie-import option.', 'bad_request');
  }
  if (options.all && options.domains) throw new CookieImportError('Choose --domain or --all, not both.', 'bad_request');
  if (options.all && options.clearStorage) throw new CookieImportError('Storage reset requires a single target origin; --all is not supported.', 'bad_request');
  return options;
}

export async function getCookieProfiles(browser: string, domains: string[] = [], hostname?: string) {
  const profiles: Array<ProfileEntry & { matches?: boolean; unavailable?: boolean }> = listProfiles(browser);
  if (domains.length || hostname) {
    const selected = domains.map(normalizeCookieDomain);
    let index = 0;
    const check = async () => {
      while (index < profiles.length) {
        const profile = profiles[index++];
        try {
          const result = await withCookieReadRetry(() => listDomains(browser, profile.name));
          profile.matches = result.domains.some(entry => selected.length
            ? selected.includes(normalizeCookieDomain(entry.domain))
            : cookieDomainMatches(hostname!, entry.domain));
        } catch (err) {
          if (err instanceof CookieImportError && err.code === 'sqlite_unavailable') throw err;
          profile.unavailable = true;
        }
      }
    };
    await Promise.all([check(), check()]);
  }
  const matching = profiles.filter(profile => profile.matches === true);
  const recommendedProfile = !profiles.some(profile => profile.unavailable) && matching.length === 1
    ? matching[0].name : profiles.length === 1 && profiles[0].matches !== false && !profiles[0].unavailable ? profiles[0].name : undefined;
  return { profiles, recommendedProfile };
}

type ProfileSuggestion = Array<ProfileEntry & { matches?: boolean; unavailable?: boolean }>;

function profileSelectionError(browser: string, profiles: ProfileSuggestion, domains: string[]): CookieImportError {
  const { name, aliases } = resolveBrowserInfo(browser);
  if (!profiles.length) {
    assertCookieDatabase(browser, 'Default');
    return new CookieImportError(`${name} profiles changed while selecting. Retry with --profile "<dir>", or run \`$B cookie-import-browser ${aliases[0]}\` to choose in the picker.`, 'profile_required');
  }
  const retry = `Retry with --profile "<dir>", or run \`$B cookie-import-browser ${aliases[0]}\` to choose in the picker.`;
  const list = (entries: ProfileSuggestion) => entries.map(entry => entry.name).join(', ');
  const unreadable = profiles.filter(entry => entry.unavailable);
  const matching = profiles.filter(entry => entry.matches === true);
  const scope = domains.join(', ');
  if (unreadable.length) {
    const found = matching.length ? ` Profiles with cookies for ${scope}: ${list(matching)}.` : '';
    return new CookieImportError(`${name} profiles ${list(unreadable)} could not be read (the browser may be locking them). Close ${name} and retry, or pass --profile.${found}`, 'profile_required');
  }
  if (!domains.length) return new CookieImportError(`${name} has several profiles: ${list(profiles)}. ${retry}`, 'profile_required');
  if (matching.length > 1) return new CookieImportError(`${name} has several profiles with cookies for ${scope}: ${list(matching)}. ${retry}`, 'profile_required');
  return new CookieImportError(`No ${name} profile has cookies for ${scope}. Check the domain and that you are signed in to it in ${name}.`, 'profile_required');
}

function appBoundMessage(browser: string, result: { count: number; failureReasons?: Record<string, number> }): string {
  const { name } = resolveBrowserInfo(browser);
  const recovery = 'Sign in manually: run `$B handoff`, sign in to the intended account in the window that opens, then run `$B resume` (needs a display). See BROWSER.md, Platform limits.';
  if (result.count) return `Some ${name} cookies use App-Bound Encryption and were skipped, so the session may not be restored. Check with \`$B reload\` (or --verify-auth); if you are signed out, run \`$B handoff\`, sign in, then \`$B resume\`.`;
  if (result.failureReasons?.decryption_failed) return `${name} cookies could not be imported: some use App-Bound Encryption and others could not be decrypted. ${recovery}`;
  return `Some selected ${name} cookies use App-Bound Encryption, which gstack cannot decrypt for this browser. ${recovery}`;
}

function noTargetPageError(domain?: string): CookieImportError {
  if (domain) {
    try {
      const host = normalizeCookieDomain(domain);
      return new CookieImportError(
        `No HTTP(S) page is open. Open the target site first (goto https://${host}), then retry.`,
        'no_target_page',
      );
    } catch {}
  }
  return new CookieImportError(
    'No HTTP(S) page is open. Open the target site first, then retry.',
    'no_target_page',
  );
}

export function validateCookieTarget(target: CookieImportTarget, domain?: string): URL {
  let currentUrl: string;
  try {
    if (target.page.isClosed()) throw new Error();
    currentUrl = target.page.url();
  } catch {
    throw new CookieImportError('The captured HTTP(S) target has changed or is unavailable. Reopen the picker on the intended page.', 'target_changed');
  }
  if (typeof target.url !== 'string' || currentUrl !== target.url) {
    throw new CookieImportError('The captured HTTP(S) target has changed or is unavailable. Reopen the picker on the intended page.', 'target_changed');
  }
  let url: URL;
  try {
    url = new URL(target.url);
  } catch {
    throw noTargetPageError(domain);
  }
  if (!['http:', 'https:'].includes(url.protocol)) {
    throw noTargetPageError(domain);
  }
  return url;
}

export async function runCookieImport(
  options: CookieImportOptions,
  target: CookieImportTarget,
  trackDomains: (domains: string[]) => void,
  authOptions: CookieAuthVerificationOptions = {},
) {
  for (const value of [options.all, options.clearStorage, options.verifyAuth]) {
    if (value !== undefined && typeof value !== 'boolean') throw new CookieImportError('Cookie import options must be booleans.', 'bad_request');
  }
  if (typeof options.browser !== 'string' || !options.browser.trim()) throw new CookieImportError('Select a source browser.', 'bad_request');
  if (options.profile !== undefined && (typeof options.profile !== 'string' || !options.profile)) throw new CookieImportError('Invalid source profile.', 'bad_request');
  if (options.all && options.domains || options.all && options.clearStorage) throw new CookieImportError('All-domain import cannot be combined with a scoped domain or storage reset.', 'bad_request');
  if (!options.all && (!Array.isArray(options.domains) || !options.domains.length)) throw new CookieImportError('Select at least one cookie domain.', 'bad_request');
  const selected = options.domains?.map(normalizeCookieDomain) ?? [];
  const needsTarget = options.clearStorage || options.verifyAuth;
  const targetUrl = needsTarget ? validateCookieTarget(target, selected.length === 1 ? selected[0] : undefined) : undefined;
  if (options.clearStorage) validateCookieStorageSupport(target.page);
  if (options.verifyAuth) validateCookieAuthOptions(authOptions);
  if (targetUrl && selected.length && !selected.some(domain => cookieDomainMatches(targetUrl.hostname, '.' + domain))) {
    throw new CookieImportError('The selected cookies do not match the captured target origin.', 'target_mismatch');
  }
  const context = target.page.context();
  if (target.page.isClosed()) throw new CookieImportError('The captured target is closed.', 'target_closed');
  if (activeImports.has(context)) throw new CookieImportError('Another cookie import is still running. Wait before retrying.', 'import_busy', 'retry');
  activeImports.add(context);
  try {
    let profile = options.profile;
    if (!profile) {
      const suggestion = await getCookieProfiles(options.browser, selected);
      profile = suggestion.recommendedProfile;
      if (!profile) throw profileSelectionError(options.browser, suggestion.profiles, selected);
    }
    const domains = options.all
      ? (await withCookieReadRetry(() => listDomains(options.browser, profile!))).domains.map(entry => entry.domain)
      : selected;
    let result = await withCookieReadRetry(() => importCookies(options.browser, domains, profile));
    const appBound = process.platform === 'win32' && result.failureReasons?.unsupported_encryption && !resolveBrowserInfo(options.browser).windowsNative
      ? appBoundMessage(options.browser, result) : undefined;
    if (!appBound && result.count === 0 && result.failureReasons?.unsupported_encryption && process.platform === 'win32') {
      const failed = result.failed;
      result = await importCookiesViaCdp(options.browser, domains, profile);
      result.failed = Math.max(result.failed, failed - result.count);
      if (result.failed) result.failureReasons = { native_unrecovered: result.failed };
    }
    const receipt = {
      browser: options.browser,
      profile,
      imported: 0,
      failed: result.failed,
      domainCounts: {} as Record<string, number>,
      failureReasons: result.failureReasons ?? {},
      outcome: (result.failed ? 'failed' : 'empty') as 'empty' | 'imported' | 'partial' | 'failed',
      reset: 'not_requested' as 'not_requested' | 'cleared' | 'failed',
      verification: { verified: false, reason: 'not_requested' } as { verified: boolean; reason: string; status?: number },
      message: appBound ?? (result.failed ? 'No cookies imported; cookies could not be decrypted.' : 'No matching cookies found.'),
    };
    if (!result.count) {
      if (options.verifyAuth) receipt.verification.reason = 'no_cookies_imported';
      return receipt;
    }
    if (targetUrl && !result.cookies.some(cookie => cookieDomainMatches(targetUrl.hostname, cookie.domain))) {
      throw new CookieImportError('No imported cookies apply to the captured target origin.', 'target_mismatch');
    }
    if (target.page.isClosed()) throw new CookieImportError('The captured target is closed.', 'target_closed');
    if (needsTarget) validateCookieTarget(target);
    if (options.clearStorage) {
      try {
        await clearCookieTargetStorage(target.page, targetUrl!.origin);
        receipt.reset = 'cleared';
      } catch {
        receipt.outcome = 'failed';
        receipt.reset = 'failed';
        receipt.message = 'Storage reset did not complete; storage may be partially cleared. No new cookies were applied.';
        receipt.verification.reason = 'reset_failed';
        return receipt;
      }
    }
    const appliedDomains = [...new Set(result.cookies.map(cookie => cookie.domain))];
    try {
      await context.addCookies(result.cookies);
    } catch {
      trackDomains(appliedDomains);
      receipt.outcome = 'failed';
      receipt.message = 'Cookie application failed; the browser may contain a partial import. Authentication was not verified.';
      receipt.verification.reason = 'application_failed';
      return receipt;
    }
    trackDomains(appliedDomains);
    receipt.imported = result.count;
    receipt.domainCounts = result.domainCounts;
    receipt.outcome = result.failed ? 'partial' : 'imported';
    receipt.message = appBound ?? (result.failed ? 'Some cookies could not be decrypted.' : 'Cookie copy complete.');
    if (options.verifyAuth) {
      try {
        validateCookieTarget(target);
        receipt.verification = await verifyCookieAuthentication(target.page, authOptions, targetUrl!.origin);
      } catch {
        receipt.verification = { verified: false, reason: 'target_changed' };
      }
    }
    return receipt;
  } finally {
    activeImports.delete(context);
  }
}

export function formatCookieImportResult(result: Awaited<ReturnType<typeof runCookieImport>>): string {
  const reasons = Object.entries(result.failureReasons).sort(([a], [b]) => a.localeCompare(b)).map(([key, count]) => `${key}=${count}`);
  const reasonText = reasons.length ? ` Failure reasons: ${reasons.join(', ')}.` : '';
  return `Imported ${result.imported} cookies from ${result.browser} (profile: ${result.profile}); ${result.failed} failed to decrypt. ${result.message}${reasonText} Storage reset: ${result.reset}. Authentication: ${result.verification.reason}.`;
}
