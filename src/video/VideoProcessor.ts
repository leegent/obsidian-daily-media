/**
 * Video upload and Tencent Cloud CI asynchronous transcode lifecycle manager (PRD Section 5).
 *
 * Responsibilities:
 * - Deterministic key calculation for temp source, final MP4, and WebP poster
 * - Resumable upload to temp directory (when cloud transcode enabled) or final videos directory (when disabled)
 * - Persistent transcode task tracking across restarts & mobile background suspension
 * - Startup & periodic verification of cloud transcode outputs via HEAD
 * - Safe cleanup of cloud temp source ONLY after final transcoded MP4 is confirmed present (with retry)
 * - Failed transcode detection (preserving cloud temp source) and server-side CopyObject resubmit
 */

import { CosClient, DataSource } from "../cos/CosClient";
import { MediaIndex } from "../dedup/MediaIndex";
import { TaskStore } from "../tasks/TaskStore";
import { DailyMediaSettings, MediaIndexEntry, TranscodeTask } from "../types";
import { buildMediaObjectKey } from "../utils/format";
import { getMimeTypeForExtension } from "../utils/mediaTypes";

const POSTER_GRACE_PERIOD_MS = 2 * 60 * 1000; // Wait up to 2 min for poster after MP4 appears
const TRANSCODE_TIMEOUT_MS = 30 * 60 * 1000; // Mark transcode_failed after 30 min without MP4

export interface VideoUploadInput {
  hash: string;
  originalExt: string;
  originalName: string;
  notePath: string;
  source: DataSource;
  settings: DailyMediaSettings;
  cosClient: CosClient;
  now?: Date;
  onProgress?: (uploadedBytes: number, totalBytes: number) => void;
}

export interface TranscodeCheckSummary {
  checked: number;
  completed: number;
  tempCleaned: number;
  failed: number;
  stillPending: number;
}

export class VideoProcessor {
  private readonly store: TaskStore;
  private readonly mediaIndex: MediaIndex;
  private readonly transcodeTimeoutMs: number;
  private readonly posterGracePeriodMs: number;

  constructor(
    store: TaskStore,
    mediaIndex: MediaIndex,
    options?: { transcodeTimeoutMs?: number; posterGracePeriodMs?: number }
  ) {
    this.store = store;
    this.mediaIndex = mediaIndex;
    this.transcodeTimeoutMs = options?.transcodeTimeoutMs ?? TRANSCODE_TIMEOUT_MS;
    this.posterGracePeriodMs = options?.posterGracePeriodMs ?? POSTER_GRACE_PERIOD_MS;
  }

  /**
   * Compute deterministic COS keys for a cloud-transcoded video.
   *
   * Tencent Cloud CI workflow rules:
   * - Temp source: `{prefix}/temp/{YYYY}/{MM}/{hash}.{origExt}` (triggers CI on `/{prefix}/temp/`)
   * - Transcode output (`目标路径: {prefix}/videos/`, `目标文件名: ${InputName}.${ext}`):
   *   `{prefix}/videos/{hash}.mp4`
   * - Snapshot output (`目标路径: {prefix}/posters/`, `目标截图文件名: ${InputName}_${Number}.jpg`):
   *   `{prefix}/posters/{hash}_0.jpg` (CI snapshot requires `${Number}` starting at 0 and outputs JPG)
   */
  computeCloudTranscodeKeys(
    pathPrefix: string,
    hash: string,
    originalExt: string,
    includePoster: boolean,
    date: Date = new Date()
  ): { tempKey: string; videoKey: string; posterKey?: string } {
    const cleanPrefix = pathPrefix.trim().replace(/^\/+|\/+$/g, "") || "obsidian";
    const tempKey = buildMediaObjectKey(cleanPrefix, "temp", hash, originalExt, date);
    const videoKey = `${cleanPrefix}/videos/${hash}.mp4`;
    const posterKey = includePoster ? `${cleanPrefix}/posters/${hash}_0.jpg` : undefined;
    return { tempKey, videoKey, posterKey };
  }

