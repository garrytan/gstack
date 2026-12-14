/**
 * Single-fd O_NOFOLLOW portable JSONL feed appender for GBrain engineering episodes.
 *
 * Guarantees:
 *   - Single fd open (O_RDWR | O_APPEND | O_NOFOLLOW) + fstatSync(fd).isFile()
 *     eliminating symlink/FIFO TOCTOU races.
 *   - Bounded feed scan (16 MiB cap) to avoid unbounded synchronous memory/IO.
 *   - Deduplicates by exact line SHA-256 and already-valid on-disk event_id
 *     (preventing timeout-retry conflict poisoning while letting retries proceed
 *     past corrupted/malformed lines).
 *   - Preserves newline framing on non-empty feeds missing a trailing newline
 *     and writes each <=4 KiB event atomically under PIPE_BUF.
 */
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import {
  validatePortableEvent,
  type ContractProtocolMode,
  type EpisodeEvent,
} from "./contract";

const MAX_FEED_SCAN_BYTES = 16 * 1024 * 1024;

function lineDigest(serializedLine: string): string {
  return createHash("sha256").update(serializedLine).digest("hex");
}

function isPlainRecord(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

function readFeedFromFd(fd: number, size: number): Buffer {
  const buf = Buffer.allocUnsafe(size);
  let pos = 0;
  while (pos < size) {
    const n = fs.readSync(fd, buf, pos, size - pos, pos);
    if (n <= 0) break;
    pos += n;
  }
  return pos === size ? buf : buf.subarray(0, pos);
}

function writeAllSync(fd: number, data: Buffer): void {
  let offset = 0;
  while (offset < data.length) {
    const written = fs.writeSync(fd, data, offset, data.length - offset);
    if (written <= 0) throw new Error("short write to enrolled feed");
    offset += written;
  }
}

function scanExistingFeedState(
  rawBuf: Buffer,
  protocol: ContractProtocolMode,
): { digests: Set<string>; validEventIds: Set<string>; needsLeadingNewline: boolean } {
  const digests = new Set<string>();
  const validEventIds = new Set<string>();
  const needsLeadingNewline = rawBuf.length > 0 && rawBuf[rawBuf.length - 1] !== 0x0a;
  const raw = rawBuf.toString("utf8");
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    digests.add(lineDigest(trimmed));
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (isPlainRecord(parsed) && validatePortableEvent(parsed, { protocol }).ok) {
        validEventIds.add(parsed.event_id as string);
      }
    } catch {
      // Malformed/partial lines never block a corrected retry by event_id.
    }
  }
  return { digests, validEventIds, needsLeadingNewline };
}

export function appendPortableFeedSafely(
  feedPath: string,
  events: readonly EpisodeEvent[],
  protocol: ContractProtocolMode,
): { ok: true; appended: string[]; alreadyOnDisk: string[] } | { ok: false; detail: string } {
  let fd: number | null = null;
  try {
    const flags = fs.constants.O_RDWR | fs.constants.O_APPEND | (fs.constants.O_NOFOLLOW ?? 0);
    try {
      fd = fs.openSync(feedPath, flags);
    } catch (openErr) {
      const code = (openErr as NodeJS.ErrnoException)?.code;
      if (code === "ELOOP" || code === "EISDIR") {
        return { ok: false, detail: "enrolled feed path must be a regular non-symlink file" };
      }
      throw openErr;
    }
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) {
      return { ok: false, detail: "enrolled feed path must be a regular non-symlink file" };
    }
    if (stat.size > MAX_FEED_SCAN_BYTES) {
      return { ok: false, detail: "enrolled feed exceeds safe scan size limit" };
    }
    const rawBuf = stat.size > 0 ? readFeedFromFd(fd, stat.size) : Buffer.alloc(0);
    const { digests: existingDigests, validEventIds, needsLeadingNewline } = scanExistingFeedState(rawBuf, protocol);
    const toAppendLines: string[] = [];
    const appended: string[] = [];
    const alreadyOnDisk: string[] = [];

    for (const ev of events) {
      const valid = validatePortableEvent(ev, { protocol });
      if (!valid.ok) {
        return { ok: false, detail: `outbound event failed #11746 validation: ${valid.reason}` };
      }
      const serialized = JSON.stringify(ev);
      const digest = lineDigest(serialized);
      if (existingDigests.has(digest) || validEventIds.has(ev.event_id)) {
        alreadyOnDisk.push(ev.event_id);
      } else {
        toAppendLines.push(serialized);
        appended.push(ev.event_id);
        existingDigests.add(digest);
        validEventIds.add(ev.event_id);
      }
    }
    if (toAppendLines.length > 0) {
      for (let idx = 0; idx < toAppendLines.length; idx++) {
        const prefix = idx === 0 && needsLeadingNewline ? "\n" : "";
        writeAllSync(fd, Buffer.from(prefix + toAppendLines[idx] + "\n", "utf8"));
      }
      fs.fsyncSync(fd);
    }
    return { ok: true, appended, alreadyOnDisk };
  } catch (err) {
    return { ok: false, detail: (err as Error).message };
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close error on fail-open path.
      }
    }
  }
}
