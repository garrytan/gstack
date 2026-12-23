#!/usr/bin/env -S bun --no-env-file --config=/dev/null --tsconfig-override=/dev/null
/**
 * analytics — CLI for viewing gstack skill usage statistics.
 *
 * Reads ~/.gstack/analytics/skill-usage.jsonl and displays:
 *   - Top skills by invocation count
 *   - Per-repo skill breakdown
 *   - Safety hook fire events
 *
 * Usage:
 *   bun run scripts/analytics.ts [--period 7d|30d|all]
 */

import * as fs from 'fs';
import * as path from 'path';
import { resolveStateRoot } from '../lib/state-root';

export interface AnalyticsEvent {
  skill: string;
  ts: string;
  repo?: string;
  _repo_slug?: string;
  event?: string;
  event_type?: string;
  pattern?: string;
  outcome?: string;
  duration_s?: string | number | null;
  session?: string;
  session_id?: string;
  v?: number;
}

const ANALYTICS_FILE = path.join(resolveStateRoot(), 'analytics', 'skill-usage.jsonl');

function nonEmptyString(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim().length > 0 ? v : undefined;
}

function compareTs(a: string, b: string): number {
  const da = Date.parse(a);
  const db = Date.parse(b);
  if (!isNaN(da) && !isNaN(db) && da !== db) return da - db;
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Resolve one canonical invocation per skill run across start, skill-end, and
 * telemetry skill_run rows, matching bin/gstack-analytics:
 *   - Skip auxiliary "event" rows, non-skill_run "event_type" rows, synthetic
 *     _pending_finalize rows, and rows without a valid string skill.
 *   - Deduplicate telemetry skill_run rows per non-empty (skill, session_id).
 *   - Deduplicate skill-end rows against telemetry rows by (skill, session_id),
 *     or by (skill, ts) when session is empty.
 *   - Pair each completion with the latest unmatched start row for the same
 *     skill at or before its timestamp (inheriting the start row's repo), while
 *     keeping unmatched telemetry-only and legacy/aborted start-only rows.
 */
function selectSkillInvocations(events: AnalyticsEvent[]): Array<{ skill: string; repo: string }> {
  const telRows: AnalyticsEvent[] = [];
  const endRows: AnalyticsEvent[] = [];
  const startRows: AnalyticsEvent[] = [];
  const seenTelSession = new Set<string>();
  const seenTelEmptyTs = new Set<string>();
  const seenEndSession = new Set<string>();

  for (const e of events) {
    const skill = nonEmptyString(e.skill);
    if (!skill || skill === '_pending_finalize') continue;
    if (e.event !== undefined) continue;
    if (e.event_type !== undefined && e.event_type !== 'skill_run') continue;

    if (e.event_type === 'skill_run') {
      const sid = nonEmptyString(e.session_id);
      if (sid) {
        const key = `${skill}\0${sid}`;
        if (seenTelSession.has(key)) continue;
        seenTelSession.add(key);
      } else {
        seenTelEmptyTs.add(`${skill}\0${e.ts}`);
      }
      telRows.push(e);
    } else if (
      e.outcome !== undefined ||
      e.duration_s !== undefined ||
      e.session !== undefined ||
      e.session_id !== undefined ||
      e.v !== undefined
    ) {
      const sid = nonEmptyString(e.session);
      if (sid) {
        const key = `${skill}\0${sid}`;
        if (seenEndSession.has(key)) continue;
        seenEndSession.add(key);
      }
      endRows.push(e);
    } else {
      startRows.push(e);
    }
  }

  const completions: AnalyticsEvent[] = [...telRows];
  for (const e of endRows) {
    const sid = nonEmptyString(e.session);
    if (sid && seenTelSession.has(`${e.skill}\0${sid}`)) continue;
    if (!sid && seenTelEmptyTs.has(`${e.skill}\0${e.ts}`)) continue;
    completions.push(e);
  }
  completions.sort((a, b) => compareTs(a.ts, b.ts));

  const usedStart = new Array<boolean>(startRows.length).fill(false);
  const resolved: Array<{ skill: string; repo: string }> = [];

  for (const c of completions) {
    let best = -1;
    for (let k = 0; k < startRows.length; k++) {
      if (usedStart[k]) continue;
      const s = startRows[k]!;
      if (s.skill !== c.skill) continue;
      if (compareTs(s.ts, c.ts) <= 0 && (best === -1 || compareTs(s.ts, startRows[best]!.ts) >= 0)) {
        best = k;
      }
    }
    let repo: string | undefined;
    if (best !== -1) {
      usedStart[best] = true;
      repo = nonEmptyString(startRows[best]!.repo);
    }
    repo = repo ?? nonEmptyString(c.repo) ?? nonEmptyString(c._repo_slug) ?? 'unknown';
    resolved.push({ skill: c.skill, repo });
  }

  for (let k = 0; k < startRows.length; k++) {
    if (usedStart[k]) continue;
    const s = startRows[k]!;
    resolved.push({ skill: s.skill, repo: nonEmptyString(s.repo) ?? 'unknown' });
  }

  return resolved;
}

/**
 * Parse JSONL content into AnalyticsEvent[], skipping malformed lines.
 */
export function parseJSONL(content: string): AnalyticsEvent[] {
  const events: AnalyticsEvent[] = [];
  for (const line of content.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const obj = JSON.parse(trimmed);
      if (
        typeof obj === 'object' &&
        obj !== null &&
        typeof obj.ts === 'string' &&
        ((typeof obj.skill === 'string' && obj.skill.trim().length > 0) || obj.event === 'hook_fire')
      ) {
        events.push(obj as AnalyticsEvent);
      }
    } catch {
      // skip malformed lines
    }
  }
  return events;
}

/**
 * Filter events by period. Supports "7d", "30d", and "all".
 */
export function filterByPeriod(events: AnalyticsEvent[], period: string): AnalyticsEvent[] {
  if (period === 'all') return events;

  const match = period.match(/^(\d+)d$/);
  if (!match) return events;

  const days = parseInt(match[1], 10);
  const cutoff = new Date(Date.now() - days * 24 * 60 * 60 * 1000);

  return events.filter(e => {
    const d = new Date(e.ts);
    return !isNaN(d.getTime()) && d >= cutoff;
  });
}

/**
 * Format a report string from a list of events.
 */
export function formatReport(events: AnalyticsEvent[], period: string = 'all'): string {
  const skillEvents = selectSkillInvocations(events);
  const hookEvents = events.filter(e => e.event === 'hook_fire');

  const lines: string[] = [];
  lines.push('gstack skill usage analytics');
  lines.push('\u2550'.repeat(39));
  lines.push('');

  const periodLabel = period === 'all' ? 'all time' : `last ${period.replace('d', ' days')}`;
  lines.push(`Period: ${periodLabel}`);

  // Top Skills
  const skillCounts = new Map<string, number>();
  for (const e of skillEvents) {
    skillCounts.set(e.skill, (skillCounts.get(e.skill) || 0) + 1);
  }

  if (skillCounts.size > 0) {
    lines.push('');
    lines.push('Top Skills');

    const sorted = [...skillCounts.entries()].sort((a, b) => b[1] - a[1]);

    for (const [name, count] of sorted) {
      const label = `/${name}`;
      const suffix = `${count} invocation${count === 1 ? '' : 's'}`;
      const dotLen = Math.max(2, 25 - label.length - suffix.length);
      const dots = ' ' + '.'.repeat(dotLen) + ' ';
      lines.push(`  ${label}${dots}${suffix}`);
    }
  }

  // By Repo
  const repoSkills = new Map<string, Map<string, number>>();
  for (const e of skillEvents) {
    if (!repoSkills.has(e.repo)) repoSkills.set(e.repo, new Map());
    const m = repoSkills.get(e.repo)!;
    m.set(e.skill, (m.get(e.skill) || 0) + 1);
  }

  if (repoSkills.size > 0) {
    lines.push('');
    lines.push('By Repo');

    const sortedRepos = [...repoSkills.entries()].sort((a, b) => a[0].localeCompare(b[0]));
    for (const [repo, skills] of sortedRepos) {
      const parts = [...skills.entries()]
        .sort((a, b) => b[1] - a[1])
        .map(([s, c]) => `${s}(${c})`);
      lines.push(`  ${repo}: ${parts.join(' ')}`);
    }
  }

  // Safety Hook Events
  const hookCounts = new Map<string, number>();
  for (const e of hookEvents) {
    if (e.pattern) {
      hookCounts.set(e.pattern, (hookCounts.get(e.pattern) || 0) + 1);
    }
  }

  if (hookCounts.size > 0) {
    lines.push('');
    lines.push('Safety Hook Events');

    const sortedHooks = [...hookCounts.entries()].sort((a, b) => b[1] - a[1]);
    for (const [pattern, count] of sortedHooks) {
      const suffix = `${count} fire${count === 1 ? '' : 's'}`;
      const dotLen = Math.max(2, 25 - pattern.length - suffix.length);
      const dots = ' ' + '.'.repeat(dotLen) + ' ';
      lines.push(`  ${pattern}${dots}${suffix}`);
    }
  }

  // Total
  const totalSkills = skillEvents.length;
  const totalHooks = hookEvents.length;
  lines.push('');
  lines.push(`Total: ${totalSkills} skill invocation${totalSkills === 1 ? '' : 's'}, ${totalHooks} hook fire${totalHooks === 1 ? '' : 's'}`);

  return lines.join('\n');
}

function main() {
  // Parse --period flag
  let period = 'all';
  const args = process.argv.slice(2);
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--period' && i + 1 < args.length) {
      period = args[i + 1];
      i++;
    }
  }

  // Read file
  if (!fs.existsSync(ANALYTICS_FILE)) {
    console.log('No analytics data found.');
    process.exit(0);
  }

  const content = fs.readFileSync(ANALYTICS_FILE, 'utf-8').trim();
  if (!content) {
    console.log('No analytics data found.');
    process.exit(0);
  }

  const events = parseJSONL(content);
  if (events.length === 0) {
    console.log('No analytics data found.');
    process.exit(0);
  }

  const filtered = filterByPeriod(events, period);
  console.log(formatReport(filtered, period));
}

if (import.meta.main) {
  main();
}
