import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { skillCensus } from './helpers/skill-census';

/**
 * Aggregate discovery-surface budget: the sum of every skill's frontmatter
 * `name` + `description` is what EVERY host loads at discovery, every session.
 *
 * This is the missing enforcement layer over the existing catalog-trim
 * mechanism: `applyCatalogTrim` in scripts/gen-skill-docs.ts (~line 865)
 * shapes each description, and the 160KB per-file warn (~line 1015) covers
 * BODY size — neither caps the aggregate frontmatter the catalog is made of.
 *
 * Import-free by design: parses skills' SKILL.md frontmatter directly. Do not
 * import gen-skill-docs internals here — this test must survive generator
 * refactors.
 *
 * Budget derivation (re-derive it, do not trust the number):
 *   ref     this commit
 *   method  for each authored skill (test/helpers/skill-census.ts
 *           authoredSkills — symlink-deduped, root router excluded) plus the
 *           root router's `_gstack-command` alias frontmatter as one separate
 *           line item, run parseFrontmatter() below and sum
 *           Buffer.byteLength(name) + Buffer.byteLength(description);
 *           token-equivalents = ceil(bytes / 4).
 *   ref     deslop-shared-libs addition on base a6b3a575 (2026-09-16)
 *   result  pre-addition aggregate 4,593 bytes; deslop-shared-libs adds
 *           82 bytes (name + concise description), yielding 4,675 bytes
 *           = 1,169 token-equivalents including the root router alias.
 * New-skill ratchet: previous ceiling 1,150 + ceil(82 / 4) = 1,171
 * token-equivalents (4,684 bytes), leaving 9 bytes. Existing descriptions
 * are unchanged. Dominant skill: design-consultation at 229 bytes.
 *   ref     test-audit addition on base 943105f1 (2026-09-29)
 *   result  pre-addition aggregate 4,680 bytes; test-audit adds 92 bytes
 *           (name + concise description), yielding 4,772 bytes = 1,193
 *           token-equivalents including the root router alias.
 * New-skill ratchet: previous ceiling 1,171 + ceil(92 / 4) = 1,194
 * token-equivalents (4,776 bytes), leaving 4 bytes. Existing descriptions
 * are unchanged.
 *   ref     eval-plan addition on base 7552362 (2026-10-10)
 *   result  pre-addition aggregate 4,776 bytes; eval-plan adds 10 bytes
 *           (its description is a `|` block scalar, counted as the other
 *           block-scalar skills are), yielding 4,786 bytes = 1,197
 *           token-equivalents including the root router alias.
 * New-skill ratchet: previous ceiling 1,194 + ceil(10 / 4) = 1,197
 * token-equivalents (4,788 bytes), leaving 2 bytes. Existing descriptions
 * are unchanged.
 *   ref     captain addition on base ab9a854b (2026-10-26)
 *   result  pre-addition aggregate 4,786 bytes; captain adds 214 bytes (name
 *           plus the one-sentence catalog lead naming the /crew alias),
 *           yielding 5,000 bytes = 1,250 token-equivalents including the root
 *           router alias.
 * New-skill ratchet: previous ceiling 1,197 + ceil(214 / 4) = 1,251
 * token-equivalents (5,004 bytes), leaving 4 bytes. Existing descriptions
 * are unchanged.
 *   ref     ubicloud addition on base 4d48d39e (2026-10-26)
 *   result  pre-addition aggregate 5,000 bytes; ubicloud adds 150 bytes
 *           (name + the generator's catalog-trimmed one-line description),
 *           yielding 5,150 bytes = 1,288 token-equivalents including the
 *           root router alias.
 * New-skill ratchet: previous ceiling 1,251 + ceil(150 / 4) = 1,289
 * token-equivalents (5,156 bytes), leaving 6 bytes. Existing descriptions
 * are unchanged.
 *   ref     design-motion addition on base 6c5b2d46 (2026-10-27), Garry
 *           2026-10-25 'Do it' (GSTA-92 plan item 15)
 *   result  pre-addition aggregate 5,150 bytes; design-motion adds 99 bytes
 *           (name + the trimmed lead "animate an approved design into a
 *           seamless MP4 and GIF loop"), yielding 5,249 bytes = 1,313
 *           token-equivalents including the root router alias.
 * New-skill ratchet: previous ceiling 1,289 + ceil(99 / 4) = 1,314
 * token-equivalents (5,256 bytes), leaving 7 bytes. Existing descriptions
 * are unchanged.
 *   ref     modernize addition on base d9b0d600 (2026-10-27), Garry
 *           2026-10-26 'Do it, send' (plans/absorb-tstack.md item 3)
 *   result  pre-addition aggregate 5,249 bytes; modernize adds 178 bytes
 *           (name plus the one-sentence catalog lead naming the three
 *           verdicts), yielding 5,427 bytes = 1,357 token-equivalents
 *           including the root router alias.
 * New-skill ratchet: previous ceiling 1,314 + ceil(178 / 4) = 1,359
 * token-equivalents (5,436 bytes), leaving 9 bytes. Existing descriptions
 * are unchanged.
 *   ref     write-skill addition on base 10b77de (2026-10-27), Garry
 *           2026-10-27 'Rec' (GSTA-133 plan, autoplan-20261027230116)
 *   result  pre-addition aggregate 5,427 bytes; write-skill adds 135 bytes
 *           (name plus the one-sentence catalog lead), yielding 5,562 bytes
 *           = 1,391 token-equivalents including the root router alias.
 * New-skill ratchet: previous ceiling 1,359 + ceil(135 / 4) = 1,393
 * token-equivalents (5,572 bytes), leaving 10 bytes. Existing descriptions
 * are unchanged.
 *   ref     verify addition on base a77fae2 (2026-10-31), GST-116 plan v3
 *           (autoplan-20261029160221, APPROVED gate_rev 3)
 *   result  pre-addition aggregate 5,564 bytes; verify adds 118 bytes
 *           (name plus the one-sentence catalog lead), yielding 5,682 bytes
 *           = 1,421 token-equivalents including the root router alias.
 * New-skill ratchet: previous ceiling 1,393 + ceil(118 / 4) = 1,423
 * token-equivalents (5,692 bytes), leaving 10 bytes. Existing descriptions
 * are unchanged.
 *   ref     runaway-stopper addition on base f8085aa (2026-11-03), GST-1279
 *   result  pre-addition aggregate 5,682 bytes; runaway-stopper adds 115
 *           bytes (name plus a trimmed two-sentence description), yielding
 *           5,797 bytes = 1,450 token-equivalents including the root router alias.
 * New-skill ratchet: previous ceiling 1,423 + ceil(115 / 4) = 1,452
 * token-equivalents (5,808 bytes), leaving 11 bytes. Existing descriptions
 * are unchanged.
 *   ref     GST-2774 when-to-use clause on base 0326b14 (2026-11-14)
 *   result  every trimmed Claude description keeps a when-to-use clause of at
 *           most 64 chars (its triggers list, else its "Use when" sentence;
 *           scripts/gen-skill-docs.ts buildTrimmedDescription), and /review,
 *           /plan-eng-review and the root router reworded their leads;
 *           measured 9,173 bytes = 2,294 token-equivalents, then 9,160
 *           bytes = 2,290 after /ship's list dropped "deploy this" (it
 *           belongs to /land-and-deploy). Deliberate
 *           growth, not a new skill: in GSTA-558's trials Opus 5.5 skipped
 *           /review on "review my changes" (0 of 3, 3 of 3 with the full
 *           text) and loaded no planning skill on "plan this feature" (0 of 9).
 * GST-3654 (2026-11-24, Garry "Do it" on B1): /ship is listed as /gstack-ship,
 *           because Claude Code keeps the name ship for its own built-in
 *           (#4775); measured 2,292 (9,165 bytes), was 2,290.
 * digital-twin (2026-12-02): new opt-in /digital-twin skill in dev-tools pack
 *           adds 169 bytes (name 12 + trimmed description 157); measured
 *           9,240 bytes = 2,310 token-equivalents across 62 authored skills.
 * digital-twin trigger sharpening (2026-12-03): rewrote opt-in /digital-twin
 *           catalog lead to an action-oriented "Use when..." trigger (+48 B on
 *           digital-twin only; +0 B on Core-10 default installs); measured
 *           9,288 bytes = 2,322 token-equivalents across 62 authored skills.
 * 160-char description cap (#5041, 2026-12-03): tightened all 15 shipped skill
 *           descriptions over 160 chars to <=160 chars (collapsed whitespace),
 *           lowered CATALOG_DESCRIPTION_MAX to 160, and switched frontmatter
 *           parsing to Bun.YAML.parse (fixing block-scalar | measurement for
 *           eval-plan); measured 8,702 bytes = 2,176 token-equivalents across
 *           62 authored skills + root router (Core-10 + upgrade: 1,534 -> 1,469 B).
 * ci-audit (2026-12-04): new opt-in /ci-audit skill in ops pack adds 161 bytes
 *           (name 8 + trimmed description 153; +0 B on Core-10 default installs);
 *           measured 8,857 bytes = 2,215 token-equivalents across 63 authored
 *           skills + root router.
 * port (2026-12-05): new opt-in /port skill in dev-tools pack adds 136 bytes
 *           (name 4 + collapsed description 132; +0 B on Core-10 default installs);
 *           measured 8,993 bytes = 2,249 token-equivalents across 64 authored
 *           skills + root router.
 * design-taste (2026-12-06): new opt-in /design-taste skill in design pack adds
 *           149 bytes (name 12 + collapsed description 137; +0 B on Core-10
 *           default installs); measured 9,142 bytes = 2,286 token-equivalents
 *           across 65 authored skills + root router.
 * skill-trigger descriptions & boundary guard (2026-12-11): tightened 10 skill
 *           descriptions with explicit scope/negative-trigger boundaries, added
 *           the missing (gstack) tag on 4 skills, replaced em dashes in 6 YAML
 *           descriptions, and preserved short boundary sentences in Catalog Trim
 *           (every skill remains <=160 chars and <=260 bytes); measured 9,420
 *           bytes = 2,355 token-equivalents across 65 authored skills + root router.
 * New ceiling: 2,356 token-equivalents (9,424 bytes), leaving 4 bytes.
 * merge-queue (2026-12-15, base a38060858): 84 bytes in the optional
 * release pack, zero in core. Full catalog: 9,504 bytes, 2,376 equivalents.
 * complexity-killer (2026-12-16, base 20ec57dae): 133 bytes in the optional
 * ops pack, zero in core. Full catalog: 9,637 bytes, 2,410 equivalents.
 * implement (2026-12-15, rebased 2026-12-17 onto the complexity-killer base):
 *           new opt-in /implement skill in the dev-tools pack adds 147 bytes
 *           (name 9 + collapsed description 138; +0 B on Core-10 default
 *           installs). Full catalog: 9,784 bytes = 2,446 token-equivalents.
 */
