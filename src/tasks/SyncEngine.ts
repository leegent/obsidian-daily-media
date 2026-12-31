/**
 * Unified Media Sync Engine & Task Queue (PRD Sections 2, 8, 9, 10, 11).
 *
 * Orchestrates:
 * - Manual full-note sync (Mobile & Desktop)
 * - Desktop instant paste/drop sync (saves recoverable local attachment first, inserts embed in order, syncs in background)
 * - Concurrency control (platform-aware: lower memory footprint on Mobile)
 * - Bounded retry with exponential backoff on transient network/5xx errors
 * - Per-note deduplication lock (prevents duplicate clicks from spawning duplicate jobs)
 * - Mobile interruption recovery (applies pending replacements & resumes multipart checkpoints)
 */

import { App, Editor, Platform, TFile } from "obsidian";
import { AttachmentCleaner } from "../cleanup/AttachmentCleaner";
import { blobDataSource, CosClient, CosError, DataSource, uint8ArrayDataSource } from "../cos/CosClient";
import { MediaIndex } from "../dedup/MediaIndex";
import { ImageProcessor } from "../image/ImageProcessor";
import { NoteUpdater, readLiveNoteContent } from "../note/NoteUpdater";
import { resolveMediaFile, scanNoteMedia } from "../scanner/MediaScanner";
import { CredentialStore } from "../settings/CredentialStore";
import {
  CosConfig,
  MediaCategory,
  MediaIndexEntry,
  SyncProgressState,
  SyncSummary,
} from "../types";
import { sha256BlobHex, sha256Hex } from "../utils/crypto";
import { buildMediaObjectKey, getBasename, getExtension } from "../utils/format";
import { classifyMediaType, getExtensionForMimeType, getMimeTypeForExtension } from "../utils/mediaTypes";
import { FeedbackManager } from "../ui/FeedbackManager";
import { VideoProcessor } from "../video/VideoProcessor";
import { TaskStore } from "./TaskStore";

const MAX_RETRIES = 3;
const BASE_RETRY_DELAY_MS = 800;

class Semaphore {
  private current = 0;
  private readonly queue: Array<() => void> = [];

  constructor(private readonly max: number) {}

  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.current >= this.max) {
      await new Promise<void>((resolve) => this.queue.push(resolve));
    }
    this.current++;
    try {
      return await fn();
    } finally {
      this.current--;
      const next = this.queue.shift();
      if (next) next();
    }
  }
}

async function withRetry<T>(
  operation: () => Promise<T>,
  maxAttempts = MAX_RETRIES,
  baseDelayMs = BASE_RETRY_DELAY_MS
): Promise<T> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await operation();
    } catch (err) {
      lastError = err;
      const isRetryable = err instanceof CosError ? err.retryable : true;
      if (!isRetryable || attempt >= maxAttempts) {
        throw err;
      }
      const delay = baseDelayMs * Math.pow(2, attempt - 1);
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
  throw lastError;
}

interface UniqueFileJob {
  file: TFile;
  category: Exclude<MediaCategory, "unsupported">;
  rawTargets: string[];
  /** Approximate byte size for progress bar */
  size: number;
}

export class SyncEngine {
  private readonly app: App;
  private readonly store: TaskStore;
  private readonly credentials: CredentialStore;
  private readonly imageProcessor: ImageProcessor;
  private readonly mediaIndex: MediaIndex;
  private readonly videoProcessor: VideoProcessor;
  private readonly noteUpdater: NoteUpdater;
  private readonly cleaner: AttachmentCleaner;
  private readonly feedback: FeedbackManager;

  /** Prevent duplicate sync runs on the same note simultaneously */
  private readonly activeNotes = new Set<string>();
  /** Platform-aware concurrency semaphores */
  private readonly imageCompressSem: Semaphore;
  private readonly uploadSem: Semaphore;
  private readonly videoUploadSem: Semaphore;

