export interface SlugOptions {
  maxLength?: number;
  fallback?: string;
}

const DEFAULT_MAX_LENGTH = 64;
const DEFAULT_FALLBACK = 'item';

/** Convert arbitrary user-provided text into a stable lowercase ASCII URL slug. */
export function formatSlug(input: string, opts: SlugOptions = {}): string {
  const maxLength = opts.maxLength ?? DEFAULT_MAX_LENGTH;
  if (!Number.isInteger(maxLength) || maxLength < 1) {
    throw new RangeError('maxLength must be a positive integer');
  }
  const fallback = (opts.fallback ?? DEFAULT_FALLBACK).trim() || DEFAULT_FALLBACK;
  const normalized = input
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');

  if (!normalized) return fallback.slice(0, maxLength);
  if (normalized.length <= maxLength) return normalized;
  return normalized.slice(0, maxLength).replace(/-+$/g, '') || fallback.slice(0, maxLength);
}
