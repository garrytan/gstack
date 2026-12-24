import * as crypto from 'node:crypto';
import * as path from 'node:path';
import { spawnSync } from '../spawn-sync';
import { OFFLINE_GIT_FLAGS, offlineGitEnv } from './config';
import type { ParsedWorkflow, WorkflowJob } from './yaml';

const EXPR_TOKEN_RE = /\$\{\{[\s\S]*?\}\}/g;
const SHA40_RE = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i;

function matchTemplateLiteralSegments(runtimeLower: string, templateLower: string): boolean {
  const parts = templateLower.split(EXPR_TOKEN_RE);
  if (parts.length <= 1) return false;
  // Require at least one non-trivial literal anchor so bare "${{ matrix.name }}" never greedily matches every job.
  const literalChars = parts.reduce((sum, p) => sum + p.trim().length, 0);
  if (literalChars < 2) return false;

  let pos = 0;
  for (let i = 0; i < parts.length; i++) {
    const seg = parts[i]!;
    if (i === 0) {
      if (seg && !runtimeLower.startsWith(seg)) return false;
      pos = seg.length;
    } else if (i === parts.length - 1) {
      if (!seg) return true;
      // Allow trailing matrix suffix " (...)" after final template literal.
      if (runtimeLower.endsWith(seg) && runtimeLower.length - seg.length >= pos) return true;
      const idx = runtimeLower.indexOf(seg, pos);
      if (idx < 0) return false;
      const after = runtimeLower.slice(idx + seg.length);
      return after === '' || after.startsWith(' (');
    } else {
      if (!seg) continue;
      const idx = runtimeLower.indexOf(seg, pos);
      if (idx < 0) return false;
      pos = idx + seg.length;
    }
  }
  return true;
}

/** Check whether a runtime GitHub Actions job name corresponds to a YAML job definition. */
export function jobNameMatchesYamlJob(runtimeJobName: string, jobId: string, jobName?: string): boolean {
  const mName = runtimeJobName.trim().toLowerCase();
  if (!mName) return false;
  const idLow = jobId.trim().toLowerCase();
  if (mName === idLow || mName.startsWith(`${idLow} (`) || mName.startsWith(`${idLow} / `)) {
    return true;
  }
  if (jobName && jobName.trim()) {
    const nameLow = jobName.trim().toLowerCase();
    if (mName === nameLow || mName.startsWith(`${nameLow} (`) || mName.startsWith(`${nameLow} / `)) {
      return true;
    }
    if (nameLow.includes('${{') && matchTemplateLiteralSegments(mName, nameLow)) {
      return true;
    }
  }
  return false;
}

export interface MatchedYamlJob {
  job: WorkflowJob;
  unique: boolean;
}

/**
 * Match a runtime job name against a ParsedWorkflow, tracking uniqueness so
 * duplicate display-name collisions never misattribute DAG edges or steps.
 */
export function matchRuntimeJobToYaml(runtimeJobName: string, wf: ParsedWorkflow): MatchedYamlJob | null {
  const exactMatches: WorkflowJob[] = [];
  const patternMatches: WorkflowJob[] = [];
  const mLow = runtimeJobName.trim().toLowerCase();

  for (const job of Object.values(wf.jobs)) {
    const idLow = job.id.trim().toLowerCase();
    const nameLow = job.name?.trim().toLowerCase();
    if (mLow === idLow || (nameLow && !nameLow.includes('${{') && mLow === nameLow)) {
      exactMatches.push(job);
      continue;
    }
    if (jobNameMatchesYamlJob(runtimeJobName, job.id, job.name)) {
      patternMatches.push(job);
    }
  }

  if (exactMatches.length > 0) {
    return { job: exactMatches[0]!, unique: exactMatches.length === 1 };
  }
  if (patternMatches.length > 0) {
    return { job: patternMatches[0]!, unique: patternMatches.length === 1 };
  }
  return null;
}

export type WorkflowRevisionStatus = 'verified' | 'drifted' | 'unavailable';

/**
 * Verify whether a historical run's workflow YAML at run.head_sha matches the
 * currently parsed workflow bytes when local git objects are available.
 */
export class WorkflowRevisionVerifier {
  private readonly cache = new Map<string, WorkflowRevisionStatus>();
  private readonly commitPresence = new Map<string, boolean>();
  private readonly repoRoot: string | null;

  constructor(repoRoot: string | null) {
    this.repoRoot = repoRoot ? path.resolve(repoRoot) : null;
  }

  private hasCommit(headSha: string): boolean {
    if (!this.repoRoot || !SHA40_RE.test(headSha)) return false;
    const cached = this.commitPresence.get(headSha);
    if (cached !== undefined) return cached;
    const res = spawnSync(
      'git',
      [...OFFLINE_GIT_FLAGS, '-C', this.repoRoot, 'cat-file', '-e', `${headSha}^{commit}`],
      { encoding: 'utf8', env: offlineGitEnv(), timeout: 5_000 },
    );
    const present = res.status === 0;
    this.commitPresence.set(headSha, present);
    return present;
  }

  verify(workflowPath: string, currentRawText: string, headSha: string): WorkflowRevisionStatus {
    if (!this.repoRoot || !SHA40_RE.test(headSha)) return 'unavailable';
    const key = `${headSha}:${workflowPath}`;
    const cached = this.cache.get(key);
    if (cached) return cached;

    if (!this.hasCommit(headSha)) {
      this.cache.set(key, 'unavailable');
      return 'unavailable';
    }

    const res = spawnSync(
      'git',
      [...OFFLINE_GIT_FLAGS, '-C', this.repoRoot, 'cat-file', '-p', `${headSha}:${workflowPath}`],
      { encoding: 'utf8', env: offlineGitEnv(), timeout: 5_000, maxBuffer: 1024 * 1024 },
    );
    if (res.status !== 0) {
      // Commit is present locally but workflow file did not exist at headSha -> drifted.
      this.cache.set(key, 'drifted');
      return 'drifted';
    }
    const curHash = crypto.createHash('sha256').update(currentRawText).digest('hex');
    const histHash = crypto.createHash('sha256').update(res.stdout ?? '').digest('hex');
    const status: WorkflowRevisionStatus = curHash === histHash ? 'verified' : 'drifted';
    this.cache.set(key, status);
    return status;
  }
}