const CATALOG_BUDGET_TOKEN_EQUIVALENTS = 2_446;

// Largest today: design-consultation at 177 bytes (name + description). A
// description that needs more than 260 bytes is a body paragraph, not a catalog entry.
const PER_SKILL_BYTE_CAP = 260;

// Claude Code truncates skill descriptions over 160 characters (collapsed
// whitespace) in its skill listing when the listing budget is tight (#5041).
const PER_SKILL_DESCRIPTION_CHAR_CAP = 160;

const RATCHET_PROTOCOL =
  'Adding a skill? Re-measure with: bun test test/catalog-budget.test.ts ' +
  '(the failure prints the new total). Update CATALOG_BUDGET_TOKEN_EQUIVALENTS ' +
  'AND the derivation comment (ref/date/value/which skill moved it) in the ' +
  'SAME commit. Growing an existing description? Trim it instead — the ' +
  'catalog is what every host loads at discovery, every session.';

const ROOT = join(import.meta.dir, '..');

function parseFrontmatter(body: string): { name: string; description: string } {
  const match = body.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!match) return { name: '', description: '' };
  const parsed = Bun.YAML.parse(match[1]) as Record<string, unknown> | null;
  const name = typeof parsed?.name === 'string' ? parsed.name.trim() : '';
  const description = typeof parsed?.description === 'string'
    ? parsed.description.replace(/\s+/g, ' ').trim()
    : '';
  return { name, description };
}

