/**
 * CI divides a long free test file into parts that run on different machines
 * (scripts/lib/free-parts.ts). A plan and its results name one as
 * `test/x.test.ts [2/6]`; readers that count, carry or blame files want the file.
 */
const PART = / \[(\d+)\/(\d+)\]$/;

export const partName = (file: string, part: number, parts: number): string => `${file} [${part}/${parts}]`;

/** The test file a planned name stands for; a whole file is its own name. */
export const testFileOf = (planned: string): string => planned.replace(PART, '');

export const isPartName = (planned: string): boolean => PART.test(planned);

/** Every test file the planned names cover, once each, in the order first seen. */
export const testFilesOf = (planned: readonly string[]): string[] => [...new Set(planned.map(testFileOf))];
