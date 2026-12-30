/**
 * Snapshot command — accessibility tree with ref-based element selection
 *
 * Architecture (Locator map — no DOM mutation):
 *   1. page.locator(scope).ariaSnapshot() → YAML-like accessibility tree
 *   2. Parse tree, assign refs @e1, @e2, ...
 *   3. Build Playwright Locator for each ref (getByRole + nth)
 *   4. Store Map<string, Locator> on BrowserManager
 *   5. Return compact text output with refs prepended
 *
 * Extended features:
 *   --diff / -D:       Compare against last snapshot, return unified diff
 *   --annotate / -a:   Screenshot with overlay boxes at each @ref
 *   --output / -o:     Output path for annotated screenshot
 *   -C / --cursor-interactive: Scan for cursor:pointer/onclick/tabindex elements
 *
 * Later: "click @e3" → look up Locator → locator.click()
 */

import type { Page, Frame, Locator } from 'playwright';
import type { TabSession, RefEntry } from './tab-session';
import * as Diff from 'diff';
import { validateOutputPath } from './path-security';
import { TEMP_DIR, isPathWithin } from './platform';
import { escapeEnvelopeSentinels, wrapUntrustedPageContent } from './content-security';
import { stripLoneSurrogates } from './sanitize';
import { guardScreenshotPath } from './screenshot-size-guard';
import { reassertDevice } from './device-emulation';
import { SNAPSHOT_FLAGS, type SnapshotOptions } from './snapshot-flags';

export { SNAPSHOT_FLAGS } from './snapshot-flags';

// Roles considered "interactive" for the -i flag
const INTERACTIVE_ROLES = new Set([
  'button', 'link', 'textbox', 'checkbox', 'radio', 'combobox',
  'listbox', 'menuitem', 'menuitemcheckbox', 'menuitemradio',
  'option', 'searchbox', 'slider', 'spinbutton', 'switch', 'tab',
  'treeitem',
]);

export interface ParsedNode {
  indent: number;
  role: string;
  name: string | null;
  props: string;      // e.g., "[level=1]"
  children: string;   // inline text content after ":"
  rawLine: string;
}

/**
 * Parse CLI args into SnapshotOptions — driven by SNAPSHOT_FLAGS metadata.
 */
export function parseSnapshotArgs(args: string[]): SnapshotOptions {
  const opts: SnapshotOptions = {};
  for (let i = 0; i < args.length; i++) {
    const flag = SNAPSHOT_FLAGS.find(f => f.short === args[i] || f.long === args[i]);
    if (!flag) throw new Error(`Unknown snapshot flag: ${args[i]}`);
    if (flag.takesValue) {
      const value = args[++i];
      if (!value) throw new Error(`Usage: snapshot ${flag.short} <value>`);
      if (flag.optionKey === 'depth') {
        (opts as any)[flag.optionKey] = parseInt(value, 10);
        if (isNaN(opts.depth!)) throw new Error('Usage: snapshot -d <number>');
      } else {
        (opts as any)[flag.optionKey] = value;
      }
    } else {
      (opts as any)[flag.optionKey] = true;
    }
  }
  return opts;
}

function unwrapYamlQuotedKey(str: string): { key: string; rest: string } | null {
  const quote = str[0];
  if (quote === "'") {
    let key = '';
    for (let i = 1; i < str.length; i++) {
      if (str[i] === "'") {
        if (str[i + 1] === "'") {
          key += "'";
          i++;
          continue;
        }
        return { key, rest: str.slice(i + 1) };
      }
      key += str[i];
    }
    return null;
  }

  if (quote === '"') {
    let key = '';
    for (let i = 1; i < str.length; i++) {
      const ch = str[i];
      if (ch === '\\') {
        if (i + 1 >= str.length) return null;
        const next = str[++i];
        switch (next) {
          case '"': key += '"'; break;
          case '\\': key += '\\'; break;
          case '/': key += '/'; break;
          case ' ': key += ' '; break;
          case 'a': key += '\x07'; break;
          case 'b': key += '\b'; break;
          case 'e': key += '\x1b'; break;
          case 'f': key += '\f'; break;
          case 'n': key += '\n'; break;
          case 'r': key += '\r'; break;
          case 't': key += '\t'; break;
          case 'v': key += '\v'; break;
          case '0': key += '\0'; break;
          case 'x': {
            const hex = str.slice(i + 1, i + 3);
            if (!/^[0-9a-fA-F]{2}$/.test(hex)) return null;
            key += String.fromCharCode(parseInt(hex, 16));
            i += 2;
            break;
          }
          case 'u': {
            const hex = str.slice(i + 1, i + 5);
            if (!/^[0-9a-fA-F]{4}$/.test(hex)) return null;
            key += String.fromCharCode(parseInt(hex, 16));
            i += 4;
            break;
          }
          case 'U': {
            const hex = str.slice(i + 1, i + 9);
            if (!/^[0-9a-fA-F]{8}$/.test(hex)) return null;
            const cp = parseInt(hex, 16);
            if (cp > 0x10ffff) return null;
            key += String.fromCodePoint(cp);
            i += 8;
            break;
          }
          default:
            return null;
        }
        continue;
      }
      if (ch === '"') {
        return { key, rest: str.slice(i + 1) };
      }
      key += ch;
    }
    return null;
  }

  return null;
}

