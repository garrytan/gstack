/**
 * gstack-post: the one write path for PR and issue text (B4).
 *
 * Every value reaches `gh`/`glab` as its own argv element in `--flag=<value>`
 * form, or on stdin, never through a shell string. The text comes from files
 * the agent wrote with its file tool; the helper reads each file once, scans
 * those exact bytes with the shared redaction engine, and sends the same bytes.
 *
 * `pr-body` merges by `## ` section into the PR's current body (read through
 * the same runner): a section in the file replaces the same-titled one, the
 * ship-receipt block is a section of its own, sections the file does not
 * rewrite are kept, new ones are appended, and a file with a receipt above
 * its first `## ` section replaces the text between the receipt and the
 * first heading while the opening text above the receipt is kept;
 * the Agent notes section (lib/agent-notes.ts) is one section that always
 * stays last; `--replace` overwrites instead. Folds in the current body merge by
 * their summary, and every body is folded before it is sent (lib/pr-body-shape.ts:
 * three visible lines, every `## ` section collapsed), then checked; `fold`
 * prints the folded body and posts nothing.
 * `pr-title` and `pr-create` first check the title against the repository's
 * plain-title policy (lib/plain-title.ts). Wording findings in a title or body
 * are printed as warnings and never stop a post: only the scan below does.
 * The scan runs on the merged bytes, which are the bytes sent.
 *
 * Exit codes: 0 posted; 1 HIGH finding, a raw security finding fingerprint (GST-3076) or oversize input refused;
 * 2 MEDIUM findings need confirmation, printed as `RULE:` lines plus a
 * `TOKEN:` that binds the bytes, destination, operation and findings;
 * 3 `gh`/`glab` failed; 4 the plain-title policy file is invalid, so nothing
 * was checked; 64 usage or invalid input. Nothing is posted on any
 * non-zero exit. bin/gstack-post is the CLI; tests drive `runPost` with a fake
 * runner so the logic is covered on every platform.
 */
import { createHash } from "crypto";
import { scan, type Finding, type RepoVisibility } from "./redact-engine";
import { CI_RUN_WORD_BEFORE } from "./redact-patterns";
import { isLabSession } from "./lab-provenance";
import { agentNotesLines, splitAgentNotes, withAgentNotes } from "./agent-notes";
import { checkTitle, loadPlainTitlePolicy, PLAIN_TITLE_POLICY_PATH, type PlainTitlePolicy } from "./plain-title";
import { bodyFindingLine, checkBodyShape, foldSections, headingLines, keepFor, unfoldSections } from "./pr-body-shape";
import { isManagedReceiptFooterLine, removeReceiptFooter } from "./pr-receipt-footer";
import { RECEIPT_FENCE, RUNS_FENCE, RUNS_RE, extractReceipt, placeReceipt, readRun, receiptRun, receiptSource, renderReceiptBlock, runsLines, validateReceipt } from "./ship-receipt";
import { isNotReviewed, isUnsettledRun } from "./not-reviewed";
import { placeRunEntry } from "./pr-review-history";
import type { ShipReceipt } from "./headless-artifacts";
import { canonicalRemote } from "./remote-identity";
import { parseChangelog } from "./changelog-check";
import { versionWidth } from "./version-source";
import { securityFingerprints } from "./security-findings";
import { approvalsGrantStopSpans } from "./approval-record";
import { guardVorfluxComment } from "./vorflux-guard";

export const OPS = ["pr-comment", "issue-comment", "reply", "pr-title", "pr-body", "pr-create", "issue-create", "fold"] as const;
export type Op = (typeof OPS)[number];
export type HostKind = "github" | "gitlab";

export interface RunResult { status: number; stdout: string; stderr: string }
export interface PostEnv {
  /** Runs `cmd` with an argv array (no shell). `input` goes to stdin. */
  run(cmd: string, args: string[], input?: string): RunResult;
  readFile(path: string): string;
  out(text: string): void;
  err(text: string): void;
  /** On Capy (GSTACK_CAPY=1): write the checked parts for the host's PR tool and return its HOST_PUBLISH: line; gh is never called to write (GST-3183). */
  hostPublish?(op: Op, target: string | undefined, parts: Array<[Part, string]>, dest: HostDest): string;
  /** GH_REPO: gh's PR and issue commands write there, but gh repo view ignores it, so the destination read names it. */
  ghRepo?: string;
  /** Host environment passed by the CLI for host-specific write guards (e.g. GSTACK_HOST=vorflux). */
  hostEnv?: NodeJS.ProcessEnv;
}

/** Where the gh write would have gone, so the host's PR tool can send the hand-off to the same place. */
export interface HostDest { repo: string; host: string; to?: string; base?: string; head?: string; draft: boolean }

export const EXIT = { posted: 0, refused: 1, confirm: 2, cliFailed: 3, policyInvalid: 4, usage: 64 } as const;

export const USAGE = `usage: gstack-post <op> [<target>] [options]

  gstack-post pr-comment    <pr>    --body-file F [--attribute "<model> on behalf of <login>"]
  gstack-post issue-comment <issue> --body-file F [--attribute ...]
  gstack-post reply         <pr>    --to <review-comment-id> --body-file F [--attribute ...]   (GitHub only)
  gstack-post pr-title      <pr>    --title-file F
  gstack-post pr-body       <pr>    --body-file F [--replace]
  gstack-post pr-create --base <branch> [--head <branch>] [--draft] --title-file F --body-file F
  gstack-post issue-create  --title-file F --body-file F
  gstack-post fold          --body-file F   (prints the folded body, or refuses one with a secret; posts nothing)

  <pr>/<issue> is a number or a URL of this repository on the same host.
  Options: --host github|gitlab (default: detected from the origin remote)
           --repo-visibility public|private|unknown (default: config, then gh/glab)
           --confirm <token>   post bytes whose MEDIUM findings the user confirmed
           --replace           pr-body: overwrite the whole body instead of merging it by
                               ## section into the current one (the default keeps every
                               section the file does not rewrite, the ship receipt included)
           --attribute <text>  comments only; opens the comment with a "> [!NOTE]"
                               callout naming who wrote it (one line, off by default)

  Write the text files with your file-write tool; never put the text in a
  shell command. The helper scans the exact bytes it sends.
  pr-title and pr-create check the title against ${PLAIN_TITLE_POLICY_PATH}
  (gstack-plain-title) first; a repository without that file is not checked.
  A title that is not plain words (PLAIN_TITLE: lines) or a body that breaks
  the shape (PLAIN_BODY: lines) is a warning: the text is still posted.

  Exit: 0 posted · 1 HIGH finding or security fingerprint refused · 2 MEDIUM findings need
  confirmation (RULE:/TOKEN: lines on stdout) · 3 gh/glab failed ·
  4 the plain-title policy is invalid; nothing posted · 64 usage
  Every PR body is folded before it is sent: the lines above the first ## stay
  visible (at most 3, docs/writing-prs.md), each ## section becomes a fold except
  one listed in unfolded_headings (or, without a policy, marked
  <!-- gstack-post: keep-unfolded --> on its first line).
`;

interface Request {
  op: Op;
  target?: string;
  to?: string;
  base?: string;
  head?: string;
  draft: boolean;
  replace: boolean;
  titleFile?: string;
  bodyFile?: string;
  host?: HostKind;
  visibility?: RepoVisibility;
  confirm?: string;
  attribute?: string;
}

/** Operations that post a comment, the only ones an attribution callout applies to. */
const COMMENT_OPS: ReadonlySet<Op> = new Set<Op>(["pr-comment", "issue-comment", "reply"]);

/**
 * The opt-in attribution callout (Garry, 2026-10-26: yes, opt-in, off by
 * default): a GitHub alert block that opens an agent-posted comment with who
 * wrote it, so a maintainer reading the thread sees the author before the text.
 * GitLab renders it as a plain blockquote. Applied to comments and replies only,
 * never to a PR body, a title or an issue body.
 */
export function attributionCallout(attribute: string): string {
  return `> [!NOTE]\n> 🤖 **${attribute}**\n\n`;
}

class UsageError extends Error {}

const VALUE_FLAGS = new Set(["--to", "--base", "--head", "--title-file", "--body-file", "--host", "--repo-visibility", "--confirm", "--attribute"]);

