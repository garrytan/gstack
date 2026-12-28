/**
 * Shared buffers and types — extracted to break circular dependency
 * between server.ts and browser-manager.ts
 *
 * CircularBuffer<T>: O(1) insert ring buffer with fixed capacity.
 *
 *   ┌───┬───┬───┬───┬───┬───┐
 *   │ 3 │ 4 │ 5 │   │ 1 │ 2 │  capacity=6, head=4, size=5
 *   └───┴───┴───┴───┴─▲─┴───┘
 *                      │
 *                    head (oldest entry)
 *
 *   push() writes at (head+size) % capacity, O(1)
 *   toArray() returns entries in insertion order, O(n)
 *   totalAdded keeps incrementing past capacity (flush cursor)
 */

import { redactUrl } from './audit';

// ─── CircularBuffer ─────────────────────────────────────────

export class CircularBuffer<T> {
  private buffer: (T | undefined)[];
  private seqs: number[];
  private head: number = 0;
  private _size: number = 0;
  private _totalAdded: number = 0;
  readonly capacity: number;

  constructor(capacity: number) {
    this.capacity = capacity;
    this.buffer = new Array(capacity);
    this.seqs = new Array(capacity);
  }

  push(entry: T): void {
    const index = (this.head + this._size) % this.capacity;
    this._totalAdded++;
    this.buffer[index] = entry;
    this.seqs[index] = this._totalAdded;
    if (this._size < this.capacity) {
      this._size++;
    } else {
      // Buffer full — advance head (overwrites oldest)
      this.head = (this.head + 1) % this.capacity;
    }
  }

  /** Return entries in insertion order (oldest first) */
  toArray(): T[] {
    const result: T[] = [];
    for (let i = 0; i < this._size; i++) {
      result.push(this.buffer[(this.head + i) % this.capacity] as T);
    }
    return result;
  }

  /** Return the last N entries (most recent first → reversed to oldest first) */
  last(n: number): T[] {
    const count = Math.min(n, this._size);
    const result: T[] = [];
    const start = (this.head + this._size - count) % this.capacity;
    for (let i = 0; i < count; i++) {
      result.push(this.buffer[(start + i) % this.capacity] as T);
    }
    return result;
  }

  get length(): number {
    return this._size;
  }

  get totalAdded(): number {
    return this._totalAdded;
  }

  clear(): void {
    this.head = 0;
    this._size = 0;
    // Don't reset totalAdded — flush cursor depends on it
  }

  /** Return retained entries added after afterSeq (a previous totalAdded value), oldest first. */
  since(afterSeq: number): T[] {
    const result: T[] = [];
    for (let i = 0; i < this._size; i++) {
      const idx = (this.head + i) % this.capacity;
      if (this.seqs[idx] > afterSeq) {
        result.push(this.buffer[idx] as T);
      }
    }
    return result;
  }

  /** Remove entries matching predicate while preserving order, sequence numbers, and totalAdded. */
  deleteWhere(predicate: (entry: T) => boolean): number {
    const kept: T[] = [];
    const keptSeqs: number[] = [];
    let removed = 0;
    for (let i = 0; i < this._size; i++) {
      const idx = (this.head + i) % this.capacity;
      const entry = this.buffer[idx] as T;
      if (predicate(entry)) {
        removed++;
      } else {
        kept.push(entry);
        keptSeqs.push(this.seqs[idx]);
      }
    }
    if (removed === 0) return 0;
    this.buffer = new Array(this.capacity);
    this.seqs = new Array(this.capacity);
    for (let i = 0; i < kept.length; i++) {
      this.buffer[i] = kept[i];
      this.seqs[i] = keptSeqs[i];
    }
    this.head = 0;
    this._size = kept.length;
    return removed;
  }

  /** Get entry by index (0 = oldest) */
  get(index: number): T | undefined {
    if (index < 0 || index >= this._size) return undefined;
    return this.buffer[(this.head + index) % this.capacity];
  }

  /** Set entry by index (0 = oldest) — used by network response matching */
  set(index: number, entry: T): void {
    if (index < 0 || index >= this._size) return;
    this.buffer[(this.head + index) % this.capacity] = entry;
  }
}

// ─── Entry Types ────────────────────────────────────────────

export interface LogEntry {
  timestamp: number;
  level: string;
  text: string;
  tabId?: number;
  sites?: string[];    // sites on the page at that moment (agent-sites.ts)
}

export interface NetworkEntry {
  timestamp: number;
  method: string;
  url: string;
  status?: number;
  duration?: number;
  size?: number;
  failure?: string;
  tabId?: number;
  sites?: string[];    // sites on the page at that moment (agent-sites.ts)
}

export interface DialogEntry {
  timestamp: number;
  type: string;        // 'alert' | 'confirm' | 'prompt' | 'beforeunload'
  message: string;
  defaultValue?: string;
  action: string;      // 'accepted' | 'dismissed'
  response?: string;   // text provided for prompt
  tabId?: number;
  sites?: string[];    // sites on the page at that moment (agent-sites.ts)
}

// ─── Buffer Instances ───────────────────────────────────────

const HIGH_WATER_MARK = 50_000;

export const consoleBuffer = new CircularBuffer<LogEntry>(HIGH_WATER_MARK);
export const networkBuffer = new CircularBuffer<NetworkEntry>(HIGH_WATER_MARK);
export const dialogBuffer = new CircularBuffer<DialogEntry>(HIGH_WATER_MARK);

// ─── Convenience add functions ──────────────────────────────

export function addConsoleEntry(entry: LogEntry) {
  consoleBuffer.push(entry);
}

export function addNetworkEntry(entry: NetworkEntry) {
  networkBuffer.push(entry);
}

export function addDialogEntry(entry: DialogEntry) {
  dialogBuffer.push(entry);
}

/** Render status or failure text for a network entry. */
export function formatNetworkStatus(e: NetworkEntry): string {
  if (e.failure) {
    const failLabel = e.failure === 'failed' ? 'FAILED' : `FAILED (${e.failure})`;
    return e.status !== undefined ? `${e.status} ${failLabel}` : failLabel;
  }
  return e.status !== undefined ? String(e.status) : 'pending';
}

/** Render one network metadata line (preserving 0ms and 0B values). */
export function formatNetworkEntryLine(e: NetworkEntry, url: string = e.url): string {
  return `${e.method} ${url} → ${formatNetworkStatus(e)} (${e.duration ?? '?'}ms, ${e.size ?? '?'}B)`;
}

/** One browse-network.log line. The URL goes through redactUrl, so its query values, userinfo and fragment never reach disk. */
export function formatNetworkLogLine(e: NetworkEntry): string {
  return `[${new Date(e.timestamp).toISOString()}] ${formatNetworkEntryLine(e, redactUrl(e.url))}`;
}

/** One browse-dialog.log line. The prompt response is text the agent typed (dialog-accept), so it never reaches disk. */
export function formatDialogLogLine(e: DialogEntry): string {
  const response = e.response ? ' "[REDACTED]"' : '';
  return `[${new Date(e.timestamp).toISOString()}] [${e.type}] "${e.message}" → ${e.action}${response}`;
}
