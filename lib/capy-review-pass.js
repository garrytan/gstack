// gstack /ship review pass program for Capy (lib/capy-review-pass.js, GSTA-167 calls PR 2).
// The body of an async function (tools, sleep, now, input), loaded verbatim by the loader in
// ship/DRIVER.md from `gstack-review-dispatch program`; never retyped. One call runs one pass (decision 3.5's
// fix-check with its plan's voices included, whose `review` start becomes `review-fix-check`, never a pass: GST-1031) or Step 11's voices from the manifest `gstack-review-dispatch pass` writes: render, chunked brief transport, `sent`,
// intent before create, create, poll, collect. It returns 200 s after the loader's first line
// (input.startedAt) at most; the next call resumes from the manifest. A failed, stuck or ambiguous
// reader, a brief mismatch or a failing bin returns `STOP:` for the parent; nothing is dropped. The outside
// voice is the exception (GST-1104): one that hangs past stuckMs is stopped, and one that hangs, ends empty, or
// stops or fails without findings is collected as unavailable coverage (one that left findings is collected); Step 11 returns OUTSIDE_RECORD: for its review-log rows.
// A cyber_policy refusal also plans the next attempt (`gstack-review-dispatch retry`): the newest Claude Opus on the read-only brief,
// then Gemini 4 Carbon on the original (never silently falling back to GPT Astra); the record names the last attempt and, once all were refused, the missing second-family read.
// Once Phase 2 has started <run dir>/parts (the parent of input.out), each poll or finished pass also
// returns the next phase's section parts that fit its 32 KB (`gstack-ship-parts next`, GSTA-167 C5);
// after a return that never reached the parent, rerun with input.resendParts to get that batch again.
// The fetch rule is enforced per stage (GST-1322): `gstack-review-dispatch sweep` inventories repositories and big files before a
// stage's readers start and diffs after its last is collected. A fetch quarantines the whole stage and plans one `<reader>#2` per
// slot, which this program dispatches next; a fetch on that rerun returns STOP:.
const T0 = input.startedAt ?? (await now());
const deadline = T0 + (input.budgetMs ?? 200000);
const tick = input.tickMs ?? 20000;
const stuckMs = input.stuckMs ?? 20 * 60000;
const emptyGraceMs = 60000;
const emptyDone = {};
const RETURN_BYTES = 32000;
const q = (s) => "'" + String(s).replace(/'/g, "'\\''") + "'";
const lines = [];
const sh = async (cmd) => {
  const r = await tools.capy.bash({ command: (input.launch ? '. ' + q(input.launch) + ' && ' : '') + (input.cwd ? 'cd ' + q(input.cwd) + ' && ' : '') + cmd, description: 'Ship review pass ' + input.pass, timeout: 300 });
  return { code: r.exit_code, out: r.output || '' };
};
const WRITE_BYTES = 60000;
const put = async (file, content) => {
  const bytes = new TextEncoder().encode(String(content));
  for (let at = 0; at === 0 || at < bytes.length; at += WRITE_BYTES) {
    let raw = '';
    for (const b of bytes.subarray(at, at + WRITE_BYTES)) raw += String.fromCharCode(b);
    const first = at === 0;
    const r = await sh((first ? 'mkdir -p -- "$(dirname -- ' + q(file) + ')" && ' : '') + 'printf %s ' + q(btoa(raw)) + ' | base64 -d ' + (first ? '> ' : '>> ') + q(file));
    if (r.code !== 0) throw new Error('writing ' + file + ' exited ' + r.code + ': ' + r.out.slice(-300));
  }
};
const bin = 'gstack-review-dispatch';
const sweepCmd = (stage, phase) => bin + ' sweep --manifest ' + q(input.out.replace(/\/+$/, '') + '/pass-manifest.json') + ' --stage ' + stage + ' --phase ' + phase;
const finish = (tail) => {
  const all = [...lines, ...tail];
  let text = all.join('\n');
  if (text.length <= RETURN_BYTES) return text;
  const last = '\n(return capped at 32 KB; the rest is in the files named above)\n' + all[all.length - 1];
  return all.slice(0, -1).join('\n').slice(0, Math.max(0, RETURN_BYTES - last.length)) + last;
};
const stop = (why) => finish(['STOP: ' + why]);
const logStart = input.stage === 'voices' ? (input.logStart ?? ['adversarial-review']) : (input.logStart || []);
if (!Array.isArray(logStart) || !logStart.every((s) => typeof s === 'string' && s.trim())) return stop('input.logStart must be a list of review-log start skills (strings), got ' + JSON.stringify(input.logStart) + '; nothing ran');
if (input.stage === 'voices' && !(logStart.length && logStart.every((s) => s.split(' ')[0] === 'adversarial-review' || s.split(' ')[0] === 'edge-case-audit'))) return stop('Step 11 (stage "voices") takes the adversarial-review start token, which Step 11.5 binds, so its logStart is omitted (one adversarial-review start per voice row it logs: the native adversarial and the second-model reader each log their own row) or lists only adversarial-review (with any --reservation in input.reservation), never ' + JSON.stringify(input.logStart) + '; nothing ran');
const runDir = input.out.replace(/\/+$/, '').replace(/\/[^/]+$/, '');
const nextPhase = input.stage === 'voices' ? 5 : input.step === '14.5' ? 7 : 4;
const withParts = async (tail) => {
  const s = await sh('test -f ' + q(runDir + '/parts/state.json') + ' && echo started');
  if (!s.out.startsWith('started')) return finish([...tail.slice(0, -1), 'PARTS: skipped (no ' + runDir + '/parts/state.json: Phase 2 started no parts here, or input.out is not <run dir>/<pass dir>)', tail[tail.length - 1]]);
  const room = RETURN_BYTES - [...lines, ...tail].join('\n').length - 1;
  const p = await sh('gstack-ship-parts next --run ' + q(runDir) + ' --phase ' + nextPhase + ' --room ' + Math.max(0, room) + (input.resendParts ? ' --resend' : ''));
  const body = p.out.trimEnd().split('\n');
  return finish(p.code === 0 ? [...tail.slice(0, -1), ...body, tail[tail.length - 1]] : [...tail.slice(0, -1), ...body]);
};

const mf = input.out.replace(/\/+$/, '') + '/pass-manifest.json';
const topCmd = 'if d=$(git rev-parse --show-toplevel 2>&1); then cd "$d" && pwd -P; else case "$d" in *"not a git repository"*) echo NOT_A_CHECKOUT ;; *) echo "$d"; exit 1 ;; esac; fi';
const checkReaderReach = async (want, bases) => {
  const reach = await tools.capy.bash({ command: 'b=none; for c in ' + bases.map(q).join(' ') + '; do git cat-file -e "$c^{commit}" 2>/dev/null && b=$c; done; echo "$b" && echo "$( (' + topCmd + ') 2>&1 | head -n1)" && cd ' + q(want) + ' 2>&1 && ' + topCmd, description: 'Ship review pass ' + input.pass + ' reader reach check', timeout: 300 });
  const [heldBase, startTop, ...rest] = (reach.output || '').trim().split('\n');
  const got = rest.join('\n').trim();
  if (heldBase !== 'none' && startTop !== want) return 'readers on the shared machine start in ' + startTop + ', not in ' + want + ', the checkout this pass ships, and ' + startTop + ' also holds its diff base ' + heldBase + '; a reader that ran a brief command without its cd would review that checkout\'s diff with no error, so no start token was taken and no reader was dispatched. Start /ship in the shipped checkout: run it from a thread whose working directory is ' + want + ', or one whose working directory holds no checkout of this history';
  if (reach.exit_code !== 0 || got !== want) return 'readers on the shared machine cannot reach ' + want + ', the checkout this pass ships: ' + got.slice(-300) + '; no start token was taken and no reader was dispatched. Each brief tells its reader to cd there before anything else, so that path must be readable from the directory readers start in';
  return null;
};
let preCheckedWant = null;
let preCheckedBases = null;
if (input.cwd) {
  const pre = await sh('if [ -f ' + q(mf) + ' ]; then echo EXISTS; else w=$(' + topCmd + '); st=$?; echo "$w"; if [ "$st" -ne 0 ] || [ "$w" = NOT_A_CHECKOUT ]; then exit 1; fi; mb=$(git merge-base ' + q('origin/' + input.base) + ' HEAD 2>/dev/null || git merge-base ' + q(input.base) + ' HEAD 2>/dev/null || git rev-parse --verify -q HEAD 2>/dev/null || true); echo "$mb"; fi');
  const preLines = pre.out.trim().split('\n');
  if (preLines[0] !== 'EXISTS') {
    const want = (preLines[0] || '').trim();
    if (pre.code !== 0 || !want || want === 'NOT_A_CHECKOUT') return stop('cannot read the checkout input.cwd names (' + input.cwd + '): ' + want.slice(-300));
    const mb = (preLines[1] || '').trim();
    const bases = [...new Set([input.diffBase, mb].filter(Boolean))];
    const reachErr = await checkReaderReach(want, bases);
    if (reachErr) return stop(reachErr);
    preCheckedWant = want;
    preCheckedBases = new Set(bases);
  }
}

const parseDollarAmount = (val) => {
  if (typeof val === 'number') return Number.isFinite(val) && val >= 0 ? Math.round(val * 1e6) / 1e6 : null;
  if (typeof val !== 'string') return null;
  const m = /^\$?\s*((?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?|\.\d+)$/.exec(val.trim());
  if (!m) return null;
  const n = Number(m[1].replace(/,/g, ''));
  return Number.isFinite(n) && n >= 0 ? Math.round(n * 1e6) / 1e6 : null;
};
const parseUsd = (cost) => {
  if (!cost || typeof cost !== 'object') return { listUsd: null, chargedUsd: null };
  return {
    listUsd: parseDollarAmount(cost.dollars),
    chargedUsd: parseDollarAmount(cost.charged_dollars),
  };
};
const parseCredits = (cost) => {
  if (!cost || typeof cost !== 'object') return null;
  if (typeof cost.credits === 'number' && Number.isFinite(cost.credits) && cost.credits >= 0) return cost.credits;
  const usd = parseDollarAmount(cost.dollars);
  return usd !== null ? Math.round(usd * 100000) / 100 : null;
};
const fmtUsd = (n) => n.toFixed(6).replace(/0+$/, '').replace(/\.$/, '');
const costEnv = (r) => {
  if (!r) return '';
  const exports = [];
  if (r.listUsd !== null) exports.push('export GSTACK_OBJECTIVE_LIST_COST_USD=' + q(fmtUsd(r.listUsd)));
  if (r.chargedUsd !== null) exports.push('export GSTACK_OBJECTIVE_CHARGED_COST_USD=' + q(fmtUsd(r.chargedUsd)));
  if (!exports.length) return '';
  return 'case "${GSTACK_OBJECTIVE_LIST_COST_USD:-}${GSTACK_OBJECTIVE_COST_USD:-}${GSTACK_OBJECTIVE_CHARGED_COST_USD:-}" in *[![:space:]]*) ;; *) ' + exports.join('; ') + ' ;; esac && ';
};
const reading = async () => {
  if (!tools || !tools.thread || typeof tools.thread.get !== 'function') return { tokens: null, credits: null, listUsd: null, chargedUsd: null, costUnavailable: true };
  try {
    const t = await tools.thread.get({ thread_id: input.jam || 'this' });
    const cost = t && typeof t === 'object' ? t.cost : null;
    if (!cost || typeof cost !== 'object') return { tokens: null, credits: null, listUsd: null, chargedUsd: null, costUnavailable: true };
    const usd = parseUsd(cost);
    const tokens = typeof cost.tokens === 'number' && Number.isFinite(cost.tokens) && cost.tokens >= 0 ? cost.tokens : null;
    return { tokens, credits: parseCredits(cost), listUsd: usd.listUsd, chargedUsd: usd.chargedUsd, costUnavailable: usd.listUsd === null };
  } catch {
    return { tokens: null, credits: null, listUsd: null, chargedUsd: null, costUnavailable: true };
  }
};
const initialReading = await reading();
const passCmd = [bin, 'pass', '--base', q(input.base), '--out', q(input.out), '--pass', q(input.pass)];
if (input.ledger) passCmd.push('--ledger', q(input.ledger));
if (input.extras && typeof input.extras !== 'string') {
  const file = input.out.replace(/\/+$/, '') + '/extras.json';
  await put(file, JSON.stringify(Array.isArray(input.extras) ? input.extras : [input.extras]));
  passCmd.push('--extras', q(file));
} else if (input.extras) passCmd.push('--extras', q(input.extras));
if (input.learnings) passCmd.push('--learnings-file', q(input.learnings));
if (input.diffBase) passCmd.push('--diff-base', q(input.diffBase));
if (input.step === '14.5') passCmd.push('--audit-only');
if (input.stage === 'voices') passCmd.push('--voices');
for (const [k, v] of Object.entries(input.fixCheck || {})) passCmd.push('--' + k.replace('_', '-'), q(v));
passCmd.push('--', ...(input.planFlags || []).map(q));
const capLines = (out) => String(out || '').split('\n').filter((l) => /^(PR_ROUND_CAP|PR_HISTORY_UNAVAILABLE|AMBIGUOUS_REVIEW_START|UNCONSUMED_STARTS|STOP_RECORD|PRIOR_ROUNDS|REVIEW_EVIDENCE|PRESERVED_EVIDENCE|UNRESOLVED_BLOCKERS|HUMAN_DISPOSITION_REQUIRED): /.test(l));
const load = async () => {
  const r = await sh(bin + ' show --manifest ' + q(mf));
  const at = r.out.indexOf('MANIFEST_JSON: ');
  if (r.code !== 0 || at < 0) throw new Error('show failed: ' + r.out.slice(-500));
  return JSON.parse(r.out.slice(at + 15).split('\n')[0]);
};
const mark = async (reader, state, extra) => {
  let cmd = bin + ' mark --manifest ' + q(mf) + ' --reader ' + q(reader) + ' --state ' + state;
  for (const [k, v] of Object.entries(extra || {})) cmd += ' --' + k + ' ' + q(v);
  const r = await sh(cmd);
  if (r.code !== 0) throw new Error('mark ' + reader + ' ' + state + ' failed: ' + r.out.slice(-500));
};
const normPass = (s) => {
  const t = String(s || '').trim().toLowerCase();
  if (/^[1-9]\d*$/.test(t)) return 'p' + t;
  return t.replace(/(^|[-_])pass[-_]?([1-9]\d*)(?=$|[-_])/g, '$1p$2');
};
const canonPath = async (p) => {
  const r = await sh('p=' + q(p) + '; tail=""; while [ ! -e "$p" ]; do b=$(basename -- "$p"); d=$(dirname -- "$p"); [ "$d" = "$p" ] && exit 1; tail="/$b$tail"; p="$d"; done; n=0; while [ -L "$p" ] && [ "$n" -lt 40 ]; do n=$((n+1)); t=$(readlink -- "$p") || exit 1; case "$t" in /*) p="$t" ;; *) p="$(dirname -- "$p")/$t" ;; esac; done; [ ! -L "$p" ] || exit 1; if [ -d "$p" ]; then d=$(cd -P -- "$p" 2>/dev/null && pwd -P) || exit 1; elif [ -e "$p" ]; then d=$(cd -P -- "$(dirname -- "$p")" 2>/dev/null && pwd -P) || exit 1; tail="/$(basename -- "$p")$tail"; else exit 1; fi; printf %s "${d%/}$tail"');
  return r.code === 0 && r.out ? r.out : null;
};
const CAP_LINE_PREFIX = '^PR_ROUND_CAP:\\s+branch=\\S+\\s+rounds=\\d+\\/\\d+(?:\\s+(?:head|tree|wtree|dirty)=\\S+)*\\s+';
const CAP_HISTORY_UNAVAILABLE = new RegExp(CAP_LINE_PREFIX + '\\((?:PR_HISTORY_UNAVAILABLE:\\s+hosted PR history check failed(?::|\\s*\\()|convergence fail-closed:\\s*hosted PR history unavailable\\b)');
const CAP_HISTORY_PERSIST_FAILED = new RegExp(CAP_LINE_PREFIX + '\\(discovered PR review history could not be persisted:');
const classifyRefusal = (esc) => {
  if (esc.some((l) => l.startsWith('PR_HISTORY_UNAVAILABLE:'))) {
    return { code: 'PR_HISTORY_UNAVAILABLE', transient: true, kind: 'PR_HISTORY_UNAVAILABLE: hosted PR history check failed' };
  }
  if (esc.some((l) => CAP_HISTORY_UNAVAILABLE.test(l))) {
    return { code: 'PR_HISTORY_UNAVAILABLE', transient: true, kind: 'PR_ROUND_CAP: hosted PR history check failed' };
  }
  if (esc.some((l) => /^STOP_RECORD:\s+reason=PR_HISTORY_PERSIST_FAILED(?:\s|$)/.test(l))) {
    return { code: 'PR_HISTORY_PERSIST_FAILED', transient: true, kind: 'PR_HISTORY_PERSIST_FAILED: discovered PR review history could not be persisted' };
  }
  if (esc.some((l) => CAP_HISTORY_PERSIST_FAILED.test(l))) {
    return { code: 'PR_HISTORY_PERSIST_FAILED', transient: true, kind: 'PR_ROUND_CAP: discovered PR review history could not be persisted' };
  }
  if (esc.some((l) => l.startsWith('PR_ROUND_CAP:'))) {
    return { code: 'PR_ROUND_CAP', transient: false, kind: 'PR_ROUND_CAP: branch review stop reached (see the reason above; round counts never stop a review)' };
  }
  if (esc.some((l) => l.startsWith('AMBIGUOUS_REVIEW_START:'))) {
    return { code: 'AMBIGUOUS_REVIEW_START', transient: true, kind: 'AMBIGUOUS_REVIEW_START: unconsumed unmatched review start on branch' };
  }
  return null;
};
const manifestOwned = async (existing) => {
  if (!existing || typeof existing !== 'object') return false;
  if (normPass(existing.pass) !== normPass(input.pass)) return false;
  if (Boolean(existing.voices_only) && input.stage !== 'voices') return false;
  if (input.stage === 'voices' && existing.next === 'targeted') return false;
  if ((input.step === '14.5') !== (existing.next === 'audit')) return false;
  if (input.ledger && existing.ledger && String(existing.ledger) !== String(input.ledger)) {
    const [got, want] = await Promise.all([canonPath(existing.ledger), canonPath(input.ledger)]);
    if (!got || !want || got !== want) return false;
  }
  return true;
};
const activeStagesFor = (existing) => {
  const s = input.stage === 'voices' ? ['voices'] : ['first', 'specialists', 'red-team'];
  if (input.stage !== 'voices' && existing && (existing.next === 'fix-check' || existing.next === 'targeted')) s.push('voices');
  return s;
};
const readOwnedTargets = async (knownManifest) => {
  const info = { owned: false, targetByPath: new Map(), unresolvedIntents: [] };
  let existing = knownManifest || null;
  if (!existing) {
    try { existing = await load(); } catch { return info; }
  }
  if (!(await manifestOwned(existing))) return info;
  info.owned = true;
  const stages = activeStagesFor(existing);
  const owned = (existing.readers || []).filter((r) => stages.includes(r.stage));
  for (const r of owned) {
    if (r.path && (r.state === 'created' || r.state === 'queued')) {
      const p = String(r.path);
      if (!info.targetByPath.has(p)) info.targetByPath.set(p, []);
      info.targetByPath.get(p).push(r);
    }
  }
  const knownPaths = new Set((existing.readers || []).map((x) => (x && x.path ? String(x.path) : '')).filter(Boolean));
  const intentReaders = owned.filter((r) => r.state === 'intent');
  if (intentReaders.length) {
    let tasks = null;
    if (tools && tools.subagent && typeof tools.subagent.list === 'function') {
      try {
        const listed = await tools.subagent.list({});
        if (listed && Array.isArray(listed.tasks)) tasks = listed.tasks;
      } catch {}
    }
    for (const r of intentReaders) {
      if (!r.title || !tasks || intentReaders.filter((x) => x.title === r.title).length !== 1) {
        info.unresolvedIntents.push(r.reader);
        continue;
      }
      const matches = tasks.filter((t) => t && t.title === r.title);
      if (matches.length !== 1) {
        info.unresolvedIntents.push(r.reader);
        continue;
      }
      const t = matches[0];
      const p = t.path ? String(t.path) : '';
      if (!p || ['done', 'failed', 'stopped'].includes(t.status) || knownPaths.has(p)) {
        info.unresolvedIntents.push(r.reader);
        continue;
      }
      if (!info.targetByPath.has(p)) info.targetByPath.set(p, []);
      info.targetByPath.get(p).push(r);
    }
  }
  return info;
};
const stopActiveOnCapRefusal = async (knownManifest) => {
  const out = { activePaths: [], stoppedPaths: [], failedPaths: [], unresolvedIntents: [] };
  const info = await readOwnedTargets(knownManifest);
  if (!info.owned) return out;
  out.unresolvedIntents = info.unresolvedIntents;
  out.activePaths = [...info.targetByPath.keys()];
  if (out.activePaths.length && tools && tools.subagent && typeof tools.subagent.stop === 'function') {
    try {
      const stopRes = await tools.subagent.stop({ paths: out.activePaths });
      if (stopRes && Array.isArray(stopRes.results)) {
        const okSet = new Set(stopRes.results.filter((x) => x && (x.ok || x.already_stopped)).map((x) => String(x.path)));
        out.stoppedPaths = out.activePaths.filter((p) => okSet.has(p));
      } else {
        out.stoppedPaths = [...out.activePaths];
      }
    } catch {}
  }
  const stoppedSet = new Set(out.stoppedPaths);
  out.failedPaths = out.activePaths.filter((p) => !stoppedSet.has(p));
  const marked = new Set();
  for (const p of out.stoppedPaths) {
    for (const r of info.targetByPath.get(p) || []) {
      if (marked.has(r.reader)) continue;
      marked.add(r.reader);
      try {
        await mark(r.reader, 'failed', r.path ? { error: 'stopped by cap refusal' } : { path: p, error: 'stopped by cap refusal' });
      } catch {}
    }
  }
  return out;
};
const formatStopDetail = (st) => {
  const parts = [];
  if (st.stoppedPaths.length) parts.push('stopped active subagent(s) ' + st.stoppedPaths.join(','));
  if (st.failedPaths.length) parts.push('active subagent(s) ' + st.failedPaths.join(',') + ' could not be stopped');
  if (st.unresolvedIntents.length) parts.push('unresolved intent reader(s) ' + st.unresolvedIntents.join(','));
  return parts.length ? parts.join('; ') : 'zero prompts or subagents dispatched';
};
const formatTransientDetail = (info) => {
  const parts = [];
  const activePaths = [...info.targetByPath.keys()];
  if (activePaths.length) parts.push('subagent(s) ' + activePaths.join(','));
  if (info.unresolvedIntents.length) parts.push('intent reader(s) ' + info.unresolvedIntents.join(','));
  return parts.length
    ? 'no new prompts or subagents dispatched; existing active ' + parts.join(' and ') + ' left running'
    : 'zero prompts or subagents dispatched';
};
const envSet = async (expr) => { const r = await sh('case "' + expr + '" in *[![:space:]]*) printf 1 ;; *) printf 0 ;; esac'); return r.code === 0 && r.out.trim() === '1'; };
const hasCallerCostOverride = () => envSet('${GSTACK_OBJECTIVE_LIST_COST_USD:-}${GSTACK_OBJECTIVE_COST_USD:-}${GSTACK_OBJECTIVE_CHARGED_COST_USD:-}');
const hasExplicitCostCapEnv = () => envSet('${GSTACK_OBJECTIVE_MAX_COST_USD:-}');
const runGateProbe = async (mode, rootHint, extraArgs) => {
  const probeScript = 'const fs=require("node:fs"),path=require("node:path");let root=process.argv[2]||"";if(!root||!fs.existsSync(path.join(root,"lib","branch-review-rounds.ts"))){for(const d of [process.argv[3],process.argv[4]]){if(d){try{const c=path.resolve(path.dirname(fs.realpathSync(d)),"..");if(fs.existsSync(path.join(c,"lib","branch-review-rounds.ts"))){root=c;break;}}catch{}}}}const {evaluateDispatchGate}=await import(path.join(root,"lib","branch-review-rounds.ts"));const isCost=(r)=>/invalid GSTACK_OBJECTIVE_LIST_COST_USD|invalid_cost_env/.test(String(r||""));if(process.argv[1]==="stage"){const so={kind:"stage",manifestPath:process.argv[5],stage:process.argv[7]||"voices",base:process.argv[6],probeOnly:true};const g0=evaluateDispatchGate(process.cwd(),process.env,so);if(!g0||!g0.allowed){if(process.argv[8]==="conv"&&g0&&g0.summary&&/lacks an admitted convergence round/.test(String(g0.reason||""))){const {checkActiveConvergenceGuard}=await import(path.join(root,"lib","review-convergence-bridge.ts"));const cg=checkActiveConvergenceGuard(process.cwd(),{...process.env,GSTACK_OBJECTIVE_LIST_COST_USD:"unavailable"},{summary:g0.summary,effectiveRound:3,cleanUnchangedTree:true});console.log(cg.allowed?"ALLOW":isCost(cg.reason)?"COST_UNAVAILABLE":"DEFER");}else{console.log("DEFER");}}else if(process.argv[8]!=="conv"&&process.argv[8]!=="ro"&&process.argv[9]!=="voices"&&g0.summary&&g0.summary.rounds<=g0.summary.cap&&!(g0.summary.records||[]).some((r)=>r&&(r.convergence_mode===true||r.read_only===true))){console.log("NON_CONV");}else{const g1=evaluateDispatchGate(process.cwd(),{...process.env,GSTACK_OBJECTIVE_LIST_COST_USD:"unavailable"},so);console.log(!g1||g1.allowed?"ALLOW":isCost(g1.reason)?"COST_UNAVAILABLE":"DEFER");}}else{const {parsePlanHistoryArgs}=await import(path.join(root,"lib","branch-review-starts.ts"));const raw=JSON.parse(process.argv[5]);const opts={...raw,...parsePlanHistoryArgs(raw.planFlags||[]),probeOnly:true};delete opts.planFlags;const g0=evaluateDispatchGate(process.cwd(),process.env,opts);if(!g0||!g0.allowed){console.log("DEFER");}else if(g0.mode==="normal"&&!opts.voicesOnly){console.log("ALLOW");}else{const g1=evaluateDispatchGate(process.cwd(),{...process.env,GSTACK_OBJECTIVE_LIST_COST_USD:"unavailable"},opts);console.log(!g1||g1.allowed?"ALLOW":isCost(g1.reason)?"COST_UNAVAILABLE":"DEFER");}}';
  return await sh('GSTACK_BUN_CONFIG=/dev/null; case "${OSTYPE:-}" in msys*|cygwin*) if command -v cygpath >/dev/null 2>&1; then GSTACK_BUN_CONFIG=NUL; fi ;; esac; _disp=$(command -v gstack-review-dispatch 2>/dev/null || true); _plan=$(command -v gstack-review-plan 2>/dev/null || true); bun --no-env-file --config="${GSTACK_BUN_CONFIG:-/dev/null}" -e ' + q(probeScript) + ' ' + q(mode) + ' ' + q(rootHint || '') + ' "$_disp" "$_plan" ' + extraArgs.map(q).join(' '));
};
let nonConvManifest = false;
const isManifestCostCapped = async (mfObj) => {
  if (nonConvManifest && !mfObj.convergence_mode && !mfObj.voices_only && !mfObj.read_only && input.stage !== 'voices') return false;
  const nextSt = (input.stage === 'voices' || mfObj.voices_only)
    ? 'voices'
    : ((mfObj.readers || []).find((x) => x.state !== 'collected' && !(x.state === 'failed' && x.superseded_by))?.stage || 'voices');
  const r = await runGateProbe('stage', mfObj.checklist_root || '', [mf, mfObj.base || input.base, nextSt, mfObj.convergence_mode === true ? 'conv' : (mfObj.read_only === true ? 'ro' : ''), mfObj.voices_only ? 'voices' : '']);
  if (r.code !== 0) return Boolean(mfObj.convergence_mode || mfObj.voices_only || mfObj.read_only || (await hasExplicitCostCapEnv()));
  const tok = r.out.trim().split('\n').pop();
  if (tok === 'NON_CONV' && !mfObj.convergence_mode && !mfObj.voices_only && !mfObj.read_only) nonConvManifest = true;
  return tok === 'COST_UNAVAILABLE';
};
const prePassCostStop = async (readingUsed) => {
  if (!readingUsed || !readingUsed.costUnavailable || input.step === '14.5') return null;
  if (await hasCallerCostOverride()) return null;
  const ex = await sh('test -f ' + q(mf) + ' && printf 1 || printf 0');
  if (ex.code !== 0 || ex.out.trim() === '1') return null;
  const pf = input.planFlags || [];
  const planRes = await sh(['gstack-review-plan', '--base', q(input.base), ...pf.map(q), '--json'].join(' '));
  const jLine = planRes.out.split('\n').find((l) => l.trim().startsWith('{'));
  if (planRes.code !== 0 || !jLine) return null;
  let p = null;
  try { p = JSON.parse(jLine); } catch { return null; }
  if (!p || (p.branch_round_cap && p.branch_round_cap.blocked)) return null;
  const step = p.next && p.next.step;
  const voicesOnly = input.stage === 'voices';
  if (step !== 'full' && step !== 'scoped' && step !== 'fix-check' && step !== 'targeted' && !(step === 'voices' && voicesOnly)) return null;
  if (step === 'targeted') return null;
  const isConvPlan = Boolean(p.branch_round_cap && ['convergence-continue', 'read-only-verify', 'retry-incomplete'].includes(p.branch_round_cap.mode));
  if (p.branch_round_cap && !isConvPlan && !voicesOnly) return null;
  const gateOpts = {
    kind: 'pass', out: input.out, passId: String(input.pass || '').toLowerCase(),
    voicesOnly, postReview: pf.includes('--post-review'), nextStep: step,
    readOnly: Boolean(p.next && p.next.readOnly), base: input.base, planFlags: pf,
  };
  const r = await runGateProbe('pass', '', [JSON.stringify(gateOpts)]);
  if (r.code !== 0 ? (isConvPlan || (await hasExplicitCostCapEnv())) : r.out.trim().split('\n').pop() === 'COST_UNAVAILABLE') {
    lines.push('NEXT: stop (COST_SENSOR_UNAVAILABLE)');
    return stop('COST_SENSOR_UNAVAILABLE: live thread USD cost unavailable under active cost cap; zero prompts or subagents dispatched');
  }
  for (const al of (p.branch_round_cap && Array.isArray(p.branch_round_cap.lines) ? p.branch_round_cap.lines : [])) {
    if (typeof al === 'string' && al.startsWith('CONVERGENCE_AUDIT_ADVISORY:')) lines.push(al);
  }
  return null;
};
const convergenceCostStop = async (readingUsed, mfObj, opts) => {
  if (!readingUsed || !readingUsed.costUnavailable || input.step === '14.5') return null;
  if (!mfObj || mfObj.next === 'audit' || mfObj.next === 'targeted') return null;
  if (await hasCallerCostOverride()) return null;
  if (!(await isManifestCostCapped(mfObj))) return null;
  let cancelNote = '';
  if (opts && opts.cancelRendered && !mfObj.voices_only && !mfObj.readers.some((r) => !['planned', 'rendered'].includes(r.state))) {
    const rendered = mfObj.readers.filter((x) => x.state === 'rendered' && x.role);
    for (const r of rendered) {
      const cr = await sh(bin + ' cancel --ledger ' + q(mfObj.ledger) + roleArgs(r) + ' --reason ' + q('convergence cost sensor unavailable with 0 readers dispatched'));
      if (cr.code !== 0) {
        lines.push('NEXT: stop (COST_SENSOR_UNAVAILABLE)');
        return stop('COST_SENSOR_UNAVAILABLE: live thread USD cost unavailable during convergence gate; failed to cancel rendered reader ' + r.reader + ' (exit ' + cr.code + '): ' + cr.out.slice(-300));
      }
    }
    if (rendered.length) cancelNote = ' (retired empty pass; retry with a fresh --out/--pass after recovery)';
  }
  lines.push('NEXT: stop (COST_SENSOR_UNAVAILABLE)');
  const detail = formatTransientDetail(await readOwnedTargets(mfObj));
  return stop('COST_SENSOR_UNAVAILABLE: live thread USD cost unavailable during convergence gate; ' + detail + cancelNote);
};
const preCostStop = await prePassCostStop(initialReading);
if (preCostStop) return preCostStop;
const pr = await sh(costEnv(initialReading) + passCmd.join(' '));
if (pr.code !== 0) {
  const esc = capLines(pr.out);
  const refusal = esc.length ? classifyRefusal(esc) : null;
  if (refusal) {
    lines.push(...esc);
    const detail = refusal.transient
      ? formatTransientDetail(await readOwnedTargets())
      : formatStopDetail(await stopActiveOnCapRefusal());
    return stop(refusal.kind + '; ' + detail);
  }
  return stop('gstack-review-dispatch pass exited ' + pr.code + ': ' + pr.out.slice(-1500));
}
const passOut = pr.out.trimEnd().split('\n');
if (passOut[passOut.length - 1].startsWith('PASS: none ')) return finish(passOut);
const resumed = passOut.some((l) => l.startsWith('MANIFEST: ') && l.endsWith(' resumed'));
lines.push(...passOut.filter((l) => !resumed || l.startsWith('MANIFEST: ')));
const briefText = async (r) => {
  let text = '';
  for (let i = 0; i < r.chunks; i++) {
    const c = await sh(bin + ' chunk --manifest ' + q(mf) + ' --reader ' + q(r.reader) + ' --index ' + i);
    const nl = c.out.indexOf('\n');
    const head = c.out.slice(0, nl);
    if (c.code !== 0 || !head.startsWith('BRIEF_CHUNK: ') || !head.includes(' of=' + r.chunks + ' ') || !head.endsWith('sha256=' + r.sha256)) throw new Error('chunk ' + i + ' of ' + r.reader + ': ' + c.out.slice(0, 300));
    text += JSON.parse(c.out.slice(nl + 1).split('\n')[0]);
  }
  return text;
};
const roleArgs = (r) => ' --role ' + q(r.role) + (r.name ? ' --name ' + q(r.name) : '') + (r.slice ? ' --slice ' + r.slice.index + '/' + r.slice.total : '');
const REASONING = { medium: 'medium', light: 'low' };
const FAMILY_ALIASES = { particle: 'deepseek', 'particle-ai': 'deepseek', moonshotai: 'moonshot', 'meta-llama': 'meta', mistralai: 'mistral', alibaba: 'qwen' };
const family = (id) => {
  const prefix = typeof id === 'string' && id.includes('/') ? id.slice(0, id.indexOf('/')).toLowerCase() : '';
  return FAMILY_ALIASES[prefix] || prefix;
};
const DEFAULT_OUTSIDE = { model_id: 'openai/gpt-6.2-sol', reasoning_mode: 'medium' };
const voiceFile = input.out.replace(/\/+$/, '') + '/voice-models.json';
let voices = { laneModel: null, readers: {} };
let laneFamily = family(input.laneModel);
const modelOf = (r) => r.model || (r.cross_family ? (input.models || {})['outside-voice'] || (laneFamily === 'anthropic' ? DEFAULT_OUTSIDE : undefined) : undefined) || (r.reader in voices.readers ? voices.readers[r.reader] || undefined
  : (input.models || {})[r.role === 'specialist-batched' ? 'specialist' : r.role]
  || (r.role === 'outside-voice' && laneFamily === 'anthropic' ? DEFAULT_OUTSIDE : undefined)
  || (REASONING[r.effort] && input.laneModel ? { model_id: input.laneModel, reasoning_mode: REASONING[r.effort] } : undefined));
const outsideNote = (r, source) => {
  const ov = modelOf(r);
  const isDefault = laneFamily === 'anthropic' && ov.model_id === DEFAULT_OUTSIDE.model_id && ov.reasoning_mode === DEFAULT_OUTSIDE.reasoning_mode;
  return 'OUTSIDE_VOICE: ' + ov.model_id + ' reasoning=' + (ov.reasoning_mode || 'default') + ' ' + source
    + (isDefault ? ' (default configuration)' : '; outside the default configuration (' + DEFAULT_OUTSIDE.model_id + ' at ' + DEFAULT_OUTSIDE.reasoning_mode + ' beside an anthropic lane)');
};
const familyStop = (readers) => {
  const native = readers.find((x) => x.role === 'adversarial-native');
  const nativeFamily = family(native && modelOf(native) ? modelOf(native).model_id : undefined);
  for (const ov of readers.filter((x) => x.role === 'outside-voice' && !['created', 'collected', 'failed'].includes(x.state))) {
    const om = modelOf(ov);
    if (!om) return "the outside voice needs input.models['outside-voice'] (a model of another family); none was given";
    const lane = voices.laneModel || input.laneModel;
    if (!laneFamily && !nativeFamily) return 'the outside voice ' + om.model_id + ' cannot be checked against another family: ' + (lane ? 'the lane model ' + lane + ' has no provider prefix and no native voice model was given' : 'neither input.laneModel nor a native voice model was given');
    const f = family(om.model_id);
    if (!f) return 'the outside voice ' + om.model_id + ' has no provider prefix, so its family cannot be checked';
    if (f === laneFamily || f === nativeFamily) return 'the outside voice ' + om.model_id + ' is the ' + f + ' family, the same as the ' + (f === nativeFamily ? 'native voice' : 'lane model') + "; Step 11 needs input.models['outside-voice'] from another family";
  }
  return null;
};
const voiceArgs = (m, r) => {
  if (r.role !== 'outside-voice') return '';
  const native = m.readers.find((x) => x.role === 'adversarial-native');
  const nm = voices.laneModel || input.laneModel || (native && modelOf(native) ? modelOf(native).model_id : undefined);
  const om = modelOf(r);
  return (om ? ' --outside-model ' + q(om.model_id) + ' --outside-provider host-subagent' : '') + (nm ? ' --native-model ' + q(nm) : '');
};
const safe = (s) => s.replace(/[^a-zA-Z0-9._-]/g, '_');
const UNAVAILABLE = 'unavailable: ';
const ASKED_AGAIN = 'asked to send its reply again';
const recordUnavailable = async (m, r, why) => {
  const file = m.out + '/out/' + safe(r.reader) + '.unavailable.txt';
  await put(file, 'outside voice (' + modelOf(r).model_id + ') ' + why + '\n');
  const c = await sh(bin + ' collect --ledger ' + q(m.ledger) + roleArgs(r) + voiceArgs(m, r) + ' --output ' + q(file) + ' --merged ' + q(m.merged) + ' --manifest ' + q(mf) + ' --unavailable ' + q(why) + ' --host-error');
  if (c.code !== 0) return stop('collect --unavailable ' + r.reader + ' exited ' + c.code + ': ' + c.out.slice(-500));
  lines.push(c.out.trim());
  await mark(r.reader, 'collected', { output: file, error: UNAVAILABLE + why });
  return null;
};
const CYBER = 'refused under cyber_policy';
const refusal = async (m, r, error) => {
  const file = m.out + '/out/' + safe(r.reader) + '.host-error.txt';
  await put(file, error);
  const c = await sh(bin + ' retry --manifest ' + q(mf) + ' --reader ' + q(r.reader) + ' --error-file ' + q(file));
  if (c.code !== 0) throw new Error('retry ' + r.reader + ' exited ' + c.code + ': ' + c.out.slice(-500));
  lines.push(...c.out.trim().split('\n'));
  return c.out.includes('RETRY: none ') ? '' : CYBER + ' (' + error.trim().split('\n')[0].slice(0, 240) + ')';
};
const cyberWhy = (error) => {
  const line = error.split(/\r?\n/).map((l) => l.trim()).find((l) => /\bcyber_policy\b/.test(l));
  return line ? CYBER + ' (' + line.slice(0, 240) + ')' : '';
};
const attempts = (m, r) => {
  const chain = [r];
  while (chain[0].retry_of) chain.unshift(m.readers.find((x) => x.reader === chain[0].retry_of));
  return chain;
};
const named = (r) => modelOf(r).model_id + (r.read_only ? ' (read-only retry brief)' : '');
const listed = (a) => (a.length < 2 ? a.join('') : a.slice(0, -1).join(', ') + ' and ' + a[a.length - 1]);
const retryNote = (m, r, lost) => {
  const chain = attempts(m, r);
  if (chain.length < 2) return '';
  const refused = chain.filter((x) => String(x.error || '').includes(CYBER));
  const last = chain[chain.length - 1];
  const note = !lost ? 'second-family read by ' + modelOf(last).model_id + ' on the ' + (last.read_only ? 'read-only retry' : 'original') + ' brief after cyber_policy refused ' + listed(refused.map(named))
    : 'second-family read missing: cyber_policy refused ' + listed(refused.map(named)) + (refused.includes(last) ? '' : '; ' + named(last) + ' ' + String(last.error).slice(UNAVAILABLE.length));
  return ',"outside_note":' + JSON.stringify(note);
};
const active = input.stage === 'voices' ? ['voices'] : ['first', 'specialists', 'red-team'];
const beforeKey = input.stage === 'voices' ? 'before_voices' : 'before';

try {
  let m = await load();
  const postLoadCostStop = await convergenceCostStop(initialReading, m, { cancelRendered: !resumed && !passOut.some((l) => l.startsWith('ROUND_RETRY:')) });
  if (postLoadCostStop) return postLoadCostStop;
  if (input.stage !== 'voices' && (m.next === 'fix-check' || m.next === 'targeted')) active.push('voices');
  if (active.includes('voices')) {
    const v = await sh('cat ' + q(voiceFile) + ' 2>/dev/null || true');
    if (v.out.trim()) voices = JSON.parse(v.out);
    if (voices.laneModel) laneFamily = family(voices.laneModel);
  }
  if (input.stage === 'voices' && !m.readers.some((r) => r.stage === 'voices')) return finish(['VOICES: none (the pass plan lists no Step 11 voice)', 'NEXT: judge']);
  if (input.cwd && !m.readers.some((r) => active.includes(r.stage) && !['planned', 'rendered'].includes(r.state))) {
    let want = preCheckedWant;
    if (!want) {
      const ship = await sh(topCmd);
      want = ship.out.trim();
      if (ship.code !== 0 || want === 'NOT_A_CHECKOUT') return stop('cannot read the checkout input.cwd names (' + input.cwd + '): ' + want.slice(-300));
    }
    const bases = [...new Set([m.diff_base, ...m.readers.filter((r) => active.includes(r.stage)).map((r) => r.diff_base)].filter(Boolean))];
    if (!preCheckedBases || bases.some((b) => !preCheckedBases.has(b))) {
      const reachErr = await checkReaderReach(want, bases);
      if (reachErr) {
        if (!m.readers.some((r) => !['planned', 'rendered'].includes(r.state))) {
          for (const r of m.readers.filter((x) => x.state === 'rendered' && x.role)) {
            await sh(bin + ' cancel --ledger ' + q(m.ledger) + roleArgs(r) + ' --reason ' + q('pre-dispatch reader reach check aborted with 0 readers dispatched'));
          }
        }
        return stop(reachErr);
      }
    }
  }
  const starts = input.stage !== 'voices' && m.next === 'fix-check' ? logStart.map((s) => (s.split(' ')[0] === 'review' ? 'review-fix-check' + s.slice(6) : s)) : [...logStart];
  const voiceRows = input.stage === 'voices' ? m.readers.filter((r) => r.stage === 'voices' && !r.retry_of && (r.slice ? r.slice.index : 1) === 1 && r.role === 'outside-voice').length : 0;
  while (starts.length < voiceRows) starts.push(starts[0]);
  const START_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const FIX_BASE_LINE = /^FIX_BASE=(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;
  const seen = {};
  for (const s of starts) {
    const nth = (seen[s] = (seen[s] || 0) + 1);
    const key = (input.stage === 'voices' ? 'voices:' : 'pass:') + s + (nth > 1 ? '#' + nth : '');
    if ((m.log_starts || {})[key]) continue;
    const l = await sh('gstack-review-log --start ' + s.split(' ').map(q).join(' ') + (input.reservation ? ' --reservation ' + q(input.reservation) : ''));
    if (l.code !== 0) return stop('gstack-review-log --start ' + s + ' exited ' + l.code + ': ' + l.out.slice(-500));
    const trimmed = l.out.trim();
    const startLines = trimmed ? trimmed.split(/\r?\n/).map((line) => line.trim()) : [];
    const token = startLines[0] || '';
    const extraLine = startLines.length === 2 ? startLines[1] : '';
    const wantsFixRange = s.split(' ').includes('--fix-range');
    if (
      !START_UUID.test(token)
      || (wantsFixRange ? (startLines.length !== 2 || !FIX_BASE_LINE.test(extraLine)) : startLines.length !== 1)
    ) {
      return stop('gstack-review-log --start ' + s + ' returned malformed start output: ' + l.out.slice(-500));
    }
    const k = await sh(bin + ' mark --manifest ' + q(mf) + ' --log-start ' + q(key) + ' --token ' + q(token));
    if (k.code !== 0) return stop('recording the ' + s + ' start token exited ' + k.code + ': ' + k.out.slice(-500));
    lines.push('REVIEW_LOG_START: ' + s + (nth > 1 ? ' #' + nth : '') + ' token=' + token + (extraLine ? ' ' + extraLine : ''));
  }
  const removed = (r) => ['specialist', 'specialist-batched', 'adversarial-native', 'targeted', 'fix-check'].includes(r.role);
  const settled = (r) => r.state === 'collected' || (r.state === 'failed' && !!r.superseded_by) || removed(r);
  const collectRemoved = async (list, last) => {
    for (const r of m.readers.filter((x) => removed(x) && ['intent', 'queued', 'created'].includes(x.state))) {
      const [t, twin] = list.tasks.filter((x) => (r.path ? x.path === r.path : x.title === r.title));
      if (twin && last) lines.push('REMOVED_READER_UNREAD: ' + r.reader + ' has several subagents titled "' + r.title + '"; read what each answered before shipping');
      if (!t || twin) continue;
      const g = t.status === 'draft' ? null : await tools.subagent.get({ path: t.path, transcript: 'none' });
      if (g && g.summary) {
        const file = m.out + '/out/' + safe(r.reader) + '.txt';
        await put(file, g.summary);
        if (r.state !== 'created') await mark(r.reader, 'created', { path: t.path });
        const c = await sh(bin + ' collect --ledger ' + q(m.ledger) + roleArgs(r) + ' --output ' + q(file) + ' --merged ' + q(m.merged) + ' --manifest ' + q(mf));
        if (c.code === 0) { lines.push(c.out.trim()); await mark(r.reader, 'collected', { output: file }); }
        else if (last) lines.push('REMOVED_READER_UNREAD: ' + r.reader + ' answered but could not be collected; read ' + file + ' before shipping');
      } else if (last) {
        if (t.status !== 'draft') await tools.subagent.stop({ paths: [t.path] });
        lines.push('REMOVED_READER_STOPPED: ' + r.reader + ' path=' + t.path + ' (code review no longer runs it; it had not answered)');
      }
    }
  };
  for (;;) {
    const failed = m.readers.find((x) => active.includes(x.stage) && x.state === 'failed' && !x.superseded_by && !removed(x));
    if (failed) {
      if (/^(?:returned_refusal|pre_dispatch_incompatible)\b/.test(failed.error || '')) {
        return stop(failed.reader + ' blocked (' + failed.error + '); mandatory review is incomplete (review_complete=false); record the blocked stop with gstack-ship-receipt stop --run <run> --ledger ' + m.ledger + ' and gstack-ship-receipt result');
      }
      return stop(failed.reader + ' (subagent ' + failed.path + ') ' + (failed.error || 'failed') + '; its review is incomplete, so the pass cannot certify coverage; restore it with a fresh pass under a new --pass and --out');
    }
    const list = await tools.subagent.list({});
    const byTitle = (t) => list.tasks.filter((x) => x.title === t);
    const byPath = new Map(list.tasks.map((x) => [x.path, x]));
    for (const r of m.readers.filter((x) => active.includes(x.stage) && x.state === 'intent' && !removed(x))) {
      const found = byTitle(r.title);
      if (found.length !== 1) return stop(r.reader + ' was being created when the last program ended and ' + found.length + ' subagents carry its title "' + r.title + '"; check them by hand before any rerun');
      await mark(r.reader, found[0].status === 'draft' ? 'queued' : 'created', { path: found[0].path });
    }
    m = await load();
    const sameFamily = active.includes('voices') && familyStop(m.readers);
    if (sameFamily) return stop(sameFamily);
    for (const r of m.readers.filter((x) => active.includes(x.stage) && x.state === 'queued' && !removed(x))) {
      const t = byPath.get(r.path);
      if (t && t.status !== 'draft') { await mark(r.reader, 'created', {}); continue; }
      if (r.role === 'outside-voice') {
        const may = await sh(bin + ' mark --manifest ' + q(mf) + ' --reader ' + q(r.reader) + ' --may-send');
        if (may.code !== 0) return stop(may.out.trim());
      }
      const model = modelOf(r);
      const s = await tools.subagent.start({ indices: [Number(r.path)], machine: 'shared', ...(model ? { model } : {}) });
      if ((s.started || []).length) {
        if (r.role === 'outside-voice') lines.push(outsideNote(r, 'as dispatched, started from the queue'));
        await mark(r.reader, 'created', {});
      }
      else if (r.state_at && (await now()) - Date.parse(r.state_at) > stuckMs) return stop(r.reader + ' (subagent ' + r.path + ') still queued after ' + Math.round(stuckMs / 60000) + ' minutes; free a subagent slot, then rerun');
    }
    let blockedRefusal = null;
    for (const r of m.readers.filter((x) => active.includes(x.stage) && x.state === 'created' && !removed(x))) {
      const t = byPath.get(r.path);
      if (!t) return stop(r.reader + "'s subagent " + r.path + ' is missing from the subagent list');
      const outside = r.role === 'outside-voice';
      const ended = t.status === 'failed' || t.status === 'stopped';
      if (ended && !outside) { await mark(r.reader, 'failed', { error: t.status }); return stop(r.reader + ' (subagent ' + r.path + ') ' + t.status + '; its review is incomplete, so the pass cannot certify coverage'); }
      const stuck = async () => r.state_at && (await now()) - Date.parse(r.state_at) > stuckMs;
      const g = t.status === 'done' || t.status === 'idle' || ended ? await tools.subagent.get({ path: r.path, transcript: 'none' }) : null;
      const hostError = outside && ended && g && g.latest_error ? g.latest_error : '';
      if (ended && !(g && g.summary)) {
        const refused = hostError ? await refusal(m, r, hostError) : '';
        const s = await recordUnavailable(m, r, refused || t.status + ' with no result');
        if (s) return s;
        continue;
      }
      if (!g || !g.summary) {
        if (t.status === 'done') {
          const seen = (emptyDone[r.reader] ??= await now());
          if ((await now()) - seen < emptyGraceMs) continue;
          if (!outside) return stop(r.reader + ' (subagent ' + r.path + ') finished with no output');
          const s = await recordUnavailable(m, r, 'finished with no output');
          if (s) return s;
          continue;
        }
        if (!(await stuck())) continue;
        const why = 'still ' + t.status + ' after ' + Math.round(stuckMs / 60000) + ' minutes with no output';
        if (!outside) return stop(r.reader + ' (subagent ' + r.path + ') ' + why);
        await tools.subagent.stop({ paths: [r.path] });
        const s = await recordUnavailable(m, r, why + '; stopped');
        if (s) return s;
        continue;
      }
      const again = String(r.error || '').startsWith(ASKED_AGAIN), first = m.out + '/out/' + safe(r.reader) + '.txt';
      const file = again ? m.out + '/out/' + safe(r.reader) + '.again.txt' : first;
      await put(file, g.summary);
      if (again && (await sh('cmp -s ' + q(first) + ' ' + q(file))).code === 0) {
        if (await stuck()) return stop(r.reader + ' (subagent ' + r.path + ') sent no new reply ' + Math.round(stuckMs / 60000) + ' minutes after it was asked again; its first reply cannot be read, so its review is incomplete');
        continue;
      }
      if (ended) {
        const why = (hostError && cyberWhy(hostError)) || t.status + ' before finishing its review';
        const u = await sh(bin + ' collect --ledger ' + q(m.ledger) + roleArgs(r) + voiceArgs(m, r) + ' --output ' + q(file) + ' --merged ' + q(m.merged) + ' --manifest ' + q(mf) + ' --unavailable ' + q(why));
        if (u.code === 0) {
          if (hostError) await refusal(m, r, hostError);
          lines.push(u.out.trim());
          await mark(r.reader, 'collected', { output: file, error: UNAVAILABLE + why });
          continue;
        }
      }
      const c = await sh(r.prompt_file ? bin + ' mark --manifest ' + q(mf) + ' --reader ' + q(r.reader) + ' --state collected --output ' + q(file)
        : bin + ' collect --ledger ' + q(m.ledger) + roleArgs(r) + voiceArgs(m, r) + ' --output ' + q(file) + ' --merged ' + q(m.merged) + ' --manifest ' + q(mf));
      if (c.code !== 0 && /\bkind=unreadable_reply next=ask_again\b/.test(c.out)) {
        lines.push(c.out.trim());
        await tools.message.agent({ to: r.path, text: 'Nobody can read what your last reply found: it has no usable REVIEW_VERDICT line, no finding in the form your brief asks for, and no NO FINDINGS line. Send your whole reply again: the REVIEWED_TREE line, then REVIEW_VERDICT: blocking=<n>, then every finding in the form your brief asks for, or NO FINDINGS alone on a line if you found nothing. Then end it the way your brief says.' });
        await mark(r.reader, 'created', { error: ASKED_AGAIN });
        continue;
      }
      if (/\bkind=unreadable_reply next=stop\b/.test(c.out)) return stop(r.reader + ' (subagent ' + r.path + ') was asked again and nobody can read its second reply either, so its review is incomplete\n' + c.out.trim());
      if (c.code !== 0) {
        const isReturnedRefusal = outside && !r.prompt_file && /^COLLECT_NOT_REVIEWED:[^\n]*\bkind=returned_refusal\b/m.test(c.out);
        if (isReturnedRefusal) {
          lines.push(c.out.trim());
          if (/\brefusal_code=cyber_policy_refused\b/.test(c.out)) {
            await refusal(m, r, g.summary);
            const afterRetry = await load();
            const updated = afterRetry.readers.find((x) => x.reader === r.reader);
            if (updated && updated.superseded_by) { m = afterRetry; continue; }
          }
          blockedRefusal ??= { reader: r.reader, out: c.out.trim() };
          continue;
        }
        return stop((r.prompt_file ? 'mark ' : 'collect ') + r.reader + ' exited ' + c.code + ': ' + c.out.slice(-1500));
      }
      if (!r.prompt_file) {
        lines.push(c.out.trim());
        const unav = /^COLLECT_UNAVAILABLE:[^\n]*?\breason=("(?:[^"\\]|\\.)*")/m.exec(c.out);
        const why = unav ? JSON.parse(unav[1]) : null;
        await mark(r.reader, 'collected', why ? { output: file, error: UNAVAILABLE + why } : { output: file });
      }
    }
    await collectRemoved(list, false);
    if (blockedRefusal) {
      return stop(blockedRefusal.reader + ' returned a policy refusal (review_complete=false); record the blocked stop with gstack-ship-receipt stop --run <run> --ledger ' + m.ledger + ' and gstack-ship-receipt result\n' + blockedRefusal.out.slice(-500));
    }
    m = await load();
    for (const s of active.filter((x) => ((m.sweeps || {})[x] || {}).start && !m.sweeps[x].end && m.readers.every((r) => r.stage !== x || settled(r)))) {
      const w = await sh(sweepCmd(s, 'end'));
      lines.push(...w.out.trim().split('\n'));
      if (w.code !== 0) return stop('gstack-review-dispatch sweep --stage ' + s + ' --phase end exited ' + w.code + ' (its lines above say why); nothing a quarantined reader wrote is merged or returned');
      m = await load();
    }
    const spent = Object.keys(m.sweeps || {}).find((s) => m.sweeps[s].attempt > 1 && (m.sweeps[s].end || {}).verdict === 'violation');
    if (spent) return stop('FETCH_RERUN_SPENT is recorded for stage ' + spent + ', so this pass starts no later stage and returns no reader output; deal with its KEEP paths, then start a fresh pass under a new --pass and --out (crew/docs/troubleshooting.md#fetch-rerun-spent)');
    const stage = active.find((s) => m.readers.some((r) => r.stage === s && !settled(r)));
    if (!stage) { await collectRemoved(list, true); m = await load(); break; }
    if (m.readers.some((r) => r.stage === stage && r.state === 'planned' && !removed(r))) {
      const anyDispatched = m.readers.some((r) => active.includes(r.stage) && !['planned', 'rendered'].includes(r.state));
      const stageReading = (!initialReading || initialReading.costUnavailable || m[beforeKey] || anyDispatched) ? await reading() : initialReading;
      const s = await sh(costEnv(stageReading) + bin + ' stage --manifest ' + q(mf) + ' --stage ' + stage);
      if (s.code !== 0) {
        const esc = capLines(s.out);
        const refusal = esc.length ? classifyRefusal(esc) : null;
        if (refusal) {
          lines.push(...esc);
          const head = refusal.code === 'PR_ROUND_CAP'
            ? 'PR_ROUND_CAP: stage ' + stage + ' refused by a branch review stop or an ambiguous unconsumed review start'
            : refusal.kind + ' (stage ' + stage + ')';
          if (refusal.transient) {
            const info = await readOwnedTargets(m);
            const hasActive = info.targetByPath.size > 0 || info.unresolvedIntents.length > 0;
            return stop(head + (hasActive ? '; ' + formatTransientDetail(info) : ''));
          }
          const st = await stopActiveOnCapRefusal(m);
          const suffix = (st.stoppedPaths.length || st.failedPaths.length || st.unresolvedIntents.length)
            ? '; ' + formatStopDetail(st)
            : '';
          return stop(head + suffix);
        }
        return stop('stage ' + stage + ' exited ' + s.code + ': ' + s.out.slice(-800));
      }
      lines.push(...s.out.trim().split('\n'));
      m = await load();
      const stageCostStop = await convergenceCostStop(stageReading, m, { cancelRendered: false });
      if (stageCostStop) return stageCostStop;
    }
    const unmapped = m.readers.find((x) => x.stage === stage && x.state === 'rendered' && !removed(x) && REASONING[x.effort] && !modelOf(x));
    if (unmapped) return stop(unmapped.reader + ' runs at effort=' + unmapped.effort + ', which needs input.laneModel (your model id) or input.models; none was given');
    if (m.readers.some((x) => x.stage === stage && x.state === 'rendered' && !removed(x)) && !((m.sweeps || {})[stage] || {}).start) {
      const w = await sh(sweepCmd(stage, 'start'));
      if (w.code !== 0) return stop('gstack-review-dispatch sweep --stage ' + stage + ' --phase start exited ' + w.code + ': ' + w.out.slice(-500) + '; no reader of the stage was dispatched');
      lines.push(w.out.trim());
      m = await load();
    }
    let stageDispatched = m.readers.some((x) => active.includes(x.stage) && !['planned', 'rendered'].includes(x.state));
    for (const r of m.readers.filter((x) => x.stage === stage && x.state === 'rendered' && !removed(x))) {
      const model = modelOf(r);
      const text = await briefText(r);
      const sent = m.out + '/sent/' + safe(r.reader) + '.txt';
      await put(sent, text);
      if (!r.prompt_file) {
        const s = await sh(bin + ' sent --ledger ' + q(m.ledger) + roleArgs(r) + ' --sent ' + q(sent));
        if (s.code !== 0) return stop(s.out.trim());
        lines.push(s.out.trim());
      }
      if (input.record && input.jam && !m[beforeKey] && !stageDispatched) {
        const b = (initialReading && initialReading.tokens !== null) ? initialReading : await reading();
        if (b && b.tokens !== null) {
          const mb = await sh(bin + ' mark --manifest ' + q(mf) + ' --before ' + b.tokens + ',' + (b.credits ?? -1) + (beforeKey === 'before_voices' ? ' --voices' : ''));
          if (mb.code === 0) m[beforeKey] = b;
        }
      }
      if (r.role === 'outside-voice') lines.push(outsideNote(r, r.retry_of ? 'retrying ' + r.retry_of + ' after its cyber_policy refusal' : r.model || (input.models || {})['outside-voice'] ? 'given' : 'default for an anthropic lane'));
      if (r.stage === 'voices') {
        voices = { laneModel: voices.laneModel || input.laneModel || null, readers: { ...voices.readers, [r.reader]: model || null } };
        await put(voiceFile, JSON.stringify(voices));
      }
      await mark(r.reader, 'intent', {});
      const res = await tools.subagent.create({ tasks: [{ title: r.title, prompt: text }], start: { machine: 'shared', ...(model ? { model } : {}) } });
      const idx = String(res.tasks[0].index);
      const queued = (res.rejected || []).some((x) => String(x.index) === idx);
      await mark(r.reader, queued ? 'queued' : 'created', { path: idx });
      stageDispatched = true;
      lines.push('DISPATCHED: ' + r.reader + ' path=' + idx + (queued ? ' queued (subagent cap; started as a slot frees)' : ''));
    }
    m = await load();
    if ((await now()) + tick >= deadline) {
      const open = m.readers.filter((r) => active.includes(r.stage) && !settled(r));
      return await withParts([...open.map((r) => 'RUNNING: ' + r.reader + ' state=' + r.state + (r.path ? ' path=' + r.path : '')), 'NEXT: poll (run this same program again now; it resumes from the manifest)']);
    }
    await sleep(tick);
  }
  const ran = m.readers.filter((r) => active.includes(r.stage));
  const done = ran.filter((r) => !r.quarantined && r.output);
  let noteExit = 0;
  if (!input.record || !input.step) {
    lines.push('BUDGET_NOTE: skipped (missing input.record/input.step)');
  } else if (!input.jam) {
    lines.push('BUDGET_NOTE: skipped (missing input.jam)');
  } else {
    const after = await reading();
    const before = m[beforeKey];
    let noteCmd = 'gstack-ship-budget note --step ' + q(input.step) + ' --record ' + q(input.record);
    if (after && after.tokens !== null) {
      noteCmd += ' --reading ' + after.tokens + (after.credits !== null ? ' --credits ' + after.credits : '');
      if (before && typeof before.tokens === 'number') {
        const hasBeforeCredits = typeof before.credits === 'number' && Number.isFinite(before.credits) && before.credits >= 0;
        noteCmd += ' --dispatched-at ' + before.tokens
          + (after.credits !== null && hasBeforeCredits ? ' --dispatched-credits ' + before.credits : '')
          + ' --readers ' + ran.length;
      }
    }
    const n = await sh(noteCmd);
    lines.push(n.out.trim());
    noteExit = n.code;
  }
  const outs = [];
  for (const r of done) {
    const o = await sh('cat ' + q(r.output));
    outs.push('OUTPUT: ' + r.reader + ' file=' + r.output, o.out.trimEnd());
  }
  for (const r of done.filter((x) => x.role === 'outside-voice' && !x.superseded_by)) {
    const lost = String(r.error || '').startsWith(UNAVAILABLE);
    outs.push('OUTSIDE_RECORD: "outside_provider":"host-subagent","outside_model":' + JSON.stringify(modelOf(r).model_id) + ',"outside_status":"' + (lost ? 'unavailable' : 'completed') + '"' + retryNote(m, r, lost) + ' (Step 11\'s review-log rows carry these fields, never the template\'s codex'
      + (lost ? '; first write this voice its own adversarial-review row with "source":"host-subagent","status":"unavailable","completed":false,"converged":false and no --finish, then the native row' : '') + ')');
  }
  if (noteExit !== 0) return finish([...outs, 'STOP: gstack-ship-budget note exited ' + noteExit + ' (its lines above say why); judge nothing further until the budget allows it']);
  return await withParts([...outs, input.stage === 'voices' ? 'NEXT: judge the voices' : input.step === '14.5' ? 'NEXT: apply the docs audit (Step 14.5)' : 'NEXT: judge (Phase 4)']);
} catch (e) {
  return stop('pass program error: ' + (e && e.message ? e.message : String(e)) + ' (the manifest keeps every recorded reader; rerun resumes)');
}