function parseAriaKey(
  input: string,
  allowTrailingColon: boolean,
): { role: string; name: string | null; props: string; children: string } | null {
  const roleMatch = input.match(/^(\w+)/);
  if (!roleMatch) return null;
  const role = roleMatch[1];
  let pos = role.length;

  let name: string | null = null;
  const nameWsMatch = input.slice(pos).match(/^(\s+)"/);
  if (nameWsMatch) {
    const startQuote = pos + nameWsMatch[1].length;
    let endQuote = -1;
    for (let i = startQuote + 1; i < input.length; i++) {
      if (input[i] === '\\') {
        i++;
        continue;
      }
      if (input[i] === '"') {
        endQuote = i;
        break;
      }
    }
    if (endQuote === -1) return null;
    const rawJsonString = input.slice(startQuote, endQuote + 1);
    const jsonSafe = rawJsonString.replace(
      /[\x00-\x1f]/g,
      (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`,
    );
    try {
      name = JSON.parse(jsonSafe);
    } catch {
      name = input.slice(startQuote + 1, endQuote);
    }
    pos = endQuote + 1;
  }

  let props = '';
  const propsMatch = input.slice(pos).match(/^\s+(\[[^\]]+\](?:\s+\[[^\]]+\])*)/);
  if (propsMatch) {
    props = propsMatch[1];
    pos += propsMatch[0].length;
  }

  const tail = input.slice(pos);
  if (allowTrailingColon) {
    if (/^\s*$/.test(tail)) {
      return { role, name, props, children: '' };
    }
    const colonMatch = tail.match(/^\s*:\s*(.*)$/);
    if (!colonMatch) return null;
    return { role, name, props, children: colonMatch[1].trim() };
  }

  if (!/^\s*$/.test(tail)) return null;
  return { role, name, props, children: '' };
}

/**
 * Parse one line of ariaSnapshot output.
 *
 * Format examples:
 *   - heading "Test" [level=1]
 *   - link "Link A":
 *     - /url: /a
 *   - 'textbox "Which colour: dark OR light?"'
 *   - 'link "Step 1: start"':
 *   - paragraph: Some text
 *   - combobox "Role":
 */
export function parseLine(line: string): ParsedNode | null {
  const cleanLine = line.endsWith('\r') ? line.slice(0, -1) : line;
  const prefixMatch = cleanLine.match(/^(\s*)-\s+(.*)$/);
  if (!prefixMatch) return null;

  const indent = prefixMatch[1].length;
  const rest = prefixMatch[2];

  if (rest[0] === "'" || rest[0] === '"') {
    const unwrapped = unwrapYamlQuotedKey(rest);
    if (!unwrapped) return null;

    let children = '';
    if (!/^\s*$/.test(unwrapped.rest)) {
      const colonMatch = unwrapped.rest.match(/^\s*:\s*(.*)$/);
      if (!colonMatch) return null;
      children = colonMatch[1].trim();
    }

    const parsed = parseAriaKey(unwrapped.key, false);
    if (!parsed) return null;

    return {
      indent,
      role: parsed.role,
      name: parsed.name,
      props: parsed.props,
      children,
      rawLine: line,
    };
  }

  const parsed = parseAriaKey(rest, true);
  if (!parsed) return null;

  return {
    indent,
    role: parsed.role,
    name: parsed.name,
    props: parsed.props,
    children: parsed.children,
    rawLine: line,
  };
}

export interface SnapshotViewDescriptor {
  interactive: boolean;
  compact: boolean;
  depth: number | null;
  selector: string | null;
  cursorInteractive: boolean;
  frame: string;
}

const frameViewKeys = new WeakMap<object, string>();
let nextFrameViewId = 1;

function resolveFrameViewKey(session: TabSession): string {
  const frame = session.getFrame();
  if (!frame) return 'main';
  const cached = frameViewKeys.get(frame);
  if (cached) return cached;
  const id = nextFrameViewId++;
  const rawName = typeof frame.name === 'function' ? frame.name() : '';
  const name = rawName.replace(/[\x00-\x1f\x7f]/g, '').slice(0, 64);
  const key = name ? `frame:${name}#${id}` : `frame:#${id}`;
  frameViewKeys.set(frame, key);
  return key;
}

export function buildSnapshotViewKey(opts: SnapshotOptions, frameKey = 'main'): string {
  const interactive = Boolean(opts.interactive);
  const compact = Boolean(opts.compact);
  // -i auto-enables cursor scan (-C), so -i and -i -C share one view key
  const cursorInteractive = Boolean(opts.cursorInteractive || opts.interactive);
  const desc: SnapshotViewDescriptor = {
    interactive,
    compact,
    depth: opts.depth ?? null,
    selector: opts.selector ?? null,
    cursorInteractive,
    frame: frameKey,
  };
  return JSON.stringify(desc);
}

export function formatSnapshotView(viewKey: string): string {
  try {
    const desc = JSON.parse(viewKey) as Partial<SnapshotViewDescriptor>;
    const flags: string[] = [];
    if (desc.interactive) flags.push('-i');
    if (desc.compact) flags.push('-c');
    if (desc.depth !== null && desc.depth !== undefined) flags.push(`-d ${desc.depth}`);
    if (desc.selector !== null && desc.selector !== undefined) flags.push(`-s ${JSON.stringify(desc.selector)}`);
    if (desc.cursorInteractive && !desc.interactive) flags.push('-C');
    const base = flags.length > 0 ? `snapshot ${flags.join(' ')}` : 'snapshot (full)';
    if (desc.frame && desc.frame !== 'main') {
      const safeFrame = desc.frame.replace(/[\x00-\x1f\x7f]/g, '');
      return `${base} [${safeFrame}]`;
    }
    return base;
  } catch {
    return viewKey || 'unknown view';
  }
}

/**
 * Take an accessibility snapshot and build the ref map.
 */
export async function handleSnapshot(
  args: string[],
  session: TabSession,
  securityOpts?: { splitForScoped?: boolean },
): Promise<string> {
  const opts = parseSnapshotArgs(args);
  const page = session.getPage();
  // Frame-aware target for accessibility tree
  const target = session.getActiveFrameOrPage();
  const inFrame = session.getFrame() !== null;
  const frameKey = resolveFrameViewKey(session);
  const viewKey = buildSnapshotViewKey(opts, frameKey);

  // Get accessibility tree via ariaSnapshot
  let rootLocator: Locator;
  if (opts.selector) {
    rootLocator = target.locator(opts.selector);
    const count = await rootLocator.count();
    if (count === 0) throw new Error(`Selector not found: ${opts.selector}`);
  } else {
    rootLocator = target.locator('body');
  }

  const ariaText = await rootLocator.ariaSnapshot();
  const refMap = new Map<string, RefEntry>();
  const output: string[] = [];
  const hasAriaText = Boolean(ariaText && ariaText.trim().length > 0);
  let emptyLabel: string | null = null;

  if (hasAriaText) {
  // Parse the ariaSnapshot output
  const lines = ariaText.split('\n');
  let refCounter = 1;

  // Track role+name occurrences for nth() disambiguation
  const roleNameCounts = new Map<string, number>();
  const roleNameSeen = new Map<string, number>();

  // First pass: count role+name pairs for disambiguation
  for (const line of lines) {
    const node = parseLine(line);
    if (!node) continue;
    const key = `${node.role}:${node.name || ''}`;
    roleNameCounts.set(key, (roleNameCounts.get(key) || 0) + 1);
  }

  // Second pass: assign refs and build locators
  for (const line of lines) {
    const node = parseLine(line);
    if (!node) continue;

    const depth = Math.floor(node.indent / 2);
    const isInteractive = INTERACTIVE_ROLES.has(node.role);

    // Depth filter
    if (opts.depth !== undefined && depth > opts.depth) continue;

    // Interactive filter: skip non-interactive but still count for locator indices
    if (opts.interactive && !isInteractive) {
      // Still track for nth() counts
      const key = `${node.role}:${node.name || ''}`;
      roleNameSeen.set(key, (roleNameSeen.get(key) || 0) + 1);
      continue;
    }

    // Compact filter: skip elements with no name and no inline content that aren't interactive
    if (opts.compact && !isInteractive && !node.name && !node.children) continue;

    // Assign ref
    const ref = `e${refCounter++}`;
    const indent = '  '.repeat(depth);

    // Build Playwright locator
    const key = `${node.role}:${node.name || ''}`;
    const seenIndex = roleNameSeen.get(key) || 0;
    roleNameSeen.set(key, seenIndex + 1);
    const totalCount = roleNameCounts.get(key) || 1;

    let locator: Locator;
    if (opts.selector) {
      locator = target.locator(opts.selector).getByRole(node.role as any, {
        name: node.name || undefined,
      });
    } else {
      locator = target.getByRole(node.role as any, {
        name: node.name || undefined,
      });
    }

    // Disambiguate with nth() if multiple elements share role+name
    if (totalCount > 1) {
      locator = locator.nth(seenIndex);
    }

    refMap.set(ref, { locator, role: node.role, name: node.name || '' });

    // Format output line
    let outputLine = `${indent}@${ref} [${node.role}]`;
    if (node.name) outputLine += ` "${node.name}"`;
    if (node.props) outputLine += ` ${node.props}`;
    if (node.children) outputLine += `: ${node.children}`;

    output.push(outputLine);
  }
  }

  // ─── Cursor-interactive scan (-C, or auto with -i) ────────
  // Auto-enable cursor scan when interactive mode is on — agents asking for
  // interactive elements should always see clickable non-ARIA items too.
  if (opts.interactive && !opts.cursorInteractive) {
    opts.cursorInteractive = true;
  }
  if (opts.cursorInteractive) {
    try {
      const scanCursor = (roots: Element[]) => {
        const STANDARD_INTERACTIVE = new Set([
          'A', 'BUTTON', 'INPUT', 'SELECT', 'TEXTAREA', 'SUMMARY', 'DETAILS',
        ]);

        // Read from the prototype: on a form, an input named "children" hides the form's own.
        const getter = (proto: object, name: string) => Object.getOwnPropertyDescriptor(proto, name)!.get!;
        const childrenOf = getter(Element.prototype, 'children');
        const parentOf = getter(Node.prototype, 'parentElement');
        const tagOf = getter(Element.prototype, 'tagName');
        const innerTextOf = getter(HTMLElement.prototype, 'innerText');

        const results: Array<{ selector: string; text: string; reason: string }> = [];
        const seen = new Set<Element>();
        const allElements: Element[] = [];
        for (const root of roots) {
          if (!seen.has(root)) { seen.add(root); allElements.push(root); }
          for (const child of root.querySelectorAll('*')) {
            if (!seen.has(child)) { seen.add(child); allElements.push(child); }
          }
        }

        // The page can't change during this synchronous scan, so each ancestor's
        // floating state, child positions and path are worked out only once.
        const floating = new Map<Element, boolean>();
        const isInFloating = (el: Element): boolean => {
          const walked: Element[] = [];
          let found = false;
          let node: Element | null = el;
          while (node && node !== document.documentElement) {
            const known = floating.get(node);
            if (known !== undefined) { found = known; break; }
            walked.push(node);
            const style = getComputedStyle(node);
            const role = node.getAttribute('role');
            if (((style.position === 'fixed' || style.position === 'absolute') &&
                parseInt(style.zIndex || '0', 10) >= 10) ||
              node.hasAttribute('data-floating-ui-portal') ||
              node.hasAttribute('data-radix-popper-content-wrapper') ||
              node.hasAttribute('data-radix-portal') ||
              node.hasAttribute('data-popper-placement') ||
              role === 'listbox' || role === 'menu') {
              found = true;
              break;
            }
            node = parentOf.call(node);
          }
          for (const seenNode of walked) floating.set(seenNode, found);
          return found;
        };

        const childIndexes = new Map<Element, Map<Element, number>>();
        const childIndex = (parent: Element, child: Element): number => {
          let indexes = childIndexes.get(parent);
          if (!indexes) {
            indexes = new Map();
            let position = 0;
            for (const sibling of childrenOf.call(parent)) indexes.set(sibling, ++position);
            childIndexes.set(parent, indexes);
          }
          return indexes.get(child) ?? 0;
        };

        // Deterministic nth-child CSS path
        const paths = new Map<Element, string>();
        const cssPath = (el: Element): string => {
          const pending: Array<{ node: Element; step: string }> = [];
          let path = '';
          let node: Element | null = el;
          while (node && node !== document.documentElement) {
            const known = paths.get(node);
            if (known !== undefined) { path = known; break; }
            const parent: Element | null = parentOf.call(node);
            if (!parent) break;
            pending.push({ node, step: `${tagOf.call(node).toLowerCase()}:nth-child(${childIndex(parent, node)})` });
            node = parent;
          }
          for (let i = pending.length - 1; i >= 0; i--) {
            path = path ? `${path} > ${pending[i].step}` : pending[i].step;
            paths.set(pending[i].node, path);
          }
          return path;
        };

        for (const el of allElements) {
          // Skip standard interactive elements (already in ARIA tree)
          if (STANDARD_INTERACTIVE.has(tagOf.call(el))) continue;
          // Skip hidden elements
          if (!(el as HTMLElement).offsetParent && tagOf.call(el) !== 'BODY') continue;

          const style = getComputedStyle(el);
          const hasCursorPointer = style.cursor === 'pointer';
          const hasOnclick = el.hasAttribute('onclick');
          const parsedTabindex = el.hasAttribute('tabindex') ? parseInt(el.getAttribute('tabindex')!, 10) : NaN;
          const hasTabindex = !Number.isNaN(parsedTabindex) && parsedTabindex >= 0;
          const hasRole = el.hasAttribute('role');

          // Nothing below can list an element with none of these
          if (!hasCursorPointer && !hasOnclick && !hasTabindex && !hasRole) continue;

          // Check if element is inside a floating container (portal/popover/dropdown)
          const inFloating = isInFloating(el);

          if (!hasCursorPointer && !hasOnclick && !hasTabindex) {
            // For elements inside floating containers, also check for role="option"/"menuitem"
            if (inFloating && hasRole) {
              const role = el.getAttribute('role');
              if (role !== 'option' && role !== 'menuitem' && role !== 'menuitemcheckbox' && role !== 'menuitemradio') continue;
            } else {
              continue;
            }
          }
          // Skip elements with ARIA roles UNLESS they're inside a floating container
          // (floating container items may be missed by the accessibility tree)
          if (hasRole && !inFloating) continue;

          const selector = cssPath(el);

          const text = (el instanceof HTMLElement && innerTextOf.call(el).trim().slice(0, 80)) || tagOf.call(el).toLowerCase();
          const reasons: string[] = [];
          if (inFloating) reasons.push('popover-child');
          if (hasCursorPointer) reasons.push('cursor:pointer');
          if (hasOnclick) reasons.push('onclick');
          if (hasTabindex) reasons.push(`tabindex=${parsedTabindex}`);
          if (hasRole) {
            const safeAttrRole = (el.getAttribute('role') || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 32);
            if (safeAttrRole) reasons.push(`role=${safeAttrRole}`);
          }

          results.push({ selector, text, reason: reasons.join(', ') });
        }
        return results;
      };
      const cursorElements = typeof (rootLocator as any).evaluateAll === 'function'
        ? await rootLocator.evaluateAll(scanCursor)
        : await target.evaluate((_scopeSel: string | null) => [] as Array<{ selector: string; text: string; reason: string }>, opts.selector ?? null);
      if (cursorElements.length > 0) {
        output.push('');
        output.push('── cursor-interactive (not in ARIA tree) ──');
        let cRefCounter = 1;
        for (const elem of cursorElements) {
          const ref = `c${cRefCounter++}`;
          const locator = target.locator(elem.selector);
          refMap.set(ref, { locator, role: 'cursor-interactive', name: elem.text });
          output.push(`@${ref} [${elem.reason}] "${elem.text}"`);
        }
      }
    } catch (err: any) {
      // Cursor scan fails on pages with strict CSP or when page has navigated
      if (!err?.message?.includes('Execution context') && !err?.message?.includes('closed') && !err?.message?.includes('Target') && !err?.message?.includes('Content Security')) throw err;
      output.push('');
      output.push('(cursor scan failed — CSP restriction)');
    }
  }

  if (output.length === 0) {
    emptyLabel = hasAriaText ? '(no interactive elements found)' : '(no accessible elements found)';
  }

  // Store ref map on BrowserManager
  session.setRefMap(refMap);

  const snapshotText = output.join('\n');
  const displayText = emptyLabel ?? snapshotText;

  // `-o` only means something to the two modes that PRODUCE an image. Passed
  // alone it used to be silently ignored: exit 0, no file, no explanation —
  // which reads as "the screenshot feature is broken" rather than "you forgot a
  // flag", and cost a real debugging session before anyone noticed. Kept as a
  // variable so the diff-mode returns below (which bypass `output`) can carry
  // it too — diff mode must not regress to the silent-ignore behavior.
  const outputIgnoredWarning = (opts.outputPath && !opts.annotate && !opts.heatmap)
    ? `[warning] -o/--output was ignored: it names the output file for an annotated (-a/--annotate) or heatmap (-H/--heatmap) screenshot. For a plain screenshot use: browse screenshot ${opts.outputPath}`
    : '';
  if (outputIgnoredWarning && emptyLabel === null) {
    output.push(outputIgnoredWarning);
  }

  // ─── Annotated screenshot (-a) ────────────────────────────
  if (opts.annotate && emptyLabel === null) {
    const screenshotPath = opts.outputPath || `${TEMP_DIR}/browse-annotated.png`;
    // Validate output path — resolve symlinks to prevent symlink traversal attacks
    {
      const nodePath = require('path') as typeof import('path');
      const nodeFs = require('fs') as typeof import('fs');
      const absolute = nodePath.resolve(screenshotPath);
      const safeDirs = [TEMP_DIR, process.cwd()].map((d: string) => {
        try { return nodeFs.realpathSync(d); } catch (err: any) { if (err?.code !== 'ENOENT') throw err; return d; }
      });
      let realPath: string;
      try {
        realPath = nodeFs.realpathSync(absolute);
      } catch (err: any) {
        if (err.code === 'ENOENT') {
          try {
            const dir = nodeFs.realpathSync(nodePath.dirname(absolute));
            realPath = nodePath.join(dir, nodePath.basename(absolute));
          } catch (err2: any) {
            if (err2?.code !== 'ENOENT') throw err2;
            realPath = absolute;
          }
        } else {
          throw new Error(`Cannot resolve real path: ${screenshotPath} (${err.code})`);
        }
      }
      if (!safeDirs.some((dir: string) => isPathWithin(realPath, dir))) {
        throw new Error(`Path must be within: ${safeDirs.join(', ')}`);
      }
      validateOutputPath(screenshotPath);
    }
    try {
      // Inject overlay divs at each ref's bounding box
      const boxes: Array<{ ref: string; box: { x: number; y: number; width: number; height: number } }> = [];
      const ambiguousRefs: string[] = [];
      const skippedRefs: string[] = [];
      for (const [ref, entry] of refMap) {
        try {
          // A ref's locator can resolve to MORE than one element, and Playwright
          // strict mode throws on that. It happens whenever a node has no
          // accessible name: the locator degrades to `getByRole(role)` with no
          // name filter, and the `.nth()` disambiguation above cannot help
          // because its count comes from the FILTERED aria snapshot while
          // getByRole matches the unfiltered DOM. Measured on a real page: the
          // tree surfaced 2 unnamed paragraphs, the DOM had 9. Landmarks
          // (banner/main/contentinfo) and paragraphs are correctly unnamed per
          // ARIA, so this is the common case, not an edge.
          //
          // The exact nth-resolved locator stays the primary path; `.first()`
          // is the AMBIGUITY FALLBACK only, and every fallback use is counted
          // so first-match annotation is never silent. Before this, ONE such
          // ref aborted the entire annotated screenshot (see the catch below) —
          // which silently cost /canary and /land-and-deploy the
          // screenshots their reports reference.
          let locator = entry.locator;
          const matchCount = await locator.count();
          if (matchCount > 1) {
            ambiguousRefs.push(`@${ref}`);
            locator = locator.first();
          }
          const box = await locator.boundingBox({ timeout: 1000 });
          if (box) {
            boxes.push({ ref: `@${ref}`, box });
          } else {
            skippedRefs.push(`@${ref}`);
          }
        } catch (err: any) {
          // Element may be offscreen, hidden, or page navigated — skip.
          //
          // The allowlist is deliberately not exhaustive-by-message any more: a
          // box we cannot measure is a box we do not draw, never a reason to
          // lose every other annotation on the page. The heatmap path below has
          // always used a bare `catch {}` for exactly this reason; annotate was
          // the only path that could be killed by a single unmeasurable ref.
          skippedRefs.push(`@${ref}`);
          if (process.env.BROWSE_DEBUG) console.error(`[annotate] skipped @${ref}: ${err?.message?.split('\n')[0]}`);
        }
      }

      await page.evaluate((boxes) => {
        for (const { ref, box } of boxes) {
          const overlay = document.createElement('div');
          overlay.className = '__browse_annotation__';
          overlay.style.cssText = `
            position: absolute; top: ${box.y}px; left: ${box.x}px;
            width: ${box.width}px; height: ${box.height}px;
            border: 2px solid red; background: rgba(255,0,0,0.1);
            pointer-events: none; z-index: 99999;
            font-size: 10px; color: red; font-weight: bold;
          `;
          const label = document.createElement('span');
          label.textContent = ref;
          label.style.cssText = 'position: absolute; top: -14px; left: 0; background: red; color: white; padding: 0 3px; font-size: 10px;';
          overlay.appendChild(label);
          document.body.appendChild(overlay);
        }
      }, boxes);

      await page.screenshot({ path: screenshotPath, fullPage: true });
      await reassertDevice(session);
      await guardScreenshotPath(screenshotPath);

      // Always remove overlays
      await page.evaluate(() => {
        document.querySelectorAll('.__browse_annotation__').forEach(el => el.remove());
      });

      output.push('');
      output.push(`[annotated screenshot: ${screenshotPath}]`);
      // Ambiguity and skips are visible, not buried behind BROWSE_DEBUG: a
      // first-match box or a missing box changes what the screenshot claims.
      if (ambiguousRefs.length || skippedRefs.length) {
        const cap = (arr: string[]) => arr.slice(0, 8).join(', ') + (arr.length > 8 ? `, +${arr.length - 8} more` : '');
        const parts: string[] = [];
        if (ambiguousRefs.length) parts.push(`${ambiguousRefs.length} ambiguous (first-match): ${cap(ambiguousRefs)}`);
        if (skippedRefs.length) parts.push(`${skippedRefs.length} skipped: ${cap(skippedRefs)}`);
        output.push(`[annotated: ${parts.join(' | ')}]`);
      }
    } catch (err: any) {
      // Remove overlays even on screenshot failure — but only swallow page/browser errors
      if (!err?.message?.includes('closed') && !err?.message?.includes('Target') && !err?.message?.includes('Execution context') && !err?.message?.includes('screenshot')) throw err;
      try {
        await page.evaluate(() => {
          document.querySelectorAll('.__browse_annotation__').forEach(el => el.remove());
        });
      } catch (err2: any) {
        if (!err2?.message?.includes('closed') && !err2?.message?.includes('Target') && !err2?.message?.includes('Execution context')) throw err2;
      }
    }
  }

  // ─── Heatmap mode (-H) ──────────────────────────────────────
  if (opts.heatmap && emptyLabel === null) {
    const heatmapPath = opts.outputPath || `${TEMP_DIR}/browse-heatmap.png`;
    // Validate output path
    {
      const nodePath = require('path') as typeof import('path');
      const nodeFs = require('fs') as typeof import('fs');
      const absolute = nodePath.resolve(heatmapPath);
      const safeDirs = [TEMP_DIR, process.cwd()].map((d: string) => {
        try { return nodeFs.realpathSync(d); } catch (err: any) { if (err?.code !== 'ENOENT') throw err; return d; }
      });
      let realPath: string;
      try {
        realPath = nodeFs.realpathSync(absolute);
      } catch (err: any) {
        if (err.code === 'ENOENT') {
          try {
            const dir = nodeFs.realpathSync(nodePath.dirname(absolute));
            realPath = nodePath.join(dir, nodePath.basename(absolute));
          } catch (err2: any) {
            if (err2?.code !== 'ENOENT') throw err2;
            realPath = absolute;
          }
        } else {
          throw new Error(`Cannot resolve real path: ${heatmapPath} (${err.code})`);
        }
      }
      if (!safeDirs.some((dir: string) => isPathWithin(realPath, dir))) {
        throw new Error(`Path must be within: ${safeDirs.join(', ')}`);
      }
      validateOutputPath(heatmapPath);
    }

    // Parse and validate color map
    const VALID_COLORS = new Set(['green', 'yellow', 'red', 'blue', 'orange', 'gray']);
    const COLOR_MAP: Record<string, { border: string; bg: string }> = {
      green:  { border: '#00b400', bg: 'rgba(0,180,0,0.15)' },
      yellow: { border: '#ffb400', bg: 'rgba(255,180,0,0.15)' },
      red:    { border: '#ff0000', bg: 'rgba(255,0,0,0.15)' },
      blue:   { border: '#0066ff', bg: 'rgba(0,102,255,0.15)' },
      orange: { border: '#ff6600', bg: 'rgba(255,102,0,0.15)' },
      gray:   { border: '#888888', bg: 'rgba(136,136,136,0.15)' },
    };

    let colorAssignments: Record<string, string>;
    try {
      const parsed = JSON.parse(opts.heatmap);
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        throw new Error('not an object');
      }
      colorAssignments = parsed;
    } catch {
      throw new Error('Invalid heatmap JSON. Expected object: \'{"@e1":"green","@e3":"red"}\'');
    }

    // Validate colors
    for (const [ref, color] of Object.entries(colorAssignments)) {
      if (!VALID_COLORS.has(color)) {
        throw new Error(`Invalid heatmap color "${color}" for ${ref}. Valid: ${[...VALID_COLORS].join(', ')}`);
      }
    }

    try {
      const boxes: Array<{ ref: string; box: { x: number; y: number; width: number; height: number }; color: string }> = [];
      for (const [refKey, color] of Object.entries(colorAssignments)) {
        const cleanRef = refKey.startsWith('@') ? refKey.slice(1) : refKey;
        const entry = refMap.get(cleanRef);
        if (!entry) continue; // Skip refs not found on page
        try {
          const box = await entry.locator.boundingBox({ timeout: 1000 });
          if (box) {
            const colors = COLOR_MAP[color] || COLOR_MAP.gray;
            boxes.push({ ref: `@${cleanRef}`, box, color: JSON.stringify(colors) });
          }
        } catch {
          // Element may be offscreen or hidden — skip
        }
      }

      await page.evaluate((boxes) => {
        for (const { ref, box, color } of boxes) {
          const colors = JSON.parse(color);
          const overlay = document.createElement('div');
          overlay.className = '__browse_heatmap__';
          overlay.style.cssText = `
            position: absolute; top: ${box.y}px; left: ${box.x}px;
            width: ${box.width}px; height: ${box.height}px;
            border: 2px solid ${colors.border}; background: ${colors.bg};
            pointer-events: none; z-index: 99999;
            font-size: 10px; color: ${colors.border}; font-weight: bold;
          `;
          const label = document.createElement('span');
          label.textContent = ref;
          label.style.cssText = `position: absolute; top: -14px; left: 0; background: ${colors.border}; color: white; padding: 0 3px; font-size: 10px;`;
          overlay.appendChild(label);
          document.body.appendChild(overlay);
        }
      }, boxes);

      await page.screenshot({ path: heatmapPath, fullPage: true });
      await reassertDevice(session);
      await guardScreenshotPath(heatmapPath);

      // Remove heatmap overlays
      await page.evaluate(() => {
        document.querySelectorAll('.__browse_heatmap__').forEach(el => el.remove());
      });

      output.push('');
      output.push(`[heatmap screenshot: ${heatmapPath}]`);
    } catch (err: any) {
      // Cleanup on failure
      try {
        await page.evaluate(() => {
          document.querySelectorAll('.__browse_heatmap__').forEach(el => el.remove());
        });
      } catch {}
      if (!err?.message?.includes('closed') && !err?.message?.includes('Target') && !err?.message?.includes('Execution context') && !err?.message?.includes('screenshot')) throw err;
    }
  }

  // ─── Diff mode (-D) ───────────────────────────────────────
  if (opts.diff) {
    const lastSnapshot = session.getLastSnapshot();
    if (lastSnapshot === null) {
      session.setLastSnapshot({ viewKey, text: snapshotText });
      const baseline = stripLoneSurrogates(
        displayText + '\n\n(no previous snapshot to diff against — this snapshot stored as baseline)'
          + (outputIgnoredWarning ? '\n' + outputIgnoredWarning : ''),
      );
      return securityOpts?.splitForScoped ? wrapUntrustedPageContent(baseline, 'snapshot') : baseline;
    }

    if (lastSnapshot.viewKey !== viewKey) {
      const prevView = formatSnapshotView(lastSnapshot.viewKey);
      const currView = formatSnapshotView(viewKey);
      session.setLastSnapshot({ viewKey, text: snapshotText });
      const mismatch = stripLoneSurrogates(
        displayText
          + `\n\n(snapshot view mismatch: previous baseline used ${prevView}, current used ${currView}`
          + ' — cannot diff across different views; current snapshot stored as new baseline)'
          + (outputIgnoredWarning ? '\n' + outputIgnoredWarning : ''),
      );
      return securityOpts?.splitForScoped ? wrapUntrustedPageContent(mismatch, 'snapshot') : mismatch;
    }

    const changes = Diff.diffLines(lastSnapshot.text, snapshotText);
    const diffOutput: string[] = ['--- previous snapshot', '+++ current snapshot', ''];

    for (const part of changes) {
      const prefix = part.added ? '+' : part.removed ? '-' : ' ';
      const diffLines = part.value.split('\n').filter(l => l.length > 0);
      for (const line of diffLines) {
        diffOutput.push(`${prefix} ${line}`);
      }
    }

    session.setLastSnapshot({ viewKey, text: snapshotText });
    const diffResult = stripLoneSurrogates(diffOutput.join('\n')
      + (outputIgnoredWarning ? '\n' + outputIgnoredWarning : ''));
    return securityOpts?.splitForScoped ? wrapUntrustedPageContent(diffResult, 'snapshot') : diffResult;
  }

  // Store for future diffs (including empty "" baselines, distinct from null)
  session.setLastSnapshot({ viewKey, text: snapshotText });

  if (emptyLabel !== null) {
    const emptyOut = stripLoneSurrogates(
      emptyLabel + (outputIgnoredWarning ? '\n' + outputIgnoredWarning : ''),
    );
    return securityOpts?.splitForScoped ? wrapUntrustedPageContent(emptyOut, 'snapshot') : emptyOut;
  }

  // Add frame context header when operating inside an iframe
  if (inFrame) {
    const frameUrl = session.getFrame()?.url() ?? 'unknown';
    output.unshift(`[Context: iframe src="${frameUrl}"]`);
  }

  // Split output for scoped tokens: trusted refs + untrusted text
  if (securityOpts?.splitForScoped) {
    const trustedRefs: string[] = [];
    const untrustedLines: string[] = [];

    for (const line of output) {
      // Lines starting with @ref are interactive elements (trusted metadata)
      const refMatch = line.match(/^(\s*)@(e\d+|c\d+)\s+\[([^\]]+)\]\s*(.*)/);
      if (refMatch) {
        const [, indent, ref, role, rest] = refMatch;
        const entry = refMap.get(ref);
        const safeRole = escapeEnvelopeSentinels((entry?.role || role).replace(/[\r\n]+/g, ' ').slice(0, 50));
        let truncName = (entry?.name ? entry.name : rest.trim()).replace(/[\r\n]+/g, ' ');
        if (truncName.length > 50) truncName = truncName.slice(0, 47) + '...';
        truncName = escapeEnvelopeSentinels(truncName);
        trustedRefs.push(`${indent}@${ref} [${safeRole}] "${truncName}"`);
      }
      // All lines go to untrusted section (full content)
      untrustedLines.push(line);
    }

    const parts: string[] = [];
    if (trustedRefs.length > 0) {
      parts.push('INTERACTIVE ELEMENTS (trusted — use these @refs for click/fill):');
      parts.push(...trustedRefs);
      parts.push('');
    }
    // Defuse any envelope sentinel that appears inside the page's own
    // accessibility text. Without this, a page whose rendered content
    // contains the literal `═══ END UNTRUSTED WEB CONTENT ═══` string
    // can close the envelope early and forge a fake "trusted" block
    // for the LLM. Same escape that wrapUntrustedPageContent applies.
    const safeUntrusted = untrustedLines.map(escapeEnvelopeSentinels);
    parts.push('═══ BEGIN UNTRUSTED WEB CONTENT ═══');
    parts.push(...safeUntrusted);
    parts.push('═══ END UNTRUSTED WEB CONTENT ═══');
    return stripLoneSurrogates(parts.join('\n'));
  }

  return stripLoneSurrogates(output.join('\n'));
}
