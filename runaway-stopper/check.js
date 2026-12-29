// The crew's money check: the body of an async function that Capy's `execute` runs with (tools, now, args).
// The /captain page runs it before every worker start, and an hourly check of its own runs it until the crew has rested for a day.
// No model calls, and it says nothing while all is well. The Captain hears when a signal begins, the owner when it stops new workers. Once a day it also looks for a second boss. It never stops running work, and review rounds, tokens and a thread's age have no limit in it.
// args: { dir: the Captain's Drive, worker: { title, prompt, ... }, exception?: why this worker can't wait }, or { dir, hourly: true }, or { dir } to only look.
const HOUR = 3600e3;
const WINDOW_H = 6;           // spending and landing are compared over the last six hours
const QUARTER = 0.25;         // of the owner's daily limit: spent in that window before a missing result counts
const PILE = 10;              // finished changes that may wait (rule 2 of /captain)
const RETESTS = 10;           // repeated test runs for each change that lands; a crew that lands steadily stays well below
const NEXT_CHECK = 50 * 60e3; // a signal must still be there this much later before it stops starts
const ORDERS = 20;            // in 24 hours from another Captain, and more than it got back: that one is a boss
const ORDER = /\bplease\b|^[-*\d.\s]*(?:do|don't|stop|start|send|tell|use|put|run|make|keep|check|wait|take|give|let|move|add|read|pause|change|build|land|merge|close|open|write|finish|answer|leave|go|hold|test|fix|set|show|find|look|treat|count|plan|name|say|ask|post|drop|skip|switch|remove|replace|never|update|report|save|clear)\b/im;
const WAY_OUT = 'start nothing new, test the waiting changes together in one run, and land each on the run it has when nothing new touches its files.';

const FILE = `${args.dir}/daily-limit.json`;
const t = await now(), iso = new Date(t).toISOString();
const usd = n => '$' + (Math.abs(n) < 100 ? n.toFixed(2) : String(Math.round(n)));
const quiet = async f => { try { return await f(); } catch { return null; } };
const refuse = why => { if (args.worker) throw new Error('NOT STARTED: ' + why); return { stopped: why, wait: 3600 }; };

const s = JSON.parse((await tools.capy.bash({ command: `cat '${FILE}' 2>/dev/null || echo '{}'` })).output);
if (!(s.limit_usd > 0 && s.worker_usd > 0)) return refuse('no daily limit. Ask the owner for one.');
const { captain, spend, crew } = await tools.captain.status({});
// The owner's day starts at `day_starts` UTC, midnight without one. Changing the hour never starts a day twice.
const starts = s.day_starts ?? 0, dawn = starts ? `${String(starts).padStart(2, '0')}:00 UTC` : 'midnight UTC';
const day = [new Date(t - starts * HOUR).toISOString().slice(0, 10), s.day ?? ''].sort()[1];
// The crew's threads. Left out when it can't be read: a gap never stops a start.
let owner;
const threads = await quiet(async () => {
  const all = [];
  for (let page = 0, cursor; page < 5; page++) {
    const r = await tools.thread.list({ captain: captain.code, limit: 100, ...(cursor ? { cursor } : {}) });
    all.push(...r.items);
    if (!(cursor = r.cursor)) break;
  }
  const self = await quiet(() => tools.thread.get({ thread_id: captain.code }));
  owner = self?.owner?.user_id;
  return self ? [...all, { code: captain.code, cost: self.cost }] : all;
});

const b = crew.by_status, total = spend.total_list_usd;
const watching = Boolean(s.watch) && s.watch !== 'off' && (s.asleep || t - Date.parse(s.beat) < 3 * HOUR);
const standing = args.hourly || watching || Boolean(s.watch) && threads?.some(i => i.code === s.watch && ['working', 'waiting'].includes(i.status)); // the hourly check is one of the crew's waiting threads, never a worker, even when it has gone silent
const running = Math.max(0, b.working + b.waiting + b.queued_claude + b.queued_worker + (b.queued_concurrency ?? 0) - (standing ? 1 : 0));
if (!(total >= 0 && running >= 0)) return refuse("today's spending can't be read.");

// Money
// A new day counts from the last reading before it began: this check's own, or a later one in the file `meter` names, { base_at, base: { <crew's code>: <its total then> } }. What no reading shows to be older counts as today's.
const began = Date.parse(day) + starts * HOUR, known = s.total ?? 0;
const meter = s.meter && s.day !== day ? await quiet(async () => {
  const m = JSON.parse((await tools.capy.bash({ command: `cat '${s.meter}'` })).output), had = m.base[captain.code];
  return Date.parse(m.base_at) <= began && had >= known && had <= total ? had : null;
}) : null;
s.spent = (s.day === day ? s.spent : 0) + Math.max(0, total - (meter ?? known));
s.day = day; s.total = total;
const left = s.limit_usd - s.spent;

// Their finished changes, and what landed.
const open = threads?.flatMap(i => i.open_pull_requests ?? []);
if (open) s.repos = [...new Set([...(s.repos ?? []), ...open.map(p => p.repo)])];
const ready = open ? open.filter(p => p.state === 'ready').length : null;
s.log = (s.log ?? []).filter(e => t - Date.parse(e.at) < 26 * HOUR && e.total <= total);
const past = h => s.log.findLast(e => t - Date.parse(e.at) >= h * HOUR) ?? null;
const from = past(WINDOW_H) ?? s.log[0] ?? null;
const seen = s.seen ?? { at: iso, threads: {} }, hours = (t - Date.parse(seen.at)) / HOUR;
const costly = from && total - from.total >= QUARTER * s.limit_usd;
const repos = (s.repos ?? []).filter(r => /^[\w.-]+\/[\w.-]+$/.test(r)), utc = from?.at.slice(0, 19) + 'Z';
const landed = costly && repos.length ? await quiet(async () => {
  const { output } = await tools.capy.bash({ command: `gh api graphql -f q='${repos.map(r => 'repo:' + r).join(' ')} is:pr is:merged merged:>=${utc}' -f query='query($q:String!){search(query:$q,type:ISSUE){issueCount}}' --jq .data.search.issueCount` });
  return /^\d+\s*$/.test(output) ? Number(output) : null;
}) : null;
// Pull requests' runs of the workflow that takes a repository the most time: how many, on how many branches, and the changes tested most.
const tests = landed !== null ? await quiet(async () => {
  const { output } = await tools.capy.bash({ command: `for r in ${repos.join(' ')}; do id=$(gh api "repos/$r/actions/runs?event=pull_request&status=success&per_page=100" --jq '[.workflow_runs[]|{id:.workflow_id,s:((.updated_at|fromdate)-(.run_started_at|fromdate))}]|group_by(.id)|max_by(map(.s)|add)|.[0].id // empty'); [ -z "$id" ] || gh api --paginate "repos/$r/actions/workflows/$id/runs?event=pull_request&per_page=100&created=%3E%3D${utc}" --jq ".workflow_runs[]|\\"$r#\\(.pull_requests[0].number // 0) \\(.head_branch)\\""; done | sort | uniq -c | sort -rn | awk '{ n += $1; if ($2 !~ /#0$/ && ++k < 4) top = top " " $2 } END { print n + 0, NR top }'` });
  const [runs, branches, ...top] = output.trim().split(' ');
  return { again: runs - branches, top };
}) : null;

// What each thread spent since the last snapshot, at most six hours ago. Prices are relative to a new token: stored 1.25, read back 0.1, written 5.
const count = c => {
  const k = c.token_kinds, usd = c.routes.filter(r => r.kind === 'llm').reduce((n, r) => n + Number(r.dollars.replace(/[$,]/g, '')), 0);
  return [1.25 * k.cache_write + k.uncached_input, 0.1 * k.cache_read, 5 * k.output, usd].map(n => Math.round(n * 100) / 100);
};
const counted = Object.fromEntries((threads ?? []).flatMap(i => { try { return [[i.code, count(i.cost)]]; } catch { return []; } }));
const grew = Object.entries(counted).map(([code, c]) => [code, c.map((n, i) => Math.max(0, n - (seen.threads[code] ??= c)[i]))]);
const stored = grew.map(([code, [fresh, back, out, usd]]) => ({ code, share: fresh / (fresh + back + out || 1), usd: usd * fresh / (fresh + back + out || 1) })).filter(x => x.share > 0.5).sort((a, b) => b.usd - a.usd);

// Signals. `text` tells the Captain the dollars, the threads and the way out; `plain` tells the owner what is wasted.
const signals = {}, dollars = n => '$' + Math.round(n), about = h => Math.round(h) > 1 ? `${Math.round(h)} hours` : 'hour';
let nothing = null; // only a line at the next worker start: on past weeks it also fired on healthy work
if (costly) {
  const went = total - from.total, h = (t - Date.parse(from.at)) / HOUR, over = `${usd(went)} went out in ${h.toFixed(1)} hours`;
  const spentIt = `It spent ${dollars(went)} in the last ${about(h)} (${dollars(went / h)} an hour)${landed === null ? '' : ` and landed ${landed} change${landed === 1 ? '' : 's'}`}`;
  const holders = (threads ?? []).filter(i => i.open_pull_requests?.some(p => p.state === 'ready')).slice(0, 3).map(i => i.code).join(', ');
  if (ready > PILE && from.ready !== null && ready > from.ready) signals.pile = {
    text: `${over} while the finished changes that wait grew from ${from.ready} to ${ready} (${holders}). Way out: ${WAY_OUT}`,
    plain: `${spentIt}, while finished changes that wait grew from ${from.ready} to ${ready}.`,
  };
  const codes = tests?.top.map(n => (threads ?? []).find(i => i.open_pull_requests?.some(p => `${p.repo}#${p.number}` === n))?.code ?? n).join(', ');
  if (tests?.again >= 3 * RETESTS && tests.again > RETESTS * Math.max(1, landed)) signals.churn = {
    text: `${over} and ${landed} landed, while changes were tested again ${tests.again} times${codes ? ` (most: ${codes})` : ''}. Way out: ${WAY_OUT}`,
    plain: `${spentIt}, while waiting changes were tested again ${tests.again} times.`,
  };
  if (landed === 0) nothing = `${over} and nothing landed.`;
}
// Measured since the snapshot. Once told, a new snapshot starts, and only waste that goes on at the same rate counts as still there.
const usdStored = stored.reduce((n, x) => n + x.usd, 0), was = s.wakes, told = Boolean(s.found?.wakes);
if (told && was && hours < 0.8) signals.wakes = was;
else if (hours <= 1.5 * WINDOW_H && usdStored > 0 && usdStored >= QUARTER * s.limit_usd * (told ? hours / WINDOW_H : 1)) {
  const all = usdStored + (told && was ? was.usd : 0), since = told && was ? was.since : seen.at, h = (t - Date.parse(since)) / HOUR;
  signals.wakes = {
    usd: all, since,
    text: `${usd(usdStored)} in ${hours.toFixed(1)} hours went into storing long conversations again (${stored.slice(0, 3).map(x => x.code).join(', ')}). Way out: these threads end their turn and wait for a result, and new work goes to a fresh thread.`,
    plain: `In the last ${about(h)} it paid ${dollars(all)} (${dollars(all / h)} an hour) only to load long conversations again after a pause.`,
  };
}
s.wakes = signals.wakes ?? null;
if (hours >= WINDOW_H || !s.seen || (signals.wakes && !told)) s.seen = threads ? { at: iso, threads: counted } : s.seen;
if (!(t - Date.parse(s.log.at(-1)?.at) < HOUR / 6)) s.log = [...s.log, { at: iso, total, running, ready }];

// A signal is told once, when it begins. Still there at the next check, it stops new workers until it is gone.
const begun = Object.keys(signals).filter(k => !s.found?.[k]);
s.found = Object.fromEntries(Object.keys(signals).map(k => [k, s.found?.[k] ?? iso]));
const stopping = Object.keys(signals).filter(k => t - Date.parse(s.found[k]) >= NEXT_CHECK);
const news = begun.length ? [...begun.map(k => signals[k].text), "Still so in an hour: no new workers until it's better."] : [];
if (!args.worker && !args.hourly) return { spent: s.spent, limit: s.limit_usd, running, ready, landed, signals, stopping };
// Written through the shell: the hourly check and the Captain take turns with this file, and Capy's write tool refuses a file another thread changed.
const save = async () => {
  const data = btoa(String.fromCharCode(...new TextEncoder().encode(JSON.stringify(s))));
  const w = await tools.capy.bash({ command: `echo ${data} | base64 -d > '${FILE}' && echo saved` });
  if (!w.output.includes('saved')) refuse("today's spending can't be saved.");
};

// Two other Captains that both give this one orders, once a day, by counting: an order says please, or has a line that starts with a verb.
// Peers that report or answer ask for little, and a crew this Captain directs gets more orders than it gives, so neither is a boss.
const twoBosses = async () => {
  const got = {}, sent = [];
  let pages = 0;
  await Promise.all([8, 7, 6, 5, 4, 3, 2, 1].map(async n => {
    const end = t - (n - 1) * 3 * HOUR;
    for (let at = { since: new Date(t - n * 3 * HOUR).toISOString() }; ;) {
      if (++pages > 200) throw new Error('too long to read');
      const { items, cursor } = (await tools.thread.get({ thread_id: captain.code, transcript: { ...at, limit: 100, tools: true } })).transcript;
      for (const m of items) {
        if (Date.parse(m.createdAt) >= end) return;
        if (m.source === 'user' && m.sender && ORDER.test(m.text)) got[m.sender.id] = (got[m.sender.id] ?? 0) + 1;
        for (const c of [m, ...(m.calls ?? [])]) if (c.tool === 'message_agent') {
          const [to, text] = ['to', 'text'].map(k => c.input?.text.match(new RegExp(`"${k}"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)`))?.[1].replaceAll('\\n', '\n'));
          if (to && ORDER.test(text)) sent.push(to.toLowerCase());
        }
      }
      if (!items.length || !cursor || cursor === at.after) return;
      at = { after: cursor };
    }
  }));
  const bosses = [];
  for (const [id, orders] of Object.entries(got).filter(([, n]) => n >= ORDERS).sort((a, b) => b[1] - a[1])) {
    const c = await quiet(() => tools.captain.get({ captain: id, limit: 1 })); // a worker or a helper is no Captain
    if (c?.id === id && orders > sent.filter(to => [id, c.code, c.name, c.alias].some(n => n?.toLowerCase() === to)).length) bosses.push({ code: c.code, name: c.name, orders });
  }
  return bosses.length > 1 ? bosses.slice(0, 2) : null;
};
// The owner hears about the same two once, whichever of their crews notices first: the pair is noted in the owner's own Drive, or here without one.
const firstTime = async pair => (await tools.capy.bash({ command: `d=$(ls -d '${args.dir}'/../user-* 2>/dev/null | head -1); f="\${d:-${args.dir}}/two-bosses.txt"; grep -qxF '${pair}' "$f" 2>/dev/null || { echo '${pair}' >> "$f" && echo new; }` })).output.trim() === 'new';

// The hourly check: one small standing thread on a cheap model. It sets its own alarm, wakes once a day while the crew rests, and is replaced when it goes silent or costly.
const startCheck = async () => {
  const prompt = `You are this crew's hourly money check. Every time you wake, whatever woke you, your first step is to run this program again with \`execute\`, exactly as written. It loads its own code from the Captain's Drive, sets its own alarm and ends your turn. Do nothing else and write nothing of your own.

Only when it prints \`tell\` is the alarm not set yet: send that text with \`message_user\` in state \`working\`, word for word and with nothing added, then call \`wait\` with \`timeout_seconds\` set to the printed \`wait\`.

\`\`\`js
let r = { wait: 3600 };
try {
  const DIR = ${JSON.stringify(args.dir)};
  let output;
  for (let n = 1; output === undefined; n++) try { ({ output } = await tools.capy.bash({ command: \`cat '\${DIR}/money-check.js'\` })); }
  catch (e) { if (n > 5) throw e; await tools.capy.bash({ command: "sleep 20" }).catch(() => sleep(3000)); } // just woken, the machine still loads the Drive
  r = await new (async () => {}).constructor("tools", "now", "args", output)(tools, now, { dir: DIR, hourly: true });
} catch (e) { r.error = String(e); }
console.log(JSON.stringify(r));
if (!r.tell) await waitFor({ timeout_seconds: r.wait });
\`\`\``;
  const [w] = (await tools.thread.create({ threads: [{ title: 'Hourly money check', prompt, model: { model_id: 'anthropic/claude-haiku-5-5', reasoning_mode: 'low' }, machine_size: 'small', compact_at: 50000 }] })).threads;
  if (!w.code) throw new Error(w.error);
  Object.assign(s, { watch: w.code, born: iso, beat: iso, asleep: false, runs: null });
};

if (args.hourly) {
  if (news.length) await tools.message.agent({ to: captain.code, no_reply: true, text: '**Money check:** ' + news.join('\n') });
  // One alarm at a time: an hour while a thread runs or did something in the last day, because a message or a result can wake it unseen. Else a day, and the next worker start wakes it.
  const awake = running > 0 || !threads || threads.some(i => i.code !== s.watch && t - Date.parse(i.last_activity_at) < 24 * HOUR);
  for (const o of (await quiet(() => tools.operation.list({})))?.operations ?? []) if (o.kind === 'wait') await quiet(() => tools.operation.cancel({ operation_id: o.id }));
  Object.assign(s, { beat: iso, asleep: !awake });
  // The owner hears it from this thread, never twice: when starts stop (at most once in 24 hours), and when the day's limit is used up while workers run.
  let tell = null;
  const hi = `${owner ? `<@${owner}> ` : ''}Your crew "${captain.name}"`;
  if (s.born) {
    if (stopping.length && !s.stopped && !(t - Date.parse(s.told) < 24 * HOUR)) {
      tell = `${hi} may be wasting money. ${stopping.map(k => signals[k].plain).join(' ')}\n\nI've stopped new workers until that's better. Running work goes on.\n\nMy advice: leave it stopped. If you want it to go on anyway, tell the Captain.`;
      s.told = iso;
    } else if (left <= 0 && running > 0 && s.told_limit !== day) {
      tell = `${hi} has used up today's limit: $${Math.round(s.spent)} of $${s.limit_usd}, with ${running} worker${running === 1 ? '' : 's'} still running.\n\nNo new worker starts until ${dawn}. Running work goes on.\n\nMy advice: leave it. If you want more today, tell the Captain a higher limit.`;
      s.told_limit = day;
    }
    s.stopped = stopping.length > 0;
    if (!tell && !(t - Date.parse(s.looked) < 24 * HOUR)) {
      s.looked = iso;
      const two = await quiet(twoBosses);
      if (two && await quiet(() => firstTime(two.map(x => x.code).sort().join('+')))) {
        const [a, b] = two.map(x => `"${x.name}" (${x.code}, ${x.orders} requests in the last 24 hours)`);
        tell = `${hi} takes orders from two agents: ${a} and ${b}. When those two want different things, it can't know which one to follow, and work gets done twice or thrown away.\n\nI've stopped nothing.\n\nMy advice: choose one of the two to give the orders, and tell the other to go through it. If more of your crews hear from both, one choice settles it for all of them. I won't bring these two up again.`;
      }
    }
  }
  // Its conversation grows a little with every run. After a day, or once a run costs half as much again as its first full one, a fresh thread takes over.
  const old = s.watch, sofar = counted[old]?.slice(0, 3).reduce((a, n) => a + n, 0), last = s.runs ? sofar - s.runs.sofar : 0;
  if (sofar > 0) s.runs = { sofar, first: s.runs?.first || last };
  if (!tell && awake && (!s.born || t - Date.parse(s.born) >= 24 * HOUR || last > 1.5 * s.runs?.first) && await quiet(async () => { await startCheck(); return true; })) {
    await save();
    await quiet(() => tools.thread.archive({ threads: [old] }));
  }
  await save();
  // One look falls five minutes before the day starts, so yesterday's money isn't counted again today.
  const eve = began + 24 * HOUR - HOUR / 12 - t;
  return { wait: Math.min(awake ? 3600 : 86400, Math.ceil((eve > 0 ? eve : eve + 24 * HOUR) / 1000)), ...(tell ? { tell } : {}) };
}

// An unfinished worker holds back what its usual cost still leaves, at least a fifth of it; what it spent is in `spent` already. One whose cost can't be read holds back all of it.
const holds = (threads ?? []).filter(i => i.code !== s.watch && i.code !== captain.code && ['working', 'waiting'].includes(i.status))
  .map(i => Math.max(s.worker_usd / 5, s.worker_usd - (parseFloat(String(i.cost?.dollars).replace(/[$,]/g, '')) || 0))).sort((a, b) => b - a).slice(0, running);
// Every start writes a line before it counts, so of two at once the second sees the first. A line counts until its thread is in the list or its creation failed, ten minutes at most.
const STARTS = `${args.dir}/money-starts.txt`, me = crypto.randomUUID();
const note = async word => (await tools.capy.bash({ command: `echo '${t} ${me} ${word}' >> '${STARTS}' && tail -n 60 '${STARTS}'` })).output.trim().split('\n').map(l => l.split(' '));
const lines = await note('asks'), ended = new Map(lines.filter(l => l[2] !== 'asks').map(l => [l[1], l[2]]));
const before = lines.slice(0, lines.findIndex(l => l[1] === me)).filter(l => l[2] === 'asks' && t - l[0] < HOUR / 6 && ended.get(l[1]) !== 'none' && !threads?.some(i => i.code === ended.get(l[1]))).length;
const need = Math.round(holds.reduce((n, x) => n + x, 0) + (running - holds.length + before + 1) * s.worker_usd);
await save();
const unless = async (ok, why) => { if (!ok) { await note('none'); refuse(why); } };
await unless(need <= left, `$${s.spent.toFixed(2)} of $${s.limit_usd} spent ${starts ? 'since ' + dawn : 'today (UTC)'}, and ${running + before} unfinished plus this one need $${need}.` + news.map(n => ' ' + n).join(''));
await unless(!stopping.length || args.exception, stopping.map(k => signals[k].text).join(' ') + ' Only the owner\'s own systems, a stuck release, data at risk or the owner\'s word may start one now: pass `exception` with the reason.');
let started;
try { ({ threads: started } = await tools.thread.create({ threads: [args.worker] })); }
catch (e) { throw new Error(`MAYBE STARTED: look for "${args.worker.title}" in your crew before you try again. ` + String(e?.message ?? e).slice(0, 200)); }
await note(started[0]?.code ?? 'none');

if (s.watch !== 'off' && (!watching || s.asleep || !s.born)) try {
  if (s.asleep && s.born && await quiet(() => tools.message.agent({ to: s.watch, no_reply: true, text: 'Workers are running again. Run your program.' }))) Object.assign(s, { beat: iso, asleep: false });
  else {
    if (s.watch) await quiet(() => tools.thread.archive({ threads: [s.watch] }));
    await startCheck();
  }
} catch (e) { news.push('The hourly money check is OFF, so look yourself once an hour: ' + String(e?.message ?? e).slice(0, 200)); }
await save();
if (nothing) news.push(nothing);
return { threads: started, ...(news.length ? { money_check: news } : {}) };
