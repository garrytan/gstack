import * as fs from 'node:fs';
import * as path from 'node:path';
import { discoverTemplates } from '../scripts/discover-skills';
import { extractNameAndDescription } from '../scripts/external-skill-names';

const ROOT = path.resolve(import.meta.dir, '..');

export const SKILL_PACKS_FILE = 'packs/skill-packs.json';
export const OPT_IN_MANIFEST_FILE = 'packs/opt-in-manifest.json';
export const DEFAULT_PACK = 'core';
export const FULL_PACK = 'full';

export interface SkillPackDef {
  description: string;
  default?: boolean;
  skills?: string[];
  includes_packs?: string[];
}

export interface SkillPacksRegistry {
  schema_version: 1;
  default_pack: string;
  routing: 'explicit-opt-in';
  packs: Record<string, SkillPackDef>;
}

export interface ResolvedSkillPacks {
  packs: string[];
  includes: string[];
  enabledSkills: Set<string>;
  allSkills: Set<string>;
  coreOnly: boolean;
  isFull: boolean;
}

export interface OptInSkillEntry {
  name: string;
  dir: string;
  pack: string;
  description: string;
  path: string;
  template_path: string;
}

export interface OptInManifest {
  schema_version: 1;
  source: 'garrytan/gstack';
  routing: 'explicit-opt-in';
  default_pack: string;
  core_skills: string[];
  packs: Record<string, { description: string; count: number; skills: string[] }>;
  skills: OptInSkillEntry[];
}

const KNOWN_EXACT_PREFIXED = new Set(['gstack-upgrade']);

