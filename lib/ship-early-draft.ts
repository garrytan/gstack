/**
 * ship-early-draft: opt-in Phase-2 early Draft PR eligibility and per-repo consent.
 *
 * Default off: repos with GitHub Actions (.github/workflows/) opt in via
 * `gstack-config set ship_early_draft_pr true` or `GSTACK_EARLY_DRAFT_PR=1`.
 * On public or unknown-visibility repos, fails closed to `EARLY_DRAFT_PR: ask`
 * until per-repo consent is stored via `gstack-early-draft-pr consent yes`,
 * even when `GSTACK_EARLY_DRAFT_PR=1` or global `ship_early_draft_pr=true` is set.
 */
import * as fs from "fs";
import * as path from "path";
import { resolveStateRoot, readConfigKey, type StateRootEnv } from "./state-root";
import { remoteSlug } from "./remote-identity";

export interface EarlyDraftEnv {
  run(cmd: string, args: string[]): { status: number; stdout: string; stderr: string };
  vars: StateRootEnv;
  binDir: string;
  out(text: string): void;
  err(text: string): void;
}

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

function hasGithubWorkflows(root: string): boolean {
  const dir = path.join(root, ".github", "workflows");
  if (!fs.existsSync(dir)) return false;
  try {
    return fs.readdirSync(dir).some(f => /\.ya?ml$/i.test(f));
  } catch {
    return false;
  }
}

function hasOpenPr(env: EarlyDraftEnv): boolean {
  const r = env.run("gh", ["pr", "view", "--json", "number,url,state"]);
  if (r.status !== 0) return false;
  const parsed = json<{ state?: string }>(r.stdout);
  if (!parsed) return true;
  return !parsed.state || parsed.state.toUpperCase() === "OPEN";
}

function repoVisibility(env: EarlyDraftEnv): "private" | "public" | "unknown" {
  const r = env.run("gh", ["repo", "view", "--json", "visibility", "--jq", ".visibility"]);
  const v = r.status === 0 ? r.stdout.trim().toLowerCase() : "";
  return v === "private" || v === "internal" ? "private" : v === "public" ? "public" : "unknown";
}

function consentFile(env: EarlyDraftEnv): string | undefined {
  const slug = env.run(path.join(env.binDir, "gstack-slug"), ["--get", "REPO_SLUG"]);
  let id = slug.status === 0 ? slug.stdout.trim() : "";
  if (!id) {
    const origin = env.run("git", ["remote", "get-url", "origin"]);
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
  if (rawEnv === "0" || rawEnv === "false") return { optedIn: false, reason: "env_disabled" };
  if (rawEnv === "1" || rawEnv === "true") return { optedIn: true };
  if (readConfigKey("ship_early_draft_pr", vars) === "true") return { optedIn: true };
  return { optedIn: false, reason: "not_opted_in" };
}

function detect(args: string[], env: EarlyDraftEnv): number {
  const line = (k: string, v: string) => env.out(`${k}: ${v}\n`);
  const off = (reason: string) => { line("EARLY_DRAFT_PR", "off"); line("REASON", reason); return 0; };

  const opt = isOptedIn(env.vars);
  if (!opt.optedIn) return off(opt.reason ?? "not_opted_in");
  if (args.includes("--no-pr")) return off("no_pr");
  if (args.includes("--unattended") || env.vars.GSTACK_UNATTENDED_SHIP === "1") return off("unattended_ship");

  const root = gitRoot(env);
  if (!root) return off("not_git_repo");
  if (!hasGithubWorkflows(root)) return off("no_github_workflows");
  if (hasOpenPr(env)) return off("pr_already_open");

  const vis = repoVisibility(env);
  line("VISIBILITY", vis);
  if (vis === "private") {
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
  if (choice !== "yes" && choice !== "no") {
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
  env.err("Usage: gstack-early-draft-pr <detect [--no-pr] | consent yes|no>\n");
  return 2;
}