function parseArgs(argv: string[]): Request {
  const [op, ...rest] = argv;
  if (!OPS.includes(op as Op)) throw new UsageError(op ? `unknown operation "${op}"` : "missing operation");
  const flags = new Map<string, string>();
  const positional: string[] = [];
  let draft = false;
  let replace = false;
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]!;
    if (a === "--draft") { draft = true; continue; }
    if (a === "--replace") { replace = true; continue; }
    const eq = a.indexOf("=");
    const name = a.startsWith("--") && eq > 0 ? a.slice(0, eq) : a;
    if (VALUE_FLAGS.has(name)) {
      const value = name === a ? rest[++i] : a.slice(eq + 1);
      if (value === undefined || value === "") throw new UsageError(`${name} needs a value`);
      if (flags.has(name)) throw new UsageError(`${name} given twice`);
      flags.set(name, value);
      continue;
    }
    if (a.startsWith("-")) throw new UsageError(`unknown option "${a}"`);
    positional.push(a);
  }
  const host = flags.get("--host");
  if (host !== undefined && host !== "github" && host !== "gitlab") throw new UsageError("--host must be github or gitlab");
  const vis = flags.get("--repo-visibility");
  if (vis !== undefined && !["public", "private", "unknown"].includes(vis)) throw new UsageError("--repo-visibility must be public, private or unknown");
  const req: Request = {
    op: op as Op, draft, replace,
    target: positional[0], to: flags.get("--to"), base: flags.get("--base"), head: flags.get("--head"),
    titleFile: flags.get("--title-file"), bodyFile: flags.get("--body-file"),
    host: host as HostKind | undefined, visibility: vis as RepoVisibility | undefined, confirm: flags.get("--confirm"),
    attribute: flags.get("--attribute")?.trim(),
  };
  if (req.attribute !== undefined) {
    if (!COMMENT_OPS.has(req.op)) throw new UsageError("--attribute applies to pr-comment, issue-comment and reply only");
    if (!req.attribute || /[\r\n\u0000-\u001f]/.test(req.attribute)) throw new UsageError("--attribute needs one line of text, like \"<model> on behalf of <login>\"");
    if (req.attribute.length > 200) throw new UsageError("--attribute must be 200 characters or fewer");
  }
  const creates = req.op === "pr-create" || req.op === "issue-create" || req.op === "fold";
  if (positional.length > (creates ? 0 : 1)) throw new UsageError(`unexpected argument "${positional[creates ? 0 : 1]}"`);
  if (!creates && !req.target) throw new UsageError(`${req.op} needs a target (a number or a URL)`);
  const needsTitle = req.op === "pr-title" || (creates && req.op !== "fold");
  const needsBody = req.op !== "pr-title";
  if (needsTitle !== !!req.titleFile) throw new UsageError(needsTitle ? `${req.op} needs --title-file` : `${req.op} takes no --title-file`);
  if (needsBody !== !!req.bodyFile) throw new UsageError(needsBody ? `${req.op} needs --body-file` : `${req.op} takes no --body-file (use --title-file)`);
  if ((req.op === "reply") !== !!req.to) throw new UsageError(req.op === "reply" ? "reply needs --to <review-comment-id>" : "--to applies to reply only");
  if (req.to !== undefined && !/^[1-9][0-9]*$/.test(req.to)) throw new UsageError("--to must be a numeric comment id");
  if ((req.op === "pr-create") !== !!req.base) throw new UsageError(req.op === "pr-create" ? "pr-create needs --base <branch>" : "--base applies to pr-create only");
  if (req.op !== "pr-create" && (req.head || req.draft)) throw new UsageError("--head and --draft apply to pr-create only");
  if (req.op !== "pr-body" && req.replace) throw new UsageError("--replace applies to pr-body only");
  return req;
}

/** One piece of a PR body: the leading text, a `## ` section, the ship-receipt block, text after a receipt block, the Agent notes section, or a Capy badge that ends the body. */
interface Section { key: string; label: string; text: string }
const NOTES_KEY = "agent-notes";

/**
 * Split a body into its sections, in order. A `## ` line outside a code
 * fence opens a section keyed by its title (trimmed, case-insensitive); the
 * ````gstack-ship-receipt```` block is its own section (lib/ship-receipt.ts
 * extractReceipt reads it); text before the first heading is the leading
 * text, and text after a receipt block before the next heading is kept with
 * a key of its own, so it is never replaced. A fence closes only on a run of
 * its own character at least as long as the opener with nothing after it
 * (CommonMark), so a ``` line inside a ```` block and a ```js line close
 * nothing; a receipt fence that never closes makes the body from that line
 * on one section the merge never matches (`unclosed-receipt`), so it is kept
 * byte for byte instead of being read as a receipt or as replaceable text.
 * A Capy badge (`<!-- capy-badge:start -->` through `<!-- capy-badge:end -->`,
 * both outside a fence) that ends the body after its first receipt or
 * heading, with only blank lines after it, is a piece of its own
 * (`badge:capy-badge`), so it never leaves with the section above it
 * (GST-1227). A badge anywhere else, an unclosed badge marker and every other
 * marker block stay inside the section they sit in. The Agent notes section
 * (its marker line through its closing `</details>`, lib/agent-notes.ts
 * agentNotesLines) is one piece (`agent-notes`) whatever it holds, the
 * receipt block included; text after it is trailing text.
 */
