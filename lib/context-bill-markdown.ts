/**
 * Deterministic Markdown per-skill context-bill renderer, pack resolver, and
 * counted measured-delta ledger validator for gstack-context-bill.
 *
 * Output contains no wall-clock dates, commit SHAs, or machine-specific paths
 * so `bin/gstack-context-bill --check docs/context-bill.md` is reproducible
 * across checkouts and platforms.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { Bill, SkillBill } from "./context-bill";
import { TOKEN_DIVISOR, TOKEN_DIVISORS } from "./context-bill";

export type SkillPack = "core" | "opt-in";

/** Fallback core pack list used until `packs/skill-packs.json` is present. */
export const DEFAULT_CORE_SKILLS: readonly string[] = [
  "office-hours",
  "autoplan",
  "plan-ceo-review",
  "plan-eng-review",
  "review",
  "ship",
  "land-and-deploy",
  "captain",
  "benchmark",
  "ci-audit",
  "careful",
  "freeze",
  "unfreeze",
];

/** Default session turn counts used for cumulative cached re-read projections. */
export const RE_READ_TURNS = [10, 25] as const;

export const PENDING_DELTA_TEXT = "pending counted run";
const MEASURED_SESSION_START_TEXT =
  "That counts each skill's whole header, so it is higher than what a session really gains: the default install of v1.115.0.0 added 710 tokens to a new Claude Code session, router included. We sent the same prompt with `claude -p` with and without gstack, twice, on Claude Code 2.1.358 and `claude-opus-5-6`: 18,433 against 17,723 input tokens, then 18,603 against 17,893.";
export const DEFAULT_MEASURED_REL_PATH = "docs/context-bill-measured.json";
export const DEFAULT_PACKS_REL_PATH = "packs/skill-packs.json";

const FORBIDDEN_UNCOUNTED_RE = /\b(?:quick[-\s]?look|dev-?20|uncounted|smoke\s+check)\b/i;

export interface SkillPackCatalog {
  coreSkills: ReadonlySet<string>;
  source: string;
}

export interface MeasuredSkillDelta {
  status: "counted";
  delta: string;
  model: string;
  suite: string;
  source_label: string;
  source_url: string;
  caveat: string;
  secondary?: string;
}

export interface PendingSkillNote {
  status: "pending";
  reason: string;
  source_label: string;
  source_url: string;
}

export type MeasuredSkillEntry = MeasuredSkillDelta | PendingSkillNote;

export interface HistoricalFootnote {
  label: string;
  summary: string;
  source_label: string;
  source_url: string;
}

export interface MeasuredLedger {
  schema_version: 1;
  note: string;
  baseline_model: string;
  skills: Record<string, MeasuredSkillEntry>;
  footnotes?: HistoricalFootnote[];
}

export interface MarkdownSkillRow {
  id: string;
  skillName: string;
  displayName: string;
  pack: SkillPack;
  passiveBytes: number;
  passiveTokens: number;
  skillMdBytes: number;
  skillMdTokens: number;
  preambleBytes: number;
  preambleTokens: number;
  forcedRefsBytes: number;
  forcedRefsTokens: number;
  missingForced: string[];
  invokedBytes: number;
  invokedTokens: number;
  fullRunBytes: number;
  fullRunTokens: number;
  fullRunExtraSections: number;
  fullRunExtraRefs: number;
  fullRunExtraBytes: number;
  fullRunExtraTokens: number;
  reRead10Tokens: number;
  reRead25Tokens: number;
  measured: MeasuredSkillEntry | null;
}

export interface PackSummary {
  count: number;
  passiveBytes: number;
  passiveTokens: number;
  invokedBytes: number;
  invokedTokens: number;
  medianInvokedTokens: number;
  maxInvokedTokens: number;
  maxInvokedSkill: string | null;
  fullRunBytes: number;
  fullRunTokens: number;
  medianFullRunTokens: number;
  maxFullRunTokens: number;
  maxFullRunSkill: string | null;
}

export interface ContextBillTableData {
  exact: boolean;
  mixed: boolean;
  tokenSource: string;
  tokenEstimateErrorPct: number;
  packSource: string;
  measuredSource: string | null;
  filteredSkill: string | null;
  rows: MarkdownSkillRow[];
  rootRouter: {
    displayName: string;
    passiveBytes: number;
    passiveTokens: number;
    invokedBytes: number;
    invokedTokens: number;
  } | null;
  dedupedAliases: string[];
  coreSummary: PackSummary;
  optInSummary: PackSummary;
  totalSummary: PackSummary;
  topHeavy: MarkdownSkillRow[];
  topHeavyFullRun: MarkdownSkillRow[];
  footnotes: HistoricalFootnote[];
}

export interface RenderMarkdownOptions {
  skill?: string;
  resolvedSkillIds?: readonly string[];
  dedupedAliases?: readonly string[];
  packs?: SkillPackCatalog;
  measured?: MeasuredLedger | null;
  measuredSource?: string | null;
}

