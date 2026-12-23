/**
 * Minimal pure-TypeScript ZIP reader for make-pdf tests (no external `unzip` CLI).
 * Delegates to the shared reader in `lib/zip-reader.ts`.
 */
export { listZipEntries, readZipEntry } from '../../../lib/zip-reader';
