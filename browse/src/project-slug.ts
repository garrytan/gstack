/**
 * Project slug resolution for the browse daemon.
 *
 * Used by domain-skills (per-project storage) and sidebar prompt-context
 * injection. Cached after first call — slug is derived from the daemon's
 * git remote (or env override) and doesn't change between commands.
 *
 * gstack-slug is read from the checkout this daemon runs from first, then
 * from the Claude Code install. Codex, repo-local and other host installs
 * have no ~/.claude copy; when no gstack-slug runs, the slug comes from
 * slugFromEnvironment (same v3 ownership & collision isolation rule as
 * bin/gstack-slug) instead of one shared "unknown" bucket or unisolated
 * remote slug that would mix colliding projects' domain skills.
 */

import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { execFileSync } from 'child_process';
import { sanitizeSlug, slugFromEnvironment } from '../../lib/bin-context';
import { getRemoteSlug } from './config';

let cachedSlug: string | null = null;

function cleanValidSlug(raw: string | undefined): string {
  const cleaned = sanitizeSlug((raw ?? '').trim());
  return cleaned && cleaned !== '.' && cleaned !== '..' ? cleaned : '';
}

export function getCurrentProjectSlug(): string {
  if (cachedSlug) return cachedSlug;
  const explicit = cleanValidSlug(process.env.GSTACK_PROJECT_SLUG);
  if (explicit) {
    cachedSlug = explicit;
    return explicit;
  }
  const candidates = [
    path.resolve(import.meta.dir, '../../bin/gstack-slug'),
    path.join(os.homedir(), '.claude/skills/gstack/bin/gstack-slug'),
  ];
  for (const slugBin of candidates) {
    if (!fs.existsSync(slugBin)) continue;
    try {
      const out = execFileSync(slugBin, [], { encoding: 'utf8', timeout: 2000, windowsHide: true }).trim();
      const m = out.match(/SLUG="?([^"\n]+)"?/);
      const parsed = cleanValidSlug(m?.[1]);
      if (parsed) {
        cachedSlug = parsed;
        return cachedSlug;
      }
    } catch {
      // next candidate
    }
  }
  try {
    const resolved = cleanValidSlug(slugFromEnvironment());
    if (resolved) {
      cachedSlug = resolved;
      return cachedSlug;
    }
  } catch {
    // last-resort fallback below
  }
  cachedSlug = cleanValidSlug(getRemoteSlug()) || 'unknown';
  return cachedSlug;
}

/** Reset cache; for tests only. */
export function _resetProjectSlugCache(): void {
  cachedSlug = null;
}
