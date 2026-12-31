/**
 * Obsidian Daily Media Plugin Entry Point.
 *
 * - Mobile (Android): manual sync via Ribbon icon or Command Palette (never intercepts media insertion)
 * - Desktop (Mac/Win/Linux): supports both manual sync and instant paste/drop sync (configurable)
 * - Startup recovery & periodic cloud transcoding task verification
 */

import { Editor, MarkdownFileInfo, MarkdownView, Platform, Plugin, TAbstractFile, TFile } from "obsidian";
import { AttachmentCleaner } from "./cleanup/AttachmentCleaner";
import { MediaIndex } from "./dedup/MediaIndex";
import { ImageProcessor } from "./image/ImageProcessor";
import { NoteUpdater } from "./note/NoteUpdater";
import { createObsidianCredentialBackend, CredentialStore } from "./settings/CredentialStore";
import { DailyMediaSettingTab } from "./settings/SettingTab";
import { SyncEngine } from "./tasks/SyncEngine";
import { TaskStore } from "./tasks/TaskStore";
import { PersistedPluginData } from "./types";
import { FeedbackManager } from "./ui/FeedbackManager";
import { classifyMediaType } from "./utils/mediaTypes";
import { VideoProcessor } from "./video/VideoProcessor";

const TRANSCODE_POLL_INTERVAL_MS = 60 * 1000; // Check pending cloud transcodes every 60s
const NATIVE_PASTE_WINDOW_MS = 2500; // Catch attachments created by macOS Finder native pasteboard

export default class DailyMediaPlugin extends Plugin {
  store!: TaskStore;
  credentials!: CredentialStore;
  private syncEngine!: SyncEngine;
  private feedback!: FeedbackManager;
  private lastDesktopInsert: { noteFile: TFile; time: number } | null = null;
  private pendingNativeFiles: TFile[] = [];
  private pendingNativeTimer: number | null = null;

  async onload(): Promise<void> {
    // 1. Initialize stores (credentials isolated in device-local storage; settings/index/tasks in data.json)
    this.credentials = new CredentialStore(createObsidianCredentialBackend(this.app));
    this.store = new TaskStore({
      load: () => this.loadData(),
      save: (data: PersistedPluginData) => this.saveData(data),
    });
    await this.store.load();

    // 2. Initialize UI feedback (Desktop status bar + cross-platform non-blocking Notice)
    const statusBarEl = Platform.isDesktop ? this.addStatusBarItem() : null;
    if (statusBarEl) {
      statusBarEl.addClass("odm-status-bar", "odm-hidden");
    }
    this.feedback = new FeedbackManager(statusBarEl);

    // 3. Wire modular pipeline
    const imageProcessor = new ImageProcessor();
    const mediaIndex = new MediaIndex(this.store);
    const videoProcessor = new VideoProcessor(this.store, mediaIndex);
    const noteUpdater = new NoteUpdater(this.app);
    const cleaner = new AttachmentCleaner(this.app);

    this.syncEngine = new SyncEngine({
      app: this.app,
      store: this.store,
      credentials: this.credentials,
      imageProcessor,
      mediaIndex,
      videoProcessor,
      noteUpdater,
      cleaner,
      feedback: this.feedback,
    });

    // 4. Register Ribbon button (cloud upload icon)
    this.addRibbonIcon("upload-cloud", "同步当前笔记媒体", () => {
      void this.syncActiveNote();
    });

    // 5. Register Command Palette commands
    this.addCommand({
      id: "sync-current-note-media",
      name: "Sync media in current note (同步当前笔记媒体)",
      checkCallback: (checking: boolean) => {
        const activeFile = this.app.workspace.getActiveFile();
        if (!activeFile || activeFile.extension.toLowerCase() !== "md") {
          return false;
        }
        if (!checking) {
          void this.syncEngine.syncNote(activeFile);
        }
        return true;
      },
    });

    this.addCommand({
      id: "retry-failed-video-transcodes",
      name: "Retry failed video transcodes (重试失败的视频转码任务)",
      callback: () => {
        void this.syncEngine.retryFailedTranscodeTasks();
      },
    });

    // 6. Register Desktop-only instant paste & drop handlers (PRD 2.1 & 2.3)
    if (!Platform.isMobile) {
      this.registerEvent(
        this.app.workspace.on(
          "editor-paste",
          (evt: ClipboardEvent, editor: Editor, info: MarkdownView | MarkdownFileInfo) => {
            if (evt.defaultPrevented) return;
            if (this.onDesktopPaste(evt, editor, info)) {
              evt.preventDefault();
            }
          }
        )
      );

      this.registerEvent(
        this.app.workspace.on(
          "editor-drop",
          (evt: DragEvent, editor: Editor, info: MarkdownView | MarkdownFileInfo) => {
            if (evt.defaultPrevented) return;
            if (this.onDesktopDrop(evt, editor, info)) {
              evt.preventDefault();
            }
          }
        )
      );

      // macOS Finder Cmd+C -> Cmd+V on video/media files often leaves DOM clipboardData.files empty,
      // letting Obsidian's native Electron pasteboard handler create the vault attachment instead.
      // Watch vault file creation strictly within a short window after a desktop paste/drop event.
      this.app.workspace.onLayoutReady(() => {
        this.registerEvent(
          this.app.vault.on("create", (file: TAbstractFile) => {
            this.onVaultFileCreatedAfterDesktopInsert(file);
          })
        );
      });
    }

    // 7. Register Settings Tab
    this.addSettingTab(new DailyMediaSettingTab(this.app, this));

    // 8. Startup recovery & periodic transcode polling (once vault layout is ready)
    this.app.workspace.onLayoutReady(() => {
      void this.syncEngine.recoverOnStartup();
    });

    this.registerInterval(
      window.setInterval(() => {
        void this.syncEngine.checkTranscodingTasks();
      }, TRANSCODE_POLL_INTERVAL_MS)
    );
  }