  /**
   * Upload a video according to cloud transcode settings.
   * When cloud transcode is enabled:
   *   - Uploads original video to `{prefix}/temp/{YYYY}/{MM}/{hash}.{ext}`
   *   - Records persistent TranscodeTask + MediaIndexEntry pointing to final MP4 & poster URLs
   *   - Returns immediately after upload so note link can be replaced without waiting for CI transcoding
   */
  async processAndUploadVideo(input: VideoUploadInput): Promise<MediaIndexEntry> {
    const { hash, originalExt, originalName, notePath, source, settings, cosClient, onProgress } = input;
    const now = input.now ?? new Date();
    const cleanExt = originalExt.toLowerCase().replace(/^\./, "") || "mp4";
    const originalMime = getMimeTypeForExtension(cleanExt, "video/mp4");

    if (!settings.enableCloudTranscode) {
      // Direct upload to final videos folder without cloud transcoding
      const videoKey = buildMediaObjectKey(settings.pathPrefix, "videos", hash, cleanExt, now);
      await cosClient.uploadDataSource(videoKey, source, originalMime, {
        hash,
        checkpoint: this.store.getMultipartCheckpoint(hash),
        onCheckpointUpdate: (cp) => this.store.saveMultipartCheckpoint(cp),
        onCheckpointClear: (h) => this.store.clearMultipartCheckpoint(h),
        onProgress,
      });

      const entry: MediaIndexEntry = {
        hash,
        originalType: originalMime,
        originalExt: cleanExt,
        originalSize: source.size,
        finalSize: source.size,
        category: "video",
        objectKey: videoKey,
        uploadedAt: now.toISOString(),
        status: "uploaded",
        finalMimeType: originalMime,
      };
      await this.mediaIndex.recordEntry(entry, cosClient, settings.pathPrefix);
      return entry;
    }

    // Cloud transcode mode: always compute canonical output keys (never inherit legacy keys)
    const existingTask = this.store.getTranscodeTask(hash);
    const canonicalKeys = this.computeCloudTranscodeKeys(
      settings.pathPrefix,
      hash,
      cleanExt,
      settings.autoGeneratePoster,
      now
    );
    const keys = {
      tempKey: existingTask?.tempKey || canonicalKeys.tempKey,
      videoKey: canonicalKeys.videoKey,
      posterKey: canonicalKeys.posterKey,
    };

    // If temp source already exists on COS with matching size, re-trigger CI via CopyObject
    // without re-uploading the full video payload!
    let existingTempExists = false;
    try {
      const tempHead = await cosClient.headObject(keys.tempKey);
      existingTempExists = tempHead.exists && tempHead.contentLength === source.size;
    } catch {
      existingTempExists = false;
    }

    if (existingTempExists) {
      const nowIso = now.toISOString();
      await cosClient.copyObject(keys.tempKey, keys.tempKey, {
        "x-cos-metadata-directive": "Replaced",
        "Content-Type": originalMime,
        "x-cos-meta-resubmit-at": nowIso,
      });

      const resubmittedTask: TranscodeTask = {
        hash,
        tempKey: keys.tempKey,
        videoKey: keys.videoKey,
        posterKey: keys.posterKey,
        status: "transcoding",
        notePath,
        originalName,
        originalSize: source.size,
        submittedAt: nowIso,
        lastCheckedAt: nowIso,
        tempCleaned: false,
        retryCount: (existingTask?.retryCount ?? 0) + 1,
        lastError: undefined,
      };
      await this.store.upsertTranscodeTask(resubmittedTask);

      const entry: MediaIndexEntry = {
        hash,
        originalType: originalMime,
        originalExt: cleanExt,
        originalSize: source.size,
        finalSize: 0,
        category: "video",
        objectKey: keys.videoKey,
        posterKey: keys.posterKey,
        tempKey: keys.tempKey,
        uploadedAt: nowIso,
        status: "transcoding",
        finalMimeType: "video/mp4",
      };
      await this.mediaIndex.recordEntry(entry, cosClient, settings.pathPrefix);
      onProgress?.(source.size, source.size);
      return entry;
    }

    const task: TranscodeTask = {
      hash,
      tempKey: keys.tempKey,
      videoKey: keys.videoKey,
      posterKey: keys.posterKey,
      status: "uploading",
      notePath,
      originalName,
      originalSize: source.size,
      submittedAt: existingTask?.submittedAt ?? now.toISOString(),
      tempCleaned: false,
      retryCount: existingTask?.retryCount ?? 0,
    };
    await this.store.upsertTranscodeTask(task);

    // Upload raw video to COS temp folder (resumable multipart for large videos)
    await cosClient.uploadDataSource(keys.tempKey, source, originalMime, {
      hash,
      checkpoint: this.store.getMultipartCheckpoint(hash),
      onCheckpointUpdate: (cp) => this.store.saveMultipartCheckpoint(cp),
      onCheckpointClear: (h) => this.store.clearMultipartCheckpoint(h),
      onProgress,
    });

    // Temp upload confirmed -> CI workflow triggers automatically on `{prefix}/temp/`
    const submittedTask: TranscodeTask = {
      ...task,
      status: "transcoding",
      submittedAt: now.toISOString(),
      lastError: undefined,
    };
    await this.store.upsertTranscodeTask(submittedTask);

    const entry: MediaIndexEntry = {
      hash,
      originalType: originalMime,
      originalExt: cleanExt,
      originalSize: source.size,
      finalSize: 0, // Unknown until cloud transcoding finishes
      category: "video",
      objectKey: keys.videoKey,
      posterKey: keys.posterKey,
      tempKey: keys.tempKey,
      uploadedAt: now.toISOString(),
      status: "transcoding",
      finalMimeType: "video/mp4",
    };
    await this.mediaIndex.recordEntry(entry, cosClient, settings.pathPrefix);
    return entry;
  }

