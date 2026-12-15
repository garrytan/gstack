import * as path from 'node:path';
import { SafeReportRootError, assertNoUserSymlinks, readRegularFileBounded } from '../safe-report-root';
import { classifyRunnerLabel, resolveCustomRate, resolveUtcCalendarDay, safeExtractIsoDate } from './pricing';
import { CiAuditError, type ReconciledLedger } from './types';

const MAX_CSV_BYTES = 32 * 1024 * 1024;
const MAX_RUNNER_VCPUS = 1024;

export type CsvFormat = 'github-actions' | 'ubicloud' | 'generic';
export type BillingRowKind = 'usage' | 'unallocated' | 'adjustment' | 'non_actions';

const NON_ACTIONS_PRODUCT_RE = /\b(?:copilot|packages?|git\s+lfs|lfs|codespaces?|shared\s+storage|advanced\s+security|ghas|ghec|github\s+enterprise|github\s+models|github\s+spark|dependabot|security\s+overview)\b/i;
const GITHUB_ACTIONS_PRODUCT_RE = /\bactions\b|^(?:github|ci|runners?|compute|runner\s+minutes)$/i;
const COMMA_QTY_RE = /^\d{1,3}(?:,\d{3})+(?:\.\d+)?$/;
const PLAIN_QTY_RE = /^(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?$/;

const MONTH_NAME_MAP = new Map<string, number>([
  ['jan', 1], ['january', 1],
  ['feb', 2], ['february', 2],
  ['mar', 3], ['march', 3],
  ['apr', 4], ['april', 4],
  ['may', 5],
  ['jun', 6], ['june', 6],
  ['jul', 7], ['july', 7],
  ['aug', 8], ['august', 8],
  ['sep', 9], ['sept', 9], ['september', 9],
  ['oct', 10], ['october', 10],
  ['nov', 11], ['november', 11],
  ['dec', 12], ['december', 12],
]);

const NON_ISO_TIME_TAIL = '(?:[T ](\\d{1,2}):(\\d{2})(?::(\\d{2})(?:\\.\\d{1,9})?)?(?:\\s*(Z|UTC|GMT|[+-]\\d{2}(?::?\\d{2})?))?|\\s+(UTC|GMT))?';
const SLASH_YMD_RE = new RegExp('^(\\d{4})/(\\d{1,2})/(\\d{1,2})' + NON_ISO_TIME_TAIL + '$', 'i');
const SLASH_MDY_RE = new RegExp('^(\\d{1,2})/(\\d{1,2})/(\\d{4})' + NON_ISO_TIME_TAIL + '$', 'i');
const WEEKDAY_PREFIX = '(?:(?:mon(?:day)?|tue(?:s(?:day)?)?|wed(?:nesday)?|thu(?:r(?:s(?:day)?)?)?|fri(?:day)?|sat(?:urday)?|sun(?:day)?),?\\s+)?';
const MONTH_DAY_YEAR_RE = new RegExp('^' + WEEKDAY_PREFIX + '([a-z]{3,9})\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?,?\\s+(\\d{4})' + NON_ISO_TIME_TAIL + '$', 'i');
const DAY_MONTH_YEAR_RE = new RegExp('^' + WEEKDAY_PREFIX + '(\\d{1,2})[\\s-]+([a-z]{3,9})\\.?[\\s-]+(\\d{4})' + NON_ISO_TIME_TAIL + '$', 'i');

export interface NormalizedBillingRow {
  date: string;
  provider: string;
  repo: string | null;
  sku: string;
  minutes: number;
  billedUsd: number;
  kind: BillingRowKind;
  sourceFormat: CsvFormat;
}

export interface SkuBillingSummary {
  sku: string;
  provider: string;
  minutes: number;
  billedUsd: number;
  observedEffectiveRate: number;
  expectedListRate: number | null;
  expectedSource: 'config' | 'rates_table' | 'unknown';
  multiplier: number | null;
  extraUsd: number;
  repos: string[];
}

export interface ParsedBillingCsv {
  formats: CsvFormat[];
  periodStart: string;
  periodEnd: string;
  rawPeriodStart: string;
  rawPeriodEnd: string;
  totalUsageMinutes: number;
  matchedUsageMinutes: number;
  rows: NormalizedBillingRow[];
  skuSummaries: SkuBillingSummary[];
  ledger: ReconciledLedger;
}

/** RFC 4180 CSV parser supporting quoted fields, escaped quotes, embedded commas/newlines, and UTF-8 BOM. */
export function parseRfc4180Csv(raw: string): string[][] {
  const text = raw.startsWith('\uFEFF') ? raw.slice(1) : raw;
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;
  let i = 0;

  while (i < text.length) {
    const ch = text[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 2;
          continue;
        }
        inQuotes = false;
        i++;
        continue;
      }
      field += ch;
      i++;
      continue;
    }

    if (ch === '"' && field.length === 0) {
      inQuotes = true;
      i++;
      continue;
    }
    if (ch === ',') {
      row.push(field);
      field = '';
      i++;
      continue;
    }
    if (ch === '\r' || ch === '\n') {
      row.push(field);
      field = '';
      if (row.some((cell) => cell.trim() !== '')) rows.push(row);
      row = [];
      if (ch === '\r' && text[i + 1] === '\n') i += 2;
      else i++;
      continue;
    }
    field += ch;
    i++;
  }

  if (inQuotes) {
    throw new CiAuditError('CI_AUDIT_CSV_INVALID', 2, 'Billing CSV has an unclosed quoted field.');
  }
  row.push(field);
  if (row.some((cell) => cell.trim() !== '')) rows.push(row);
  return rows;
}

