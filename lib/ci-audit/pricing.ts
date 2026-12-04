import ratesData from './rates.json';

export type RunnerProvider = 'github' | 'ubicloud' | 'self-hosted' | 'custom';
export type RunnerTier = 'standard' | 'larger' | 'premium' | 'unknown';

export interface RunnerRateEntry {
  provider: RunnerProvider;
  tier: RunnerTier;
  vcpus: number;
  rate_per_min_usd: number;
  free_on_public: boolean;
}

export interface RunnerClassification {
  label: string;
  provider: RunnerProvider;
  tier: RunnerTier;
  vcpus: number | null;
  ratePerMinUsd: number | null;
  isPaidOnPublic: boolean;
  isPremium: boolean;
  isFreeOnPublic: boolean;
  isKnown: boolean;
}

interface RatesTable {
  schema_version: number;
  rates_as_of: string;
  runners: Record<string, RunnerRateEntry>;
}

const RATES = ratesData as RatesTable;

export const RATES_AS_OF: string = RATES.rates_as_of;

function inferFromPattern(norm: string): RunnerClassification | null {
  const ubiMatch = norm.match(/^ubicloud-(standard|premium)-(d+)(?:-[a-z0-9-]+)?$/);
  if (ubiMatch) {
    const tier = ubiMatch[1] as 'standard' | 'premium';
    const vcpus = Number.parseInt(ubiMatch[2]!, 10);
    const basePerCore = tier === 'premium' ? 0.00064 : 0.0004;
    return {
      label: norm,
      provider: 'ubicloud',
      tier,
      vcpus,
      ratePerMinUsd: Number((vcpus * basePerCore).toFixed(5)),
      isPaidOnPublic: true,
      isPremium: tier === 'premium',
      isFreeOnPublic: false,
      isKnown: true,
    };
  }

  const ghLargerMatch = norm.match(/^(?:ubuntu|windows)-[w.-]+-(d+)-cores$/);
  if (ghLargerMatch) {
    const vcpus = Number.parseInt(ghLargerMatch[1]!, 10);
    const isWin = norm.startsWith('windows');
    const rate = vcpus * (isWin ? 0.008 : 0.004);
    return {
      label: norm,
      provider: 'github',
      tier: 'larger',
      vcpus,
      ratePerMinUsd: Number(rate.toFixed(5)),
      isPaidOnPublic: true,
      isPremium: false,
      isFreeOnPublic: false,
      isKnown: true,
    };
  }

  if (/(?:^|[-_])premium(?:[-_]|$)/.test(norm)) {
    const vcpuMatch = norm.match(/(d+)(?:v?cpu|cores?)?(?:$|[-_])/);
    const vcpus = vcpuMatch ? Number.parseInt(vcpuMatch[1]!, 10) : null;
    return {
      label: norm,
      provider: 'custom',
      tier: 'premium',
      vcpus,
      ratePerMinUsd: null,
      isPaidOnPublic: true,
      isPremium: true,
      isFreeOnPublic: false,
      isKnown: false,
    };
  }

  if (/^(?:ubuntu|windows|macos)-(?:latest|d+(?:.d+)?)(?:-arm)?$/.test(norm)) {
    return {
      label: norm,
      provider: 'github',
      tier: 'standard',
      vcpus: norm.startsWith('macos') ? 3 : 4,
      ratePerMinUsd: norm.startsWith('macos') ? 0.08 : norm.startsWith('windows') ? 0.016 : 0.008,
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
      isPaidOnPublic: true,
      isPremium: false,
      isFreeOnPublic: false,
      isKnown: true,
    };
  }

  const genericVcpu = norm.match(/(?:^|[-_])(d+)(?:v?cpu|cores?)(?:$|[-_])/);
  if (genericVcpu) {
    const vcpus = Number.parseInt(genericVcpu[1]!, 10);
    return {
      label: norm,
      provider: 'custom',
      tier: vcpus >= 8 ? 'larger' : 'unknown',
      vcpus,
      ratePerMinUsd: null,
      isPaidOnPublic: true,
      isPremium: false,
      isFreeOnPublic: false,
      isKnown: false,
    };
  }

  return null;
}

/**
 * Classify a GitHub Actions runner label against rates.json, config overrides,
 * and naming patterns. Standard GitHub-hosted SKUs are free on public repos;
 * larger GitHub runners and third-party runners stay paid on public repos.
 */
export function classifyRunnerLabel(
  label: string,
  customRates?: Record<string, number>,
): RunnerClassification {
  const norm = label.trim().toLowerCase();
  const customRate = customRates?.[label] ?? customRates?.[norm];
  const exact = RATES.runners[norm];
  if (exact) {
    return {
      label,
      provider: exact.provider,
      tier: exact.tier,
      vcpus: exact.vcpus,
      ratePerMinUsd: customRate ?? exact.rate_per_min_usd,
      isPaidOnPublic: !exact.free_on_public,
      isPremium: exact.tier === 'premium',
      isFreeOnPublic: exact.free_on_public,
      isKnown: true,
    };
  }

  const inferred = inferFromPattern(norm);
  if (inferred) {
    return {
      ...inferred,
      label,
      ratePerMinUsd: customRate ?? inferred.ratePerMinUsd,
    };
  }

  return {
    label,
    provider: 'custom',
    tier: 'unknown',
    vcpus: null,
    ratePerMinUsd: customRate ?? null,
    isPaidOnPublic: customRate !== undefined ? customRate > 0 : true,
    isPremium: false,
    isFreeOnPublic: false,
    isKnown: customRate !== undefined,
  };
}
