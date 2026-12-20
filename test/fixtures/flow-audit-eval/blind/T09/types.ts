export type ReleaseState = 'queued' | 'dispatched_unknown' | 'published' | 'dead' | 'withdrawn';

export interface ReleaseJob {
  id: string;
  packageName: string;
  version: string;
  digest: string;
  seq: number;
  state: ReleaseState;
  attempts: number;
  maxAttempts: number;
  publishKey?: string;
  registryReceiptId: string | null;
  lastError: string | null;
}

export interface SigningLock {
  tryAcquire(packageName: string): boolean;
  release(packageName: string): void;
}

export interface RegistryClient {
  publish(req: {
    packageName: string;
    version: string;
    digest: string;
    publishKey?: string;
  }): { ok: true; receiptId: string } | { ok: false; code: 'TRANSIENT_503' | 'INVALID_DIGEST' };
  lookupByPublishKey?(key: string): { found: true; receiptId: string } | { found: false };
}

export interface PipelineHooks {
  afterRegistryBeforeSave?(): void;
}
