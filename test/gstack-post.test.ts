/**
 * gstack-post (B4: DX-6 synopsis and exit codes, ENG-9 digest-token
 * confirmation and argument safety, CEO-19 the helper owns the scan).
 *
 * Drives lib/gstack-post.ts in process with a fake runner, so the posting
 * logic is covered on Windows too (DX-15). test/gstack-post-cli.test.ts runs
 * the real executable against stub gh/glab on POSIX.
 */
import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { EXIT, attributionCallout, mergeBodySections, runPost, type PostEnv } from "../lib/gstack-post";
import { extractReceipt, orderReceipt, placeReceipt, receiptRuns, receiptSummaryLine } from "../lib/ship-receipt";
import { runReceiptFields, type RunEvidence } from "../lib/run-evidence";
import type { ShipReceipt } from "../lib/headless-artifacts";
import { foldSections, unfoldSections } from "../lib/pr-body-shape";
import { buildRow, renderRecord, type ApprovalRow, type StoreLocation } from "../lib/approval-record";

interface Call { cmd: string; args: string[]; input?: string }

function fakeEnv(opts: {
  remote?: string;
  files?: Record<string, string>;
  visibility?: string;
  email?: string;
  hostEnv?: NodeJS.ProcessEnv;
  /** The repository root `git rev-parse --show-toplevel` reports; VERSION and CHANGELOG.md are read from `files` under it. */
  root?: string;
  respond?: (c: Call) => { status: number; stdout?: string; stderr?: string } | undefined;
} = {}) {
  const calls: Call[] = [];
  const out: string[] = [];
  const err: string[] = [];
  let title = "";
  const env: PostEnv = {
    run(cmd, args, input) {
      const call = { cmd, args, input };
      calls.push(call);
      const custom = opts.respond?.(call);
      if (custom) return { stdout: "", stderr: "", ...custom };
      if (cmd === "git" && args[0] === "remote") return { status: 0, stdout: (opts.remote ?? "git@github.com:acme/widget.git") + "\n", stderr: "" };
      if (cmd === "git" && args[0] === "config") return { status: opts.email ? 0 : 1, stdout: (opts.email ?? "") + "\n", stderr: "" };
      if (cmd === "git" && args[0] === "rev-parse") return { status: opts.root ? 0 : 128, stdout: (opts.root ?? "") + "\n", stderr: opts.root ? "" : "fatal: not a git repository" };
      if (cmd === "cfg") return { status: 0, stdout: (opts.visibility ?? "private") + "\n", stderr: "" };
      if (cmd === "gh" && args[0] === "pr" && args[1] === "edit") {
        const t = args.find(a => a.startsWith("--title="));
        if (t) title = t.slice("--title=".length);
      }
      if (cmd === "gh" && args[0] === "pr" && args[1] === "view") return { status: 0, stdout: title + "\n", stderr: "" };
      return { status: 0, stdout: "", stderr: "" };
    },
    readFile(p) {
      const f = opts.files ?? {};
      if (!(p in f)) throw new Error("ENOENT");
      return f[p]!;
    },
    hostEnv: opts.hostEnv ?? {},
    out: t => { out.push(t); },
    err: t => { err.push(t); },
  };
  const posts = () => calls.filter(c => (c.cmd === "gh" || c.cmd === "glab") && !(c.args[0] === "repo" || c.args[1] === "view"));
  return { env, calls, posts, stdout: () => out.join(""), stderr: () => err.join("") };
}

const run = (argv: string[], f: ReturnType<typeof fakeEnv>) => runPost(argv, f.env, "cfg");
const token = (stdout: string) => /^TOKEN: ([0-9a-f]+)$/m.exec(stdout)?.[1];
const AWS = "AKIA" + "1234567890ABCDEF";

describe("gstack-post posts through argv, never a shell string", () => {
  test("a clean comment goes to gh as an argument array with the body on stdin", () => {
    const body = "Fixed in `abc123`. $(touch pwned) \"quoted\" and 'single'\n";
    const f = fakeEnv({ files: { "/b": body } });
    expect(run(["pr-comment", "12", "--body-file", "/b"], f)).toBe(EXIT.posted);
    expect(f.posts()).toEqual([{ cmd: "gh", args: ["pr", "comment", "12", "--body-file=-"], input: body }]);
    expect(f.stdout()).toContain("POSTED: pr-comment 12");
  });

  test("a title of --repo evil/x is posted as text, in --title=<value> form", () => {
    const f = fakeEnv({ files: { "/t": "--repo evil/x\n" } });
    expect(run(["pr-title", "7", "--title-file", "/t"], f)).toBe(EXIT.posted);
    expect(f.posts()[0]).toEqual({ cmd: "gh", args: ["pr", "edit", "7", "--title=--repo evil/x"], input: undefined });
    const g = fakeEnv({ files: { "/t": "--repo evil/x", "/b": "body" } });
    expect(run(["pr-create", "--base", "main", "--draft", "--title-file", "/t", "--body-file", "/b"], g)).toBe(EXIT.posted);
    expect(g.posts()[0]!.args).toEqual(["pr", "create", "--base=main", "--title=--repo evil/x", "--body-file=-", "--draft"]);
  });

  test("every operation's GitHub and GitLab argv", () => {
    const files = { "/t": "v1.2.3 fix: title", "/b": "line one\nline two" };
    const gh = (argv: string[]) => { const f = fakeEnv({ files }); expect(run(argv, f)).toBe(0); return f.posts()[0]!; };
    expect(gh(["issue-comment", "3", "--body-file", "/b"]).args).toEqual(["issue", "comment", "3", "--body-file=-"]);
    expect(gh(["reply", "4", "--to", "991", "--body-file", "/b"]).args).toEqual(["api", "--method=POST", "repos/{owner}/{repo}/pulls/4/comments/991/replies", "--field=body=@-"]);
    expect(gh(["pr-body", "5", "--body-file", "/b"])).toEqual({ cmd: "gh", args: ["pr", "edit", "5", "--body-file=-"], input: files["/b"] });
    expect(gh(["issue-create", "--title-file", "/t", "--body-file", "/b"]).args).toEqual(["issue", "create", "--title=v1.2.3 fix: title", "--body-file=-"]);
    const gl = (argv: string[]) => { const f = fakeEnv({ files, remote: "https://gitlab.com/grp/sub/proj.git" }); expect(run(argv, f)).toBe(0); return f.posts()[0]!; };
    expect(gl(["pr-comment", "8", "--body-file", "/b"]).args).toEqual(["mr", "note", "8", "--message=line one\nline two"]);
    expect(gl(["pr-body", "8", "--body-file", "/b"]).args).toEqual(["mr", "update", "8", "--description=line one\nline two"]);
    expect(gl(["pr-create", "--base", "main", "--title-file", "/t", "--body-file", "/b"]).args)
      .toEqual(["mr", "create", "--target-branch=main", "--title=v1.2.3 fix: title", "--description=line one\nline two", "--yes"]);
    expect(gl(["issue-create", "--title-file", "/t", "--body-file", "/b"]).args).toEqual(["issue", "create", "--title=v1.2.3 fix: title", "--description=line one\nline two", "--yes"]);
  });

  test("a target is a number or a URL of this repository on the same host", () => {
    const files = { "/b": "hello" };
    const ok = fakeEnv({ files });
    expect(run(["pr-comment", "https://github.com/Acme/widget/pull/42", "--body-file", "/b"], ok)).toBe(0);
    expect(ok.posts()[0]!.args[2]).toBe("42");
    for (const bad of ["https://evil.example/acme/widget/pull/42", "https://github.com/evil/x/pull/42", "https://github.com/acme/widget/issues/42", "--repo=evil/x", "12abc"]) {
      const f = fakeEnv({ files });
      expect(run(["pr-comment", bad, "--body-file", "/b"], f)).toBe(EXIT.usage);
      expect(f.posts()).toEqual([]);
    }
  });

  test("usage errors exit 64 and post nothing", () => {
    for (const argv of [[], ["pr-merge", "1"], ["pr-title", "1", "--body-file", "/b"], ["reply", "1", "--body-file", "/b"], ["pr-comment", "1", "--body-file", "/missing"], ["pr-title", "1", "--title-file", "/two"]]) {
      const f = fakeEnv({ files: { "/b": "x", "/two": "a\nb" } });
      expect(run(argv, f)).toBe(EXIT.usage);
      expect(f.posts()).toEqual([]);
    }
  });
});