  constructor(deps: {
    app: App;
    store: TaskStore;
    credentials: CredentialStore;
    imageProcessor: ImageProcessor;
    mediaIndex: MediaIndex;
    videoProcessor: VideoProcessor;
    noteUpdater: NoteUpdater;
    cleaner: AttachmentCleaner;
    feedback: FeedbackManager;
  }) {
    this.app = deps.app;
    this.store = deps.store;
    this.credentials = deps.credentials;
    this.imageProcessor = deps.imageProcessor;
    this.mediaIndex = deps.mediaIndex;
    this.videoProcessor = deps.videoProcessor;
    this.noteUpdater = deps.noteUpdater;
    this.cleaner = deps.cleaner;
    this.feedback = deps.feedback;

    const isMobile = typeof Platform !== "undefined" && Platform.isMobile;
    this.imageCompressSem = new Semaphore(isMobile ? 1 : 2);
    this.uploadSem = new Semaphore(isMobile ? 2 : 3);
    this.videoUploadSem = new Semaphore(1);
  }

  /**
   * Build a configured CosClient or return null with a user-facing error message if incomplete.
   */
  createCosClient(): { client: CosClient | null; error?: string } {
    const settings = this.store.getSettings();
    const creds = this.credentials.getCredentials();

    if (!creds.secretId || !creds.secretKey) {
      return {
        client: null,
        error: "尚未配置腾讯云 COS SecretId 或 SecretKey，请前往插件设置页面填写。",
      };
    }
    if (!settings.bucket.trim() || !settings.region.trim()) {
      return {
        client: null,
        error: "尚未配置腾讯云 COS Bucket 或 Region，请前往插件设置页面填写。",
      };
    }

    const config: CosConfig = {
      secretId: creds.secretId,
      secretKey: creds.secretKey,
      bucket: settings.bucket.trim(),
      region: settings.region.trim(),
      pathPrefix: settings.pathPrefix,
    };
    return { client: new CosClient(config) };
  }

  /**
   * Read a vault file as a memory-friendly DataSource + compute SHA-256 hash.
   * For large files (> 4MB), attempts `fetch(vault.adapter.getResourcePath(path)).blob()`
   * to obtain a disk-backed Blob for incremental hashing & multipart slicing without loading
   * the entire video into RAM on Mobile; falls back seamlessly to `vault.readBinary()`.
   */
  private async openFileForUpload(file: TFile): Promise<{ source: DataSource; hash: string }> {
    const fileSize = file.stat?.size ?? 0;

    if (fileSize > 4 * 1024 * 1024 && typeof fetch === "function") {
      try {
        const resourcePath = this.app.vault.adapter.getResourcePath(file.path);
        const res = await fetch(resourcePath);
        if (res.ok) {
          const blob = await res.blob();
          if (blob.size > 0) {
            const hash = await sha256BlobHex(blob);
            return { source: blobDataSource(blob), hash };
          }
        }
      } catch {
        // Fallback to standard vault.readBinary
      }
    }

    const buf = await this.app.vault.readBinary(file);
    const bytes = new Uint8Array(buf);
    const hash = await sha256Hex(bytes);
    return { source: uint8ArrayDataSource(bytes), hash };
  }