  /**
   * Inspect all pending/uncleaned transcode tasks against COS.
   * Called on plugin startup and on periodic timer.
   */
  async checkPendingTasks(
    cosClient: CosClient,
    pathPrefix: string,
    nowMs: number = Date.now()
  ): Promise<TranscodeCheckSummary> {
    const tasks = this.store.getActiveTranscodeTasks();
    const summary: TranscodeCheckSummary = {
      checked: 0,
      completed: 0,
      tempCleaned: 0,
      failed: 0,
      stillPending: 0,
    };

    for (const task of tasks) {
      // Skip tasks still actively uploading in the current session
      if (task.status === "uploading") {
        // If stale uploading task (> 1 hour), don't treat as transcoding
        continue;
      }

      summary.checked++;
      const nowIso = new Date(nowMs).toISOString();

      try {
        // Case A: Already transcoded, just retrying cloud temp cleanup
        if (task.status === "transcoded" && !task.tempCleaned) {
          const cleaned = await this.tryCleanTempObject(task, cosClient);
          if (cleaned) {
            summary.tempCleaned++;
          } else {
            summary.stillPending++;
          }
          continue;
        }

        // Case B: Transcoding in progress -> verify final MP4 output
        const videoHead = await cosClient.headObject(task.videoKey);
        if (videoHead.exists && videoHead.contentLength > 0) {
          const videoReadyAt = task.videoReadyAt ?? nowIso;

          // If poster is expected, check whether poster exists or grace period elapsed
          let readyToFinalize = true;
          if (task.posterKey) {
            const posterHead = await cosClient.headObject(task.posterKey);
            if (!posterHead.exists) {
              const readyElapsed = nowMs - Date.parse(videoReadyAt);
              if (readyElapsed < this.posterGracePeriodMs) {
                // Give CI snapshot a short grace period before deleting temp video
                readyToFinalize = false;
                await this.store.upsertTranscodeTask({
                  ...task,
                  videoReadyAt,
                  lastCheckedAt: nowIso,
                });
                summary.stillPending++;
              }
            }
          }

          if (readyToFinalize) {
            summary.completed++;
            const updatedEntry = this.store.getIndexEntry(task.hash);
            if (updatedEntry) {
              await this.mediaIndex.recordEntry(
                {
                  ...updatedEntry,
                  finalSize: videoHead.contentLength,
                  status: "transcoded",
                },
                cosClient,
                pathPrefix
              );
            }

            const completedTask: TranscodeTask = {
              ...task,
              status: "transcoded",
              videoReadyAt,
              lastCheckedAt: nowIso,
              lastError: undefined,
            };
            await this.store.upsertTranscodeTask(completedTask);

            // Only now is it safe to delete the cloud temp source
            const cleaned = await this.tryCleanTempObject(completedTask, cosClient);
            if (cleaned) {
              summary.tempCleaned++;
            }
          }
          continue;
        }

        // Video not yet present — check timeout
        const submittedMs = Date.parse(task.submittedAt);
        const elapsed = Number.isFinite(submittedMs) ? nowMs - submittedMs : 0;

        if (elapsed >= this.transcodeTimeoutMs) {
          // Verify temp source is still preserved on COS
          const tempHead = await cosClient.headObject(task.tempKey);
          const failedTask: TranscodeTask = {
            ...task,
            status: "transcode_failed",
            lastCheckedAt: nowIso,
            lastError: tempHead.exists
              ? "云端转码超时，已保留云端原视频，可重新提交转码任务"
              : "云端转码超时且临时原视频不存在，请重新同步视频",
          };
          await this.store.upsertTranscodeTask(failedTask);

          const existingEntry = this.store.getIndexEntry(task.hash);
          if (existingEntry) {
            await this.mediaIndex.recordEntry(
              { ...existingEntry, status: "transcode_failed" },
              cosClient,
              pathPrefix
            );
          }
          summary.failed++;
        } else {
          await this.store.upsertTranscodeTask({
            ...task,
            lastCheckedAt: nowIso,
          });
          summary.stillPending++;
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        await this.store.upsertTranscodeTask({
          ...task,
          lastCheckedAt: nowIso,
          lastError: msg,
        });
        summary.stillPending++;
      }
    }

    return summary;
  }

  /**
   * Delete cloud temp video object after transcoding output is verified.
   * Preserves task with `tempCleaned: false` if deletion fails so it retries later.
   */
  private async tryCleanTempObject(task: TranscodeTask, cosClient: CosClient): Promise<boolean> {
    try {
      await cosClient.deleteObject(task.tempKey);
      await this.store.upsertTranscodeTask({
        ...task,
        tempCleaned: true,
        lastCheckedAt: new Date().toISOString(),
        lastError: undefined,
      });
      return true;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      await this.store.upsertTranscodeTask({
        ...task,
        tempCleaned: false,
        lastCheckedAt: new Date().toISOString(),
        lastError: `云端临时原视频清理失败（稍后自动重试）: ${msg}`,
      });
      return false;
    }
  }

  /**
   * Resubmit a failed transcode task by issuing a COS CopyObject of tempKey onto itself
   * with updated metadata, which re-triggers the CI workflow on `{prefix}/temp/` without
   * requiring the local video file.
   */
  async resubmitFailedTask(
    hash: string,
    cosClient: CosClient,
    pathPrefix: string
  ): Promise<boolean> {
    const task = this.store.getTranscodeTask(hash);
    if (!task) return false;

    const tempHead = await cosClient.headObject(task.tempKey);
    if (!tempHead.exists) {
      return false;
    }

    const nowIso = new Date().toISOString();
    await cosClient.copyObject(task.tempKey, task.tempKey, {
      "x-cos-metadata-directive": "Replaced",
      "Content-Type": tempHead.contentType || "video/mp4",
      "x-cos-meta-resubmit-at": nowIso,
    });

    await this.store.upsertTranscodeTask({
      ...task,
      status: "transcoding",
      submittedAt: nowIso,
      lastCheckedAt: nowIso,
      retryCount: task.retryCount + 1,
      lastError: undefined,
    });

    const entry = this.store.getIndexEntry(hash);
    if (entry) {
      await this.mediaIndex.recordEntry(
        { ...entry, status: "transcoding" },
        cosClient,
        pathPrefix
      );
    }

    return true;
  }
}