function splitSections(body: string): Section[] {
  const out: Section[] = [];
  const lines = body.split(/(?<=\n)/);
  const notes = agentNotesLines(lines);
  let fence: string | null = null;
  const heads = headingLines(body);
  let badgeAt = -1;
  let inBadge = false;
  let plain = 0;
  const open = (key: string, label: string) => { badgeAt = -1; inBadge = false; out.push({ key, label, text: "" }); };
  const openText = () => out.length === 0 ? open("text:lead", "leading text") : open(`text:${plain++}`, "trailing text");
  const closes = (run: string) => new RegExp(`^ {0,3}${run[0] === "`" ? "`" : "~"}{${run.length},}\\s*$`).test(bare);
  let bare = "";
  for (const [i, line] of lines.entries()) {
    bare = line.replace(/\r?\n$/, "");
    if (notes && i >= notes.marker && i <= notes.close) {
      if (i === notes.marker) { fence = null; open(NOTES_KEY, "Agent notes"); }
      out.at(-1)!.text += line;
      if (i === notes.close) openText();
      continue;
    }
    const fenceOpen: RegExpExecArray | null = fence === null ? /^ {0,3}(`{3,}|~{3,})/.exec(bare) : null;
    const outside = fence === null && !fenceOpen;
    if (outside && notes && i > notes.close && isManagedReceiptFooterLine(bare)) {
      open("footer:pr-receipt-footer", "gstack footer");
      out.at(-1)!.text += line;
      openText();
      continue;
    }
    if (fenceOpen && bare.trim() === "```" + RECEIPT_FENCE) { open("receipt", "ship receipt"); fence = "receipt"; }
    else if (fence === "receipt") { out.at(-1)!.text += line; if (closes("```")) { fence = null; openText(); } continue; }
    else if (fenceOpen) fence = fenceOpen[1]!;
    else if (fence && closes(fence)) fence = null;
    else if (fence === null && heads[i] && /^ {0,3}## /.test(bare)) { const title = bare.replace(/^ {0,3}## /, "").trim(); open(`h2:${title.toLowerCase()}`, title); }
    if (out.length === 0) openText();
    if (outside && /^ {0,3}<!-- capy-badge:start -->/.test(bare)) { badgeAt = out.at(-1)!.text.length; inBadge = true; }
    else if (inBadge && outside && /<!-- capy-badge:end -->/.test(bare)) inBadge = false;
    else if (!inBadge && bare.trim() !== "") badgeAt = -1;
    out.at(-1)!.text += line;
  }
  const last = out.at(-1);
  if (last && badgeAt >= 0 && !inBadge && fence === null && last.key !== "text:lead") {
    out.push({ key: "badge:capy-badge", label: "capy-badge block", text: last.text.slice(badgeAt) });
    last.text = last.text.slice(0, badgeAt);
  }
  if (fence === "receipt") Object.assign(out.at(-1)!, { key: "unclosed-receipt", label: "unclosed receipt fence" });
  return out.filter(s => s.text !== "");
}

/**
 * The body to send for `pr-body` without `--replace`: each section of the
 * file replaces the same-keyed section of the current body in place, current
 * sections the file does not rewrite are kept byte for byte, new `## `
 * sections are appended after them (above a Capy badge that ends the body;
 * a badge only the file brings goes last), new leading text goes first, and a new receipt goes right after the
 * current leading text, or first when there is none (where
 * lib/ship-receipt.ts puts the receipt). Text outside sections
 * matches by role (the file's leading text replaces the leading text; text
 * after a receipt block never replaces an intro), and whitespace-only text in
 * the file is dropped, so reposting the body /ship composes (receipt, blank
 * line, sections) yields the same bytes. A blank
 * line separates the two sides of every seam the merge creates; two kept
 * neighbours keep their bytes. An empty current body yields the file unchanged.
 * A file section whose title the current body holds more than once (an old
 * description pasted under the new one) matches no single section, so the
 * merge refuses instead of replacing one copy and keeping the stale other.
 * A full post (a file with a receipt block above its first `## ` section, as
 * /ship composes it) manages the text under the receipt (GST-412): every
 * non-blank text section after a receipt block and before the current body's
 * first heading is dropped, the file's own text after its receipt takes its
 * place, right after the receipt, and a dropped piece the file brings no text for
 * is listed in `dropped` with its first line (withheld when the redaction scan
 * flags it, since the merged bytes no longer hold it). The current leading text
 * (the opening paragraph and a bot's badge above the first receipt or heading)
 * is kept byte for byte unless the file brings leading text of its own, which
 * replaces it as in any merge (GST-1227). A file whose last piece is an Agent
 * notes section (as /ship composes it since GST-1825) is a full post too: it
 * drops the text under a legacy top receipt the same way, and when its notes
 * carry a receipt the legacy receipt block itself goes (reported as replaced).
 * The Agent notes section, the current one or the file's, always ends the
 * merged body, above a Capy badge that ends it. Any other file (`## `
 * sections with no receipt above them, or no `## ` section) merges as
 * described above, so the text under the receipt is kept too. A receipt the
 * file brings outside an Agent notes section, posted to a body that has one,
 * goes into that section through placeReceipt, so it replaces the receipt
 * there instead of landing beside it while the old one still binds.
 */
export function mergeBodySections(current: string, incoming: string): { body: string; replaced: string[]; kept: string[]; added: string[]; dropped: string[] } {
  const merged = mergeSections(current, incoming);
  return { ...merged, body: keepUnanswered(current, merged.body) };
}

/** Puts back every line of the live body's history that a new receipt does not settle and the merge lost, wherever the receipt sits: a run with an unanswered serious finding, and a line nobody can read, since it can hold one. */
function keepUnanswered(current: string, merged: string): string {
  const isCut = (body: string) => new RegExp(`^\`\`\`${RUNS_FENCE}`, "m").test(receiptSource(body).replace(READER_RUNS_RE, ""));
  if (isCut(current) && !isCut(merged)) throw new UsageError(`the PR's run history (its ${RUNS_FENCE} block) has no closing fence, so posting would drop it with any unanswered finding it holds; nothing was posted. Close the block in the PR body with a line of three backticks, then post again`);
  const receipt = extractReceipt(merged).receipt, live = extractReceipt(current).receipt;
  const linesOf = (body: string) => runsLines(body).map(l => { const run = readRun(l); return run ? JSON.stringify(run) : l; }), shown = new Set(linesOf(merged));
  const due = [...linesOf(receipt ? placeReceipt(current, receipt) : current), ...(!receipt && live && !isNotReviewed(live) ? [JSON.stringify(receiptRun(live))] : [])].filter(l => !shown.has(l));
  const unread = due.filter(l => !readRun(l));
  const body = due.flatMap(l => readRun(l) ?? []).filter(isUnsettledRun).reduce(placeRunEntry, merged);
  if (!unread.length) return body;
  const spot = { head: "0".repeat(40), run: "gstack-unread-lines", mark: "abandoned" as const };
  return placeRunEntry(body, spot).replace(JSON.stringify(spot), () => unread.join("\n"));
}

function mergeSections(current: string, incoming: string): { body: string; replaced: string[]; kept: string[]; added: string[]; dropped: string[] } {
  const now = splitSections(current);
  const next = splitSections(incoming).filter(n => !(n.key.startsWith("text:") && n.text.trim() === ""));
  const lone = next.find(n => n.key === "receipt");
  const intoNotes = lone && now.some(s => s.key === NOTES_KEY) && !next.some(n => n.key === NOTES_KEY) ? extractReceipt(lone.text).receipt : undefined;
  if (!intoNotes) return keepRuns(current, next, mergeSplit(now, next, incoming));
  const after = next[next.indexOf(lone!) + 1];
  const rest = next.filter(n => n !== lone).map(n => n !== after || !n.key.startsWith("text:") ? n : { ...n, key: "text:after-receipt", text: n.text.replace(RUNS_BLOCK_RE, "") });
  const m = mergeSplit(now, rest.filter(n => !(n.key.startsWith("text:") && n.text.trim() === "")), incoming);
  const placed = placeReceipt(m.body, intoNotes);
  const body = next.some(n => n.key === "footer:pr-receipt-footer") ? placed : removeReceiptFooter(placed);
  return { ...m, body, replaced: [...m.replaced, "ship receipt"] };
}

const RUNS_BLOCK_RE = new RegExp("^```" + RUNS_FENCE + "[ \\t]*\\r?\\n[\\s\\S]*?\\r?\\n```[ \\t]*(?:\\r?\\n|$)", "m");

/** Every runs block the history reader (lib/ship-receipt.ts receiptRuns) would recognize, not only one at a line start. */
const READER_RUNS_RE = new RegExp(RUNS_RE.source, "g");

/**
 * A post that brings its own Agent notes section keeps the live body's run history and none of the file's (GST-2706,
 * GST-2707): the merge replaces the notes, so every runs block the file's notes hold is removed, since the history
 * reader takes the first one it finds, and a block placed before the receipt would stand in for the real history. The
 * runs block placeReceipt would write on the live body (earlier runs, started stubs and the replaced receipt) then goes
 * back, once, right after the posted receipt; with no live history there is none, and gstack-ship-receipt history
 * counts the posted receipt alone. Notes with no receipt (a body between a Step 9 stub and the receipt write) end with
 * the live body's runs block, inside the section the history reader reads. A receipt they replace joins it, and one that opened the body moves in with it.
 * The live receipt posted again is no new receipt, so it settles none of the entries.
 */
function keepRuns(current: string, next: Section[], m: ReturnType<typeof mergeSplit>): ReturnType<typeof mergeSplit> {
  const notesAt = (body: string) => splitAgentNotes(body).notes === null ? 0 : splitAgentNotes(body).readable.length;
  if (!next.some(n => n.key === NOTES_KEY)) return m;
  const at = notesAt(m.body), notes = m.body.slice(at).replace(READER_RUNS_RE, ""), own = m.body.slice(0, at) + notes;
  const receipt = extractReceipt(own).receipt, live = extractReceipt(current).receipt;
  const read = receiptSource(current), section = current.slice(notesAt(current));
  const blocks: string[] = ((receipt ? receiptSource(placeReceipt(current, receipt)) : section.includes(read) ? section : `${read}\n${section}`).match(READER_RUNS_RE) ?? []).map(b => b.trim() + "\n");
  if (!receipt && live && !isNotReviewed(live)) {
    const line = JSON.stringify(receiptRun(live));
    blocks[0] = blocks[0]?.replace(/\r?\n```\n$/, () => `\n${line}\n\`\`\`\n`) ?? `\`\`\`${RUNS_FENCE}\n${line}\n\`\`\`\n`;
  }
  const runs = blocks.join("\n");
  if (!runs) return { ...m, body: own };
  const end = next.some(n => n.key === NOTES_KEY && extractReceipt(n.text).found) ? /```gstack-ship-receipt[ \t]*\r?\n[\s\S]*?\r?\n```[ \t]*(?:\r?\n|$)/.exec(notes) : null;
  if (end) return { ...m, body: m.body.slice(0, at) + notes.slice(0, end.index + end[0].length) + "\n" + runs + notes.slice(end.index + end[0].length) };
  const base = receipt ? placeReceipt(own, receipt) : own;
  return { ...m, body: withAgentNotes(base, `${(splitAgentNotes(base).notes ?? "").replace(READER_RUNS_RE, "").trim()}\n\n${runs}`) };
}

function mergeSplit(now: Section[], next: Section[], incoming: string): { body: string; replaced: string[]; kept: string[]; added: string[]; dropped: string[] } {
  const ambiguous = next.filter(n => now.filter(s => s.key === n.key).length > 1).map(n => `"${n.label}"`);
  if (ambiguous.length) throw new UsageError(`the PR's current body holds ${[...new Set(ambiguous)].join(", ")} more than once, so the file's copy matches no single section; nothing was posted. Rerun with --replace and the whole body`);
  const preamble = (list: Section[]) => {
    const end = list.findIndex(s => s.key.startsWith("h2:") || s.key === NOTES_KEY);
    return list.slice(0, end < 0 ? list.length : end).filter(s => s.key.startsWith("text:") && s.key !== "text:lead" && s.text.trim() !== "");
  };
  const firstHeading = next.findIndex(n => n.key.startsWith("h2:"));
  const isNotes = (s: Section | undefined) => s?.key === NOTES_KEY;
  const isFooter = (s: Section | undefined) => s?.key === "footer:pr-receipt-footer";
  const fileNotes = next.filter(n => n.key !== "badge:capy-badge" && !isFooter(n) && n.text.trim() !== "").at(-1);
  const notesPost = isNotes(fileNotes);
  const managed = notesPost || (firstHeading > 0 && next.slice(0, firstHeading).some(n => n.key === "receipt"));
  const movedReceipt = notesPost && extractReceipt(fileNotes!.text).found;
  const touchesReceipt = movedReceipt || notesPost || next.some(n => n.key === "receipt" || n.key === NOTES_KEY);
  const stale = managed ? preamble(now) : [];
  const ours = managed ? preamble(next) : [];
  const paired = new Set<Section>([...stale.slice(0, ours.length), ...ours.slice(0, stale.length)]);
  const used = new Set<Section>(ours);
  const replaced: string[] = [], kept: string[] = [], added: string[] = [], dropped: string[] = [];
  const merged: Section[] = [];
  for (const [i, s] of now.entries()) {
    if (movedReceipt && s.key === "receipt") { replaced.push(s.label); continue; }
    if (movedReceipt && now[i - 1]?.key === "receipt" && s.key.startsWith("text:") && !s.text.trim()) continue;
    if (touchesReceipt && isFooter(s) && !next.some(isFooter)) { dropped.push(s.label); continue; }
    if (touchesReceipt && isFooter(now[i - 1]) && s.key.startsWith("text:") && !s.text.trim()) continue;
    if (stale.includes(s)) {
      const line = s.text.trim().split(/\r?\n/)[0]!;
      if (paired.has(s)) replaced.push(s.label);
      else if (scan(line).findings.length) dropped.push(`${s.label} (first line withheld: the redaction scan flagged it)`);
      else dropped.push(`${s.label} ("${line.length > 60 ? line.slice(0, 59).trimEnd() + "…" : line}")`);
      continue;
    }
    const match = s.key === "unclosed-receipt" ? undefined : next.find(n => !used.has(n) && n.key === s.key);
    if (!match) { if (s.text.trim()) kept.push(s.label); merged.push(s); continue; }
    used.add(match); replaced.push(s.label); merged.push(match);
  }
  const fresh = next.filter(n => !used.has(n));
  for (const n of next) if (fresh.includes(n) || (ours.includes(n) && !paired.has(n))) added.push(n.label);
  const badge = (s: Section) => s.key === "badge:capy-badge";
  const first = fresh.filter(n => !n.key.startsWith("h2:") && !badge(n) && !isFooter(n) && !isNotes(n));
  if (now.length === 0) return { body: incoming, replaced, kept, added, dropped };
  const lead = merged[0]?.key === "text:lead" && merged[0].text.trim() ? 1 : 0;
  const tail = merged.length && badge(merged.at(-1)!) ? merged.length - 1 : merged.length;
  const all = [...merged.slice(0, lead), ...first, ...merged.slice(lead, tail), ...fresh.filter(n => n.key.startsWith("h2:")), ...merged.slice(tail), ...fresh.filter(isFooter), ...fresh.filter(badge)];
  for (const t of [...ours].reverse()) all.splice(all.indexOf(next[next.indexOf(t) - 1]!) + 1, 0, t);
  const sectionNotes = [...all, ...fresh.filter(isNotes)].filter((s, i, list) => isNotes(s) || (s.key.startsWith("text:") && !s.text.trim() && isNotes(list[i - 1])));
  const rest = all.filter(s => !sectionNotes.includes(s));
  const footers = rest.filter(isFooter);
  const withoutFooters = rest.filter((s, i, list) => !isFooter(s) && !(s.key.startsWith("text:") && !s.text.trim() && isFooter(list[i - 1])));
  const badges = withoutFooters.length && badge(withoutFooters.at(-1)!) ? withoutFooters.splice(withoutFooters.findLastIndex(s => !badge(s)) + 1) : [];
  all.splice(0, all.length, ...withoutFooters, ...sectionNotes, ...footers, ...badges);
  const fromFile = (s: Section) => next.includes(s);
  const body = all.map((s, i) => {
    const after = all[i + 1];
    if (!after) return s.text;
    const seam = (fromFile(s) || fromFile(after)) && s.text.trim() !== "" && !/^\r?\n/.test(after.text);
    return seam ? s.text.replace(/\n*$/, "\n\n") : s.text.endsWith("\n") ? s.text : s.text + "\n";
  }).join("");
  return { body, replaced, kept, added, dropped };
}

/** The PR's current body for a merge; GitHub's `--jq .body` prints it raw, GitLab's JSON carries `description`. */
function currentBody(env: PostEnv, kind: HostKind, n: string): { body: string } | { error: string } {
  const r = kind === "github" ? env.run("gh", ["pr", "view", n, "--json", "body", "--jq", ".body"]) : env.run("glab", ["mr", "view", n, "--output", "json"]);
  if (r.status !== 0) return { error: r.stderr.trim() || `exit ${r.status}` };
  if (kind === "github") return { body: r.stdout.replace(/\r?\n$/, "") };
  if (!r.stdout.trim()) return { body: "" };
  try { return { body: String(JSON.parse(r.stdout).description ?? "") }; } catch { return { error: "glab returned no JSON" }; }
}

interface Remote { host: string; segments: string[]; kind: HostKind }

function hostedId(url: string) {
  const id = canonicalRemote(url.trim());
  return id.hosted && id.segments.length >= 2 ? { host: id.canonical.split("/")[0]!, segments: id.segments } : undefined;
}

/**
 * The origin remote's host and path. A hostname that names neither GitHub nor
 * GitLab (an enterprise host, a proxy) is resolved by asking gh, then glab,
 * for the repository URL.
 */
function resolveRemote(env: PostEnv, forced?: HostKind): Remote {
  const r = env.run("git", ["remote", "get-url", "origin"]);
  const origin = r.status === 0 ? hostedId(r.stdout) : undefined;
  if (!origin) throw new UsageError("cannot read a hosted origin remote (git remote get-url origin)");
  const named: HostKind | undefined = origin.host.includes("github") ? "github" : origin.host.includes("gitlab") ? "gitlab" : undefined;
  if (named && (!forced || forced === named)) return { ...origin, kind: named };
  for (const kind of forced ? [forced] : (["github", "gitlab"] as const)) {
    const q = kind === "github"
      ? env.run("gh", ["repo", "view", "--json", "url", "--jq", ".url"])
      : env.run("glab", ["repo", "view", "--output", "json"]);
    let url = q.status === 0 ? q.stdout : "";
    if (kind === "gitlab" && url) { try { url = String(JSON.parse(url).web_url ?? ""); } catch { url = ""; } }
    const id = url ? hostedId(url) : undefined;
    if (id) return { ...id, kind };
  }
  if (forced) return { ...origin, kind: forced };
  throw new UsageError(`cannot tell whether ${origin.host} is GitHub or GitLab; pass --host github|gitlab`);
}

/** A number, or a URL of this repository on the remote's host, as a number. */
function targetNumber(target: string, op: Op, remote: Remote): string {
  if (/^[1-9][0-9]*$/.test(target)) return target;
  let url: URL;
  try { url = new URL(target); } catch { throw new UsageError(`target "${target}" is neither a number nor a URL`); }
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new UsageError("target URL must be http(s)");
  if (url.hostname.toLowerCase() !== remote.host) throw new UsageError(`target URL host ${url.hostname} is not this repository's host ${remote.host}`);
  const parts = url.pathname.split("/").filter(Boolean);
  const issue = op === "issue-comment";
  const markers = remote.kind === "github" ? [issue ? "issues" : "pull"] : ["-", issue ? "issues" : "merge_requests"];
  const at = parts.findIndex((p, i) => markers.every((m, j) => parts[i + j] === m));
  const repo = at < 0 ? [] : parts.slice(0, at);
  const num = at < 0 ? undefined : parts[at + markers.length];
  const same = repo.length === remote.segments.length && repo.every((s, i) => s.toLowerCase() === remote.segments[i]!.toLowerCase());
  if (!same || !num || !/^[1-9][0-9]*$/.test(num)) throw new UsageError(`target URL is not ${issue ? "an issue" : "a pull/merge request"} of ${remote.segments.join("/")}`);
  return num;
}

function readText(env: PostEnv, file: string, what: "title" | "body"): string {
  let text: string;
  try { text = env.readFile(file); } catch { throw new UsageError(`cannot read ${what} file ${file}; write it with your file-write tool first`); }
  if (what === "title") {
    text = text.replace(/\r?\n$/, "");
    if (/[\r\n]/.test(text)) throw new UsageError("title file must hold one line");
  }
  if (!text.trim()) throw new UsageError(`${what} file ${file} is empty; write the text first`);
  return text;
}

function visibility(env: PostEnv, req: Request, kind: HostKind, configBin: string): RepoVisibility {
  if (req.visibility) return req.visibility;
  const norm = (s: string) => {
    const v = s.trim().toLowerCase();
    return v === "public" || v === "private" || v === "unknown" ? v : undefined;
  };
  const cfg = env.run(configBin, ["get", "redact_repo_visibility"]);
  const fromConfig = cfg.status === 0 ? norm(cfg.stdout) : undefined;
  if (fromConfig) return fromConfig;
  if (kind === "github") {
    const gh = env.run("gh", ["repo", "view", "--json", "visibility", "--jq", ".visibility"]);
    return (gh.status === 0 && norm(gh.stdout)) || "unknown";
  }
  const gl = env.run("glab", ["repo", "view", "--output", "json"]);
  if (gl.status !== 0) return "unknown";
  try { return norm(String(JSON.parse(gl.stdout).visibility ?? "")) ?? "unknown"; } catch { return "unknown"; }
}

export type Part = "title" | "body";
interface Located { part: Part; finding: Finding }

/**
 * The repository's own four-part release versions: the root VERSION file's
 * value and every version in a root CHANGELOG.md release heading, read with
 * the same parser gstack-restamp uses (`## [1.2.3.4]`, `## v1.2.3.4`, an
 * optional `- date`; a heading that only mentions a quad is not one). A
 * four-part version is byte-for-byte a dotted quad, and `1.91.191.0` is a
 * public address, so "(1.91.191.0)" in a PR body raised pii.ip_public
 * (MEDIUM), which an unattended /ship cannot confirm. The engine's own version
 * exemption reads only the declaration right before the span, so prose that
 * merely names a release gets no help from it. These exact strings are
 * allowlisted for the scan wherever they appear (the allowlist is exact-string
 * and context-free, so `host: <released quad>` is exempt too, a trade the
 * repo's own release set is small enough to carry); any other dotted quad
 * (8.8.8.8, 203.0.113.7, a version this repo never released) still reports.
 * The files are read from the checked-out tree, so a branch that adds a
 * four-part heading widens the set for posts made from that checkout.
 */
function repoReleaseVersions(env: PostEnv): string[] {
  const top = env.run("git", ["rev-parse", "--show-toplevel"]);
  const root = top.status === 0 ? top.stdout.trim() : "";
  if (!root) return [];
  const read = (name: string) => { try { return env.readFile(`${root}/${name}`); } catch { return ""; } };
  const versions = new Set<string>();
  const current = read("VERSION").trim();
  if (versionWidth(current) === 4) versions.add(current);
  for (const s of parseChangelog(read("CHANGELOG.md")).sections) if (s.version && versionWidth(s.version) === 4) versions.add(s.version);
  return [...versions];
}

/** Between two 11-digit tokens of one list: `, `, ` and `, ` & `, ` or `, ` / `, with an optional `(#1234)` after the first. */
const RUN_ID_CHAIN = /^(?:\s*\(#\d+\))?\s*(?:,|and|&|or|\/)\s*$/i;

/**
 * All-digit identifiers a ship receipt or a CI report names, which
 * pii.phone.e164 reads as phone numbers: a 12-hex receipt sha that happens to
 * be all digits (`tree=704992822996`, `tree 704992822996`, and the receipt's
 * `head=`, `gated_tree=` and `predecessor=` keys), an 11-digit GitHub Actions
 * run id inside an /actions/runs/ URL (the engine already exempts the URL
 * itself; this covers its link text), and an 11-digit run id right after a run
 * word on the same line (run, runs, screen, screens, gate, gates, backstop,
 * bisect, rerun, dispatched, dispatch, failed, passed, with an optional ':'
 * '#' '=' between: `failed 40269992077`, `gate 40323989742`,
 * `run #19368712345`; the engine's isCiRunIdentifier exempts that position on
 * its own since the run-id fix for approval records, and the same regex drives
 * the chain below; generic words such as id, job, attempt and workflow
 * exempt nothing, since `customer id 14155551234` is a number), plus every 11-digit id chained
 * after an allowlisted one through ", ", " and ", " & ", " or " or " / ",
 * optionally with a "(#1234)" between (`screen 40269992077 (#3434) and
 * 40275443393 (#3453)`). Only the exact tokens found in those positions are
 * allowlisted, so a bare 11-digit number, a 10-digit national number and an
 * E.164 `+14155551234` still report.
 */
function receiptDigitTokens(texts: string[]): string[] {
  const tokens = new Set<string>();
  for (const text of texts) {
    for (const m of text.matchAll(/(?:^|[^\w])(?:tree|gated_tree|head|predecessor)[= ](\d{12})\b/g)) tokens.add(m[1]!);
    for (const m of text.matchAll(/\/actions\/runs\/(\d{11})\b/g)) tokens.add(m[1]!);
    for (const line of text.split("\n")) {
      let chainFrom = -1;
      for (const m of line.matchAll(/(?<![\d+])\d{11}(?!\d)/g)) {
        const at = m.index!;
        const listed = CI_RUN_WORD_BEFORE.test(line.slice(0, at)) || (chainFrom >= 0 && RUN_ID_CHAIN.test(line.slice(chainFrom, at)));
        if (listed) tokens.add(m[0]);
        chainFrom = listed ? at + m[0].length : -1;
      }
    }
  }
  return [...tokens];
}

/** A gstack-skill-start session id (bin/gstack-skill-start _SESSION_ID): parent pid, epoch seconds, then 8 random hex or the pid fallback. */
const SESSION_ID = /^\d{1,10}-\d{10}-(?:[0-9a-f]{8}|\d{1,10})$/;
/** A line one of /ship's own tools prints (lib/ship-receipt.ts receiptSummaryLine, lib/pregate, lib/ship-queue), as pasted bare, in a list or a quote. */
const RECEIPT_LINE = /^\s*(?:[-*>]\s+)?`?(?:SHIP_RECEIPT|CI_CARRY|PREGATE|READY_RECEIPT):/;
/**
 * The writer fields of a receipt line that hold 12-hex sha prefixes or GitHub Actions run ids, each capture group one value: a sha list after
 * heads=, head=, tree=, gated_tree=, predecessor=, carried_from= or base_red= (lib/run-evidence.ts runReceiptFields, receiptSummaryLine), the run id of
 * each ci_carried=<lane>:<run>/<attempt> item, and the two shas of the receipt's pregate field (bin/gstack-ship-receipt: `@<tree> (<n> checks,
 * current for <head>)`).
 */
const RECEIPT_LINE_IDS = [
  /(?<![\w-])(?:heads?|tree|gated_tree|predecessor|carried_from|base_red)=((?:[0-9a-f]{12},)*[0-9a-f]{12})(?![\w,])/dg,
  /(?<=(?<![\w-])ci_carried=(?:[\w.\/-]+:\d{11,20}\/\d{1,4},)*[\w.\/-]+:)(\d{11,20})(?=\/\d{1,4}(?![\w\/]))/dg,
  /@([0-9a-f]{12}) \(\d+ checks, current for ([0-9a-f]{12})\)/dg,
];
type Span = { line: number; from: number; to: number; card?: true };
const lineIdSpans = (text: string, line: number): Span[] => RECEIPT_LINE_IDS.flatMap(re => [...text.matchAll(re)].flatMap(m => m.indices!.slice(1).flatMap(ix => ix ? [{ line, from: ix[0] + 1, to: ix[1] }] : [])));

/**
 * Where /ship's own receipt holds identifiers that pii.phone.e164 reads as phone numbers (GST-2047, gstack#4480): the 1-based line and column
 * span of each value below. In every closed ```gstack-ship-receipt``` block whose JSON passes the receipt schema and is byte-identical to
 * renderReceiptBlock's rendering of it: each ci_carried[].run, flaky_exception[].runs[] and issues.flakes[].run value that is a run id (11 to 20
 * digits, with an optional /attempt), the run value when it is a gstack-skill-start session id, and the RECEIPT_LINE_IDS values inside the
 * pregate and requires_remote[] values. In every closed ```gstack-receipt-runs``` block that opens outside any other fence (gstack#4725), the top-level run value of each line that is a
 * JSON object byte-identical to its JSON.stringify rendering, with a 40-hex head and a run that is a gstack-skill-start session id. On every line
 * outside a fenced code block that opens with a receipt-line prefix (RECEIPT_LINE), its RECEIPT_LINE_IDS values. Only
 * those writers' own output qualifies, so a hand-written, schema-invalid, malformed or unclosed block exempts nothing, and the same number in
 * prose, in any other code block (a receipt-prefixed line inside one included), on a line without a receipt prefix or under any other key still reports.
 * The two session-id spans (the receipt's run and each runs line's run) are marked card: a pii.cc finding is skipped only when its whole digit
 * run lies inside one of them (gstack#4725); every other span clears pii.phone.e164 only.
 */
function receiptIdSpans(text: string): Span[] {
  const lines = text.split("\n");
  const rows = (v: unknown): number => v !== null && typeof v === "object" && Object.keys(v).length ? 2 + Object.values(v).reduce((n: number, c) => n + rows(c), 0) : 1;
  let fence = "";
  const blocks: Array<{ open: number; close: number }> = [];
  const spans: Span[] = lines.flatMap((l, i) => {
    const f = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(l);
    if (f && !fence) { fence = f[1]!; blocks.push({ open: i, close: -1 }); return []; }
    if (f && f[1]![0] === fence[0] && f[1]!.length >= fence.length && !f[2]!.trim()) { fence = ""; blocks.at(-1)!.close = i; return []; }
    return !fence && RECEIPT_LINE.test(l) ? lineIdSpans(l, i + 1) : [];
  });
  for (let open = 0; open < lines.length; open++) {
    if (lines[open] !== "```" + RECEIPT_FENCE) continue;
    const close = lines.indexOf("```", open + 1);
    if (close < 0) break;
    const raw = lines.slice(open + 1, close).join("\n");
    let receipt: ShipReceipt;
    try { receipt = JSON.parse(raw); } catch { continue; }
    if (validateReceipt(receipt).length || renderReceiptBlock(receipt) !== "```" + RECEIPT_FENCE + "\n" + raw + "\n```\n") continue;
    const at = (path: Array<string | number>) => {
      let line = open + 1;
      let v: any = receipt;
      for (const key of path) {
        line++;
        for (const [k, c] of Object.entries(v)) { if (k === String(key)) break; line += rows(c); }
        v = v[key];
      }
      return { line, v };
    };
    const span = (path: Array<string | number>, shape = /^\d{11,20}(?:\/\d{1,4})?$/, card?: true) => {
      const { line, v } = at(path);
      if (!shape.test(typeof v === "number" ? String(v) : typeof v === "string" ? v : "")) return;
      const t = lines[line]!;
      const key = path.at(-1);
      const from = t.length - t.trimStart().length + (typeof key === "string" ? JSON.stringify(key).length + 2 : 0) + 1;
      spans.push({ line: line + 1, from, to: from + JSON.stringify(v).length - 1, ...(card ? { card } : {}) });
    };
    const ids = (path: Array<string | number>) => { const { line } = at(path); spans.push(...lineIdSpans(lines[line]!, line + 1)); };
    span(["run"], SESSION_ID, true);
    if (typeof receipt.pregate === "string") ids(["pregate"]);
    receipt.requires_remote?.forEach((_, i) => ids(["requires_remote", i]));
    receipt.ci_carried?.forEach((_, i) => span(["ci_carried", i, "run"]));
    receipt.flaky_exception?.forEach((e, i) => e.runs.forEach((_, j) => span(["flaky_exception", i, "runs", j])));
    receipt.issues?.flakes?.forEach((_, i) => span(["issues", "flakes", i, "run"]));
    open = close;
  }
  for (const { open, close } of blocks) {
    if (close < 0 || lines[open] !== "```" + RUNS_FENCE) continue;
    for (let i = open + 1; i < close; i++) {
      let entry: Record<string, unknown>;
      try { entry = JSON.parse(lines[i]!); if (entry === null || typeof entry !== "object" || Array.isArray(entry) || JSON.stringify(entry) !== lines[i]) continue; } catch { continue; }
      if (typeof entry.head !== "string" || !/^[0-9a-f]{40}$/.test(entry.head) || typeof entry.run !== "string" || !SESSION_ID.test(entry.run)) continue;
      const before = Object.keys(entry).slice(0, Object.keys(entry).indexOf("run"));
      const from = JSON.stringify(Object.fromEntries(before.map(k => [k, entry[k]]))).length + (before.length ? 1 : 0) + '"run":'.length;
      spans.push({ line: i + 1, from, to: from + JSON.stringify(entry.run).length - 1, card: true });
    }
  }
  return spans;
}

function scanParts(parts: Array<[Part, string]>, vis: RepoVisibility, selfEmail: string | undefined, releaseVersions: string[]) {
  const found: Located[] = [];
  let oversize = false;
  const allowlist = [...releaseVersions, ...receiptDigitTokens(parts.map(([, text]) => text))];
  for (const [part, text] of parts) {
    const result = scan(text, { repoVisibility: vis, allowlist, ...(selfEmail ? { selfEmail } : {}) });
    oversize ||= result.oversize;
    const runIds: Span[] = result.findings.some(f => f.id === "pii.phone.e164" || f.id === "pii.cc") ? [...receiptIdSpans(text), ...approvalsGrantStopSpans(text)] : [];
    const lines = text.split("\n");
    const cardEnd = (f: Finding) => { const re = /\b(?:\d[ -]?){13,19}\b/y; re.lastIndex = f.col - 1; return re.exec(lines[f.line - 1] ?? "") ? re.lastIndex : Infinity; };
    for (const finding of result.findings) {
      if (finding.id === "pii.phone.e164" && runIds.some(s => s.line === finding.line && s.from <= finding.col && finding.col <= s.to)) continue;
      if (finding.id === "pii.cc" && runIds.some(s => s.card && s.line === finding.line && s.from <= finding.col && cardEnd(finding) <= s.to)) continue;
      found.push({ part, finding });
    }
  }
  return { found, oversize };
}

export function confirmationToken(fields: Record<string, unknown>, parts: Array<[Part, string]>, medium: Located[]): string {
  const h = createHash("sha256");
  h.update(JSON.stringify(fields));
  for (const [part, text] of parts) h.update(`\0${part}\0${Buffer.byteLength(text)}\0`).update(text);
  h.update(JSON.stringify(medium.map(m => [m.part, m.finding.id, m.finding.line, m.finding.col])));
  return h.digest("hex").slice(0, 24);
}

/** The argv that sends one operation; `stdin` carries the body where the CLI reads it from "-". */
function command(kind: HostKind, op: Op, n: string | undefined, req: Request, title?: string, body?: string): { cmd: string; args: string[]; stdin?: string } {
  if (kind === "github") {
    switch (op) {
      case "pr-comment": return { cmd: "gh", args: ["pr", "comment", n!, "--body-file=-"], stdin: body };
      case "issue-comment": return { cmd: "gh", args: ["issue", "comment", n!, "--body-file=-"], stdin: body };
      case "reply": return { cmd: "gh", args: ["api", "--method=POST", `repos/{owner}/{repo}/pulls/${n}/comments/${req.to}/replies`, "--field=body=@-"], stdin: body };
      case "pr-title": return { cmd: "gh", args: ["pr", "edit", n!, `--title=${title}`] };
      case "pr-body": return { cmd: "gh", args: ["pr", "edit", n!, "--body-file=-"], stdin: body };
      case "pr-create": return { cmd: "gh", args: ["pr", "create", `--base=${req.base}`, ...(req.head ? [`--head=${req.head}`] : []), `--title=${title}`, "--body-file=-", ...(req.draft ? ["--draft"] : [])], stdin: body };
      case "issue-create": return { cmd: "gh", args: ["issue", "create", `--title=${title}`, "--body-file=-"], stdin: body };
    }
  }
  switch (op) {
    case "pr-comment": return { cmd: "glab", args: ["mr", "note", n!, `--message=${body}`] };
    case "issue-comment": return { cmd: "glab", args: ["issue", "note", n!, `--message=${body}`] };
    case "pr-title": return { cmd: "glab", args: ["mr", "update", n!, `--title=${title}`] };
    case "pr-body": return { cmd: "glab", args: ["mr", "update", n!, `--description=${body}`] };
    case "pr-create": return { cmd: "glab", args: ["mr", "create", `--target-branch=${req.base}`, ...(req.head ? [`--source-branch=${req.head}`] : []), `--title=${title}`, `--description=${body}`, "--yes", ...(req.draft ? ["--draft"] : [])] };
    case "issue-create": return { cmd: "glab", args: ["issue", "create", `--title=${title}`, `--description=${body}`, "--yes"] };
    default: throw new UsageError(`${op} is not supported on GitLab`);
  }
}

/** `gh pr edit` can fail on the retired projectCards GraphQL field; the REST PATCH sends the same bytes. */
function restEdit(op: Op, n: string, title?: string, body?: string) {
  return op === "pr-title"
    ? { cmd: "gh", args: ["api", "--method=PATCH", `repos/{owner}/{repo}/pulls/${n}`, `--raw-field=title=${title}`] }
    : { cmd: "gh", args: ["api", "--method=PATCH", `repos/{owner}/{repo}/pulls/${n}`, "--field=body=@-", "--silent"], stdin: body };
}

function readBackTitle(env: PostEnv, kind: HostKind, n: string): string | undefined {
  const r = kind === "github"
    ? env.run("gh", ["pr", "view", n, "--json", "title", "--jq", ".title"])
    : env.run("glab", ["mr", "view", n, "--output", "json"]);
  if (r.status !== 0) return undefined;
  if (kind === "github") return r.stdout.replace(/\r?\n$/, "");
  try { return String(JSON.parse(r.stdout).title); } catch { return undefined; }
}

function send(env: PostEnv, kind: HostKind, req: Request, n: string | undefined, title?: string, body?: string): number {
  let c = command(kind, req.op, n, req, title, body);
  let r = env.run(c.cmd, c.args, c.stdin);
  if (r.status !== 0 && kind === "github" && (req.op === "pr-title" || req.op === "pr-body") && /projectCards/.test(r.stderr)) {
    c = restEdit(req.op, n!, title, body);
    r = env.run(c.cmd, c.args, c.stdin);
  }
  if (r.status !== 0) {
    env.err(`gstack-post: ${c.cmd} failed (exit ${r.status}); nothing more was sent.\n${r.stderr}`);
    return EXIT.cliFailed;
  }
  if (req.op === "pr-title") {
    for (let attempt = 0; readBackTitle(env, kind, n!) !== title; attempt++) {
      if (attempt === 1) {
        env.err("gstack-post: the PR title still differs from the title file after one retry.\n");
        return EXIT.cliFailed;
      }
      if (env.run(c.cmd, c.args, c.stdin).status !== 0) {
        env.err("gstack-post: retrying the title edit failed.\n");
        return EXIT.cliFailed;
      }
    }
  }
  if (r.stdout.trim()) env.out(r.stdout.endsWith("\n") ? r.stdout : r.stdout + "\n");
  env.out(`POSTED: ${req.op}${n ? ` ${n}` : ""}${req.attribute ? ` (attributed: ${req.attribute})` : ""}\n`);
  return EXIT.posted;
}

/**
 * The plain-title policy (R76, lib/plain-title.ts) from the checkout's `.gstack/plain-titles.json`, or null without one.
 * An invalid policy refuses, so nothing is posted unchecked until it is fixed; a comment only warns.
 */
function plainPolicy(env: PostEnv, comment = false): PlainTitlePolicy | null | "invalid" {
  const top = env.run("git", ["rev-parse", "--show-toplevel"]);
  const root = top.status === 0 ? top.stdout.trim() : "";
  if (!root) return null;
  try { return loadPlainTitlePolicy(root); } catch (e) {
    const why = `gstack-post: ${e instanceof Error ? e.message : String(e)} (PLAIN_POLICY_INVALID)`;
    if (comment) { env.err(`${why}; the comment is posted unchecked. Fix the policy (gstack-plain-title validate).\n`); return null; }
    env.err(`${why}; nothing was posted. Fix the policy (gstack-plain-title validate), then rerun.\n`);
    return "invalid";
  }
}

/** Warns about a title that is not in plain words: one `PLAIN_TITLE:` line per finding, in gstack-plain-title's format, then `PLAIN_TITLE: warned=<n>`. */
function warnTitle(env: PostEnv, title: string, policy: PlainTitlePolicy | null): void {
  const findings = checkTitle(title, policy);
  if (!findings.length) return;
  const clean = (s: string) => s.replace(/[\u0000-\u001f\u007f"]/g, " ").slice(0, 80);
  for (const f of findings) env.out(`PLAIN_TITLE: ${f.code} ${f.kind} "${clean(f.match)}" — ${f.hint} (warning only)\n`);
  env.out(`PLAIN_TITLE: warned=${findings.length}\n`);
}

/**
 * Warns about the shape (lib/pr-body-shape.ts) of the folded bytes: one `PLAIN_BODY:` line per finding, then
 * `PLAIN_BODY: warned=<n>`. A comment is checked for listed words only.
 */
function warnBody(env: PostEnv, body: string, policy: PlainTitlePolicy | null, comment = false): void {
  const findings = comment ? (policy ? checkBodyShape(`<details>\n\n${body}\n\n</details>`, policy.terms).filter(f => f.kind === "term") : []) : checkBodyShape(body, policy?.terms ?? [], keepFor(policy));
  if (!findings.length) return;
  for (const f of findings) env.out(bodyFindingLine(f, true) + "\n");
  env.out(`PLAIN_BODY: warned=${findings.length}\n`);
}

export function runPost(argv: string[], env: PostEnv, configBin = "gstack-config"): number {
  if (argv.length === 0 || ["help", "--help", "-h"].includes(argv[0]!)) {
    (argv.length === 0 ? env.err : env.out)(USAGE);
    return argv.length === 0 ? EXIT.usage : EXIT.posted;
  }
  try {
    const req = parseArgs(argv);
    if (req.op === "fold") {
      const policy = plainPolicy(env), folded = foldSections(readText(env, req.bodyFile!, "body"), policy === "invalid" ? [] : policy?.unfolded_headings);
      const secrets = scanParts([["body", folded]], "unknown", undefined, []);
      const held = secrets.found.filter(m => m.finding.severity === "HIGH" || (m.finding.severity === "MEDIUM" && m.finding.category === "secret"));
      if (secrets.oversize || held.length) {
        for (const m of held) env.err(`RULE: ${m.finding.id} LINE: ${m.finding.line} PART: folded body\n`);
        env.err("gstack-post fold: refused, the body holds a secret or is too large to scan, and fold's output is posted by a tool that does not scan it. Nothing was printed. Remove the value and replace the credential; for a false match, post with gstack-post pr-body, which can ask about it.\n");
        return EXIT.refused;
      }
      for (const m of secrets.found.filter(f => f.finding.severity === "MEDIUM")) env.err(`note: MEDIUM RULE: ${m.finding.id} LINE: ${m.finding.line} PART: folded body\n`);
      env.out(folded.endsWith("\n") ? folded : folded + "\n");
      if (policy === "invalid") return EXIT.policyInvalid;
      warnBody({ ...env, out: env.err }, folded, policy);
      return EXIT.posted;
    }
    const hostEnv = env.hostEnv ?? process.env;
    if (isLabSession(hostEnv)) {
      env.err(`gstack-post ${req.op}: LAB_PR_MUTATION_REFUSED: refusing remote GitHub/GitLab mutation from an experimental lab session; roll back to stable gstack before posting to shared PRs or issues\n`);
      return EXIT.cliFailed;
    }
    if (req.op === "pr-create" && hostEnv.GSTACK_SESSION_KIND === "unattended") {
      env.err("gstack-post pr-create: refused in unattended session (UNATTENDED_SHIP: no push, no new PR); hand off via Step 18-H so the parent opens the PR. Nothing was posted.\n");
      return EXIT.refused;
    }
    const remote = resolveRemote(env, req.host);
    if (req.op === "reply" && remote.kind !== "github") throw new UsageError("reply is supported on GitHub only");
    const n = req.target === undefined ? undefined : targetNumber(req.target, req.op, remote);
    const title = req.titleFile ? readText(env, req.titleFile, "title") : undefined;
    const policy = req.op === "issue-create" ? null : plainPolicy(env, COMMENT_OPS.has(req.op));
    if (policy === "invalid") return EXIT.policyInvalid;
    if (title !== undefined && (req.op === "pr-title" || req.op === "pr-create")) warnTitle(env, title, policy);
    let body = req.bodyFile ? readText(env, req.bodyFile, "body") : undefined;
    if (req.op === "pr-body" && !req.replace) {
      const current = currentBody(env, remote.kind, n!);
      if ("error" in current) {
        env.err(`gstack-post: cannot read PR ${n}'s current body to merge into (${current.error}); nothing was posted. Rerun with --replace to overwrite the whole body.\n`);
        return EXIT.cliFailed;
      }
      const m = mergeBodySections(unfoldSections(current.body), unfoldSections(body!));
      body = m.body;
      const list = (names: string[]) => (names.length ? names.join(", ") : "none");
      env.err(`gstack-post: pr-body merged by section: replaced ${list(m.replaced)}; kept ${list(m.kept)}; added ${list(m.added)}${m.dropped.length ? `; dropped ${m.dropped.join(", ")}` : ""}\n`);
    }
    if (body !== undefined && (req.op === "pr-body" || req.op === "pr-create")) body = foldSections(body, policy?.unfolded_headings);
    if (body !== undefined && req.op !== "issue-create") warnBody(env, body, policy, COMMENT_OPS.has(req.op));
    if (body !== undefined && req.attribute) body = attributionCallout(req.attribute) + body;
    const parts: Array<[Part, string]> = [];
    if (title !== undefined) parts.push(["title", title]);
    if (body !== undefined) parts.push(["body", body]);
    const leaked = parts.flatMap(([, text]) => securityFingerprints(text));
    if (leaked.length) {
      env.err(`gstack-post: refused, the text names security finding ${[...new Set(leaked)].join(", ")}. GitHub text is public: write the security finding as the redacted line gstack prints (security finding, details recorded privately) and keep its location and reason in the private record (crew/docs/troubleshooting.md#security-finding-in-body). Nothing was posted.\n`);
      return EXIT.refused;
    }

    const vis = visibility(env, req, remote.kind, configBin);
    const email = env.run("git", ["config", "user.email"]);
    const hasQuad = parts.some(([, text]) => /\b\d{1,3}(?:\.\d{1,3}){3}\b/.test(text));
    const { found, oversize } = scanParts(parts, vis, email.status === 0 ? email.stdout.trim() || undefined : undefined, hasQuad ? repoReleaseVersions(env) : []);
    env.out(`REPO_VISIBILITY: ${vis}\n`);
    const calloutLines = req.attribute ? attributionCallout(req.attribute).split("\n").length - 1 : 0;
    const line = (m: Located) => {
      if (m.part === "body" && m.finding.line <= calloutLines) return `RULE: ${m.finding.id} LINE: 1 PART: attribute\n`;
      return `RULE: ${m.finding.id} LINE: ${m.part === "body" ? m.finding.line - calloutLines : m.finding.line} PART: ${m.part}\n`;
    };
    const high = found.filter(m => m.finding.severity === "HIGH");
    if (oversize || high.length) {
      for (const m of high) env.out(`HIGH ${line(m)}`);
      env.err(oversize
        ? "gstack-post: refused, the text is too large to scan safely. Nothing was posted.\n"
        : `gstack-post: refused, HIGH finding (${[...new Set(high.map(m => m.finding.id))].join(", ")}). Remove the value at its source and rotate it if it is a credential; no confirmation can post it.\n`);
      return EXIT.refused;
    }
    for (const m of found.filter(f => f.finding.severity === "LOW" || f.finding.severity === "WARN")) env.err(`note: ${m.finding.severity} ${line(m)}`);
    const medium = found.filter(m => m.finding.severity === "MEDIUM");
    if (medium.length) {
      const token = confirmationToken(
        { op: req.op, host: remote.kind, repo: [remote.host, ...remote.segments].join("/"), target: n ?? null, to: req.to ?? null, base: req.base ?? null, head: req.head ?? null, draft: req.draft, attribute: req.attribute ?? null },
        parts, medium);
      if (req.confirm !== token) {
        for (const m of medium) env.out(line(m));
        env.out(`TOKEN: ${token}\n`);
        env.err(req.confirm
          ? "gstack-post: the text, destination or findings changed since that token; nothing was posted. Ask about these findings again.\n"
          : "gstack-post: MEDIUM findings; nothing was posted. Ask the user about each finding; to post these exact bytes, rerun with --confirm <token>. Any edit needs a new scan.\n");
        return EXIT.confirm;
      }
    }
    if (COMMENT_OPS.has(req.op) && remote.kind === "github" && body !== undefined && env.hostEnv) {
      const probe = guardVorfluxComment({
        source: "gstack-post",
        op: req.op,
        target: n,
        to: req.to,
        body,
        env: env.hostEnv,
      });
      if (probe.refused) {
        const ghRepo = env.ghRepo?.trim();
        const origin = remote.segments.join("/");
        let destRepo = "";
        let destUrl = "";
        const view = env.run("gh", ["repo", "view", ...(ghRepo ? [ghRepo] : []), "--json", "nameWithOwner,url"]);
        if (view.status === 0) {
          try {
            const v = JSON.parse(view.stdout);
            if (v && typeof v.nameWithOwner === "string" && v.nameWithOwner.trim()) destRepo = v.nameWithOwner.trim();
            if (v && typeof v.url === "string" && v.url.trim()) destUrl = v.url.trim().replace(/\/+$/, "");
          } catch {}
        }
        if (view.status !== 0 || !destRepo || !destUrl) {
          env.err(`gstack-post: cannot resolve the repository gh would have written to (gh repo view${ghRepo ? ` ${ghRepo}` : ""} --json nameWithOwner,url: ${view.stderr.trim().split("\n")[0] || "no repository"}); nothing was posted\n`);
          return EXIT.cliFailed;
        }
        if (req.target !== undefined && !/^[1-9][0-9]*$/.test(req.target) && origin.toLowerCase() !== destRepo.toLowerCase()) {
          env.err(`gstack-post: target ${req.target} names ${origin}, but gh resolves ${destRepo} (gh repo set-default or GH_REPO); pass the number of the ${destRepo} pull request or issue; nothing was posted\n`);
          return EXIT.usage;
        }
        const blocked = guardVorfluxComment({
          source: "gstack-post",
          op: req.op,
          target: n,
          to: req.to,
          repo: destRepo,
          repoUrl: destUrl,
          body,
          env: env.hostEnv,
        });
        if (blocked.refused) {
          env.out(blocked.stdout);
          env.err(blocked.stderr);
          return EXIT.refused;
        }
      }
    }
    if (env.hostPublish) {
      let head = req.head;
      if (req.op === "pr-create" && !head) {
        const b = env.run("git", ["branch", "--show-current"]);
        head = b.status === 0 ? b.stdout.trim() : "";
        if (!head) throw new UsageError("pr-create on Capy needs --head <branch> when HEAD is detached: the host's PR tool cannot infer it");
      }
      let dest = { repo: remote.segments.join("/"), host: remote.host };
      if (remote.kind === "github") {
        const ghRepo = env.ghRepo?.trim();
        const view = env.run("gh", ["repo", "view", ...(ghRepo ? [ghRepo] : []), "--json", "nameWithOwner,url"]);
        try { const v = JSON.parse(view.stdout); dest = { repo: String(v.nameWithOwner ?? ""), host: new URL(String(v.url)).host }; } catch { dest = { repo: "", host: "" }; }
        if (view.status !== 0 || !dest.repo) { env.err(`gstack-post: cannot resolve the repository gh would have written to (gh repo view${ghRepo ? ` ${ghRepo}` : ""} --json nameWithOwner,url: ${view.stderr.trim().split("\n")[0] || "no repository"}); nothing was handed off\n`); return EXIT.cliFailed; }
        const origin = remote.segments.join("/");
        if (req.target !== undefined && !/^[1-9][0-9]*$/.test(req.target) && origin.toLowerCase() !== dest.repo.toLowerCase()) { env.err(`gstack-post: target ${req.target} names ${origin}, but the hand-off goes to ${dest.repo}, the repository gh resolves (gh repo set-default or GH_REPO); pass the number of the ${dest.repo} pull request or issue; nothing was handed off\n`); return EXIT.usage; }
        if (req.op === "pr-create" && head && !head.includes(":") && origin.toLowerCase() !== dest.repo.toLowerCase()) {
          if (remote.host.toLowerCase() !== dest.host.toLowerCase() || remote.segments.length !== 2) { env.err(`gstack-post: pr-create from ${remote.host}/${origin} into ${dest.host}/${dest.repo}: the head branch is on another host or a nested namespace, so the host's PR tool cannot name it; pass --head <owner>:<branch>; nothing was handed off\n`); return EXIT.usage; }
          head = `${remote.segments[0]}:${head}`;
        }
      }
      let line: string;
      try { line = env.hostPublish(req.op, n, parts, { ...dest, to: req.to, base: req.base, head, draft: req.draft }); }
      catch (e) { env.err(`gstack-post: could not write the hand-off for the host's PR tool: ${(e as Error).message}; nothing was handed off\n`); return EXIT.cliFailed; }
      env.out(line);
      return EXIT.posted;
    }
    return send(env, remote.kind, req, n, title, body);
  } catch (e) {
    if (!(e instanceof UsageError)) throw e;
    env.err(`gstack-post: ${e.message} (gstack-post --help shows usage)\n`);
    return EXIT.usage;
  }
}
