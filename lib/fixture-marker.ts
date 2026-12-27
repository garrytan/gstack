/**
 * The file that marks a test fixture root (GST-1695). test-setup.ts writes it into the one per-process directory every
 * test's temp paths land under, so a scan of a shared temp folder can tell a test fixture from real work.
 */
export const FIXTURE_MARKER = '.gstack-test-fixture';
