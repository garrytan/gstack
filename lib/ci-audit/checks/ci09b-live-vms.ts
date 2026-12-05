import * as path from 'node:path';
import { SafeReportRootError, assertNoUserSymlinks, readRegularFileBounded } from '../../safe-report-root';
import { runScriptSync } from '../../script-invocation';
import type { CheckSummary, Finding, ResolvedThresholds } from '../types';

const MAX_VM_INPUT_BYTES = 4 * 1024 * 1024;

export interface LiveVmRecord {
  name: string;
  size?: string;
  location?: string;
  owner?: string;
  created_at?: string;
  age_hours?: number;
}

export interface LiveVmAuditOptions {
  vmsJsonPath?: string;
  checkUbicloudVms?: boolean;
  keepFilePath?: string;
  todayIsoDate: string;
  nowMs?: number;
  thresholds: ResolvedThresholds;
  /** Injectable trusted Ubicloud lister for tests (never populated from repo config). */
  ubicloudLister?: () => { ok: boolean; vms?: LiveVmRecord[]; error?: string };
}

export interface LiveVmAuditResult {
  summary: CheckSummary;
  findings: Finding[];
  sourceFailed: boolean;
  incompleteAge?: boolean;
  error?: string;
}

interface KeepEntry {
  kind: 'prefix' | 'owner';
  value: string;
  until: string;
}

function normalizeOwnerId(raw: string): string {
  const stripped = raw.toLowerCase().replace(/[^a-z0-9]/g, '');
  if (!stripped) return '';
  return /^[a-z]/.test(stripped) ? stripped : `u${stripped}`;
}

function matchesUbirunOwner(nameLower: string, ownerNorm: string): boolean {
  if (!ownerNorm || !nameLower.startsWith('ubirun-')) return false;
  const rest = nameLower.slice('ubirun-'.length);
  const epochIdx = rest.search(/-\d{10}(?:-|$)/);
  if (epochIdx > 0) {
    return normalizeOwnerId(rest.slice(0, epochIdx)) === ownerNorm;
  }
  if (rest.startsWith(`${ownerNorm}-`)) return true;
  let pos = rest.indexOf('-');
  while (pos > 0) {
    if (normalizeOwnerId(rest.slice(0, pos)) === ownerNorm) return true;
    pos = rest.indexOf('-', pos + 1);
  }
  return false;
}

function matchesKeepPrefix(nameLower: string, prefixLower: string): boolean {
  if (nameLower.startsWith(prefixLower)) return true;
  if (!prefixLower.startsWith('ubirun-') || !nameLower.startsWith('ubirun-')) return false;
  const prefRest = prefixLower.slice('ubirun-'.length);
  const prefEpoch = prefRest.match(/^(.+?)(-\d{6,}.*)$/);
  if (prefEpoch) {
    const ownerNorm = normalizeOwnerId(prefEpoch[1]!);
    const tail = prefEpoch[2]!;
    if (!ownerNorm) return false;
    if (nameLower.startsWith(`ubirun-${ownerNorm}${tail}`)) return true;
    const vmRest = nameLower.slice('ubirun-'.length);
    const vmEpoch = vmRest.match(/^(.+?)(-\d{6,}.*)$/);
    return Boolean(vmEpoch && normalizeOwnerId(vmEpoch[1]!) === ownerNorm && vmEpoch[2]!.startsWith(tail));
  }
  const ownerNorm = normalizeOwnerId(prefRest);
  if (!ownerNorm) return false;
  if (prefRest.endsWith('-') || /[^a-z0-9]/.test(prefRest)) {
    return matchesUbirunOwner(nameLower, ownerNorm);
  }
  return false;
}

function parseKeepFile(keepFilePath: string): KeepEntry[] {
  const safe = assertNoUserSymlinks(path.resolve(keepFilePath));
  const read = readRegularFileBounded(safe, MAX_VM_INPUT_BYTES);
  if (read.oversize) throw new Error(`Keep file exceeds ${MAX_VM_INPUT_BYTES} byte limit`);
  const text = read.data.toString('utf8');
  const entries: KeepEntry[] = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const ownerM = line.match(/\bowner\s*=\s*`?([a-z0-9][a-z0-9._-]{0,62})`?(?=\s|\||$|[,;])[^\n]*\buntil\s*[:=]?\s*(\d{4}-\d{2}-\d{2})/i)
      ?? line.match(/^\|\s*`?owner\s*=\s*([a-z0-9][a-z0-9._-]{0,62})`?\s*\|[^\n]*?(\d{4}-\d{2}-\d{2})\s*\|/i);
    if (ownerM) {
      const ownerNorm = normalizeOwnerId(ownerM[1]!);
      if (ownerNorm) entries.push({ kind: 'owner', value: ownerNorm, until: ownerM[2]! });
      continue;
    }
    const stripped = line.replace(/^[-*+]\s+/, '');
    const prefixM = stripped.match(/^`?([a-z0-9][a-z0-9_-]{2,63})`?(?=\s|\||$)[^\n]*\buntil\s*[:=]?\s*(\d{4}-\d{2}-\d{2})/i)
      ?? line.match(/^\|\s*`?([a-z0-9][a-z0-9_-]{2,63})`?\s*\|[^\n]*?(\d{4}-\d{2}-\d{2})\s*\|/i);
    if (prefixM) {
      entries.push({ kind: 'prefix', value: prefixM[1]!.toLowerCase(), until: prefixM[2]! });
    }
  }
  return entries;
}

