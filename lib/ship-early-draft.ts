/**
 * ship-early-draft: opt-in Phase-2 early Draft PR eligibility and per-repo consent.
 *
 * Default off: repos with GitHub Actions (.github/workflows/) opt in via
 * `gstack-config set ship_early_draft_pr true` or `GSTACK_EARLY_DRAFT_PR=1`.
 * Fails closed on unattended/non-interactive sessions, unknown flags, detached
 * HEAD, unavailable/non-GitHub remotes, failed open-PR lookups, and public or
 * unknown-visibility repos without stored per-repo consent.
 */
import * as fs from "fs";
import * as path from "path";
import { resolveStateRoot, readConfigKey, type StateRootEnv } from "./state-root";
import { remoteSlug } from "./remote-identity";
import { parseRemoteUrl } from "./git-host";

export interface EarlyDraftEnv {
  run(cmd: string, args: string[]): { status: number; stdout: string; stderr: string };
  vars: StateRootEnv;
  binDir: string;
  out(text: string): void;
  err(text: string): void;
}

const DETECT_FLAGS = new Set(["--no-pr", "--unattended"]);

function readOr(file: string): string {
  try { return fs.readFileSync(file, "utf8"); } catch { return ""; }
}

function json<T>(text: string): T | undefined {
  try { return JSON.parse(text) as T; } catch { return undefined; }
}

function gitRoot(env: EarlyDraftEnv): string | undefined {
  const r = env.run("git", ["rev-parse", "--show-toplevel"]);
  return r.status === 0 ? r.stdout.trim() : undefined;
}

function currentBranch(env: EarlyDraftEnv): string | undefined {
  const r = env.run("git", ["branch", "--show-current"]);
  const b = r.status === 0 ? r.stdout.trim() : "";
  return b || undefined;
}

function originRepoSpec(env: EarlyDraftEnv): string | undefined {
  let r = env.run("git", ["config", "--get", "remote.origin.url"]);
  if (r.status !== 0 || !r.stdout.trim()) r = env.run("git", ["remote", "get-url", "origin"]);
  if (r.status !== 0) return undefined;
  const parsed = parseRemoteUrl(r.stdout.trim());
  if (!parsed.hosted || !parsed.hostname || !parsed.repoPath) return undefined;
  if (parsed.repoPath.split("/").length !== 2) return undefined;
  return parsed.hostname === "github.com" ? parsed.repoPath : `${parsed.hostname}/${parsed.repoPath}`;
}

function hasGithubWorkflows(root: string): boolean {
  const dir = path.join(root, ".github", "workflows");
  if (!fs.existsSync(dir)) return false;
  try {
    return fs.readdirSync(dir).some(f => /\.ya?ml$/i.test(f));
  } catch {
    return false;
  }
}

function isNonInteractiveSession(args: string[], env: EarlyDraftEnv): boolean {
  const v = env.vars;
  if (args.includes("--unattended")) return true;
  if (v.GSTACK_UNATTENDED_SHIP === "1") return true;
  if (v.GSTACK_SESSION_KIND === "unattended" || v.GSTACK_SESSION_KIND === "spawned") return true;
  if (v.GSTACK_HEADLESS || v.OPENCLAW_SESSION) return true;
  const sk = env.run(path.join(env.binDir, "gstack-session-kind"), []);
  return sk.status !== 0 || sk.stdout.trim() !== "interactive";
}

function inspectRepo(originRepo: string, env: EarlyDraftEnv): { ok: true; vis: "private" | "public" | "unknown" } | { ok: false } {
  const r = env.run("gh", ["repo", "view", originRepo, "--json", "nameWithOwner,visibility"]);
  if (r.status !== 0) return { ok: false };
  const parsed = json<{ nameWithOwner?: string; visibility?: string }>(r.stdout);
  if (!parsed?.nameWithOwner) return { ok: false };
  const v = (parsed.visibility ?? "").trim().toLowerCase();
  const vis = v === "private" || v === "internal" ? "private" : v === "public" ? "public" : "unknown";
  return { ok: true, vis };
}

function checkOpenPr(originRepo: string, branch: string, env: EarlyDraftEnv): "open" | "none" | "error" {
  const r = env.run("gh", ["pr", "list", "--repo", originRepo, "--head", branch, "--state", "open", "--json", "number,url"]);
  if (r.status !== 0) return "error";
  const parsed = json<unknown>(r.stdout);
  if (!Array.isArray(parsed)) return "error";
  return parsed.length > 0 ? "open" : "none";
}

