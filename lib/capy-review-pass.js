// gstack /ship review pass program for Capy (lib/capy-review-pass.js, GSTA-167 calls PR 2).
// The body of an async function (tools, sleep, now, input), loaded verbatim by the loader in
// ship/DRIVER.md from `gstack-review-dispatch program`; never retyped. One call runs one pass (decision 3.5's
// fix-check with its plan's voices included, whose `review` start becomes `review-fix-check`, never a pass: GST-1031) or Step 11's voices from the manifest `gstack-review-dispatch pass` writes: render, chunked brief transport, `sent`,
// intent before create, create, poll, collect. It returns 200 s after the loader's first line
// (input.startedAt) at most; the next call resumes from the manifest. A failed, stuck or ambiguous
// reader, a brief mismatch or a failing bin returns `STOP:` for the parent; nothing is dropped. The outside
// voice is the exception (GST-1104): one that hangs past stuckMs is stopped, and one that hangs, ends empty, or
// stops or fails without findings is collected as unavailable coverage (one that left findings is collected); Step 11 returns OUTSIDE_RECORD: for its review-log rows.
// A cyber_policy refusal (R95) also plans the next attempt (`gstack-review-dispatch retry`): the newest GPT Astra on the read-only brief,
// then Gemini 4 Carbon on the original; the record names the last attempt and, once all were refused, the missing second-family read.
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
const CTRL_RE = /^(?:NOTE|BUDGET|STOP|BUDGET_DIAG|BUDGET_NEXT|ESTIMATE_REMAINING|RECOVER|RESUME|METER|GSTACK_RESULT|NEXT|gstack-ship-budget):/;
const finish = (tail) => {
  const all = [...lines, ...tail];
  let text = all.join('\n');
  if (text.length <= RETURN_BYTES) return text;
  let keepFrom = all.length - 1;
  while (keepFrom > 0 && CTRL_RE.test(all[keepFrom - 1])) keepFrom--;
  const keep = all.slice(keepFrom).join('\n');
  const sep = '\n(return capped at 32 KB; the rest is in the files named above)\n';
  if (keep.length + sep.length >= RETURN_BYTES) return keep.slice(-RETURN_BYTES);
  return all.slice(0, keepFrom).join('\n').slice(0, Math.max(0, RETURN_BYTES - sep.length - keep.length)) + sep + keep;
};
let capStopLines = null;
const capStopFile = input.out.replace(/\/+$/, '') + '/cap-stop-' + (input.stage || 'pass') + '.json';
const formatCapStop = (chk) => {
  const raw = chk.out.trimEnd().split('\n').filter(Boolean);
  if (!raw.length) return ['STOP: gstack-ship-budget check-cap exited ' + chk.code];
  return raw.some((l) => l.startsWith('STOP:')) ? raw : ['STOP: gstack-ship-budget check-cap exited ' + chk.code + ': ' + raw[0], ...raw.slice(1)];
};
const stop = (why) => finish(capStopLines ? ['STOP: ' + why, ...capStopLines] : ['STOP: ' + why]);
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
const pr = await sh(passCmd.join(' '));
if (pr.code !== 0) return stop('gstack-review-dispatch pass exited ' + pr.code + ': ' + pr.out.slice(-1500));
const passOut = pr.out.trimEnd().split('\n');
if (passOut[passOut.length - 1].startsWith('PASS: none ')) return finish(passOut);
const resumed = passOut.some((l) => l.startsWith('MANIFEST: ') && l.endsWith(' resumed'));
lines.push(...passOut.filter((l) => !resumed || l.startsWith('MANIFEST: ')));
const outDir = input.out.replace(/\/+$/, '');
const mf = outDir + '/pass-manifest.json';
const beforeFile = outDir + '/before-' + (input.stage || 'pass') + '.json';
const notedFile = outDir + '/noted-' + (input.stage || 'pass') + '.json';
const savedStop = await sh('test -f ' + q(capStopFile) + ' && cat ' + q(capStopFile));
if (savedStop.code === 0 && savedStop.out.trim()) {
  const stillStopped = input.record ? (await sh('gstack-ship-budget check-cap --record ' + q(input.record) + ' --boundary pre_panel')).code !== 0 : true;
  if (stillStopped) {
    try { const parsed = JSON.parse(savedStop.out); if (Array.isArray(parsed) && parsed.length) capStopLines = parsed; }
    catch { await sh('rm -f ' + q(capStopFile)); }
  } else {
    await sh('rm -f ' + q(capStopFile));
  }
}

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
const parseUsd = (v) => {
  if (typeof v === 'number') return Number.isFinite(v) && v >= 0 ? v : null;
  if (typeof v !== 'string') return null;
  const m = /^\$?\s*((?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?|\.\d+)$/.exec(v.trim());
  if (!m) return null;
  const n = Number(m[1].replace(/,/g, ''));
  return Number.isFinite(n) && n >= 0 ? n : null;
};
const parseCredits = (cost) => {
  if (!cost || typeof cost !== 'object') return null;
  if (typeof cost.credits === 'number' && Number.isFinite(cost.credits) && cost.credits >= 0) return cost.credits;
  const usd = parseUsd(cost.dollars);
  return usd !== null ? Math.round(usd * 100000) / 100 : null;
};
const int = (v) => (typeof v === 'number' && Number.isInteger(v) && v >= 0 ? v : null);
const kinds = (k, tok) => {
  if (!k || typeof k !== 'object') return null;
  const u = int(k.uncached_input), cr = int(k.cache_read), cw = int(k.cache_write), o = int(k.output);
  if (u === null || cr === null || cw === null || o === null || u + cr + cw + o !== tok) return null;
  const r = int(k.reasoning);
  return r !== null && r <= o ? { uncached_input: u, cache_read: cr, cache_write: cw, output: o, reasoning: r } : { uncached_input: u, cache_read: cr, cache_write: cw, output: o };
};
const matchPanel = (t, readers) => {
  if (!t || !Array.isArray(t.tasks) || int(t.tasks_total) === null || t.tasks.length !== t.tasks_total) return null;
  const byLabel = new Map();
  for (const task of t.tasks) {
    if (task && typeof task.label === 'string' && task.cost && int(task.cost.tokens) !== null) byLabel.set(task.label, task.cost.tokens);
  }
  const seen = new Set();
  let sum = 0;
  for (const r of readers) {
    if (!r || !r.path) return null;
    const label = 'Subagent ' + r.path;
    if (!byLabel.has(label)) return null;
    if (seen.has(label)) continue;
    seen.add(label);
    sum += byLabel.get(label);
  }
  return { n: seen.size, tokens: sum };
};
const buildCostJson = (t, panelMatched, panelUnmatched) => {
  const c = t && t.cost;
  if (!c || typeof c !== 'object') return null;
  const tok = int(c.tokens);
  if (tok === null) return null;
  const snap = { v: 1, tokens: tok };
  const lu = parseUsd(c.dollars); if (lu !== null) snap.list_usd = lu;
  const cu = parseUsd(c.charged_dollars); if (cu !== null) snap.charged_usd = cu;
  const turns = int(c.turns); if (turns !== null) snap.turns = turns;
  const tk = kinds(c.token_kinds, tok); if (tk) snap.token_kinds = tk;
  if (c.own && typeof c.own === 'object') {
    const ot = int(c.own.tokens);
    if (ot !== null && ot <= tok) {
      const own = { tokens: ot };
      const olu = parseUsd(c.own.dollars); if (olu !== null) own.list_usd = olu;
      const ocu = parseUsd(c.own.charged_dollars); if (ocu !== null) own.charged_usd = ocu;
      const oturns = int(c.own.turns); if (oturns !== null) own.turns = oturns;
      const otk = kinds(c.own.token_kinds, ot); if (otk) own.token_kinds = otk;
      snap.own = own;
    }
  }
  const tt = int(t.tasks_total); if (tt !== null) snap.tasks_total = tt;
  if (panelMatched) snap.panel_matched = panelMatched;
  else if (panelUnmatched > 0) snap.panel_unmatched = panelUnmatched;
  const raw = JSON.stringify(snap);
  return raw.length <= 2048 ? raw : null;
};
const reading = async (panelReaders) => {
  if (!input.record || !input.jam) return null;
  const t = await tools.thread.get({ thread_id: input.jam });
  const pm = panelReaders && panelReaders.length ? matchPanel(t, panelReaders) : null;
  const pu = panelReaders && panelReaders.length && !pm ? panelReaders.length : 0;
  return { tokens: t.cost.tokens, credits: parseCredits(t.cost), costJson: buildCostJson(t, pm, pu) };
};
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
const recordUnavailable = async (m, r, why) => {
  const file = m.out + '/out/' + safe(r.reader) + '.unavailable.txt';
  await put(file, 'outside voice (' + modelOf(r).model_id + ') ' + why + '\n');
  const c = await sh(bin + ' collect --ledger ' + q(m.ledger) + roleArgs(r) + voiceArgs(m, r) + ' --output ' + q(file) + ' --merged ' + q(m.merged) + ' --manifest ' + q(mf) + ' --unavailable ' + q(why));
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
  if (input.stage !== 'voices' && (m.next === 'fix-check' || m.next === 'targeted')) active.push('voices');
  if (active.includes('voices')) {
    const v = await sh('cat ' + q(voiceFile) + ' 2>/dev/null || true');
    if (v.out.trim()) voices = JSON.parse(v.out);
    if (voices.laneModel) laneFamily = family(voices.laneModel);
  }
  if (input.stage === 'voices' && !m.readers.some((r) => r.stage === 'voices')) return finish(['VOICES: none (the pass plan lists no Step 11 voice)', 'NEXT: judge']);
  if (input.cwd && !m.readers.some((r) => active.includes(r.stage) && !['planned', 'rendered'].includes(r.state))) {
    const top = 'if d=$(git rev-parse --show-toplevel 2>&1); then cd "$d" && pwd -P; else case "$d" in *"not a git repository"*) echo NOT_A_CHECKOUT ;; *) echo "$d"; exit 1 ;; esac; fi';
    const ship = await sh(top);
    const want = ship.out.trim();
    if (ship.code !== 0 || want === 'NOT_A_CHECKOUT') return stop('cannot read the checkout input.cwd names (' + input.cwd + '): ' + want.slice(-300));
    const bases = [...new Set([m.diff_base, ...m.readers.filter((r) => active.includes(r.stage)).map((r) => r.diff_base)].filter(Boolean))];
    const reach = await tools.capy.bash({ command: 'b=none; for c in ' + bases.map(q).join(' ') + '; do git cat-file -e "$c^{commit}" 2>/dev/null && b=$c; done; echo "$b" && echo "$( (' + top + ') 2>&1 | head -n1)" && cd ' + q(want) + ' 2>&1 && ' + top, description: 'Ship review pass ' + input.pass + ' reader reach check', timeout: 300 });
    const [heldBase, startTop, ...rest] = (reach.output || '').trim().split('\n');
    const got = rest.join('\n').trim();
    if (heldBase !== 'none' && startTop !== want) return stop('readers on the shared machine start in ' + startTop + ', not in ' + want + ', the checkout this pass ships, and ' + startTop + ' also holds its diff base ' + heldBase + '; a reader that ran a brief command without its cd would review that checkout\'s diff with no error, so no start token was taken and no reader was dispatched. Start /ship in the shipped checkout: run it from a thread whose working directory is ' + want + ', or one whose working directory holds no checkout of this history');
    if (reach.exit_code !== 0 || got !== want) return stop('readers on the shared machine cannot reach ' + want + ', the checkout this pass ships: ' + got.slice(-300) + '; no start token was taken and no reader was dispatched. Each brief tells its reader to cd there before anything else, so that path must be readable from the directory readers start in');
  }
  const starts = input.stage !== 'voices' && m.next === 'fix-check' ? logStart.map((s) => (s.split(' ')[0] === 'review' ? 'review-fix-check' + s.slice(6) : s)) : [...logStart];
  const voiceRows = input.stage === 'voices' ? m.readers.filter((r) => r.stage === 'voices' && !r.retry_of && (r.slice ? r.slice.index : 1) === 1 && (r.role === 'adversarial-native' || r.role === 'outside-voice')).length : 0;
  while (starts.length < voiceRows) starts.push(starts[0]);
  const seen = {};
  for (const s of starts) {
    const nth = (seen[s] = (seen[s] || 0) + 1);
    const key = (input.stage === 'voices' ? 'voices:' : 'pass:') + s + (nth > 1 ? '#' + nth : '');
    if ((m.log_starts || {})[key]) continue;
    const l = await sh('gstack-review-log --start ' + s.split(' ').map(q).join(' ') + (input.reservation ? ' --reservation ' + q(input.reservation) : ''));
    if (l.code !== 0) return stop('gstack-review-log --start ' + s + ' exited ' + l.code + ': ' + l.out.slice(-500));
    const token = l.out.trim();
    const k = await sh(bin + ' mark --manifest ' + q(mf) + ' --log-start ' + q(key) + ' --token ' + q(token));
    if (k.code !== 0) return stop('recording the ' + s + ' start token exited ' + k.code + ': ' + k.out.slice(-500));
    lines.push('REVIEW_LOG_START: ' + s + (nth > 1 ? ' #' + nth : '') + ' token=' + token);
  }
  for (;;) {
    const failed = m.readers.find((x) => active.includes(x.stage) && x.state === 'failed');
    if (failed) return stop(failed.reader + ' (subagent ' + failed.path + ') ' + (failed.error || 'failed') + '; its review is incomplete, so the pass cannot certify coverage; restore it with a fresh pass under a new --pass and --out');
    const list = await tools.subagent.list({});
    const byTitle = (t) => list.tasks.filter((x) => x.title === t);
    const byPath = new Map(list.tasks.map((x) => [x.path, x]));
    for (const r of m.readers.filter((x) => active.includes(x.stage) && x.state === 'intent')) {
      const found = byTitle(r.title);
      if (found.length !== 1) return stop(r.reader + ' was being created when the last program ended and ' + found.length + ' subagents carry its title "' + r.title + '"; check them by hand before any rerun');
      await mark(r.reader, found[0].status === 'draft' ? 'queued' : 'created', { path: found[0].path });
    }
    m = await load();
    const sameFamily = active.includes('voices') && familyStop(m.readers);
    if (sameFamily) return stop(sameFamily);
    const queuedAll = m.readers.filter((x) => active.includes(x.stage) && x.state === 'queued');
    const queuedDrafts = [];
    for (const r of queuedAll) {
      const t = byPath.get(r.path);
      if (t && t.status !== 'draft') { await mark(r.reader, 'created', {}); continue; }
      queuedDrafts.push(r);
    }
    if (queuedDrafts.length !== queuedAll.length) m = await load();
    const dispatchedNow = () => m.readers.filter((x) => active.includes(x.stage) && x.path && x.state !== 'queued');
    if (!capStopLines && queuedDrafts.length && input.record) {
      const preQ = await reading(dispatchedNow());
      const cEnvQ = preQ && preQ.costJson ? 'GSTACK_SHIP_COST_JSON=' + q(preQ.costJson) + ' ' : '';
      const chkQ = await sh(cEnvQ + 'gstack-ship-budget check-cap --record ' + q(input.record)
        + (input.step ? ' --step ' + q(input.step) : '')
        + ' --boundary pre_panel'
        + (preQ ? ' --reading ' + preQ.tokens + (preQ.credits !== null ? ' --credits ' + preQ.credits : '') : ''));
      if (chkQ.code !== 0) capStopLines = formatCapStop(chkQ);
    }
    if (!capStopLines) for (const r of queuedDrafts) {
      const model = modelOf(r);
      const s = await tools.subagent.start({ indices: [Number(r.path)], machine: 'shared', ...(model ? { model } : {}) });
      if ((s.started || []).length) {
        if (r.role === 'outside-voice') lines.push(outsideNote(r, 'as dispatched, started from the queue'));
        await mark(r.reader, 'created', {});
      }
      else if (r.state_at && (await now()) - Date.parse(r.state_at) > stuckMs) return stop(r.reader + ' (subagent ' + r.path + ') still queued after ' + Math.round(stuckMs / 60000) + ' minutes; free a subagent slot, then rerun');
    }
    for (const r of m.readers.filter((x) => active.includes(x.stage) && x.state === 'created')) {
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
      const file = m.out + '/out/' + safe(r.reader) + '.txt';
      await put(file, g.summary);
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
      if (c.code !== 0) return stop((r.prompt_file ? 'mark ' : 'collect ') + r.reader + ' exited ' + c.code + ': ' + c.out.slice(-500));
      if (!r.prompt_file) {
        lines.push(c.out.trim());
        const unav = /^COLLECT_UNAVAILABLE:[^\n]*?\breason=("(?:[^"\\]|\\.)*")/m.exec(c.out);
        const why = unav ? JSON.parse(unav[1]) : null;
        await mark(r.reader, 'collected', why ? { output: file, error: UNAVAILABLE + why } : { output: file });
      }
    }
    m = await load();
    for (const s of active.filter((x) => ((m.sweeps || {})[x] || {}).start && !m.sweeps[x].end && m.readers.every((r) => r.stage !== x || r.state === 'collected'))) {
      const w = await sh(sweepCmd(s, 'end'));
      lines.push(...w.out.trim().split('\n'));
      if (w.code !== 0) return stop('gstack-review-dispatch sweep --stage ' + s + ' --phase end exited ' + w.code + ' (its lines above say why); nothing a quarantined reader wrote is merged or returned');
      m = await load();
    }
    const spent = Object.keys(m.sweeps || {}).find((s) => m.sweeps[s].attempt > 1 && (m.sweeps[s].end || {}).verdict === 'violation');
    if (spent) return stop('FETCH_RERUN_SPENT is recorded for stage ' + spent + ', so this pass starts no later stage and returns no reader output; deal with its KEEP paths, then start a fresh pass under a new --pass and --out (crew/docs/troubleshooting.md#fetch-rerun-spent)');
    const stillOpen = m.readers.some((x) => active.includes(x.stage) && (x.state === 'created' || x.state === 'intent' || (!capStopLines && x.state === 'queued')));
    if (capStopLines) {
      if (!stillOpen) { await sh('rm -f ' + q(capStopFile)); return finish(capStopLines); }
      if ((await now()) + tick >= deadline) {
        await put(capStopFile, JSON.stringify(capStopLines));
        const open = m.readers.filter((r) => active.includes(r.stage) && r.state !== 'collected');
        return await withParts([...open.map((r) => 'RUNNING: ' + r.reader + ' state=' + r.state + (r.path ? ' path=' + r.path : '')), 'NEXT: poll (run this same program again now; it resumes from the manifest)']);
      }
      await sleep(tick);
      continue;
    }
    const stage = active.find((s) => m.readers.some((r) => r.stage === s && r.state !== 'collected'));
    if (!stage) break;
    if (m.readers.some((r) => r.stage === stage && r.state === 'planned')) {
      const s = await sh(bin + ' stage --manifest ' + q(mf) + ' --stage ' + stage);
      if (s.code !== 0) return stop('stage ' + stage + ' exited ' + s.code + ': ' + s.out.slice(-800));
      lines.push(...s.out.trim().split('\n'));
      m = await load();
    }
    const rendered = m.readers.filter((x) => x.stage === stage && x.state === 'rendered');
    const unmapped = rendered.find((x) => REASONING[x.effort] && !modelOf(x));
    if (unmapped) return stop(unmapped.reader + ' runs at effort=' + unmapped.effort + ', which needs input.laneModel (your model id) or input.models; none was given');
    let preReading = null;
    if (rendered.length && input.record) {
      preReading = await reading(dispatchedNow());
      const cEnv = preReading && preReading.costJson ? 'GSTACK_SHIP_COST_JSON=' + q(preReading.costJson) + ' ' : '';
      const chk = await sh(cEnv + 'gstack-ship-budget check-cap --record ' + q(input.record)
        + (input.step ? ' --step ' + q(input.step) : '')
        + ' --boundary pre_panel'
        + (preReading ? ' --reading ' + preReading.tokens + (preReading.credits !== null ? ' --credits ' + preReading.credits : '') : ''));
      if (chk.code !== 0) {
        capStopLines = formatCapStop(chk);
        if (!stillOpen) return finish(capStopLines);
        if ((await now()) + tick >= deadline) {
          await put(capStopFile, JSON.stringify(capStopLines));
          const open = m.readers.filter((r) => active.includes(r.stage) && r.state !== 'collected');
          return await withParts([...open.map((r) => 'RUNNING: ' + r.reader + ' state=' + r.state + (r.path ? ' path=' + r.path : '')), 'NEXT: poll (run this same program again now; it resumes from the manifest)']);
        }
        await sleep(tick);
        continue;
      }
    }
    if (rendered.length && !((m.sweeps || {})[stage] || {}).start) {
      const w = await sh(sweepCmd(stage, 'start'));
      if (w.code !== 0) return stop('gstack-review-dispatch sweep --stage ' + stage + ' --phase start exited ' + w.code + ': ' + w.out.slice(-500) + '; no reader of the stage was dispatched');
      lines.push(w.out.trim());
      m = await load();
    }
    for (const r of rendered) {
      const model = modelOf(r);
      const text = await briefText(r);
      const sent = m.out + '/sent/' + safe(r.reader) + '.txt';
      await put(sent, text);
      if (!r.prompt_file) {
        const s = await sh(bin + ' sent --ledger ' + q(m.ledger) + roleArgs(r) + ' --sent ' + q(sent));
        if (s.code !== 0) return stop(s.out.trim());
        lines.push(s.out.trim());
      }
      if (!m[beforeKey]) {
        const b = preReading ?? (await reading());
        preReading = null;
        if (b) {
          await sh(bin + ' mark --manifest ' + q(mf) + ' --before ' + b.tokens + ',' + (b.credits ?? -1) + (beforeKey === 'before_voices' ? ' --voices' : ''));
          await put(beforeFile, JSON.stringify({ jam: input.jam || null, tokens: b.tokens, credits: b.credits }));
          m[beforeKey] = b;
        }
      }
      if (r.role === 'outside-voice') lines.push(outsideNote(r, r.retry_of ? 'as R95 retries ' + r.retry_of + ' after its cyber_policy refusal' : r.model || (input.models || {})['outside-voice'] ? 'given' : 'default for an anthropic lane'));
      if (r.stage === 'voices') {
        voices = { laneModel: voices.laneModel || input.laneModel || null, readers: { ...voices.readers, [r.reader]: model || null } };
        await put(voiceFile, JSON.stringify(voices));
      }
      await mark(r.reader, 'intent', {});
      const res = await tools.subagent.create({ tasks: [{ title: r.title, prompt: text }], start: { machine: 'shared', ...(model ? { model } : {}) } });
      const idx = String(res.tasks[0].index);
      const queued = (res.rejected || []).some((x) => String(x.index) === idx);
      await mark(r.reader, queued ? 'queued' : 'created', { path: idx });
      lines.push('DISPATCHED: ' + r.reader + ' path=' + idx + (queued ? ' queued (subagent cap; started as a slot frees)' : ''));
    }
    m = await load();
    if ((await now()) + tick >= deadline) {
      const open = m.readers.filter((r) => active.includes(r.stage) && r.state !== 'collected');
      return await withParts([...open.map((r) => 'RUNNING: ' + r.reader + ' state=' + r.state + (r.path ? ' path=' + r.path : '')), 'NEXT: poll (run this same program again now; it resumes from the manifest)']);
    }
    await sleep(tick);
  }
  const ran = m.readers.filter((r) => active.includes(r.stage));
  const done = ran.filter((r) => !r.quarantined);
  const after = await reading(ran);
  let noteExit = 0;
  let noteLines = [];
  const before = m[beforeKey];
  const ranSig = ran.map((r) => r.reader + ':' + (r.path || '')).join(',');
  let alreadyNoted = null;
  const savedNoted = await sh('test -f ' + q(notedFile) + ' && cat ' + q(notedFile));
  if (savedNoted.code === 0 && savedNoted.out.trim()) {
    try { const parsed = JSON.parse(savedNoted.out); if (parsed && parsed.sig === ranSig) alreadyNoted = parsed; }
    catch { await sh('rm -f ' + q(notedFile)); }
  }
  if (alreadyNoted && input.record && input.step) {
    const cEnv = after && after.costJson ? 'GSTACK_SHIP_COST_JSON=' + q(after.costJson) + ' ' : '';
    const chk = await sh(cEnv + 'gstack-ship-budget check-cap --record ' + q(input.record) + ' --step ' + q(input.step) + ' --boundary pre_panel'
      + (after ? ' --reading ' + after.tokens + (after.credits !== null ? ' --credits ' + after.credits : '') : ''));
    noteExit = chk.code;
    noteLines = chk.code === 0 ? (alreadyNoted.lines || []) : formatCapStop(chk);
    if (noteExit === 0 && noteLines.length) lines.push(...noteLines);
  } else if (after && before && input.record && input.step) {
    let beforeMeta = null;
    const savedBefore = await sh('test -f ' + q(beforeFile) + ' && cat ' + q(beforeFile));
    if (savedBefore.code === 0 && savedBefore.out.trim()) {
      try { beforeMeta = JSON.parse(savedBefore.out); }
      catch { beforeMeta = null; }
    }
    const sameCounter = (!beforeMeta || !beforeMeta.jam || !input.jam || beforeMeta.jam === input.jam) && after.tokens >= before.tokens;
    const hasBeforeCredits = sameCounter && typeof before.credits === 'number' && Number.isFinite(before.credits) && before.credits >= 0 && after.credits !== null && after.credits >= before.credits;
    const noteKey = outDir + ':' + (input.stage || 'pass') + ':' + ranSig;
    const cEnv = (after.costJson ? 'GSTACK_SHIP_COST_JSON=' + q(after.costJson) + ' ' : '') + 'GSTACK_SHIP_NOTE_KEY=' + q(noteKey) + ' ';
    const n = await sh(cEnv + 'gstack-ship-budget note --step ' + q(input.step) + ' --reading ' + after.tokens
      + (after.credits !== null ? ' --credits ' + after.credits : '')
      + ' --record ' + q(input.record)
      + (sameCounter ? ' --dispatched-at ' + before.tokens + (hasBeforeCredits ? ' --dispatched-credits ' + before.credits : '') + ' --readers ' + ran.length : ''));
    noteLines = n.out.trimEnd().split('\n').filter(Boolean);
    noteExit = n.code;
    if (noteLines.some((l) => l.startsWith('NOTE: '))) {
      await put(notedFile, JSON.stringify({ sig: ranSig, lines: noteLines.filter((l) => l.startsWith('NOTE: ')) }));
    }
    if (noteExit === 0) lines.push(...noteLines);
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
  if (noteExit !== 0) return finish([...outs, 'STOP: gstack-ship-budget note exited ' + noteExit + ' (its lines below say why); judge nothing further until the budget allows it', ...noteLines]);
  return await withParts([...outs, input.stage === 'voices' ? 'NEXT: judge the voices' : input.step === '14.5' ? 'NEXT: apply the docs audit (Step 14.5)' : 'NEXT: judge (Phase 4)']);
} catch (e) {
  return stop('pass program error: ' + (e && e.message ? e.message : String(e)) + ' (the manifest keeps every recorded reader; rerun resumes)');
}