function cmpPosix(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function toPosix(rel: string): string {
  return rel.split(path.sep).join("/");
}

const LITERALLY_PREFIXED_SKILLS = new Set(["gstack-upgrade"]);

/** Normalize a skill directory or prefixed slash-command name to its canonical id. */
export function normalizeSkillKey(raw: string): string {
  const cleaned = raw.trim().replace(/^\/+/, "");
  if (LITERALLY_PREFIXED_SKILLS.has(cleaned)) return cleaned;
  if (cleaned.startsWith("gstack-") && cleaned.length > "gstack-".length) {
    return cleaned.slice("gstack-".length);
  }
  return cleaned;
}

function extractCoreList(parsed: unknown): string[] | null {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const obj = parsed as Record<string, unknown>;
  const coreObj = obj.core && typeof obj.core === "object" && !Array.isArray(obj.core)
    ? (obj.core as Record<string, unknown>)
    : null;
  const packsObj = obj.packs && typeof obj.packs === "object" && !Array.isArray(obj.packs)
    ? (obj.packs as Record<string, unknown>)
    : null;
  const packsCoreObj = packsObj?.core && typeof packsObj.core === "object" && !Array.isArray(packsObj.core)
    ? (packsObj.core as Record<string, unknown>)
    : null;
  const arrayPackCore = Array.isArray(obj.packs)
    ? (obj.packs.find(
        (p) => p && typeof p === "object" && !Array.isArray(p) && (p as Record<string, unknown>).name === "core",
      ) as Record<string, unknown> | undefined)?.skills
    : undefined;
  const candidates: unknown[] = [obj.core, coreObj?.skills, packsObj?.core, packsCoreObj?.skills, arrayPackCore];
  for (const c of candidates) {
    if (Array.isArray(c) && c.length > 0 && c.every((x) => typeof x === "string" && x.trim().length > 0)) {
      return c as string[];
    }
  }
  return null;
}

/** Load core/opt-in pack membership from `packs/skill-packs.json` when present, else core fallback. */
export function loadSkillPackCatalog(root: string, explicitPath?: string): SkillPackCatalog {
  const resolvedRoot = path.resolve(root);
  const candidate = explicitPath ? path.resolve(explicitPath) : path.join(resolvedRoot, "packs", "skill-packs.json");
  if (!fs.existsSync(candidate)) {
    if (explicitPath) throw new Error(`Pack manifest not found: ${candidate}`);
    return {
      coreSkills: new Set(DEFAULT_CORE_SKILLS),
      source: "built-in core fallback",
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(candidate, "utf8"));
  } catch (err) {
    throw new Error(`Pack manifest ${candidate} is not valid JSON: ${(err as Error).message}`);
  }
  const core = extractCoreList(parsed);
  if (!core) {
    throw new Error(`Pack manifest ${candidate} must define a non-empty core skills array`);
  }
  const rel = toPosix(path.relative(resolvedRoot, candidate));
  const source = rel && !rel.startsWith("..") && !path.isAbsolute(rel) ? rel : path.basename(candidate);
  return {
    coreSkills: new Set(core.map(normalizeSkillKey)),
    source,
  };
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === "string" && v.trim().length > 0 && !/[\r\n]/.test(v);
}

function isHttpsUrl(v: unknown): v is string {
  if (typeof v !== "string" || v.length === 0 || v !== v.trim()) return false;
  if (/[\x00-\x20\x7f<>()[\]`\\|]/.test(v)) return false;
  try {
    const parsed = new URL(v);
    return parsed.protocol === "https:" && parsed.hostname.length > 0;
  } catch {
    return false;
  }
}

function validateSkillEntry(key: string, entry: unknown, errors: string[]): void {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
    errors.push(`skills.${key}: entry must be an object`);
    return;
  }
  const e = entry as Record<string, unknown>;
  if (e.status === "counted") {
    for (const field of ["delta", "model", "suite", "source_label", "caveat"] as const) {
      if (!isNonEmptyString(e[field])) errors.push(`skills.${key}.${field}: required non-empty string`);
    }
    if (!isHttpsUrl(e.source_url)) errors.push(`skills.${key}.source_url: must be a public https:// URL`);
    if (e.secondary !== undefined && !isNonEmptyString(e.secondary)) {
      errors.push(`skills.${key}.secondary: must be a non-empty string when present`);
    }
    for (const field of ["delta", "suite", "caveat", "secondary"] as const) {
      const val = e[field];
      if (typeof val === "string" && FORBIDDEN_UNCOUNTED_RE.test(val)) {
        errors.push(`skills.${key}.${field}: contains forbidden uncounted-run marker`);
      }
    }
    return;
  }
  if (e.status === "pending") {
    for (const field of ["reason", "source_label"] as const) {
      if (!isNonEmptyString(e[field])) errors.push(`skills.${key}.${field}: required non-empty string`);
    }
    if (!isHttpsUrl(e.source_url)) errors.push(`skills.${key}.source_url: must be a public https:// URL`);
    if (typeof e.reason === "string" && FORBIDDEN_UNCOUNTED_RE.test(e.reason)) {
      errors.push(`skills.${key}.reason: contains forbidden uncounted-run marker`);
    }
    return;
  }
  errors.push(`skills.${key}.status: must be "counted" or "pending"`);
}

/** Validate the measured-delta JSON ledger, enforcing counted public sources and rejecting uncounted markers. */
export function validateMeasuredLedger(raw: unknown): string[] {
  const errors: string[] = [];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return ["ledger must be a JSON object"];
  }
  const obj = raw as Record<string, unknown>;
  if (obj.schema_version !== 1) errors.push("schema_version must be 1");
  if (!isNonEmptyString(obj.note)) errors.push("note must be a non-empty string");
  if (!isNonEmptyString(obj.baseline_model)) errors.push("baseline_model must be a non-empty string");
  if (!obj.skills || typeof obj.skills !== "object" || Array.isArray(obj.skills)) {
    errors.push("skills must be an object mapping skill ids to measured entries");
  } else {
    const seenCanonical = new Map<string, string>();
    for (const [key, entry] of Object.entries(obj.skills as Record<string, unknown>)) {
      const canonical = normalizeSkillKey(key);
      if (!canonical) {
        errors.push(`skills.${key}: skill key must not be empty`);
        validateSkillEntry(key, entry, errors);
        continue;
      }
      const prev = seenCanonical.get(canonical);
      if (prev !== undefined) {
        errors.push(`skills.${key}: duplicates canonical skill "${canonical}" already defined under "${prev}"`);
      } else {
        seenCanonical.set(canonical, key);
      }
      validateSkillEntry(key, entry, errors);
    }
  }
  if (obj.footnotes !== undefined) {
    if (!Array.isArray(obj.footnotes)) {
      errors.push("footnotes must be an array when present");
    } else {
      obj.footnotes.forEach((f, idx) => {
        if (!f || typeof f !== "object" || Array.isArray(f)) {
          errors.push(`footnotes[${idx}]: must be an object`);
          return;
        }
        const item = f as Record<string, unknown>;
        for (const field of ["label", "summary", "source_label"] as const) {
          if (!isNonEmptyString(item[field])) errors.push(`footnotes[${idx}].${field}: required non-empty string`);
        }
        if (!isHttpsUrl(item.source_url)) errors.push(`footnotes[${idx}].source_url: must be a public https:// URL`);
        if (typeof item.summary === "string" && FORBIDDEN_UNCOUNTED_RE.test(item.summary)) {
          errors.push(`footnotes[${idx}].summary: contains forbidden uncounted-run marker`);
        }
      });
    }
  }
  return errors;
}

/** Load and validate the measured-delta ledger from disk (or null when absent and not explicitly requested). */
export function loadMeasuredLedger(
  root: string,
  explicitPath?: string,
): { ledger: MeasuredLedger | null; source: string | null } {
  const resolvedRoot = path.resolve(root);
  const candidate = explicitPath
    ? path.resolve(explicitPath)
    : path.join(resolvedRoot, "docs", "context-bill-measured.json");
  if (!fs.existsSync(candidate)) {
    if (explicitPath) throw new Error(`Measured ledger not found: ${candidate}`);
    return { ledger: null, source: null };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(candidate, "utf8"));
  } catch (err) {
    throw new Error(`Measured ledger ${candidate} is not valid JSON: ${(err as Error).message}`);
  }
  const errors = validateMeasuredLedger(parsed);
  if (errors.length > 0) {
    throw new Error(`Measured ledger ${candidate} is invalid:\n  ${errors.join("\n  ")}`);
  }
  const rel = toPosix(path.relative(resolvedRoot, candidate));
  const source = rel && !rel.startsWith("..") && !path.isAbsolute(rel) ? rel : path.basename(candidate);
  return { ledger: parsed as MeasuredLedger, source };
}