function normHeader(h: string): string {
  return h.trim().toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
}

function parseMoney(raw: string | undefined): number {
  if (!raw) return 0;
  const cleaned = raw.trim().replace(/[$,\s]/g, '');
  if (!cleaned) return 0;
  const negParen = cleaned.match(/^\((.+)\)$/);
  const n = Number(negParen ? `-${negParen[1]}` : cleaned);
  return Number.isFinite(n) ? n : NaN;
}

function parseRequiredMoney(raw: string | undefined): number {
  if (raw === undefined) return NaN;
  const cleaned = raw.trim().replace(/[$,\s]/g, '');
  if (!cleaned) return NaN;
  const negParen = cleaned.match(/^\((.+)\)$/);
  const n = Number(negParen ? `-${negParen[1]}` : cleaned);
  return Number.isFinite(n) ? n : NaN;
}

function parseRequiredQuantity(raw: string | undefined): number {
  if (raw === undefined) return NaN;
  const trimmed = raw.trim();
  if (!trimmed) return NaN;
  if (trimmed.includes(',')) {
    if (!COMMA_QTY_RE.test(trimmed)) return NaN;
    const n = Number(trimmed.replace(/,/g, ''));
    return Number.isFinite(n) ? n : NaN;
  }
  if (!PLAIN_QTY_RE.test(trimmed)) return NaN;
  const n = Number(trimmed);
  return Number.isFinite(n) ? n : NaN;
}

function isNonActionsRow(format: CsvFormat, product: string, rawSku: string): boolean {
  if (format !== 'github-actions') return false;
  const normProduct = product.replace(/[_-]+/g, ' ').trim();
  if (normProduct) {
    if (NON_ACTIONS_PRODUCT_RE.test(normProduct)) return true;
    if (!GITHUB_ACTIONS_PRODUCT_RE.test(normProduct)) return true;
    return false;
  }
  const normSku = rawSku.replace(/[_-]+/g, ' ').trim();
  return NON_ACTIONS_PRODUCT_RE.test(normSku);
}

function resolveNonIsoMatch(
  y: number,
  mo: number,
  d: number,
  match: RegExpMatchArray,
  tailStart: number,
): string | null {
  const hh = match[tailStart] ? Number.parseInt(match[tailStart]!, 10) : 0;
  const mm = match[tailStart + 1] ? Number.parseInt(match[tailStart + 1]!, 10) : 0;
  const ss = match[tailStart + 2] ? Number.parseInt(match[tailStart + 2]!, 10) : 0;
  const tz = match[tailStart + 3] ?? match[tailStart + 4];
  return resolveUtcCalendarDay(y, mo, d, hh, mm, ss, tz);
}

