import type { Lead } from '../types';
import type { ParsedWorkflow, WorkflowJob, WorkflowStep } from '../yaml';
import type { StaticCheckContext } from './ci01-premium-labels';
import { isJobExcludedByPrIf } from './pr-scope';
import {
  actionName,
  calledScripts,
  hasOwnCache,
  makeLead,
  median,
  pullRequestJobs,
  seconds,
  shellCommands,
  shellText,
  stepLabel,
  stepSeconds,
  type LeadCheck,
} from './lead-support';

const DOCKER_BUILD_RE = /^(?:sudo\s+)?(?:\w+=\S*\s+)*(?:(?:if|then|do|time|!)\s+)*docker\s+(?:buildx\s+build|image\s+build|builder\s+build|build)\b/;
const LAYER_CACHE_RE = /--cache-from|cache[-_]from\b|type=(?:gha|registry|s3|azblob|local)\b|\$\{?\w*cache\w*/i;
const FRESH_ON_PURPOSE_RE = /--no-cache\b/;
const IMAGE_SCRIPT_RE = /(?:^|[\s"'/])((?:[\w$@{}.-]+\/)*[\w.-]*(?:build[\w.-]*(?:image|docker|container)|(?:image|docker|container)[\w.-]*build)[\w.-]*\.(?:sh|bash))\b/i;
const LAYER_CACHE_PATH_RE = /buildx|buildkit|docker[-_/]?(?:layer|cache)|layer|\/var\/lib\/(?:docker|containers)/i;

/** A script that writes a few lines of Dockerfile itself builds a helper, not the product. */
const WRITES_ITS_DOCKERFILE_RE = /^FROM\s+\S+/m;

const WORTH_STEP_SECONDS = 30;

interface ColdBuild {
  step: WorkflowStep;
  how: string;
  unread: boolean;
}

/** A PR filter of exact files names the image's own inputs: when it starts, the layers have changed anyway. */
function runsOnlyForTheImage(wf: ParsedWorkflow): boolean {
  const paths = (wf.triggers.pull_request as Record<string, unknown> | null | undefined)?.paths;
  return Array.isArray(paths) && paths.length > 0 && paths.every((p) => !String(p).includes('*'));
}

function restoresLayers(job: WorkflowJob): boolean {
  return job.steps.some((s) => {
    const action = actionName(s.uses);
    if (action === 'actions/cache' || action === 'actions/cache/restore') return LAYER_CACHE_PATH_RE.test(`${s.with?.path ?? ''} ${s.with?.key ?? ''}`);
    if (action === 'docker/setup-buildx-action') return /cloud|remote/i.test(String(s.with?.driver ?? ''));
    return /docker-layer-caching|docker-cache|build-cloud/i.test(action);
  });
}

function hasColdBuild(text: string): boolean {
  if (LAYER_CACHE_RE.test(text)) return false;
  return shellCommands(text).some((c) => DOCKER_BUILD_RE.test(c) && !FRESH_ON_PURPOSE_RE.test(c));
}

function coldBuildInStep(ctx: StaticCheckContext, step: WorkflowStep): ColdBuild | null {
  const action = actionName(step.uses);
  if (action === 'docker/build-push-action') {
    const fresh = String(step.with?.['no-cache'] ?? '').toLowerCase() === 'true';
    return fresh || step.with?.['cache-from'] !== undefined ? null : { step, how: 'builds with docker/build-push-action and no cache-from', unread: false };
  }
  if (!step.run) return null;
  const text = shellText(step.run);
  if (hasColdBuild(text)) return { step, how: 'runs docker build without --cache-from', unread: false };
  const scripts = calledScripts(ctx, text, 0);
  const script = scripts.find((s) => hasColdBuild(s.content) && !WRITES_ITS_DOCKERFILE_RE.test(s.content));
  if (script) return { step, how: `runs ${script.path}, which builds an image without --cache-from`, unread: false };
  const named = shellCommands(text).map((c) => IMAGE_SCRIPT_RE.exec(c)?.[1]).find(Boolean);
  if (!named || LAYER_CACHE_RE.test(text) || scripts.some((s) => named.endsWith(s.path))) return null;
  return { step, how: `runs ${named}, which is not in this repository, and no step restores image layers`, unread: true };
}

/** CI-16: pull requests build a container image with no layers from an earlier build. */
export const ci16ImageBuild: LeadCheck = {
  id: 'CI-16',
  find(ctx) {
    const leads: Lead[] = [];
    for (const { wf, job } of pullRequestJobs(ctx)) {
      if (hasOwnCache(job) || restoresLayers(job) || runsOnlyForTheImage(wf)) continue;
      const builds = job.steps.filter((s) => !isJobExcludedByPrIf(s.if, wf.triggers)).map((s) => coldBuildInStep(ctx, s)).filter((b): b is ColdBuild => b !== null);
      if (builds.length === 0) continue;
      const first = builds[0]!;
      leads.push(makeLead({
        id: 'CI-16',
        key: `${wf.file}:jobs.${job.id}:cold-image-build`,
        category: 'image-build',
        title: `Pull requests build the image from scratch in job "${job.id}"`,
        file: wf.file,
        line: first.step.line ?? job.line,
        where: builds.map((b) => ({ workflow: wf.file, job: job.id, step: stepLabel(b.step) })),
        evidence: builds.map((b) => `Step "${stepLabel(b.step)}" ${b.how}.`).join(' ')
          + (builds.some((b) => b.unread) ? ' Read that script first: it may bring its own cache.' : ''),
        recommendation: 'Give the build earlier layers: docker/setup-buildx-action, then `cache-from: type=gha` and `cache-to: type=gha,mode=max` with one `scope` per image (a registry cache for images over a few GB), and let a build on the default branch write the cache that pull requests read. Put slow, rarely changing layers before the COPY of the code, and a commit or date ARG after them. The pull request\'s own code must still be copied and built in this run. Pass secrets with `--secret`, never as ARG or COPY: a shared cache keeps every layer, and mode=max the intermediate ones too. If only the base image is slow, build it in its own workflow.',
      }));
    }
    return leads;
  },
  measure(lead, evidence) {
    const perStep = lead.where.map((where) => ({ step: where.step!, values: stepSeconds(evidence, where).filter((s) => s >= 2) }))
      .filter((s) => s.values.length > 0).map((s) => ({ ...s, mid: median(s.values) })).sort((a, b) => b.mid - a.mid);
    const top = perStep[0];
    if (!top) return null;
    return {
      value: top.mid,
      unit: 's_per_run',
      samples: top.values.length,
      summary: `"${top.step}" takes ${seconds(top.mid)} at the median of the ${top.values.length} runs that built.`,
      worth_trying: top.mid >= WORTH_STEP_SECONDS,
    };
  },
};