  onunload(): void {
    if (this.pendingNativeTimer !== null) {
      window.clearTimeout(this.pendingNativeTimer);
      this.pendingNativeTimer = null;
    }
    this.feedback?.dismissProgress();
  }

  private async syncActiveNote(): Promise<void> {
    const activeFile = this.app.workspace.getActiveFile();
    if (!activeFile || activeFile.extension.toLowerCase() !== "md") {
      this.feedback.showInfo("请先打开一篇 Markdown 笔记再执行同步。");
      return;
    }
    await this.syncEngine.syncNote(activeFile);
  }

  private onVaultFileCreatedAfterDesktopInsert(file: TAbstractFile): void {
    if (!(file instanceof TFile)) return;
    if (!this.store.getSettings().desktopAutoUpload) return;
    if (!this.credentials.hasCredentials() || !this.store.getSettings().bucket.trim()) return;
    if (this.syncEngine.isPluginCreatedAttachment(file.path)) return;

    const ctx = this.lastDesktopInsert;
    if (!ctx || Date.now() - ctx.time > NATIVE_PASTE_WINDOW_MS) return;

    if (classifyMediaType(file.name) === "unsupported") return;

    this.pendingNativeFiles.push(file);
    if (this.pendingNativeTimer !== null) {
      window.clearTimeout(this.pendingNativeTimer);
    }

    const targetNote = ctx.noteFile;
    this.pendingNativeTimer = window.setTimeout(() => {
      this.pendingNativeTimer = null;
      const batch = this.pendingNativeFiles.splice(0, this.pendingNativeFiles.length);
      if (batch.length > 0) {
        void this.syncEngine.syncNativeInsertedFiles(targetNote, batch);
      }
    }, 250);
  }

  private onDesktopPaste(
    evt: ClipboardEvent,
    editor: Editor,
    info: MarkdownView | MarkdownFileInfo
  ): boolean {
    if (!this.store.getSettings().desktopAutoUpload) return false;
    if (!this.credentials.hasCredentials() || !this.store.getSettings().bucket.trim()) return false;

    const noteFile = info.file ?? this.app.workspace.getActiveFile();
    if (!noteFile || noteFile.extension.toLowerCase() !== "md") return false;

    const clipboard = evt.clipboardData;
    if (!clipboard) {
      this.lastDesktopInsert = { noteFile, time: Date.now() };
      return false;
    }

    // Collect files from clipboardData.files (or fallback to DataTransferItemList for screenshots)
    const rawFiles: File[] = [];
    if (clipboard.files && clipboard.files.length > 0) {
      for (let i = 0; i < clipboard.files.length; i++) {
        const f = clipboard.files[i];
        if (f) rawFiles.push(f);
      }
    } else if (clipboard.items && clipboard.items.length > 0) {
      for (let i = 0; i < clipboard.items.length; i++) {
        const item = clipboard.items[i];
        if (item.kind === "file") {
          const f = item.getAsFile();
          if (f) rawFiles.push(f);
        }
      }
    }

    if (rawFiles.length === 0) {
      // Plain text paste OR macOS Finder Cmd+C file paste handled natively by Obsidian Electron
      this.lastDesktopInsert = { noteFile, time: Date.now() };
      return false;
    }

    const mediaFiles = this.syncEngine.filterSupportedMediaFiles(rawFiles);
    if (mediaFiles.length === 0 || mediaFiles.length !== rawFiles.length) {
      // Contains non-media attachments (e.g. PDF/zip) -> let Obsidian handle natively
      return false;
    }

    void this.syncEngine.handleDesktopMediaInsert(editor, noteFile, mediaFiles);
    return true;
  }

  private onDesktopDrop(
    evt: DragEvent,
    editor: Editor,
    info: MarkdownView | MarkdownFileInfo
  ): boolean {
    if (!this.store.getSettings().desktopAutoUpload) return false;
    if (!this.credentials.hasCredentials() || !this.store.getSettings().bucket.trim()) return false;

    const noteFile = info.file ?? this.app.workspace.getActiveFile();
    if (!noteFile || noteFile.extension.toLowerCase() !== "md") return false;

    const dt = evt.dataTransfer;
    if (!dt || !dt.files || dt.files.length === 0) {
      this.lastDesktopInsert = { noteFile, time: Date.now() };
      return false;
    }

    const rawFiles: File[] = [];
    for (let i = 0; i < dt.files.length; i++) {
      const f = dt.files[i];
      if (f) rawFiles.push(f);
    }

    const mediaFiles = this.syncEngine.filterSupportedMediaFiles(rawFiles);
    if (mediaFiles.length === 0 || mediaFiles.length !== rawFiles.length) {
      // Let Obsidian handle non-media or mixed drops natively
      return false;
    }

    void this.syncEngine.handleDesktopMediaInsert(editor, noteFile, mediaFiles);
    return true;
  }
}