function parseNonIsoUtcDay(s: string): string | null {
  const ymd = s.match(SLASH_YMD_RE);
  if (ymd) {
    return resolveNonIsoMatch(
      Number.parseInt(ymd[1]!, 10),
      Number.parseInt(ymd[2]!, 10),
      Number.parseInt(ymd[3]!, 10),
      ymd,
      4,
    );
  }
  const mdy = s.match(SLASH_MDY_RE);
  if (mdy) {
    return resolveNonIsoMatch(
      Number.parseInt(mdy[3]!, 10),
      Number.parseInt(mdy[1]!, 10),
      Number.parseInt(mdy[2]!, 10),
      mdy,
      4,
    );
  }
  const monDayY = s.match(MONTH_DAY_YEAR_RE);
  if (monDayY) {
    const mo = MONTH_NAME_MAP.get(monDayY[1]!.toLowerCase());
    if (!mo) return null;
    return resolveNonIsoMatch(
      Number.parseInt(monDayY[3]!, 10),
      mo,
      Number.parseInt(monDayY[2]!, 10),
      monDayY,
      4,
    );
  }
  const dayMonY = s.match(DAY_MONTH_YEAR_RE);
  if (dayMonY) {
    const mo = MONTH_NAME_MAP.get(dayMonY[2]!.toLowerCase());
    if (!mo) return null;
    return resolveNonIsoMatch(
      Number.parseInt(dayMonY[3]!, 10),
      mo,
      Number.parseInt(dayMonY[1]!, 10),
      dayMonY,
      4,
    );
  }
  return null;
}

function parseDateIso(raw: string | undefined): string | null {
  if (!raw) return null;
  const s = raw.trim();
  if (!s) return null;
  const strictIso = safeExtractIsoDate(s);
  if (strictIso) return strictIso;
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) return null;
  return parseNonIsoUtcDay(s);
}

function colIndex(headers: string[], candidates: string[]): number {
  for (const c of candidates) {
    const idx = headers.indexOf(c);
    if (idx >= 0) return idx;
  }
  return -1;
}

function detectFormat(headers: string[]): CsvFormat {
  const hasGeneric = headers.includes('runner_label') && headers.includes('minutes') && headers.includes('billed_usd');
  if (hasGeneric) return 'generic';

  const hasGithub = (headers.includes('product') || headers.includes('sku'))
    && (headers.includes('quantity') || headers.includes('unit_type'))
    && (headers.includes('net_amount') || headers.includes('gross_amount') || headers.includes('price_per_unit'));
  if (hasGithub && (headers.includes('repository') || headers.includes('repository_slug') || headers.includes('organization') || headers.includes('owner') || headers.includes('actions_workflow') || headers.includes('sku'))) {
    const isUbiHeader = headers.includes('project') || headers.includes('resource') || headers.includes('period_start');
    if (!isUbiHeader) return 'github-actions';
  }

  const hasUbi = (headers.includes('sku') || headers.includes('resource') || headers.includes('service') || headers.includes('description') || headers.includes('product'))
    && (headers.includes('amount') || headers.includes('total') || headers.includes('cost_usd') || headers.includes('net_amount') || headers.includes('billed_usd'));
  if (hasUbi) return 'ubicloud';

  throw new CiAuditError(
    'CI_AUDIT_CSV_INVALID',
    2,
    `Unrecognized billing CSV header columns: [${headers.join(', ')}]. Expected GitHub Actions, Ubicloud, or generic (date,provider,repo,runner_label,minutes,billed_usd) columns.`,
  );
}