describe("gstack-post owns the redaction scan", () => {
  test("a HIGH secret is refused, even with --confirm, and nothing is posted", () => {
    const f = fakeEnv({ files: { "/b": `see key ${AWS}\n` } });
    expect(run(["pr-comment", "1", "--body-file", "/b"], f)).toBe(EXIT.refused);
    expect(f.stdout()).toContain("HIGH RULE: aws.access_key LINE: 1 PART: body");
    expect(f.stdout()).not.toContain(AWS);
    expect(f.stderr()).toContain("aws.access_key");
    const g = fakeEnv({ files: { "/b": `see key ${AWS}\n` } });
    expect(run(["pr-comment", "1", "--body-file", "/b", "--confirm", "0".repeat(24)], g)).toBe(EXIT.refused);
    expect([...f.posts(), ...g.posts()]).toEqual([]);
  });

  test("a new issue holding an email, a phone number or confidential wording is not filed until the user confirms", () => {
    const f = fakeEnv({ files: { "/t": "Export job", "/b": "Ping jane.roe@acme-corp.io, phone +14155552671\nCONFIDENTIAL: ships in Q4.\n" }, visibility: "public" });
    expect(run(["issue-create", "--title-file", "/t", "--body-file", "/b"], f)).toBe(EXIT.confirm);
    for (const rule of ["pii.email", "pii.phone.e164", "legal.nda_marker"]) expect(f.stdout()).toContain(`RULE: ${rule} LINE:`);
    expect(f.posts()).toEqual([]);
  });

  test("MEDIUM posts nothing until the caller confirms with the token for those bytes", () => {
    const files = { "/b": "Ping jane.roe@acme-corp.io about it.\n" };
    const first = fakeEnv({ files, visibility: "public" });
    expect(run(["issue-comment", "9", "--body-file", "/b"], first)).toBe(EXIT.confirm);
    expect(first.stdout()).toContain("REPO_VISIBILITY: public");
    expect(first.stdout()).toContain("RULE: pii.email LINE: 1 PART: body");
    expect(first.stdout()).not.toContain("jane.roe");
    expect(first.posts()).toEqual([]);
    const t = token(first.stdout())!;
    expect(t).toMatch(/^[0-9a-f]{24}$/);
    const second = fakeEnv({ files, visibility: "public" });
    expect(run(["issue-comment", "9", "--body-file", "/b", "--confirm", t], second)).toBe(EXIT.posted);
    expect(second.posts()).toEqual([{ cmd: "gh", args: ["issue", "comment", "9", "--body-file=-"], input: files["/b"] }]);
  });

  test("changed bytes with the same rule and line need a new token", () => {
    const a = fakeEnv({ files: { "/b": "Ping jane.roe@acme-corp.io about it.\n" } });
    expect(run(["pr-comment", "9", "--body-file", "/b"], a)).toBe(EXIT.confirm);
    const old = token(a.stdout())!;
    const b = fakeEnv({ files: { "/b": "Ping john.doe@acme-corp.io about it.\n" } });
    expect(run(["pr-comment", "9", "--body-file", "/b", "--confirm", old], b)).toBe(EXIT.confirm);
    expect(b.stdout()).toContain("RULE: pii.email LINE: 1 PART: body");
    expect(token(b.stdout())).not.toBe(old);
    expect(b.stderr()).toContain("changed since that token");
    expect(b.posts()).toEqual([]);
  });

  test("the token is bound to the destination and operation", () => {
    const files = { "/b": "Ping jane.roe@acme-corp.io about it.\n" };
    const a = fakeEnv({ files });
    run(["pr-comment", "9", "--body-file", "/b"], a);
    const t = token(a.stdout())!;
    for (const argv of [["pr-comment", "10", "--body-file", "/b"], ["issue-comment", "9", "--body-file", "/b"], ["pr-body", "9", "--body-file", "/b"]]) {
      const f = fakeEnv({ files });
      expect(run([...argv, "--confirm", t], f)).toBe(EXIT.confirm);
      expect(f.posts()).toEqual([]);
    }
  });

  test("the repo's own release versions in prose are not public IPs; other dotted quads still need confirmation", () => {
    const repo = {
      "/repo/VERSION": "1.91.226.0\n",
      "/repo/CHANGELOG.md": "# Changelog\n\n## [Unreleased]\n\n## [1.91.191.0] - 2026-10-24\n- x\n\n## v1.91.190.0\n\n## [1.128.1.0 mirror]\n",
    };
    const clean = [
      "The receipt is written to a file (1.91.191.0).",
      "Since v1.91.226.0 the queue refuses a READY without it.",
      "1.91.191.0",
      "landed in release 1.91.190.0 and 1.91.226.0",
    ];
    for (const body of clean) {
      const f = fakeEnv({ files: { ...repo, "/b": body + "\n" }, root: "/repo", visibility: "public" });
      expect([body, run(["pr-comment", "12", "--body-file", "/b"], f)]).toEqual([body, EXIT.posted]);
      expect(f.posts()).toHaveLength(1);
    }
    const controls = [
      "resolver 8.8.8.8 answered",
      "egress is 203.0.113.7 in prod",
      "the mirror at 1.128.1.0 is ours",
      "host: 1.91.192.0",
    ];
    for (const body of controls) {
      const f = fakeEnv({ files: { ...repo, "/b": body + "\n" }, root: "/repo", visibility: "public" });
      expect([body, run(["pr-comment", "12", "--body-file", "/b"], f)]).toEqual([body, EXIT.confirm]);
      expect(f.stdout()).toContain("RULE: pii.ip_public LINE: 1 PART: body");
      expect(f.posts()).toEqual([]);
    }
    const elsewhere = fakeEnv({ files: { "/b": "The receipt is written to a file (1.91.191.0).\n" }, visibility: "public" });
    expect(run(["pr-comment", "12", "--body-file", "/b"], elsewhere)).toBe(EXIT.confirm);
    expect(elsewhere.stdout()).toContain("RULE: pii.ip_public LINE: 1 PART: body");
    const noVersion = fakeEnv({ files: { "/repo/VERSION": "2.4.0\n", "/b": "see (1.91.191.0)\n" }, root: "/repo", visibility: "public" });
    expect(run(["pr-comment", "12", "--body-file", "/b"], noVersion)).toBe(EXIT.confirm);
  });

  test("a receipt's all-digit tree hash and GitHub run ids in prose or link text are not phone numbers; real numbers still are", () => {
    const clean = [
      "SHIP_RECEIPT: pr=3424 head=abc tree=704992822996",
      "receipt tree 704992822996 verified",
      "head=193687123456 gated_tree=704992822996 predecessor=123456789012 (gate-reuse: eligible)",
      "cleared by run 19368712345",
      "see [run 19368712345](https://github.com/garrytan/gstack/actions/runs/19368712345) for the gate",
      "run #19368712345 is green",
    ];
    for (const body of clean) {
      const f = fakeEnv({ files: { "/b": body + "\n" }, visibility: "public" });
      expect([body, run(["pr-comment", "12", "--body-file", "/b"], f)]).toEqual([body, EXIT.posted]);
      expect(f.posts()).toHaveLength(1);
    }
    const controls = [
      "call +14155551234 for the on-call",
      "the id is 19368712345",
      "run 4155551234 answered",
      "tree=70499282299 is short",
      "subtree=704992822996 is not a receipt key",
    ];
    for (const body of controls) {
      const f = fakeEnv({ files: { "/b": body + "\n" }, visibility: "public" });
      expect([body, run(["pr-comment", "12", "--body-file", "/b"], f)]).toEqual([body, EXIT.confirm]);
      expect(f.stdout()).toContain("RULE: pii.phone.e164 LINE: 1 PART: body");
      expect(f.posts()).toEqual([]);
    }
  });

  // Value: protects=an 11-digit GitHub Actions run id written after a run word (run, screen, gate, backstop, bisect, rerun, dispatched, failed, passed,
  // with an optional ':' '#' '='), or chained after one with ",", "and", "&", "or" or "/" (a "(#1234)" between allowed), posts without a pii.phone.e164
  // confirmation, while a generic word (id, job, attempt, workflow) exempts nothing; fails_when=real receipts ("failed 40269992077 | rerun passed
  // 40287239206", "screen 40269992077 (#3434) and 40275443393 (#3453)", "gate 40323989742") need --confirm, "customer id 14155551234" or "job 40323989748"
  // posts unconfirmed, or a bare 11-digit number, a 10-digit national number or an E.164 number stops reporting;
  // why_new=the receipt-token test allowlists only "run <id>" and the /actions/runs/ URL; seam=none; no_claim=none beyond protects
  test("run ids next to run words, and the ids chained after them, are not phone numbers; a bare id, a national number and an E.164 number still are", () => {
    const clean = [
      "failed 40269992077 | rerun passed 40287239206",
      "screen 40269992077 (#3434) and 40275443393 (#3453)",
      "gate 40323989742",
      "gates: 40323989742, 40323989743 or 40323989744",
      "backstop=40323989742 bisect #40323989745",
      "dispatched 40323989742 / 40323989746 & 40323989747",
      "runs 40323989742 and 40323989753 (#3454), 40323989754",
    ];
    for (const body of clean) {
      const f = fakeEnv({ files: { "/b": body + "\n" }, visibility: "public" });
      expect([body, run(["pr-comment", "12", "--body-file", "/b"], f)]).toEqual([body, EXIT.posted]);
      expect(f.posts()).toHaveLength(1);
    }
    const controls = [
      "the id is 19368712345",
      "customer id 14155551234",
      "job 40323989748",
      "workflow 40323989742; attempt 40323989749; ids 40323989751, 40323989752",
      "40269992077 failed",
      "gate 40323989742. Then 40323989743 on its own",
      "gate 4155551234",
      "call +14155551234 for the on-call",
      "run +14155551234",
      "see 40323989742, 40323989743",
    ];
    for (const body of controls) {
      const f = fakeEnv({ files: { "/b": body + "\n" }, visibility: "public" });
      expect([body, run(["pr-comment", "12", "--body-file", "/b"], f)]).toEqual([body, EXIT.confirm]);
      expect(f.stdout()).toContain("RULE: pii.phone.e164 LINE: 1 PART: body");
      expect(f.posts()).toEqual([]);
    }
  });

  // Value: protects=the run list a CI carry or run clear prints (`runs=<id>/<attempt>,<id>/<attempt>`, lib/run-evidence.ts runReceiptFields) and a bare
  //   `actions/runs/<id>` path post without a pii.phone.e164 confirmation, while a phone number in prose next to them still needs one (GST-1227);
  //   fails_when=every run id after the first in a `runs=` list, or an `actions/runs/` path with no leading slash, needs --confirm, or the exemption
  //   swallows +1 415 555 0123 on the same line; why_new=the run-word test covers only the id right after the word; seam=fake run; no_claim=real gh
  test("run ids in a runs= list or an actions/runs/ path are not phone numbers; a phone number beside them still is", () => {
    const clean = [
      "CI_CARRY: cleared pregate.json/remote_gate run tree=704992822996 tests=412 runs=41629861819/1,41629861820/2 profiles=free-tests,windows-smoke heads=2f9d11a0c3e4 verified=2026-11-03T18:00:00.000Z",
      "carried run=41629861819/1,416298618201/3",
      "logs at garrytan/gstack actions/runs/41629861819/attempts/2",
    ];
    for (const body of clean) {
      const f = fakeEnv({ files: { "/b": body + "\n" }, visibility: "public" });
      expect([body, run(["pr-comment", "12", "--body-file", "/b"], f)]).toEqual([body, EXIT.posted]);
    }
    for (const body of ["call +1 415 555 0123 about runs=41629861819/1,41629861820/2", "runs=+14155550123/1", "runs=1/4155550123", "runs=4155550123", "runs=4155550123/1", "sales-actions/runs/4155550123"]) {
      const f = fakeEnv({ files: { "/b": body + "\n" }, visibility: "public" });
      expect([body, run(["pr-comment", "12", "--body-file", "/b"], f)]).toEqual([body, EXIT.confirm]);
      expect(f.stdout()).toContain("RULE: pii.phone.e164 LINE: 1 PART: body");
      expect(f.posts()).toEqual([]);
    }
  });

  // Value: protects=a ship receipt the writer renders (lib/ship-receipt.ts placeReceipt) posts through pr-body without a pii.phone.e164 confirmation
  //   when its run-id fields (ci_carried[].run, flaky_exception[].runs, issues.flakes[].run) hold GitHub Actions run ids (GST-2047), while a phone
  //   number in prose, beside the block, in any other receipt field, in a run-id field holding something other than a run id, or inside a forged, hand-written or malformed receipt block still needs one;
  //   fails_when=every ship tail with carried CI holds once per carried run, or the exemption reaches past the run-id values of a writer-rendered,
  //   schema-valid block (a run id copied into prose, a non-run-id key, a fake block); why_new=the run-word and runs= tests read prose, and the
  //   receipt's JSON puts a quote between the key and the id; seam=fake run; no_claim=real gh
  test("run ids in a writer-rendered receipt's run-id fields are not phone numbers; the same number anywhere else, or in a fake block, still is", () => {
    const CARRIED = [42574388503, 42574388504, 42574391177, 42574402011];
    const receipt = (extra: Partial<ShipReceipt> = {}) => orderReceipt({
      schema_version: 1, pr: 4200, head: "68b1d0560a3f4e2b9c7d1e5f8a2b3c4d5e6f7a8b", base: "main",
      ci_carried: CARRIED.map((run, i) => ({ lane: ["free-tests", "windows-smoke", "e2e-gate", "llm-judge"][i]!, run, attempt: i === 1 ? 2 : 1, tree: "9f2c4e1a7b3d5c8e0f6a2b4d6e8f0a1c3e5b7d9f" })),
      ...extra,
    });
    const body = (r: ShipReceipt, prose = "Narrows one false positive.") => placeReceipt(`## What changed\n\n${prose}\n`, r);
    const post = (text: string) => {
      const f = fakeEnv({ files: { "/b": text }, visibility: "public" });
      return { code: run(["pr-body", "4200", "--replace", "--body-file", "/b"], f), phones: f.stdout().split("\n").filter(l => l.startsWith("RULE: pii.phone.e164 ")), f };
    };
    const lineOf = (text: string, needle: string) => text.split("\n").findIndex(l => l.includes(needle)) + 1;

    const flaky = { flaky_exception: [{ lane: "free-tests", runs: ["42574388503/1", "42574388511/2"], cases: ["test/retry.test.ts::retries"], grant: "a-1", by: "Garry" }], issues: { fixes: [4100], refs: [], flakes: [{ issue: 4101, run: "42574388519" }] } };
    for (const text of [body(receipt()), body(receipt(flaky))]) {
      expect(extractReceipt(text)).toMatchObject({ found: true, errors: [] });
      const { code, phones, f } = post(text);
      expect([phones, code]).toEqual([[], EXIT.posted]);
      expect(f.posts()).toHaveLength(1);
    }

    const holds: Array<[string, string, string]> = [
      ["E.164 in prose", body(receipt(), "Call +14155552671 for the on-call."), "+14155552671"],
      ["bare 11-digit in prose", body(receipt(), "Call 14155552671 for the on-call."), "14155552671"],
      ["a carried run id copied into prose", body(receipt(), "Call 42574388503 after five."), "Call 42574388503"],
      ["thread field", body(receipt({ thread: "14155552671" })), "\"thread\": \"14155552671\""],
      ["ci_carried attempt", body(receipt({ ci_carried: [{ lane: "free-tests", run: 42574388503, attempt: 14155552671, tree: "9f2c4e1a7b3d" }] })), "\"attempt\": 14155552671"],
      ["ci_carried lane", body(receipt({ ci_carried: [{ lane: "+14155552671", run: 42574388503, attempt: 1, tree: "9f2c4e1a7b3d" }] })), "\"lane\": \"+14155552671\""],
      ["issues.flakes issue", body(receipt({ issues: { fixes: [], refs: [], flakes: [{ issue: 14155552671, run: "42574388519" }] } })), "\"issue\": 14155552671"],
      ["a phone-shaped issues.flakes run", body(receipt({ issues: { fixes: [], refs: [], flakes: [{ issue: 4101, run: "call 415-555-0100" }] } })), "call 415-555-0100"],
      ["a phone-shaped flaky_exception run", body(receipt({ flaky_exception: [{ lane: "free-tests", runs: ["call 415-555-0100"], cases: ["t"], grant: "a-1", by: "Garry" }] })), "call 415-555-0100"],
      ["a 10-digit ci_carried run", body(receipt({ ci_carried: [{ lane: "free-tests", run: 4155552671, attempt: 1, tree: "9f2c4e1a7b3d" }] })), "\"run\": 4155552671"],
      ["a 10-digit flaky_exception run", body(receipt({ flaky_exception: [{ lane: "free-tests", runs: ["4155552671"], cases: ["t"], grant: "a-1", by: "Garry" }] })), "\"4155552671\""],
      ["a 10-digit issues.flakes run", body(receipt({ issues: { fixes: [], refs: [], flakes: [{ issue: 4101, run: "4155552671" }] } })), "\"run\": \"4155552671\""],
      ["line before the block", body(receipt()).replace("```gstack-ship-receipt\n", "14155552671\n```gstack-ship-receipt\n"), "14155552671"],
      ["line after the block", body(receipt()).replace(/\n```\n/, "\n```\n+14155552671\n"), "+14155552671"],
    ];
    const forgedRun = (json: string) => "## What changed\n\nNarrows one false positive.\n\n```gstack-ship-receipt\n" + json + "\n```\n";
    const valid = receipt({ ci_carried: [{ lane: "free-tests", run: 14155552671, attempt: 1, tree: "9f2c4e1a7b3d" }] });
    holds.push(
      ["schema-invalid block", forgedRun(JSON.stringify({ schema_version: 1, ci_carried: valid.ci_carried }, null, 2)), "14155552671"],
      ["hand-written one-line block", forgedRun(JSON.stringify(valid)), "14155552671"],
      ["malformed JSON block", forgedRun(JSON.stringify(valid, null, 2).replace(/\n}$/, ",\n}")), "14155552671"],
      ["unclosed block", forgedRun(JSON.stringify(valid, null, 2)).replace(/\n```\n$/, "\n"), "14155552671"],
    );
    for (const [name, text, needle] of holds) {
      const { code, phones, f } = post(text);
      expect([name, phones, code]).toEqual([name, [`RULE: pii.phone.e164 LINE: ${lineOf(foldSections(text), needle)} PART: body`], EXIT.confirm]);
      expect(f.posts()).toEqual([]);
    }
  });

  // Value: protects=/ship's own receipt posts through pr-body without a pii.phone.e164 confirmation (gstack#4480): the writer-rendered block's
  //   run field holding a gstack-skill-start session id (<pid>-<epoch>-<8 hex>), its pregate and requires_remote values naming all-digit 12-hex
  //   shas, and the SHIP_RECEIPT:, CI_CARRY:, PREGATE: and READY_RECEIPT: lines the writers print (heads=, carried_from=, base_red=,
  //   ci_carried=<lane>:<run>/<attempt>), while a phone number in prose, in a non-receipt code block, in another field, in a field holding another
  //   shape, on a line without a receipt prefix or in a hand-written block still needs one; fails_when=every /ship body post with a 7-digit pid or
  //   an all-digit head prefix needs --confirm, or the exemption reaches past those exact values; why_new=the GST-2047 test covers only run-id
  //   fields, and the receipt lines' sha fields after heads=, carried_from= and base_red= were never allowlisted; seam=fake run; no_claim=real gh
  test("a ship receipt's session id, its sha fields and the receipt lines /ship prints are not phone numbers; a phone number anywhere else still is", () => {
    const HEAD = "2294465066182c2f99d64ba0016213463aaa0c14";
    const carry = "remote-gate tree=704992822996 tests=37713 skipped=105 " + runReceiptFields([{ run_id: 44231639842, run_attempt: 1, profile: "ci-reuse/free-tests", head_sha: HEAD } as RunEvidence], new Date("2026-11-18T03:48:28.588Z"));
    const receipt = (extra: Partial<ShipReceipt> = {}) => orderReceipt({
      schema_version: 1, pr: 4480, head: HEAD, base: "main", run: "1234567-1794900000-0a1b2c3d",
      pregate: "requires-remote cleared @704992822996 (8 checks, current for 229446506618)",
      requires_remote: [`pregate.json/remote_gate: ${carry}`],
      ci_carried: [{ lane: "free-tests", run: 44231639842, attempt: 1, tree: "704992822996ab" }],
      ...extra,
    });
    const summary = receiptSummaryLine({ ...receipt(), predecessor: "381726354901aa", carry: { from: "381726354901ffee" }, base_red: { base: "381726354901ffee" }, ci_carried: [{ lane: "free-tests", run: 44231639842, attempt: 1, tree: "t" }, { lane: "windows-smoke", run: 44231645300, attempt: 2, tree: "t" }] } as ShipReceipt);
    const lines = [summary, `CI_CARRY: accepted ${carry}`, `- CI_CARRY: cleared pregate.json/remote_gate ${carry}`, "PREGATE: requires-remote tree=704992822996 head=229446506618 checks=8 of 8", "READY_RECEIPT: .gstack/ready/acme-widget/4480-229446506618.json (ok)"];
    expect(summary).toContain("carried_from=381726354901 ci_carried=free-tests:44231639842/1,windows-smoke:44231645300/2 base_red=381726354901");
    const body = (r: ShipReceipt, prose = "Narrows one false positive.") => placeReceipt(`## What changed\n\n${prose}\n`, r);
    const post = (text: string) => {
      const f = fakeEnv({ files: { "/b": text }, visibility: "public" });
      return { code: run(["pr-body", "4480", "--replace", "--body-file", "/b"], f), phones: f.stdout().split("\n").filter(l => l.startsWith("RULE: pii.phone.e164 ")), f };
    };
    const lineOf = (text: string, needle: string) => text.split("\n").findIndex(l => l.includes(needle)) + 1;

    for (const text of [body(receipt()), body(receipt(), lines.join("\n"))]) {
      expect(extractReceipt(text)).toMatchObject({ found: true, errors: [] });
      const { code, phones, f } = post(text);
      expect([phones, code]).toEqual([[], EXIT.posted]);
      expect(f.posts()).toHaveLength(1);
    }

    const holds: Array<[string, string, string]> = [
      ["E.164 in prose", body(receipt(), "Call +14155552671 for the on-call."), "+14155552671"],
      ["a session id in a json code block", body(receipt(), '```json\n{ "run": "1234567-1794900000-0a1b2c3d" }\n```'), '{ "run": "1234567'],
      ["a number in a plain code block", body(receipt(), "```\ncall 14155552671\n```"), "call 14155552671"],
      ["heads= on a line without a receipt prefix", body(receipt(), "heads=229446506618 ran"), "heads=229446506618"],
      ["a phone on a receipt line", body(receipt(), "CI_CARRY: none (call +1 415 555 0123)"), "CI_CARRY: none"],
      ["a 10-digit ci_carried run on a receipt line", body(receipt(), "SHIP_RECEIPT: pr=4480 ci_carried=free-tests:4155552671/1"), "SHIP_RECEIPT: pr=4480 ci_carried"],
      ["a receipt line inside a plain code block", body(receipt(), "```text\nSHIP_RECEIPT: pr=4480 ci_carried=phone:14155552671/1\n```"), "SHIP_RECEIPT: pr=4480 ci_carried=phone"],
      ["a receipt line inside a tilde code block", body(receipt(), "~~~\nCI_CARRY: accepted heads=229446506618\n~~~"), "CI_CARRY: accepted heads"],
      ["a session id in the thread field", body(receipt({ thread: "1234567-1794900000-0a1b2c3d" })), '"thread": "1234567'],
      ["a phone in the run field", body(receipt({ run: "+14155552671" })), '"run": "+14155552671"'],
      ["a session id without its random suffix", body(receipt({ run: "1234567-1794900000" })), '"run": "1234567-1794900000"'],
      ["a phone in the pregate field", body(receipt({ pregate: "requires-remote cleared, call 415-555-0100" })), "call 415-555-0100"],
    ];
    holds.push(["hand-written one-line block", "## What changed\n\nOne fix.\n\n```gstack-ship-receipt\n" + JSON.stringify(receipt({ pregate: undefined, requires_remote: undefined, ci_carried: undefined })) + "\n```\n", '"run":"1234567']);
    for (const [name, text, needle] of holds) {
      const { code, phones, f } = post(text);
      expect([name, phones, code]).toEqual([name, [`RULE: pii.phone.e164 LINE: ${lineOf(foldSections(text), needle)} PART: body`], EXIT.confirm]);
      expect(f.posts()).toEqual([]);
    }
  });

  // Value: protects=a gstack-receipt-runs block's session ids (/ship's earlier runs) post through pr-comment and pr-body without a pii.phone.e164
  //   confirmation (gstack#4725), while a phone number in another field of the same line, a phone number, a truncated id or a session id under
  //   another key, a non-canonical line, a line whose head is missing or not a 40-hex sha, an unclosed block and the same id in prose still need
  //   one; fails_when=every /ship that rewrites a PR body holding earlier runs gets a false MEDIUM hold, or the exemption reaches past the exact
  //   run value of a canonical runs line; why_new=the #4480 test covers only the gstack-ship-receipt block; seam=fake gh; no_claim=real gh
  test("a runs block's session ids are not phone numbers; a phone number anywhere else in or around the block still is", () => {
    const HEAD_A = "abc123abc123abc123abc123abc123abc123abcd";
    const HEAD_B = "def456def456def456def456def456def456def0";
    const RUN_A = "4242424-1700000000-deadbeef";
    const RUN_B = "3454314-1795338725-c32255b8";
    const post = (args: string[], text: string, visibility: "public" | "private" = "private") => {
      const f = fakeEnv({ files: { "/b": text }, visibility });
      return { code: run([...args, "--body-file", "/b"], f), phones: f.stdout().split("\n").filter(l => l.startsWith("RULE: pii.phone.e164 ")), f };
    };
    const runsBlock = (...lines: string[]) => `Body.\n\n\`\`\`gstack-receipt-runs\n${lines.join("\n")}\n\`\`\`\n`;

    const comment = post(["pr-comment", "1"], runsBlock(JSON.stringify({ head: HEAD_A, version: "1.0.0.0", run: RUN_A }), JSON.stringify({ run: RUN_B, head: HEAD_B, mark: "stop" })));
    expect([comment.phones, comment.code, comment.f.posts().length]).toEqual([[], EXIT.posted, 1]);

    const first = placeReceipt("## What changed\n\nFirst run.\n", orderReceipt({ schema_version: 1, pr: 4725, head: HEAD_A, base: "main", version: "1.0.0.0", run: RUN_A }));
    const second = placeReceipt(first, orderReceipt({ schema_version: 1, pr: 4725, head: HEAD_B, base: "main", version: "1.0.0.0", run: RUN_B }));
    expect(second).toContain("```gstack-receipt-runs\n");
    const body = post(["pr-body", "4725", "--replace"], second, "public");
    expect([body.phones, body.code, body.f.posts().length]).toEqual([[], EXIT.posted, 1]);

    const holds: Array<[string, string, string]> = [
      ["a phone number in reason on a line with a valid run", runsBlock(JSON.stringify({ head: HEAD_A, run: RUN_A, mark: "abandoned", by: "ops", reason: "call +14155552671" })), "call +14155552671"],
      ["a phone number as the run", runsBlock(JSON.stringify({ head: HEAD_A, run: "+14155552671" })), '"+14155552671"'],
      ["a truncated session id", runsBlock(JSON.stringify({ head: HEAD_A, run: "4242424-1700000000" })), '"4242424-1700000000"'],
      ["a session id under another key", runsBlock(JSON.stringify({ head: HEAD_A, run: "ship-1", grant: RUN_A })), RUN_A],
      ["a session id nested under review_loop", runsBlock(JSON.stringify({ head: HEAD_A, review_loop: { run: RUN_A } })), RUN_A],
      ["a non-canonical spaced line", runsBlock(`{ "head": "${HEAD_A}", "run": "${RUN_A}" }`), RUN_A],
      ["a duplicated run key", runsBlock(`{"head":"${HEAD_A}","run":"${RUN_A}","run":"${RUN_B}"}`), RUN_A],
      ["a line missing head", runsBlock(JSON.stringify({ version: "1.0.0.0", run: RUN_A })), RUN_A],
      ["a head that is not a 40-hex sha", runsBlock(JSON.stringify({ head: "main", run: RUN_A })), RUN_A],
      ["an unclosed runs block", `Body.\n\n\`\`\`gstack-receipt-runs\n${JSON.stringify({ head: HEAD_A, run: RUN_A })}\n`, RUN_A],
      ["a session id in prose after the block", runsBlock(JSON.stringify({ head: HEAD_A, run: RUN_B })) + `\nRun ${RUN_A} failed.\n`, `Run ${RUN_A}`],
      ["a runs block inside another fence", `Body.\n\n\`\`\`\`markdown\n\`\`\`gstack-receipt-runs\n${JSON.stringify({ head: HEAD_A, run: RUN_A })}\n\`\`\`\n\`\`\`\`\n`, RUN_A],
      ["a session id in a json block", `Body.\n\n\`\`\`json\n${JSON.stringify({ head: HEAD_A, run: RUN_A })}\n\`\`\`\n`, RUN_A],
    ];
    for (const [name, text, needle] of holds) {
      const { code, phones, f } = post(["pr-comment", "1"], text);
      const line = text.split("\n").findIndex(l => l.includes(needle)) + 1;
      expect([name, [...new Set(phones)], code, f.posts()]).toEqual([name, [`RULE: pii.phone.e164 LINE: ${line} PART: body`], EXIT.confirm, []]);
    }
  });

  // Value: protects=a /ship session id that also reads as a Luhn-valid card number (about 1 in 10) posts without a pii.cc confirmation when it is
  //   the run of a runs-block line or of the ship receipt (gstack#4725, gstack#4480), while a card number in another field of the same line, a card
  //   number as the run, and the same id in prose or in a json block still need one; fails_when=about one /ship body in ten still gets a false
  //   MEDIUM hold, or the card exemption reaches past the exact run value; why_new=the runs-block and #4480 tests cover pii.phone.e164 only;
  //   seam=fake gh; no_claim=real gh
  test("a session id that reads as a card number is skipped only as the run of a runs line or the receipt", () => {
    const HEAD_A = "abc123abc123abc123abc123abc123abc123abcd";
    const CARD_RUN = "4242405-1795338725-c32255b8";
    const DIGIT_RUN = "99999-1795338725-12345678";
    const post = (args: string[], text: string) => {
      const f = fakeEnv({ files: { "/b": text }, visibility: "public" });
      return { code: run([...args, "--body-file", "/b"], f), cards: () => f.stdout().split("\n").filter(l => l.startsWith("RULE: pii.cc ")), f };
    };
    const runsBlock = (...lines: string[]) => `Body.\n\n\`\`\`gstack-receipt-runs\n${lines.join("\n")}\n\`\`\`\n`;
    const receiptBody = (runId: string) => placeReceipt("## What changed\n\nOne fix.\n", orderReceipt({ schema_version: 1, pr: 4725, head: HEAD_A, base: "main", version: "1.0.0.0", run: runId }));

    for (const text of [runsBlock(JSON.stringify({ head: HEAD_A, run: CARD_RUN }), JSON.stringify({ head: HEAD_A, run: DIGIT_RUN, mark: "stop" })), receiptBody(CARD_RUN), receiptBody(DIGIT_RUN)]) {
      const p = post(["pr-body", "4725", "--replace"], text);
      expect([p.cards(), p.code, p.f.posts().length]).toEqual([[], EXIT.posted, 1]);
    }

    const holds: Array<[string, string, string]> = [
      ["a card number in reason on a line with a valid run", runsBlock(JSON.stringify({ head: HEAD_A, run: CARD_RUN, mark: "abandoned", by: "ops", reason: "card 4111111111111111" })), "card 4111111111111111"],
      ["a card number as a runs line's run", runsBlock(JSON.stringify({ head: HEAD_A, run: "4111111111111111" })), '"4111111111111111"'],
      ["a spaced card number as a runs line's run", runsBlock(JSON.stringify({ head: HEAD_A, run: "4111 1111 1111 1111" })), '"4111 1111'],
      ["a card number as the receipt's run", receiptBody("4111111111111111"), '"run": "4111111111111111"'],
      ["the session id in prose after the block", runsBlock(JSON.stringify({ head: HEAD_A, run: DIGIT_RUN })) + `\nRun ${CARD_RUN} failed.\n`, `Run ${CARD_RUN}`],
      ["the session id in a json block", `Body.\n\n\`\`\`json\n${JSON.stringify({ head: HEAD_A, run: CARD_RUN })}\n\`\`\`\n`, CARD_RUN],
    ];
    for (const [name, text, needle] of holds) {
      const p = post(["pr-comment", "1"], text);
      const line = text.split("\n").findIndex(l => l.includes(needle)) + 1;
      expect([name, [...new Set(p.cards())], p.code, p.f.posts()]).toEqual([name, [`RULE: pii.cc LINE: ${line} PART: body`], EXIT.confirm, []]);
    }
  });

  // Value: protects=a private PR's Approvals table (renderRecord, full mode) posts through pr-body without a pii.phone.e164 confirmation when a
  //   fix-check grant row recorded before GST-3562 part 4 (an old row still renders) has a Covers cell naming a run id like 507-7192673 (GST-3246, trail-read row 8), while the same digits in that row's
  //   Asked or Exact words cell, in prose, or in a table no Source footer closes still need one; fails_when=every private /ship body with such a
  //   grant needs --confirm, or the exemption reaches past the stop= token of a renderer-shaped table; seam=fake run; no_claim=real gh
  test("a fix-check grant's run id in a rendered Approvals table is no phone number; the same digits anywhere else still are", () => {
    const HEAD = "2294465066182c2f99d64ba0016213463aaa0c14";
    const loc: StoreLocation = { file: "/x", branch: "fix-undo-line", slug: "acme-widget", ephemeral: false };
    const grant = (reason: string, words = "one fix round") => {
      const row = buildRow({ scope: `review_round_grant ${HEAD} pr=507 kind=fix-check stop=507-7192673 findings=p2/outside-voice#3`, ask: `review_round_grant fix-check at ${HEAD} for pr 507: ${reason}`, words, by: "GStack Minder (GSTA-36)" }, loc.branch);
      if ("code" in row) throw new Error(row.message);
      return row;
    };
    const table = (rows: ApprovalRow[]) => renderRecord({ rows, state: "present", restored: false }, loc, { mode: "full" });
    const post = (text: string) => {
      const f = fakeEnv({ files: { "/b": text }, visibility: "private" });
      return { code: run(["pr-body", "507", "--replace", "--body-file", "/b"], f), phones: f.stdout().split("\n").filter(l => l.startsWith("RULE: pii.phone.e164 ")), f };
    };
    const lineOf = (text: string, needle: string) => text.split("\n").findIndex(l => l.includes(needle)) + 1;
    const ok = `## What changed\n\nFixes the undo line.\n\n${table([grant("the undo line names the wrong migration")])}`;
    expect(ok).toContain("stop=507-7192673 findings=p2/outside-voice#3 |");
    const clean = post(ok);
    expect([clean.phones, clean.code]).toEqual([[], EXIT.posted]);
    expect(clean.f.posts()).toHaveLength(1);

    const footerless = table([grant("the undo line names the wrong migration")]).replace(/\nSource: gstack-approvals record for .*\n/, "\n");
    const holds: Array<[string, string, string]> = [
      ["the digits in prose", ok + "\nCall 507-7192673 for the on-call.\n", "Call 507-7192673"],
      ["the digits in the Asked cell", ok.replace("the undo line names the wrong migration", "call 507-7192673 later"), "call 507-7192673"],
      ["a table no Source footer closes", `## What changed\n\n${footerless}`, "stop=507-7192673"],
    ];
    for (const [name, text, needle] of holds) {
      const { code, phones, f } = post(text);
      expect([name, phones, code]).toEqual([name, [`RULE: pii.phone.e164 LINE: ${lineOf(foldSections(text), needle)} PART: body`], EXIT.confirm]);
      expect(f.posts()).toEqual([]);
    }
  });

  // Value: protects=a LOW privacy finding (a home path) is a stderr note and never holds a post, while a credential still refuses even inside a
  //   writer-rendered receipt block, whose exemption covers only its run ids (GST-2047); fails_when=a home path needs --confirm, or a key in a
  //   receipt field posts or only asks for confirmation; why_new=no test pinned LOW as non-holding or a key inside a generated block; seam=fake
  //   run; no_claim=real gh
  test("a LOW home path only notes; a key still refuses, inside a writer-rendered receipt too", () => {
    const low = fakeEnv({ files: { "/b": "logs are under /home/garry/work/run.log\n" }, visibility: "public" });
    expect(run(["pr-body", "12", "--replace", "--body-file", "/b"], low)).toBe(EXIT.posted);
    expect(low.stderr()).toContain("note: LOW RULE: internal.user_path LINE: 1 PART: body");
    const receipt = (extra: Partial<ShipReceipt>) => placeReceipt("## What changed\n\nOne fix.\n", orderReceipt({ schema_version: 1, pr: 12, head: "68b1d0560a3f4e2b9c7d1e5f8a2b3c4d5e6f7a8b", base: "main", ci_carried: [{ lane: "free-tests", run: 42574388503, attempt: 1, tree: "9f2c4e1a7b3d" }], ...extra }));
    for (const body of [receipt({ thread: AWS }), receipt({ flaky_exception: [{ lane: "free-tests", runs: [AWS], cases: ["t"], grant: "a-1", by: "Garry" }] })]) {
      expect(extractReceipt(body)).toMatchObject({ found: true, errors: [] });
      const f = fakeEnv({ files: { "/b": body }, visibility: "public" });
      expect(run(["pr-body", "12", "--replace", "--body-file", "/b"], f)).toBe(EXIT.refused);
      expect(f.stdout()).toMatch(/^HIGH RULE: aws\./m);
      expect(f.posts()).toEqual([]);
    }
  });

  test("the title is scanned too, and the pusher's own email is not a finding", () => {
    const f = fakeEnv({ files: { "/t": "v1 fix for jane.roe@acme-corp.io", "/b": "body" } });
    expect(run(["pr-create", "--base", "main", "--title-file", "/t", "--body-file", "/b"], f)).toBe(EXIT.confirm);
    expect(f.stdout()).toContain("RULE: pii.email LINE: 1 PART: title");
    const own = fakeEnv({ files: { "/b": "Ping jane.roe@acme-corp.io" }, email: "jane.roe@acme-corp.io" });
    expect(run(["pr-comment", "1", "--body-file", "/b"], own)).toBe(EXIT.posted);
  });
});

describe("gstack-post --attribute labels a comment, opt-in and off by default", () => {
  const CALLOUT = "> [!NOTE]\n> 🤖 **Claude Opus on behalf of octocat**\n\n";
  test("without the flag the body is sent exactly as written", () => {
    const f = fakeEnv({ files: { "/b": "Fixed in abc123.\n" } });
    expect(run(["pr-comment", "12", "--body-file", "/b"], f)).toBe(EXIT.posted);
    expect(f.posts()[0]!.input).toBe("Fixed in abc123.\n");
    expect(f.stdout()).not.toContain("attributed");
  });

  test("with the flag every comment operation opens with the callout and the body follows unchanged", () => {
    expect(attributionCallout("Claude Opus on behalf of octocat")).toBe(CALLOUT);
    const body = "Fixed in abc123.\n";
    const cases: Array<[string[], string[]]> = [
      [["pr-comment", "12"], ["pr", "comment", "12", "--body-file=-"]],
      [["issue-comment", "3"], ["issue", "comment", "3", "--body-file=-"]],
      [["reply", "4", "--to", "991"], ["api", "--method=POST", "repos/{owner}/{repo}/pulls/4/comments/991/replies", "--field=body=@-"]],
    ];
    for (const [argv, args] of cases) {
      const f = fakeEnv({ files: { "/b": body } });
      expect(run([...argv, "--body-file", "/b", "--attribute", "Claude Opus on behalf of octocat"], f)).toBe(EXIT.posted);
      expect(f.posts()).toEqual([{ cmd: "gh", args, input: CALLOUT + body }]);
      expect(f.stdout()).toContain(`POSTED: ${argv[0]} ${argv[1]} (attributed: Claude Opus on behalf of octocat)`);
    }
    const gl = fakeEnv({ files: { "/b": body }, remote: "https://gitlab.com/grp/proj.git" });
    expect(run(["pr-comment", "8", "--body-file", "/b", "--attribute", "Claude Opus on behalf of octocat"], gl)).toBe(EXIT.posted);
    expect(gl.posts()[0]!.args).toEqual(["mr", "note", "8", `--message=${CALLOUT}${body}`]);
  });

  test("the scan and the confirmation token cover the callout bytes too", () => {
    const files = { "/b": "Ping jane.roe@acme-corp.io about it.\n" };
    const first = fakeEnv({ files, visibility: "public" });
    expect(run(["pr-comment", "9", "--body-file", "/b", "--attribute", "GPT on behalf of octocat"], first)).toBe(EXIT.confirm);
    expect(first.stdout()).toContain("RULE: pii.email LINE: 1 PART: body");
    const t = token(first.stdout())!;
    const plain = fakeEnv({ files, visibility: "public" });
    expect(run(["pr-comment", "9", "--body-file", "/b"], plain)).toBe(EXIT.confirm);
    expect(token(plain.stdout())).not.toBe(t);
    const other = fakeEnv({ files, visibility: "public" });
    expect(run(["pr-comment", "9", "--body-file", "/b", "--attribute", "GPT on behalf of someone-else", "--confirm", t], other)).toBe(EXIT.confirm);
    expect(other.posts()).toEqual([]);
    const second = fakeEnv({ files, visibility: "public" });
    expect(run(["pr-comment", "9", "--body-file", "/b", "--attribute", "GPT on behalf of octocat", "--confirm", t], second)).toBe(EXIT.posted);
    expect(second.posts()[0]!.input).toBe(attributionCallout("GPT on behalf of octocat") + files["/b"]);
    const secret = fakeEnv({ files: { "/b": "ok\n" } });
    expect(run(["pr-comment", "9", "--body-file", "/b", "--attribute", `key ${AWS}`], secret)).toBe(EXIT.refused);
    expect(secret.stdout()).toContain("HIGH RULE: aws.access_key LINE: 1 PART: attribute");
    expect(secret.posts()).toEqual([]);
  });

  test("the flag is refused on non-comment operations and for empty or multi-line text", () => {
    const files = { "/t": "v1.2.3 fix: title", "/b": "body" };
    for (const argv of [
      ["pr-body", "5", "--body-file", "/b", "--attribute", "x on behalf of y"],
      ["pr-title", "5", "--title-file", "/t", "--attribute", "x on behalf of y"],
      ["pr-create", "--base", "main", "--title-file", "/t", "--body-file", "/b", "--attribute", "x on behalf of y"],
      ["issue-create", "--title-file", "/t", "--body-file", "/b", "--attribute", "x on behalf of y"],
      ["pr-comment", "5", "--body-file", "/b", "--attribute", "   "],
      ["pr-comment", "5", "--body-file", "/b", "--attribute", "two\nlines"],
      ["pr-comment", "5", "--body-file", "/b", "--attribute", "x".repeat(201)],
      ["pr-comment", "5", "--body-file", "/b", "--attribute"],
    ]) {
      const f = fakeEnv({ files });
      expect(run(argv, f), argv.join(" ")).toBe(EXIT.usage);
      expect(f.posts()).toEqual([]);
    }
  });
});

describe("gstack-post reports CLI failures and repairs known edit failures", () => {
  test("a failed gh call exits 3", () => {
    const f = fakeEnv({ files: { "/b": "hi" }, respond: c => (c.cmd === "gh" && c.args[0] === "pr" ? { status: 1, stderr: "HTTP 404" } : undefined) });
    expect(run(["pr-comment", "1", "--body-file", "/b"], f)).toBe(EXIT.cliFailed);
    expect(f.stderr()).toContain("HTTP 404");
  });

  test("the projectCards GraphQL failure falls back to the REST PATCH with the same bytes", () => {
    const f = fakeEnv({ files: { "/b": "new body" }, respond: c => (c.args[1] === "edit" ? { status: 1, stderr: "GraphQL: repository.pullRequest.projectCards is deprecated" } : undefined) });
    expect(run(["pr-body", "6", "--body-file", "/b"], f)).toBe(EXIT.posted);
    expect(f.posts().at(-1)).toEqual({ cmd: "gh", args: ["api", "--method=PATCH", "repos/{owner}/{repo}/pulls/6", "--field=body=@-", "--silent"], input: "new body" });
  });

  test("a title that does not read back is retried once, then reported", () => {
    let views = 0;
    const f = fakeEnv({ files: { "/t": "v2 feat: x" }, respond: c => (c.args[1] === "view" ? { status: 0, stdout: views++ === 0 ? "old\n" : "v2 feat: x\n" } : undefined) });
    expect(run(["pr-title", "2", "--title-file", "/t"], f)).toBe(EXIT.posted);
    expect(f.posts().filter(c => c.args[1] === "edit")).toHaveLength(2);
    const stuck = fakeEnv({ files: { "/t": "v2 feat: x" }, respond: c => (c.args[1] === "view" ? { status: 0, stdout: "old\n" } : undefined) });
    expect(run(["pr-title", "2", "--title-file", "/t"], stuck)).toBe(EXIT.cliFailed);
  });

  test("an unrecognized remote host asks gh for the repository URL", () => {
    const f = fakeEnv({ files: { "/b": "hi" }, remote: "https://proxy.internal/acme/widget.git", respond: c => (c.args[0] === "repo" && c.cmd === "gh" ? { status: 0, stdout: "https://github.com/acme/widget\n" } : undefined) });
    expect(run(["pr-comment", "https://github.com/acme/widget/pull/3", "--body-file", "/b"], f)).toBe(EXIT.posted);
    expect(f.posts()[0]!.args.slice(0, 3)).toEqual(["pr", "comment", "3"]);
  });
});

describe("gstack-post pr-body merges the PR body by section", () => {
  const RECEIPT = (head: string) => "```gstack-ship-receipt\n{\n  \"schema_version\": 1,\n  \"pr\": \"5\",\n  \"head\": \"" + head + "\"\n}\n```\n";
  const CURRENT = RECEIPT("aaaa") + "\n## What changed\n\n- the old summary\n\n## Why\n\nBecause.\n\n## Approvals\n\n- owner: do it\n";
  const withBody = (current: string, files: Record<string, string>) => fakeEnv({
    files,
    respond: c => (c.cmd === "gh" && c.args[1] === "view" && c.args.includes("body") ? { status: 0, stdout: current + "\n" } : undefined),
  });
  const sent = (f: ReturnType<typeof fakeEnv>) => f.posts().find(c => c.args[1] === "edit")!;

  // Value: protects=a pr-body post holding one section replaces only that section: same-titled sections (case-insensitively) are replaced in place, the
  // receipt block is its own section, sections the new body lacks are kept, new sections are appended, and one stderr line names each group;
  // fails_when=pr-body overwrites the whole body (a "## What changed"-only post wipes Why, Approvals and the receipt), the receipt is folded into the
  // section before it, or the merge changes the kept sections' bytes; why_new=pr-body was a plain overwrite; seam=the fake run answers gh pr view --json body;
  // no_claim=real gh (unit through runPost)
  test("a first-section-only body keeps the other sections and the receipt; a same-titled section is replaced in place; new sections are appended", () => {
    const f = withBody(CURRENT, { "/b": "## What Changed\n\n- the new summary\n" });
    expect(run(["pr-body", "5", "--body-file", "/b"], f)).toBe(EXIT.posted);
    expect(sent(f).input).toBe(foldSections(RECEIPT("aaaa") + "\n## What Changed\n\n- the new summary\n\n## Why\n\nBecause.\n\n## Approvals\n\n- owner: do it\n"));
    expect(f.stderr()).toBe("gstack-post: pr-body merged by section: replaced What changed; kept ship receipt, Why, Approvals; added none\n");
    expect(f.calls.find(c => c.cmd === "gh" && c.args[1] === "view")!.args).toEqual(["pr", "view", "5", "--json", "body", "--jq", ".body"]);

    const receipt = withBody(CURRENT, { "/b": RECEIPT("bbbb") });
    expect(run(["pr-body", "5", "--body-file", "/b"], receipt)).toBe(EXIT.posted);
    expect(sent(receipt).input).toBe(foldSections(CURRENT.replace(RECEIPT("aaaa"), RECEIPT("bbbb"))));
    expect(receipt.stderr()).toBe("gstack-post: pr-body merged by section: replaced ship receipt; kept What changed, Why, Approvals; added none\n");

    const added = withBody(CURRENT, { "/b": "## Why\n\nStill because.\n\n## Tests\n\n- one\n" });
    expect(run(["pr-body", "5", "--body-file", "/b"], added)).toBe(EXIT.posted);
    expect(sent(added).input).toBe(foldSections(RECEIPT("aaaa") + "\n## What changed\n\n- the old summary\n\n## Why\n\nStill because.\n\n## Approvals\n\n- owner: do it\n\n## Tests\n\n- one\n"));
    expect(added.stderr()).toBe("gstack-post: pr-body merged by section: replaced Why; kept ship receipt, What changed, Approvals; added Tests\n");

    const fenced = withBody("## Notes\n\n```md\n## not a heading\n```\n\n## Why\n\nold\n", { "/b": "## Why\n\nnew\n" });
    expect(run(["pr-body", "5", "--body-file", "/b"], fenced)).toBe(EXIT.posted);
    expect(sent(fenced).input).toBe(foldSections("## Notes\n\n```md\n## not a heading\n```\n\n## Why\n\nnew\n"));
  });

  // Value: protects=re-posting an already-folded body (the live body, or gstack-post fold output) replaces each section once instead of keeping the
  // old sections beside it; fails_when=the incoming folds are read as leading text and every section ends up twice; why_new=GST-2737 review (granted fix-check)
  test("a folded incoming body replaces the folded sections it names; nothing is duplicated", () => {
    const current = foldSections("Opening.\n\n## Tests\n\nOld\n\n## Why\n\nBecause.\n");
    const f = withBody(current, { "/b": foldSections("Opening.\n\n## Tests\n\nNew\n") });
    expect(run(["pr-body", "5", "--body-file", "/b"], f)).toBe(EXIT.posted);
    expect(sent(f).input).toBe(foldSections("Opening.\n\n## Tests\n\nNew\n\n## Why\n\nBecause.\n"));
    expect(f.stderr()).toContain("replaced leading text, Tests; kept Why");
  });

  // Value: protects=a fence closes only on a run of its own character at least as long as the opener with nothing after it, so a ``` line inside a
  // ```` block, a ```js line and a ~~~ line close nothing and the headings inside stay kept bytes, and a receipt fence that never closes is an unclosed
  // fence rather than a receipt that swallows the sections after it; fails_when=a longer or info-string fence closes early and a heading inside the
  // block is replaced (dropping the block's own closing fence and the sections after it), or an unclosed receipt fence loses ## Approvals;
  // why_new=the fenced case above covers only a three-backtick block closed by its own fence; seam=fake run; no_claim=real gh
  test("longer fences, info-string closers and an unclosed receipt fence never expose a heading inside them to the merge", () => {
    const long = "## Notes\n\n````md\n```\n## Tests\nfake\n```\n````\n\n## Tests\n\nold\n";
    const four = withBody(long, { "/b": "## Tests\n\nnew\n" });
    expect(run(["pr-body", "5", "--body-file", "/b"], four)).toBe(EXIT.posted);
    expect(sent(four).input).toBe(foldSections("## Notes\n\n````md\n```\n## Tests\nfake\n```\n````\n\n## Tests\n\nnew\n"));
    expect(four.stderr()).toBe("gstack-post: pr-body merged by section: replaced Tests; kept Notes; added none\n");

    const info = withBody("## Notes\n\n```sh\n```js\n## Tests\n~~~\n```\n\n## Tests\n\nold\n", { "/b": "## Tests\n\nnew\n" });
    expect(run(["pr-body", "5", "--body-file", "/b"], info)).toBe(EXIT.posted);
    expect(sent(info).input).toBe(foldSections("## Notes\n\n```sh\n```js\n## Tests\n~~~\n```\n\n## Tests\n\nnew\n"));

    const unclosed = "```gstack-ship-receipt\nSHIP_RECEIPT: pr=5 head=aaaa\n\n## Summary\n\nold\n\n## Approvals\n\n- owner: do it\n";
    const open = withBody(unclosed, { "/b": RECEIPT("bbbb") + "\n## Summary\n\nnew\n" });
    expect(run(["pr-body", "5", "--body-file", "/b"], open)).toBe(EXIT.posted);
    expect(sent(open).input).toBe(foldSections(RECEIPT("bbbb") + "\n" + unclosed + "\n## Summary\n\nnew\n"));
    expect(open.stderr()).toBe("gstack-post: pr-body merged by section: replaced none; kept unclosed receipt fence; added ship receipt, Summary\n");

    const prose = withBody(unclosed, { "/b": "Updated introduction\n\n## Summary\n\nnew\n" });
    expect(run(["pr-body", "5", "--body-file", "/b"], prose)).toBe(EXIT.posted);
    expect(sent(prose).input).toBe(foldSections("Updated introduction\n\n" + unclosed + "\n## Summary\n\nnew\n"));

    const inside = withBody("Intro\n\n## Notes\n\n" + unclosed, { "/b": "New intro\n\n## Notes\n\nnew notes\n\n## Approvals\n\n- owner: still\n" });
    expect(run(["pr-body", "5", "--body-file", "/b"], inside)).toBe(EXIT.posted);
    expect(sent(inside).input).toBe(foldSections("New intro\n\n## Notes\n\nnew notes\n\n" + unclosed + "\n## Approvals\n\n- owner: still\n"));
    expect(inside.stderr()).toBe("gstack-post: pr-body merged by section: replaced leading text, Notes; kept unclosed receipt fence; added Approvals\n");

    const after = withBody(RECEIPT("aaaa") + "\n## Why\n\nold\n\n" + unclosed, { "/b": RECEIPT("bbbb") + "\n## Why\n\nnew\n" });
    expect(run(["pr-body", "5", "--body-file", "/b"], after)).toBe(EXIT.posted);
    expect(sent(after).input).toBe(foldSections(RECEIPT("bbbb") + "\n## Why\n\nnew\n\n" + unclosed));
    expect(after.stderr()).toBe("gstack-post: pr-body merged by section: replaced ship receipt, Why; kept unclosed receipt fence; added none\n");
  });

  // Value: protects=a full post (a receipt above its first heading, as /ship composes it) owns the text between the receipt and the first heading
  // (GST-412): a stale note there is dropped and named on stderr with its first line, the file's own text under its receipt takes its place, the
  // opening text above the receipt is kept unless the file brings its own (GST-1227), a receipt-only or text-only file keeps the older merge, a repost
  // is byte-identical and an attribution callout is never doubled; fails_when=pr-body keeps a stale note under the receipt after /ship reposts the
  // sections, or drops the opening text the file does not rewrite; why_new=lead text was kept unless the file brought its own; seam=fake run;
  // no_claim=real gh
  test("a full post replaces the text under the receipt, keeps the opening text it does not rewrite, and names each dropped piece", () => {
    const intro = "Draft intro from gh pr create, long enough to need truncation in the summary line\nsecond line\n\n";
    const stale = withBody(intro + CURRENT, { "/b": RECEIPT("bbbb") + "\n## What changed\n\n- new\n" });
    expect(run(["pr-body", "5", "--body-file", "/b"], stale)).toBe(EXIT.posted);
    expect(sent(stale).input).toBe(foldSections(intro + RECEIPT("bbbb") + "\n## What changed\n\n- new\n\n## Why\n\nBecause.\n\n## Approvals\n\n- owner: do it\n"));
    expect(stale.stderr()).toBe("gstack-post: pr-body merged by section: replaced ship receipt, What changed; kept leading text, Why, Approvals; added none\n");

    const between = withBody(RECEIPT("aaaa") + "Old note under the receipt\n\n## What changed\n\n- old\n", { "/b": RECEIPT("bbbb") + "## What changed\n\n- new\n" });
    expect(run(["pr-body", "5", "--body-file", "/b"], between)).toBe(EXIT.posted);
    expect(sent(between).input).toBe(foldSections(RECEIPT("bbbb") + "\n## What changed\n\n- new\n"));
    expect(between.stderr()).toBe("gstack-post: pr-body merged by section: replaced ship receipt, What changed; kept none; added none; dropped trailing text (\"Old note under the receipt\")\n");

    const own = withBody("Stale intro\n\n" + RECEIPT("aaaa") + "Stale note\n\n## Why\n\nold\n", { "/b": "Fresh intro\n\n" + RECEIPT("bbbb") + "Fresh note\n\n## Why\n\nnew\n" });
    expect(run(["pr-body", "5", "--body-file", "/b"], own)).toBe(EXIT.posted);
    expect(sent(own).input).toBe(foldSections("Fresh intro\n\n" + RECEIPT("bbbb") + "\nFresh note\n\n## Why\n\nnew\n"));
    expect(foldSections(mergeBodySections(unfoldSections(sent(own).input!), "Fresh intro\n\n" + RECEIPT("bbbb") + "Fresh note\n\n## Why\n\nnew\n").body)).toBe(sent(own).input!);
    expect(own.stderr()).toBe("gstack-post: pr-body merged by section: replaced leading text, ship receipt, trailing text, Why; kept none; added none\n");
  });

  // Value: protects=a full post keeps the PR's opening text (a Capy badge block and a paragraph above the first heading) byte for byte, lands a new
  //   receipt right after it, and keeps a badge block that ends the body after the section above it is rewritten, on the first post and on a repost
  //   (GST-1227); fails_when=pr-body drops the opening paragraph and the badge (truther#1174), a new receipt lands above them so the next post drops them
  //   as a note under the receipt, or the trailing badge leaves with the section it follows; why_new=the GST-412 tests read every opening line as a
  //   stale intro; seam=fake run; no_claim=real gh
  test("a full post keeps the opening text and a badge block above the first heading or at the end of the body byte for byte", () => {
    const BADGE = "<!-- capy-badge:start -->\n[![Capy](https://capy.ai/badge.svg)](https://capy.ai)\n<!-- capy-badge:end -->\n";
    const PREAMBLE = BADGE + "\nThis PR stops the login retry from looping.\n\n";
    const first = withBody(PREAMBLE + "## What changed\n\n- the old summary\n\n## Why\n\nBecause.\n", { "/b": RECEIPT("bbbb") + "\n## What changed\n\n- new\n" });
    expect(run(["pr-body", "5", "--body-file", "/b"], first)).toBe(EXIT.posted);
    expect(sent(first).input).toBe(foldSections(PREAMBLE + RECEIPT("bbbb") + "\n## What changed\n\n- new\n\n## Why\n\nBecause.\n"));
    expect(first.stderr()).toBe("gstack-post: pr-body merged by section: replaced What changed; kept leading text, Why; added ship receipt\n");

    const again = withBody(sent(first).input!, { "/b": RECEIPT("cccc") + "\n## What changed\n\n- newer\n" });
    expect(run(["pr-body", "5", "--body-file", "/b"], again)).toBe(EXIT.posted);
    expect(sent(again).input).toBe(foldSections(PREAMBLE + RECEIPT("cccc") + "\n## What changed\n\n- newer\n\n## Why\n\nBecause.\n"));
    expect(again.stderr()).toBe("gstack-post: pr-body merged by section: replaced ship receipt, What changed; kept leading text, Why; added none\n");

    const trailing = withBody(CURRENT + "\n" + BADGE, { "/b": RECEIPT("bbbb") + "\n## Approvals\n\n- owner: ship it\n\n## Tests\n\n- one\n" });
    expect(run(["pr-body", "5", "--body-file", "/b"], trailing)).toBe(EXIT.posted);
    expect(sent(trailing).input).toBe(foldSections(RECEIPT("bbbb") + "\n## What changed\n\n- the old summary\n\n## Why\n\nBecause.\n\n## Approvals\n\n- owner: ship it\n\n## Tests\n\n- one\n\n" + BADGE));
    expect(trailing.stderr()).toBe("gstack-post: pr-body merged by section: replaced ship receipt, Approvals; kept What changed, Why, capy-badge block; added Tests\n");
  });

  const BADGE = "<!-- capy-badge:start -->\n[![Capy](https://capy.ai/badge.svg)](https://capy.ai)\n<!-- capy-badge:end -->\n";
  const SHOTS = (alt: string) => "<!-- shots:start -->\n![" + alt + "](u)\n<!-- shots:end -->\n";

  // Value: protects=a marker block other than a Capy badge that ends the body stays inside its section exactly as before GST-1227, so a rewrite
  //   replaces it with the section, a new section lands after it, text after a badge in mid-section never pairs with the note under a receipt,
  //   and the file's own block stays in its section; fails_when=the old block and the stale lines after it survive a rewrite, a shots block is
  //   split from its section, "Fixes #12" is dropped, or the file's block moves above the first heading; why_new=GST-1227 review P1; seam=none
  //   (mergeBodySections); no_claim=the gh round trip
  test("a marker block that is not a trailing Capy badge stays inside its section", () => {
    const mid = mergeBodySections(RECEIPT("aaaa") + "\n## What changed\n\n- old\n" + SHOTS("a") + "stale line\n\n## Why\n\nBecause.\n", RECEIPT("bbbb") + "\n## What changed\n\n- new\n");
    expect([mid.body, mid.kept]).toEqual([RECEIPT("bbbb") + "\n## What changed\n\n- new\n\n## Why\n\nBecause.\n", ["Why"]]);
    const last = mergeBodySections(CURRENT + SHOTS("a"), RECEIPT("bbbb") + "\n## Tests\n\n- one\n");
    expect(last.body).toBe(RECEIPT("bbbb") + "\n## What changed\n\n- the old summary\n\n## Why\n\nBecause.\n\n## Approvals\n\n- owner: do it\n" + SHOTS("a") + "\n## Tests\n\n- one\n");
    const collide = mergeBodySections("Intro\n\n## What changed\n\n- x\n" + BADGE + "Fixes #12\n", RECEIPT("bbbb") + "Review-loop exception: foo\n");
    expect(collide.body).toBe("Intro\n\n" + RECEIPT("bbbb") + "\nReview-loop exception: foo\n\n## What changed\n\n- x\n" + BADGE + "Fixes #12\n");
    const own = mergeBodySections(CURRENT, RECEIPT("bbbb") + "\n## What changed\n\n" + SHOTS("n") + "after the shots\n");
    expect(own.body).toBe(RECEIPT("bbbb") + "\n## What changed\n\n" + SHOTS("n") + "after the shots\n\n## Why\n\nBecause.\n\n## Approvals\n\n- owner: do it\n");
  });

  // Value: protects=a trailing badge the file brings into a body without one lands at the end once and a repost is byte-identical; fails_when=each
  //   identical post adds another badge or moves it above the sections; why_new=GST-1227 review P2; seam=none (mergeBodySections); no_claim=the gh round trip
  test("a trailing badge the file brings lands at the end once and reposts byte for byte", () => {
    const file = RECEIPT("bbbb") + "\n## Tests\n\n- one\n\n" + BADGE;
    const once = mergeBodySections(CURRENT, file).body;
    expect(once).toBe(RECEIPT("bbbb") + "\n## What changed\n\n- the old summary\n\n## Why\n\nBecause.\n\n## Approvals\n\n- owner: do it\n\n## Tests\n\n- one\n\n" + BADGE);
    const twice = mergeBodySections(once, file).body;
    expect(twice).toBe(once);
    expect(mergeBodySections(twice, file).body).toBe(once);
  });

  // Value: protects=fences inside a marker block keep their meaning (a fenced `## x` opens no section), a badge inside a fence is text, and an
  //   unclosed badge marker swallows nothing; fails_when=the fenced `## x` ends the block and opens a section, or the unclosed marker keeps the
  //   rest of the old section after a rewrite; why_new=GST-1227 review P2; seam=none (mergeBodySections); no_claim=the gh round trip
  test("a fenced heading inside a marker block and an unclosed badge marker change nothing about the sections", () => {
    const fenced = mergeBodySections("## What changed\n\n<!-- shots:start -->\n```md\n## x\n```\n<!-- shots:end -->\n\n## Why\n\nold\n", "## Why\n\nnew\n");
    expect([fenced.body, fenced.replaced, fenced.kept]).toEqual(["## What changed\n\n<!-- shots:start -->\n```md\n## x\n```\n<!-- shots:end -->\n\n## Why\n\nnew\n", ["Why"], ["What changed"]]);
    const example = mergeBodySections("## Docs\n\n```md\n" + BADGE + "```\n", "## Docs\n\nnew\n");
    expect([example.body, example.kept]).toEqual(["## Docs\n\nnew\n", []]);
    const unclosed = mergeBodySections(RECEIPT("aaaa") + "\n## Why\n\nBecause.\n\n## Approvals\n\n- x\n<!-- capy-badge:start -->\nmore approvals\n", RECEIPT("bbbb") + "\n## Approvals\n\n- y\n");
    expect([unclosed.body, unclosed.kept]).toEqual([RECEIPT("bbbb") + "\n## Why\n\nBecause.\n\n## Approvals\n\n- y\n", ["Why"]]);
  });

  // Value: protects=two marker blocks with one name merge by their sections; fails_when=the merge refuses them as a duplicated section;
  //   why_new=GST-1227 review; seam=none (mergeBodySections); no_claim=the gh round trip
  test("two marker blocks with the same name merge by their sections", () => {
    const two = mergeBodySections("## A\n\n" + SHOTS("a") + "\n## B\n\n" + SHOTS("b"), "## A\n\n" + SHOTS("a2"));
    expect([two.body, two.replaced, two.kept]).toEqual(["## A\n\n" + SHOTS("a2") + "\n## B\n\n" + SHOTS("b"), ["A"], ["B"]]);
  });

  // Value: protects=a partial post (no receipt above its first `## ` heading, even with a caption of its own or a receipt further down) keeps
  //   the human intro and the note under the receipt; fails_when=a lane posting only `## Screenshots`
  //   deletes the intro or a Review-loop exception line; why_new=GST-412 made any file with a section own the preamble (GstackMinder,
  //   2026-10-31: "a partial pr-body post must keep the human intro"); seam=fake run; no_claim=real gh
  test("a partial post keeps the current intro and the note under the receipt", () => {
    const partial = withBody("Human intro\n\n" + RECEIPT("aaaa") + "Review-loop exception: accepted by owner\n\n## What changed\n\n- old\n", { "/b": "## Screenshots\n\n![shot](u)\n" });
    expect(run(["pr-body", "5", "--body-file", "/b"], partial)).toBe(EXIT.posted);
    expect(sent(partial).input).toBe(foldSections("Human intro\n\n" + RECEIPT("aaaa") + "Review-loop exception: accepted by owner\n\n## What changed\n\n- old\n\n## Screenshots\n\n![shot](u)\n"));
    expect(partial.stderr()).toBe("gstack-post: pr-body merged by section: replaced none; kept leading text, ship receipt, trailing text, What changed; added Screenshots\n");

    for (const file of ["Screenshots below.\n\n## Screenshots\n\n![shot](u)\n", "## Screenshots\n\n![shot](u)\n\n" + RECEIPT("bbbb")]) {
      const merged = mergeBodySections("Human intro\n\n" + RECEIPT("aaaa") + "Review-loop exception: accepted by owner\n\n## What changed\n\n- old\n", file);
      expect(merged.body).toContain("Review-loop exception: accepted by owner");
      expect(merged.dropped).toEqual([]);
    }
  });

  // Value: protects=the dropped-piece excerpt on stderr never repeats a secret the merge removed from the body (the scan only reads the merged bytes);
  // fails_when=a stale intro holding a credential is echoed to stderr while it leaves the PR; why_new=the excerpt is new in GST-412; seam=fake run; no_claim=real gh
  test("a dropped piece whose first line the redaction scan flags is named without its text", () => {
    const leak = withBody(RECEIPT("aaaa") + `Deploy key ${AWS} for the demo\n\n## What changed\n\n- old\n`, { "/b": RECEIPT("bbbb") + "\n## What changed\n\n- new\n" });
    expect(run(["pr-body", "5", "--body-file", "/b"], leak)).toBe(EXIT.posted);
    expect(leak.stderr()).not.toContain(AWS);
    expect(leak.stderr()).toContain("dropped trailing text (first line withheld: the redaction scan flagged it)");
  });

  test("receipt-only and text-only files keep the older merge; a repost is byte-identical; a callout in the preamble is never doubled", () => {
    const lead = "Human intro\n\n" + CURRENT;
    const receiptOnly = withBody(lead, { "/b": RECEIPT("bbbb") });
    expect(run(["pr-body", "5", "--body-file", "/b"], receiptOnly)).toBe(EXIT.posted);
    expect(sent(receiptOnly).input).toBe(foldSections(lead.replace(RECEIPT("aaaa"), RECEIPT("bbbb"))));
    expect(receiptOnly.stderr()).toBe("gstack-post: pr-body merged by section: replaced ship receipt; kept leading text, What changed, Why, Approvals; added none\n");

    const textOnly = withBody(RECEIPT("aaaa") + "Old note\n\n## Why\n\nx\n", { "/b": "New intro\n" });
    expect(run(["pr-body", "5", "--body-file", "/b"], textOnly)).toBe(EXIT.posted);
    expect(sent(textOnly).input).toBe(foldSections("New intro\n\n" + RECEIPT("aaaa") + "Old note\n\n## Why\n\nx\n"));
    expect(textOnly.stderr()).toBe("gstack-post: pr-body merged by section: replaced none; kept ship receipt, trailing text, Why; added leading text\n");

    const composed = "Intro\n\n" + RECEIPT("bbbb") + "\n## Summary\n\nnew\n\n## Test plan\n\n- [x] bun test\n";
    const again = mergeBodySections(composed, composed);
    expect(again.body).toBe(composed);
    expect([again.added, again.dropped]).toEqual([[], []]);

    const callout = attributionCallout("Claude Opus on behalf of octocat");
    const withCallout = callout + RECEIPT("bbbb") + "\n## Summary\n\nnew\n";
    const reposted = mergeBodySections(callout + RECEIPT("aaaa") + "\n## Summary\n\nold\n", withCallout);
    expect(reposted.body).toBe(withCallout);
    expect(reposted.body.split("[!NOTE]")).toHaveLength(2);
    expect(mergeBodySections(reposted.body, withCallout).body).toBe(withCallout);
  });

  // Value: protects=--replace keeps the plain overwrite for a caller that composed the whole body, a current body with no H2 headings is kept as the leading
  // section, above a new receipt, by a file without sections and by a full post (GST-1227), an empty current body posts the new body byte for byte,
  // the scan runs on the merged bytes, and an unreadable current body is exit 3 with the --replace hint rather than an overwrite; fails_when=--replace
  // merges, headingless text is dropped by a receipt-only post or kept under new sections, the merge changes a lone new body, a secret in a kept section
  // passes the scan, or a failed read overwrites; why_new=first pr-body merge tests; seam=fake run; no_claim=real gh
  test("--replace overwrites; a body without H2 headings is kept above a new receipt by any file; the merged bytes are what is scanned; a failed read refuses", () => {
    const replaced = withBody(CURRENT, { "/b": "## What changed\n\nonly this\n" });
    expect(run(["pr-body", "5", "--replace", "--body-file", "/b"], replaced)).toBe(EXIT.posted);
    expect(sent(replaced).input).toBe(foldSections("## What changed\n\nonly this\n"));
    expect(replaced.stderr()).toBe("");
    expect(replaced.calls.some(c => c.cmd === "gh" && c.args[1] === "view")).toBe(false);

    const plain = withBody("Just a paragraph.\nAnother line.", { "/b": RECEIPT("bbbb") + "\n## Tests\n\n- one\n" });
    expect(run(["pr-body", "5", "--body-file", "/b"], plain)).toBe(EXIT.posted);
    expect(sent(plain).input).toBe(foldSections("Just a paragraph.\nAnother line.\n\n" + RECEIPT("bbbb") + "\n## Tests\n\n- one\n"));
    expect(plain.stderr()).toBe("gstack-post: pr-body merged by section: replaced none; kept leading text; added ship receipt, Tests\n");
    const plainText = withBody("Just a paragraph.\nAnother line.", { "/b": RECEIPT("bbbb") });
    expect(run(["pr-body", "5", "--body-file", "/b"], plainText)).toBe(EXIT.posted);
    expect(sent(plainText).input).toBe(foldSections("Just a paragraph.\nAnother line.\n\n" + RECEIPT("bbbb")));
    expect(plainText.stderr()).toBe("gstack-post: pr-body merged by section: replaced none; kept leading text; added ship receipt\n");

    const empty = withBody("", { "/b": "new body" });
    expect(run(["pr-body", "6", "--body-file", "/b"], empty)).toBe(EXIT.posted);
    expect(sent(empty).input).toBe(foldSections("new body"));

    const secret = fakeEnv({ files: { "/b": "## What changed\n\nclean\n" }, respond: c => (c.cmd === "gh" && c.args[1] === "view" ? { status: 0, stdout: "## Keys\n\n" + AWS + "\n" } : undefined) });
    expect(run(["pr-body", "5", "--body-file", "/b"], secret)).toBe(EXIT.refused);
    expect(secret.stdout()).toContain("HIGH RULE: ");
    expect(secret.posts().filter(c => c.args[1] === "edit")).toEqual([]);

    const unreadable = fakeEnv({ files: { "/b": "## What changed\n\nx\n" }, respond: c => (c.cmd === "gh" && c.args[1] === "view" ? { status: 1, stderr: "GraphQL: Could not resolve to a PullRequest" } : undefined) });
    expect(run(["pr-body", "5", "--body-file", "/b"], unreadable)).toBe(EXIT.cliFailed);
    expect(unreadable.stderr()).toContain("cannot read PR 5's current body");
    expect(unreadable.stderr()).toContain("--replace");
    expect(unreadable.posts()).toEqual([]);
    expect(run(["pr-comment", "5", "--replace", "--body-file", "/b"], fakeEnv({ files: { "/b": "x" } }))).toBe(EXIT.usage);
  });

  // Value: protects=on GitLab the merge reads the MR's description from `glab mr view <n> --output json`, posts the merged bytes through
  // `glab mr update --description=`, treats an empty answer as an empty body (the file is posted unchanged), and a non-JSON answer is exit 3 with the
  // --replace hint and nothing posted; fails_when=the GitLab merge reads the wrong field or command, overwrites the MR on a failed read, or refuses an MR
  // whose description is empty; why_new=the merge tests above run against gh only; seam=fake run answers glab mr view; no_claim=real glab
  test("on GitLab the current description comes from glab mr view JSON; an empty answer is an empty body; a non-JSON answer refuses", () => {
    const remote = "https://gitlab.com/grp/sub/proj.git";
    const view = (stdout: string) => (c: Call) => (c.cmd === "glab" && c.args[0] === "mr" && c.args[1] === "view" ? { status: 0, stdout } : undefined);
    const merged = fakeEnv({ remote, files: { "/b": "## Why\n\nnew\n" }, respond: view(JSON.stringify({ iid: 8, description: "## What changed\n\n- old\n\n## Why\n\nold\n" }) + "\n") });
    expect(run(["pr-body", "8", "--body-file", "/b"], merged)).toBe(EXIT.posted);
    expect(merged.calls.find(c => c.cmd === "glab" && c.args[1] === "view")!.args).toEqual(["mr", "view", "8", "--output", "json"]);
    expect(merged.posts()).toEqual([{ cmd: "glab", args: ["mr", "update", "8", "--description=" + foldSections("## What changed\n\n- old\n\n## Why\n\nnew\n")], input: undefined }]);
    expect(merged.stderr()).toBe("gstack-post: pr-body merged by section: replaced Why; kept What changed; added none\n");

    const empty = fakeEnv({ remote, files: { "/b": "## Why\n\nnew\n" }, respond: view("") });
    expect(run(["pr-body", "8", "--body-file", "/b"], empty)).toBe(EXIT.posted);
    expect(empty.posts()[0]!.args).toEqual(["mr", "update", "8", "--description=" + foldSections("## Why\n\nnew\n")]);
    const nullDescription = fakeEnv({ remote, files: { "/b": "## Why\n\nnew\n" }, respond: view('{"iid":8,"description":null}\n') });
    expect(run(["pr-body", "8", "--body-file", "/b"], nullDescription)).toBe(EXIT.posted);
    expect(nullDescription.posts()[0]!.args).toEqual(["mr", "update", "8", "--description=" + foldSections("## Why\n\nnew\n")]);

    const garbled = fakeEnv({ remote, files: { "/b": "## Why\n\nnew\n" }, respond: view("<html>502</html>\n") });
    expect(run(["pr-body", "8", "--body-file", "/b"], garbled)).toBe(EXIT.cliFailed);
    expect(garbled.stderr()).toContain("cannot read PR 8's current body to merge into (glab returned no JSON)");
    expect(garbled.stderr()).toContain("--replace");
    expect(garbled.posts()).toEqual([]);
  });

  // Value: protects=section matching survives the bodies GitHub actually returns and the shapes /ship composes: a CRLF current body (web-edited) keeps
  // its kept section's bytes and still replaces the same-titled section, a receipt new to a body without one goes first (where gstack-ship-receipt puts
  // it), a current body with two same-titled sections replaces the first and keeps the second, and a current body with no trailing newline still gets a
  // blank-line seam before an appended section; fails_when=a CRLF title no longer matches an LF one (the section is appended as a duplicate), a kept
  // CRLF section is rewritten, a new receipt lands after the sections, the second duplicate is dropped, or an appended section is glued to the last line;
  // why_new=the merge tests above use LF bodies with unique titles and a receipt that already exists; seam=none (mergeBodySections); no_claim=rendering
  test("a CRLF current body, a receipt new to the body, duplicate titles and a body without a trailing newline merge by section", () => {
    const crlfKept = "## What changed\r\n\r\n- old\r\n\r\n";
    const crlf = mergeBodySections(crlfKept + "## Why\r\n\r\nBecause.\r\n", "## why\n\nnew\n");
    expect([crlf.replaced, crlf.kept, crlf.added]).toEqual([["Why"], ["What changed"], []]);
    expect(crlf.body.startsWith(crlfKept)).toBe(true);
    expect(crlf.body.endsWith("\n## why\n\nnew\n")).toBe(true);
    expect(crlf.body).not.toContain("Because.");
    expect(crlf.body.match(/^ {0,3}## /gm)).toHaveLength(2);

    const receipt = "```gstack-ship-receipt\n{\n  \"pr\": \"5\"\n}\n```\n";
    const fresh = mergeBodySections("## A\n\na\n", receipt + "## A\n\nb\n");
    expect(fresh.body).toBe(receipt + "\n## A\n\nb\n");
    expect([fresh.replaced, fresh.kept, fresh.added]).toEqual([["A"], [], ["ship receipt"]]);

    expect(() => mergeBodySections("## A\na\n## A\na2\n", "## A\nnew\n")).toThrow('holds "A" more than once');
    const untouched = mergeBodySections("## A\na\n## A\na2\n", "## B\nb\n");
    expect(untouched.body).toBe("## A\na\n## A\na2\n\n## B\nb\n");
    expect([untouched.kept, untouched.added]).toEqual([["A", "A"], ["B"]]);

    const glued = mergeBodySections("## A\n\na", "## B\n\nb");
    expect(glued.body).toBe("## A\n\na\n\n## B\n\nb");
    expect(mergeBodySections("## A\n\na\n\n", "## B\n\nb\n").body).toBe("## A\n\na\n\n## B\n\nb\n");
  });

  // Value: protects=a PR body holding a section title twice (an old description pasted under the /ship body, gstack-evals#19) refuses to merge,
  // posts nothing and names the fix, so the stale copy is never kept beside the new one; --replace posts the file as written;
  // fails_when=the file's section replaces the first copy and the old one is kept (the #19 duplicate); why_new=the merge matched duplicate titles
  // one to one and reported the leftover as kept; seam=the fake run answers gh pr view --json body; no_claim=real gh
  test("a current body with a title twice refuses the merge and posts nothing; --replace posts the file", () => {
    const fresh = RECEIPT("bbbb") + "\n## What changed\n\n- the /ship summary\n\n## Test plan\n\n- [x] bun test\n";
    const current = RECEIPT("aaaa") + "\n## What changed\n\n- the /ship summary\n\n## Test plan\n\n- [x] bun test\n\n---\n\nOriginal intro.\n\n## What changed\n\n- the old summary\n\n## Checks\n\n- old checks\n";
    const f = withBody(current, { "/b": fresh + "\n## Original description\n\nOriginal intro.\n" });
    expect(run(["pr-body", "5", "--body-file", "/b"], f)).toBe(EXIT.usage);
    expect(f.posts().some(c => c.args[1] === "edit")).toBe(false);
    expect(f.stderr()).toContain(`the PR's current body holds "What changed" more than once`);
    expect(f.stderr()).toContain("Rerun with --replace and the whole body");

    const replaced = withBody(current, { "/b": fresh });
    expect(run(["pr-body", "5", "--body-file", "/b", "--replace"], replaced)).toBe(EXIT.posted);
    expect(sent(replaced).input).toBe(foldSections(fresh));
  });

  // Value: protects=a current body holding two ship-receipt blocks (an old receipt pasted below) refuses like a doubled title, so the stale
  // receipt is never kept beside the new one; fails_when=receipt keys are exempted from the duplicate check or matched one to one again;
  // why_new=only doubled ## titles were tested; seam=none; no_claim=how /ship reports the refusal
  test("a current body with two receipt blocks refuses a file that carries a receipt", () => {
    const current = RECEIPT("aaaa") + "\n## A\n\na\n\n" + RECEIPT("bbbb") + "\n## B\n\nb\n";
    expect(() => mergeBodySections(current, RECEIPT("cccc") + "\n## A\n\nnew\n")).toThrow('holds "ship receipt" more than once');
  });

  // Value: protects=the body /ship composes (lib/ship-receipt.ts placeReceipt: the receipt block, one blank line, then the sections) reposts
  // idempotently: merged into a PR body of the same shape it yields the file's bytes, the receipt stays byte-first, and the stderr line reports no
  // addition; fails_when=the blank line after the receipt is read as new leading text and prepended before the receipt (one more leading newline per
  // repost, "added leading text" on every /ship re-READY), or a kept blank line is counted as added; why_new=the merge tests above post a receipt-only
  // file or a file without a receipt, never the composed shape; seam=none (mergeBodySections); no_claim=the gh round trip
  test("the composed receipt-then-sections body reposts byte for byte, receipt first, with nothing reported as added", () => {
    const receipt = (head: string) => "```gstack-ship-receipt\n{\n  \"head\": \"" + head + "\"\n}\n```\n";
    const composed = (head: string, summary: string) => receipt(head) + "\n## Summary\n\n" + summary + "\n\n## Test plan\n\n- [x] bun test\n";
    const first = mergeBodySections(composed("aaaa", "old"), composed("bbbb", "new"));
    expect(first.body).toBe(composed("bbbb", "new"));
    expect([first.replaced, first.kept, first.added]).toEqual([["ship receipt", "Summary", "Test plan"], [], []]);
    const again = mergeBodySections(first.body, composed("bbbb", "new"));
    expect(again.body).toBe(composed("bbbb", "new"));
    expect(again.added).toEqual([]);
  });

  // Value: protects=leading prose in the file replaces the current body's leading prose instead of being prepended again, so a repost of a file that
  // opens with text keeps one copy; fails_when=text sections are never matched and the file's leading text is treated as fresh on every post;
  // why_new=the merge tests above post files that open with a heading or a receipt, never with prose; seam=none (mergeBodySections); no_claim=the gh round trip
  test("leading prose in the file replaces the current leading prose and reposts once", () => {
    const current = "Intro line\n\n## Summary\n\nold\n\n## Approvals\n\nx\n";
    const once = mergeBodySections(current, "Intro line\n\n## Summary\n\nnew\n");
    expect(once.body).toBe("Intro line\n\n## Summary\n\nnew\n\n## Approvals\n\nx\n");
    expect([once.replaced, once.kept, once.added]).toEqual([["leading text", "Summary"], ["Approvals"], []]);
    const twice = mergeBodySections(once.body, "Intro line\n\n## Summary\n\nnew\n");
    expect(twice.body).toBe(once.body);
    const fresh = mergeBodySections("## Summary\n\nold\n", "Intro line\n\n## Summary\n\nnew\n");
    expect(fresh.body).toBe("Intro line\n\n## Summary\n\nnew\n");
    expect(fresh.added).toEqual(["leading text"]);
    const receipt = "```gstack-ship-receipt\n{\n  \"head\": \"a\"\n}\n```\n";
    const afterReceipt = mergeBodySections("Intro line\n\n## Summary\n\nold\n", receipt + "note\n\n## Summary\n\nnew\n");
    expect(afterReceipt.body).toBe("Intro line\n\n" + receipt + "\nnote\n\n## Summary\n\nnew\n");
    expect(afterReceipt.replaced).toEqual(["Summary"]);
    expect(afterReceipt.dropped).toEqual([]);
  });
});

describe("gstack-post keeps the Agent notes section last", () => {
  const RECEIPT = (head: string) => "```gstack-ship-receipt\n{\n  \"head\": \"" + head + "\"\n}\n```\n";
  const NOTES = (content: string) => "<!-- gstack:agent-notes -->\n<details><summary>Agent notes</summary>\n\n" + content + "\n\n</details>\n";
  const composed = (head: string, summary: string) => "Opening sentence.\n\n## Summary\n\n" + summary + "\n\n## Test plan\n\n- [x] bun test\n\n" + NOTES("Plan: exempt: docs-only\n\n" + RECEIPT(head).trim());
  /** The run history a /ship body post keeps right after its receipt: the replaced receipt joins the runs block (GST-2706). */
  const RUNS_AAAA = "\n```gstack-receipt-runs\n" + JSON.stringify({ head: "aaaa" }) + "\n```\n";

  // Value: protects=the body /ship composes since GST-1825 (opening, sections, Agent notes last) reposts byte for byte and replaces the notes as one
  // section; fails_when=the receipt inside the notes is split out as its own section, or the notes stop being last; why_new=the notes section is new;
  // seam=none (mergeBodySections); no_claim=the gh round trip
  test("a full post whose notes section is last reposts byte for byte and replaces the notes, receipt included, as one section", () => {
    const first = mergeBodySections(composed("aaaa", "old"), composed("bbbb", "new"));
    expect(first.body.replace(RUNS_AAAA, "")).toBe(composed("bbbb", "new"));
    expect(receiptRuns(first.body).map(r => r.head)).toEqual(["aaaa"]);
    expect([first.replaced, first.kept, first.added, first.dropped]).toEqual([["leading text", "Summary", "Test plan", "Agent notes"], [], [], []]);
    expect(mergeBodySections(first.body, composed("bbbb", "new")).body).toBe(first.body);
  });

  // Value: protects=the kept run history lands in the Agent notes the receipt is read from, and the readable part keeps its bytes;
  // fails_when=keepRuns searches the whole body and splices the runs block into a receipt fence the Summary quotes; why_new=keepRuns is new
  // (GST-2706); seam=none (mergeBodySections); no_claim=the gh round trip
  test("a /ship body post keeps the runs block in Agent notes when the readable part quotes a receipt fence", () => {
    const ex = "~~~\n" + RECEIPT("example").trim() + "\n~~~";
    const first = mergeBodySections(composed("aaaa", ex), composed("bbbb", ex));
    expect(receiptRuns(first.body).map(r => r.head)).toEqual(["aaaa"]);
    expect(first.body.replace(RUNS_AAAA, "")).toBe(composed("bbbb", ex));
  });

  test("notes that bring no receipt and no runs block keep the ones on the pull request, so an owner's earlier stop stays readable", () => {
    const stop = "```gstack-receipt-runs\n" + JSON.stringify({ head: "aaaa", mark: "stop", reason: "owner said wait" }) + "\n```";
    const next = "Opening sentence.\n\n## Summary\n\nnew\n\n" + NOTES("Gate edits: none detected");
    const m = mergeBodySections("Opening sentence.\n\n## Summary\n\nold\n\n" + NOTES(stop), next);
    expect(receiptRuns(m.body).map(r => r.reason)).toEqual(["owner said wait"]);
    expect(m.body.trimEnd().endsWith("</details>")).toBe(true);
    expect(mergeBodySections(m.body, next).body).toBe(m.body);
  });

  // Value: protects=a partial post keeps the current notes and they stay last, above a Capy badge that ends the body; fails_when=a new section is
  // appended after the notes or the badge moves above them; why_new=the notes section is new; seam=none; no_claim=the gh round trip
  test("a partial post appends new sections above the kept notes, and a trailing Capy badge stays after them", () => {
    const badge = "<!-- capy-badge:start -->\nB\n<!-- capy-badge:end -->\n";
    const current = composed("aaaa", "old") + "\n" + badge;
    const m = mergeBodySections(current, "## Why\n\nBecause.\n");
    expect(m.body).toBe("Opening sentence.\n\n## Summary\n\nold\n\n## Test plan\n\n- [x] bun test\n\n## Why\n\nBecause.\n\n" + NOTES("Plan: exempt: docs-only\n\n" + RECEIPT("aaaa").trim()) + "\n" + badge);
    expect(m.added).toEqual(["Why"]);
    expect(m.kept).toContain("Agent notes");
  });

  // Value: protects=a PR posted before the notes section (receipt at the top) still merges: a partial post keeps the legacy receipt where it is, and a
  // full post with notes last replaces it, so one receipt remains and it is the notes' one; fails_when=the legacy receipt survives a full post (two
  // receipts, the stale one first) or a partial post drops it; why_new=the legacy layout meets the new one; seam=none; no_claim=the gh round trip
  // Value: protects=a receipt posted on its own to a body whose Agent notes hold one replaces that receipt, so the new one binds and the old one
  // joins the runs block; fails_when=the posted receipt lands outside the notes while the old one stays authoritative; why_new=review finding
  // gstack-post.ts:212; seam=none (mergeBodySections); no_claim=the gh round trip
  test("a receipt posted on its own replaces the one in the notes, so the new receipt binds", () => {
    const m = mergeBodySections(composed("aaaa", "old"), RECEIPT("bbbb"));
    expect(extractReceipt(m.body).receipt!.head).toBe("bbbb");
    expect(m.body.match(/```gstack-ship-receipt/g)).toHaveLength(1);
    expect(receiptRuns(m.body).map(r => r.head)).toEqual(["aaaa"]);
    expect(m.body).toStartWith("Opening sentence.\n\n## Summary\n\nold\n\n## Test plan\n\n- [x] bun test\n\n<!-- gstack:agent-notes -->");
    expect(m.replaced).toContain("ship receipt");
  });

  // Value: protects=the PR's own opening paragraph and run history when a receipt posted with text or a runs block after it goes into the notes;
  // fails_when=the text after the receipt replaces the opening, or the file's runs block lands in the readable part; why_new=review finding
  // gstack-post.ts:283 (adversarial-native#1, outside-voice#1); seam=none (mergeBodySections); no_claim=the gh round trip
  test("a receipt posted with text and a runs block after it keeps the opening paragraph and the notes' run history", () => {
    const runs = "\`\`\`gstack-receipt-runs\n" + JSON.stringify({ head: "cccc" }) + "\n\`\`\`\n";
    const m = mergeBodySections(composed("aaaa", "old"), RECEIPT("bbbb") + runs + "\nNote under receipt.\n");
    expect(m.body).toStartWith("Opening sentence.\n\n");
    expect(m.replaced).not.toContain("leading text");
    expect(m.body).toContain("Note under receipt.");
    expect(extractReceipt(m.body).receipt!.head).toBe("bbbb");
    expect(m.body.match(/```gstack-receipt-runs/g)).toHaveLength(1);
    expect(receiptRuns(m.body).map(r => r.head)).toEqual(["aaaa"]);
  });

  test("a legacy receipt-at-top body still merges: a partial post keeps it, a full post with notes last replaces it", () => {
    const legacy = RECEIPT("aaaa") + "\n## Summary\n\nold\n\n## Approvals\n\nPlan: exempt: docs-only\n";
    const partial = mergeBodySections(legacy, "## Summary\n\nnew\n");
    expect(partial.body).toBe(RECEIPT("aaaa") + "\n## Summary\n\nnew\n\n## Approvals\n\nPlan: exempt: docs-only\n");
    const full = mergeBodySections(legacy, composed("bbbb", "new"));
    expect(receiptRuns(full.body).map(r => r.head)).toEqual(["aaaa"]);
    expect(full.body.replace(RUNS_AAAA, "")).toBe("Opening sentence.\n\n## Summary\n\nnew\n\n## Approvals\n\nPlan: exempt: docs-only\n\n## Test plan\n\n- [x] bun test\n\n" + NOTES("Plan: exempt: docs-only\n\n" + RECEIPT("bbbb").trim()));
    expect(full.body.match(/```gstack-ship-receipt/g)).toHaveLength(1);
    expect(full.replaced).toEqual(["ship receipt", "Summary"]);
  });
});

describe("gstack-post warns about a title that is not in plain words", () => {
  const repoWith = (policy: string | null) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "gstack-post-plain-"));
    if (policy !== null) { fs.mkdirSync(path.join(root, ".gstack")); fs.writeFileSync(path.join(root, ".gstack", "plain-titles.json"), policy); }
    return root;
  };
  const POLICY = JSON.stringify({ codes: ["\\bGST-\\d+\\b"], terms: ["pregate"], allow: [], since: "2026-11-08", exempt_branch_prefixes: [] });

  // Value: protects=pr-title and pr-create print the PLAIN_TITLE lines for a title the policy names and still post it, and a secret beside the
  // wording still posts nothing with both shown; fails_when=wording stops a post, prints nothing, or lets the scan be skipped;
  // why_new=wording is reversible, a leaked secret is not; seam=a real policy file under the fake root; no_claim=real gh
  test("a title in project words warns and posts; the same title with a secret is refused with both shown", () => {
    const root = repoWith(POLICY);
    try {
      const bad = fakeEnv({ root, files: { "/t": "Make the pregate quieter\n", "/b": "Body.\n" } });
      expect(run(["pr-title", "7", "--title-file", "/t"], bad)).toBe(EXIT.posted);
      expect(bad.posts()).toHaveLength(1);
      expect(bad.stdout()).toMatch(/PLAIN_TITLE: PLAIN_TITLE_REFUSED term "pregate" .*\(warning only\)\n/);
      expect(bad.stdout()).toContain("PLAIN_TITLE: warned=1\n");
      const leak = fakeEnv({ root, files: { "/t": "Make the pregate quieter", "/b": `Key ${"AKIA" + "1234567890ABCDEF"}\n` } });
      expect(run(["pr-create", "--base", "main", "--title-file", "/t", "--body-file", "/b"], leak)).toBe(EXIT.refused);
      expect(leak.posts()).toEqual([]);
      expect(leak.stdout()).toContain("PLAIN_TITLE: warned=1\n");
      expect(leak.stdout()).toContain("HIGH RULE: aws.access_key LINE: 1 PART: body");
      const create = fakeEnv({ root, files: { "/t": "Fix GST-1713 retries", "/b": "Body.\n" } });
      expect(run(["pr-create", "--base", "main", "--title-file", "/t", "--body-file", "/b"], create)).toBe(EXIT.posted);
      expect(create.posts()).toHaveLength(1);
      expect(create.stdout()).toContain("PLAIN_TITLE: warned=1\n");
      const good = fakeEnv({ root, files: { "/t": "Stop gstack from hitting GitHub's rate limit (GST-1713)", "/b": "Body.\n" } });
      expect(run(["pr-create", "--base", "main", "--title-file", "/t", "--body-file", "/b"], good)).toBe(EXIT.posted);
      expect(good.posts()).toHaveLength(1);
      expect(good.stdout()).not.toContain("PLAIN_TITLE");
      const comment = fakeEnv({ root, files: { "/b": "The pregate passed.\n" } });
      expect(run(["pr-comment", "7", "--body-file", "/b"], comment)).toBe(EXIT.posted);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });

  // Value: protects=a repository without the policy file is never checked, and an invalid policy refuses rather than posting unchecked;
  // fails_when=the missing file refuses every title or a broken file is ignored; why_new=R76 adds the check; seam=a real file; no_claim=real gh
  test("no policy file posts unchecked; an invalid policy file refuses with exit 4 and posts nothing", () => {
    const none = repoWith(null);
    const broken = repoWith("{ not json");
    try {
      const f = fakeEnv({ root: none, files: { "/t": "Make the pregate quieter" } });
      expect(run(["pr-title", "7", "--title-file", "/t"], f)).toBe(EXIT.posted);
      const g = fakeEnv({ root: broken, files: { "/t": "Make the pregate quieter" } });
      expect(run(["pr-title", "7", "--title-file", "/t"], g)).toBe(EXIT.policyInvalid);
      expect(EXIT.policyInvalid).toBe(4);
      expect(g.posts()).toEqual([]);
      expect(g.stderr()).toContain("(PLAIN_POLICY_INVALID); nothing was posted");
    } finally { fs.rmSync(none, { recursive: true, force: true }); fs.rmSync(broken, { recursive: true, force: true }); }
  });

  // Value: protects=a comment is never held back by a broken policy file, which it never needed before the body check;
  // fails_when=an invalid policy stops pr-comment, issue-comment and reply; why_new=comments now read the policy for warnings (GST-2737 review)
  test("an invalid policy file warns and still posts a comment", () => {
    const broken = repoWith("{ not json");
    try {
      const c = fakeEnv({ root: broken, files: { "/b": "The pregate passed.\n" } });
      expect(run(["pr-comment", "7", "--body-file", "/b"], c)).toBe(EXIT.posted);
      expect(c.posts()).toHaveLength(1);
      expect(c.stderr()).toContain("(PLAIN_POLICY_INVALID); the comment is posted unchecked");
    } finally { fs.rmSync(broken, { recursive: true, force: true }); }
  });

  test("the help names exit 4", () => {
    const f = fakeEnv();
    expect(run(["--help"], f)).toBe(EXIT.posted);
    expect(f.stdout()).toContain("4 the plain-title policy is invalid");
  });
});


describe("gstack-post warns about a PR body that breaks the plain shape", () => {
  const repoWith = (policy: string | null) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "gstack-post-body-"));
    if (policy !== null) { fs.mkdirSync(path.join(root, ".gstack")); fs.writeFileSync(path.join(root, ".gstack", "plain-titles.json"), policy); }
    return root;
  };
  const POLICY = JSON.stringify({ codes: ["\\bGST-\\d+\\b"], terms: ["pregate"], allow: [], since: "2026-11-08", body_since: "2026-11-17", exempt_branch_prefixes: [], replace_default_terms: true });
  const TITLE = "Stop gstack from hitting GitHub's rate limit (GST-1713)";
  const LONG = "One.\n\nTwo.\n\nThree.\n\nFour, and the pregate said so.\n\n## Tests\n\n- one\n";
  const created = (at: string) => (c: Call) => (c.cmd === "gh" && c.args[1] === "view" && c.args.includes("createdAt") ? { status: 0, stdout: at + "\n" } : undefined);

  // Value: protects=a body with more than three visible lines or a listed word above the Agent notes fold warns and still posts under a policy,
  // with title and body findings printed in one pass; fails_when=the body shape stops a post, is checked unfolded, or not at all;
  // why_new=R76 as amended 2026-11-15; seam=a real policy file under the fake root; no_claim=real gh
  test("a body with four visible lines and a listed word warns and posts; title and body findings print in one pass", () => {
    const root = repoWith(POLICY);
    try {
      const f = fakeEnv({ root, files: { "/t": "Make the pregate quieter", "/b": LONG } });
      expect(run(["pr-create", "--base", "main", "--title-file", "/t", "--body-file", "/b"], f)).toBe(EXIT.posted);
      expect(f.posts()).toHaveLength(1);
      expect(f.stdout()).toContain("PLAIN_TITLE: warned=1\n");
      expect(f.stdout()).toContain('PLAIN_BODY: PLAIN_BODY_REFUSED visible-lines "4 lines');
      expect(f.stdout()).toContain('PLAIN_BODY: PLAIN_BODY_REFUSED term "pregate"');
      expect(f.stdout()).toContain("PLAIN_BODY: warned=2\n");
      const edit = fakeEnv({ root, files: { "/b": LONG }, respond: created("2026-11-18T00:00:00Z") });
      expect(run(["pr-body", "7", "--body-file", "/b", "--replace"], edit)).toBe(EXIT.posted);
      expect(edit.posts()).toHaveLength(1);
      expect(edit.stdout()).toContain("PLAIN_BODY: warned=2\n");
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });

  // Value: protects=PRs opened before body_since, repositories without a policy and comments only warn, and still post;
  // fails_when=old PRs or other repositories start refusing; why_new=A1 (refusals need a policy) and J1 (comments warn);
  // seam=a real policy file and a fake createdAt; no_claim=real gh
  test("an older PR, a repository without the policy and a comment get warnings and still post", () => {
    const root = repoWith(POLICY);
    const none = repoWith(null);
    try {
      const old = fakeEnv({ root, files: { "/b": LONG }, respond: created("2026-11-10T00:00:00Z") });
      expect(run(["pr-body", "7", "--body-file", "/b", "--replace"], old)).toBe(EXIT.posted);
      expect(old.stdout()).toContain("(warning only)");
      expect(old.stdout()).toContain("PLAIN_BODY: warned=2\n");
      const free = fakeEnv({ root: none, files: { "/t": TITLE, "/b": LONG } });
      expect(run(["pr-create", "--base", "main", "--title-file", "/t", "--body-file", "/b"], free)).toBe(EXIT.posted);
      expect(free.stdout()).toContain("PLAIN_BODY: warned=1\n");
      const comment = fakeEnv({ root, files: { "/b": "One.\nTwo.\nThree.\nFour: the pregate passed.\n" } });
      expect(run(["pr-comment", "7", "--body-file", "/b"], comment)).toBe(EXIT.posted);
      expect(comment.stdout()).toContain('PLAIN_BODY: PLAIN_BODY_REFUSED term "pregate"');
      expect(comment.stdout()).not.toContain("visible-lines");
    } finally { fs.rmSync(root, { recursive: true, force: true }); fs.rmSync(none, { recursive: true, force: true }); }
  });

  // Value: protects=a heading the repository lists in unfolded_headings goes out open on create, fold and a by-section update
  //   that replaces it, while sibling sections still fold; the keep-open marker keeps a heading open only where there is no
  //   policy; fails_when=gstack-post folds a heading the repository's own CI check needs (qm#4062), or the marker gets past a
  //   policy; why_new=GST-4201; seam=a real policy file and the fake gh pr view body; no_claim=real gh
  test("a listed heading stays open on create, fold and update; the marker works only without a policy", () => {
    const root = repoWith(JSON.stringify({ ...JSON.parse(POLICY), unfolded_headings: ["Wall of shame review report"] }));
    const none = repoWith(null);
    const report = (sha: string) => `## Wall of shame review report\n\nReviewed commit: \`${sha}\`\n`;
    const open = (sha: string, log = "") => `What changed for a user.\n\n<details><summary>Tests</summary>\n\n- one\n\n</details>\n\n${report(sha)}${log}<!-- gstack-post: end-unfolded -->\n`;
    const draft = "What changed for a user.\n\n## Tests\n\n- one\n\n" + report("aaaa");
    try {
      const create = fakeEnv({ root, files: { "/t": TITLE, "/b": draft } });
      expect(run(["pr-create", "--base", "main", "--title-file", "/t", "--body-file", "/b"], create)).toBe(EXIT.posted);
      expect(create.stdout()).not.toContain("PLAIN_BODY");
      expect(JSON.stringify(create.posts())).toContain(JSON.stringify(open("aaaa")).slice(1, -1));
      const fold = fakeEnv({ root, files: { "/b": draft } });
      expect(run(["fold", "--body-file", "/b"], fold)).toBe(EXIT.posted);
      expect(fold.stdout()).toBe(open("aaaa"));
      const update = fakeEnv({ root, files: { "/b": report("bbbb") }, respond: c => (c.cmd === "gh" && c.args[1] === "view" && c.args.includes("body") ? { status: 0, stdout: open("aaaa") } : undefined) });
      expect(run(["pr-body", "7", "--body-file", "/b"], update)).toBe(EXIT.posted);
      expect(update.posts().find(c => c.args[1] === "edit")!.input).toBe(open("bbbb"));
      const nested = fakeEnv({ root, files: { "/b": report("cccc") }, respond: c => (c.cmd === "gh" && c.args[1] === "view" && c.args.includes("body") ? { status: 0, stdout: open("bbbb", "\n<details><summary>Tests</summary>\n\nold raw log\n\n</details>\n") } : undefined) });
      expect(run(["pr-body", "7", "--body-file", "/b"], nested)).toBe(EXIT.posted);
      expect(nested.posts().find(c => c.args[1] === "edit")!.input).toBe(open("cccc"));
      const sub = fakeEnv({ root, files: { "/b": report("dddd") }, respond: c => (c.cmd === "gh" && c.args[1] === "view" && c.args.includes("body") ? { status: 0, stdout: open("cccc", "\n<details><summary>Raw log</summary>\n\n## Lens notes\n\nold\n\n</details>\n") } : undefined) });
      expect(run(["pr-body", "7", "--body-file", "/b"], sub)).toBe(EXIT.posted);
      expect(sub.posts().find(c => c.args[1] === "edit")!.input).toBe(open("dddd"));
      const respond = (live: string) => (c: Call) => (c.cmd === "gh" && c.args[1] === "view" && c.args.includes("body") ? { status: 0, stdout: live } : undefined);
      const hidden = fakeEnv({ root, files: { "/b": report("ffff") }, respond: respond(open("eeee", "\n<!--\n## Draft\nhidden draft\n-->\n")) });
      expect(run(["pr-body", "7", "--body-file", "/b"], hidden)).toBe(EXIT.posted);
      expect(hidden.posts().find(c => c.args[1] === "edit")!.input).toBe(open("ffff"));
      const folded = (summary: string, tests: string) => `What changed for a user.\n\n<details><summary>Summary</summary>\n\n${summary}\n\n</details>\n\n<details><summary>Tests</summary>\n\n${tests}\n\n</details>\n`;
      for (const repo of [root, none]) {
        const mixed = fakeEnv({ root: repo, files: { "/b": "What changed for a user.\n\n## Summary\n\nnew summary\n\n<details><summary>Tests</summary>\n\nnew tests\n\n</details>\n" }, respond: respond(folded("old summary", "old tests")) });
        expect(run(["pr-body", "7", "--body-file", "/b"], mixed)).toBe(EXIT.posted);
        expect(mixed.posts().find(c => c.args[1] === "edit")!.input).toBe(folded("new summary", "new tests"));
      }
      const live = "Opening <!-- see <details> -->\n\n<details><summary>Why</summary>\n\nold\n\n</details>\n\n<details><summary>Tests</summary>\n\n- kept\n\n</details>\n";
      const commented = fakeEnv({ root, files: { "/b": "## Why\n\nnew\n" }, respond: respond(live) });
      expect(run(["pr-body", "7", "--body-file", "/b"], commented)).toBe(EXIT.posted);
      expect(commented.posts().find(c => c.args[1] === "edit")!.input).toBe(live.replace("old", "new"));
      const marked = "What changed for a user.\n\n## Tests\n\n- one\n\n## Other report\n<!-- gstack-post: keep-unfolded -->\n\nText.\n";
      const policied = fakeEnv({ root, files: { "/t": TITLE, "/b": marked } });
      expect(run(["pr-create", "--base", "main", "--title-file", "/t", "--body-file", "/b"], policied)).toBe(EXIT.posted);
      expect(policied.stdout()).toContain('PLAIN_BODY: PLAIN_BODY_REFUSED unfolded "## Other report"');
      const free = fakeEnv({ root: none, files: { "/t": TITLE, "/b": marked } });
      expect(run(["pr-create", "--base", "main", "--title-file", "/t", "--body-file", "/b"], free)).toBe(EXIT.posted);
      expect(free.stdout()).not.toContain("PLAIN_BODY");
      expect(JSON.stringify(free.posts())).toContain("## Other report");
    } finally { fs.rmSync(root, { recursive: true, force: true }); fs.rmSync(none, { recursive: true, force: true }); }
  });

  // Value: protects=bodies go out folded, a ## section replaces the same-titled fold already on the PR, and fold posts nothing;
  // fails_when=a body is posted with open sections or the merge duplicates a folded section; why_new=E1; seam=the fake gh pr view body; no_claim=real gh
  test("a body is posted folded, a ## Tests section replaces the Tests fold, and fold prints without posting", () => {
    const root = repoWith(POLICY);
    try {
      const current = "What changed for a user.\n\n<details><summary>Tests</summary>\n\n- old\n\n</details>\n";
      const f = fakeEnv({ root, files: { "/b": "## Tests\n\n- new\n" }, respond: c => (c.cmd === "gh" && c.args[1] === "view" && c.args.includes("body") ? { status: 0, stdout: current } : undefined) });
      expect(run(["pr-body", "7", "--body-file", "/b"], f)).toBe(EXIT.posted);
      expect(f.posts().find(c => c.args[1] === "edit")!.input).toBe("What changed for a user.\n\n<details><summary>Tests</summary>\n\n- new\n\n</details>\n");
      const fold = fakeEnv({ root, files: { "/b": "Opening.\n\n## Tests\n\n- one\n" } });
      expect(run(["fold", "--body-file", "/b"], fold)).toBe(EXIT.posted);
      expect(fold.stdout()).toBe("Opening.\n\n<details><summary>Tests</summary>\n\n- one\n\n</details>\n");
      expect(fold.calls.filter(c => c.cmd === "gh" || c.cmd === "glab")).toEqual([]);
      const bad = fakeEnv({ root, files: { "/b": LONG } });
      expect(run(["fold", "--body-file", "/b"], bad)).toBe(EXIT.posted);
      expect(bad.stderr()).toContain("PLAIN_BODY: warned=2");
      for (const [value, rule] of [["AKIA" + "1234567890ABCDEF", "aws.access_key"], ["AIza" + "Sy1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7", "google.api_key"]] as const) {
        const leak = fakeEnv({ root, files: { "/b": `${LONG}\nKey ${value}\n` } });
        expect(run(["fold", "--body-file", "/b"], leak)).toBe(EXIT.refused);
        expect(leak.stdout()).toBe("");
        expect(leak.stderr()).toContain(`RULE: ${rule} `);
        expect(leak.stderr().includes(value)).toBe(false);
      }
      const address = "jane.roe@" + "acmewidgets.io";
      const personal = fakeEnv({ root, files: { "/b": `Opening.\n\nAsk ${address}\n` } });
      expect(run(["fold", "--body-file", "/b"], personal)).toBe(EXIT.posted);
      expect(personal.stderr()).toContain("note: MEDIUM RULE: pii.email LINE: 3 PART: folded body");
      expect(personal.stderr()).not.toContain(address);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
});

describe("gstack-post unattended session refusal", () => {
  test("pr-create refuses when GSTACK_SESSION_KIND=unattended while pr-body and pr-title still post", () => {
    const create = fakeEnv({
      hostEnv: { GSTACK_SESSION_KIND: "unattended" },
      files: { "/t": "Fix unattended push guard\n", "/b": "Body text.\n" },
    });
    expect(run(["pr-create", "--base", "main", "--title-file", "/t", "--body-file", "/b"], create)).toBe(EXIT.refused);
    expect(create.stderr()).toContain("UNATTENDED_SHIP: no push, no new PR");
    expect(create.calls).toEqual([]);

    const update = fakeEnv({
      hostEnv: { GSTACK_SESSION_KIND: "unattended" },
      files: { "/t": "Fix unattended push guard\n", "/b": "Updated body.\n" },
    });
    expect(run(["pr-body", "7", "--body-file", "/b"], update)).toBe(EXIT.posted);
    expect(run(["pr-title", "7", "--title-file", "/t"], update)).toBe(EXIT.posted);
    expect(update.posts().map(c => c.args[1])).toEqual(["edit", "edit"]);
  });
});

