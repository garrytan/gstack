import type { RepoVisibility } from './types';
import ratesData from './rates.json';

export type RunnerProvider = 'github' | 'ubicloud' | 'self-hosted' | 'custom';
export type RunnerTier = 'standard' | 'larger' | 'premium' | 'unknown';
export type GithubPlanTier = 'free' | 'pro' | 'team' | 'enterprise_cloud';
export type MarginalBillingBasis = 'public_free' | 'within_allowance' | 'partial_overage' | 'overage' | 'zero_usage' | 'unknown';

export interface RunnerRateEntry {
  provider: RunnerProvider;
  tier: RunnerTier;
  vcpus: number;
  rate_per_min_usd: number;
  free_on_public: boolean;
  effective_from?: string;
}

export interface GithubStandardPatternRates {
  linux_slim: number;
  linux_x64: number;
  linux_arm: number;
  windows_x64: number;
  windows_arm: number;
  macos: number;
}

export interface PatternRates {
  github_linux_x64?: Record<string, number>;
  github_linux_arm?: Record<string, number>;
  github_win_x64?: Record<string, number>;
  github_win_arm?: Record<string, number>;
  github_macos_larger?: Record<string, number>;
  github_standard?: GithubStandardPatternRates;
  ubicloud_standard_per_vcpu?: number;
  ubicloud_premium_per_vcpu?: number;
}

export interface HistoricalRateSchedule {
  provider: RunnerProvider;
  effective_from: string | null;
  effective_to: string | null;
  note: string;
  source: string;
  included_allowances_usd_per_month?: Record<string, number>;
  runners: Record<string, number>;
  pattern_rates: PatternRates;
}

export interface RunnerClassification {
  label: string;
  provider: RunnerProvider;
  tier: RunnerTier;
  vcpus: number | null;
  ratePerMinUsd: number | null;
  rateEffectiveFrom: string | null;
  rateEffectiveTo: string | null;
  isPaidOnPublic: boolean;
  isPremium: boolean;
  isFreeOnPublic: boolean;
  isKnown: boolean;
}

export interface RunnerUsageItem {
  repo: string;
  visibility: RepoVisibility;
  label: string;
  minutes: number;
  date?: string;
}

export interface AccountMarginalCostOptions {
  /** Monthly included compute credit/allowance in USD, applied ONCE per provider per billing month across the account. */
  includedAllowanceUsdByProvider?: Partial<Record<RunnerProvider, number>>;
  /** Optional GitHub plan tier whose published monthly included allowance populates the GitHub pool when not explicitly set. */
  githubPlan?: GithubPlanTier;
  customRates?: Record<string, number>;
  /** GitHub rounds partial minutes up to whole minutes by default. */
  roundGithubMinutes?: boolean;
  /** Whether GitHub larger runners may draw from the billing-account included compute allowance (defaults to true on Team / Enterprise Cloud). */
  allowGithubLargerOnAllowance?: boolean;
}

export interface RunnerUsageCostBreakdown {
  repo: string;
  visibility: RepoVisibility;
  label: string;
  provider: RunnerProvider;
  tier: RunnerTier;
  date: string | null;
  rawMinutes: number;
  billedMinutes: number;
  publishedRatePerMinUsd: number | null;
  publishedListUsd: number | null;
  allowanceConsumedUsd: number;
  marginalBilledUsd: number | null;
  marginalRatePerMinUsd: number | null;
  billingBasis: MarginalBillingBasis;
  rateEffectiveFrom: string | null;
  rateEffectiveTo: string | null;
}

export interface RepoMarginalCostSummary {
  repo: string;
  visibility: RepoVisibility;
  billedMinutes: number;
  unpricedMinutes: number;
  unknownItemCount: number;
  publishedListUsd: number;
  allowanceConsumedUsd: number;
  marginalBilledUsd: number;
}

export interface AccountMarginalCostResult {
  items: RunnerUsageCostBreakdown[];
  byRepo: Record<string, RepoMarginalCostSummary>;
  totals: {
    billedMinutes: number;
    unpricedMinutes: number;
    unknownItemCount: number;
    publishedListUsd: number;
    allowanceConsumedUsd: number;
    marginalBilledUsd: number;
    remainingAllowanceUsdByProvider: Partial<Record<RunnerProvider, number>>;
    remainingAllowanceUsdByMonth: Record<string, Partial<Record<RunnerProvider, number>>>;
  };
}