function matchKeepUntil(vm: LiveVmRecord, entries: KeepEntry[]): string | undefined {
  const nameLower = vm.name.toLowerCase();
  const ownerNorm = vm.owner ? normalizeOwnerId(vm.owner) : undefined;
  let best: string | undefined;
  for (const e of entries) {
    const matched = e.kind === 'owner'
      ? ((ownerNorm !== undefined && ownerNorm === e.value) || matchesUbirunOwner(nameLower, e.value))
      : matchesKeepPrefix(nameLower, e.value);
    if (matched && (!best || e.until > best)) best = e.until;
  }
  return best;
}

function parseVmsJson(vmsJsonPath: string): LiveVmRecord[] {
  const safe = assertNoUserSymlinks(path.resolve(vmsJsonPath));
  const read = readRegularFileBounded(safe, MAX_VM_INPUT_BYTES);
  if (read.oversize) throw new Error(`VM JSON exceeds ${MAX_VM_INPUT_BYTES} byte limit`);
  const parsed = JSON.parse(read.data.toString('utf8'));
  const arr = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.vms) ? parsed.vms : null;
  if (!arr) throw new Error('VM JSON must be an array of VM objects (or { vms: [...] })');
  return arr.map((item: any, idx: number) => {
    if (!item || typeof item !== 'object' || typeof item.name !== 'string' || !item.name.trim()) {
      throw new Error(`VM JSON item[${idx}] is missing a valid string name`);
    }
    return {
      name: item.name.trim(),
      size: typeof item.size === 'string' ? item.size.trim() : undefined,
      location: typeof item.location === 'string' ? item.location.trim() : undefined,
      owner: typeof item.owner === 'string' ? item.owner.trim() : undefined,
      created_at: typeof item.created_at === 'string' ? item.created_at.trim() : undefined,
      age_hours: typeof item.age_hours === 'number' && Number.isFinite(item.age_hours) ? item.age_hours : undefined,
    };
  });
}

/** Invoke ONLY the trusted gstack install's bin/gstack-ubi list (never repo-config commands, never cwd). */
function listUbicloudVmsViaGstackBin(): { ok: boolean; vms?: LiveVmRecord[]; error?: string } {
  const gstackRoot = path.resolve(import.meta.dir, '..', '..', '..');
  const ubiBin = path.join(gstackRoot, 'bin', 'gstack-ubi');
  const res = runScriptSync(ubiBin, ['list'], { encoding: 'utf8', timeout: 30_000, maxBuffer: 4 * 1024 * 1024 });
  if (res.error || res.status !== 0) {
    return { ok: false, error: (res.stderr || res.error?.message || `gstack-ubi list exited ${res.status}`).trim() };
  }
  const vms: LiveVmRecord[] = [];
  for (const line of (res.stdout ?? '').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || /^location\b/i.test(trimmed) || /^[-=]+$/.test(trimmed)) continue;
    const cols = trimmed.split(/\s+/);
    if (cols.length >= 2) {
      const location = cols[0];
      const name = cols[1]!;
      const size = cols.find((c) => /^(?:standard|premium)-\d+$/i.test(c));
      const created = cols.find((c) => /^\d{4}-\d{2}-\d{2}T/.test(c));
      vms.push({ name, location, size, created_at: created });
    }
  }
  return { ok: true, vms };
}

function computeAgeHours(vm: LiveVmRecord, nowMs: number): number | null {
  if (typeof vm.age_hours === 'number') return vm.age_hours;
  if (vm.created_at) {
    const ms = Date.parse(vm.created_at);
    if (Number.isFinite(ms)) return Math.max(0, (nowMs - ms) / 3_600_000);
  }
  const epochMatch = vm.name.match(/^ubirun-(?:[a-z0-9][a-z0-9-]{0,62}-)?(\d{10})(?:-|$)/i);
  if (epochMatch) {
    const epochMs = Number.parseInt(epochMatch[1]!, 10) * 1000;
    if (Number.isFinite(epochMs)) return Math.max(0, (nowMs - epochMs) / 3_600_000);
  }
  return null;
}