  /**
   * Manual full-note sync entry point (PRD Sections 2.1 & 2.2).
   */
  async syncNote(
    noteFile: TFile,
    options?: {
      onlyFilePaths?: Set<string>;
      explicitJobs?: UniqueFileJob[];
      silentIfEmpty?: boolean;
    }
  ): Promise<SyncSummary | null> {
    if (this.activeNotes.has(noteFile.path) && !options?.onlyFilePaths && !options?.explicitJobs) {
      this.feedback.showInfo("当前笔记正在同步媒体中，请稍候...");
      return null;
    }

    const { client: cosClient, error: configError } = this.createCosClient();
    if (!cosClient) {
      this.feedback.showError(configError ?? "COS 配置无效");
      return null;
    }

    const isFullSync = !options?.onlyFilePaths && !options?.explicitJobs;
    if (isFullSync) {
      this.activeNotes.add(noteFile.path);
    }

    try {
      const summary: SyncSummary = {
        notePath: noteFile.path,
        nothingToSync: false,
        imagesCount: 0,
        videosCount: 0,
        audiosCount: 0,
        skippedCount: 0,
        reusedCount: 0,
        transcodingVideosCount: 0,
        imageOriginalBytes: 0,
        imageFinalBytes: 0,
        failures: [],
        warnings: [],
      };

      const uniqueJobs = new Map<string, UniqueFileJob>();

      if (options?.explicitJobs && options.explicitJobs.length > 0) {
        for (const job of options.explicitJobs) {
          uniqueJobs.set(job.file.path, job);
        }
      } else {
        const content = await readLiveNoteContent(this.app, noteFile);
        const scan = scanNoteMedia(content);
        summary.skippedCount = scan.skippedRemoteCount + scan.skippedUnsupportedCount;

        // Deduplicate references pointing to the same vault file while preserving document order
        const missingReported = new Set<string>();

        for (const ref of scan.localMedia) {
          const resolved = resolveMediaFile(this.app, ref, noteFile.path);
          if (!resolved) {
            if (options?.onlyFilePaths) continue;
            const displayName = getBasename(ref.decodedTarget || ref.rawTarget);
            if (!missingReported.has(displayName)) {
              missingReported.add(displayName);
              summary.failures.push({
                name: displayName,
                reason: "本地文件不存在",
              });
            }
            continue;
          }

          if (options?.onlyFilePaths && !options.onlyFilePaths.has(resolved.path)) {
            continue;
          }

          const existing = uniqueJobs.get(resolved.path);
          if (existing) {
            if (!existing.rawTargets.includes(ref.rawTarget)) {
              existing.rawTargets.push(ref.rawTarget);
            }
            continue;
          }

          const category = ref.category as Exclude<MediaCategory, "unsupported">;
          uniqueJobs.set(resolved.path, {
            file: resolved,
            category,
            rawTargets: [ref.rawTarget, ref.decodedTarget],
            size: resolved.stat?.size ?? 0,
          });
        }
      }

      const jobList = Array.from(uniqueJobs.values());

      if (jobList.length === 0 && summary.failures.length === 0) {
        summary.nothingToSync = true;
        if (!options?.silentIfEmpty) {
          this.feedback.showSummary(summary);
        }
        return summary;
      }

      if (jobList.length === 0 && summary.failures.length > 0) {
        this.feedback.showSummary(summary);
        return summary;
      }

      // Initialize progress state
      const totalBytes = jobList.reduce((acc, j) => acc + j.size, 0);
      const uploadedBytesByPath = new Map<string, number>();

      const progress: SyncProgressState = {
        totalItems: jobList.length,
        completedItems: 0,
        completedImages: 0,
        completedVideos: 0,
        completedAudios: 0,
        currentStage: "scanning",
        uploadedBytes: 0,
        totalBytes,
      };
      this.feedback.startProgress(progress);

      const reportByteProgress = (filePath: string, bytes: number) => {
        uploadedBytesByPath.set(filePath, bytes);
        let sum = 0;
        for (const v of uploadedBytesByPath.values()) sum += v;
        progress.uploadedBytes = Math.min(sum, Math.max(progress.totalBytes, sum));
        this.feedback.updateProgress(progress);
      };

      // Process jobs concurrently within platform-aware limits
      await Promise.all(
        jobList.map((job) =>
          this.processSingleFileJob({
            job,
            noteFile,
            cosClient,
            progress,
            summary,
            onBytes: (uploaded) => reportByteProgress(job.file.path, uploaded),
          })
        )
      );

      this.feedback.showSummary(summary);
      return summary;
    } finally {
      if (isFullSync) {
        this.activeNotes.delete(noteFile.path);
      }
    }
  }