function summarizeRows(rows: readonly MarkdownSkillRow[]): PackSummary {
  const count = rows.length;
  const passiveBytes = rows.reduce((n, r) => n + r.passiveBytes, 0);
  const passiveTokens = rows.reduce((n, r) => n + r.passiveTokens, 0);
  const invokedBytes = rows.reduce((n, r) => n + r.invokedBytes, 0);
  const invokedTokens = rows.reduce((n, r) => n + r.invokedTokens, 0);
  const fullRunBytes = rows.reduce((n, r) => n + r.fullRunBytes, 0);
  const fullRunTokens = rows.reduce((n, r) => n + r.fullRunTokens, 0);
  if (count === 0) {
    return {
      count: 0,
      passiveBytes: 0,
      passiveTokens: 0,
      invokedBytes: 0,
      invokedTokens: 0,
      medianInvokedTokens: 0,
      maxInvokedTokens: 0,
      maxInvokedSkill: null,
      fullRunBytes: 0,
      fullRunTokens: 0,
      medianFullRunTokens: 0,
      maxFullRunTokens: 0,
      maxFullRunSkill: null,
    };
  }
  const sortedInv = [...rows].sort((a, b) => a.invokedTokens - b.invokedTokens || cmpPosix(a.id, b.id));
  const sortedFull = [...rows].sort((a, b) => a.fullRunTokens - b.fullRunTokens || cmpPosix(a.id, b.id));
  const mid = Math.floor(count / 2);
  const medianInvokedTokens =
    count % 2 === 1
      ? sortedInv[mid].invokedTokens
      : Math.round((sortedInv[mid - 1].invokedTokens + sortedInv[mid].invokedTokens) / 2);
  const medianFullRunTokens =
    count % 2 === 1
      ? sortedFull[mid].fullRunTokens
      : Math.round((sortedFull[mid - 1].fullRunTokens + sortedFull[mid].fullRunTokens) / 2);
  const heaviest = rows.reduce((best, r) =>
    r.invokedTokens > best.invokedTokens ||
    (r.invokedTokens === best.invokedTokens &&
      (r.invokedBytes > best.invokedBytes || (r.invokedBytes === best.invokedBytes && cmpPosix(r.id, best.id) < 0)))
      ? r
      : best,
  );
  const heaviestFull = rows.reduce((best, r) =>
    r.fullRunTokens > best.fullRunTokens ||
    (r.fullRunTokens === best.fullRunTokens &&
      (r.fullRunBytes > best.fullRunBytes || (r.fullRunBytes === best.fullRunBytes && cmpPosix(r.id, best.id) < 0)))
      ? r
      : best,
  );
  return {
    count,
    passiveBytes,
    passiveTokens,
    invokedBytes,
    invokedTokens,
    medianInvokedTokens,
    maxInvokedTokens: heaviest.invokedTokens,
    maxInvokedSkill: heaviest.displayName,
    fullRunBytes,
    fullRunTokens,
    medianFullRunTokens,
    maxFullRunTokens: heaviestFull.fullRunTokens,
    maxFullRunSkill: heaviestFull.displayName,
  };
}