export function normalizeSkillName(raw: string): string {
  const cleaned = raw.trim().toLowerCase().replace(/^\//, '');
  if (!cleaned) return '';
  if (KNOWN_EXACT_PREFIXED.has(cleaned)) return cleaned;
  if (cleaned === 'gstack-ship') return 'ship';
  if (cleaned.startsWith('gstack-')) return cleaned.slice('gstack-'.length);
  return cleaned;
}

export function loadSkillPacks(root = ROOT): SkillPacksRegistry {
  const file = path.join(root, SKILL_PACKS_FILE);
  return JSON.parse(fs.readFileSync(file, 'utf-8')) as SkillPacksRegistry;
}

export function listAllPackSkills(registry: SkillPacksRegistry): Set<string> {
  const all = new Set<string>();
  for (const def of Object.values(registry.packs)) {
    for (const s of def.skills ?? []) all.add(s);
  }
  return all;
}

function parseList(input: string | string[] | undefined): string[] {
  if (!input) return [];
  const raw = Array.isArray(input) ? input : input.split(/[\s,]+/);
  return raw.map(s => s.trim().toLowerCase()).filter(Boolean);
}

export function resolveSkillPacks(input: {
  packs?: string | string[];
  includes?: string | string[];
  disabled?: string | string[];
  registry?: SkillPacksRegistry;
  root?: string;
} = {}): ResolvedSkillPacks {
  const registry = input.registry ?? loadSkillPacks(input.root);
  const allSkills = listAllPackSkills(registry);
  const validPacks = Object.keys(registry.packs).sort();

  const requestedPacks = parseList(input.packs);
  const packList = requestedPacks.length > 0 ? requestedPacks : [registry.default_pack];

  const resolvedPacks: string[] = [];
  const seenPacks = new Set<string>();
  const addPack = (name: string) => {
    if (!Object.hasOwn(registry.packs, name)) {
      throw new Error(`Unknown skill pack "${name}". Valid packs: ${validPacks.join(', ')}`);
    }
    if (!seenPacks.has(name)) {
      seenPacks.add(name);
      resolvedPacks.push(name);
    }
  };

  for (const name of packList) addPack(name);

  const enabledSkills = new Set<string>();
  const expandPack = (name: string, stack = new Set<string>()) => {
    if (stack.has(name)) return;
    stack.add(name);
    const def = registry.packs[name];
    for (const s of def.skills ?? []) enabledSkills.add(s);
    for (const sub of def.includes_packs ?? []) expandPack(sub, stack);
  };

  // Core pack is always included so `--pack design` adds design on top of Core-10.
  expandPack(registry.default_pack);
  for (const name of resolvedPacks) expandPack(name);

  const normalizedIncludes: string[] = [];
  for (const raw of parseList(input.includes)) {
    const skill = normalizeSkillName(raw);
    if (!allSkills.has(skill)) {
      throw new Error(`Unknown skill "${raw}" in --include. See packs/skill-packs.json for valid skill names.`);
    }
    if (!normalizedIncludes.includes(skill)) normalizedIncludes.push(skill);
    enabledSkills.add(skill);
  }

  for (const raw of parseList(input.disabled)) {
    const skill = normalizeSkillName(raw);
    if (skill) enabledSkills.delete(skill);
  }

  const isFull = seenPacks.has(FULL_PACK) || enabledSkills.size === allSkills.size;
  const coreSkills = new Set(registry.packs[registry.default_pack]?.skills ?? []);
  const coreOnly = !isFull
    && normalizedIncludes.length === 0
    && resolvedPacks.every(p => p === registry.default_pack)
    && enabledSkills.size === coreSkills.size
    && [...coreSkills].every(s => enabledSkills.has(s));

  return {
    packs: resolvedPacks,
    includes: normalizedIncludes,
    enabledSkills,
    allSkills,
    coreOnly,
    isFull,
  };
}

/** True iff a skill directory or skill name should be linked for the given pack resolution. */
export function isSkillEnabled(dirOrSkillName: string, enabled: ReadonlySet<string>): boolean {
  const raw = dirOrSkillName.trim();
  if (raw === 'gstack' || raw === '_gstack-command' || raw === 'gstack-upgrade') return true;
  const norm = normalizeSkillName(raw);
  if (norm === 'gstack' || norm === 'gstack-upgrade') return true;
  return enabled.has(norm);
}

export function validateSkillPacksRegistry(root = ROOT): string[] {
  const problems: string[] = [];
  const registry = loadSkillPacks(root);

  if (registry.schema_version !== 1) problems.push(`schema_version must be 1 (got ${registry.schema_version})`);
  if (registry.default_pack !== DEFAULT_PACK) problems.push(`default_pack must be "${DEFAULT_PACK}"`);
  if (registry.routing !== 'explicit-opt-in') problems.push('routing must be "explicit-opt-in" (no gbrain skill-resolver routing)');

  const rawText = JSON.stringify(registry);
  if (/skill_resolver|gbrain_route|resolver_route/i.test(rawText)) {
    problems.push('registry must not configure gbrain skill-resolver routing');
  }

  const core = registry.packs[DEFAULT_PACK];
  if (!core || !Array.isArray(core.skills) || core.skills.length !== 10) {
    problems.push(`pack "core" must contain exactly 10 skills (got ${core?.skills?.length ?? 0})`);
  }

  const seen = new Map<string, string>();
  const leafPacks: string[] = [];
  for (const [packName, def] of Object.entries(registry.packs)) {
    if (def.skills) {
      leafPacks.push(packName);
      for (const skill of def.skills) {
        if (seen.has(skill)) {
          problems.push(`skill "${skill}" is listed in both "${seen.get(skill)}" and "${packName}"`);
        } else {
          seen.set(skill, packName);
        }
        const dirPath = path.join(root, skill);
        if (!fs.existsSync(path.join(dirPath, 'SKILL.md.tmpl')) && !fs.existsSync(path.join(dirPath, 'SKILL.md'))) {
          problems.push(`pack "${packName}" lists "${skill}", which has no SKILL.md or SKILL.md.tmpl`);
        }
      }
    }
  }

  const full = registry.packs[FULL_PACK];
  if (!full || !Array.isArray(full.includes_packs)) {
    problems.push('meta-pack "full" must define includes_packs');
  } else {
    const missingFromFull = leafPacks.filter(p => !full.includes_packs!.includes(p));
    if (missingFromFull.length > 0) {
      problems.push(`pack "full" is missing packs: ${missingFromFull.join(', ')}`);
    }
  }

  const discovered = discoverTemplates(root)
    .map(t => path.dirname(t.tmpl))
    .filter(dir => dir !== '.' && dir !== '');
  for (const dir of discovered) {
    if (!seen.has(dir)) problems.push(`repo skill "${dir}" is missing from packs/skill-packs.json`);
  }
  for (const skill of seen.keys()) {
    if (!discovered.includes(skill)) problems.push(`pack skill "${skill}" does not match a repo skill template`);
  }

  return problems;
}

export function buildOptInManifest(root = ROOT): OptInManifest {
  const registry = loadSkillPacks(root);
  const coreSkills = [...(registry.packs[registry.default_pack]?.skills ?? [])];
  const packs: OptInManifest['packs'] = {};
  const skills: OptInSkillEntry[] = [];

  for (const [packName, def] of Object.entries(registry.packs)) {
    if (packName === registry.default_pack || !def.skills) continue;
    const sortedSkills = [...def.skills].sort();
    packs[packName] = {
      description: def.description,
      count: sortedSkills.length,
      skills: sortedSkills,
    };
    for (const dir of sortedSkills) {
      const mdRel = `${dir}/SKILL.md`;
      const tmplRel = `${dir}/SKILL.md.tmpl`;
      const hasMd = fs.existsSync(path.join(root, mdRel));
      const readPath = hasMd ? path.join(root, mdRel) : path.join(root, tmplRel);
      const raw = fs.readFileSync(readPath, 'utf-8');
      const { name, description } = extractNameAndDescription(raw);
      let cleanedDesc = description.replace(/\s+/g, ' ').trim();
      if ((cleanedDesc.startsWith('"') && cleanedDesc.endsWith('"')) || (cleanedDesc.startsWith("'") && cleanedDesc.endsWith("'"))) {
        cleanedDesc = cleanedDesc.slice(1, -1);
      }
      const singleLineDesc = cleanedDesc.replace(/\\"/g, '"').trim();
      skills.push({
        name: name || dir,
        dir,
        pack: packName,
        description: singleLineDesc,
        path: hasMd ? mdRel : tmplRel,
        template_path: tmplRel,
      });
    }
  }

  skills.sort((a, b) => a.dir.localeCompare(b.dir));
  return {
    schema_version: 1,
    source: 'garrytan/gstack',
    routing: 'explicit-opt-in',
    default_pack: registry.default_pack,
    core_skills: coreSkills,
    packs,
    skills,
  };
}

export function renderOptInManifestJson(root = ROOT): string {
  return JSON.stringify(buildOptInManifest(root), null, 2) + '\n';
}