  private async processSingleFileJob(params: {
    job: UniqueFileJob;
    noteFile: TFile;
    cosClient: CosClient;
    progress: SyncProgressState;
    summary: SyncSummary;
    onBytes: (uploaded: number) => void;
  }): Promise<void> {
    const { job, noteFile, cosClient, progress, summary, onBytes } = params;
    const settings = this.store.getSettings();
    const displayName = job.file.name;

    try {
      // Step 1: Compute SHA-256 of original raw bytes BEFORE compression/transcoding
      const { source, hash } = await this.openFileForUpload(job.file);

      // Step 2: Check local + O(1) cloud index & coalesce identical in-flight uploads
      let wasReused = false;
      const { entry, joinedExisting } = await this.mediaIndex.runOnceForHash(hash, async () => {
        const reusable = await this.mediaIndex.lookupReusable(hash, cosClient, settings.pathPrefix);
        if (reusable) {
          wasReused = true;
          return reusable;
        }

        if (job.category === "image") {
          return this.uploadImageFile(job.file, source, hash, cosClient, progress, onBytes);
        }
        if (job.category === "video") {
          return this.uploadVideoFile(job.file, noteFile.path, source, hash, cosClient, progress, onBytes);
        }
        return this.uploadAudioFile(job.file, source, hash, cosClient, progress, onBytes);
      });

      if (wasReused || joinedExisting) {
        summary.reusedCount++;
        onBytes(job.size);
      }

      if (entry.previewWarning && !summary.warnings.includes(entry.previewWarning)) {
        summary.warnings.push(`${displayName}：${entry.previewWarning}`);
      }

      // Record pending replacement BEFORE modifying note so mobile interruption can recover cleanly
      await this.store.addPendingReplacement({
        notePath: noteFile.path,
        localFilePath: job.file.path,
        hash: entry.hash,
        createdAt: new Date().toISOString(),
      });

      // Step 3: Replace references atomically in the latest note content
      progress.currentStage = "updating";
      progress.currentItemName = displayName;
      progress.currentCategory = job.category;
      this.feedback.updateProgress(progress);

      const remoteUrl = cosClient.getPublicUrl(entry.objectKey);
      const posterUrl =
        entry.category === "video" && entry.posterKey && settings.autoGeneratePoster
          ? cosClient.getPublicUrl(entry.posterKey)
          : undefined;

      const replaceRes = await this.noteUpdater.replaceAttachmentReferences(
        noteFile,
        job.file.path,
        {
          remoteUrl,
          posterUrl,
          category: entry.category,
        },
        job.rawTargets
      );

      await this.store.removePendingReplacement(noteFile.path, job.file.path);

      // Step 4: Safe local attachment cleanup (only if enabled & all 5 conditions pass)
      if (settings.cleanLocalAfterUpload && replaceRes.replacedCount > 0) {
        progress.currentStage = "cleaning";
        this.feedback.updateProgress(progress);

        await this.cleaner.cleanIfSafe({
          attachmentFile: job.file,
          syncedNoteFile: noteFile,
          uploadConfirmed: true,
          replacementConfirmed: true,
          // Video temp source is uploaded & protected until transcode completes -> recoverable
          cloudRecoverable:
            entry.status === "uploaded" ||
            entry.status === "transcoded" ||
            entry.status === "transcoding",
        });
      }

      // Update counters & confirmed compression statistics
      progress.completedItems++;
      if (entry.category === "image") {
        progress.completedImages++;
        summary.imagesCount++;
        summary.imageOriginalBytes += entry.originalSize;
        summary.imageFinalBytes += entry.finalSize;
      } else if (entry.category === "video") {
        progress.completedVideos++;
        summary.videosCount++;
        if (entry.status === "transcoding") {
          summary.transcodingVideosCount++;
        }
      } else {
        progress.completedAudios++;
        summary.audiosCount++;
      }

      this.feedback.updateProgress(progress, true);
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      summary.failures.push({ name: displayName, reason });
      progress.completedItems++;
      this.feedback.updateProgress(progress, true);
    }
  }