function normalizeSku(rawSku: string, format: CsvFormat, provider: string): string {
  const s = rawSku.trim().toLowerCase();
  if (!s) return 'unknown';
  const normProvider = provider.trim().toLowerCase();
  const norm = s.replace(/[\s-]+/g, '_');
  const isGithub = format === 'github-actions'
    || normProvider === 'github'
    || normProvider === 'github-actions'
    || normProvider === 'github_actions';
  if (isGithub) {
    if (norm === 'actions_linux_slim' || norm === 'linux_slim') return 'ubuntu-slim';
    if (
      norm === 'actions_linux'
      || norm === 'linux'
      || norm === 'ubuntu'
      || norm === 'linux_2_core'
      || norm === 'linux_2_cores'
      || norm === 'actions_linux_2_core'
      || norm === 'actions_linux_2_cores'
      || norm === 'linux_2_core_advanced'
      || norm === 'linux_2_cores_advanced'
      || norm === 'actions_linux_2_core_advanced'
      || norm === 'actions_linux_2_cores_advanced'
    ) return 'ubuntu-latest';
    if (norm === 'actions_linux_arm' || norm === 'linux_arm') return 'ubuntu-24.04-arm';
    if (
      norm === 'actions_windows'
      || norm === 'windows'
      || norm === 'windows_2_core'
      || norm === 'windows_2_cores'
      || norm === 'actions_windows_2_core'
      || norm === 'actions_windows_2_cores'
    ) return 'windows-latest';
    if (norm === 'actions_windows_arm' || norm === 'windows_arm') return 'windows-11-arm';
    if (norm === 'actions_macos' || norm === 'macos') return 'macos-latest';
    if (norm === 'actions_macos_l' || norm === 'macos_l') return 'macos-latest-large';
    if (norm === 'actions_macos_xl' || norm === 'macos_xl') return 'macos-latest-xlarge';
    const ghCores = norm.match(/^(?:actions_)?(linux|windows)_(\d+)_core(?:s)?(?:_(arm)(?:64)?)?$/);
    if (ghCores) {
      const vcpus = Number.parseInt(ghCores[2]!, 10);
      if (Number.isSafeInteger(vcpus) && vcpus >= 1 && vcpus <= MAX_RUNNER_VCPUS) {
        const osName = ghCores[1] === 'windows' ? 'windows-latest' : 'ubuntu-latest';
        const arm = ghCores[3] ? '-arm' : '';
        return `${osName}-${vcpus}-cores${arm}`;
      }
    }
  }
  const isUbicloud = format === 'ubicloud' || normProvider === 'ubicloud' || (!isGithub && s.includes('ubicloud'));
  if (isUbicloud) {
    const ubiRun = s.match(/(?:^|[^a-z0-9])(?:ubicloud[-_\s]*)?(standard|premium)[-_\s]?(\d+)(?:[-_\s]?v?cpus?)?(?:$|[^a-z0-9])/);
    if (ubiRun) {
      const vcpus = Number.parseInt(ubiRun[2]!, 10);
      if (Number.isSafeInteger(vcpus) && vcpus >= 1 && vcpus <= MAX_RUNNER_VCPUS) {
        return `ubicloud-${ubiRun[1]}-${vcpus}`;
      }
    }
  }
  return s;
}