interface RatesTable {
  schema_version: number;
  rates_as_of: string;
  sources?: Record<string, string>;
  included_allowances_usd_per_month?: Record<string, number>;
  provider_effective_from?: Partial<Record<RunnerProvider, string>>;
  pattern_rates: Required<PatternRates>;
  runners: Record<string, RunnerRateEntry>;
  history?: HistoricalRateSchedule[];
}

const RATES = ratesData as unknown as RatesTable;
export const RATES_AS_OF: string = RATES.rates_as_of;
export const RATE_HISTORY: readonly HistoricalRateSchedule[] = Object.freeze([...(RATES.history ?? [])]);
export const INCLUDED_ALLOWANCES_USD_PER_MONTH: Readonly<Record<string, number>> = Object.freeze({
  ...(RATES.included_allowances_usd_per_month ?? {}),
});

const MIN_YEAR = 1000;
const MAX_YEAR = 9999;
const MAX_RUNNER_VCPUS = 1024;
const VALID_GITHUB_PLANS = new Set<string>(['free', 'pro', 'team', 'enterprise_cloud']);
const VALID_PROVIDERS = new Set<string>(['github', 'ubicloud', 'self-hosted', 'custom']);
const ISO_DATE_ONLY_RE = /^(\d{4})-(\d{2})-(\d{2})(?:\s+(?:UTC|GMT))?$/i;
const ISO_TIMESTAMP_RE = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{1,2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(?:\s*(Z|UTC|GMT|[+-]\d{2}(?::?\d{2})?(?:\s+(?:UTC|GMT))?))?$/i;
const ZERO_OFFSET_UTC_RE = /^[+-]00(?::?00)?(?:\s+(?:UTC|GMT))?$/i;
const STRICT_NUMERIC_OFFSET_RE = /^([+-])(\d{2})(?::?(\d{2}))?$/;

function isValidCalendarDate(y: number, m: number, d: number): boolean {
  if (!Number.isInteger(y) || !Number.isInteger(m) || !Number.isInteger(d)) return false;
  if (y < MIN_YEAR || y > MAX_YEAR || m < 1 || m > 12 || d < 1 || d > 31) return false;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

function parseUtcOffsetMinutes(tz?: string): number | null {
  if (tz === undefined || tz === '') return 0;
  const trimmed = tz.trim();
  if (!trimmed) return 0;
  const upper = trimmed.toUpperCase();
  if (upper === 'Z' || upper === 'UTC' || upper === 'GMT' || ZERO_OFFSET_UTC_RE.test(trimmed)) return 0;
  const m = trimmed.match(STRICT_NUMERIC_OFFSET_RE);
  if (!m) return null;
  const sign = m[1] === '-' ? -1 : 1;
  const offH = Number.parseInt(m[2]!, 10);
  const offM = m[3] ? Number.parseInt(m[3], 10) : 0;
  if (offH > 23 || offM > 59) return null;
  return sign * (offH * 60 + offM);
}

/** Validate calendar components and optional timezone offset, returning a 4-digit UTC YYYY-MM-DD date or null. */
export function resolveUtcCalendarDay(
  y: number,
  mo: number,
  d: number,
  hh = 0,
  mm = 0,
  ss = 0,
  tz?: string,
): string | null {
  if (
    !isValidCalendarDate(y, mo, d)
    || !Number.isInteger(hh) || !Number.isInteger(mm) || !Number.isInteger(ss)
    || hh < 0 || hh > 23 || mm < 0 || mm > 59 || ss < 0 || ss > 59
  ) return null;
  const offsetMin = parseUtcOffsetMinutes(tz);
  if (offsetMin === null) return null;
  const utcMs = Date.UTC(y, mo - 1, d, hh, mm, ss) - offsetMin * 60_000;
  if (!Number.isFinite(utcMs)) return null;
  const dt = new Date(utcMs);
  const resolvedY = dt.getUTCFullYear();
  if (resolvedY < MIN_YEAR || resolvedY > MAX_YEAR) return null;
  return dt.toISOString().slice(0, 10);
}

function parseStrictUtcIsoDay(trimmed: string): string | null {
  const dayMatch = trimmed.match(ISO_DATE_ONLY_RE);
  if (dayMatch) {
    return resolveUtcCalendarDay(
      Number.parseInt(dayMatch[1]!, 10),
      Number.parseInt(dayMatch[2]!, 10),
      Number.parseInt(dayMatch[3]!, 10),
    );
  }
  const tsMatch = trimmed.match(ISO_TIMESTAMP_RE);
  if (!tsMatch) return null;
  return resolveUtcCalendarDay(
    Number.parseInt(tsMatch[1]!, 10),
    Number.parseInt(tsMatch[2]!, 10),
    Number.parseInt(tsMatch[3]!, 10),
    Number.parseInt(tsMatch[4]!, 10),
    Number.parseInt(tsMatch[5]!, 10),
    tsMatch[6] ? Number.parseInt(tsMatch[6], 10) : 0,
    tsMatch[8],
  );
}

function parseBoundedVcpus(raw: string): number | null {
  const n = Number.parseInt(raw, 10);
  return Number.isSafeInteger(n) && n >= 1 && n <= MAX_RUNNER_VCPUS ? n : null;
}

/** Look up an own property on a plain record, blocking Object.prototype keys like toString/__proto__/constructor. */
export function lookupOwnRecord<T>(map: Record<string, T> | undefined, key: string): T | undefined {
  if (!map || !Object.hasOwn(map, key)) return undefined;
  return map[key];
}

/** Resolve a validated own custom rate for a runner label (checks exact key, then normalized lowercase key). */
export function resolveCustomRate(
  customRates: Record<string, number> | undefined,
  label: string,
  norm: string,
): number | undefined {
  if (!customRates) return undefined;
  const raw = Object.hasOwn(customRates, label)
    ? customRates[label]
    : Object.hasOwn(customRates, norm)
      ? customRates[norm]
      : undefined;
  if (raw === undefined) return undefined;
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0) {
    throw new RangeError(`Invalid custom rate for "${label}": expected a non-negative finite number.`);
  }
  return raw;
}

/** Extract a strict UTC YYYY-MM-DD date from an ISO date/timestamp; returns null when omitted, throws RangeError if invalid. */
export function normalizeAsOfDate(asOfDate?: string): string | null {
  if (asOfDate === undefined) return null;
  const trimmed = asOfDate.trim();
  if (!trimmed) return null;
  const parsed = parseStrictUtcIsoDay(trimmed);
  if (!parsed) {
    throw new RangeError(`Invalid asOfDate "${asOfDate}": expected YYYY-MM-DD or ISO-8601 UTC timestamp.`);
  }
  return parsed;
}

/** Leniently extract UTC YYYY-MM-DD from an external timestamp, returning undefined if absent or unparseable. */
export function safeExtractIsoDate(raw?: string | null): string | undefined {
  if (!raw) return undefined;
  return parseStrictUtcIsoDay(raw.trim()) ?? undefined;
}

function findHistoricalSchedule(provider: RunnerProvider, asOfDay: string | null): HistoricalRateSchedule | null {
  if (!asOfDay) return null;
  for (const entry of RATE_HISTORY) {
    if (entry.provider !== provider) continue;
    const afterStart = entry.effective_from === null || asOfDay >= entry.effective_from;
    const beforeEnd = entry.effective_to === null || asOfDay <= entry.effective_to;
    if (afterStart && beforeEnd) return entry;
  }
  return null;
}

function providerCurrentEffectiveFrom(provider: RunnerProvider): string | null {
  return RATES.provider_effective_from?.[provider] ?? null;
}

function inferGithubLargerRate(norm: string, vcpus: number, patterns: PatternRates): number | null {
  const isWin = norm.startsWith('windows');
  const isArm = /-arm(?:\b|-)/.test(norm);
  const table = isWin
    ? (isArm ? (patterns.github_win_arm ?? RATES.pattern_rates.github_win_arm) : (patterns.github_win_x64 ?? RATES.pattern_rates.github_win_x64))
    : (isArm ? (patterns.github_linux_arm ?? RATES.pattern_rates.github_linux_arm) : (patterns.github_linux_x64 ?? RATES.pattern_rates.github_linux_x64));
  const rate = lookupOwnRecord(table, String(vcpus));
  return typeof rate === 'number' && Number.isFinite(rate) ? rate : null;
}

function effectiveWindow(provider: RunnerProvider, hist: HistoricalRateSchedule | null, hasRate: boolean): { rateEffectiveFrom: string | null; rateEffectiveTo: string | null } {
  if (!hasRate) return { rateEffectiveFrom: null, rateEffectiveTo: null };
  return {
    rateEffectiveFrom: hist ? hist.effective_from : providerCurrentEffectiveFrom(provider),
    rateEffectiveTo: hist ? hist.effective_to : null,
  };
}

function inferUbicloudPattern(norm: string, asOfDay: string | null): RunnerClassification | null {
  if (/^ubicloud(?:-arm)?(?:-ubuntu-\d+(?:\.\d+)?)?$/.test(norm)) {
    const hist = findHistoricalSchedule('ubicloud', asOfDay);
    const perVcpu = hist?.pattern_rates.ubicloud_standard_per_vcpu ?? RATES.pattern_rates.ubicloud_standard_per_vcpu;
    return {
      label: norm, provider: 'ubicloud', tier: 'standard', vcpus: 2,
      ratePerMinUsd: Number((2 * perVcpu).toFixed(5)), ...effectiveWindow('ubicloud', hist, true),
      isPaidOnPublic: true, isPremium: false, isFreeOnPublic: false, isKnown: true,
    };
  }
  const ubiMatch = norm.match(/^ubicloud-(standard|premium)-(\d+)(?:[-_][a-z0-9]+(?:[._-][a-z0-9]+)*)?$/);
  if (!ubiMatch) return null;
  const vcpus = parseBoundedVcpus(ubiMatch[2]!);
  if (vcpus === null) return null;
  const tier = ubiMatch[1] as 'standard' | 'premium';
  const hist = findHistoricalSchedule('ubicloud', asOfDay);
  const basePerCore = tier === 'premium'
    ? (hist?.pattern_rates.ubicloud_premium_per_vcpu ?? RATES.pattern_rates.ubicloud_premium_per_vcpu)
    : (hist?.pattern_rates.ubicloud_standard_per_vcpu ?? RATES.pattern_rates.ubicloud_standard_per_vcpu);
  return {
    label: norm, provider: 'ubicloud', tier, vcpus,
    ratePerMinUsd: Number((vcpus * basePerCore).toFixed(5)), ...effectiveWindow('ubicloud', hist, true),
    isPaidOnPublic: true, isPremium: tier === 'premium', isFreeOnPublic: false, isKnown: true,
  };
}

function inferGithubPattern(norm: string, asOfDay: string | null): RunnerClassification | null {
  const ghLargerMatch = norm.match(/^(?:ubuntu|windows)-[\w.-]+-(\d+)-cores(?:-arm)?$/);
  if (ghLargerMatch) {
    const vcpus = parseBoundedVcpus(ghLargerMatch[1]!);
    if (vcpus === null) return null;
    const hist = findHistoricalSchedule('github', asOfDay);
    const rate = inferGithubLargerRate(norm, vcpus, hist?.pattern_rates ?? RATES.pattern_rates);
    return {
      label: norm, provider: 'github', tier: 'larger', vcpus, ratePerMinUsd: rate,
      ...effectiveWindow('github', hist, rate !== null),
      isPaidOnPublic: true, isPremium: false, isFreeOnPublic: false, isKnown: true,
    };
  }
  const macLargerMatch = norm.match(/^macos-(?:latest|\d+(?:\.\d+)?)-(large|xlarge)$/);
  if (macLargerMatch) {
    const size = macLargerMatch[1] as 'large' | 'xlarge';
    const hist = findHistoricalSchedule('github', asOfDay);
    const rawRate = lookupOwnRecord(hist?.pattern_rates.github_macos_larger ?? RATES.pattern_rates.github_macos_larger, size);
    const rate = typeof rawRate === 'number' && Number.isFinite(rawRate) ? rawRate : null;
    return {
      label: norm, provider: 'github', tier: 'larger', vcpus: size === 'large' ? 12 : 5, ratePerMinUsd: rate,
      ...effectiveWindow('github', hist, rate !== null),
      isPaidOnPublic: true, isPremium: false, isFreeOnPublic: false, isKnown: true,
    };
  }
  if (/^(?:(?:ubuntu|windows)-(?:latest|\d+(?:\.\d+)?)(?:-arm)?|macos-(?:latest|\d+(?:\.\d+)?)(?:-(?:arm|intel))?)$/.test(norm)) {
    const hist = findHistoricalSchedule('github', asOfDay);
    const std = hist?.pattern_rates.github_standard ?? RATES.pattern_rates.github_standard;
    const isMac = norm.startsWith('macos');
    const isWin = norm.startsWith('windows');
    const isArm = norm.endsWith('-arm');
    const rate = isMac ? std.macos : isWin ? (isArm ? std.windows_arm : std.windows_x64) : (isArm ? std.linux_arm : std.linux_x64);
    return {
      label: norm, provider: 'github', tier: 'standard', vcpus: isMac ? (norm.endsWith('-intel') ? 4 : 3) : 4,
      ratePerMinUsd: rate, ...effectiveWindow('github', hist, true),
      isPaidOnPublic: false, isPremium: false, isFreeOnPublic: true, isKnown: true,
    };
  }
  return null;
}

function inferFromPattern(norm: string, asOfDay: string | null): RunnerClassification | null {
  if (norm.startsWith('ubicloud')) {
    const ubi = inferUbicloudPattern(norm, asOfDay);
    if (ubi) return ubi;
    if (/^ubicloud-(?:standard|premium)-\d+/.test(norm)) return null;
  }
  const gh = inferGithubPattern(norm, asOfDay);
  if (gh) return gh;
  if (/^(?:ubuntu|windows)-[\w.-]+-\d+-cores(?:-arm)?$/.test(norm)) return null;

  if (/(?:^|[-_])premium(?:[-_]|$)/.test(norm)) {
    const vcpuMatch = norm.match(/(?:^|[-_])(\d+)(?:v?cpu|cores?)?(?:$|[-_])/);
    const vcpus = vcpuMatch ? parseBoundedVcpus(vcpuMatch[1]!) : null;
    return {
      label: norm, provider: 'custom', tier: 'premium', vcpus, ratePerMinUsd: null,
      rateEffectiveFrom: null, rateEffectiveTo: null,
      isPaidOnPublic: true, isPremium: true, isFreeOnPublic: false, isKnown: false,
    };
  }
  if (norm === 'self-hosted' || norm.startsWith('self-hosted')) {
    return {
      label: norm, provider: 'self-hosted', tier: 'unknown', vcpus: null, ratePerMinUsd: null,
      rateEffectiveFrom: null, rateEffectiveTo: null,
      isPaidOnPublic: true, isPremium: false, isFreeOnPublic: false, isKnown: true,
    };
  }
  const genericVcpu = norm.match(/(?:^|[-_])(\d+)[-_]?(?:v?cpus?|cores?)(?:$|[-_])/);
  if (genericVcpu) {
    const vcpus = parseBoundedVcpus(genericVcpu[1]!);
    if (vcpus === null) return null;
    return {
      label: norm, provider: 'custom', tier: vcpus >= 8 ? 'larger' : 'unknown', vcpus, ratePerMinUsd: null,
      rateEffectiveFrom: null, rateEffectiveTo: null,
      isPaidOnPublic: true, isPremium: false, isFreeOnPublic: false, isKnown: false,
    };
  }
  return null;
}

/**
 * Classify a GitHub Actions runner label against rates.json, dated historical
 * rate schedules, config overrides, and naming patterns.
 *
 * Returns the published runner list price (or config override) effective on
 * `asOfDate` (defaulting to current published rates). Standard GitHub-hosted
 * SKUs are marked `isFreeOnPublic: true` while preserving their published
 * overage list rate; larger GitHub runners and third-party runners stay paid
 * on public repos.
 */
export function classifyRunnerLabel(
  label: string,
  customRates?: Record<string, number>,
  asOfDate?: string,
): RunnerClassification {
  const norm = label.trim().toLowerCase();
  const asOfDay = normalizeAsOfDate(asOfDate);
  const customRate = resolveCustomRate(customRates, label, norm);
  const exact = lookupOwnRecord(RATES.runners, norm);
  if (exact) {
    const hist = customRate === undefined ? findHistoricalSchedule(exact.provider, asOfDay) : null;
    const histRate = hist ? lookupOwnRecord(hist.runners, norm) : undefined;
    const effectiveRate = customRate ?? histRate ?? exact.rate_per_min_usd;
    const rateEffectiveFrom = customRate !== undefined
      ? null
      : histRate !== undefined && hist
        ? hist.effective_from
        : (exact.effective_from ?? providerCurrentEffectiveFrom(exact.provider));
    const rateEffectiveTo = customRate !== undefined
      ? null
      : histRate !== undefined && hist
        ? hist.effective_to
        : null;
    return {
      label,
      provider: exact.provider,
      tier: exact.tier,
      vcpus: exact.vcpus,
      ratePerMinUsd: effectiveRate,
      rateEffectiveFrom,
      rateEffectiveTo,
      isPaidOnPublic: !exact.free_on_public,
      isPremium: exact.tier === 'premium',
      isFreeOnPublic: exact.free_on_public,
      isKnown: true,
    };
  }

  const inferred = inferFromPattern(norm, asOfDay);
  if (inferred) {
    return {
      ...inferred,
      label,
      ratePerMinUsd: customRate ?? inferred.ratePerMinUsd,
      rateEffectiveFrom: customRate !== undefined ? null : inferred.rateEffectiveFrom,
      rateEffectiveTo: customRate !== undefined ? null : inferred.rateEffectiveTo,
    };
  }

  return {
    label,
    provider: 'custom',
    tier: 'unknown',
    vcpus: null,
    ratePerMinUsd: customRate ?? null,
    rateEffectiveFrom: null,
    rateEffectiveTo: null,
    isPaidOnPublic: customRate !== undefined ? customRate > 0 : true,
    isPremium: false,
    isFreeOnPublic: false,
    isKnown: customRate !== undefined,
  };
}

function roundUsd6(n: number): number {
  return Number(n.toFixed(6));
}

function validateAccountOptions(opts: AccountMarginalCostOptions): void {
  if (opts.githubPlan !== undefined) {
    if (typeof opts.githubPlan !== 'string' || !VALID_GITHUB_PLANS.has(opts.githubPlan)) {
      throw new RangeError(`Unknown githubPlan "${String(opts.githubPlan)}": expected free, pro, team, or enterprise_cloud.`);
    }
  }
  if (opts.includedAllowanceUsdByProvider) {
    for (const [provider, amount] of Object.entries(opts.includedAllowanceUsdByProvider)) {
      if (!VALID_PROVIDERS.has(provider)) {
        throw new RangeError(`Unknown runner provider "${provider}" in includedAllowanceUsdByProvider.`);
      }
      if (amount === undefined) continue;
      if (typeof amount !== 'number' || !Number.isFinite(amount) || amount < 0) {
        throw new RangeError(`Included allowance for provider "${provider}" must be a non-negative finite number.`);
      }
    }
  }
  if (opts.customRates) {
    for (const [label, rate] of Object.entries(opts.customRates)) {
      if (rate === undefined) continue;
      if (typeof rate !== 'number' || !Number.isFinite(rate) || rate < 0) {
        throw new RangeError(`Invalid custom rate for "${label}": expected a non-negative finite number.`);
      }
    }
  }
}

function resolveGithubPlanAllowanceUsd(plan: GithubPlanTier, asOfDay: string | null): number {
  const planKey = `github_${plan}`;
  const hist = findHistoricalSchedule('github', asOfDay);
  const histUsd = hist ? lookupOwnRecord(hist.included_allowances_usd_per_month, planKey) : undefined;
  if (typeof histUsd === 'number' && Number.isFinite(histUsd) && histUsd >= 0) {
    return histUsd;
  }
  const currentUsd = lookupOwnRecord(INCLUDED_ALLOWANCES_USD_PER_MONTH as Record<string, number>, planKey) ?? 0;
  if (!hist) return currentUsd;
  const currentLinux = RATES.pattern_rates.github_standard.linux_x64;
  const histLinux = hist.pattern_rates.github_standard?.linux_x64;
  if (typeof histLinux === 'number' && Number.isFinite(histLinux) && currentLinux > 0) {
    return roundUsd6(currentUsd * (histLinux / currentLinux));
  }
  return currentUsd;
}

function resolveConfiguredAllowances(
  opts: AccountMarginalCostOptions,
  asOfDay: string | null,
): Map<RunnerProvider, number> {
  validateAccountOptions(opts);
  const base = new Map<RunnerProvider, number>();
  if (opts.githubPlan) {
    base.set('github', resolveGithubPlanAllowanceUsd(opts.githubPlan, asOfDay));
  }
  if (!opts.includedAllowanceUsdByProvider) return base;
  for (const [provider, amount] of Object.entries(opts.includedAllowanceUsdByProvider) as Array<[RunnerProvider, number | undefined]>) {
    if (amount === undefined) continue;
    base.set(provider, amount);
  }
  return base;
}

function isAllowanceEligible(
  cls: RunnerClassification,
  visibility: RepoVisibility,
  allowGithubLargerOnAllowance: boolean,
  monthPool: Map<RunnerProvider, number>,
): boolean {
  if (cls.provider === 'github') {
    if (cls.tier === 'larger' && allowGithubLargerOnAllowance) return true;
    return visibility === 'private' && cls.tier === 'standard';
  }
  return monthPool.has(cls.provider);
}

function priceMarginalUsageItem(
  usage: RunnerUsageItem,
  asOfDay: string | null,
  rateAsOfDay: string | null,
  monthPool: Map<RunnerProvider, number>,
  opts: AccountMarginalCostOptions,
  roundGithub: boolean,
  allowLarger: boolean,
): RunnerUsageCostBreakdown {
  const cls = classifyRunnerLabel(usage.label, opts.customRates, rateAsOfDay ?? undefined);
  const rawMinutes = usage.minutes;
  const billedMinutes = cls.provider === 'github' && roundGithub && rawMinutes > 0
    ? Math.ceil(rawMinutes)
    : rawMinutes;
  const publishedRate = cls.ratePerMinUsd;
  const publishedListUsd = publishedRate !== null ? roundUsd6(billedMinutes * publishedRate) : null;

  let allowanceConsumedUsd = 0;
  let marginalBilledUsd: number | null = null;
  let marginalRatePerMinUsd: number | null = null;
  let billingBasis: MarginalBillingBasis = 'unknown';

  if (publishedListUsd !== null) {
    if (usage.visibility === 'public' && cls.isFreeOnPublic) {
      marginalBilledUsd = 0;
      marginalRatePerMinUsd = 0;
      billingBasis = 'public_free';
    } else if (billedMinutes === 0 || publishedListUsd === 0) {
      marginalBilledUsd = 0;
      marginalRatePerMinUsd = 0;
      billingBasis = 'zero_usage';
    } else if (isAllowanceEligible(cls, usage.visibility, allowLarger, monthPool)) {
      const avail = monthPool.get(cls.provider) ?? 0;
      allowanceConsumedUsd = roundUsd6(Math.min(avail, publishedListUsd));
      const nextAvail = roundUsd6(Math.max(0, avail - allowanceConsumedUsd));
      if (monthPool.has(cls.provider)) monthPool.set(cls.provider, nextAvail);
      marginalBilledUsd = roundUsd6(Math.max(0, publishedListUsd - allowanceConsumedUsd));
      marginalRatePerMinUsd = roundUsd6(marginalBilledUsd / billedMinutes);
      billingBasis = marginalBilledUsd === 0
        ? 'within_allowance'
        : allowanceConsumedUsd > 0
          ? 'partial_overage'
          : 'overage';
    } else {
      marginalBilledUsd = publishedListUsd;
      marginalRatePerMinUsd = roundUsd6(marginalBilledUsd / billedMinutes);
      billingBasis = 'overage';
    }
  }

  return {
    repo: usage.repo,
    visibility: usage.visibility,
    label: usage.label,
    provider: cls.provider,
    tier: cls.tier,
    date: asOfDay,
    rawMinutes,
    billedMinutes,
    publishedRatePerMinUsd: publishedRate,
    publishedListUsd,
    allowanceConsumedUsd,
    marginalBilledUsd,
    marginalRatePerMinUsd,
    billingBasis,
    rateEffectiveFrom: cls.rateEffectiveFrom,
    rateEffectiveTo: cls.rateEffectiveTo,
  };
}

/**
 * Estimate marginal billed cost across one or more repositories under a single
 * billing account while keeping published runner price strictly distinct from
 * incremental billed cost:
 *  - Public repo on a free-eligible runner: $0 marginal cost (allowance untouched).
 *  - Private repo within the billing-account monthly included allowance: $0 incremental.
 *  - Private repo beyond the allowance: applicable published overage rate for that date.
 *  - Included monthly allowance is applied ONCE per provider per YYYY-MM billing month
 *    at the billing-account level (sorted chronologically), never per repo, and scales
 *    GitHub plan allowances to the effective historical schedule for each period.
 */
export function estimateAccountMarginalCost(
  usageItems: readonly RunnerUsageItem[],
  opts: AccountMarginalCostOptions = {},
): AccountMarginalCostResult {
  validateAccountOptions(opts);
  const roundGithub = opts.roundGithubMinutes ?? true;
  const allowLarger = opts.allowGithubLargerOnAllowance
    ?? (opts.githubPlan === 'team' || opts.githubPlan === 'enterprise_cloud');
  const poolsByMonth = new Map<string, Map<RunnerProvider, number>>();

  const indexed = usageItems.map((usage, index) => {
    if (typeof usage.minutes !== 'number' || !Number.isFinite(usage.minutes) || usage.minutes < 0) {
      throw new RangeError(`Invalid minutes for "${usage.repo}" (${usage.label}): expected a non-negative finite number.`);
    }
    const asOfDay = normalizeAsOfDate(usage.date);
    return { index, usage, asOfDay, datedMonth: asOfDay ? asOfDay.slice(0, 7) : null };
  });

  let latestDatedMonth: string | null = null;
  for (const entry of indexed) {
    if (entry.datedMonth && (!latestDatedMonth || entry.datedMonth > latestDatedMonth)) {
      latestDatedMonth = entry.datedMonth;
    }
  }

  const ordered = [...indexed].sort((a, b) => {
    const dayCmp = (a.asOfDay ?? '9999-99-99').localeCompare(b.asOfDay ?? '9999-99-99');
    return dayCmp !== 0 ? dayCmp : a.index - b.index;
  });

  const items = new Array<RunnerUsageCostBreakdown>(usageItems.length);
  const repoMap = new Map<string, RepoMarginalCostSummary>();
  let totalBilledMinutes = 0;
  let totalUnpricedMinutes = 0;
  let totalUnknownItems = 0;
  let totalPublishedListUsd = 0;
  let totalAllowanceConsumedUsd = 0;
  let totalMarginalBilledUsd = 0;

  for (const entry of ordered) {
    const bucketMonth = entry.datedMonth ?? latestDatedMonth ?? 'undated';
    const scheduleDay = entry.asOfDay ?? (bucketMonth !== 'undated' ? `${bucketMonth}-01` : null);
    let monthPool = poolsByMonth.get(bucketMonth);
    if (!monthPool) {
      monthPool = resolveConfiguredAllowances(opts, scheduleDay);
      poolsByMonth.set(bucketMonth, monthPool);
    }
    const breakdown = priceMarginalUsageItem(entry.usage, entry.asOfDay, scheduleDay, monthPool, opts, roundGithub, allowLarger);
    items[entry.index] = breakdown;

    totalBilledMinutes += breakdown.billedMinutes;
    if (breakdown.publishedListUsd === null) {
      totalUnpricedMinutes += breakdown.billedMinutes;
      totalUnknownItems += 1;
    } else {
      totalPublishedListUsd += breakdown.publishedListUsd;
    }
    totalAllowanceConsumedUsd += breakdown.allowanceConsumedUsd;
    if (breakdown.marginalBilledUsd !== null) totalMarginalBilledUsd += breakdown.marginalBilledUsd;

    const existing = repoMap.get(breakdown.repo) ?? {
      repo: breakdown.repo,
      visibility: breakdown.visibility,
      billedMinutes: 0,
      unpricedMinutes: 0,
      unknownItemCount: 0,
      publishedListUsd: 0,
      allowanceConsumedUsd: 0,
      marginalBilledUsd: 0,
    };
    existing.billedMinutes = roundUsd6(existing.billedMinutes + breakdown.billedMinutes);
    if (breakdown.publishedListUsd === null) {
      existing.unpricedMinutes = roundUsd6(existing.unpricedMinutes + breakdown.billedMinutes);
      existing.unknownItemCount += 1;
    } else {
      existing.publishedListUsd = roundUsd6(existing.publishedListUsd + breakdown.publishedListUsd);
    }
    existing.allowanceConsumedUsd = roundUsd6(existing.allowanceConsumedUsd + breakdown.allowanceConsumedUsd);
    if (breakdown.marginalBilledUsd !== null) existing.marginalBilledUsd = roundUsd6(existing.marginalBilledUsd + breakdown.marginalBilledUsd);
    repoMap.set(breakdown.repo, existing);
  }

  const byRepo: Record<string, RepoMarginalCostSummary> = Object.create(null);
  for (const [repo, summary] of [...repoMap.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    byRepo[repo] = summary;
  }

  const remainingAllowanceUsdByMonth: Record<string, Partial<Record<RunnerProvider, number>>> = Object.create(null);
  const sortedMonths = [...poolsByMonth.keys()].sort();
  for (const month of sortedMonths) {
    const rec: Partial<Record<RunnerProvider, number>> = Object.create(null);
    for (const [provider, amount] of poolsByMonth.get(month)!.entries()) {
      rec[provider] = roundUsd6(amount);
    }
    remainingAllowanceUsdByMonth[month] = rec;
  }

  const latestPool = sortedMonths.length > 0
    ? poolsByMonth.get(sortedMonths[sortedMonths.length - 1]!)!
    : resolveConfiguredAllowances(opts, null);
  const remainingAllowanceUsdByProvider: Partial<Record<RunnerProvider, number>> = Object.create(null);
  for (const [provider, amount] of latestPool.entries()) {
    remainingAllowanceUsdByProvider[provider] = roundUsd6(amount);
  }

  return {
    items,
    byRepo,
    totals: {
      billedMinutes: roundUsd6(totalBilledMinutes),
      unpricedMinutes: roundUsd6(totalUnpricedMinutes),
      unknownItemCount: totalUnknownItems,
      publishedListUsd: roundUsd6(totalPublishedListUsd),
      allowanceConsumedUsd: roundUsd6(totalAllowanceConsumedUsd),
      marginalBilledUsd: roundUsd6(totalMarginalBilledUsd),
      remainingAllowanceUsdByProvider,
      remainingAllowanceUsdByMonth,
    },
  };
}
