/** Path, time and finding helpers for the saved review state. */
import * as fs from "node:fs";
import * as path from "node:path";
import { branchKey } from "./approval-record";
import {
  classifyFindingOpenState, mapSeverity,
  resolveAuthoritativeRowFindings, resolveFindingBlockingAndSeverity
} from "./review-finding-state";
import { resolveStateRoot } from "./state-root";
type Env = NodeJS.ProcessEnv;


export { classifyFindingOpenState, mapSeverity, resolveAuthoritativeRowFindings, resolveFindingBlockingAndSeverity };

export const FUTURE_CLOCK_SKEW_MS = 5_000;
const ISO_TZ_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

export function isSafePathUnderProjects(stateRoot: string, targetPath: string): boolean {
  const base = path.resolve(stateRoot, "projects");
  const resolved = path.resolve(targetPath);
  if (!resolved.startsWith(base + path.sep)) return false;
  let cur = resolved;
  while (cur === base || cur.startsWith(base + path.sep)) {
    try {
      if (fs.lstatSync(cur).isSymbolicLink()) return false;
    } catch (err) {
      if ((err as NodeJS.ErrnoException | undefined)?.code !== "ENOENT") return false;
    }
    if (cur === base) break;
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return true;
}

export function convergenceStatePath(env: Env, slug: string, branch: string): string {
  return path.join(resolveStateRoot(env), "projects", slug, "review-convergence", `${branchKey(branch)}.json`);
}

export function parseIsoUtcMsStrict(raw: unknown): number | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!ISO_TZ_RE.test(trimmed)) return null;
  const ms = Date.parse(trimmed);
  return Number.isFinite(ms) ? ms : null;
}

export function normText(v: unknown): string {
  return typeof v === "string" ? v.trim().toLowerCase().replace(/\s+/g, " ") : "";
}

