export interface Client { getJson(path: string): unknown }

export function listWorkflowRuns(client: Client, repo: string, workflow: string, opts: { maxPages?: number } = {}) {
  const out: unknown[] = [];
  for (let page = 1; page <= (opts.maxPages ?? 20); page++) {
    const body = client.getJson(`repos/${repo}/actions/workflows/${workflow}/runs?per_page=100&page=${page}`) as { workflow_runs?: unknown[] };
    const runs = Array.isArray(body?.workflow_runs) ? body.workflow_runs : [];
    out.push(...runs);
    if (runs.length < 100) break;
  }
  return out;
}

export function listRunJobs(client: Client, repo: string, runId: number, attempt = 1) {
  const out: unknown[] = [];
  for (let page = 1; page <= 10; page++) {
    const body = client.getJson(`repos/${repo}/actions/runs/${runId}/attempts/${attempt}/jobs?per_page=100&page=${page}`) as { jobs?: unknown[] };
    const jobs = Array.isArray(body?.jobs) ? body.jobs : [];
    out.push(...jobs);
    if (jobs.length < 100) break;
  }
  return out;
}
