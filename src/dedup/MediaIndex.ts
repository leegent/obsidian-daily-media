/**
 * Content-addressed Media Deduplication & Cross-Device Index (PRD Section 8).
 *
 * Strategy:
 * 1. Always hash original raw bytes via SHA-256 BEFORE compression/transcoding.
 * 2. Check local index first (instant O(1)).
 * 3. On local miss, check cloud hash-addressed index at `{prefix}/.index/{hash}.json`
 *    via single GET (O(1) — zero bucket listing, works across devices and across months!).
 * 4. Verify remote object existence via HEAD for completed items before reusing so
 *    manually deleted cloud objects are transparently re-uploaded.
 * 5. Reuse in-flight transcoding videos so the same video is never uploaded or transcoded twice.
 */

import { CosClient } from "../cos/CosClient";
import { TaskStore } from "../tasks/TaskStore";
import { MediaIndexEntry } from "../types";
import { buildCloudIndexKey, normalizePathPrefix } from "../utils/format";

const STALE_TRANSCODE_RETRIGGER_MS = 2 * 60 * 1000; // Re-trigger if temp video has no output after 2 min

export class MediaIndex {
  private readonly store: TaskStore;
  private readonly inflightHashes = new Map<string, Promise<MediaIndexEntry>>();

  constructor(store: TaskStore) {
    this.store = store;
  }

  /**
   * Look up an existing media entry by SHA-256 hash across local index and O(1) cloud index.
   * Verifies cloud availability before returning a reusable entry.
   */
  async lookupReusable(
    hash: string,
    cosClient: CosClient,
    pathPrefix: string
  ): Promise<MediaIndexEntry | null> {
    // 1. Check local index first
    const localEntry = this.store.getIndexEntry(hash);
    if (localEntry) {
      const verified = await this.verifyEntryReusable(localEntry, cosClient, pathPrefix);
      if (verified) {
        return verified;
      }
      // Stale or legacy local entry
      await this.store.removeIndexEntry(hash);
    }

    // 2. Cross-device O(1) cloud index query (no bucket listing)
    const cloudEntry = await this.fetchCloudIndexEntry(hash, cosClient, pathPrefix);
    if (cloudEntry) {
      const verified = await this.verifyEntryReusable(cloudEntry, cosClient, pathPrefix);
      if (verified) {
        // Cache locally for instant future lookups
        await this.store.setIndexEntry(verified);
        return verified;
      }
    }

    return null;
  }

  /**
   * Verify that an indexed entry is still valid on COS (or actively transcoding with temp file intact).
   */
  private async verifyEntryReusable(
    entry: MediaIndexEntry,
    cosClient: CosClient,
    pathPrefix: string
  ): Promise<MediaIndexEntry | null> {
    // For videos still transcoding: verify canonical CI output first, then temp freshness
    if (entry.status === "transcoding") {
      const cleanPrefix = normalizePathPrefix(pathPrefix);
      const canonicalVideoKey = `${cleanPrefix}/videos/${entry.hash}.mp4`;
      const canonicalPosterKey = entry.posterKey
        ? `${cleanPrefix}/posters/${entry.hash}_0.jpg`
        : undefined;

      try {
        // 1. Check canonical CI output first (also auto-migrates legacy videos/YYYY/MM entries)
        const canonicalHead = await cosClient.headObject(canonicalVideoKey);
        if (canonicalHead.exists && canonicalHead.contentLength > 0) {
          const upgraded: MediaIndexEntry = {
            ...entry,
            objectKey: canonicalVideoKey,
            posterKey: canonicalPosterKey,
            status: "transcoded",
            finalSize: canonicalHead.contentLength,
          };
          await this.recordEntry(upgraded, cosClient, pathPrefix);
          return upgraded;
        }

        // 2. Legacy entry whose objectKey does not match current CI output path -> re-process
        if (entry.objectKey !== canonicalVideoKey) {
          return null;
        }

        // 3. Check if temp source still exists and was recently submitted
        if (entry.tempKey) {
          const tempHead = await cosClient.headObject(entry.tempKey);
          if (tempHead.exists) {
            const uploadedMs = Date.parse(entry.uploadedAt || "");
            const ageMs = Number.isFinite(uploadedMs) ? Date.now() - uploadedMs : Infinity;
            if (ageMs < STALE_TRANSCODE_RETRIGGER_MS) {
              return entry;
            }
            // Stuck > 2 min without output -> return null so VideoProcessor re-triggers CI
            return null;
          }
        }
        return null;
      } catch {
        // On transient network error, trust existing canonical transcoding state
        return entry.objectKey === canonicalVideoKey ? entry : null;
      }
    }

    if (entry.status === "transcode_failed") {
      // Do not blindly treat failed transcode as ready; let VideoProcessor handle retry
      return null;
    }

    if (entry.status === "uploaded" || entry.status === "transcoded") {
      try {
        const head = await cosClient.headObject(entry.objectKey);
        if (head.exists) {
          return entry;
        }
        return null;
      } catch {
        // Network error during verification — rethrow so caller handles retry
        throw new Error("校验云端已有文件状态失败，请检查网络连接");
      }
    }

    return null;
  }

  /**
   * Fetch single cloud index JSON `{prefix}/.index/{hash}.json`.
   */
  async fetchCloudIndexEntry(
    hash: string,
    cosClient: CosClient,
    pathPrefix: string
  ): Promise<MediaIndexEntry | null> {
    const key = buildCloudIndexKey(pathPrefix, hash);
    try {
      const text = await cosClient.getObjectText(key);
      if (!text) return null;
      const parsed = JSON.parse(text) as Partial<MediaIndexEntry>;
      if (parsed && parsed.hash === hash && parsed.objectKey && parsed.category && parsed.status) {
        return parsed as MediaIndexEntry;
      }
      return null;
    } catch {
      // Malformed or unreachable cloud index should never block normal upload
      return null;
    }
  }

  /**
   * Persist entry to local index AND best-effort upload to O(1) cloud index.
   */
  async recordEntry(
    entry: MediaIndexEntry,
    cosClient: CosClient,
    pathPrefix: string
  ): Promise<void> {
    await this.store.setIndexEntry(entry);
    const key = buildCloudIndexKey(pathPrefix, entry.hash);
    try {
      await cosClient.putObject(key, JSON.stringify(entry), "application/json; charset=utf-8");
    } catch {
      // Cloud index write failure is non-fatal; local index already has the record
    }
  }

  /**
   * Deduplicate concurrent processing of the exact same content hash within one session.
   */
  async runOnceForHash(
    hash: string,
    producer: () => Promise<MediaIndexEntry>
  ): Promise<{ entry: MediaIndexEntry; joinedExisting: boolean }> {
    const existing = this.inflightHashes.get(hash);
    if (existing) {
      const entry = await existing;
      return { entry, joinedExisting: true };
    }

    const promise = producer().finally(() => {
      this.inflightHashes.delete(hash);
    });
    this.inflightHashes.set(hash, promise);
    const entry = await promise;
    return { entry, joinedExisting: false };
  }
}
