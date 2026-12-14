import type { RepoVisibility } from './types';
import ratesData from './rates.json';

export type RunnerProvider = 'github' | 'ubicloud' | 'self-hosted' | 'custom';
export type RunnerTier = 'standard' | 'larger' | 'premium' | 'unknown';
export type MarginalBillingBasis = 'public_free' | 'within_allowance' | 'partial_overage' | 'overage' | 'unknown';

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
  /** Monthly included compute credit/allowance in USD, applied ONCE per provider across the entire billing account. */
  includedAllowanceUsdByProvider?: Partial<Record<RunnerProvider, number>>;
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

const ISO_DAY_PREFIX_RE = /^(\d{4})-(\d{2})-(\d{2})(?:$|T)/;

function isValidCalendarDate(y: number, m: number, d: number): boolean {
  if (m < 1 || m > 12 || d < 1 || d > 31) return false;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

/** Extract a strict YYYY-MM-DD date from an ISO date/timestamp; returns null when omitted, throws RangeError if invalid. */
export function normalizeAsOfDate(asOfDate?: string): string | null {
  if (asOfDate === undefined) return null;
  const trimmed = asOfDate.trim();
  if (!trimmed) return null;
  const m = trimmed.match(ISO_DAY_PREFIX_RE);
  if (!m) {
    throw new RangeError(`Invalid asOfDate "${asOfDate}": expected YYYY-MM-DD or ISO-8601 timestamp.`);
  }
  const y = Number.parseInt(m[1]!, 10);
  const mo = Number.parseInt(m[2]!, 10);
  const d = Number.parseInt(m[3]!, 10);
  if (!isValidCalendarDate(y, mo, d)) {
    throw new RangeError(`Invalid calendar date in asOfDate "${asOfDate}".`);
  }
  return `${m[1]}-${m[2]}-${m[3]}`;
}

/** Leniently extract YYYY-MM-DD from an external API timestamp, returning undefined if absent or unparseable. */
export function safeExtractIsoDate(raw?: string | null): string | undefined {
  if (!raw) return undefined;
  const m = raw.trim().match(ISO_DAY_PREFIX_RE);
  if (!m) return undefined;
  const y = Number.parseInt(m[1]!, 10);
  const mo = Number.parseInt(m[2]!, 10);
  const d = Number.parseInt(m[3]!, 10);
  return isValidCalendarDate(y, mo, d) ? `${m[1]}-${m[2]}-${m[3]}` : undefined;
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
  return table[String(vcpus)] ?? null;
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
  const customRate = customRates?.[label] ?? customRates?.[norm];
  const exact = RATES.runners[norm];
  if (exact) {
    const hist = customRate === undefined ? findHistoricalSchedule(exact.provider, asOfDay) : null;
    const histRate = hist ? hist.runners[norm] : undefined;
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

function initAllowancePool(
  configured?: Partial<Record<RunnerProvider, number>>,
): Map<RunnerProvider, number> {
  const pool = new Map<RunnerProvider, number>();
  if (!configured) return pool;
  for (const [provider, amount] of Object.entries(configured) as Array<[RunnerProvider, number | undefined]>) {
    if (amount === undefined) continue;
    if (!Number.isFinite(amount) || amount < 0) {
      throw new RangeError(`Included allowance for provider "${provider}" must be a non-negative finite number.`);
    }
    pool.set(provider, amount);
  }
  return pool;
}

function isAllowanceEligible(
  cls: RunnerClassification,
  visibility: RepoVisibility,
  allowGithubLargerOnAllowance: boolean,
): boolean {
  if (cls.provider === 'github') {
    if (cls.tier === 'larger' && allowGithubLargerOnAllowance) {
      return visibility === 'private' || visibility === 'public';
    }
    return visibility === 'private' && cls.tier === 'standard';
  }
  if (cls.provider === 'ubicloud') {
    return true;
  }
  return false;
}

/**
 * Estimate marginal billed cost across one or more repositories under a single
 * billing account while keeping published runner price strictly distinct from
 * incremental billed cost:
 *  - Public repo on a free-eligible runner: $0 marginal cost (allowance untouched).
 *  - Private repo within the billing-account included allowance: $0 incremental.
 *  - Private repo beyond the allowance: applicable published overage rate for that date.
 *  - Included allowance is applied ONCE at the billing-account level, never per repo.
 */
export function estimateAccountMarginalCost(
  usageItems: readonly RunnerUsageItem[],
  opts: AccountMarginalCostOptions = {},
): AccountMarginalCostResult {
  const roundGithub = opts.roundGithubMinutes ?? true;
  const allowLarger = opts.allowGithubLargerOnAllowance ?? false;
  const remainingPool = initAllowancePool(opts.includedAllowanceUsdByProvider);

  const items: RunnerUsageCostBreakdown[] = [];
  const repoMap = new Map<string, RepoMarginalCostSummary>();
  let totalBilledMinutes = 0;
  let totalPublishedListUsd = 0;
  let totalAllowanceConsumedUsd = 0;
  let totalMarginalBilledUsd = 0;

  for (const usage of usageItems) {
    const asOfDay = normalizeAsOfDate(usage.date);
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
      } else if (isAllowanceEligible(cls, usage.visibility, allowLarger)) {
        const avail = remainingPool.get(cls.provider) ?? 0;
        allowanceConsumedUsd = roundUsd6(Math.min(avail, publishedListUsd));
        const nextAvail = roundUsd6(Math.max(0, avail - allowanceConsumedUsd));
        if (remainingPool.has(cls.provider)) remainingPool.set(cls.provider, nextAvail);
        marginalBilledUsd = roundUsd6(Math.max(0, publishedListUsd - allowanceConsumedUsd));
        marginalRatePerMinUsd = billedMinutes > 0 ? roundUsd6(marginalBilledUsd / billedMinutes) : 0;
        billingBasis = marginalBilledUsd === 0
          ? 'within_allowance'
          : allowanceConsumedUsd > 0
            ? 'partial_overage'
            : 'overage';
      } else {
        marginalBilledUsd = publishedListUsd;
        marginalRatePerMinUsd = billedMinutes > 0 ? roundUsd6(marginalBilledUsd / billedMinutes) : publishedRate;
        billingBasis = 'overage';
      }
    }

    items.push({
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
    });

    totalBilledMinutes += billedMinutes;
    if (publishedListUsd !== null) totalPublishedListUsd += publishedListUsd;
    totalAllowanceConsumedUsd += allowanceConsumedUsd;
    if (marginalBilledUsd !== null) totalMarginalBilledUsd += marginalBilledUsd;

    const existing = repoMap.get(usage.repo) ?? {
      repo: usage.repo,
      visibility: usage.visibility,
      billedMinutes: 0,
      publishedListUsd: 0,
      allowanceConsumedUsd: 0,
      marginalBilledUsd: 0,
    };
    existing.billedMinutes = roundUsd6(existing.billedMinutes + billedMinutes);
    if (publishedListUsd !== null) existing.publishedListUsd = roundUsd6(existing.publishedListUsd + publishedListUsd);
    existing.allowanceConsumedUsd = roundUsd6(existing.allowanceConsumedUsd + allowanceConsumedUsd);
    if (marginalBilledUsd !== null) existing.marginalBilledUsd = roundUsd6(existing.marginalBilledUsd + marginalBilledUsd);
    repoMap.set(usage.repo, existing);
  }

  const byRepo: Record<string, RepoMarginalCostSummary> = {};
  for (const [repo, summary] of [...repoMap.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    byRepo[repo] = summary;
  }
  const remainingAllowanceUsdByProvider: Partial<Record<RunnerProvider, number>> = {};
  for (const [provider, amount] of remainingPool.entries()) {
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
    },
  };
}
