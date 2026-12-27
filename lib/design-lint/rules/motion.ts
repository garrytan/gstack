/**
 * Motion and interaction rules of the design lint (sloplint gates 10a 10b 11 12 15 17 18 26a 26b 27 28a 28b 39a 39b 62;
 * Nutlope/hallmark, MIT, see NOTICE.md), rewritten in gstack's voice. Rule ids: layout-transition, spacing-transition,
 * hover-tells, bounce-easing, focus-ring-fade, tooltip-focus-delay, autorotate-no-pause, missing-focus-visible,
 * missing-states, missing-reduced-motion, autoplay-unmuted, lazy-lcp, video-without-poster, input-state-shift,
 * control-height, content-hidden-at-rest. The gstack-only component-motion rules (gate `motion`, all at ask):
 * ease-in-ui, scale-zero-entrance, ungated-hover-motion, slow-ui-duration. They read plain CSS rules only, never
 * Tailwind utilities (Tailwind v4 already gates hover: behind (hover: hover), and a utility carries no selector intent).
 */
import { isTokenRule, pxOf, resolveVars, selectorIsInteractive, splitTop, stripComments } from '../css';
import { mergedRules, type LintContext, type SharedStyles } from '../context';
import { getAttr, hasAttr } from '../html';
import { glOutranked, outrankedEvidence, outrankedFix } from '../outranked';
import { trunc, type Reporter } from '../report';
import { twGroup, twVariants, type TwItem } from '../tailwind';

const baseSelector = (sel: string): string => sel.replace(/::?[a-z-]+(\([^)]*\))?/gi, '').replace(/\s+/g, ' ').trim();

const stripVariants = (cls: string): string => cls.replace(/^(?:[\w-]+:)+/, '');

const firstFile = (ctx: LintContext): string => ctx.cssFiles[0]?.file || ctx.docs[0]?.file || '?';

const SHARED_ONCE = new WeakMap<SharedStyles, Set<string>>();

/** True the first time a key is seen across the contexts that share one project's styles; always true when nothing is shared. */
function once(ctx: LintContext, key: string): boolean {
  if (!ctx.shared) return true;
  let seen = SHARED_ONCE.get(ctx.shared);
  if (!seen) { seen = new Set(); SHARED_ONCE.set(ctx.shared, seen); }
  if (seen.has(key)) return false;
  seen.add(key);
  return true;
}

const HARD_PROP = /(?<![\w-])(width|height|top|left|right|bottom|inset(?:-[a-z-]+)?|flex-basis|grid-template-columns)(?![\w-])/;
const SOFT_PROP = /(?<![\w-])(margin(?:-[a-z]+)?|padding(?:-[a-z]+)?)(?![\w-])/;

// sloplint check10 and check10Motion (gates 10a, 10b)
function layoutTransitions(ctx: LintContext, r: Reporter): void {
  const fix = 'animate transform or opacity instead';
  for (const rule of ctx.rules) {
    for (const d of rule.decls) {
      if (d.prop === 'transition' && /(^|,)\s*all[\s,]|^all$|^all\s/.test(d.value.trim())) r.report('layout-transition', rule.file, d.line, `transition: all on ${rule.selector}`, { fix: 'list the transitioned properties' });
      if (d.prop === 'transition-property' && /\ball\b/.test(d.value)) r.report('layout-transition', rule.file, d.line, `transition-property: all on ${rule.selector}`, { fix: 'list the transitioned properties' });
    }
    if (/skip|sr-only|visually-hidden/i.test(rule.selector)) continue;
    if (rule.keyframes) {
      for (const d of rule.decls) {
        if (/^(min|max)-/.test(d.prop)) continue;
        if (HARD_PROP.test(d.prop)) r.report('layout-transition', rule.file, d.line, `@keyframes ${rule.keyframes} animates ${d.prop}`, { fix });
        else if (SOFT_PROP.test(d.prop)) r.report('spacing-transition', rule.file, d.line, `@keyframes ${rule.keyframes} animates ${d.prop}`, { fix });
      }
      continue;
    }
    for (const d of rule.decls) {
      if (d.prop !== 'transition' && d.prop !== 'transition-property') continue;
      const hard = HARD_PROP.exec(d.value);
      const soft = SOFT_PROP.exec(d.value);
      if (hard) r.report('layout-transition', rule.file, d.line, `transitioning ${hard[1]} on ${rule.selector}`, { fix });
      else if (soft) r.report('spacing-transition', rule.file, d.line, `transitioning ${soft[1]} on ${rule.selector}`, { fix });
    }
  }
}

const IMAGE_SEL = /(^|[\s>+~,])(img|picture|figure|video)\b|__(img|image|photo|thumb|cover)\b|\.(img|image|photo|thumb|cover)\b/i;