/** CI-09b (opt-in runtime): live ephemeral VM inventory check via --vms-json or trusted CLI-only --check-ubicloud-vms. */
export function runCi09bLiveVms(opts: LiveVmAuditOptions): LiveVmAuditResult {
  if (!opts.vmsJsonPath && !opts.checkUbicloudVms) {
    return {
      summary: {
        id: 'CI-09b',
        status: 'unverified',
        findings_count: 0,
        note: 'Opt-in live VM check skipped. Pass --vms-json <path> or --check-ubicloud-vms to inspect running VMs.',
      },
      findings: [],
      sourceFailed: false,
    };
  }

  let vms: LiveVmRecord[] = [];
  try {
    if (opts.vmsJsonPath) {
      vms = parseVmsJson(opts.vmsJsonPath);
    } else if (opts.checkUbicloudVms) {
      const res = opts.ubicloudLister ? opts.ubicloudLister() : listUbicloudVmsViaGstackBin();
      if (!res.ok) {
        return {
          summary: { id: 'CI-09b', status: 'unavailable', findings_count: 0, note: `Trusted Ubicloud VM listing failed: ${res.error ?? 'unknown error'}` },
          findings: [],
          sourceFailed: true,
          error: res.error ?? 'Trusted Ubicloud VM listing failed',
        };
      }
      vms = res.vms ?? [];
    }
  } catch (err) {
    const msg = err instanceof SafeReportRootError ? err.message : (err as Error).message;
    return {
      summary: { id: 'CI-09b', status: 'unavailable', findings_count: 0, note: `Live VM input failed: ${msg}` },
      findings: [],
      sourceFailed: true,
      error: msg,
    };
  }

  let keeps: KeepEntry[] | null = null;
  if (opts.keepFilePath) {
    try {
      keeps = parseKeepFile(opts.keepFilePath);
    } catch (err) {
      const msg = (err as Error).message;
      return {
        summary: { id: 'CI-09b', status: 'unavailable', findings_count: 0, note: `Keep file failed to load: ${msg}` },
        findings: [],
        sourceFailed: true,
        error: msg,
      };
    }
  }

  const nowMs = opts.nowMs ?? Date.parse(`${opts.todayIsoDate}T23:59:59Z`);
  const maxAgeHours = opts.thresholds.vm_age_max_hours;
  const findings: Finding[] = [];
  let unknownAgeCount = 0;

  for (const vm of [...vms].sort((a, b) => a.name.localeCompare(b.name))) {
    const ageHours = computeAgeHours(vm, nowMs);
    if (ageHours === null) {
      unknownAgeCount++;
      continue;
    }
    if (ageHours <= maxAgeHours) continue;
    const keepUntil = keeps ? matchKeepUntil(vm, keeps) : undefined;
    if (keeps && keepUntil && keepUntil >= opts.todayIsoDate) continue;

    const sizeTag = vm.size ? ` (${vm.size})` : '';
    const keepDetail = !keeps
      ? 'Age-only check (no --keep-file supplied; verify whether a keep-until entry exists before destroying).'
      : keepUntil
        ? `Keep-until date ${keepUntil} expired before ${opts.todayIsoDate}.`
        : 'Not listed with a valid future keep-until entry in --keep-file.';

    findings.push({
      id: 'CI-09b',
      fingerprint: `CI-09b:live-vm:${vm.name}`,
      severity: keeps ? 'high' : 'medium',
      status: 'open',
      category: 'ephemeral-vm-live',
      title: `Running ephemeral VM "${vm.name}"${sizeTag} aged ${ageHours.toFixed(1)}h > ${maxAgeHours}h`,
      file: opts.vmsJsonPath ? path.basename(opts.vmsJsonPath) : 'ubicloud-vms',
      key_path: `vm:${vm.name}`,
      evidence: `VM "${vm.name}"${sizeTag}${vm.location ? ` in ${vm.location}` : ''} has been running for ${ageHours.toFixed(1)}h (ceiling ${maxAgeHours}h). ${keepDetail}`,
      recommendation: keeps
        ? 'Destroy the expired/unlisted ephemeral VM or extend its keep-until record with an owner and future date.'
        : 'Re-run with --keep-file <path> to cross-check approved keep-until entries, or destroy the VM if its work has finished.',
    });
  }

  const ageSuffix = unknownAgeCount > 0
    ? ` (${unknownAgeCount} VM(s) lacked age_hours/created_at/epoch metadata; age audit incomplete)`
    : '';
  return {
    summary: {
      id: 'CI-09b',
      status: findings.length > 0 ? 'findings' : (unknownAgeCount > 0 ? 'unverified' : 'pass'),
      findings_count: findings.length,
      note: `Inspected ${vms.length} running VM(s)${keeps ? ' with --keep-file' : ' (age-only; no --keep-file)'}${ageSuffix}.`,
    },
    findings,
    sourceFailed: false,
    incompleteAge: unknownAgeCount > 0,
  };
}