  private async uploadImageFile(
    file: TFile,
    source: DataSource,
    hash: string,
    cosClient: CosClient,
    progress: SyncProgressState,
    onBytes: (uploaded: number) => void
  ): Promise<MediaIndexEntry> {
    const settings = this.store.getSettings();
    const rawBytes = await source.readAll();
    const origExt = getExtension(file.name) || "png";

    const processed = await this.imageCompressSem.run(async () => {
      progress.currentStage = "compressing";
      progress.currentItemName = file.name;
      progress.currentCategory = "image";
      this.feedback.updateProgress(progress);
      return this.imageProcessor.processImage(rawBytes, origExt, settings);
    });

    const now = new Date();
    const objectKey = buildMediaObjectKey(settings.pathPrefix, "images", hash, processed.ext, now);

    await this.uploadSem.run(async () => {
      progress.currentStage = "uploading";
      progress.currentItemName = file.name;
      progress.currentCategory = "image";
      this.feedback.updateProgress(progress);

      await withRetry(() => cosClient.putObject(objectKey, processed.data, processed.mimeType));
      onBytes(file.stat?.size ?? processed.originalSize);
    });

    const entry: MediaIndexEntry = {
      hash,
      originalType: getMimeTypeForExtension(origExt, "image/octet-stream"),
      originalExt: origExt,
      originalSize: processed.originalSize,
      finalSize: processed.finalSize,
      category: "image",
      objectKey,
      uploadedAt: now.toISOString(),
      status: "uploaded",
      finalMimeType: processed.mimeType,
      previewWarning: processed.previewWarning,
    };
    await this.mediaIndex.recordEntry(entry, cosClient, settings.pathPrefix);
    return entry;
  }

  private async uploadVideoFile(
    file: TFile,
    notePath: string,
    source: DataSource,
    hash: string,
    cosClient: CosClient,
    progress: SyncProgressState,
    onBytes: (uploaded: number) => void
  ): Promise<MediaIndexEntry> {
    const settings = this.store.getSettings();
    const origExt = getExtension(file.name) || "mp4";

    return this.videoUploadSem.run(async () => {
      progress.currentStage = "uploading";
      progress.currentItemName = file.name;
      progress.currentCategory = "video";
      this.feedback.updateProgress(progress, true);

      return withRetry(() =>
        this.videoProcessor.processAndUploadVideo({
          hash,
          originalExt: origExt,
          originalName: file.name,
          notePath,
          source,
          settings,
          cosClient,
          onProgress: (uploaded) => onBytes(uploaded),
        })
      );
    });
  }

  private async uploadAudioFile(
    file: TFile,
    source: DataSource,
    hash: string,
    cosClient: CosClient,
    progress: SyncProgressState,
    onBytes: (uploaded: number) => void
  ): Promise<MediaIndexEntry> {
    const settings = this.store.getSettings();
    const origExt = getExtension(file.name) || "m4a";
    const mimeType = getMimeTypeForExtension(origExt, "audio/mp4");
    const now = new Date();
    const objectKey = buildMediaObjectKey(settings.pathPrefix, "audio", hash, origExt, now);

    await this.uploadSem.run(async () => {
      progress.currentStage = "uploading";
      progress.currentItemName = file.name;
      progress.currentCategory = "audio";
      this.feedback.updateProgress(progress);

      await withRetry(() =>
        cosClient.uploadDataSource(objectKey, source, mimeType, {
          hash,
          checkpoint: this.store.getMultipartCheckpoint(hash),
          onCheckpointUpdate: (cp) => this.store.saveMultipartCheckpoint(cp),
          onCheckpointClear: (h) => this.store.clearMultipartCheckpoint(h),
          onProgress: (uploaded) => onBytes(uploaded),
        })
      );
    });

    const entry: MediaIndexEntry = {
      hash,
      originalType: mimeType,
      originalExt: origExt,
      originalSize: source.size,
      finalSize: source.size,
      category: "audio",
      objectKey,
      uploadedAt: now.toISOString(),
      status: "uploaded",
      finalMimeType: mimeType,
    };
    await this.mediaIndex.recordEntry(entry, cosClient, settings.pathPrefix);
    return entry;
  }

