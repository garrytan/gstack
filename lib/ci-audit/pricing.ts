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
  /** Whether GitHub larger runners may draw from the billing-account included compute allowance (Team / Enterprise Cloud). */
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
  publishedListUsd: number;
  allowanceConsumedUsd: number;
  marginalBilledUsd: number;
}

export interface AccountMarginalCostResult {
  items: RunnerUsageCostBreakdown[];
  byRepo: Record<string, RepoMarginalCostSummary>;
  totals: {
    billedMinutes: number;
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

const ISO_DATE_ONLY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const ISO_TIMESTAMP_RE = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(Z|[+-]\d{2}:?\d{2})$/i;

function isValidCalendarDate(y: number, m: number, d: number): boolean {
  if (m < 1 || m > 12 || d < 1 || d > 31) return false;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

function parseStrictUtcIsoDay(trimmed: string): string | null {
  const dayMatch = trimmed.match(ISO_DATE_ONLY_RE);
  if (dayMatch) {
    const y = Number.parseInt(dayMatch[1]!, 10);
    const mo = Number.parseInt(dayMatch[2]!, 10);
    const d = Number.parseInt(dayMatch[3]!, 10);
    return isValidCalendarDate(y, mo, d) ? `${dayMatch[1]}-${dayMatch[2]}-${dayMatch[3]}` : null;
  }
  const tsMatch = trimmed.match(ISO_TIMESTAMP_RE);
  if (!tsMatch) return null;
  const y = Number.parseInt(tsMatch[1]!, 10);
  const mo = Number.parseInt(tsMatch[2]!, 10);
  const d = Number.parseInt(tsMatch[3]!, 10);
  const hh = Number.parseInt(tsMatch[4]!, 10);
  const mm = Number.parseInt(tsMatch[5]!, 10);
  const ss = tsMatch[6] ? Number.parseInt(tsMatch[6], 10) : 0;
  if (!isValidCalendarDate(y, mo, d) || hh > 23 || mm > 59 || ss > 59) return null;
  let offsetMin = 0;
  const tz = tsMatch[8]!;
  if (tz !== 'Z' && tz !== 'z') {
    const sign = tz[0] === '-' ? -1 : 1;
    const digits = tz.slice(1).replace(':', '');
    const offH = Number.parseInt(digits.slice(0, 2), 10);
    const offM = Number.parseInt(digits.slice(2, 4), 10);
    if (offH > 23 || offM > 59) return null;
    offsetMin = sign * (offH * 60 + offM);
  }
  const utcMs = Date.UTC(y, mo - 1, d, hh, mm, ss) - offsetMin * 60_000;
  return Number.isFinite(utcMs) ? new Date(utcMs).toISOString().slice(0, 10) : null;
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
    throw new RangeError(`Invalid asOfDate "${asOfDate}": expected YYYY-MM-DD or ISO-8601 timestamp with timezone.`);
  }
  return parsed;
}

/** Leniently extract UTC YYYY-MM-DD from an external API timestamp, returning undefined if absent or unparseable. */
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

function inferFromPattern(norm: string, asOfDay: string | null): RunnerClassification | null {
  const ubiDefaultMatch = norm.match(/^ubicloud(?:-arm)?(?:-ubuntu-\d+)?$/);
  if (ubiDefaultMatch) {
    const hist = findHistoricalSchedule('ubicloud', asOfDay);
    const perVcpu = hist?.pattern_rates.ubicloud_standard_per_vcpu ?? RATES.pattern_rates.ubicloud_standard_per_vcpu;
    return {
      label: norm,
      provider: 'ubicloud',
      tier: 'standard',
      vcpus: 2,
      ratePerMinUsd: Number((2 * perVcpu).toFixed(5)),
      rateEffectiveFrom: hist ? hist.effective_from : providerCurrentEffectiveFrom('ubicloud'),
      rateEffectiveTo: hist ? hist.effective_to : null,
      isPaidOnPublic: true,
      isPremium: false,
      isFreeOnPublic: false,
      isKnown: true,
    };
  }

  const ubiMatch = norm.match(/^ubicloud-(standard|premium)-(\d+)(?:-[a-z0-9-]+)?$/);
  if (ubiMatch) {
    const tier = ubiMatch[1] as 'standard' | 'premium';
    const vcpus = Number.parseInt(ubiMatch[2]!, 10);
    const hist = findHistoricalSchedule('ubicloud', asOfDay);
    const basePerCore = tier === 'premium'
      ? (hist?.pattern_rates.ubicloud_premium_per_vcpu ?? RATES.pattern_rates.ubicloud_premium_per_vcpu)
      : (hist?.pattern_rates.ubicloud_standard_per_vcpu ?? RATES.pattern_rates.ubicloud_standard_per_vcpu);
    return {
      label: norm,
      provider: 'ubicloud',
      tier,
      vcpus,
      ratePerMinUsd: Number((vcpus * basePerCore).toFixed(5)),
      rateEffectiveFrom: hist ? hist.effective_from : providerCurrentEffectiveFrom('ubicloud'),
      rateEffectiveTo: hist ? hist.effective_to : null,
      isPaidOnPublic: true,
      isPremium: tier === 'premium',
      isFreeOnPublic: false,
      isKnown: true,
    };
  }

  const ghLargerMatch = norm.match(/^(?:ubuntu|windows)-[\w.-]+-(\d+)-cores(?:-arm)?$/);
  if (ghLargerMatch) {
    const vcpus = Number.parseInt(ghLargerMatch[1]!, 10);
    const hist = findHistoricalSchedule('github', asOfDay);
    const patterns = hist?.pattern_rates ?? RATES.pattern_rates;
    const rate = inferGithubLargerRate(norm, vcpus, patterns);
    return {
      label: norm,
      provider: 'github',
      tier: 'larger',
      vcpus,
      ratePerMinUsd: rate,
      rateEffectiveFrom: rate !== null ? (hist ? hist.effective_from : providerCurrentEffectiveFrom('github')) : null,
      rateEffectiveTo: rate !== null ? (hist ? hist.effective_to : null) : null,
      isPaidOnPublic: true,
      isPremium: false,
      isFreeOnPublic: false,
      isKnown: true,
    };
  }

  if (/(?:^|[-_])premium(?:[-_]|$)/.test(norm)) {
    const vcpuMatch = norm.match(/(?:^|[-_])(\d+)(?:v?cpu|cores?)?(?:$|[-_])/);
    const vcpus = vcpuMatch ? Number.parseInt(vcpuMatch[1]!, 10) : null;
    return {
      label: norm,
      provider: 'custom',
      tier: 'premium',
      vcpus,
      ratePerMinUsd: null,
      rateEffectiveFrom: null,
      rateEffectiveTo: null,
      isPaidOnPublic: true,
      isPremium: true,
      isFreeOnPublic: false,
      isKnown: false,
    };
  }

  if (/^(?:ubuntu|windows|macos)-(?:latest|\d+(?:\.\d+)?)(?:-(?:arm|intel))?$/.test(norm)) {
    const hist = findHistoricalSchedule('github', asOfDay);
    const std = hist?.pattern_rates.github_standard ?? RATES.pattern_rates.github_standard;
    const isMac = norm.startsWith('macos');
    const isWin = norm.startsWith('windows');
    const isArm = norm.endsWith('-arm');
    const isIntel = norm.endsWith('-intel');
    const rate = isMac
      ? std.macos
      : isWin
        ? (isArm ? std.windows_arm : std.windows_x64)
        : (isArm ? std.linux_arm : std.linux_x64);
    return {
      label: norm,
      provider: 'github',
      tier: 'standard',
      vcpus: isMac ? (isIntel ? 4 : 3) : 4,
      ratePerMinUsd: rate,
      rateEffectiveFrom: hist ? hist.effective_from : providerCurrentEffectiveFrom('github'),
      rateEffectiveTo: hist ? hist.effective_to : null,
      isPaidOnPublic: false,
      isPremium: false,
      isFreeOnPublic: true,
      isKnown: true,
    };
  }

  if (norm === 'self-hosted' || norm.startsWith('self-hosted')) {
    return {
      label: norm,
      provider: 'self-hosted',
      tier: 'unknown',
      vcpus: null,
      ratePerMinUsd: null,
      rateEffectiveFrom: null,
      rateEffectiveTo: null,
      isPaidOnPublic: true,
      isPremium: false,
      isFreeOnPublic: false,
      isKnown: true,
    };
  }

  const genericVcpu = norm.match(/(?:^|[-_])(\d+)[-_]?(?:v?cpus?|cores?)(?:$|[-_])/);
  if (genericVcpu) {
    const vcpus = Number.parseInt(genericVcpu[1]!, 10);
    return {
      label: norm,
      provider: 'custom',
      tier: vcpus >= 8 ? 'larger' : 'unknown',
      vcpus,
      ratePerMinUsd: null,
      rateEffectiveFrom: null,
      rateEffectiveTo: null,
      isPaidOnPublic: true,
      isPremium: false,
      isFreeOnPublic: false,
      isKnown: false,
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

function resolveConfiguredAllowances(
  opts: AccountMarginalCostOptions,
): Map<RunnerProvider, number> {
  const base = new Map<RunnerProvider, number>();
  if (opts.githubPlan) {
    const planKey = `github_${opts.githubPlan}`;
    const planUsd = lookupOwnRecord(INCLUDED_ALLOWANCES_USD_PER_MONTH as Record<string, number>, planKey);
    if (typeof planUsd === 'number' && Number.isFinite(planUsd) && planUsd >= 0) {
      base.set('github', planUsd);
    }
  }
  if (!opts.includedAllowanceUsdByProvider) return base;
  for (const [provider, amount] of Object.entries(opts.includedAllowanceUsdByProvider) as Array<[RunnerProvider, number | undefined]>) {
    if (amount === undefined) continue;
    if (typeof amount !== 'number' || !Number.isFinite(amount) || amount < 0) {
      throw new RangeError(`Included allowance for provider "${provider}" must be a non-negative finite number.`);
    }
    base.set(provider, amount);
  }
  return base;
}

function isAllowanceEligible(
  cls: RunnerClassification,
  visibility: RepoVisibility,
  allowGithubLargerOnAllowance: boolean,
): boolean {
  if (cls.provider === 'github') {
    if (cls.tier === 'larger' && allowGithubLargerOnAllowance) return true;
    return visibility === 'private' && cls.tier === 'standard';
  }
  return cls.provider === 'ubicloud';
}

function priceMarginalUsageItem(
  usage: RunnerUsageItem,
  asOfDay: string | null,
  monthPool: Map<RunnerProvider, number>,
  opts: AccountMarginalCostOptions,
  roundGithub: boolean,
  allowLarger: boolean,
): RunnerUsageCostBreakdown {
  const cls = classifyRunnerLabel(usage.label, opts.customRates, asOfDay ?? undefined);
  const rawMinutes = Number.isFinite(usage.minutes) && usage.minutes > 0 ? usage.minutes : 0;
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
    } else if (isAllowanceEligible(cls, usage.visibility, allowLarger)) {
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
 *    at the billing-account level (sorted chronologically), never per repo.
 */
export function estimateAccountMarginalCost(
  usageItems: readonly RunnerUsageItem[],
  opts: AccountMarginalCostOptions = {},
): AccountMarginalCostResult {
  const roundGithub = opts.roundGithubMinutes ?? true;
  const allowLarger = opts.allowGithubLargerOnAllowance ?? false;
  const baseAllowance = resolveConfiguredAllowances(opts);
  const poolsByMonth = new Map<string, Map<RunnerProvider, number>>();

  const indexed = usageItems.map((usage, index) => {
    const asOfDay = normalizeAsOfDate(usage.date);
    return { index, usage, asOfDay, month: asOfDay ? asOfDay.slice(0, 7) : 'undated' };
  });
  const ordered = [...indexed].sort((a, b) => {
    const dayCmp = (a.asOfDay ?? '9999-99-99').localeCompare(b.asOfDay ?? '9999-99-99');
    return dayCmp !== 0 ? dayCmp : a.index - b.index;
  });

  const items = new Array<RunnerUsageCostBreakdown>(usageItems.length);
  const repoMap = new Map<string, RepoMarginalCostSummary>();
  let totalBilledMinutes = 0;
  let totalPublishedListUsd = 0;
  let totalAllowanceConsumedUsd = 0;
  let totalMarginalBilledUsd = 0;

  for (const entry of ordered) {
    let monthPool = poolsByMonth.get(entry.month);
    if (!monthPool) {
      monthPool = new Map(baseAllowance);
      poolsByMonth.set(entry.month, monthPool);
    }
    const breakdown = priceMarginalUsageItem(entry.usage, entry.asOfDay, monthPool, opts, roundGithub, allowLarger);
    items[entry.index] = breakdown;

    totalBilledMinutes += breakdown.billedMinutes;
    if (breakdown.publishedListUsd !== null) totalPublishedListUsd += breakdown.publishedListUsd;
    totalAllowanceConsumedUsd += breakdown.allowanceConsumedUsd;
    if (breakdown.marginalBilledUsd !== null) totalMarginalBilledUsd += breakdown.marginalBilledUsd;

    const existing = repoMap.get(breakdown.repo) ?? {
      repo: breakdown.repo,
      visibility: breakdown.visibility,
      billedMinutes: 0,
      publishedListUsd: 0,
      allowanceConsumedUsd: 0,
      marginalBilledUsd: 0,
    };
    existing.billedMinutes = roundUsd6(existing.billedMinutes + breakdown.billedMinutes);
    if (breakdown.publishedListUsd !== null) existing.publishedListUsd = roundUsd6(existing.publishedListUsd + breakdown.publishedListUsd);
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

  const latestPool = sortedMonths.length > 0 ? poolsByMonth.get(sortedMonths[sortedMonths.length - 1]!)! : baseAllowance;
  const remainingAllowanceUsdByProvider: Partial<Record<RunnerProvider, number>> = Object.create(null);
  for (const [provider, amount] of latestPool.entries()) {
    remainingAllowanceUsdByProvider[provider] = roundUsd6(amount);
  }

  return {
    items,
    byRepo,
    totals: {
      billedMinutes: roundUsd6(totalBilledMinutes),
      publishedListUsd: roundUsd6(totalPublishedListUsd),
      allowanceConsumedUsd: roundUsd6(totalAllowanceConsumedUsd),
      marginalBilledUsd: roundUsd6(totalMarginalBilledUsd),
      remainingAllowanceUsdByProvider,
      remainingAllowanceUsdByMonth,
    },
  };
}

export interface RuntimeMarginalInputRepo {
  repo: string;
  visibility: RepoVisibility;
  jobMetrics: ReadonlyArray<{
    provider: RunnerProvider;
    primaryLabel: string;
    minutes: number;
    weight: number;
    jobDate?: string;
    publishedRatePerMinUsd: number | null;
  }>;
}

/** Aggregate published list USD vs once-per-account marginal billed USD across collected runtime repos. */
export function summarizeRuntimeMarginalCost(
  collectedRepos: readonly RuntimeMarginalInputRepo[],
  opts: AccountMarginalCostOptions = {},
): { publishedListUsd: number; allowanceConsumedUsd: number; marginalBilledUsd: number } | null {
  const usage: RunnerUsageItem[] = [];
  for (const col of collectedRepos) {
    for (const m of col.jobMetrics) {
      if (m.publishedRatePerMinUsd === null) continue;
      const billedMin = m.provider === 'github' && m.minutes > 0 ? Math.ceil(m.minutes) : m.minutes;
      usage.push({
        repo: col.repo,
        visibility: col.visibility,
        label: m.primaryLabel,
        minutes: billedMin * m.weight,
        date: m.jobDate,
      });
    }
  }
  if (usage.length === 0) return null;
  const res = estimateAccountMarginalCost(usage, { ...opts, roundGithubMinutes: false });
  return {
    publishedListUsd: Number(res.totals.publishedListUsd.toFixed(2)),
    allowanceConsumedUsd: Number(res.totals.allowanceConsumedUsd.toFixed(2)),
    marginalBilledUsd: Number(res.totals.marginalBilledUsd.toFixed(2)),
  };
}
