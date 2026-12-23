/**
 * The reveal trap: `html.js .reveal { opacity: 0 }` outranks
 * `.reveal.in { opacity: 1 }`, so the script adds its class and the content
 * still never appears. The idea is from anti-slop (Gesso-Build/skills at
 * 1c3908b, MIT, see NOTICE.md); the code is gstack's. glOutranked is serialised
 * into the page by the render tier, so it may touch nothing outside its argument.
 */

/** One opacity or visibility declaration, in cascade order. */
export interface RevealDecl {
  selector: string;
  prop: string;
  shown: boolean;
  important?: boolean;
  /** An animation that ends visible: it beats the cascade on any rule naming the element, a state class or not. */
  animates?: boolean;
  /** It applies only under a media query, so it can't cancel the hiding rule everywhere. */
  conditional?: boolean;
  /** Cascade layers, not weight, decide the winner: the caller has to measure it. */
  layered?: boolean;
  /** Source order settles a tie only inside one sheet. */
  sheet: string;
}

/** A script-scoped hiding declaration (an index into decls) that beats every rule meant to undo it, with the strongest rule it beats. */
export interface Outranked { hide: number; show: number; hideSelector: string; showSelector: string; layered?: boolean }

export function glOutranked(decls: RevealDecl[]): Outranked[] {
  const JS_ROOT = /^(?:html|body|:root)?(?::not\(\.no-js\)|\.(?:has-)?js(?:-(?!load|pend|wait|init)[\w-]+)?|\[data-js[^\]]*\])$/i;
  const REVEAL = /reveal|fade|animate|appear|rise|slide|stagger|in-?view/i;
  const READER_ONLY = /sr-only|visually-hidden|screen-reader|skip/i;
  const STATE = /^(?:\.(?:is-[\w-]+|in|in-?view|on|show|shown|visible|active|revealed|seen|animated?)|\[.*|:.*)$/i;
  const ident = '(?:\\\\.|[\\w-])+', args = '\\((?:[^()]|\\((?:[^()]|\\([^()]*\\))*\\))*\\)';
  const simple = `\\[(?:"[^"]*"|'[^']*'|[^\\]"'])*\\]|::?[\\w-]+(?:${args})?|[.#]${ident}|\\*|${ident}`;
  const read = (selector: string): string[][][] => {
    const parts: string[][][] = [[]];
    for (const m of selector.matchAll(new RegExp(`,|(?:${simple})+`, 'g'))) {
      if (m[0] === ',') parts.push([]);
      else parts[parts.length - 1].push(m[0].match(new RegExp(simple, 'g'))!);
    }
    return parts.filter((p) => p.length);
  };
  const weigh = (part: string[][]): number => part.flat().reduce((n, s) => {
    const fn = /^:(is|not|has|where)\((.*)\)$/i.exec(s);
    if (fn) return n + (fn[1].toLowerCase() === 'where' ? 0 : Math.max(0, ...read(fn[2]).map(weigh)));
    if (s === '*') return n;
    return n + (s[0] === '#' ? 1e6 : s.startsWith('::') || /^[\w\\]/.test(s) ? 1 : 1e3);
  }, 0);
  const bare = (s: string) => /^[\w\\*]/.test(s);
  const rules = decls.map((d, at) => ({ ...d, at, parts: read(d.selector).map((p) => ({ p, text: p.map((c) => c.join('')).join(' '), subject: p[p.length - 1], weight: weigh(p) + (d.important || d.animates ? 1e12 : 0) })) }));
  const out: Outranked[] = [];
  for (const h of rules) for (const hp of h.shown ? [] : h.parts) {
    const middle = hp.p.slice(1, -1);
    if (hp.p.length < 2 || !JS_ROOT.test(hp.p[0].join('').replace(/^:(?:is|where)\((.*)\)$/i, '$1')) || READER_ONLY.test(hp.subject.join(''))) continue;
    if (!middle.every((c) => c.length === 1 && (bare(c[0]) || c[0][0] === '#' || REVEAL.test(hp.subject.join(''))))) continue;
    const named = hp.subject.filter((s) => !bare(s)), need = named.length ? named : hp.subject;
    let lost: { at: number; weight: number; text: string; layered?: boolean } | null = null, wins = false;
    for (const s of rules) for (const sp of s.shown && s.prop === h.prop ? s.parts : []) {
      const beats = sp.weight > hp.weight || (sp.weight === hp.weight && (s.at > h.at || s.sheet !== h.sheet)), measured = h.layered || s.layered;
      if ((sp.text === hp.text || (sp.p.length === 1 && sp.subject.every((x) => hp.subject.includes(x)))) && beats && !s.conditional && !measured) wins = true;
      if (!need.every((x) => sp.subject.includes(x))) continue;
      const added = s.animates || sp.subject.some((x) => !bare(x) && !hp.subject.includes(x)) || sp.p.slice(0, -1).some((c) => c.some((x) => STATE.test(x)));
      if (!added) continue;
      if (beats && !measured) wins = true;
      else if (!lost || sp.weight >= lost.weight) lost = { at: s.at, weight: sp.weight, text: sp.text, layered: measured };
    }
    if (lost && !wins) out.push({ hide: h.at, show: lost.at, hideSelector: hp.text, showSelector: lost.text, layered: lost.layered });
  }
  return out;
}

export const outrankedEvidence = (t: Outranked, prop: string): string => `${t.hideSelector} (${prop}) outranks ${t.showSelector}, so the content never appears`;
export const outrankedFix = (t: Outranked): string => {
  if (t.layered) return `put ${t.showSelector} in the same cascade layer as ${t.hideSelector} or a later one, with at least its weight`;
  const root = t.hideSelector.split(' ')[0];
  return `give the revealing rule more weight than ${t.hideSelector}` + (t.showSelector.startsWith(root + ' ') ? '' : `, for example ${root} ${t.showSelector}`);
};
