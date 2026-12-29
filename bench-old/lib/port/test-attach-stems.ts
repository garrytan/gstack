import * as path from 'node:path';

export interface StemTargetLike {
  id: string;
  sourceFiles: readonly string[];
}

export function normalizeTokenStem(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[_.]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
}

export function extractTestStem(testFile: string): string {
  const base = path.posix.basename(testFile.replace(/\\/g, '/'));
  let stripped = base
    .replace(/\.(?:test|spec)\.[^.]+$/i, '')
    .replace(/(?:[_-](?:test|spec))\.[^.]+$/i, '')
    .replace(/\.[^.]+$/i, '');
  stripped = stripped.replace(/^(?:test|spec)[_-]+/i, '');
  return normalizeTokenStem(stripped);
}

const sourceStemCache = new Map<string, string[]>();

function computeSourceStems(sourceFile: string): string[] {
  const norm = sourceFile.replace(/\\/g, '/');
  const ext = path.posix.extname(norm);
  const base = path.posix.basename(norm, ext).toLowerCase();
  const dir = path.posix.dirname(norm);
  const parentName = dir && dir !== '.' ? path.posix.basename(dir) : '';
  const stems: string[] = [];
  const genericNames = new Set(['index', 'mod', 'lib', 'main', '__init__']);
  if (!genericNames.has(base)) {
    const n = normalizeTokenStem(base);
    if (n.length >= 2) stems.push(n);
  }
  if (parentName && !/^(?:src|lib|crates|packages|rust|app)$/i.test(parentName)) {
    const p = normalizeTokenStem(parentName);
    if (p.length >= 2 && !stems.includes(p)) stems.push(p);
  }
  return stems;
}

export function extractSourceStems(sourceFile: string): string[] {
  let hit = sourceStemCache.get(sourceFile);
  if (!hit) {
    if (sourceStemCache.size > 50_000) sourceStemCache.clear();
    hit = computeSourceStems(sourceFile);
    sourceStemCache.set(sourceFile, hit);
  }
  return hit;
}

function singularizeStem(stem: string): string {
  if (stem.length >= 4 && stem.endsWith('s') && !stem.endsWith('ss')) {
    return stem.slice(0, -1);
  }
  return stem;
}

export function scoreStemMatch(testStem: string, srcStem: string): number {
  if (!testStem || !srcStem) return 0;
  if (testStem === srcStem) return 100;
  const singSrc = singularizeStem(srcStem);
  if (singSrc.length >= 3 && testStem === singSrc) return 90;
  if (srcStem.length >= 3 && testStem.startsWith(`${srcStem}-`)) return 70;
  if (singSrc.length >= 4 && testStem.startsWith(`${singSrc}-`)) return 60;
  if (srcStem.length >= 4 && (`-${testStem}-`.includes(`-${srcStem}-`) || testStem.endsWith(`-${srcStem}`))) {
    return 45;
  }
  if (singSrc.length >= 5 && `-${testStem}-`.includes(`-${singSrc}-`)) {
    return 35;
  }
  return 0;
}

export function findBestStemTarget(
  testFile: string,
  targets: readonly StemTargetLike[],
): { index: number; score: number } | null {
  const testStem = extractTestStem(testFile);
  if (!testStem) return null;
  let bestIdx = -1;
  let bestScore = 0;
  for (let i = 0; i < targets.length; i++) {
    let targetBest = 0;
    for (const sf of targets[i]!.sourceFiles) {
      for (const srcStem of extractSourceStems(sf)) {
        const s = scoreStemMatch(testStem, srcStem);
        if (s > targetBest) targetBest = s;
      }
    }
    if (targetBest > bestScore || (targetBest > 0 && targetBest === bestScore && i > bestIdx)) {
      bestScore = targetBest;
      bestIdx = i;
    }
  }
  return bestIdx >= 0 ? { index: bestIdx, score: bestScore } : null;
}

export function markTargetStemCovered(t: StemTargetLike, tf: string, cov: Set<string>): void {
  const testStem = extractTestStem(tf);
  if (!testStem) return;
  for (const sf of t.sourceFiles) {
    if (extractSourceStems(sf).some((srcStem) => scoreStemMatch(testStem, srcStem) >= 45)) cov.add(sf);
  }
}