function parseSingleCsvRows(rawText: string, sourceLabel: string): { format: CsvFormat; rows: NormalizedBillingRow[] } {
  const table = parseRfc4180Csv(rawText);
  if (table.length < 2) {
    throw new CiAuditError('CI_AUDIT_CSV_INVALID', 2, `Billing CSV "${sourceLabel}" must contain a header row and at least one data row.`);
  }
  const headers = table[0]!.map(normHeader);
  const format = detectFormat(headers);

  const idxDate = colIndex(headers, ['date', 'usage_date', 'period_start', 'billing_date', 'day', 'timestamp']);
  const idxProvider = colIndex(headers, ['provider', 'vendor']);
  const idxOrg = colIndex(headers, ['organization', 'org', 'owner', 'account', 'organization_name']);
  const idxRepo = colIndex(headers, ['repo', 'repository', 'repository_slug', 'project']);
  const idxSku = colIndex(headers, ['runner_label', 'sku', 'runner_type', 'resource', 'metric', 'description', 'service', 'product']);
  const idxProduct = colIndex(headers, ['product', 'service', 'category']);
  const idxQty = colIndex(headers, ['minutes', 'quantity', 'hours', 'usage_minutes']);
  const idxUnit = colIndex(headers, ['unit', 'unit_type']);
  const idxAmount = colIndex(headers, ['billed_usd', 'net_amount', 'amount', 'total', 'cost_usd', 'gross_amount']);
  const idxGross = colIndex(headers, ['gross_amount']);
  const idxDiscount = colIndex(headers, ['discount_amount']);
  const idxRowType = colIndex(headers, ['row_type', 'type', 'category']);

  if (idxDate < 0 || idxAmount < 0 || idxSku < 0) {
    throw new CiAuditError('CI_AUDIT_CSV_INVALID', 2, `Billing CSV "${sourceLabel}" is missing required date, sku/runner_label, or amount columns.`);
  }

  const rows: NormalizedBillingRow[] = [];
  for (let r = 1; r < table.length; r++) {
    const cells = table[r]!;
    const date = parseDateIso(cells[idxDate]);
    if (!date) {
      throw new CiAuditError('CI_AUDIT_CSV_INVALID', 2, `Billing CSV "${sourceLabel}" row ${r + 1} has invalid date "${cells[idxDate] ?? ''}".`);
    }
    const product = idxProduct >= 0 ? (cells[idxProduct] ?? '').trim().toLowerCase() : '';
    const rawSku = (cells[idxSku] ?? '').trim();
    const rawRowType = idxRowType >= 0 ? (cells[idxRowType] ?? '').trim().toLowerCase() : '';
    const billedUsd = parseRequiredMoney(cells[idxAmount]);
    if (!Number.isFinite(billedUsd)) {
      throw new CiAuditError('CI_AUDIT_CSV_INVALID', 2, `Billing CSV "${sourceLabel}" row ${r + 1} has non-numeric amount "${cells[idxAmount] ?? ''}".`);
    }

    const isNonActions = isNonActionsRow(format, product, rawSku);
    const isAdjustment = !isNonActions && (
      rawRowType === 'adjustment' || rawRowType === 'credit' || rawRowType === 'tax' || rawRowType === 'discount'
      || /\b(?:credit|discount|tax|adjustment|refund|minimum)\b/i.test(rawSku)
      || billedUsd < 0
    );
    let minutes = 0;
    if (!isNonActions && !isAdjustment) {
      const unit = idxUnit >= 0 ? (cells[idxUnit] ?? '').trim().toLowerCase() : (idxQty >= 0 && headers[idxQty] === 'hours' ? 'hours' : 'minutes');
      const isTimeUnit = !unit || unit.startsWith('min') || unit.startsWith('hour') || unit === 'hr' || unit === 'hrs' || unit === 'vcpu-hour' || unit === 'vcpu-hours' || unit.startsWith('sec');
      if (idxQty < 0) {
        if (format === 'github-actions' && idxUnit >= 0 && isTimeUnit) {
          throw new CiAuditError('CI_AUDIT_CSV_INVALID', 2, `Billing CSV "${sourceLabel}" row ${r + 1} has invalid runner usage quantity: missing quantity column for unit "${cells[idxUnit] ?? ''}".`);
        }
      } else {
        const rawQtyCell = cells[idxQty];
        if (isTimeUnit) {
          const rawQty = parseRequiredQuantity(rawQtyCell);
          if (!Number.isFinite(rawQty) || rawQty < 0) {
            throw new CiAuditError('CI_AUDIT_CSV_INVALID', 2, `Billing CSV "${sourceLabel}" row ${r + 1} has invalid runner usage quantity "${rawQtyCell ?? ''}".`);
          }
          if (rawQty > 0) {
            if (unit.startsWith('hour') || unit === 'hr' || unit === 'hrs' || unit === 'vcpu-hour' || unit === 'vcpu-hours') {
              minutes = rawQty * 60;
            } else if (unit.startsWith('sec')) {
              minutes = rawQty / 60;
            } else {
              minutes = rawQty;
            }
          }
        }
      }
    }

    // GitHub Actions CSVs can carry Gross + Discount separately when Net Amount is omitted
    let effectiveUsd = billedUsd;
    if (idxAmount === idxGross && idxDiscount >= 0) {
      const disc = parseMoney(cells[idxDiscount]);
      if (Number.isFinite(disc) && disc !== 0) effectiveUsd = billedUsd - Math.abs(disc);
    }

    const rawOrg = idxOrg >= 0 ? (cells[idxOrg] ?? '').trim() : '';
    const validOrg = rawOrg && rawOrg !== '-' && rawOrg.toLowerCase() !== 'unallocated' && rawOrg.toLowerCase() !== 'none'
      ? rawOrg
      : '';
    const rawRepo = idxRepo >= 0 ? (cells[idxRepo] ?? '').trim() : '';
    const validRepo = rawRepo && rawRepo !== '-' && rawRepo.toLowerCase() !== 'unallocated' && rawRepo.toLowerCase() !== 'none'
      ? rawRepo
      : '';
    const repo = validRepo
      ? (validRepo.includes('/') || !validOrg ? validRepo : `${validOrg}/${validRepo}`)
      : null;
    const provider = idxProvider >= 0 && (cells[idxProvider] ?? '').trim()
      ? cells[idxProvider]!.trim().toLowerCase()
      : format === 'github-actions'
        ? 'github'
        : format === 'ubicloud'
          ? 'ubicloud'
          : (product || 'custom');
    const kind: BillingRowKind = isNonActions
      ? 'non_actions'
      : isAdjustment
        ? 'adjustment'
        : rawRowType === 'unallocated' || !repo
          ? 'unallocated'
          : 'usage';

    rows.push({
      date,
      provider,
      repo,
      sku: normalizeSku(rawSku, format, provider),
      minutes,
      billedUsd: effectiveUsd,
      kind,
      sourceFormat: format,
    });
  }

  if (rows.length === 0) {
    throw new CiAuditError('CI_AUDIT_CSV_INVALID', 2, `Billing CSV "${sourceLabel}" contained zero data rows.`);
  }
  return { format, rows };
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

/** Parse one or more billing CSV files, reconcile the account ledger, and compute observed vs list rates. */
export function loadBillingCsvFiles(
  csvPaths: string[],
  opts: { targetRepos?: string[]; customRates?: Record<string, number>; startDate?: string; endDate?: string } = {},
): ParsedBillingCsv {
  const rawInputs = csvPaths.map((csvPath) => {
    try {
      const safe = assertNoUserSymlinks(path.resolve(csvPath));
      const read = readRegularFileBounded(safe, MAX_CSV_BYTES);
      if (read.oversize) {
        throw new CiAuditError('CI_AUDIT_CSV_INVALID', 2, `Billing CSV exceeds ${MAX_CSV_BYTES} byte limit: ${csvPath}`);
      }
      return { label: path.basename(csvPath), text: read.data.toString('utf8') };
    } catch (err) {
      if (err instanceof CiAuditError) throw err;
      if (err instanceof SafeReportRootError) throw new CiAuditError('CI_AUDIT_UNSAFE_OUTPUT_PATH', 2, err.message);
      throw new CiAuditError('CI_AUDIT_CSV_INVALID', 2, `Failed to read billing CSV "${csvPath}": ${(err as Error).message}`);
    }
  });
  return parseBillingCsvTexts(rawInputs, opts);
}

interface SkuAccumulator {
  provider: string;
  minutes: number;
  billedUsd: number;
  expectedUsd: number;
  allExpectedKnown: boolean;
  sawConfigRate: boolean;
  repos: Set<string>;
}

function resolveRowExpectedBaseline(
  sku: string,
  date: string,
  customRates?: Record<string, number>,
): { rate: number | null; source: 'config' | 'rates_table' | 'unknown' } {
  const safeDate = safeExtractIsoDate(date);
  const cls = classifyRunnerLabel(sku, customRates, safeDate);
  const customRate = resolveCustomRate(customRates, sku, sku.toLowerCase());
  let rate = cls.ratePerMinUsd;
  let source: 'config' | 'rates_table' | 'unknown' = customRate !== undefined
    ? 'config'
    : typeof cls.ratePerMinUsd === 'number' && Number.isFinite(cls.ratePerMinUsd)
      ? 'rates_table'
      : 'unknown';
  if (customRate === undefined && cls.isPremium && sku.startsWith('ubicloud-premium-')) {
    const stdSku = sku.replace(/^ubicloud-premium-/, 'ubicloud-standard-');
    const stdCls = classifyRunnerLabel(stdSku, customRates, safeDate);
    if (typeof stdCls.ratePerMinUsd === 'number' && Number.isFinite(stdCls.ratePerMinUsd)) {
      rate = stdCls.ratePerMinUsd;
      const stdCustom = resolveCustomRate(customRates, stdSku, stdSku.toLowerCase());
      source = stdCustom !== undefined ? 'config' : 'rates_table';
    }
  }
  return { rate: typeof rate === 'number' && Number.isFinite(rate) ? rate : null, source };
}

function buildSkuBillingSummaries(bySku: Map<string, SkuAccumulator>): SkuBillingSummary[] {
  const skuSummaries: SkuBillingSummary[] = [];
  for (const [sku, slot] of [...bySku.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const observedEffectiveRate = slot.billedUsd / slot.minutes;
    const allExpectedKnown = slot.minutes > 0 && slot.allExpectedKnown;
    const expectedListRate = allExpectedKnown
      ? Number((slot.expectedUsd / slot.minutes).toFixed(6))
      : null;
    const expectedSource: 'config' | 'rates_table' | 'unknown' = !allExpectedKnown
      ? 'unknown'
      : slot.sawConfigRate
        ? 'config'
        : 'rates_table';
    const multiplier = expectedListRate !== null && expectedListRate > 0
      ? Number((observedEffectiveRate / expectedListRate).toFixed(4))
      : null;
    const extraUsd = allExpectedKnown && slot.billedUsd > slot.expectedUsd
      ? round2(slot.billedUsd - slot.expectedUsd)
      : 0;
    skuSummaries.push({
      sku,
      provider: slot.provider,
      minutes: Number(slot.minutes.toFixed(2)),
      billedUsd: round2(slot.billedUsd),
      observedEffectiveRate: Number(observedEffectiveRate.toFixed(6)),
      expectedListRate,
      expectedSource,
      multiplier,
      extraUsd,
      repos: [...slot.repos].sort(),
    });
  }
  return skuSummaries;
}

export function parseBillingCsvTexts(
  inputs: Array<{ label: string; text: string }>,
  opts: { targetRepos?: string[]; customRates?: Record<string, number>; startDate?: string; endDate?: string } = {},
): ParsedBillingCsv {
  const formats = new Set<CsvFormat>();
  const rawRows: NormalizedBillingRow[] = [];
  for (const inp of inputs) {
    const parsed = parseSingleCsvRows(inp.text, inp.label);
    formats.add(parsed.format);
    rawRows.push(...parsed.rows);
  }

  let rawPeriodStart = rawRows[0]!.date;
  let rawPeriodEnd = rawRows[0]!.date;
  for (const r of rawRows) {
    if (r.date < rawPeriodStart) rawPeriodStart = r.date;
    if (r.date > rawPeriodEnd) rawPeriodEnd = r.date;
  }

  const rows = (opts.startDate || opts.endDate)
    ? rawRows.filter((r) => (!opts.startDate || r.date >= opts.startDate) && (!opts.endDate || r.date <= opts.endDate))
    : rawRows;
  if (rows.length === 0) {
    throw new CiAuditError(
      'CI_AUDIT_CSV_PERIOD_MISMATCH',
      2,
      `No billing CSV rows fall inside requested window (${opts.startDate ?? rawPeriodStart}..${opts.endDate ?? rawPeriodEnd}); CSV covers ${rawPeriodStart}..${rawPeriodEnd}.`,
    );
  }

  let periodStart = rows[0]!.date;
  let periodEnd = rows[0]!.date;
  for (const r of rows) {
    if (r.date < periodStart) periodStart = r.date;
    if (r.date > periodEnd) periodEnd = r.date;
  }

  const targetSet = opts.targetRepos && opts.targetRepos.length > 0
    ? new Set(opts.targetRepos.map((r) => r.toLowerCase()))
    : null;

  let accountTotal = 0;
  let matchedRepos = 0;
  let unallocatedPool = 0;
  let adjustments = 0;
  let nonActions = 0;
  let totalUsageMinutes = 0;
  let matchedUsageMinutes = 0;
  const byRepo = new Map<string, number>();
  const bySku = new Map<string, SkuAccumulator>();

  for (const r of rows) {
    accountTotal += r.billedUsd;
    if (r.kind === 'non_actions') {
      nonActions += r.billedUsd;
      continue;
    }
    if (r.kind === 'adjustment') {
      adjustments += r.billedUsd;
      continue;
    }
    if (r.minutes > 0) totalUsageMinutes += r.minutes;
    const repoNorm = r.repo?.toLowerCase() ?? null;
    const isMatched = repoNorm !== null && (!targetSet || targetSet.has(repoNorm));
    if (isMatched && r.repo) {
      matchedRepos += r.billedUsd;
      if (r.minutes > 0) matchedUsageMinutes += r.minutes;
      byRepo.set(r.repo, (byRepo.get(r.repo) ?? 0) + r.billedUsd);
    } else {
      unallocatedPool += r.billedUsd;
      if (!targetSet && r.minutes > 0) matchedUsageMinutes += r.minutes;
    }

    if (r.minutes > 0 && r.billedUsd > 0) {
      const slot = bySku.get(r.sku) ?? {
        provider: r.provider,
        minutes: 0,
        billedUsd: 0,
        expectedUsd: 0,
        allExpectedKnown: true,
        sawConfigRate: false,
        repos: new Set<string>(),
      };
      slot.minutes += r.minutes;
      slot.billedUsd += r.billedUsd;
      const baseline = resolveRowExpectedBaseline(r.sku, r.date, opts.customRates);
      if (typeof baseline.rate === 'number' && Number.isFinite(baseline.rate)) {
        slot.expectedUsd += baseline.rate * r.minutes;
        if (baseline.source === 'config') slot.sawConfigRate = true;
      } else {
        slot.allExpectedKnown = false;
      }
      if (r.repo) slot.repos.add(r.repo);
      bySku.set(r.sku, slot);
    }
  }

  const skuSummaries = buildSkuBillingSummaries(bySku);

  const byRepoUsd: Record<string, number> = {};
  for (const [repo, usd] of [...byRepo.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    byRepoUsd[repo] = round2(usd);
  }
  const reconciledSum = matchedRepos + unallocatedPool + adjustments + nonActions;
  const ledger: ReconciledLedger = {
    provider_formats: [...formats].sort(),
    period_start: periodStart,
    period_end: periodEnd,
    account_total_usd: round2(accountTotal),
    matched_repos_usd: round2(matchedRepos),
    unallocated_pool_usd: round2(unallocatedPool),
    adjustments_usd: round2(adjustments),
    non_actions_usd: round2(nonActions),
    reconciliation_delta_usd: round2(accountTotal - reconciledSum),
    by_repo_usd: byRepoUsd,
  };

  return {
    formats: [...formats].sort(),
    periodStart,
    periodEnd,
    rawPeriodStart,
    rawPeriodEnd,
    totalUsageMinutes: Number(totalUsageMinutes.toFixed(2)),
    matchedUsageMinutes: Number(matchedUsageMinutes.toFixed(2)),
    rows,
    skuSummaries,
    ledger,
  };
}

/** Enforce overlap between explicit audit window and billing CSV range; throws CI_AUDIT_CSV_PERIOD_MISMATCH on disjoint dates. */
export function assertCsvPeriodOverlap(
  windowStartIso: string,
  windowEndIso: string,
  csvPeriodStart: string,
  csvPeriodEnd: string,
): void {
  const winStartDay = windowStartIso.slice(0, 10);
  const winEndDay = windowEndIso.slice(0, 10);
  if (winEndDay < csvPeriodStart || winStartDay > csvPeriodEnd) {
    throw new CiAuditError(
      'CI_AUDIT_CSV_PERIOD_MISMATCH',
      2,
      `Requested audit window (${winStartDay}..${winEndDay}) does not overlap billing CSV range (${csvPeriodStart}..${csvPeriodEnd}). Omit explicit date flags to auto-align to the CSV, or supply a matching CSV.`,
    );
  }
}