// sloplint check11 and check11Lift (gate 11); returns the file:line of every finding, so ungated-hover-motion never reports the same declaration twice
function hoverTells(ctx: LintContext, r: Reporter): Set<string> {
  const seen = new Set<string>();
  const report = (file: string, line: number, evidence: string, fix: string) => { seen.add(`${file}:${line}`); r.report('hover-tells', file, line, evidence, { fix }); };
  const byScale = new Map<string, Array<{ sel: string; file: string; line: number }>>();
  for (const rule of ctx.rules) {
    if (!/:hover/.test(rule.selector)) continue;
    for (const d of rule.decls) {
      if (d.prop !== 'transform') continue;
      const m = /scale\(\s*([\d.]+)\s*\)/.exec(d.value);
      if (!m || parseFloat(m[1]) === 1) continue;
      if (!byScale.has(m[1])) byScale.set(m[1], []);
      byScale.get(m[1])!.push({ sel: rule.selector, file: rule.file, line: d.line });
    }
  }
  for (const [k, list] of byScale) {
    const distinct = new Set(list.map((x) => x.sel));
    if (distinct.size >= 2) report(list[0].file, list[0].line, `the same hover scale(${k}) on ${distinct.size} selectors`, 'one hover signal per element');
  }
  for (const rule of ctx.rules) {
    if (!/:hover/.test(rule.selector) || !IMAGE_SEL.test(rule.selector)) continue;
    const t = rule.decls.find((d) => d.prop === 'transform' && /scale|rotate/.test(d.value));
    if (t) report(rule.file, t.line, `an image transforms on hover (${rule.selector})`, 'imagery sits still; give the container the feedback');
  }
  const lifts = new Map<string, { file: string; line: number }>();
  for (const m of mergedRules(ctx)) {
    if (!/:hover/.test(m.selector)) continue;
    const t = m.decls.find((d) => (d.prop === 'transform' && /translateY\(\s*-\s*\d/.test(resolveVars(d.value, ctx.tokens))) || (d.prop === 'translate' && /^0(px)?\s+-\d/.test(resolveVars(d.value, ctx.tokens))));
    if (!t || !m.decls.some((d) => d.prop === 'box-shadow')) continue;
    for (const part of m.selector.split(',')) lifts.set(baseSelector(part), { file: m.file, line: t.line });
  }
  if (lifts.size < 3) return seen;
  const third = [...lifts.values()][2];
  report(third.file, third.line, `the hover lift (translateY plus shadow) on ${lifts.size} selectors (${trunc([...lifts.keys()].slice(0, 3).join(', '), 44)})`, 'one signal per element; the same lift on every card is the template');
  return seen;
}

const UI_SEL = /:hover|:active|:focus|\b(btn|button|modal|dialog|tooltip|dropdown|menu|popover|toast|tab|input|select|switch|toggle|accordion)\b/i;

// sloplint check12 (gate 12), with no genre exemption: every spring on UI state is reported
function bounceEasing(ctx: LintContext, r: Reporter): void {
  for (const rule of ctx.rules) {
    if (!UI_SEL.test(rule.selector)) continue;
    for (const d of rule.decls) {
      if (!/transition|animation/.test(d.prop)) continue;
      const value = resolveVars(d.value, ctx.tokens);
      for (const m of value.matchAll(/cubic-bezier\(\s*([-\d.]+)\s*,\s*([-\d.]+)\s*,\s*([-\d.]+)\s*,\s*([-\d.]+)\s*\)/g)) {
        const y1 = parseFloat(m[2]), y2 = parseFloat(m[4]);
        if (y1 > 1.05 || y2 > 1.05 || y1 < -0.05 || y2 < -0.05) r.report('bounce-easing', rule.file, d.line, `overshoot easing ${m[0]} on ${rule.selector}`);
      }
      const named = /^animation(-name)?$/.test(d.prop) ? /(?<![\w-])[\w-]*(bounce|spring|elastic|wobble|jello|rubber)[\w-]*/i.exec(value) : null;
      if (named) r.report('bounce-easing', rule.file, d.line, `bounce animation ${named[0]} on ${rule.selector}`);
    }
  }
}

const REDUCED = (rule: { media: string | null }) => !!rule.media && /prefers-reduced-motion\s*:\s*reduce/i.test(rule.media);
const EASE_IN = /(?<![\w-])ease-in(?![\w-])/;

// gstack motion: ease-in delays the moment the user is watching, so a UI transition or animation never uses it
function easeInUi(ctx: LintContext, r: Reporter): void {
  for (const rule of ctx.rules) {
    if (rule.keyframes || REDUCED(rule) || !UI_SEL.test(rule.selector)) continue;
    for (const d of rule.decls) {
      if (!/^(transition|animation)(-timing-function)?$/.test(d.prop) || !EASE_IN.test(resolveVars(d.value, ctx.tokens))) continue;
      r.report('ease-in-ui', rule.file, d.line, `ease-in on ${trunc(rule.selector, 40)}`);
    }
  }
}

const SCALE_ZERO = /(?<![\w-])scale\(\s*0*\.?0+\s*(?:,\s*0*\.?0+\s*)?\)|(?<![\w-])scale3d\(\s*0*\.?0+\s*,\s*0*\.?0+\s*,/;
const ENTERING = /(^|[-_.\s[])enter(?!ed)|closed|starting|:not\(\s*(?:\[open\]|\.(?:is-)?open\b)/i;

// gstack motion: nothing real appears from nothing; an entrance starts near full size (scaleX/scaleY on lines and bars stay allowed)
function scaleZeroEntrance(ctx: LintContext, r: Reporter): void {
  for (const rule of ctx.rules) {
    if (REDUCED(rule)) continue;
    const entrance = rule.keyframes ? splitTop(rule.selector).some((s) => /^(from|0%)$/.test(s.trim())) : ENTERING.test(rule.selector);
    if (!entrance) continue;
    const d = rule.decls.find((x) => (x.prop === 'transform' && SCALE_ZERO.test(resolveVars(x.value, ctx.tokens))) || (x.prop === 'scale' && /^0*\.?0+$/.test(resolveVars(x.value, ctx.tokens).trim())));
    if (!d) continue;
    const where = rule.keyframes ? `@keyframes ${rule.keyframes}` : trunc(rule.selector, 40);
    r.report('scale-zero-entrance', rule.file, d.line, `${where} enters from ${d.prop}: ${trunc(d.value.trim(), 24)}`);
  }
}

const HOVER_GATE = /\(\s*(?:any-)?hover\s*:\s*hover\s*\)|\(\s*(?:any-)?pointer\s*:\s*fine\s*\)/i;
const MOVES = (d: { prop: string; value: string }) => /^(transform|translate|scale|rotate)$/.test(d.prop) && !/^none\b/.test(d.value.trim());

// gstack motion: a tap fires :hover on touch screens, so hover motion sits under (hover: hover) and (pointer: fine); one finding per stylesheet
function ungatedHoverMotion(ctx: LintContext, r: Reporter, hoverTold: Set<string>): void {
  const byFile = new Map<string, Array<{ selector: string; line: number }>>();
  for (const rule of ctx.rules) {
    if (rule.keyframes || !/:hover/.test(rule.selector) || (rule.media && HOVER_GATE.test(rule.media))) continue;
    const d = rule.decls.find(MOVES);
    if (!d || hoverTold.has(`${rule.file}:${d.line}`)) continue;
    if (!byFile.has(rule.file)) byFile.set(rule.file, []);
    byFile.get(rule.file)!.push({ selector: rule.selector, line: d.line });
  }
  for (const [file, list] of byFile) {
    if (!once(ctx, `ungated-hover:${file}`)) continue;
    const more = list.length > 1 ? ` and ${list.length - 1} more in this file` : '';
    r.report('ungated-hover-motion', file, list[0].line, `${trunc(list[0].selector, 40)} moves on hover with no (hover: hover) gate${more}`);
  }
}

const COMPONENT_SEL = /:hover|:active|:focus|\b(btn|button|tooltip|dropdown|menu|popover|tabs?|select|switch|toggle|chip|checkbox|radio|listbox|combobox|accordion)\b/i;
const OVERLAY_SEL = /\b(modal|dialog|drawer|sheet|toast|snackbar|sonner|vaul|overlay|backdrop)\b|role\s*=\s*["']?(alert)?dialog|aria-modal/i;
const UI_BUDGET_MS = 300;

/** Durations in a transition or animation value: the first time in each comma part (the second is a delay), or every part of a *-duration list. */
function durationsMs(prop: string, value: string): number[] {
  return splitTop(value).map((part) => {
    const m = /(?<![\w.-])(\d*\.?\d+)(ms|s)\b/.exec(part);
    return m ? (m[2] === 'ms' ? Number(m[1]) : Number(m[1]) * 1000) : 0;
  }).filter((ms) => ms > 0 || /-duration$/.test(prop));
}

// gstack motion: a control the user operates many times a day answers inside 300ms; dialogs, drawers, sheets and toasts, and a
// /design-motion capture page (data-motion-clip), are the documented exceptions
function slowUiDuration(ctx: LintContext, r: Reporter): void {
  if (ctx.docs.some((doc) => /data-motion-clip/.test(doc.src))) return;
  for (const rule of ctx.rules) {
    if (rule.keyframes || REDUCED(rule) || !COMPONENT_SEL.test(rule.selector) || OVERLAY_SEL.test(rule.selector)) continue;
    for (const d of rule.decls) {
      if (!/^(transition|animation)(-duration)?$/.test(d.prop)) continue;
      const slow = Math.max(0, ...durationsMs(d.prop, resolveVars(d.value, ctx.tokens)));
      if (slow > UI_BUDGET_MS) r.report('slow-ui-duration', rule.file, d.line, `${slow}ms on ${trunc(rule.selector, 40)}`);
    }
  }
}

// sloplint check15 and check15Fade (gate 15)
function focusRingFade(ctx: LintContext, r: Reporter): void {
  for (const rule of ctx.rules) {
    if (!/:focus(-visible|-within)?\b/.test(rule.selector)) continue;
    const withinOnly = !/:focus(-visible)?(?![\w-])/.test(rule.selector);
    for (const d of rule.decls) {
      if (d.prop === 'transition' && (withinOnly ? /outline|box-shadow|\ball\b/ : /outline|box-shadow|opacity|\ball\b/).test(d.value)) {
        r.report('focus-ring-fade', rule.file, d.line, `the focus ring transitions in on ${rule.selector}`, { fix: 'remove the transition; a ring appears instantly' });
      }
    }
  }
  const focusProps = new Map<string, Set<string>>();
  for (const rule of ctx.rules) {
    if (!/:focus-visible/.test(rule.selector)) continue;
    for (const part of rule.selector.split(',')) {
      if (!/:focus-visible/.test(part)) continue;
      const base = baseSelector(part).replace(/^\*$/, '');
      const set = focusProps.get(base) || new Set<string>();
      for (const d of rule.decls) {
        if (d.prop === 'box-shadow') set.add('box-shadow');
        if (/^outline/.test(d.prop)) set.add('outline');
      }
      focusProps.set(base, set);
    }
  }
  if (!focusProps.size) return;
  const global = focusProps.get('') || new Set<string>();
  for (const rule of ctx.rules) {
    if (rule.keyframes || /:focus|:hover|:active/.test(rule.selector)) continue;
    for (const d of rule.decls) {
      if (d.prop !== 'transition' && d.prop !== 'transition-property') continue;
      for (const prop of ['box-shadow', 'outline']) {
        if (!new RegExp(`(^|[\\s,])${prop}(-[a-z]+)?\\b`).test(d.value)) continue;
        const own = rule.selector.split(',').some((p) => (focusProps.get(baseSelector(p)) || new Set<string>()).has(prop));
        if (!global.has(prop) && !own) continue;
        r.report('focus-ring-fade', rule.file, d.line, `${trunc(rule.selector, 32)} transitions ${prop} while :focus-visible sets it, so the ring fades in`, { fix: 'transition the hover property only, or draw the ring with a property that is not transitioned' });
        break;
      }
    }
  }
}

// sloplint check17 (gate 17)
function tooltipDelay(ctx: LintContext, r: Reporter): void {
  const tips = ctx.rules.filter((rule) => /tooltip|tip\b/i.test(rule.selector));
  const delayed = (sel: RegExp): { file: string; line: number } | null => {
    for (const rule of tips) {
      if (!sel.test(rule.selector)) continue;
      const d = rule.decls.find((x) => /^transition(-delay)?$/.test(x.prop) && splitTop(x.value).some((part) => {
        const ms = [...part.matchAll(/(?<![\w.-])(\d*\.?\d+)(ms|s)\b/g)].map((m) => m[2] === 'ms' ? Number(m[1]) : Number(m[1]) * 1000);
        return (x.prop === 'transition-delay' ? ms[0] : ms[1]) >= 100;
      }));
      if (d) return { file: rule.file, line: d.line };
    }
    return null;
  };
  const focus = delayed(/:focus/);
  if (focus && delayed(/:hover/)) r.report('tooltip-focus-delay', focus.file, focus.line, 'the tooltip waits as long on focus as on hover', { suspected: true });
}

// sloplint check18 (gate 18)
function autorotate(ctx: LintContext, r: Reporter): void {
  const paused = ctx.rules.some((rule) => /:hover|:focus|\[data-loop\]/.test(rule.selector) && rule.decls.some((d) => d.prop === 'animation-play-state' && /paused/.test(d.value)));
  if (paused) return;
  for (const rule of ctx.rules) {
    if (rule.keyframes || !/carousel|marquee|ticker|rotate|slider|scroll|auto/i.test(rule.selector)) continue;
    for (const d of rule.decls) {
      if (/^animation(-iteration-count)?$/.test(d.prop) && /\binfinite\b/.test(d.value)) {
        r.report('autorotate-no-pause', rule.file, d.line, `an infinite animation on ${rule.selector} with no paused state on hover or focus`, { suspected: true });
      }
    }
  }
}

// sloplint check26 (gates 26a, 26b); ctx.shared carries a project's global state styles
/** An outline value that takes the ring away: none, or a zero width; `0.25rem solid` is a ring. */
const OUTLINE_REMOVED = /^(?:none|0(?:px|rem|em)?)(?![\w.%])/i;

function focusAndStates(ctx: LintContext, r: Reporter): void {
  const hasInteractive = ctx.docs.some((doc) => /<(a|button|input|select|textarea)\b|role\s*=\s*["']button/i.test(doc.src))
    || ctx.rules.some((rule) => selectorIsInteractive(rule.selector));
  if (!hasInteractive) return;
  const has = (pseudo: string) => ctx.rules.some((rule) => rule.selector.includes(pseudo));
  const tv = twVariants(ctx);
  const shared = ctx.shared;
  const file = firstFile(ctx);
  if (!has(':focus-visible') && !has(':focus') && !shared?.focus && ![...tv].some((v) => /^focus(?:-visible|-within)?$/.test(v)) && once(ctx, '26a')) {
    r.report('missing-focus-visible', file, 1, 'no :focus-visible style anywhere: keyboard users cannot see where they are');
  }
  const ringDecl = (d: { prop: string; value: string }) => (/^outline(-style|-width|-color)?$/.test(d.prop) && !OUTLINE_REMOVED.test(d.value.trim())) || (d.prop === 'box-shadow' && !/^none\b/i.test(d.value.trim()));
  const ringAnywhere = ctx.rules.some((rule) => /:focus/.test(rule.selector) && rule.decls.some(ringDecl)) || !!shared?.focus || [...tv].some((v) => /^focus(?:-visible|-within)?$/.test(v));
  if (!ringAnywhere) {
    const removed = ctx.rules.find((rule) => /:focus/.test(rule.selector) && rule.decls.some((d) => /^outline(-style)?$/.test(d.prop) && OUTLINE_REMOVED.test(d.value.trim())));
    const outlineD = removed?.decls.find((d) => /^outline(-style)?$/.test(d.prop));
    if (removed && outlineD && once(ctx, '26a:removed')) r.report('missing-focus-visible', removed.file, outlineD.line, `${outlineD.prop}: ${outlineD.value.trim()} on ${trunc(removed.selector, 40)} with nothing in its place: keyboard users cannot see where they are`, { fix: 'a :focus-visible ring at 3:1 or better, instant; never remove an outline without putting one back' });
  }
  if (!has(':active') && !shared?.active && !tv.has('active') && once(ctx, '26b:active')) {
    r.report('missing-states', file, 1, 'no :active style anywhere', { fix: 'every state a control can be in: hover, active, focus-visible, disabled' });
  }
  const hasFormish = ctx.docs.some((doc) => /<(button|input|select|textarea)\b/i.test(doc.src));
  if (hasFormish && !has(':disabled') && !shared?.disabled && !tv.has('disabled') && !tv.has('aria-disabled') && !ctx.rules.some((rule) => /\[disabled\]|aria-disabled/.test(rule.selector)) && once(ctx, '26b:disabled')) {
    r.report('missing-states', file, 1, 'no :disabled style anywhere', { fix: 'every state a control can be in: hover, active, focus-visible, disabled' });
  }
}

/** The first Tailwind element that moves: an animate-* utility, or a transition on a transform utility. */
function twMotion(ctx: LintContext): { item: TwItem; what: string } | null {
  for (const item of twGroup(ctx).items) {
    const base = item.info.classes.map(stripVariants);
    const animate = base.find((c) => /^animate-(?!none$)/.test(c));
    if (animate) return { item, what: animate };
    if (base.some((c) => /^transition(-transform|-all)?$/.test(c)) && base.some((c) => /^-?(scale|translate|rotate|skew)-/.test(c))) return { item, what: 'a transition on a transform' };
  }
  return null;
}

// sloplint check27 (gate 27); ctx.shared.reducedMotion is the project's fallback
function reducedMotion(ctx: LintContext, r: Reporter): void {
  const moves = (decls: Array<{ prop: string; value: string }>) => decls.some((d) => /^(transform|translate|scale|rotate)$/.test(d.prop) && !/^none\b/.test(d.value.trim()));
  const hasMotion = ctx.rules.some((rule) => rule.keyframes)
    || ctx.rules.some((rule) => rule.decls.some((d) => /^transition/.test(d.prop) && /transform/.test(d.value)))
    || (ctx.rules.some((rule) => rule.decls.some((d) => /^transition/.test(d.prop) && /(^|[\s,])all\b/.test(d.value))) && ctx.rules.some((rule) => /:(hover|active|focus)/.test(rule.selector) && moves(rule.decls)));
  const tw = twMotion(ctx);
  if (!hasMotion && !tw) return;
  const tv = twVariants(ctx);
  const hasFallback = ctx.rules.some((rule) => rule.media && /prefers-reduced-motion/i.test(rule.media))
    || ctx.cssFiles.some((f) => /prefers-reduced-motion/i.test(stripComments(f.raw)))
    || ctx.docs.some((doc) => doc.styles.some((s) => /prefers-reduced-motion/i.test(stripComments(s.css))))
    || tv.has('motion-reduce') || tv.has('motion-safe') || !!ctx.shared?.reducedMotion;
  if (hasFallback || !once(ctx, '27')) return;
  if (!hasMotion && tw) {
    r.report('missing-reduced-motion', tw.item.file, tw.item.line, `motion utilities (${tw.what}) with no motion-reduce: or motion-safe: variant anywhere`, { fix: 'add motion-reduce: fallbacks, or put the motion behind motion-safe:' });
    return;
  }
  const kf = ctx.rules.find((rule) => rule.keyframes);
  r.report('missing-reduced-motion', kf ? kf.file : firstFile(ctx), kf ? kf.line : 1, 'motion present and no prefers-reduced-motion block anywhere');
}

// sloplint check28 (gates 28a, 28b)
function media(ctx: LintContext, r: Reporter): void {
  for (const doc of ctx.docs) {
    let firstMedia = true, seenH1 = false, heroPassed = false;
    for (const t of doc.tags) {
      if (t.close) { if (seenH1 && (t.name === 'section' || t.name === 'header')) heroPassed = true; continue; }
      if (t.name === 'h1') seenH1 = true;
      if (t.name === 'video') {
        if (hasAttr(t.attrs, 'autoplay') && !hasAttr(t.attrs, 'muted')) r.report('autoplay-unmuted', doc.file, t.line, 'a video autoplays without muted, so browsers block it or it plays sound unasked');
        if (!getAttr(t.attrs, 'poster')) r.report('video-without-poster', doc.file, t.line, 'a video with no poster frame', { fix: 'a poster frame; below the fold it may also load lazily' });
        if ((getAttr(t.attrs, 'loading') || '').toLowerCase() === 'lazy' && firstMedia) r.report('lazy-lcp', doc.file, t.line, 'the first video loads lazily and is likely the largest paint', { fix: 'never lazy on the LCP video; preload its poster with fetchpriority="high"', suspected: true });
        firstMedia = false;
      }
      if (t.name === 'img') {
        if (firstMedia && !heroPassed && (getAttr(t.attrs, 'loading') || '').toLowerCase() === 'lazy') r.report('lazy-lcp', doc.file, t.line, 'the first image loads lazily and is likely the largest paint', { suspected: true });
        firstMedia = false;
      }
    }
  }
}

const INPUT_SEL = /(^|[\s,>+~])(input|textarea|select)\b|__input|__field|\.(input|field)\b/;

// sloplint check39 (gate 39a)
function inputStates(ctx: LintContext, r: Reporter): void {
  const hasInputs = ctx.docs.some((doc) => /<(input|textarea|select)\b/i.test(doc.src)) || ctx.rules.some((rule) => /(^|[\s,>+~])(input|textarea|select)\b/.test(rule.selector));
  if (!hasInputs) return;
  const widthOf = (v: string) => { const m = /(\d+(?:\.\d+)?)px/.exec(v); return m ? parseFloat(m[1]) : null; };
  let baseW: number | null = null;
  for (const rule of ctx.rules) {
    if (!INPUT_SEL.test(rule.selector) || /:hover|:focus|:active|:disabled|:checked|\[(?:disabled|aria-invalid|aria-disabled|data-state)/.test(rule.selector)) continue;
    for (const d of rule.decls) {
      if (d.prop !== 'border' && d.prop !== 'border-width') continue;
      const w = widthOf(d.value);
      if (w != null && baseW == null) baseW = w;
    }
  }
  for (const rule of ctx.rules) {
    if (!INPUT_SEL.test(rule.selector) || !/:hover|:focus|\.is-error|\[aria-invalid/.test(rule.selector)) continue;
    for (const d of rule.decls) {
      if (d.prop !== 'border' && d.prop !== 'border-width') continue;
      const w = widthOf(d.value);
      if (w != null && baseW != null && w !== baseW) r.report('input-state-shift', rule.file, d.line, `the border goes from ${baseW}px to ${w}px on ${rule.selector}, so the field shifts`, { fix: 'keep the border width constant; move the state to outline' });
    }
    if (/:focus/.test(rule.selector) && rule.decls.some((d) => /^border(-color)?$/.test(d.prop)) && !rule.decls.some((d) => (/^outline/.test(d.prop) && !OUTLINE_REMOVED.test(d.value.trim())) || (d.prop === 'box-shadow' && !/^none\b/i.test(d.value.trim())))) {
      r.report('input-state-shift', rule.file, rule.line, `the focus state is drawn with border on ${rule.selector}`, { fix: 'a focus ring with outline, not border' });
    }
  }
  for (const rule of ctx.rules) {
    if (!/:disabled|\[disabled\]/.test(rule.selector)) continue;
    if (rule.decls.some((d) => d.prop === 'opacity') && !rule.decls.some((d) => d.prop === 'cursor' && /not-allowed/.test(d.value))) {
      r.report('input-state-shift', rule.file, rule.line, `disabled by opacity alone on ${rule.selector}`, { fix: 'three disabled channels: fill, ink and cursor: not-allowed, plus the disabled attribute' });
    }
  }
}

const CONTROL_SEL = /(^|[\s,>+~(])(button|input|select|textarea)\b|\.(btn|button|cta|input|field|control)\b/i;
const CONTROL_SKIP = /:hover|:focus|:active|:disabled|:checked|\[type=["']?(radio|checkbox|range|hidden|color|file)|sr-only|visually-hidden|icon|close|toggle|switch|chip|tag|badge|pill|__dot|__mark/i;

// gate 39b, static half (sloplint measures 39b in the render tier only): a control whose CSS fixes its height outside 44 to 52px
function controlHeight(ctx: LintContext, r: Reporter): void {
  const seen = new Set<string>();
  for (const rule of ctx.rules) {
    if (rule.keyframes || isTokenRule(rule) || !CONTROL_SEL.test(rule.selector) || CONTROL_SKIP.test(rule.selector)) continue;
    if (rule.media && /max-width/i.test(rule.media)) continue;
    const multiline = /(^|[\s,>+~(])textarea\b/i.test(rule.selector);
    for (const d of rule.decls) {
      if (!/^(min-)?height$/.test(d.prop) || (multiline && d.prop === 'min-height')) continue;
      const px = pxOf(resolveVars(d.value, ctx.tokens));
      if (px == null || (px >= 44 && px <= 52) || seen.has(rule.selector)) continue;
      seen.add(rule.selector);
      r.report('control-height', rule.file, d.line, `${d.prop}: ${trunc(d.value, 20)} (${px}px) on ${rule.selector}: controls stand 44 to 52px`, { fix: 'min-height: 48px' });
    }
  }
}

// sloplint HIDE_OK (gate 62): states and parts that are hidden at rest by nature
const HIDE_OK = /tooltip|popover|menu|dropdown|modal|dialog|toast|overlay|backdrop|sheet|drawer|panel|:hover|:focus|:checked|:target|\[open|\[aria-(?:expanded|selected|current|pressed)|::before|::after|\.is-|\[hidden|\[aria-hidden|sr-only|visually-hidden|skip|placeholder|::marker|\[data-slot/i;
const REVEALISH = /reveal|fade|animate|aos|in-view|inview|appear|enter|rise|slide|stagger|observe|lazy/i;

// sloplint startingStyleText (gate 62): the selectors every @starting-style block declares, plus the selector it sits under, as whole comma parts (a substring test let `.reveal-wrap` in one block silence `.reveal`); a block inside one already taken is part of it, so an unclosed block costs the rest of the sheet once
function startingSelectors(css: string): Set<string> {
  const out = new Set<string>();
  const add = (text: string) => { for (const part of splitTop(text)) if (part.trim()) out.add(part.trim().replace(/\s+/g, ' ')); };
  let taken = 0;
  for (const m of css.matchAll(/@starting-style\s*\{/gi)) {
    if (m.index! < taken) continue;
    let depth = 1, k = m.index! + m[0].length;
    while (k < css.length && depth > 0) { if (css[k] === '{') depth++; else if (css[k] === '}') depth--; k++; }
    taken = k;
    for (const s of css.slice(m.index! + m[0].length, k).matchAll(/([^{};]+)\{/g)) add(s[1]);
    const open = css.lastIndexOf('{', m.index! - 1), close = css.lastIndexOf('}', m.index! - 1);
    if (open > close) add(css.slice(Math.max(close + 1, 0), open));
  }
  return out;
}

// sloplint check62 (gate 62)
function hiddenAtRest(ctx: LintContext, r: Reporter): void {
  const starting = startingSelectors(ctx.allCss);
  const jsScoped = (sel: string) => /(^|[\s,]|:where\(|:is\()(html|body)?\.js\b|\[data-js|\.no-js|html\.has-js/i.test(sel);
  const animated = new Map<string, Array<{ selector: string; decls: Array<{ prop: string; value: string }> }>>();
  for (const rule of ctx.rules) if (rule.keyframes) {
    if (!animated.has(rule.keyframes)) animated.set(rule.keyframes, []);
    animated.get(rule.keyframes)!.push(rule);
  }
  const animatesVisible = (name: string) => (animated.get(name) || []).some((rule) => /to|100%/.test(rule.selector) && rule.decls.some((d) => d.prop === 'opacity' && parseFloat(d.value) === 1));
  const seen = new Set<string>();
  for (const rule of ctx.rules) {
    if (rule.keyframes || (rule.media && /\bprint\b/i.test(rule.media)) || rule.selector === '@font-face') continue;
    const hidden = rule.decls.find((d) => (d.prop === 'opacity' && parseFloat(resolveVars(d.value, ctx.tokens)) === 0) || (d.prop === 'visibility' && /hidden/.test(d.value)));
    if (!hidden) continue;
    if (HIDE_OK.test(rule.selector.replace(/:not\([^)]*\)/g, '')) || jsScoped(rule.selector) || (starting.size > 0 && splitTop(rule.selector).some((part) => starting.has(part.trim().replace(/\s+/g, ' '))))) continue;
    const revealish = REVEALISH.test(rule.selector) || rule.decls.some((d) => d.prop === 'transform' && /translate|scale/.test(d.value));
    if (!revealish) continue;
    const anim = rule.decls.find((d) => d.prop === 'animation' || d.prop === 'animation-name');
    const animName = anim ? anim.value.split(/\s+/).find((w) => animated.has(w)) : null;
    if (animName && animatesVisible(animName)) continue;
    if (seen.has(rule.selector)) continue;
    seen.add(rule.selector);
    r.report('content-hidden-at-rest', rule.file, hidden.line, `${rule.selector} is hidden at rest (${hidden.prop}: ${hidden.value}) and needs a script to appear`);
  }
}

const WILL_CHANGE_RESET = /^(?:auto|initial|unset|inherit|revert)$/i;
const WILL_CHANGE_STATE = /:(?:hover|active|focus|focus-visible|focus-within|checked|target)\b|\.(?:is-[\w-]+|active|animating|dragging|moving|opening|closing|entering|leaving|exiting|scrolling|swiping|pressing|interacting|in-motion|expanding|collapsing|transitioning)\b|\[(?:open|data-state|data-animating|data-dragging|data-open|data-entering|data-leaving|data-active|aria-expanded\s*=\s*["']?true|aria-pressed\s*=\s*["']?true|aria-busy\s*=\s*["']?true)/i;
const BROAD_WILL_CHANGE_TAG = /^(?:html|body|main|section|article|div|ul|ol|li|p)(?::[a-z-]+(?:\([^)]*\))?)*$/i;

function isBroadWillChangeSelector(part: string): boolean {
  const trimmed = part.trim();
  if (trimmed.replace(/\[[^\]]*\]/g, '').includes('*')) return true;
  return BROAD_WILL_CHANGE_TAG.test(trimmed);
}

// gstack motion: will-change promotes GPU layers and wastes VRAM when declared unconditionally or on broad selectors
function staticWillChange(ctx: LintContext, r: Reporter): void {
  const groups = new Map<string, { selector: string; entries: Array<{ file: string; decl: { prop: string; value: string; line: number } }> }>();
  for (const rule of ctx.rules) {
    if (rule.keyframes || REDUCED(rule) || rule.selector === '@font-face') continue;
    const key = `${rule.selector}@@${rule.media || ''}`;
    let group = groups.get(key);
    if (!group) { group = { selector: rule.selector, entries: [] }; groups.set(key, group); }
    for (const decl of rule.decls) group.entries.push({ file: rule.file, decl });
  }
  for (const { selector, entries } of groups.values()) {
    let lastWc: { file: string; line: number; value: string } | null = null;
    let hasActiveAnim = false;
    for (const { file, decl } of entries) {
      if (decl.prop === 'will-change') lastWc = { file, line: decl.line, value: resolveVars(decl.value, ctx.tokens).trim() };
      else if (decl.prop === 'animation' || decl.prop === 'animation-name') hasActiveAnim = !/^none$/i.test(resolveVars(decl.value, ctx.tokens).trim());
    }
    if (!lastWc || !lastWc.value || WILL_CHANGE_RESET.test(lastWc.value)) continue;
    const parts = splitTop(selector);
    const broad = parts.find(isBroadWillChangeSelector);
    if (broad) {
      r.report('static-will-change', lastWc.file, lastWc.line, `will-change: ${trunc(lastWc.value, 24)} on broad selector ${trunc(broad.trim(), 36)}`);
      continue;
    }
    const unguarded = parts.find((p) => !hasActiveAnim && !WILL_CHANGE_STATE.test(p.replace(/:not\([^)]*\)/g, '')));
    if (unguarded) {
      r.report('static-will-change', lastWc.file, lastWc.line, `static will-change: ${trunc(lastWc.value, 24)} on ${trunc(unguarded.trim(), 36)}`);
    }
  }
}

interface KfStop { sel: string; filter: string; backdrop: string; backdropProp: string | null }

/** Last-wins effective @keyframes map: only names whose filter: blur() or backdrop-filter actually changes across stops. */
function effectiveBlurKeyframes(ctx: LintContext): Map<string, string> {
  const blocks = new Map<string, KfStop[]>();
  let prevKf: string | null = null, prevFile = '', prevMedia: string | null = null;
  let seenStops = new Set<string>();
  for (const rule of ctx.rules) {
    if (!rule.keyframes) { prevKf = null; seenStops = new Set(); continue; }
    const stopKey = rule.selector.trim().toLowerCase();
    const isNewBlock = rule.keyframes !== prevKf || rule.file !== prevFile || rule.media !== prevMedia || seenStops.has(stopKey);
    if (isNewBlock) { blocks.set(rule.keyframes, []); seenStops = new Set(); }
    seenStops.add(stopKey);
    prevKf = rule.keyframes; prevFile = rule.file; prevMedia = rule.media;
    let filter = 'none', backdrop = 'none', backdropProp: string | null = null;
    for (const d of rule.decls) {
      const val = resolveVars(d.value, ctx.tokens).trim().replace(/\s+/g, ' ').toLowerCase();
      if (d.prop === 'filter') filter = val || 'none';
      else if (d.prop === 'backdrop-filter' || d.prop === '-webkit-backdrop-filter') { backdrop = val || 'none'; backdropProp = d.prop; }
    }
    blocks.get(rule.keyframes)!.push({ sel: stopKey, filter, backdrop, backdropProp });
  }
  const coversBothEnds = (sel: string): boolean => {
    const parts = splitTop(sel).map((s) => s.trim());
    return parts.some((p) => /^(?:from|0%?)$/.test(p)) && parts.some((p) => /^(?:to|100%)$/.test(p));
  };
  const out = new Map<string, string>();
  for (const [name, stops] of blocks) {
    const singleConstant = stops.length === 1 && coversBothEnds(stops[0].sel);
    const filterVals = new Set(stops.map((s) => s.filter));
    const hasBlur = stops.some((s) => /\bblur\s*\(/i.test(s.filter));
    if (hasBlur && (filterVals.size > 1 || (stops.length === 1 && !singleConstant))) { out.set(name, 'filter: blur()'); continue; }
    const bdVals = new Set(stops.map((s) => s.backdrop));
    const bdProp = stops.find((s) => s.backdrop !== 'none')?.backdropProp;
    if (bdProp && (bdVals.size > 1 || (stops.length === 1 && !singleConstant))) out.set(name, bdProp);
  }
  return out;
}

// gstack motion: animating blur() or backdrop-filter continuously in an infinite loop forces full-layer repaints every frame
function continuousBlurAnimation(ctx: LintContext, r: Reporter): void {
  const blurKeyframes = effectiveBlurKeyframes(ctx);
  if (!blurKeyframes.size) return;
  type AnimEntry = { file: string; decl: { prop: string; value: string; line: number } };
  const groups = new Map<string, { selector: string; media: string | null; entries: AnimEntry[] }>();
  const baseBySel = new Map<string, AnimEntry[]>();
  for (const rule of ctx.rules) {
    if (rule.keyframes || REDUCED(rule) || rule.selector === '@font-face') continue;
    const animDecls = rule.decls.filter((d) => d.prop === 'animation' || d.prop === 'animation-name' || d.prop === 'animation-iteration-count');
    if (!animDecls.length) continue;
    const key = `${rule.selector}@@${rule.media || ''}`;
    let group = groups.get(key);
    if (!group) { group = { selector: rule.selector, media: rule.media, entries: [] }; groups.set(key, group); }
    for (const decl of animDecls) {
      const entry = { file: rule.file, decl };
      group.entries.push(entry);
      if (!rule.media) {
        const list = baseBySel.get(rule.selector);
        if (list) list.push(entry); else baseBySel.set(rule.selector, [entry]);
      }
    }
  }
  for (const { selector, media, entries } of groups.values()) {
    const merged = media && baseBySel.has(selector) ? [...baseBySel.get(selector)!, ...entries] : entries;
    let names: Array<{ name: string; file: string; line: number }> = [];
    let counts: boolean[] = [];
    for (const { file, decl } of merged) {
      const val = resolveVars(decl.value, ctx.tokens);
      if (decl.prop === 'animation') {
        const parts = splitTop(val);
        names = parts.map((p) => {
          const tok = p.trim().split(/\s+/).map((w) => w.replace(/^["']|["']$/g, '')).find((w) => blurKeyframes.has(w)) ?? '';
          return { name: tok, file, line: decl.line };
        });
        counts = parts.map((p) => /\binfinite\b/i.test(p));
      } else if (decl.prop === 'animation-name') {
        names = splitTop(val).map((s) => ({ name: s.trim().replace(/^["']|["']$/g, ''), file, line: decl.line }));
      } else if (decl.prop === 'animation-iteration-count') {
        counts = splitTop(val).map((s) => /\binfinite\b/i.test(s));
      }
    }
    for (let idx = 0; idx < names.length; idx++) {
      const { name, file, line } = names[idx];
      const isInfinite = counts.length > 0 ? counts[idx % counts.length] : false;
      if (isInfinite && blurKeyframes.has(name)) {
        r.report('continuous-blur-animation', file, line, `@keyframes ${name} animates ${blurKeyframes.get(name)} infinitely on ${trunc(selector, 40)}`);
      }
    }
  }
}

// the reveal trap: hiddenAtRest trusts a .js scope, so this checks that the rule meant to undo it can win; @layer order is not modelled, so a layered sheet is left to the render tier
function hiddenForGood(ctx: LintContext, r: Reporter): void {
  if (/@layer[^;{]*\{/i.test(ctx.allCss)) return;
  const sites = ctx.rules.filter((rule) => !rule.keyframes && !/\bprint\b|reduced-motion\s*:\s*reduce/i.test(rule.media || '')).flatMap((rule) => rule.decls
    .filter((d) => d.prop === 'opacity' || d.prop === 'visibility' || /^animation(-name)?$/.test(d.prop))
    .map((d) => ({ rule, d, value: resolveVars(d.value, ctx.tokens) })));
  const visible = new Set(ctx.rules.filter((k) => k.keyframes && k.decls.some((d) => d.prop === 'opacity' && parseFloat(d.value) > 0)).map((k) => k.keyframes!));
  const found = glOutranked(sites.map(({ rule, d, value }) => {
    const animates = d.prop.startsWith('animation');
    return { selector: animates && !value.split(/[\s,]+/).some((w) => visible.has(w)) ? '' : rule.selector, prop: animates ? 'opacity' : d.prop, shown: animates || (d.prop === 'opacity' ? parseFloat(value) !== 0 : !/hidden|collapse/.test(value)), important: d.important, animates, conditional: !!rule.media, sheet: rule.file };
  }));
  for (const t of found) r.report('content-hidden-at-rest', sites[t.hide].rule.file, sites[t.hide].d.line, outrankedEvidence(t, `${sites[t.hide].d.prop}: ${sites[t.hide].d.value}`), { fix: outrankedFix(t) });
}

export function run(ctx: LintContext, r: Reporter): void {
  layoutTransitions(ctx, r);
  const hoverTold = hoverTells(ctx, r);
  bounceEasing(ctx, r);
  easeInUi(ctx, r);
  scaleZeroEntrance(ctx, r);
  ungatedHoverMotion(ctx, r, hoverTold);
  slowUiDuration(ctx, r);
  staticWillChange(ctx, r);
  continuousBlurAnimation(ctx, r);
  focusRingFade(ctx, r);
  tooltipDelay(ctx, r);
  autorotate(ctx, r);
  focusAndStates(ctx, r);
  reducedMotion(ctx, r);
  media(ctx, r);
  inputStates(ctx, r);
  controlHeight(ctx, r);
  hiddenAtRest(ctx, r);
  hiddenForGood(ctx, r);
}
