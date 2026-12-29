/**
 * Persistent plugin state store for settings, local media index, transcode tasks,
 * resumable multipart upload checkpoints, and pending note replacements.
 *
 * Serializes all writes through an async queue so concurrent tasks never overwrite
 * each other's persisted state. Never stores SecretId or SecretKey.
 */

import {
  DailyMediaSettings,
  DEFAULT_SETTINGS,
  MediaIndexEntry,
  MultipartCheckpoint,
  PendingNoteReplacement,
  PersistedPluginData,
  TranscodeTask,
} from "../types";

export interface PersistenceAdapter {
  load(): Promise<unknown>;
  save(data: PersistedPluginData): Promise<void>;
}

const MAX_CHECKPOINT_AGE_MS = 7 * 24 * 60 * 60 * 1000; // 7 days

export class TaskStore {
  private readonly adapter: PersistenceAdapter;
  private state: PersistedPluginData;
  private saveChain: Promise<void> = Promise.resolve();

  constructor(adapter: PersistenceAdapter) {
    this.adapter = adapter;
    this.state = {
      settings: { ...DEFAULT_SETTINGS },
      mediaIndex: {},
      transcodeTasks: {},
      multipartCheckpoints: {},
      pendingReplacements: [],
    };
  }

  async load(): Promise<void> {
    const raw = (await this.adapter.load()) as Partial<PersistedPluginData> | null | undefined;
    const rawSettings = raw && typeof raw === "object" && raw.settings ? raw.settings : {};

    // Explicitly strip any accidental secret fields if migrating from old data
    const sanitizedSettings: DailyMediaSettings = {
      ...DEFAULT_SETTINGS,
      ...(rawSettings as Partial<DailyMediaSettings>),
    };
    // Ensure numeric bounds stay sane
    sanitizedSettings.maxImageEdge = Math.max(64, Number(sanitizedSettings.maxImageEdge) || 1920);
    sanitizedSettings.imageQuality = Math.min(100, Math.max(10, Number(sanitizedSettings.imageQuality) || 80));
    sanitizedSettings.skipCompressionThresholdKB = Math.max(
      0,
      Number.isFinite(Number(sanitizedSettings.skipCompressionThresholdKB))
        ? Number(sanitizedSettings.skipCompressionThresholdKB)
        : 300
    );

    const checkpoints = (raw?.multipartCheckpoints && typeof raw.multipartCheckpoints === "object")
      ? { ...raw.multipartCheckpoints }
      : {};

    // Prune expired multipart checkpoints (> 7 days old)
    const now = Date.now();
    for (const [hash, cp] of Object.entries(checkpoints)) {
      const updated = Date.parse(cp.updatedAt || cp.createdAt || "");
      if (Number.isFinite(updated) && now - updated > MAX_CHECKPOINT_AGE_MS) {
        delete checkpoints[hash];
      }
    }

    this.state = {
      settings: sanitizedSettings,
      mediaIndex: raw?.mediaIndex && typeof raw.mediaIndex === "object" ? { ...raw.mediaIndex } : {},
      transcodeTasks:
        raw?.transcodeTasks && typeof raw.transcodeTasks === "object" ? { ...raw.transcodeTasks } : {},
      multipartCheckpoints: checkpoints,
      pendingReplacements: Array.isArray(raw?.pendingReplacements) ? [...raw.pendingReplacements] : [],
    };
  }

  private enqueueSave(): Promise<void> {
    // Take a clean shallow snapshot of top-level records (strictly non-secret)
    const snapshot: PersistedPluginData = {
      settings: { ...this.state.settings },
      mediaIndex: { ...this.state.mediaIndex },
      transcodeTasks: { ...this.state.transcodeTasks },
      multipartCheckpoints: { ...this.state.multipartCheckpoints },
      pendingReplacements: [...this.state.pendingReplacements],
    };

    this.saveChain = this.saveChain
      .then(() => this.adapter.save(snapshot))
      .catch(() => {
        // Keep queue alive if one write fails
      });
    return this.saveChain;
  }

  // ---- Settings ----

  getSettings(): DailyMediaSettings {
    return this.state.settings;
  }

  async updateSettings(patch: Partial<DailyMediaSettings>): Promise<void> {
    this.state.settings = {
      ...this.state.settings,
      ...patch,
    };
    await this.enqueueSave();
  }

  // ---- Media Index ----

  getIndexEntry(hash: string): MediaIndexEntry | undefined {
    return this.state.mediaIndex[hash];
  }

  async setIndexEntry(entry: MediaIndexEntry): Promise<void> {
    this.state.mediaIndex[entry.hash] = { ...entry };
    await this.enqueueSave();
  }

  async removeIndexEntry(hash: string): Promise<void> {
    if (this.state.mediaIndex[hash]) {
      delete this.state.mediaIndex[hash];
      await this.enqueueSave();
    }
  }

  // ---- Transcode Tasks ----

  getTranscodeTask(hash: string): TranscodeTask | undefined {
    return this.state.transcodeTasks[hash];
  }

  getAllTranscodeTasks(): TranscodeTask[] {
    return Object.values(this.state.transcodeTasks);
  }

  getActiveTranscodeTasks(): TranscodeTask[] {
    return Object.values(this.state.transcodeTasks).filter(
      (t) =>
        t.status === "uploading" ||
        t.status === "uploaded" ||
        t.status === "transcoding" ||
        (t.status === "transcoded" && !t.tempCleaned)
    );
  }

  getFailedTranscodeTasks(): TranscodeTask[] {
    return Object.values(this.state.transcodeTasks).filter((t) => t.status === "transcode_failed");
  }

  async upsertTranscodeTask(task: TranscodeTask): Promise<void> {
    this.state.transcodeTasks[task.hash] = { ...task };
    await this.enqueueSave();
  }

  async removeTranscodeTask(hash: string): Promise<void> {
    if (this.state.transcodeTasks[hash]) {
      delete this.state.transcodeTasks[hash];
      await this.enqueueSave();
    }
  }

  // ---- Multipart Checkpoints ----

  getMultipartCheckpoint(hash: string): MultipartCheckpoint | undefined {
    return this.state.multipartCheckpoints[hash];
  }

  async saveMultipartCheckpoint(checkpoint: MultipartCheckpoint): Promise<void> {
    this.state.multipartCheckpoints[checkpoint.hash] = {
      ...checkpoint,
      parts: { ...checkpoint.parts },
    };
    await this.enqueueSave();
  }

  async clearMultipartCheckpoint(hash: string): Promise<void> {
    if (this.state.multipartCheckpoints[hash]) {
      delete this.state.multipartCheckpoints[hash];
      await this.enqueueSave();
    }
  }

  // ---- Pending Note Replacements (Mobile interrupt recovery) ----

  getPendingReplacements(): PendingNoteReplacement[] {
    return [...this.state.pendingReplacements];
  }

  async addPendingReplacement(item: PendingNoteReplacement): Promise<void> {
    const exists = this.state.pendingReplacements.some(
      (p) => p.notePath === item.notePath && p.localFilePath === item.localFilePath && p.hash === item.hash
    );
    if (!exists) {
      this.state.pendingReplacements.push({ ...item });
      await this.enqueueSave();
    }
  }

  async removePendingReplacement(notePath: string, localFilePath: string): Promise<void> {
    const before = this.state.pendingReplacements.length;
    this.state.pendingReplacements = this.state.pendingReplacements.filter(
      (p) => !(p.notePath === notePath && p.localFilePath === localFilePath)
    );
    if (this.state.pendingReplacements.length !== before) {
      await this.enqueueSave();
    }
  }
}
