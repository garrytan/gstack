/**
 * choice-page — the single-page choice picker a person answers an ask from, and the choice id that ties a
 * pasted reply to that one ask. A choice id is `<slug>-<4 hex>` (`ui-craft-7f2a`): letters A, B, C repeat
 * across asks, so the reply line starts with the id (`ui-craft-7f2a: A1 B2`, or `ui-craft-7f2a: do it` when
 * every pick is the recommendation). `extractChoiceReply` keeps the lines prefixed with the expected id (and any
 * unprefixed words beside them), refuses a reply whose only prefixes name another ask, and passes a reply with no
 * prefix through unchanged.
 * `renderChoicePage` builds one self-contained HTML file (no network, light and dark, 390 px and up) with a
 * sticky Copy choices bar. Labelled mode keeps the spec's order; blind mode shuffles each decision's options,
 * hides their names, gets a fresh choice id per build (so a reply from an older build or a labelled page is refused)
 * and returns the answer key for the caller to seal. Used by bin/gstack-choice-page and
 * gstack-owner-brief render --html (lib/captain-brief.ts builds the spec from an autoplan gate).
 */
import { createHash, randomInt, randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { lineDiff } from './autoplan-confirm';

export const CHOICE_ID_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*-[0-9a-f]{4}$/;
const MAX_ID = 40;

export interface ChoiceOption { label?: string; body?: string; before?: string; after?: string; image?: string; audio?: string; source?: string }
export interface ChoiceDecision { letter?: string; title: string; context?: string; options: ChoiceOption[]; recommended?: number }
export interface ChoiceSpec { choice_id?: string; title: string; subtitle?: string; captain?: string; intro?: string; decisions: ChoiceDecision[]; leak_terms?: string[] }
export interface ChoiceKey { choice_id: string; blind: boolean; decisions: Array<{ letter: string; title: string; order: Array<{ n: number; label?: string; source?: string }> }> }
export type ChoiceReply = { ok: true; reply: string; choiceId?: string } | { ok: false; expected: string; received: string[] };

/** Choice n's letter, counting from 0: A to Z, then AA, AB and on like spreadsheet columns. */
export function choiceLabel(n: number): string {
  let label = '';
  for (let k = n + 1; k > 0; k = Math.floor((k - 1) / 26)) label = String.fromCharCode(65 + ((k - 1) % 26)) + label;
  return label;
}

/** `<slug of slugSource>-<first 4 hex of sha256(hashInput)>`: the same inputs always give the same id. */
export function makeChoiceId(slugSource: string, hashInput: string): string {
  let slug = slugSource.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  if (slug.length > 20) slug = slug.slice(0, 20).replace(/-[^-]*$/, '') || slug.slice(0, 20);
  return `${slug.replace(/-+$/, '') || 'choice'}-${createHash('sha256').update(hashInput).digest('hex').slice(0, 4)}`;
}

export function validChoiceId(id: string): boolean {
  return id.length <= MAX_ID && CHOICE_ID_RE.test(id);
}

/** The spec's choice id: its own `choice_id` when valid, else one from its title and every decision field (letters, recommendations, text, diffs, media files). */
export function specChoiceId(spec: ChoiceSpec): string {
  if (spec.choice_id !== undefined) {
    if (!validChoiceId(spec.choice_id)) throw new Error(`choice_id ${JSON.stringify(spec.choice_id)} must look like ui-craft-7f2a: lower-case words joined by dashes, ending in 4 hex characters`);
    return spec.choice_id;
  }
  return makeChoiceId(spec.title, JSON.stringify([spec.title, spec.decisions]));
}

const PREFIX_RE = /^[\s>*_\x60]*([a-z0-9]+(?:-[a-z0-9]+)*-[0-9a-f]{4})[*_\x60]*\s*:\s*(.*?)[\s*_\x60]*$/i;

/**
 * The part of a pasted reply meant for `expected`: its prefixed lines with the prefix stripped, then any unprefixed
 * text, so words added beside the line still reach the parser (and fail it) instead of being dropped. Lines for
 * other asks are left out; a reply with no prefix passes through unchanged.
 */
export function extractChoiceReply(text: string, expected: string): ChoiceReply {
  const lines = text.split(/\r?\n/).map(line => ({ line, m: PREFIX_RE.exec(line) }));
  const found = lines.flatMap(({ m }) => (m ? [{ id: m[1]!.toLowerCase(), rest: m[2]! }] : []));
  if (!found.length) return { ok: true, reply: text.trim() };
  const mine = found.filter(f => f.id === expected);
  if (!mine.length) return { ok: false, expected, received: [...new Set(found.map(f => f.id))] };
  const loose = lines.filter(l => !l.m).map(l => l.line.trim());
  return { ok: true, reply: [...mine.map(f => f.rest.trim()), ...loose].filter(Boolean).join(' '), choiceId: expected };
}

/** The refusal sentence for a reply prefixed with another ask's id. */
export function choiceMismatch(r: { expected: string; received: string[] }): string {
  return `the reply is for ${r.received.join(', ')}, but this ask's choice id is ${r.expected}; nothing was applied`;
}

/** Picks read back from a reply line: `do it`, or one `<letter><n>` per decision. */
export function readPicks(reply: string, key: Pick<ChoiceKey, 'decisions'>): { doIt: boolean; picks: Array<{ letter: string; n: number }>; unparsed: string[] } {
  const tokens = reply.trim().split(/[\s,;]+/).filter(Boolean);
  if (tokens.length === 2 && tokens[0]!.toLowerCase() === 'do' && tokens[1]!.toLowerCase() === 'it') return { doIt: true, picks: [], unparsed: [] };
  const picks: Array<{ letter: string; n: number }> = [];
  const unparsed: string[] = [];
  for (const t of tokens) {
    const m = /^([a-z]+)([0-9]+)$/i.exec(t);
    const d = m ? key.decisions.find(x => x.letter === m[1]!.toUpperCase()) : undefined;
    const n = m ? Number(m[2]) : 0;
    if (!d || n < 1 || n > d.order.length || picks.some(p => p.letter === d.letter)) { unparsed.push(t); continue; }
    picks.push({ letter: d.letter, n });
  }
  return { doIt: false, picks, unparsed };
}

/** The labelled key of a spec (spec order, no page built), for reading a reply against a page built without --blind. */
export function labelledKey(spec: ChoiceSpec): ChoiceKey & { recommended: Record<string, number> } {
  const decisions = spec.decisions.map((d, i) => ({ letter: (d.letter ?? choiceLabel(i)).toUpperCase(), title: d.title, order: d.options.map((o, k) => ({ n: k + 1, ...(o.label ? { label: o.label } : {}), ...(o.source ? { source: o.source } : {}) })) }));
  const recommended = Object.fromEntries(spec.decisions.flatMap((d, i) => (d.recommended && d.recommended >= 1 && d.recommended <= d.options.length ? [[decisions[i]!.letter, d.recommended]] : [])));
  return { choice_id: specChoiceId(spec), blind: false, decisions, recommended };
}

/** Terms the page shows: its visible text (tags dropped, entities decoded, so markup cannot hide a name) or, for a script's data, the raw text. */
export function leakCheck(html: string, terms: string[]): string[] {
  const entities: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'" };
  const text = html.replace(/<style>[\s\S]*?<\/style>/gi, ' ').replace(/<script>[\s\S]*?<\/script>/gi, ' ').replace(/<[^>]*>/g, ' ')
    .replace(/&(amp|lt|gt|quot|#39);/g, (_, k: string) => entities[k]!).replace(/\s+/g, ' ').toLowerCase();
  return [...new Set(terms.map(t => t.trim()).filter(t => t.length >= 2))].filter(t => new RegExp(`(^|[^a-z0-9])${t.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}($|[^a-z0-9])`).test(text));
}

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const inline = (s: string) => esc(s).replace(/\x60([^\x60]+)\x60/g, '<code>$1</code>').replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>').replace(/(^|[^*])\*([^*\s][^*]*)\*/g, '$1<em>$2</em>');

/** Paragraphs, bullet and numbered lists, bold, italics and inline code; everything else is escaped text. */
export function markdown(text: string): string {
  const out: string[] = [];
  for (const block of text.trim().split(/\n\s*\n/)) {
    const lines = block.split('\n');
    const list = lines.every(l => /^\s*([-*]|\d+[.)])\s+/.test(l));
    if (list) out.push(`<${/^\s*\d/.test(lines[0]!) ? 'ol' : 'ul'}>${lines.map(l => `<li>${inline(l.replace(/^\s*([-*]|\d+[.)])\s+/, ''))}</li>`).join('')}</${/^\s*\d/.test(lines[0]!) ? 'ol' : 'ul'}>`);
    else if (/^#{1,6}\s/.test(lines[0]!)) out.push(`<h3>${inline(lines[0]!.replace(/^#+\s*/, ''))}</h3>${lines.length > 1 ? `<p>${lines.slice(1).map(inline).join('<br>')}</p>` : ''}`);
    else out.push(`<p>${lines.map(inline).join('<br>')}</p>`);
  }
  return out.join('');
}

const MIME: Record<string, string> = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif', '.svg': 'image/svg+xml', '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.m4a': 'audio/mp4', '.ogg': 'audio/ogg', '.flac': 'audio/flac' };
function dataUri(ref: string, baseDir: string): string {
  if (ref.startsWith('data:')) {
    if (!/^data:[a-z]+\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=]+$/i.test(ref)) throw new Error('an inline image or audio must be a base64 data URI (data:<type>;base64,<data>)');
    return ref;
  }
  const file = path.resolve(baseDir, ref);
  const mime = MIME[path.extname(file).toLowerCase()];
  if (!mime) throw new Error(`${ref}: only ${Object.keys(MIME).join(' ')} files can be inlined`);
  return `data:${mime};base64,${fs.readFileSync(file).toString('base64')}`;
}

function diffHtml(before: string, after: string): string {
  const ops = lineDiff(before, after);
  return `<pre class="diff">${ops.map(o => `<span class="${o.op === '+' ? 'add' : o.op === '-' ? 'del' : 'ctx'}">${o.op === ' ' ? ' ' : o.op} ${esc(o.text)}</span>`).join('\n')}</pre>`;
}

function shuffled<T>(items: T[], random: (n: number) => number): T[] {
  const a = [...items];
  for (let i = a.length - 1; i > 0; i--) { const j = random(i + 1); [a[i], a[j]] = [a[j]!, a[i]!]; }
  return a;
}

/** One self-contained page; blind mode returns the answer key, which never appears in the page. */
export function renderChoicePage(spec: ChoiceSpec, o: { blind?: boolean; baseDir?: string; random?: (n: number) => number } = {}): { html: string; choiceId: string; key: ChoiceKey; leaks: string[] } {
  if (!spec.title?.trim() || !Array.isArray(spec.decisions) || !spec.decisions.length) throw new Error('a choice spec needs a title and at least one decision');
  const blind = o.blind === true;
  if (blind && spec.choice_id !== undefined) throw new Error('--blind makes a fresh choice id for every build, so a reply to an older build is refused; drop choice_id / --choice-id');
  const choiceId = blind ? makeChoiceId(spec.title, `${specChoiceId(spec)}\nblind\n${randomUUID()}`) : specChoiceId(spec);
  const baseDir = o.baseDir ?? process.cwd();
  const letters = spec.decisions.map((d, i) => (d.letter ?? choiceLabel(i)).toUpperCase());
  if (new Set(letters).size !== letters.length || letters.some(l => !/^[A-Z]+$/.test(l))) throw new Error(`decision letters must be unique capital letters: ${letters.join(' ')}`);
  const key: ChoiceKey = { choice_id: choiceId, blind, decisions: [] };
  const model: Array<{ letter: string; options: number; rec: number | null }> = [];
  const sections = spec.decisions.map((d, i) => {
    if (!d.title?.trim() || !d.options?.length) throw new Error(`decision ${letters[i]} needs a title and at least one option`);
    const letter = letters[i]!;
    const indexed = d.options.map((opt, k) => ({ opt, k }));
    const shown = blind ? shuffled(indexed, o.random ?? randomInt) : indexed;
    const rec = !blind && d.recommended !== undefined && d.recommended >= 1 && d.recommended <= d.options.length ? d.recommended : null;
    key.decisions.push({ letter, title: d.title, order: shown.map(({ opt, k }) => ({ n: k + 1, ...(opt.label ? { label: opt.label } : {}), ...(opt.source ? { source: opt.source } : {}) })) });
    model.push({ letter, options: shown.length, rec });
    const cards = shown.map(({ opt, k }, slot) => {
      const n = slot + 1;
      const isRec = rec === k + 1;
      const name = blind ? `Option ${n}` : opt.label?.trim() || `Option ${n}`;
      if (rec !== null && isRec) model[i]!.rec = n;
      return [
        `<article class="option" data-letter="${letter}" data-n="${n}" aria-pressed="false" tabindex="0">`,
        `<header><span class="tag">${letter}${n}</span><span class="name">${inline(name)}</span>${isRec ? '<span class="rec">Recommended</span>' : ''}</header>`,
        opt.body?.trim() ? `<div class="body">${markdown(opt.body)}</div>` : '',
        opt.before !== undefined || opt.after !== undefined ? diffHtml(opt.before ?? '', opt.after ?? '') : '',
        opt.image ? `<img class="zoom" alt="${letter}${n}" src="${esc(dataUri(opt.image, baseDir))}">` : '',
        opt.audio ? `<audio controls preload="none" src="${esc(dataUri(opt.audio, baseDir))}"></audio>` : '',
        `<button type="button" class="pick">Pick ${letter}${n}</button></article>`,
      ].join('');
    }).join('');
    const cols = Math.min(shown.length, shown.length === 4 ? 2 : 3);
    return `<section class="decision" id="d-${letter}"><h2><span class="letter">${letter}</span>${inline(d.title)}</h2>${d.context?.trim() ? `<div class="context">${markdown(d.context)}</div>` : ''}<div class="options" style="--cols:${cols}">${cards}</div></section>`;
  }).join('');
  const allRec = model.every(m => m.rec !== null);
  const data = JSON.stringify({ id: choiceId, decisions: model, allRec }).replace(/</g, '\\u003c');
  const html = [
    '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">',
    `<title>${esc(spec.title)}</title><style>${CSS}</style></head><body>`,
    `<header class="top">${spec.captain?.trim() ? `<div class="captain">${esc(spec.captain)}</div>` : ''}<h1>${inline(spec.title)}</h1>${spec.subtitle?.trim() ? `<p class="sub">${inline(spec.subtitle)}</p>` : ''}<p class="cid">Choice id <code id="cid">${choiceId}</code> starts your reply, so it answers this ask and no other.</p></header>`,
    `<main>${spec.intro?.trim() ? `<section class="intro">${markdown(spec.intro)}</section>` : ''}${sections}</main>`,
    `<div class="bar" role="region" aria-label="Your choices"><div class="count" id="count"></div><input id="line" readonly aria-label="Reply to paste back"><div class="actions">${allRec ? '<button type="button" id="take">Take all recommendations</button>' : ''}<button type="button" id="copy" class="primary">Copy choices</button></div><div class="note" id="note" aria-live="polite"></div></div>`,
    '<div class="lightbox" id="lightbox" hidden><img alt=""></div>',
    `<script>const PAGE=${data};${JS}</script></body></html>`,
  ].join('\n');
  const terms = blind ? [...spec.decisions.flatMap(d => d.options.flatMap(x => [x.source ?? '', x.label ?? ''])), ...(spec.leak_terms ?? [])] : spec.leak_terms ?? [];
  const inData = [...new Set(terms.map(t => t.trim()).filter(t => t.length >= 2))].filter(t => data.toLowerCase().includes(t.toLowerCase()));
  return { html, choiceId, key, leaks: [...new Set([...leakCheck(html, terms), ...inData])] };
}

const CSS = [
  ':root{color-scheme:light dark;--bg:#f7f7f5;--card:#fff;--ink:#1b1b1a;--muted:#6b6b66;--line:#e3e2dd;--accent:#2f5bea;--accent-ink:#fff;--pick:#e8eefe;--add:#e6f4ea;--del:#fdecea}',
  '@media (prefers-color-scheme:dark){:root{--bg:#141413;--card:#1e1e1c;--ink:#ecebe6;--muted:#a3a29b;--line:#34332f;--accent:#7c9bff;--accent-ink:#0b0b0a;--pick:#24304f;--add:#1d3324;--del:#3d2222}}',
  '*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:16px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;padding-bottom:170px}',
  '.top,main{max-width:1080px;margin:0 auto;padding:24px 20px 0}.top h1{font-size:26px;line-height:1.2;margin:4px 0 8px}.captain{font-weight:600;color:var(--muted);font-size:14px;text-transform:uppercase;letter-spacing:.04em}',
  '.sub{color:var(--muted);margin:0 0 8px}.cid{font-size:14px;color:var(--muted)}code{font:13px/1.4 ui-monospace,SFMono-Regular,Menlo,monospace;background:var(--pick);padding:1px 5px;border-radius:4px}',
  '.intro,.decision{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:16px 18px;margin:16px 0}.decision h2{font-size:18px;margin:0 0 6px;display:flex;gap:10px;align-items:baseline}',
  '.letter{flex:none;display:inline-grid;place-items:center;min-width:28px;height:28px;border-radius:7px;background:var(--ink);color:var(--bg);font-size:15px}.context{color:var(--muted);font-size:15px}.context p,.body p{margin:6px 0}.intro>:first-child,.context>:first-child,.body>:first-child{margin-top:0}.intro>:last-child,.context>:last-child,.body>:last-child{margin-bottom:0}',
  '.options{display:grid;grid-template-columns:repeat(var(--cols),minmax(0,1fr));gap:12px;margin-top:12px}@media (max-width:720px){.options{grid-template-columns:1fr}}',
  '.option{border:1.5px solid var(--line);border-radius:10px;padding:12px;cursor:pointer;display:flex;flex-direction:column;gap:8px;min-width:0;transition:border-color .12s,background .12s}',
  '.option:hover{border-color:var(--muted)}.option[aria-pressed=true]{border-color:var(--accent);background:var(--pick)}.option:focus-visible{outline:2px solid var(--accent);outline-offset:2px}',
  '.option header{display:flex;gap:8px;align-items:center;flex-wrap:wrap}.tag{font:600 13px ui-monospace,Menlo,monospace;border:1px solid var(--line);border-radius:5px;padding:0 6px}.name{font-weight:600}',
  '.rec{font-size:12px;font-weight:600;color:var(--accent);border:1px solid var(--accent);border-radius:999px;padding:0 8px}.body{font-size:15px;overflow-wrap:anywhere}',
  '.diff{margin:0;font:12.5px/1.45 ui-monospace,Menlo,monospace;background:var(--bg);border-radius:6px;padding:8px;overflow-x:auto;white-space:pre}.diff span{display:block}.diff .add{background:var(--add)}.diff .del{background:var(--del)}',
  '.option img{width:100%;height:auto;border-radius:6px;background:var(--bg);cursor:zoom-in}.option audio{width:100%}',
  'button{font:inherit;border-radius:8px;border:1px solid var(--line);background:var(--card);color:var(--ink);padding:8px 14px;cursor:pointer}button.primary{background:var(--accent);color:var(--accent-ink);border-color:var(--accent);font-weight:600}button:disabled{opacity:.45;cursor:not-allowed}',
  '.pick{margin-top:auto;align-self:flex-start;font-size:14px;padding:5px 12px}.option[aria-pressed=true] .pick{background:var(--accent);color:var(--accent-ink);border-color:var(--accent)}',
  '.bar{position:fixed;left:0;right:0;bottom:0;background:var(--card);border-top:1px solid var(--line);box-shadow:0 -6px 20px rgba(0,0,0,.08);padding:12px max(16px,calc((100vw - 1040px)/2));display:grid;grid-template-columns:auto 1fr auto;gap:8px 12px;align-items:center}',
  '.count{font-size:14px;color:var(--muted);white-space:nowrap}#line{font:600 15px ui-monospace,Menlo,monospace;width:100%;min-width:0;padding:9px 10px;border:1px solid var(--line);border-radius:8px;background:var(--bg);color:var(--ink)}',
  '.actions{display:flex;gap:8px}.note{grid-column:1/-1;font-size:13px;color:var(--muted);min-height:1em}',
  '@media (max-width:720px){.bar{grid-template-columns:1fr}.actions{display:grid;grid-template-columns:1fr 1fr}.actions button:only-child{grid-column:1/-1}.top h1{font-size:22px}}',
  '.lightbox{position:fixed;inset:0;background:rgba(0,0,0,.85);display:grid;place-items:center;z-index:9;cursor:zoom-out}.lightbox[hidden]{display:none}.lightbox img{max-width:96vw;max-height:94vh}',
].join('\n');

const JS = String.raw`
const picks={};
const $=s=>document.querySelector(s);
function line(){
  const chosen=PAGE.decisions.filter(d=>picks[d.letter]);
  if(!chosen.length) return '';
  if(PAGE.allRec&&chosen.length===PAGE.decisions.length&&chosen.every(d=>picks[d.letter]===d.rec)) return PAGE.id+': do it';
  return PAGE.id+': '+chosen.map(d=>d.letter+picks[d.letter]).join(' ');
}
function render(){
  document.querySelectorAll('.option').forEach(el=>el.setAttribute('aria-pressed',String(picks[el.dataset.letter]===Number(el.dataset.n))));
  const n=PAGE.decisions.filter(d=>picks[d.letter]).length, total=PAGE.decisions.length;
  const text=line();
  $('#line').value=text||PAGE.id+': ';
  $('#copy').disabled=!text;
  $('#count').textContent=n+' of '+total+' picked';
  $('#note').textContent=!n?(PAGE.allRec?'Pick options, or take all recommendations.':'Pick an option for each choice.'):(n<total?(PAGE.allRec?(total-n)+' not picked: those take the recommendation.':(total-n)+' not picked yet.'):'');
}
function toggle(letter,n){ if(picks[letter]===n) delete picks[letter]; else picks[letter]=n; render(); }
document.querySelectorAll('.option').forEach(el=>{
  el.addEventListener('click',e=>{ if(e.target.closest('audio,a,img.zoom')) return; toggle(el.dataset.letter,Number(el.dataset.n)); });
  el.addEventListener('keydown',e=>{ if((e.key==='Enter'||e.key===' ')&&e.target===el){ e.preventDefault(); toggle(el.dataset.letter,Number(el.dataset.n)); } });
});
document.querySelectorAll('img.zoom').forEach(img=>img.addEventListener('click',()=>{ const lb=$('#lightbox'); lb.querySelector('img').src=img.src; lb.hidden=false; }));
$('#lightbox').addEventListener('click',()=>{ $('#lightbox').hidden=true; });
const take=$('#take'); if(take) take.addEventListener('click',()=>{ PAGE.decisions.forEach(d=>{ picks[d.letter]=d.rec; }); render(); });
$('#copy').addEventListener('click',async()=>{
  const text=line(); if(!text) return;
  try{ await navigator.clipboard.writeText(text); $('#note').textContent='Copied: '+text+'. Paste it as your reply.'; }
  catch(_){ const input=$('#line'); input.focus(); input.select(); let ok=false; try{ ok=document.execCommand('copy'); }catch(_){} $('#note').textContent=ok?'Copied: '+text+'. Paste it as your reply.':'Selected. Press Ctrl+C or Cmd+C, then paste it as your reply.'; }
});
render();
`;
