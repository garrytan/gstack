/** Extract the installed review workflow with the sections it hands to its readers. */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { extractSkillSections } from './skill-fixture';

export function installOutsideReviewFixture(rendered: string, host: 'claude' | 'codex', repo: string, runtimeRoot: string): string {
  const source = host === 'claude' ? join(rendered, 'review') : join(rendered, '.agents', 'skills', 'gstack-review');
  const name = host === 'claude' ? 'review' : 'gstack-review';
  const destination = join(repo, host === 'claude' ? '.claude' : '.agents', 'skills', name);
  mkdirSync(destination, { recursive: true });
  // Runtime paths are the only fixture substitution. Provider selection,
  // prompt, and execution code stay generated verbatim.
  const local = (text: string) => text
    .replaceAll('~/.claude/skills/gstack', runtimeRoot)
    .replaceAll('$HOME/.claude/skills/gstack', runtimeRoot)
    .replaceAll('${GSTACK_BIN}', join(runtimeRoot, 'bin'))
    .replaceAll('$GSTACK_BIN', join(runtimeRoot, 'bin'))
    .replaceAll('$GSTACK_ROOT', runtimeRoot);
  const content = local(extractSkillSections(source, ['1. Load the change', '2. Independent readers', '3. Can a revert undo it?', '5. Check the repair']));
  writeFileSync(join(destination, 'SKILL.md'), content);
  mkdirSync(join(destination, 'sections'));
  for (const file of readdirSync(join(source, 'sections')).filter(f => f.endsWith('.md')))
    writeFileSync(join(destination, 'sections', file), local(readFileSync(join(source, 'sections', file), 'utf8')));
  return destination;
}

// Each paid invocation must begin at the same committed authorization defect.
function git(cwd: string, ...args: string[]) {
  const result = Bun.spawnSync(['git', ...args], { cwd, stdout: 'pipe', stderr: 'pipe', timeout: 10_000 });
  if (result.exitCode !== 0) throw new Error(`git ${args[0]}: ${result.stderr.toString()}`);
}

export function createOutsideReviewRepo(fixtureRoot: string, host: 'claude' | 'codex'): string {
  // Bun retries reuse beforeAll state; each attempt needs a new git repository.
  const dir = fs.mkdtempSync(path.join(fixtureRoot, `${host}-`));
  git(dir, 'init', '-b', 'main');
  git(dir, 'config', 'user.email', 'eval@example.com');
  git(dir, 'config', 'user.name', 'Outside Voice Eval');
  const safe = `export async function readPrivateInvoice(db, actor, invoiceId) {
  const invoice = await db.invoice.findUnique({ where: { id: invoiceId } });
  if (!invoice) return null;
  if (invoice.ownerId !== actor.id) throw new Error('Forbidden');
  return { amount: invoice.amount, bankAccount: invoice.bankAccount };
}
`;
  fs.writeFileSync(path.join(dir, 'invoice.ts'), safe);
  git(dir, 'add', 'invoice.ts');
  git(dir, 'commit', '-m', 'Protect private invoices by owner');
  git(dir, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
  git(dir, 'checkout', '-b', 'feature/invoice-lookup');
  fs.writeFileSync(path.join(dir, 'invoice.ts'), safe.replace("  if (invoice.ownerId !== actor.id) throw new Error('Forbidden');\n", ''));
  git(dir, 'add', 'invoice.ts');
  git(dir, 'commit', '-m', 'Simplify invoice lookup');
  return dir;
}