function isSymlinkPath(p: string): boolean {
  try {
    return fs.lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
}

function preferCanonicalEntry(current: SkillBill, candidate: SkillBill, realDir: string): boolean {
  const curLink = isSymlinkPath(current.dir);
  const candLink = isSymlinkPath(candidate.dir);
  if (curLink !== candLink) return !candLink;
  const realBase = path.basename(realDir);
  const curMatchesReal = path.basename(current.dir) === realBase;
  const candMatchesReal = path.basename(candidate.dir) === realBase;
  if (curMatchesReal !== candMatchesReal) return candMatchesReal;
  return cmpPosix(candidate.name, current.name) < 0;
}

function buildMeasuredIndex(ledger: MeasuredLedger | null): Map<string, MeasuredSkillEntry> {
  const index = new Map<string, MeasuredSkillEntry>();
  if (!ledger) return index;
  for (const [key, entry] of Object.entries(ledger.skills)) {
    index.set(key, entry);
    const canonical = normalizeSkillKey(key);
    if (canonical && !index.has(canonical)) index.set(canonical, entry);
  }
  return index;
}

function lookupMeasured(
  index: ReadonlyMap<string, MeasuredSkillEntry>,
  id: string,
  skillName: string,
): MeasuredSkillEntry | null {
  for (const key of [id, skillName, normalizeSkillKey(id), normalizeSkillKey(skillName)]) {
    const hit = index.get(key);
    if (hit !== undefined) return hit;
  }
  return null;
}

/** Build structured per-skill context-bill table data for every shipped top-level skill. */
export function buildContextBillTableData(
  bill: Bill,
  options: RenderMarkdownOptions = {},
): ContextBillTableData {
  const packs = options.packs ?? loadSkillPackCatalog(bill.root);
  const loadedMeasured =
    options.measured !== undefined
      ? { ledger: options.measured, source: options.measuredSource ?? null }
      : loadMeasuredLedger(bill.root);

  let rootRouterSkill: SkillBill | null = null;
  const topLevelCandidates: { skill: SkillBill; id: string }[] = [];
  for (const s of bill.skills) {
    const rel = toPosix(path.relative(bill.root, s.dir));
    if (rel === "" || rel === "_gstack-command") {
      if (!rootRouterSkill || rel === "") rootRouterSkill = s;
      continue;
    }
    if (rel.includes("/")) continue;
    topLevelCandidates.push({ skill: s, id: rel });
  }

  const canonicalByReal = new Map<string, { skill: SkillBill; id: string }>();
  for (const entry of topLevelCandidates) {
    let real: string;
    try {
      real = fs.realpathSync(entry.skill.dir);
    } catch {
      real = entry.skill.dir;
    }
    const existing = canonicalByReal.get(real);
    if (!existing || preferCanonicalEntry(existing.skill, entry.skill, real)) {
      canonicalByReal.set(real, entry);
    }
  }

  const keptIds = new Set([...canonicalByReal.values()].map((e) => e.id));
  const aliasToCanonicalId = new Map<string, string>();
  const computedAliases = topLevelCandidates
    .filter((e) => !keptIds.has(e.id))
    .map((e) => {
      let target = "";
      try {
        const real = fs.realpathSync(e.skill.dir);
        const canonical = canonicalByReal.get(real);
        if (canonical) aliasToCanonicalId.set(normalizeSkillKey(e.id), canonical.id);
        target = canonical?.id ?? path.basename(real);
      } catch {
        target = "";
      }
      return target ? `${e.id} -> ${target}` : e.id;
    })
    .sort(cmpPosix);
  const dedupedAliases =
    options.dedupedAliases && options.dedupedAliases.length > 0
      ? [...options.dedupedAliases].sort(cmpPosix)
      : computedAliases;
  const measuredIndex = buildMeasuredIndex(loadedMeasured.ledger);

  let rows: MarkdownSkillRow[] = [...canonicalByReal.values()].map(({ skill, id }) => {
    const skillName = skill.frontmatterName ?? id;
    const displayName =
      skillName !== id
        ? `${formatCodeCell("/" + skillName)} (${formatCodeCell(id)})`
        : formatCodeCell("/" + id);
    const isCore = packs.coreSkills.has(normalizeSkillKey(id)) || packs.coreSkills.has(normalizeSkillKey(skillName));
    const passiveTokens = Math.round(skill.frontmatterTokens);
    const skillMdTokens = Math.round(skill.skillMdTokens);
    const preambleBytes = skill.forcedPreamble?.bytes ?? 0;
    const preambleTokens = Math.round(skill.forcedPreamble?.tokens ?? 0);
    const forcedRefsBytes = skill.forcedRefs.reduce((n, r) => n + r.bytes, 0);
    const forcedRefsTokens = Math.round(skill.forcedRefs.reduce((n, r) => n + r.tokens, 0));
    const missingForced: string[] = [
      ...(skill.forcedPreamble?.missing ? [skill.forcedPreamble.path] : []),
      ...skill.forcedRefs.filter((r) => r.missing).map((r) => r.path),
    ];
    const invokedTokens = Math.round(skill.invokedTokens);
    const fullRunTokens = Math.round(skill.fullRunTokens);
    const fullRunExtraSections = skill.fullRunExtraRefs.filter((r) => r.kind === "section").length;
    const fullRunExtraRefs = skill.fullRunExtraRefs.filter((r) => r.kind === "ref").length;
    const fullRunExtraBytes = Math.max(0, skill.fullRunBytes - skill.invokedBytes);
    const fullRunExtraTokens = Math.max(0, fullRunTokens - invokedTokens);
    return {
      id,
      skillName,
      displayName,
      pack: isCore ? "core" : "opt-in",
      passiveBytes: skill.frontmatterBytes,
      passiveTokens,
      skillMdBytes: skill.skillMdBytes,
      skillMdTokens,
      preambleBytes,
      preambleTokens,
      forcedRefsBytes,
      forcedRefsTokens,
      missingForced,
      invokedBytes: skill.invokedBytes,
      invokedTokens,
      fullRunBytes: skill.fullRunBytes,
      fullRunTokens,
      fullRunExtraSections,
      fullRunExtraRefs,
      fullRunExtraBytes,
      fullRunExtraTokens,
      reRead10Tokens: invokedTokens * RE_READ_TURNS[0],
      reRead25Tokens: invokedTokens * RE_READ_TURNS[1],
      measured: lookupMeasured(measuredIndex, id, skillName),
    };
  });

  const filteredSkill = options.skill ? options.skill.trim() : null;
  if (options.resolvedSkillIds) {
    const allowed = new Set(options.resolvedSkillIds);
    rows = rows.filter((r) => allowed.has(r.id));
  } else if (filteredSkill) {
    const target = normalizeSkillKey(filteredSkill);
    const aliasCanonical = aliasToCanonicalId.get(target);
    rows = rows.filter(
      (r) =>
        r.id === filteredSkill ||
        r.skillName === filteredSkill ||
        normalizeSkillKey(r.id) === target ||
        normalizeSkillKey(r.skillName) === target ||
        (aliasCanonical !== undefined && r.id === aliasCanonical),
    );
  }

  rows.sort((a, b) => b.invokedTokens - a.invokedTokens || b.invokedBytes - a.invokedBytes || cmpPosix(a.id, b.id));

  const coreRows = rows.filter((r) => r.pack === "core");
  const optInRows = rows.filter((r) => r.pack === "opt-in");
  const rootRouter = rootRouterSkill
    ? {
        displayName: `/${rootRouterSkill.frontmatterName ?? "gstack"}`,
        passiveBytes: rootRouterSkill.frontmatterBytes,
        passiveTokens: Math.round(rootRouterSkill.frontmatterTokens),
        invokedBytes: rootRouterSkill.invokedBytes,
        invokedTokens: Math.round(rootRouterSkill.invokedTokens),
      }
    : null;

  return {
    exact: bill.tokenEstimateErrorPct === 0,
    mixed: bill.tokenSource.startsWith("mixed: "),
    tokenSource: bill.tokenSource,
    tokenEstimateErrorPct: bill.tokenEstimateErrorPct,
    packSource: packs.source,
    measuredSource: loadedMeasured.source,
    filteredSkill,
    rows,
    rootRouter,
    dedupedAliases,
    coreSummary: summarizeRows(coreRows),
    optInSummary: summarizeRows(optInRows),
    totalSummary: summarizeRows(rows),
    topHeavy: rows.slice(0, 10),
    topHeavyFullRun: [...rows]
      .sort((a, b) => b.fullRunTokens - a.fullRunTokens || b.fullRunBytes - a.fullRunBytes || cmpPosix(a.id, b.id))
      .slice(0, 10),
    footnotes: loadedMeasured.ledger?.footnotes ?? [],
  };
}

function fmtInt(n: number): string {
  const rounded = Math.round(n);
  const sign = rounded < 0 ? "-" : "";
  return sign + String(Math.abs(rounded)).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

function fmtBytesCompact(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${fmtInt(bytes)} B`;
}

function fmtTokExactness(tokens: number, exact: boolean): string {
  return `${exact ? "" : "~"}${fmtInt(tokens)} tok`;
}

function fmtSizeCell(bytes: number, tokens: number, exact: boolean): string {
  return `${fmtBytesCompact(bytes)} (${fmtTokExactness(tokens, exact)})`;
}

function sanitizeInline(text: string): string {
  return text.replace(/[\r\n]+/g, " ").trim();
}

function escapePipe(text: string): string {
  return sanitizeInline(text).replaceAll("\\", "\\\\").replaceAll("|", "\\|");
}

function escapeLinkLabel(text: string): string {
  return sanitizeInline(text)
    .replaceAll("\\", "\\\\")
    .replaceAll("[", "\\[")
    .replaceAll("]", "\\]")
    .replaceAll("|", "\\|");
}

function formatCodeSpan(text: string): string {
  const clean = sanitizeInline(text);
  const runs = clean.match(/`+/g) ?? [];
  const maxRun = runs.reduce((m, r) => Math.max(m, r.length), 0);
  const fence = "`".repeat(maxRun + 1);
  const pad = clean.startsWith("`") || clean.endsWith("`") || clean.startsWith(" ") || clean.endsWith(" ") ? " " : "";
  return `${fence}${pad}${clean}${pad}${fence}`;
}

function formatCodeCell(text: string): string {
  return formatCodeSpan(text).replaceAll("|", "\\|");
}

function formatInvokedBreakdown(row: MarkdownSkillRow, exact: boolean): string {
  const parts: string[] = [];
  if (row.preambleBytes > 0) parts.push(`+${fmtBytesCompact(row.preambleBytes)} preamble`);
  if (row.forcedRefsBytes > 0) parts.push(`+${fmtBytesCompact(row.forcedRefsBytes)} refs`);
  if (row.missingForced.length > 0) {
    parts.push(`missing: ${row.missingForced.map(formatCodeCell).join(", ")}`);
  }
  const base = fmtSizeCell(row.invokedBytes, row.invokedTokens, exact);
  return parts.length ? `${base}; ${parts.join(", ")}` : base;
}

function formatFullRunBreakdown(row: MarkdownSkillRow, exact: boolean): string {
  const parts: string[] = [];
  if (row.fullRunExtraSections > 0) {
    parts.push(`+${row.fullRunExtraSections} ${row.fullRunExtraSections === 1 ? "section" : "sections"}`);
  }
  if (row.fullRunExtraRefs > 0) {
    parts.push(`+${row.fullRunExtraRefs} ${row.fullRunExtraRefs === 1 ? "ref" : "refs"}`);
  }
  const base = fmtSizeCell(row.fullRunBytes, row.fullRunTokens, exact);
  return parts.length ? `${base}; ${parts.join(", ")}` : base;
}

function renderHeaderAndSummary(data: ContextBillTableData): string[] {
  const { exact } = data;
  const lines: string[] = [
    "# Per-skill context bill",
    "",
    "Per-skill token cost for every shipped top-level Claude-host gstack skill (non-Claude-host-only skills such as `/claude-code` have no top-level `SKILL.md` here): passive frontmatter loaded at session start, " +
      "entry-file invoked body (`SKILL.md` plus forced `sections/preamble.md` and eager references), **Full run** (entry payload plus all remaining `sections/**/*.md` and transitively referenced in-skill `.md` files read during execution, deduplicated), " +
      "entry-file cumulative cached re-read tokens over 10-turn and 25-turn sessions, and counted public head-to-head results against plain Claude Opus.",
    "",
    "Generated deterministically by `bun --no-env-file --config=/dev/null --tsconfig-override=/dev/null bin/gstack-context-bill --write docs/context-bill.md` at each release, so it describes the last released version.",
    "",
  ];
  const tokenLine = exact
    ? `**Token mode:** Exact (${data.tokenSource}). Bytes are exact.`
    : data.mixed
      ? `**Token mode:** Mixed (${data.tokenSource}); estimated items carry up to ±${data.tokenEstimateErrorPct}% single-file error. Bytes are exact.`
      : `**Token mode:** Offline estimate (calibrated bytes/token per content class; 7.4% mean per-file error, <0.5% bias, up to ±${data.tokenEstimateErrorPct}% worst single file). Run \`bin/gstack-context-bill --exact --markdown\` for exact Anthropic \`count_tokens\` counts. Bytes are exact.`;
  lines.push(tokenLine, "");

  const measuredRef = data.measuredSource
    ? data.measuredSource === DEFAULT_MEASURED_REL_PATH
      ? ` · **Measured delta ledger:** [${data.measuredSource}](${path.posix.basename(data.measuredSource)})`
      : ` · **Measured delta ledger:** ${formatCodeSpan(data.measuredSource)}`
    : "";
  lines.push(`**Pack classification source:** ${formatCodeSpan(data.packSource)}${measuredRef}.`, "");

  if (data.filteredSkill) {
    const s = data.totalSummary;
    const heaviest =
      s.maxInvokedSkill !== null ? `${fmtTokExactness(s.maxInvokedTokens, exact)} (${s.maxInvokedSkill})` : "—";
    const heaviestFull =
      s.maxFullRunSkill !== null ? `${fmtTokExactness(s.maxFullRunTokens, exact)} (${s.maxFullRunSkill})` : "—";
    lines.push(
      `## Selection summary (filtered to ${formatCodeSpan(data.filteredSkill)})`,
      "",
      "| Scope | Skills | Passive frontmatter | Invoked body sum | Median invoked body | Heaviest invoked body | Full run sum | Heaviest full run |",
      "|---|---:|---:|---:|---:|---:|---:|---:|",
      `| **Selected skill** | ${s.count} | ${fmtSizeCell(s.passiveBytes, s.passiveTokens, exact)} | ${fmtSizeCell(s.invokedBytes, s.invokedTokens, exact)} | ${s.count ? fmtTokExactness(s.medianInvokedTokens, exact) : "—"} | ${heaviest} | ${fmtSizeCell(s.fullRunBytes, s.fullRunTokens, exact)} | ${heaviestFull} |`,
      "",
    );
    return lines;
  }

  lines.push(
    "## Summary totals",
    "",
    "| Pack | Skills | Passive frontmatter | Invoked body sum | Median invoked body | Heaviest invoked body | Full run sum | Heaviest full run |",
    "|---|---:|---:|---:|---:|---:|---:|---:|",
  );
  const summaryRows: [string, PackSummary][] = [
    ["**Core (`core`)**", data.coreSummary],
    ["**Opt-in (`opt-in`)**", data.optInSummary],
    ["**Total shipped top-level catalog**", data.totalSummary],
  ];
  for (const [label, s] of summaryRows) {
    const heaviest =
      s.maxInvokedSkill !== null ? `${fmtTokExactness(s.maxInvokedTokens, exact)} (${s.maxInvokedSkill})` : "—";
    const heaviestFull =
      s.maxFullRunSkill !== null ? `${fmtTokExactness(s.maxFullRunTokens, exact)} (${s.maxFullRunSkill})` : "—";
    lines.push(
      `| ${label} | ${s.count} | ${fmtSizeCell(s.passiveBytes, s.passiveTokens, exact)} | ${fmtSizeCell(s.invokedBytes, s.invokedTokens, exact)} | ${s.count ? fmtTokExactness(s.medianInvokedTokens, exact) : "—"} | ${heaviest} | ${fmtSizeCell(s.fullRunBytes, s.fullRunTokens, exact)} | ${heaviestFull} |`,
    );
  }
  lines.push("");

  if (data.totalSummary.passiveTokens > 0 && data.coreSummary.count > 0 && data.optInSummary.count > 0) {
    const savedPackTok = data.totalSummary.passiveTokens - data.coreSummary.passiveTokens;
    const savedPackPct = Math.round((savedPackTok / data.totalSummary.passiveTokens) * 100);
    const upgradeRow = data.rows.find((r) => r.id === "gstack-upgrade" && r.pack === "opt-in");
    let phrasing: string;
    let sessionStart: string | null = null;
    if (data.packSource === "built-in core fallback") {
      phrasing = `Using only the core subset (${data.coreSummary.count} skills) instead of all ${data.totalSummary.count} shipped top-level skills would cut passive session-start frontmatter by ${fmtTokExactness(savedPackTok, exact)} (${savedPackPct}%).`;
    } else if (upgradeRow) {
      const installedCount = data.coreSummary.count + 1;
      const omittedCount = data.totalSummary.count - installedCount;
      const installedPassiveTok = data.coreSummary.passiveTokens + upgradeRow.passiveTokens;
      const savedInstallTok = data.totalSummary.passiveTokens - installedPassiveTok;
      const savedInstallPct = Math.round((savedInstallTok / data.totalSummary.passiveTokens) * 100);
      phrasing = `Default \`./setup\` installs the Core pack (${data.coreSummary.count} skills) plus always-enabled \`/gstack-upgrade\` (${installedCount} top-level skills; ${omittedCount} opt-in skills omitted), cutting passive session-start frontmatter by ${fmtTokExactness(savedInstallTok, exact)} (${savedInstallPct}%) vs all ${data.totalSummary.count} shipped top-level skills (pack membership alone: ${data.coreSummary.count} core vs ${data.totalSummary.count} total is ${fmtTokExactness(savedPackTok, exact)}, ${savedPackPct}%).`;
      const approx = exact ? "" : "~";
      sessionStart = `By file size, core currently loads ${approx}${fmtInt(data.coreSummary.passiveTokens)} tokens of passive frontmatter at session start (${approx}${fmtInt(installedPassiveTok)} tokens including \`/gstack-upgrade\`, cutting passive overhead by ${savedInstallPct}% compared with all ${data.totalSummary.count} shipped top-level skills). ${MEASURED_SESSION_START_TEXT}`;
    } else {
      phrasing = `Pack membership comparison: the Core pack (${data.coreSummary.count} skills) vs all ${data.totalSummary.count} shipped top-level skills differs by ${fmtTokExactness(savedPackTok, exact)} (${savedPackPct}%) of passive session-start frontmatter.`;
    }
    lines.push(phrasing, "");
    if (sessionStart) lines.push(sessionStart, "");
  }

  if (data.rootRouter) {
    lines.push(
      `Root router \`SKILL.md\` (${formatCodeSpan(data.rootRouter.displayName)}, installed as \`_gstack-command\`): ${fmtSizeCell(data.rootRouter.passiveBytes, data.rootRouter.passiveTokens, exact)} passive, ${fmtSizeCell(data.rootRouter.invokedBytes, data.rootRouter.invokedTokens, exact)} body (tracked separately from the ${data.totalSummary.count} top-level skills).`,
      "",
    );
  }
  return lines;
}

function renderTopHeavySection(data: ContextBillTableData): string[] {
  const { exact } = data;
  const lines: string[] = [
    `## Top ${data.topHeavy.length} heaviest invoked bodies`,
    "",
    "| Rank | Skill | Pack | `SKILL.md` | Forced preamble & refs | Invoked body | Full run | 10-turn re-read | 25-turn re-read |",
    "|---:|---|---|---:|---:|---:|---:|---:|---:|",
  ];
  data.topHeavy.forEach((r, idx) => {
    const forcedBytes = r.preambleBytes + r.forcedRefsBytes;
    const forcedTokens = r.preambleTokens + r.forcedRefsTokens;
    const forcedCell = forcedBytes > 0 ? fmtSizeCell(forcedBytes, forcedTokens, exact) : "0 B (0 tok)";
    lines.push(
      `| ${idx + 1} | ${r.displayName} | ${r.pack} | ${fmtSizeCell(r.skillMdBytes, r.skillMdTokens, exact)} | ${forcedCell} | ${fmtSizeCell(r.invokedBytes, r.invokedTokens, exact)} | ${fmtSizeCell(r.fullRunBytes, r.fullRunTokens, exact)} | ${fmtTokExactness(r.reRead10Tokens, exact)} | ${fmtTokExactness(r.reRead25Tokens, exact)} |`,
    );
  });
  lines.push("");
  return lines;
}

function renderTopHeavyFullRunSection(data: ContextBillTableData): string[] {
  const { exact } = data;
  const lines: string[] = [
    `## Top ${data.topHeavyFullRun.length} heaviest full runs`,
    "",
    "Ranked by full-run tokens descending: entry-file invoked body plus all remaining `sections/**/*.md` and transitively referenced in-skill `.md` files (deduplicated; see [Methodology](#methodology)).",
    "",
    "| Rank | Skill | Pack | Invoked body | Additional sections & refs | Full run |",
    "|---:|---|---|---:|---:|---:|",
  ];
  data.topHeavyFullRun.forEach((r, idx) => {
    const extraCount = r.fullRunExtraSections + r.fullRunExtraRefs;
    const extraCell =
      extraCount > 0
        ? `${fmtSizeCell(r.fullRunExtraBytes, r.fullRunExtraTokens, exact)} (${extraCount} ${extraCount === 1 ? "file" : "files"})`
        : "0 B (0 tok)";
    lines.push(
      `| ${idx + 1} | ${r.displayName} | ${r.pack} | ${fmtSizeCell(r.invokedBytes, r.invokedTokens, exact)} | ${extraCell} | ${fmtSizeCell(r.fullRunBytes, r.fullRunTokens, exact)} |`,
    );
  });
  lines.push("");
  return lines;
}

function renderSkillsAndNotes(data: ContextBillTableData): string[] {
  const { exact, rows } = data;
  const noteEntries: { num: number; row: MarkdownSkillRow; entry: MeasuredSkillEntry }[] = [];
  const noteNumById = new Map<string, number>();
  for (const r of rows) {
    if (r.measured) {
      const num = noteEntries.length + 1;
      noteEntries.push({ num, row: r, entry: r.measured });
      noteNumById.set(r.id, num);
    }
  }

  const tableHeading = data.filteredSkill ? "## Selected skill" : "## All shipped top-level skills";
  const lines: string[] = [
    tableHeading,
    "",
    "Sorted by invoked body tokens descending (tie-broken by invoked bytes descending, then skill folder name). " +
      "`Invoked body` measures the entry payload (`SKILL.md` + forced `sections/preamble.md` + eager `references/*.md`). " +
      "`Full run` adds every remaining `sections/**/*.md` in the skill folder plus every other in-skill `.md` file transitively referenced outside fenced code blocks (excluding `test/` fixtures and foreign host files, deduplicated by real path). " +
      `Cumulative re-read columns apply \`invoked_tokens × ${RE_READ_TURNS[0]}\` and \`invoked_tokens × ${RE_READ_TURNS[1]}\` to the entry-file invoked body only.`,
    "",
    "| Skill | Pack | Passive frontmatter | Invoked body | Full run | 10-turn re-read | 25-turn re-read | Measured delta vs plain Opus |",
    "|---|---|---:|---:|---:|---:|---:|---|",
  ];
  for (const r of rows) {
    let deltaCell = PENDING_DELTA_TEXT;
    const noteNum = noteNumById.get(r.id);
    if (r.measured && noteNum !== undefined) {
      const link = `[${escapeLinkLabel(r.measured.source_label)}](${r.measured.source_url})`;
      if (r.measured.status === "counted") {
        const extra = r.measured.secondary ? `; ${escapePipe(r.measured.secondary)}` : "";
        deltaCell = `${escapePipe(r.measured.delta)}${extra} (${link}; [note ${noteNum}](#measured-eval-notes))`;
      } else {
        deltaCell = `${PENDING_DELTA_TEXT} (${link}; [note ${noteNum}](#measured-eval-notes))`;
      }
    }
    lines.push(
      `| ${r.displayName} | ${r.pack} | ${fmtSizeCell(r.passiveBytes, r.passiveTokens, exact)} | ${formatInvokedBreakdown(r, exact)} | ${formatFullRunBreakdown(r, exact)} | ${fmtTokExactness(r.reRead10Tokens, exact)} | ${fmtTokExactness(r.reRead25Tokens, exact)} | ${deltaCell} |`,
    );
  }
  lines.push("", "## Measured eval notes", "");

  if (noteEntries.length === 0) {
    lines.push(
      data.filteredSkill
        ? "No counted public head-to-head run is recorded for this skill; it defaults to `pending counted run`."
        : "No counted public head-to-head runs are recorded in the ledger yet; every skill defaults to `pending counted run`.",
      "",
    );
  } else {
    for (const { num, row, entry } of noteEntries) {
      const link = `[${escapeLinkLabel(entry.source_label)}](${entry.source_url})`;
      if (entry.status === "counted") {
        const sec = entry.secondary ? ` Secondary model arm: ${sanitizeInline(entry.secondary)}.` : "";
        lines.push(
          `${num}. **${row.displayName}** (${link}, baseline ${formatCodeSpan(entry.model)}, ${sanitizeInline(entry.suite)}): ${sanitizeInline(entry.delta)}.${sec} Caveats: ${sanitizeInline(entry.caveat)}`,
        );
      } else {
        lines.push(
          `${num}. **${row.displayName}** (${link}): ${PENDING_DELTA_TEXT} — ${sanitizeInline(entry.reason)}`,
        );
      }
    }
    lines.push("");
  }

  if (!data.filteredSkill && data.footnotes.length > 0) {
    lines.push("### Pack-level and historical context (not attributed to individual active skills)", "");
    for (const fn of data.footnotes) {
      const link = `[${escapeLinkLabel(fn.source_label)}](${fn.source_url})`;
      lines.push(`- **${sanitizeInline(fn.label)}** (${link}): ${sanitizeInline(fn.summary)}`);
    }
    lines.push("");
  }
  return lines;
}

function renderMethodologySection(data: ContextBillTableData): string[] {
  const divisorList = Object.entries(TOKEN_DIVISORS)
    .map(([k, v]) => "`" + k + "` /" + v)
    .join(", ");
  const coreList = DEFAULT_CORE_SKILLS
    .map((s) => (s === "ship" ? "`/gstack-ship` (`ship`)" : "`/" + s + "`"))
    .join(", ");
  const measuredLink =
    data.measuredSource === DEFAULT_MEASURED_REL_PATH || !data.measuredSource
      ? `[${DEFAULT_MEASURED_REL_PATH}](${path.posix.basename(DEFAULT_MEASURED_REL_PATH)})`
      : formatCodeSpan(data.measuredSource);
  return [
    "## Methodology",
    "",
    "- **Passive frontmatter:** exact UTF-8 byte length of each skill's YAML `--- ... ---` frontmatter block loaded into the host skill scanner at session start. Excludes each host's own per-skill XML/JSON wrapper, which varies by client.",
    "- **Invoked body:** exact UTF-8 bytes of `SKILL.md` plus any forced `sections/preamble.md` (when `SKILL.md` invokes `gstack-skill-load preamble` or instructs reading `sections/preamble.md`) plus any eager `references/*.md` marked `for every invocation`. Measures the entry-file payload only; deferred workflow files appear in the `Full run` column.",
    "- **Full run:** deterministic in-skill ceiling computed as `unique(SKILL.md ∪ forced_preamble ∪ eager_refs ∪ sections/**/*.md ∪ transitive_in_skill_refs)`. Starts from the entry payload, adds every remaining `sections/**/*.md` file inside the skill directory, and then transitively includes every other in-skill `.md` file whose skill-relative path appears outside fenced code blocks in any already-included file (such as `review/specialists/cross-cutting.md`, `autoplan/DRIVER.md`, `qa/templates/*.md`, and `digital-twin/references/*.md`). Deduplicates by canonical real path so `sections/preamble.md` and eager references are never double-counted, and excludes `test/`/`tests/` fixture folders and root foreign-host files (`AGENTS.md`, etc.). Conditional branches may load a subset in a given session; cross-skill reads (for example `/gstack-ship` loading `review/specialists/cross-cutting.md`, or `/autoplan` invoking phase skills) and the opt-in shared `references/preamble-full.md` stay under their owning skill or shared doc rather than double-counting across rows.",
    `- **Token estimation & error band:** offline estimates divide exact bytes by calibrated per-content-class divisors (${divisorList}, fallback /${TOKEN_DIVISOR}; binary units \`1 KB = 1,024 B\`). Across the 219-file calibration corpus, offline estimates have 7.4% mean per-file error, <0.5% systematic bias, and up to ±${data.tokenEstimateErrorPct || 40}% worst-case single-file error (dense path/table files). Token sub-components sum before rounding, so displayed sub-columns may differ from their total by ±1 tok under offline estimates. Passing \`--exact\` replaces estimates with live Anthropic \`count_tokens\` counts and drops the \`~\` prefix.`,
    `- **Cumulative multi-turn re-read cost:** \`10-turn re-read = invoked_tokens × ${RE_READ_TURNS[0]}\` and \`25-turn re-read = invoked_tokens × ${RE_READ_TURNS[1]}\` (computed from each row's rounded entry-file invoked token count). Once a skill loads into conversation context, every later turn re-sends that entry body as cached input tokens until compaction or session end — so a ~15,000-token invoked skill becomes ~150,000 cached input tokens across 10 follow-up turns and ~375,000 across 25 turns. These projections cover the entry-file invoked body only, not full-conversation cost after workflow sections load; real session spend also includes any \`sections/*.md\` and \`references/*.md\` read during execution (conditional or required once a workflow begins) and varies with cache hit rates and compaction timing.`,
    `- **Pack classification:** reads \`${DEFAULT_PACKS_REL_PATH}\` when present; otherwise falls back to the core list (${coreList}). All other shipped top-level skills are labeled \`opt-in\`. Directory symlink aliases pointing to another shipped skill are deduplicated to their canonical folder.`,
    `- **Measured delta vs plain Opus:** sourced exclusively from ${measuredLink}, which records only counted public head-to-head runs against plain Claude Opus with public links and full suite caveats (exploratory quick-looks and uncounted runs are excluded). Every unmeasured active skill defaults to \`${PENDING_DELTA_TEXT}\`. Safety guardrails (\`/careful\`, \`/freeze\`, \`/unfreeze\`, \`/guard\`) are kept as safety guards per [inventory.md](inventory.md) and have no counted head-to-head Opus delta.`,
    "",
    "### Regenerating and checking",
    "",
    "```bash",
    "bun --no-env-file --config=/dev/null --tsconfig-override=/dev/null bin/gstack-context-bill --markdown                     # print table to stdout",
    "bun --no-env-file --config=/dev/null --tsconfig-override=/dev/null bin/gstack-context-bill --write docs/context-bill.md   # regenerate docs/context-bill.md",
    "bun --no-env-file --config=/dev/null --tsconfig-override=/dev/null bin/gstack-context-bill --check docs/context-bill.md   # exit 1 if docs/context-bill.md drifted",
    "bun --no-env-file --config=/dev/null --tsconfig-override=/dev/null bin/gstack-context-bill --exact --markdown             # opt-in live Anthropic count_tokens",
    "```",
    "",
  ];
}

/** Render the deterministic Markdown context-bill report from precomputed table data. */
export function renderContextBillMarkdownFromData(data: ContextBillTableData): string {
  return [
    ...renderHeaderAndSummary(data),
    ...(data.topHeavy.length > 1 ? renderTopHeavySection(data) : []),
    ...(data.topHeavyFullRun.length > 1 ? renderTopHeavyFullRunSection(data) : []),
    ...renderSkillsAndNotes(data),
    ...renderMethodologySection(data),
  ].join("\n");
}

/** Render the deterministic Markdown context-bill report. */
export function renderContextBillMarkdown(bill: Bill, options: RenderMarkdownOptions = {}): string {
  return renderContextBillMarkdownFromData(buildContextBillTableData(bill, options));
}

/** First differing line index (1-based) between two strings, or null when equal. */
export function firstDiffLine(
  expected: string,
  actual: string,
): { line: number; expected: string; actual: string } | null {
  const normExpected = expected.replace(/\r\n/g, "\n");
  const normActual = actual.replace(/\r\n/g, "\n");
  if (normExpected === normActual) return null;
  const eLines = normExpected.split("\n");
  const aLines = normActual.split("\n");
  const max = Math.max(eLines.length, aLines.length);
  for (let i = 0; i < max; i++) {
    if (eLines[i] !== aLines[i]) {
      return { line: i + 1, expected: eLines[i] ?? "<EOF>", actual: aLines[i] ?? "<EOF>" };
    }
  }
  return { line: max + 1, expected: "<EOF>", actual: "<EOF>" };
}

/** Atomically write a text file (O_EXCL temp + rename) so interrupted writes never corrupt the output. */
export function writeFileAtomic(filePath: string, content: string): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  let existingMode: number | undefined;
  try {
    const st = fs.lstatSync(filePath);
    if (st.isFile()) existingMode = st.mode & 0o777;
  } catch {
    existingMode = undefined;
  }
  const tmp = path.join(dir, `.context-bill.${process.pid}.${crypto.randomBytes(8).toString("hex")}.tmp`);
  try {
    fs.writeFileSync(tmp, content, { encoding: "utf8", flag: "wx", ...(existingMode !== undefined ? { mode: existingMode } : {}) });
    if (existingMode !== undefined) {
      try {
        fs.chmodSync(tmp, existingMode);
      } catch {
        // Ignore chmod failures on filesystems that do not support POSIX modes.
      }
    }
    fs.renameSync(tmp, filePath);
  } catch (err) {
    try {
      fs.unlinkSync(tmp);
    } catch {
      // Ignore cleanup errors on already-moved or uncreated temp file.
    }
    throw err;
  }
}
