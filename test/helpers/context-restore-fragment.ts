import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';

/**
 * Initialize project ownership in `gstackHome` via `bin/gstack-slug` and return
 * the resolved slug. Seeding `projects/<slug>/checkpoints/` without running
 * `bin/gstack-slug` first leaves `.repo-identity` absent, so `gstack-slug`
 * later treats the directory as an unowned `LEGACY_BUCKET`, hashes the project
 * to `<slug>-<8hex>`, and `bin/gstack-context-checkpoint` reports `NO_CHECKPOINTS`.
 */
export function initContextSkillsSlug(
  workDir: string,
  gstackHome: string,
  gstackSlugBin: string,
): string {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined) env[k] = v;
  delete env.GSTACK_PROJECT_SLUG;
  delete env.GSTACK_STATE_DIR;
  delete env.CLAUDE_PROJECT_DIR;
  env.GSTACK_HOME = gstackHome;
  env.GSTACK_STATE_ROOT = gstackHome;

  const result = spawnSync('bash', [gstackSlugBin], {
    cwd: workDir,
    env,
    encoding: 'utf-8',
    timeout: 10_000,
  });
  if (result.error) {
    throw new Error(`initContextSkillsSlug: failed to run ${gstackSlugBin}: ${result.error.message}`);
  }
  if (result.status !== 0) {
    throw new Error(`initContextSkillsSlug: ${gstackSlugBin} exited ${result.status}: ${result.stderr || result.stdout}`);
  }
  const slug = result.stdout.match(/^SLUG=([^\r\n]+)$/m)?.[1]?.trim();
  if (!slug) {
    throw new Error(`initContextSkillsSlug: missing SLUG= line in output: ${result.stdout}`);
  }
  return slug;
}

/** Seed a saved-context checkpoint markdown file under `gstackHome/projects/<slug>/checkpoints/`. */
export function seedContextSave(
  gstackHome: string,
  slug: string,
  filename: string,
  frontmatter: Record<string, string>,
  body: string,
): string {
  const dir = path.join(gstackHome, 'projects', slug, 'checkpoints');
  fs.mkdirSync(dir, { recursive: true });
  const fm = '---\n' + Object.entries(frontmatter).map(([k, v]) => `${k}: ${v}`).join('\n') + '\n---\n';
  const filePath = path.join(dir, filename);
  fs.writeFileSync(filePath, fm + body);
  return filePath;
}

/**
 * Verdict for the context-restore-fragment-match E2E: which checkpoint did the
 * agent restore? The evidence is the agent's own report (top-level assistant
 * text plus the final result), never tool output. Restore has to inspect the
 * candidates to find the one whose title matches, so every checkpoint body can
 * appear in Bash or Read output without being the restored context.
 */
export interface FragmentRestoreRun {
  output?: string;
  transcript?: any[];
}

export function agentReport(result: FragmentRestoreRun): string {
  const parts: string[] = [];
  for (const event of result.transcript || []) {
    if (event?.type !== 'assistant' || event.parent_tool_use_id) continue;
    for (const block of event.message?.content || []) {
      if (block?.type === 'text' && typeof block.text === 'string') parts.push(block.text);
    }
  }
  if (result.output) parts.push(result.output);
  return parts.join('\n');
}

export function fragmentRestoreVerdict(
  result: FragmentRestoreRun,
  markers: { restored: string; others: string[] },
): { loadedTarget: boolean; didNotLoadOthers: boolean } {
  const report = agentReport(result);
  return {
    loadedTarget: report.includes(markers.restored),
    didNotLoadOthers: markers.others.every((marker) => !report.includes(marker)),
  };
}
