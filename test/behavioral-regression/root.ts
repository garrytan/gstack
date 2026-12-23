import * as fs from 'node:fs';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';

const DEFAULT_REPO_ROOT = path.resolve(import.meta.dir, '../..');

export function resolveRegressionRoot(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.GSTACK_REGRESSION_ROOT?.trim() || env.FIXTURE_ROOT?.trim() || env.SUT_ROOT?.trim();
  if (!override) return DEFAULT_REPO_ROOT;
  const resolved = path.resolve(override);
  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
    throw new Error(`Behavioral regression root does not exist or is not a directory: ${resolved}`);
  }
  return resolved;
}

export function importFromRoot<T = Record<string, unknown>>(root: string, relPath: string): Promise<T> {
  return import(pathToFileURL(path.join(root, relPath)).href) as Promise<T>;
}