interface CatalogEntry {
  skill: string;
  name: string;
  description: string;
  bytes: number;
}

function catalogEntries(): CatalogEntry[] {
  const entries: CatalogEntry[] = [];
  for (const skill of skillCensus(ROOT).authoredSkills) {
    const body = readFileSync(join(ROOT, skill, 'SKILL.md'), 'utf8');
    const { name, description } = parseFrontmatter(body);
    entries.push({
      skill,
      name,
      description,
      bytes: Buffer.byteLength(name) + Buffer.byteLength(description),
    });
  }
  // The root SKILL.md is a router, registered by setup as the
  // `_gstack-command` alias — not an authored skill, but its frontmatter
  // still ships in the catalog, so it counts as one line item.
  const router = parseFrontmatter(readFileSync(join(ROOT, 'SKILL.md'), 'utf8'));
  if (router.name && router.description) {
    entries.push({
      skill: '(root router)',
      name: router.name,
      description: router.description,
      bytes: Buffer.byteLength(router.name) + Buffer.byteLength(router.description),
    });
  }
  return entries;
}

describe('catalog discovery-surface budget', () => {
  test(`aggregate frontmatter stays within ${CATALOG_BUDGET_TOKEN_EQUIVALENTS} token-equivalents`, () => {
    const entries = catalogEntries();
    const prior = entries.filter(e => e.skill !== 'complexity-killer');
    expect(prior.reduce((sum, e) => sum + e.bytes, 0)).toBeLessThanOrEqual(9_651);
    const totalBytes = entries.reduce((sum, e) => sum + e.bytes, 0);
    const estimatedTokens = Math.ceil(totalBytes / 4);
    const delta = estimatedTokens - CATALOG_BUDGET_TOKEN_EQUIVALENTS;
    expect(
      estimatedTokens,
      `Catalog is ${estimatedTokens} token-equivalents (${totalBytes} bytes), ` +
        `${delta} over the ${CATALOG_BUDGET_TOKEN_EQUIVALENTS} budget. ${RATCHET_PROTOCOL}`
    ).toBeLessThanOrEqual(CATALOG_BUDGET_TOKEN_EQUIVALENTS);
  });

  test(`every skill's name + description stays under ${PER_SKILL_BYTE_CAP} bytes`, () => {
    for (const entry of catalogEntries()) {
      expect(
        entry.bytes,
        `${entry.skill}: name + description is ${entry.bytes} bytes, ` +
          `${entry.bytes - PER_SKILL_BYTE_CAP} over the ${PER_SKILL_BYTE_CAP}-byte ` +
          `per-skill cap. ${RATCHET_PROTOCOL}`
      ).toBeLessThanOrEqual(PER_SKILL_BYTE_CAP);
    }
  });

  test(`every shipped skill description stays within ${PER_SKILL_DESCRIPTION_CHAR_CAP} characters`, () => {
    const offenders = catalogEntries()
      .filter((entry) => entry.description.length > PER_SKILL_DESCRIPTION_CHAR_CAP)
      .map((entry) => `${entry.skill}: ${entry.description.length} chars (+${entry.description.length - PER_SKILL_DESCRIPTION_CHAR_CAP})`);
    expect(
      offenders,
      `Skill descriptions over ${PER_SKILL_DESCRIPTION_CHAR_CAP} chars (collapsed whitespace) truncate in Claude Code's skill listing:\n  ${offenders.join('\n  ')}\nEdit the skill's SKILL.md.tmpl and run bun run gen:skill-docs.`,
    ).toEqual([]);
  });

  test('every skill has a non-empty description', () => {
    for (const entry of catalogEntries()) {
      expect(entry.description, `${entry.skill}: empty or missing frontmatter description`).not.toBe('');
    }
  });
});