  /**
   * Desktop Instant Sync handler for pasted or dropped media files (PRD Section 2.3).
   *
   * 1. Filters incoming files for supported media types (leaves non-media / text untouched).
   * 2. Saves each media file as a recoverable local vault attachment in Obsidian's attachment folder.
   * 3. Inserts local embeds at the current cursor position in exact original order.
   * 4. Immediately syncs those files in the background without blocking editing.
   *    If upload fails, the recoverable local attachment & embed stay intact for manual retry!
   */
  /** Track files created directly by handleDesktopMediaInsert to avoid double-triggering on vault create */
  private readonly pluginCreatedPaths = new Set<string>();

  isPluginCreatedAttachment(filePath: string): boolean {
    if (this.pluginCreatedPaths.has(filePath)) {
      this.pluginCreatedPaths.delete(filePath);
      return true;
    }
    return false;
  }

  /**
   * Sync media files that Obsidian's native macOS Finder pasteboard handler just created in the vault.
   */
  async syncNativeInsertedFiles(noteFile: TFile, createdFiles: TFile[]): Promise<void> {
    const explicitJobs: UniqueFileJob[] = [];
    for (const f of createdFiles) {
      const category = classifyMediaType(f.name);
      if (category === "unsupported") continue;
      explicitJobs.push({
        file: f,
        category,
        rawTargets: [f.path, f.name],
        size: f.stat?.size ?? 0,
      });
    }
    if (explicitJobs.length === 0) return;

    try {
      await this.syncNote(noteFile, {
        explicitJobs,
        silentIfEmpty: true,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.feedback.showError(`媒体同步失败：${msg}`);
    }
  }

  async handleDesktopMediaInsert(
    editor: Editor,
    noteFile: TFile,
    mediaFiles: File[]
  ): Promise<void> {
    try {
      const explicitJobs: UniqueFileJob[] = [];
      const embedLines: string[] = [];
      const timestamp = Date.now();

      for (let i = 0; i < mediaFiles.length; i++) {
        const f = mediaFiles[i];
        const extFromName = getExtension(f.name);
        const extFromMime = getExtensionForMimeType(f.type);
        const ext = extFromName || extFromMime || "png";
        const safeName =
          f.name && extFromName
            ? f.name
            : `pasted-media-${timestamp}-${i + 1}.${ext}`;

        const category = classifyMediaType(safeName, f.type);
        if (category === "unsupported") continue;

        const buf = await f.arrayBuffer();
        const targetPath = await this.app.fileManager.getAvailablePathForAttachment(
          safeName,
          noteFile.path
        );
        this.pluginCreatedPaths.add(targetPath);
        const created = await this.app.vault.createBinary(targetPath, buf);

        // Use Obsidian's native markdown link generator so path matches user's vault format
        const linkText = this.app.fileManager.generateMarkdownLink(created, noteFile.path);
        const embed = linkText.startsWith("!") ? linkText : `!${linkText}`;
        embedLines.push(embed);

        explicitJobs.push({
          file: created,
          category,
          rawTargets: [created.path, created.name],
          size: buf.byteLength,
        });
      }

      if (embedLines.length > 0) {
        editor.replaceSelection(embedLines.join("\n"));
      }

      if (explicitJobs.length > 0) {
        // Kick off non-blocking background sync scoped strictly to the newly inserted files
        void this.syncNote(noteFile, {
          explicitJobs,
          silentIfEmpty: true,
        });
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.feedback.showError(`粘贴/拖拽媒体处理失败：${msg}`);
    }
  }

  /**
   * Filter a FileList / File[] and return only supported media files (image / video / audio).
   */
  filterSupportedMediaFiles(files: File[]): File[] {
    return files.filter((f) => classifyMediaType(f.name, f.type) !== "unsupported");
  }

  /**
   * Startup recovery (PRD Section 11.4):
   * - Re-applies any note replacements that were interrupted after a successful upload
   * - Checks pending cloud video transcoding tasks & cleans verified temp files
   */
  async recoverOnStartup(): Promise<void> {
    const { client: cosClient } = this.createCosClient();
    if (!cosClient) return;

    const settings = this.store.getSettings();

    // 1. Recover interrupted note replacements whose upload had already succeeded
    const pending = this.store.getPendingReplacements();
    for (const item of pending) {
      const entry = this.store.getIndexEntry(item.hash);
      const noteAbstract = this.app.vault.getAbstractFileByPath(item.notePath);
      if (!entry || !(noteAbstract instanceof TFile)) {
        await this.store.removePendingReplacement(item.notePath, item.localFilePath);
        continue;
      }

      try {
        const remoteUrl = cosClient.getPublicUrl(entry.objectKey);
        const posterUrl =
          entry.category === "video" && entry.posterKey && settings.autoGeneratePoster
            ? cosClient.getPublicUrl(entry.posterKey)
            : undefined;

        const res = await this.noteUpdater.replaceAttachmentReferences(
          noteAbstract,
          item.localFilePath,
          { remoteUrl, posterUrl, category: entry.category }
        );
        await this.store.removePendingReplacement(item.notePath, item.localFilePath);

        if (settings.cleanLocalAfterUpload && res.replacedCount > 0) {
          const att = this.app.vault.getAbstractFileByPath(item.localFilePath);
          if (att instanceof TFile) {
            await this.cleaner.cleanIfSafe({
              attachmentFile: att,
              syncedNoteFile: noteAbstract,
              uploadConfirmed: true,
              replacementConfirmed: true,
              cloudRecoverable: true,
            });
          }
        }
      } catch {
        // Leave pending for next attempt
      }
    }

    // 2. Check pending cloud video transcoding tasks
    await this.checkTranscodingTasks();
  }

  /**
   * Periodic check for pending cloud transcode tasks and retryable temp cleanups.
   */
  async checkTranscodingTasks(): Promise<void> {
    if (this.store.getActiveTranscodeTasks().length === 0) {
      return;
    }
    const { client: cosClient } = this.createCosClient();
    if (!cosClient) return;

    const settings = this.store.getSettings();
    await this.videoProcessor.checkPendingTasks(cosClient, settings.pathPrefix);
  }

  /**
   * Retry all failed cloud transcode tasks (PRD Section 5.7).
   */
  async retryFailedTranscodeTasks(): Promise<{ retried: number; failed: number }> {
    const failedTasks = this.store.getFailedTranscodeTasks();
    if (failedTasks.length === 0) {
      this.feedback.showInfo("当前没有失败的视频转码任务。");
      return { retried: 0, failed: 0 };
    }

    const { client: cosClient, error } = this.createCosClient();
    if (!cosClient) {
      this.feedback.showError(error ?? "COS 配置无效");
      return { retried: 0, failed: failedTasks.length };
    }

    const settings = this.store.getSettings();
    let retried = 0;
    let failed = 0;

    for (const task of failedTasks) {
      try {
        const ok = await this.videoProcessor.resubmitFailedTask(
          task.hash,
          cosClient,
          settings.pathPrefix
        );
        if (ok) retried++;
        else failed++;
      } catch {
        failed++;
      }
    }

    if (retried > 0 && failed === 0) {
      this.feedback.showInfo(`已重新提交 ${retried} 个视频转码任务。`);
    } else if (retried > 0) {
      this.feedback.showInfo(`已重新提交 ${retried} 个视频转码任务，另有 ${failed} 个无法重试（云端原视频可能不存在）。`);
    } else {
      this.feedback.showError("视频转码任务重试失败，请检查网络连接或重新同步原视频。");
    }

    return { retried, failed };
  }
}
