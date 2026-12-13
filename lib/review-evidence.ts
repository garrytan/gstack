import { createHash } from 'node:crypto';
import { spawnSync } from './spawn-sync';
import { closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { deriveReviewStatus, isCriticalFinding, isOpenByAction, isOpenFinding, readJsonl } from './headless-artifacts';
import { resultLine, type ResultCodeName } from './result-codes';
import { recordFinishProof } from './review-finish-proof';
import { ledgerBlockers, readLedger, verify } from './review-ledger';
import { isWellFormedBareLedgerId, parsePassQualifiedLedgerId, positivePassNumber } from './review-ledger-id';
import { verifySlices } from './review-slices';
import { readRunRecord, thisRunOwner } from './ship-run-record';

const EDGE_CASE_AUDIT_SKILLS = new Set(['adversarial-review', 'edge-case-audit']);
const DIFF_REVIEWS = new Set(['review', 'review-fix-check', 'adversarial-review', 'edge-case-audit', 'codex-review', 'design-review-lite', 'ship']);
const SHIP_LOOP_SKILLS = new Set(['review', 'review-fix-check', 'adversarial-review', 'edge-case-audit', 'review-late-defer']);
const LEDGER_EVENT_KINDS = new Set(['rendered', 'sent', 'output', 'judgment', 'judge', 'program', 'quarantined', 'fetch-sweep', 'cancelled']);
const isEdgeCaseAuditSkill = (skill: unknown): boolean => typeof skill === 'string' && EDGE_CASE_AUDIT_SKILLS.has(skill);
const sameReviewSkill = (a: unknown, b: unknown): boolean => (typeof a === 'string' && a === b) || (isEdgeCaseAuditSkill(a) && isEdgeCaseAuditSkill(b));
const SHARED_LIBS_COVERAGE_VERSION = 1;
const HASH = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

function record(value: unknown): value is Record<string, any> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function relativeSourcePath(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0 &&
    !/^[A-Za-z]:|[\\\x00-\x1f\x7f]/.test(value) &&
    value.split('/').every(part => part !== '' && part !== '.' && part !== '..' && part !== '.git');
}

function sha256(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

/** Structural identity only; the reviewer must establish authored-source provenance. */
export function sharedLibsFingerprint(input: unknown): string | undefined {
  if (!record(input) || !Array.isArray(input.evidence_paths) || input.evidence_paths.length === 0 ||
      !Array.from(input.evidence_paths).every(relativeSourcePath) || !record(input.helper_target)) return;
  const target = input.helper_target;
  if (!relativeSourcePath(target.path) || typeof target.symbol !== 'string' ||
      target.symbol.trim().length === 0 || /[\x00-\x1f\x7f]/.test(target.symbol)) return;
  // Default Array.sort compares UTF-16 code units; localeCompare would change the identity by locale.
  const paths = [...new Set(input.evidence_paths)].sort();
  return `shared-libs:${sha256(JSON.stringify(['shared-libs', 1, paths, target.path, target.symbol]))}`;
}

/**
 * Both prior snapshot_covered_paths and current covered_paths must be verified
 * ordinary source files whose raw bytes equal their blobs in the bound snapshot.
 * Exclude symlinks, submodules, ignored/outside files, index flags/sparse paths,
 * and Git filter/encoding transformations. This pure check does not inspect a repo.
 */
export function canReuseSharedLibsAdvisory(
  priorFinding: unknown, currentFinding: unknown, priorReview: unknown, currentSnapshot: unknown,
): boolean {
  if (!record(priorFinding) || !record(currentFinding) || !record(priorReview) || !record(currentSnapshot) ||
      priorFinding.advisory !== true || currentFinding.advisory !== true ||
      priorFinding.severity !== 'INFORMATIONAL' || currentFinding.severity !== 'INFORMATIONAL' ||
      priorFinding.action !== 'skipped') return false;
  const identity = sharedLibsFingerprint(currentFinding);
  if (!identity || sharedLibsFingerprint(priorFinding) !== identity || priorFinding.fingerprint !== identity ||
      (currentFinding.fingerprint !== undefined && currentFinding.fingerprint !== identity)) return false;

  const binding = priorReview.review_binding;
  if (priorReview.skill !== 'review' || priorReview.completed !== true || priorReview.converged !== true ||
      !record(binding) || binding.state !== 'verified' || typeof currentSnapshot.wtree !== 'string' ||
      !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(currentSnapshot.wtree) ||
      priorReview.wtree !== currentSnapshot.wtree || binding.start_wtree !== currentSnapshot.wtree ||
      binding.end_wtree !== currentSnapshot.wtree || typeof currentSnapshot.branch_id !== 'string' ||
      !/^[0-9a-f]{64}$/.test(currentSnapshot.branch_id) || binding.branch_id !== currentSnapshot.branch_id ||
      !Array.isArray(priorFinding.snapshot_covered_paths) ||
      !Array.from(priorFinding.snapshot_covered_paths).every(relativeSourcePath) ||
      !Array.isArray(currentSnapshot.covered_paths) || !Array.from(currentSnapshot.covered_paths).every(relativeSourcePath)) return false;
  const priorCovered = new Set(priorFinding.snapshot_covered_paths);
  const covered = new Set(currentSnapshot.covered_paths);
  return currentFinding.evidence_paths.every((path: string) => priorCovered.has(path) && covered.has(path));
}

export function sharedLibsSnapshotCoverage(repo: string, wtree: string, paths: unknown, env = process.env): string[] {
  if (!repo || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(wtree) || !Array.isArray(paths) ||
      !Array.from(paths).every(relativeSourcePath)) return [];
  const git = (...args: string[]) => {
    const result = spawnSync('git', ['--no-replace-objects', '-c', 'core.fsmonitor=false',
      '-c', 'core.untrackedCache=false', ...args], {
      cwd: repo, env: { ...env, GIT_OPTIONAL_LOCKS: '0', GIT_LITERAL_PATHSPECS: '1', GIT_NO_LAZY_FETCH: '1' },
      timeout: 10_000, maxBuffer: 64 * 1024 * 1024,
    });
    if (result.status !== 0 || result.error) throw new Error('Git snapshot inspection failed');
    return result.stdout;
  };
  try {
    const config = new Map(git('config', '--list', '-z').toString().split('\0').filter(Boolean).map(item => {
      const split = item.indexOf('\n');
      return split < 0 ? [item.toLowerCase(), 'true'] as const
        : [item.slice(0, split).toLowerCase(), item.slice(split + 1)] as const;
    }));
    if (config.has('core.autocrlf') && config.get('core.autocrlf')?.toLowerCase() !== 'false') return [];
    if ([...config.keys()].some(key => key === 'extensions.partialclone' || /^remote\..*\.promisor$/.test(key))) return [];
    if (git('cat-file', '-t', wtree).toString().trim() !== 'tree') return [];
  } catch { return []; }

  return [...new Set(paths as string[])].filter(path => {
    let fd: number | undefined;
    try {
      let absolute = repo;
      for (const component of path.split('/')) {
        absolute = join(absolute, component);
        const stat = lstatSync(absolute);
        if (stat.isSymbolicLink() || (!stat.isDirectory() && absolute !== join(repo, path))) return false;
      }
      const before = lstatSync(absolute);
      if (!before.isFile()) return false;
      const ignored = spawnSync('git', ['-c', 'core.fsmonitor=false', 'check-ignore', '--no-index', '-q', '--', path], {
        cwd: repo, env: { ...env, GIT_OPTIONAL_LOCKS: '0', GIT_LITERAL_PATHSPECS: '0' }, timeout: 10_000,
      });
      if (ignored.status !== 1 || ignored.error) return false;
      const tracked = git('ls-files', '-v', '-z', '--', path).toString();
      if (tracked ? tracked !== `H ${path}\0`
        : git('ls-files', '--others', '--exclude-standard', '-z', '--', path).toString() !== `${path}\0`) return false;
      if (tracked) {
        const stage = git('ls-files', '--stage', '--sparse', '-z', '--', path).toString();
        if (!/^(?:100644|100755) [0-9a-f]+ 0\t/.test(stage) || stage.split('\0').filter(Boolean).length !== 1) return false;
      }
      const names = ['filter', 'working-tree-encoding', 'ident', 'text', 'eol', 'crlf'];
      const attrs = git('check-attr', '-z', ...names, '--', path).toString().split('\0');
      if (attrs.length !== names.length * 3 + 1) return false;
      for (let i = 0; i < names.length; i++) {
        if (attrs[i * 3] !== path || attrs[i * 3 + 1] !== names[i] ||
            !['unspecified', 'unset'].includes(attrs[i * 3 + 2])) return false;
      }
      const entry = git('ls-tree', '-z', wtree, '--', path).toString();
      const match = /^(100644|100755) blob ([0-9a-f]+)\t([^\0]+)\0$/.exec(entry);
      if (!match || match[3] !== path) return false;
      if (process.platform !== 'win32' && (Boolean(before.mode & 0o111) !== (match[1] === '100755'))) return false;
      fd = openSync(absolute, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      const bytes = readFileSync(fd);
      const after = fstatSync(fd);
      if ((['dev', 'ino', 'mode', 'size', 'mtimeMs', 'ctimeMs'] as const).some(key => before[key] !== after[key])) return false;
      return bytes.equals(git('cat-file', 'blob', match[2]));
    } catch { return false; }
    finally { if (fd !== undefined) closeSync(fd); }
  });
}

export function checkSharedLibsReuse(finding: unknown, token: string, env = process.env): Record<string, any> {
  const fingerprint = sharedLibsFingerprint(finding);
  const result: Record<string, any> = { reusable: false, fingerprint };
  if (!fingerprint || !record(finding) || !/^[0-9a-f-]{36}$/.test(token) ||
      !env.GSTACK_REVIEW_REPO || !env.GSTACK_REVIEW_BRANCH || !env.GSTACK_STAMP_WTREE ||
      !env.GSTACK_REVIEW_DIR || !env.GSTACK_REVIEW_LOG) return result;
  try {
    const start = JSON.parse(readFileSync(join(env.GSTACK_REVIEW_DIR, '.review-starts', `${token}.json`), 'utf8'));
    result.review_start = start;
    if (start.skill !== 'review' || start.repo !== env.GSTACK_REVIEW_REPO ||
        start.branch !== env.GSTACK_REVIEW_BRANCH || start.wtree !== env.GSTACK_STAMP_WTREE) return result;
    const snapshot = {
      wtree: start.wtree, branch_id: sha256(start.branch),
      covered_paths: sharedLibsSnapshotCoverage(start.repo, start.wtree, finding.evidence_paths, env),
    };
    result.snapshot = snapshot;
    const rows = readFileSync(env.GSTACK_REVIEW_LOG, 'utf8').split('\n').filter(Boolean);
    for (const row of rows.reverse()) {
      let prior;
      try { prior = JSON.parse(row); } catch { continue; }
      if (!record(prior) || prior.shared_libs_coverage_version !== SHARED_LIBS_COVERAGE_VERSION ||
          !Array.isArray(prior.findings)) continue;
      if (prior.findings.some(value => canReuseSharedLibsAdvisory(value, finding, prior, snapshot))) {
        result.reusable = true;
        return result;
      }
    }
  } catch { return result; }
  return result;
}

/**
 * #3339: a fix-range repeat reviews only what changed since the latest pass of
 * the same skill, and only when that pass completed and made fixes on this
 * branch, no Step 11 review followed it, and the content it started from is
 * exactly its commit's tree. That commit, held in the review log rather than
 * the working tree, is the base; it must still be an ancestor of HEAD, so
 * `git diff <base>` holds every fix. Anything else needs a full pass.
 */
function fixRangeBase(skill: string, env: NodeJS.ProcessEnv): string {
  const refuse = (reason: string): never => {
    throw new Error(`gstack-review-log: fix-range refused: ${reason}; run a full pass (gstack-review-log --start ${skill})`);
  };
  let rows: Record<string, any>[] = [];
  try {
    rows = readFileSync(env.GSTACK_REVIEW_LOG!, 'utf8').split('\n').filter(Boolean).flatMap(line => {
      try { const row = JSON.parse(line); return record(row) ? [row] : []; } catch { return []; }
    });
  } catch {}
  const at = rows.findLastIndex(row => sameReviewSkill(row.skill, skill));
  if (at < 0) refuse('no earlier pass on this branch');
  if (rows.slice(at + 1).some(row => isEdgeCaseAuditSkill(row.skill) || row.skill === 'codex-review')) refuse('a Step 11 review followed the latest pass');
  const prior = rows[at]!, binding = prior.review_binding;
  if (prior.completed !== true) refuse('the latest pass did not complete');
  if (prior.converged !== false) refuse('the latest pass made no fixes');
  if (!record(binding) || (binding.state !== 'changed' && binding.state !== 'incomplete') || typeof binding.start_wtree !== 'string') refuse('the latest pass has no captured start');
  if (binding.branch_id !== sha256(env.GSTACK_REVIEW_BRANCH ?? '')) refuse('the latest pass is from another branch');
  const base = prior.commit_full;
  const git = (...args: string[]) => spawnSync('git', args, { cwd: env.GSTACK_REVIEW_REPO, encoding: 'utf8', timeout: 10_000 });
  if (typeof base !== 'string' || !HASH.test(base) || git('cat-file', '-e', `${base}^{commit}`).status !== 0) refuse('the latest pass has no resolvable commit');
  if (git('rev-parse', `${base}^{tree}`).stdout.trim() !== binding.start_wtree) refuse('the latest pass started from uncommitted content, so no commit marks what it read');
  if (git('merge-base', '--is-ancestor', base, 'HEAD').status !== 0) refuse(`${base} is not an ancestor of HEAD`);
  return base;
}

export function captureReviewStart(skill: string, env = process.env, fixRange = false): string {
  if (!DIFF_REVIEWS.has(skill) || !env.GSTACK_STAMP_WTREE || !env.GSTACK_REVIEW_REPO) {
    throw new Error('cannot capture a diff review without a working-tree fingerprint');
  }
  const fixBase = fixRange ? fixRangeBase(skill, env) : undefined;
  const dir = join(env.GSTACK_REVIEW_DIR!, '.review-starts');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const token = crypto.randomUUID();
  writeFileSync(join(dir, `${token}.json`), JSON.stringify({
    skill, repo: env.GSTACK_REVIEW_REPO, branch: env.GSTACK_REVIEW_BRANCH,
    wtree: env.GSTACK_STAMP_WTREE, started_at: new Date().toISOString(), ...(o => (o ? { owner: o } : {}))(thisRunOwner()),
    ...(fixBase ? { scope: 'fix-range', fix_base: fixBase } : {}),
  }), { mode: 0o600, flag: 'wx' });
  return fixBase ? `${token}\nFIX_BASE=${fixBase}` : token;
}

const GATE_ACTIONS = new Set(['kept', 'restored', 'open']);

/**
 * Gate findings (any finding carrying a `gate` tag) are stamped by the logger,
 * never by the caller: `actor` comes from gstack-session-kind through
 * GSTACK_STAMP_SESSION_KIND, and a session no human is watching cannot record
 * a disposition, so its gate findings are forced to `action: "open"`. Only
 * `interactive` keeps the caller's `kept`/`restored`/`open`; an action outside
 * that set is a malformed disposition and also becomes `open`.
 */
export function stampGateFindings(findings: unknown, sessionKind: string | undefined): void {
  if (!Array.isArray(findings)) return;
  const actor = sessionKind === 'spawned' || sessionKind === 'headless' || sessionKind === 'unattended' ? sessionKind : 'interactive';
  for (const finding of findings) {
    if (!record(finding) || typeof finding.gate !== 'string' || finding.gate.length === 0) continue;
    finding.actor = actor;
    if (actor !== 'interactive' || !GATE_ACTIONS.has(finding.action)) finding.action = 'open';
    if (finding.action === 'open') delete finding.reason;
  }
}

/** A rejected row: `code` is the result code the wrapper prints; nothing was written. */
export class ReviewLogError extends Error {
  constructor(public code: ResultCodeName, message: string) { super(message); }
}

const DERIVED_KEYS = ['status', 'unresolved', 'issues_found', 'critical_gaps'] as const;

/**
 * Every finding carrying `ledger_id` must use a pass-qualified `<pass dir>/<merged id>`
 * identity (e.g. `p1/specialist-batched#1`, `p2/outside-voice#1`, `fc/fix-check#1`).
 * Bare ids restart per pass directory and collide across passes.
 */
export function validateFindingLedgerIds(findings: unknown, rec?: { skill?: unknown; pass?: unknown }): void {
  if (!Array.isArray(findings)) return;
  const invalid: string[] = [];
  let bare: string | undefined;
  for (const f of findings) {
    if (!record(f) || f.ledger_id === undefined || f.ledger_id === null) continue;
    if (typeof f.ledger_id !== 'string') {
      invalid.push(JSON.stringify(f.ledger_id));
      continue;
    }
    if (!parsePassQualifiedLedgerId(f.ledger_id)) {
      invalid.push(f.ledger_id === '' ? '""' : f.ledger_id);
      if (isWellFormedBareLedgerId(f.ledger_id)) bare ??= f.ledger_id;
    }
  }
  if (!invalid.length) return;
  const rawPass = typeof rec?.pass === 'number' ? rec.pass : typeof rec?.pass === 'string' && /^\d+$/.test(rec.pass) ? Number(rec.pass) : NaN;
  const examplePrefix = rec?.skill === 'review-fix-check'
    ? 'fc'
    : Number.isInteger(rawPass) && rawPass > 0
      ? `p${rawPass}`
      : 'p1';
  const sample = `${examplePrefix}/${bare ?? 'outside-voice#1'}`;
  const shown = invalid.slice(0, 5).join(', ') + (invalid.length > 5 ? ` (+${invalid.length - 5} more)` : '');
  throw new Error(
    `review-log: finding ledger_id must be pass-qualified (<pass dir>/<merged id>, e.g. "${sample}"), got ${shown}; prefix each ledger_id with its pass directory (p1/, p2/, p3/, fc/, etc.) so later passes cannot collide, and leave ledger_id off a finding no dispatched reader raised`,
  );
}

export const isLedgerEventRow = (row: unknown): boolean => record(row) && typeof row.event === 'string' && LEDGER_EVENT_KINDS.has(row.event);
export const isRawMergedRow = (row: unknown): boolean => record(row) && typeof row.id === 'string' && typeof row.reader === 'string' &&
  typeof row.label === 'string' && typeof row.raw === 'string' && typeof row.output_sha256 === 'string' &&
  row.action === undefined && row.disposition === undefined && row.status === undefined;

const parsePassDirNo = (name: string): number | undefined => { const m = /^p(\d+)(?:-voices)?$/i.exec(name); return m ? positivePassNumber(Number(m[1])) : undefined; };

export interface PassLedgerInspection {
  passDir: string; dirName: string; passNumber?: number; isVoicesDir: boolean; ledgerClean: boolean;
  tree?: string; treeMismatch: boolean; listedStages: number; requiredReaders: string[]; verifiedReaders: string[];
  missingReaders: string[]; collectedFindings: number; errors: string[]; ok: boolean;
}

export function inspectPassLedger(ledgerPath: string, opts?: { scope?: 'review' | 'voices' | 'full'; siblingVoicesLedger?: string }): PassLedgerInspection {
  const abs = resolve(ledgerPath), passDir = dirname(abs), dirName = basename(passDir);
  const dirPass = parsePassDirNo(dirName), isVoicesDir = /-voices$/i.test(dirName), errors: string[] = [];
  const events = readLedger(abs), v = verify(abs), slices = verifySlices(events, v.rows);
  const newestExcl = new Map(events.filter(e => e.event === 'rendered' && e.role && e.role !== 'fix-check').map(e => [String(e.reader), typeof e.exclude === 'string' ? e.exclude : 'none'] as const));
  const exclVals = [...new Set(newestExcl.values())], mixedExclude = exclVals.some(d => d !== 'none') && exclVals.length > 1;
  const briefMatch = v.rows.filter(r => r.kind === 'BRIEF' && r.status === 'MATCH').length;
  const ledgerClean = v.briefs > 0 && briefMatch > 0 && v.clean && !mixedExclude && slices.every(r => r.status === 'MATCH');
  const treeShaOf = (v: unknown) => { const s = typeof v === 'string' ? v.trim().split(/\s+/)[0] ?? '' : ''; return HASH.test(s) ? s : undefined; };
  const trees = [...new Set(events.filter(e => e.event === 'rendered').map(e => treeShaOf(e.tree)))];
  const treeMismatch = trees.length !== 1 || trees[0] === undefined || v.rows.some(r => r.kind === 'OUTPUT' && r.status === 'NOT_REVIEWED' && r.detail.includes('wrong_tree'));
  const tree = treeMismatch ? undefined : trees[0];
  const collectedFindings = events.reduce((n, e) => n + (e.event === 'output' && Array.isArray(e.ids) ? e.ids.length : 0), 0);
  let passNumber = dirPass, listedStages = v.briefs;
  const requiredReaders: string[] = [], verifiedReaders: string[] = [], missingReaders: string[] = [];
  const briefStatus = (rows: typeof v.rows, reader: string) => rows.filter(r => r.kind === 'BRIEF' && (r.reader === reader || r.reader.startsWith(`${reader}@`))).at(-1)?.status;
  const mfPath = join(passDir, 'pass-manifest.json');
  if (existsSync(mfPath)) {
    let mf: unknown = undefined;
    try { mf = JSON.parse(readFileSync(mfPath, 'utf8')); } catch { errors.push(`${mfPath}: unreadable or malformed pass-manifest.json`); }
    if (mf !== undefined && (!record(mf) || !Array.isArray(mf.readers))) errors.push(`${mfPath}: pass-manifest.json must be an object with a readers array`);
    else if (record(mf) && Array.isArray(mf.readers)) {
      if (mf.readers.some((r: unknown) => !record(r) || typeof r.reader !== 'string' || !r.reader || typeof r.stage !== 'string' || !r.stage)) errors.push(`${mfPath}: malformed reader entry in pass-manifest.json`);
      const mfPass = typeof mf.pass === 'string' ? parsePassDirNo(mf.pass) : undefined;
      if (dirPass !== undefined && mfPass !== undefined && dirPass !== mfPass) errors.push(`pass mismatch between directory ${dirName} and manifest ${mf.pass}`);
      passNumber = mfPass ?? dirPass; listedStages = mf.readers.length;
      const superseded = new Set(mf.readers.map((r: any) => r?.retry_of).filter((x: unknown): x is string => typeof x === 'string'));
      const active = mf.readers.filter((r: any) => record(r) && typeof r.reader === 'string' && !r.prompt_file && !r.superseded_by && !superseded.has(r.reader));
      const scope = opts?.scope ?? (mf.voices_only ? 'voices' : 'full');
      const stages = new Set<string>(scope === 'voices' || mf.voices_only ? ['voices'] : ['specialists', 'red-team']);
      if (scope === 'full' || (scope === 'review' && (mf.next === 'targeted' || mf.next === 'fix-check' || active.some((r: any) => r.stage === 'voices' && r.state !== 'planned') || events.some(e => active.some((r: any) => r.stage === 'voices' && e.reader === r.reader))))) stages.add('voices');
      const sib = scope === 'full' && opts?.siblingVoicesLedger && existsSync(opts.siblingVoicesLedger) && tree ? inspectPassLedger(opts.siblingVoicesLedger, { scope: 'voices' }) : null;
      const sibRows = sib && sib.ledgerClean && !sib.treeMismatch && sib.tree === tree ? verify(opts!.siblingVoicesLedger!).rows : undefined;
      for (const r of active.filter((x: any) => stages.has(String(x.stage)))) {
        requiredReaders.push(r.reader);
        const st = r.state === 'failed' ? 'FAILED' : (briefStatus(v.rows, r.reader) ?? (r.stage === 'voices' && sibRows ? briefStatus(sibRows, r.reader) : undefined));
        (st === 'MATCH' || (r.role === 'outside-voice' && st === 'UNAVAILABLE') ? verifiedReaders : missingReaders).push(r.reader);
      }
    }
  } else {
    for (const reader of [...new Set(v.rows.filter(r => r.kind === 'BRIEF').map(r => r.reader.split('@')[0]!))]) {
      requiredReaders.push(reader);
      const st = briefStatus(v.rows, reader);
      (st === 'MATCH' || (reader.startsWith('outside-voice') && st === 'UNAVAILABLE') ? verifiedReaders : missingReaders).push(reader);
    }
  }
  if (!v.briefs) errors.push('dispatch ledger has no rendered briefs');
  else if (!briefMatch) errors.push('dispatch ledger has no verified MATCH reader');
  if (!ledgerClean) errors.push('dispatch ledger failed verify (dirty, unjudged, or mismatched brief/output/slice)');
  if (treeMismatch) errors.push('dispatch ledger briefs have missing or mismatched git tree');
  if (missingReaders.length) errors.push(`missing required reader(s): ${missingReaders.join(', ')} (${verifiedReaders.length}/${requiredReaders.length} required verified, ${listedStages} listed)`);
  return { passDir, dirName, passNumber, isVoicesDir, ledgerClean, tree, treeMismatch, listedStages, requiredReaders, verifiedReaders, missingReaders, collectedFindings, errors, ok: errors.length === 0 };
}

function checkDerivedMismatches(rec: Record<string, any>, derived: ReturnType<typeof deriveReviewStatus>): void {
  const mismatches = DERIVED_KEYS.filter(key => rec[key] !== undefined && rec[key] !== derived[key]).map(key => `claimed ${key} ${JSON.stringify(rec[key])}, findings file has ${JSON.stringify(derived[key])}`);
  if (mismatches.length) throw new ReviewLogError('REVIEW_STATUS_MISMATCH', `review-log: status mismatch: ${mismatches.join('; ')} (${derived.findings_open} open of ${derived.findings_total}) (REVIEW_STATUS_MISMATCH)`);
}

export function deriveFromFindings(rec: Record<string, any>, findingsPath: string, sessionKind?: string): Record<string, any> {
  let read;
  try { read = readJsonl(findingsPath); }
  catch (e: any) { throw new ReviewLogError('ARTIFACT_MISSING', resultLine('review-log', 'ARTIFACT_MISSING', `${findingsPath}: ${e.message}`)); }
  if (read.errors.length) throw new ReviewLogError('ARTIFACT_MALFORMED_JSONL', resultLine('review-log', 'ARTIFACT_MALFORMED_JSONL', `${read.errors[0]!.path}: ${read.errors[0]!.message}`));
  const abs = resolve(findingsPath), name = basename(abs);
  if (read.rows.some(isRawMergedRow) || (name === 'merged.jsonl' && read.rows.length > 0 && read.rows.every(r => record(r) && r.action === undefined && r.disposition === undefined && r.status === undefined))) {
    throw new ReviewLogError('REVIEW_STATUS_MISMATCH', `review-log: --findings ${findingsPath} holds raw collected merged.jsonl lines (${read.rows.length}), not adjudicated findings with dispositions; classify and adjudicate findings before logging (REVIEW_STATUS_MISMATCH)`);
  }
  if (name === 'review-ledger.jsonl' || (read.rows.length > 0 && read.rows.every(isLedgerEventRow))) {
    const info = inspectPassLedger(abs, { scope: isEdgeCaseAuditSkill(rec.skill) ? 'voices' : 'review' });
    if (!info.ok) throw new Error(`review-log: dispatch ledger ${findingsPath} is incomplete or unverified: ${info.errors.join('; ')}`);
    if (info.collectedFindings > 0 || ledgerBlockers(abs).length > 0) throw new ReviewLogError('REVIEW_STATUS_MISMATCH', `review-log: --findings ${findingsPath} is a dispatch ledger with ${info.collectedFindings} collected finding(s), not an adjudicated findings JSONL; adjudicate findings with pass-qualified ledger_ids before logging (REVIEW_STATUS_MISMATCH)`);
    const derived = { status: 'clean' as const, unresolved: 0, issues_found: 0, critical_gaps: 0, findings_total: 0, findings_open: 0, findings_resolved: 0 };
    checkDerivedMismatches(rec, derived);
    return { ...rec, ...derived, status_source: 'derived', findings_file: abs };
  }
  validateFindingLedgerIds(read.rows, rec);
  stampGateFindings(read.rows, sessionKind);
  const derived = deriveReviewStatus(read.rows);
  checkDerivedMismatches(rec, derived);
  return { ...rec, ...derived, status_source: 'derived', findings_file: abs };
}

function bindShipContext(rec: Record<string, any>, env: NodeJS.ProcessEnv, findingsPath: string | undefined, startWtree: string | undefined): void {
  if (!SHIP_LOOP_SKILLS.has(rec.skill)) return;
  const fAbs = findingsPath ? resolve(findingsPath) : undefined, fDir = fAbs ? dirname(fAbs) : undefined;
  const ledgerPath = fAbs ? (basename(fAbs) === 'review-ledger.jsonl' ? fAbs : join(fDir!, 'review-ledger.jsonl')) : undefined;
  const stampShip = (derivedPass: number | undefined, why: string) => {
    if (rec.via !== undefined && rec.via !== 'ship') throw new Error(`review-log: ${why} requires via:"ship", got ${JSON.stringify(rec.via)}`);
    const reqPass = rec.pass !== undefined ? positivePassNumber(rec.pass) : undefined;
    if (rec.pass !== undefined && reqPass === undefined) throw new Error(`review-log: pass must be a positive integer, got ${JSON.stringify(rec.pass)}`);
    if (reqPass !== undefined && derivedPass !== undefined && reqPass !== derivedPass) throw new Error(`review-log: pass=${reqPass} contradicts ${why} (pass ${derivedPass})`);
    const pass = derivedPass ?? reqPass;
    if (rec.skill === 'review' && pass === undefined) throw new Error(`review-log: refusing to write an unbound ship review row without a positive integer pass (${why}; pass --findings .../p<N>/... or pass:<N> with via:"ship")`);
    rec.via = 'ship';
    if (pass !== undefined) rec.pass = pass;
  };
  if (fDir && (existsSync(ledgerPath!) || existsSync(join(fDir, 'pass-manifest.json')))) {
    if (!existsSync(ledgerPath!)) throw new Error(`review-log: pass directory ${fDir} has pass-manifest.json but no review-ledger.jsonl; cannot bind ship finish row`);
    const info = inspectPassLedger(ledgerPath!, { scope: isEdgeCaseAuditSkill(rec.skill) ? 'voices' : 'review' });
    if (rec.completed === true && info.missingReaders.length) throw new Error(`review-log: pass ${info.dirName} is incomplete: ${info.errors.join('; ')}`);
    if (rec.completed === true && rec.converged === true && !info.ok) throw new Error(`review-log: pass ${info.dirName} cannot log a clean converged finish: ${info.errors.join('; ')}`);
    const refTree = startWtree ?? env.GSTACK_STAMP_TREE;
    if (info.treeMismatch || (refTree && info.tree && info.tree !== refTree && info.tree !== env.GSTACK_STAMP_TREE)) throw new Error(`review-log: pass ${info.dirName} ledger tree ${info.tree ?? 'missing'} does not match reviewed checkout tree ${refTree ?? 'unknown'}`);
    return stampShip(info.passNumber, `pass ledger ${info.dirName}`);
  }
  const run = env.GSTACK_REVIEW_REPO ? readRunRecord(env.GSTACK_REVIEW_REPO) : null, openRun = run && (run.kind === 'legacy' || (run.kind === 'record' && run.record.state === 'open')) ? run : null;
  const runStartMs = openRun?.kind === 'record' ? Date.parse(openRun.record.started_at) : NaN;
  const siblingShip = !!(env.GSTACK_REVIEW_LOG && existsSync(env.GSTACK_REVIEW_LOG) && readFileSync(env.GSTACK_REVIEW_LOG, 'utf8').split('\n').some(line => {
    try {
      const r = JSON.parse(line);
      if (!record(r) || (r.via !== 'ship' && r.skill !== 'ship')) return false;
      const t = Date.parse(String(r.review_binding?.started_at ?? r.timestamp ?? ''));
      return (Number.isFinite(runStartMs) && Number.isFinite(t) && t >= runStartMs) || (!!env.GSTACK_STAMP_COMMIT_FULL && r.commit_full === env.GSTACK_STAMP_COMMIT_FULL) || (!!env.GSTACK_STAMP_TREE && r.tree === env.GSTACK_STAMP_TREE);
    } catch { return false; }
  }));
  const fileRows = fAbs && basename(fAbs) !== 'review-ledger.jsonl' ? readJsonl(fAbs).rows : [];
  const idPasses = [...new Set([...(Array.isArray(rec.findings) ? rec.findings : []), ...fileRows].flatMap((f: any) => { const p = typeof f?.ledger_id === 'string' ? parsePassQualifiedLedgerId(f.ledger_id) : null; return p ? [parsePassDirNo(p.passDir)] : []; }).filter((n): n is number => n !== undefined))];
  if (openRun || siblingShip || idPasses.length > 0) stampShip(idPasses.length === 1 ? idPasses[0] : undefined, 'active ship context');
}

export function bindReview(rec: Record<string, any>, token: string, env = process.env, findingsPath?: string): Record<string, any> {
  for (const key of ['commit_full', 'tree', 'wtree', 'dirty', 'review_binding', 'review_freshness', 'finish_wtree', 'shared_libs_coverage_version', 'status_source', 'findings_total', 'findings_open', 'findings_resolved', 'findings_file', 'scope', 'fix_base']) delete rec[key];
  let startPreview: Record<string, any> | undefined;
  if (/^[0-9a-f-]{36}$/.test(token) && env.GSTACK_REVIEW_DIR) {
    try { const p = JSON.parse(readFileSync(join(env.GSTACK_REVIEW_DIR, '.review-starts', `${token}.json`), 'utf8')); if (sameReviewSkill(p.skill, rec.skill) && p.repo === env.GSTACK_REVIEW_REPO && p.branch === env.GSTACK_REVIEW_BRANCH && p.wtree) startPreview = p; } catch { /* handled on consume */ }
  }
  // The findings file, ledger_id formats and ship binding are validated BEFORE the
  // start token is consumed below: a rejected row must leave the token for the retry.
  rec = findingsPath ? deriveFromFindings(rec, findingsPath, env.GSTACK_STAMP_SESSION_KIND) : { ...rec, status_source: 'claimed' };
  validateFindingLedgerIds(rec.findings, rec);
  bindShipContext(rec, env, findingsPath, startPreview?.wtree);
  if (env.GSTACK_STAMP_COMMIT_FULL) rec.commit_full = env.GSTACK_STAMP_COMMIT_FULL;
  if (env.GSTACK_STAMP_TREE) rec.tree = env.GSTACK_STAMP_TREE;
  if (env.GSTACK_STAMP_DIRTY) rec.dirty = env.GSTACK_STAMP_DIRTY === 'true';
  stampGateFindings(rec.findings, env.GSTACK_STAMP_SESSION_KIND);
  if (rec.skill === 'review-fix-check' && (typeof rec.completed !== 'boolean' || typeof rec.converged !== 'boolean')) {
    throw new Error('review-log: a review-fix-check row must carry completed and converged as true or false (review-army item 6 fields; without them gstack-review-read marks the row UNVERIFIED and finish cannot count it)');
  }
  // A /ship pass whose findings were all fixed, or deferred or noted below the floor, left no open defect (review-army
  // item 6), so a claimed issues_found is recorded clean with zero counts and Step 11.5 can bind it (GST-430). Only the
  // logger-stamped action counts (never a caller's status), and the findings must account for every claimed issue.
  if (!findingsPath && (rec.skill === 'review' || rec.skill === 'review-fix-check') && rec.status === 'issues_found' && rec.completed === true &&
      Array.isArray(rec.findings) && rec.findings.length > 0 && rec.findings.length >= Number(rec.issues_found ?? 0) &&
      rec.findings.filter(f => record(f) && isCriticalFinding(f)).length >= Number(rec.critical ?? 0) &&
      rec.findings.every(f => record(f) && typeof f.action === 'string' && !isOpenByAction(f))) {
    Object.assign(rec, { status: 'clean', issues_found: 0, critical: 0, informational: 0 });
  }
  if (!DIFF_REVIEWS.has(rec.skill)) {
    if (env.GSTACK_STAMP_WTREE) rec.wtree = env.GSTACK_STAMP_WTREE;
    return rec;
  }

  let start;
  if (/^[0-9a-f-]{36}$/.test(token)) {
    const file = join(env.GSTACK_REVIEW_DIR!, '.review-starts', `${token}.json`);
    try {
      const saved = readFileSync(file, 'utf8');
      unlinkSync(file);
      const parsed = JSON.parse(saved);
      if (sameReviewSkill(parsed.skill, rec.skill) && parsed.repo === env.GSTACK_REVIEW_REPO &&
          parsed.branch === env.GSTACK_REVIEW_BRANCH && parsed.wtree) start = parsed;
    } catch (error: any) {
      if (error.code !== 'ENOENT') console.error(`gstack-review-log: cannot consume review start: ${error.message}`);
    }
  }
  if (rec.skill === 'review-fix-check') for (const key of ['fix_check_base', 'run', 'grant', 'pr', 'hunks']) delete rec[key];
  const end = env.GSTACK_STAMP_WTREE;
  const state = !start || !end ? 'uncaptured'
    : start.wtree !== end ? 'changed'
    : rec.completed !== true || rec.converged !== true ? 'incomplete' : 'verified';
  const branchId = typeof start?.branch === 'string' && start.branch.length > 0 ? { branch_id: sha256(start.branch) } : {};
  const narrowed = start?.scope === 'fix-range' || start?.fix_base !== undefined;
  if (narrowed) {
    rec.scope = 'fix-range';
    if (typeof start.fix_base === 'string' && HASH.test(start.fix_base)) rec.fix_base = start.fix_base;
  }
  // A narrowed pass on unchanged content never carries start_wtree/end_wtree,
  // so Step 11.5 cannot bind it and it never becomes CURRENT; only a later full pass can.
  rec.review_binding = narrowed && (state === 'incomplete' || state === 'verified')
    ? { state: 'fix-range', fix_base: rec.fix_base, range_start_wtree: start.wtree, range_end_wtree: end, started_at: start.started_at, ...branchId }
    : { state, start_wtree: start?.wtree, end_wtree: end, started_at: start?.started_at, ...branchId };
  const verified = rec.review_binding.state === 'verified';
  if (verified) rec.wtree = end;
  // A /review finish that consumed its own start also fingerprints the checkout as it stands now, so the Stop hook can
  // tell later whether anything changed after the review was logged (lib/review-finish-proof.ts). A pass that changed
  // the files and reports no issue gets no fingerprint: it reviewed something other than what it left behind.
  const reportsIssue = (Array.isArray(rec.findings) && rec.findings.length > 0) || [rec.issues_found, rec.auto_fixed, rec.fixed, rec.informational, rec.critical].some(n => typeof n === 'number' && Number.isFinite(n) && n >= 1);
  if (start && rec.skill === 'review' && env.GSTACK_REVIEW_STATE_ROOT && (start.wtree === end || reportsIssue)) {
    const finish = recordFinishProof({ token, skill: rec.skill, repo: env.GSTACK_REVIEW_REPO!, stateRoot: env.GSTACK_REVIEW_STATE_ROOT,
      transientDirs: env.GSTACK_REVIEW_WTREE_OBJECTS ? [env.GSTACK_REVIEW_WTREE_OBJECTS] : [], env });
    if (finish) rec.finish_wtree = finish;
  }
  if (rec.skill === 'review' && Array.isArray(rec.findings)) {
    rec.shared_libs_coverage_version = SHARED_LIBS_COVERAGE_VERSION;
    for (const finding of rec.findings) {
      if (!record(finding)) continue;
      delete finding.snapshot_covered_paths;
      if (finding.advisory !== true || finding.severity !== 'INFORMATIONAL') continue;
      const fingerprint = sharedLibsFingerprint(finding);
      if (!fingerprint) continue;
      finding.fingerprint = fingerprint;
      finding.snapshot_covered_paths = verified && finding.action === 'skipped'
        ? sharedLibsSnapshotCoverage(env.GSTACK_REVIEW_REPO!, end!, finding.evidence_paths, env) : [];
    }
  }
  return rec;
}

function normalizeFindingPath(value: unknown): string | undefined {
  if (typeof value !== 'string' || value !== value.trim()) return undefined;
  const normalized = value.replace(/^\.\//, '');
  return relativeSourcePath(normalized) ? normalized : undefined;
}

function findingOutsidePaths(f: Record<string, any>): string[] | null {
  const paths: string[] = [];
  if (f.path !== undefined) {
    const p = normalizeFindingPath(f.path);
    if (!p) return null;
    paths.push(p);
  }
  if (f.cause !== undefined) {
    if (!record(f.cause)) return null;
    if (f.cause.path !== undefined) {
      const p = normalizeFindingPath(f.cause.path);
      if (!p) return null;
      paths.push(p);
    }
  }
  if (typeof f.fingerprint === 'string' && !f.fingerprint.startsWith('shared-libs:') && f.fingerprint.includes(':')) {
    const head = f.fingerprint.slice(0, f.fingerprint.indexOf(':'));
    if (head !== '?') {
      const p = normalizeFindingPath(head);
      if (!p) return null;
      paths.push(p);
    }
  }
  const unique = [...new Set(paths)];
  return unique.length ? unique : null;
}

/**
 * A non-gate deferred finding whose locus=outside is verified against the PR diff:
 * every path referenced by the finding (path, cause.path, and fingerprint path) must be a valid
 * placed path that has an empty PR diff against the base. Fails closed whenever no diff verifier is supplied.
 */
export function isVerifiedOutsideDeferred(f: unknown, hasEmptyPrDiff?: (path: string) => boolean): boolean {
  if (!hasEmptyPrDiff || !record(f)) return false;
  if (f.action !== 'deferred' || f.locus !== 'outside' || f.scope !== 'defer' || f.gate || f.gate_id) return false;
  const paths = findingOutsidePaths(f);
  return paths !== null && paths.every(p => hasEmptyPrDiff(p));
}

/**
 * Build a path verifier for diff-verified locus=outside deferred findings against `base`:
 * returns true only under review_scope=frozen for a tracked base regular file that has an empty PR diff
 * (not modified, added, deleted, renamed, staged, unstaged, or untracked). Returns undefined on any git
 * or policy error so callers fail closed.
 */
export function prOutsideDiffChecker(cwd: string, base: string, commit?: string): ((path: string) => boolean) | undefined {
  const top = spawnSync('git', ['rev-parse', '--show-toplevel'], { cwd, encoding: 'utf8', timeout: 30_000 });
  const root = top.status === 0 ? top.stdout.trim() : '';
  if (!root) return undefined;
  const run = (args: string[]) => spawnSync('git', ['-c', 'core.quotePath=false', ...args], {
    cwd: root, encoding: 'utf8', timeout: 30_000, maxBuffer: 64 * 1024 * 1024,
  });
  const rev = (spec: string) => { const r = run(['rev-parse', '--verify', '--quiet', spec]); return r.status === 0 ? r.stdout.trim() : undefined; };
  const head = rev('HEAD^{commit}');
  const rawBase = base.trim();
  const hadOrigin = rawBase.startsWith('origin/');
  const branch = hadOrigin ? rawBase.slice('origin/'.length) : rawBase;
  if (!head || !branch || branch === 'HEAD' || branch.startsWith('-') || branch.startsWith('refs/') ||
      run(['check-ref-format', `refs/heads/${branch}`]).status !== 0) return undefined;
  const baseRef = rev(`refs/remotes/origin/${branch}^{commit}`)
    ? `refs/remotes/origin/${branch}`
    : !hadOrigin && rev(`refs/heads/${branch}^{commit}`)
      ? `refs/heads/${branch}`
      : undefined;
  const baseSha = baseRef ? rev(`${baseRef}^{commit}`) : undefined;
  if (!baseRef || !baseSha || baseSha === head) return undefined;
  if (run(['cat-file', '-e', `${baseSha}:.gstack/ship-policy.json`]).status === 0) {
    const policyShow = run(['show', `${baseSha}:.gstack/ship-policy.json`]);
    if (policyShow.status !== 0) return undefined;
    try {
      const parsed = JSON.parse(policyShow.stdout);
      if (!record(parsed) || (parsed.review_scope ?? 'frozen') !== 'frozen') return undefined;
    } catch {
      return undefined;
    }
  }
  const mbRes = run(['merge-base', baseRef, head]);
  const mergeBase = mbRes.status === 0 ? mbRes.stdout.trim() : '';
  if (!mergeBase || mergeBase === head) return undefined;
  const touched = new Set<string>();
  const collect = (args: string[]) => {
    const r = run(args);
    if (r.status !== 0) return false;
    for (const p of r.stdout.split('\0')) if (p) touched.add(p);
    return true;
  };
  if (!collect(['diff', '--name-only', '-z', '--no-renames', mergeBase, head]) ||
      !collect(['diff', '--name-only', '-z', '--no-renames', head]) ||
      !collect(['diff', '--cached', '--name-only', '-z', '--no-renames', head]) ||
      !collect(['ls-files', '--others', '--exclude-standard', '-z'])) return undefined;
  let recMb: string | undefined;
  if (commit && HASH.test(commit) && commit !== head) {
    if (baseSha === commit) return undefined;
    const rmb = run(['merge-base', baseRef, commit]);
    recMb = rmb.status === 0 ? rmb.stdout.trim() : '';
    if (!recMb || recMb === commit || !collect(['diff', '--name-only', '-z', '--no-renames', recMb, commit])) return undefined;
  }
  const baseFiles = new Map<string, boolean>();
  const isRegularFileAt = (ref: string, p: string) => {
    const r = run(['ls-tree', '-z', ref, '--', p]);
    if (r.status !== 0) return false;
    const entry = r.stdout.split('\0').find(Boolean);
    return !!entry && /^100(?:644|755) blob [0-9a-f]+\t/.test(entry) && entry.slice(entry.indexOf('\t') + 1) === p;
  };
  const isBaseRegularFile = (p: string) => {
    if (!baseFiles.has(p)) baseFiles.set(p, isRegularFileAt(mergeBase, p) && (recMb === undefined || isRegularFileAt(recMb, p)));
    return baseFiles.get(p)!;
  };
  return (p: string) => !touched.has(p) && isBaseRegularFile(p);
}

export const unresolvedFinding = (f: unknown, hasEmptyPrDiff?: (path: string) => boolean) =>
  record(f) && !isVerifiedOutsideDeferred(f, hasEmptyPrDiff) && (f.action === 'open' ||
    ((f.action === 'deferred' || f.action === 'noted') && (f.blocking === true || isCriticalFinding(f) || Boolean(f.gate || f.gate_id))) ||
    (!f.gate && isCriticalFinding(f) && isOpenByAction(f)));
export const RULABLE = new Set(['open', 'skipped', 'noted', 'deferred']);
/**
 * What a ruling must cover before rulings can clear a row: every unresolved finding and every one the reader marked blocking,
 * unless the reader recorded it fixed or auto-fixed, or it is a diff-verified outside deferred finding.
 */
export const holdsOpen = (f: unknown, hasEmptyPrDiff?: (path: string) => boolean) =>
  !record(f) || (!isVerifiedOutsideDeferred(f, hasEmptyPrDiff) &&
    (unresolvedFinding(f, hasEmptyPrDiff) || (f.blocking === true && f.action !== 'fixed' && f.action !== 'auto-fixed')));

/**
 * The row (claimed, or derived with its file's findings shown) with each finding the owner ruled a disclosed note
 * (`ruled`: fingerprints from approved `gstack-approvals rule` rows, lib/ruled-notes.ts, never from the row itself) taken out,
 * and recorded clean when the rest leave nothing unresolved (including diff-verified locus=outside deferred findings) and
 * the findings account for every claimed issue and critical; otherwise unchanged. A gate finding is taken out only when `gated`
 * holds its `<fingerprint> <gate_id>` key; a ruling never closes a gate finding.
 */
const isRuledBy = (ruled: ReadonlySet<string>, gated: ReadonlySet<string>) => (f: unknown) => record(f) && typeof f.fingerprint === 'string' &&
  (f.gate ? (f.action === 'open' || f.action === 'kept') && gated.has(`${f.fingerprint} ${f.gate_id}`) : RULABLE.has(f.action) && ruled.has(f.fingerprint));

const isNonBlockingInformationalNote = (f: Record<string, any>) =>
  typeof f.severity === 'string' && f.severity.toLowerCase() === 'informational' &&
  (f.action === 'skipped' || f.action === 'noted') &&
  f.blocking !== true && !f.gate && !f.gate_id &&
  f.disposition === undefined && f.status === undefined;

const derivedStillOpen = (rec: Record<string, any>, f: unknown, hasEmptyPrDiff?: (path: string) => boolean) =>
  holdsOpen(f, hasEmptyPrDiff) ||
  (rec.status_source === 'derived' && record(f) && !isVerifiedOutsideDeferred(f, hasEmptyPrDiff) &&
    isOpenFinding(f) && !isNonBlockingInformationalNote(f));

function withoutRuledNotes(
  rec: Record<string, any>,
  ruled: ReadonlySet<string>,
  gated: ReadonlySet<string>,
  hasEmptyPrDiff?: (path: string) => boolean,
): { rec: Record<string, any>; clearedByRuling: boolean } {
  if ((!ruled.size && !gated.size && !hasEmptyPrDiff) || rec.completed !== true || !Array.isArray(rec.findings)) {
    return { rec, clearedByRuling: false };
  }
  const isRuled = isRuledBy(ruled, gated);
  const isOutside = (f: unknown) => isVerifiedOutsideDeferred(f, hasEmptyPrDiff);
  const clearedFinding = (f: unknown) => isRuled(f) || isOutside(f);
  if (!rec.findings.some(clearedFinding) || rec.findings.length < Number(rec.issues_found ?? 0) ||
      rec.findings.filter(f => record(f) && isCriticalFinding(f)).length < Number(rec.critical ?? 0) ||
      rec.findings.some(f => !clearedFinding(f) && derivedStillOpen(rec, f, hasEmptyPrDiff))) return { rec, clearedByRuling: false };
  const clearedByRuling = rec.findings.some(isRuled);
  return {
    rec: { ...rec, status: 'clean', issues_found: 0, critical: 0, informational: 0, findings: rec.findings.filter(f => !isRuled(f)),
      ...(rec.status_source === 'derived' ? { unresolved: 0, critical_gaps: 0, findings_open: 0 } : {}) },
    clearedByRuling,
  };
}

const listsNone = (rec: Record<string, any>) => !Array.isArray(rec.findings) || rec.findings.length === 0;
const same = (a: unknown, b: unknown) => typeof a === 'string' && a === b;

/**
 * GST-3296 (harness-evals#515): gstack-review-read's view of the findings rulings match on a stopped row that lists none
 * inline. A Step 9 row logged with `--findings <file>` (status_source derived) takes that file's findings while the file still
 * derives the counts the row recorded. An adversarial-review row that lists none takes the findings of the review row of the
 * same pass, commit and bound tree, which carries Step 11's queued findings, so its rulings must cover that whole pass. A
 * clean row is left alone, and a file that cannot be read or no longer matches attaches nothing and sets `findings_unread`.
 */
export function withCollectedFindings(rows: Record<string, any>[]): void {
  for (const rec of rows) {
    delete rec.findings_from;
    delete rec.findings_unread;
    if (rec.status_source !== 'derived' || rec.status === 'clean' || typeof rec.findings_file !== 'string' || !listsNone(rec)) continue;
    let read;
    try { read = readJsonl(rec.findings_file); }
    catch (e: any) { rec.findings_unread = `its findings file ${rec.findings_file} is unreadable (${e.code ?? e.message})`; continue; }
    stampGateFindings(read.rows, 'unattended');
    const derived: Record<string, any> = deriveReviewStatus(read.rows);
    if (read.errors.length || ([...DERIVED_KEYS, 'findings_total', 'findings_open'] as const).some(key => rec[key] !== derived[key])) {
      rec.findings_unread = `its findings file ${rec.findings_file} no longer holds what the row recorded (${read.errors.length ? 'malformed' : `${derived.findings_open} open of ${derived.findings_total} now, ${rec.findings_open} of ${rec.findings_total} logged`})`;
      continue;
    }
    rec.findings = read.rows;
    rec.findings_from = rec.findings_file;
  }
  for (const rec of rows) {
    if (!isEdgeCaseAuditSkill(rec.skill) || rec.status === 'clean' || !listsNone(rec)) continue;
    const pass = rows.findLast(r => r.skill === 'review' && r.via === rec.via && r.pass === rec.pass && same(r.commit_full, rec.commit_full) &&
      same(r.review_binding?.end_wtree, rec.review_binding?.end_wtree));
    if (pass && !listsNone(pass)) {
      rec.findings = structuredClone(pass.findings);
      rec.findings_from = `the pass ${pass.pass} review row${pass.findings_from ? ` (${pass.findings_from})` : ''}`;
    } else if (pass?.findings_unread) rec.findings_unread = `the pass ${pass.pass} review row's findings are unavailable: ${pass.findings_unread}`;
  }
}

/**
 * GST-3267 (harness-evals#498): why the rulings did not clear a completed pass that stopped (converged:false, bound
 * `incomplete` on unchanged content). Names each finding that still holds the row open with no ruling, a `noted` or
 * `deferred` CRITICAL included, and a gate finding with the gate_id its disposition needs, or says the findings list
 * fewer issues than the row claims; undefined for any other row. Any diff review row that claims issues but lists no
 * findings says so, with why none were collected (GST-3296, harness-evals#515).
 */
export function rulingGap(
  rec: Record<string, any>,
  ruled: ReadonlySet<string>,
  gated: ReadonlySet<string>,
  hasEmptyPrDiff?: (path: string) => boolean,
): string | undefined {
  const binding = rec.review_binding;
  if (!DIFF_REVIEWS.has(rec.skill) || rec.skill === 'ship' || rec.skill === 'codex-review') return;
  const issues = Number(rec.issues_found ?? 0), critical = Number(rec.critical ?? 0);
  if (listsNone(rec) && (issues > 0 || critical > 0 || rec.status === 'issues_found' || rec.status === 'issues_open')) {
    return `it lists no findings (fcount 0) but claims ${rec.issues_found ?? 'unspecified'} issue(s) and ${rec.critical ?? 'unspecified'} CRITICAL, so no ruling can match it: ${rec.findings_unread
      ?? (isEdgeCaseAuditSkill(rec.skill) ? 'no review row of the same pass, commit and tree lists that pass\'s findings either' : 'its findings were logged neither inline nor with --findings')}`;
  }
  if (rec.scope === 'fix-range' || rec.completed !== true || rec.converged !== false || binding?.state !== 'incomplete' || !binding.start_wtree ||
      binding.start_wtree !== binding.end_wtree || !Array.isArray(rec.findings)) return;
  const listedCritical = rec.findings.filter(f => record(f) && isCriticalFinding(f)).length;
  if (rec.findings.length < issues || listedCritical < critical) {
    return `its findings list ${rec.findings.length} issue(s) and ${listedCritical} CRITICAL, fewer than the ${issues} issue(s) and ${critical} CRITICAL it claims, so no ruling can cover the rest`;
  }
  const isRuled = isRuledBy(ruled, gated);
  const rowOutsideDiff = rec.review_scope !== undefined && rec.review_scope !== 'frozen' ? undefined : hasEmptyPrDiff;
  const left = rec.findings.filter(f => !isRuled(f) && derivedStillOpen(rec, f, rowOutsideDiff))
    .map(f => !record(f) ? 'malformed finding' : `${f.fingerprint ?? 'unfingerprinted'} (${f.severity ?? 'unknown'}, ${f.action ?? 'no action'}${f.gate ? `; gate ${f.gate_id ?? 'with no gate_id'} needs a gate disposition, not a ruling` : ''})`);
  if (!left.length) return;
  return `${left.length} finding(s) still need an owner ruling at this head: ${left.slice(0, 10).join('; ')}${left.length > 10 ? `; +${left.length - 10} more` : ''} (a noted or deferred CRITICAL still counts as open)`;
}

/**
 * A row's freshness at the current content. A clean read of other content reads STALE, except a head `baseMerged` accepts
 * (gstack-review-read passes baseMergeOnly, lib/ship-receipt-patch.ts): the reviewed commit plus clean merges of the base with
 * the branch's patch unchanged.
 */
export function reviewFreshness(rec: Record<string, any>, currentWtree: string, ruled: ReadonlySet<string> = new Set(), gated: ReadonlySet<string> = new Set(),
  baseMerged?: (rec: Record<string, any>, reviewedWtree: string) => { ok: true; note: string } | { ok: false; why: string },
  hasEmptyPrDiff?: (path: string) => boolean): { status: string; reason: string } | undefined {
  if (!DIFF_REVIEWS.has(rec.skill)) return;
  if (rec.skill === 'ship') return { status: 'UNVERIFIED', reason: 'ship telemetry is not a review pass' };
  const binding = rec.review_binding;
  if (binding?.state === 'changed') {
    const short = (w: unknown) => typeof w === 'string' ? w.slice(0, 12) : 'unknown';
    return { status: 'STALE', reason: `content changed during review: the tree moved from ${short(binding.start_wtree)} to ${short(binding.end_wtree)} while ${rec.skill} ran (an edit, commit or merge landed before its row was logged), so the record cannot bind. Repair: freeze the checkout until every reviewer returns, then rerun the steps 11.5 names on the frozen tree; when the edit was your own fix, log it as a fix so gstack-review-plan picks the repeat depth (docs/troubleshooting.md#review-content-changed)` };
  }
  if (rec.scope === 'fix-range') return { status: 'UNVERIFIED', reason: 'fix-range pass; only a later full pass can clear review' };
  const rowOutsideDiff = rec.review_scope !== undefined && rec.review_scope !== 'frozen' ? undefined : hasEmptyPrDiff;
  const { rec: cleared, clearedByRuling } = withoutRuledNotes(rec, ruled, gated, rowOutsideDiff);
  const ruledStop = clearedByRuling && binding?.state === 'incomplete' && rec.converged === false;
  const wtree = ruledStop ? binding.end_wtree : rec.wtree;
  if ((binding?.state !== 'verified' && !ruledStop) || rec.completed !== true || (rec.converged !== true && !ruledStop) ||
      !wtree || binding.start_wtree !== wtree || binding.end_wtree !== wtree) {
    return { status: 'UNVERIFIED', reason: 'missing start capture or incomplete/nonconverged pass' };
  }
  let merged: string | undefined;
  if (!currentWtree || currentWtree === 'unknown' || wtree !== currentWtree) {
    const carried = currentWtree && currentWtree !== 'unknown' ? baseMerged?.(rec, wtree) : undefined;
    if (!carried?.ok) return { status: 'STALE', reason: `working-tree content differs from reviewed content${carried ? ` (${carried.why})` : ''}` };
    merged = carried.note;
  }
  // B7: a derived row carries findings_open; a resolved critical finding no
  // longer counts against it. Claimed rows keep the conservative reading of
  // issues_found, and the legacy `critical` and Codex counters stay as they were.
  rec = cleared;
  const open = typeof rec.findings_open === 'number' ? rec.findings_open : rec.issues_found;
  if (rec.status !== 'clean' || open > 0 || rec.critical > 0 ||
      (rec.skill === 'codex-review' && rec.findings > (rec.findings_fixed ?? 0)) ||
      (Array.isArray(rec.findings) && rec.findings.some(f => unresolvedFinding(f, rowOutsideDiff)))) {
    return { status: 'UNVERIFIED', reason: 'review has unresolved findings or did not finish clean' };
  }
  return { status: 'CURRENT', reason: merged ? `completed clean pass; ${merged}` : 'completed clean pass on unchanged content' };
}