function consentFile(env: EarlyDraftEnv): string | undefined {
  const slug = env.run(path.join(env.binDir, "gstack-slug"), ["--get", "REPO_SLUG"]);
  let id = slug.status === 0 ? slug.stdout.trim() : "";
  if (!id) {
    let origin = env.run("git", ["config", "--get", "remote.origin.url"]);
    if (origin.status !== 0 || !origin.stdout.trim()) origin = env.run("git", ["remote", "get-url", "origin"]);
    id = origin.status === 0 ? remoteSlug(origin.stdout.trim()) : "";
  }
  return id ? path.join(resolveStateRoot(env.vars), "projects", id, "ship-early-draft-pr.json") : undefined;
}

function storedConsent(env: EarlyDraftEnv): "yes" | "no" | undefined {
  const file = consentFile(env);
  const v = file ? json<{ consent?: string }>(readOr(file))?.consent : undefined;
  return v === "yes" || v === "no" ? v : undefined;
}

function isOptedIn(vars: StateRootEnv): { optedIn: boolean; reason?: string } {
  const rawEnv = vars.GSTACK_EARLY_DRAFT_PR?.trim().toLowerCase();
  if (rawEnv) {
    if (rawEnv === "1" || rawEnv === "true") return { optedIn: true };
    return { optedIn: false, reason: "env_disabled" };
  }
  if (readConfigKey("ship_early_draft_pr", vars) === "true") return { optedIn: true };
  return { optedIn: false, reason: "not_opted_in" };
}

function detect(args: string[], env: EarlyDraftEnv): number {
  for (const a of args) {
    if (!DETECT_FLAGS.has(a)) {
      env.err(`Usage: gstack-early-draft-pr detect [--no-pr] [--unattended] (unknown argument: ${a})\n`);
      return 2;
    }
  }
  const line = (k: string, v: string) => env.out(`${k}: ${v}\n`);
  const off = (reason: string) => { line("EARLY_DRAFT_PR", "off"); line("REASON", reason); return 0; };

  const opt = isOptedIn(env.vars);
  if (!opt.optedIn) return off(opt.reason ?? "not_opted_in");
  if (args.includes("--no-pr")) return off("no_pr");
  if (isNonInteractiveSession(args, env)) return off("unattended_ship");

  const root = gitRoot(env);
  if (!root) return off("not_git_repo");
  if (!hasGithubWorkflows(root)) return off("no_github_workflows");
  const branch = currentBranch(env);
  if (!branch) return off("detached_head");
  const originRepo = originRepoSpec(env);
  if (!originRepo) return off("not_github_repo");
  if (env.run("gh", ["auth", "status"]).status !== 0) return off("gh_unavailable");

  const repoInfo = inspectRepo(originRepo, env);
  if (!repoInfo.ok) return off("not_github_repo");
  const prState = checkOpenPr(originRepo, branch, env);
  if (prState === "error") return off("pr_lookup_failed");
  if (prState === "open") return off("pr_already_open");

  line("VISIBILITY", repoInfo.vis);
  if (repoInfo.vis === "private") {
    line("CONSENT", "not-needed");
    line("EARLY_DRAFT_PR", "on");
    return 0;
  }

  const consent = storedConsent(env);
  if (consent === "yes") {
    line("CONSENT", "yes");
    line("EARLY_DRAFT_PR", "on");
    return 0;
  }
  if (consent === "no") {
    line("CONSENT", "no");
    return off("consent_declined");
  }
  line("CONSENT", "ask");
  line("EARLY_DRAFT_PR", "ask");
  line("REASON", "public_or_unknown_visibility");
  return 0;
}

function consent(args: string[], env: EarlyDraftEnv): number {
  const choice = args[0];
  if (args.length !== 1 || (choice !== "yes" && choice !== "no")) {
    env.err("Usage: gstack-early-draft-pr consent yes|no\n");
    return 2;
  }
  const file = consentFile(env);
  if (!file) {
    env.err("gstack-early-draft-pr: could not resolve repo slug for consent storage\n");
    return 1;
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ consent: choice, updatedAt: new Date().toISOString() }, null, 2) + "\n");
  env.out(`CONSENT: ${choice}\n`);
  return 0;
}

export function runEarlyDraftPr(argv: string[], env: EarlyDraftEnv): number {
  const [sub, ...rest] = argv;
  if (sub === "detect") return detect(rest, env);
  if (sub === "consent") return consent(rest, env);
  env.err("Usage: gstack-early-draft-pr <detect [--no-pr] [--unattended] | consent yes|no>\n");
  return 2;
}
