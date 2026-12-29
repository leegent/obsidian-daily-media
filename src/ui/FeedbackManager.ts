/**
 * Non-blocking User Feedback & Sync Summary Formatter (PRD Section 12).
 *
 * Uses an updatable Obsidian Notice (works on both Android Mobile and Desktop)
 * plus an optional Desktop status bar item, never blocking note editing with modals.
 */

import { Notice } from "obsidian";
import { SyncProgressState, SyncSummary } from "../types";
import { formatBytes, formatSavedPercent } from "../utils/format";

export function formatProgressMessage(state: SyncProgressState): string {
  const lines: string[] = [];
  lines.push(`正在同步媒体（${state.completedItems}/${state.totalItems}）`);

  const doneParts: string[] = [];
  if (state.completedImages > 0) doneParts.push(`图片 ${state.completedImages} 张`);
  if (state.completedVideos > 0) doneParts.push(`视频 ${state.completedVideos} 个`);
  if (state.completedAudios > 0) doneParts.push(`音频 ${state.completedAudios} 个`);

  const stageMap: Record<SyncProgressState["currentStage"], string> = {
    scanning: "正在扫描媒体引用",
    compressing: state.currentCategory === "image" ? "正在压缩图片" : "正在处理媒体",
    uploading:
      state.currentCategory === "video"
        ? "正在上传视频"
        : state.currentCategory === "audio"
          ? "正在上传音频"
          : "正在上传图片",
    updating: "正在更新笔记链接",
    cleaning: "正在清理本地附件",
  };

  const activeDesc = stageMap[state.currentStage];
  if (doneParts.length > 0) {
    lines.push(`已完成${doneParts.join("、")}，${activeDesc}`);
  } else {
    lines.push(activeDesc);
  }

  if (state.totalBytes > 0) {
    lines.push(`已上传 ${formatBytes(state.uploadedBytes)} / ${formatBytes(state.totalBytes)}`);
  }

  return lines.join("\n");
}

export function formatSummaryMessage(summary: SyncSummary): string {
  if (summary.nothingToSync) {
    return "当前笔记没有需要同步的媒体。";
  }

  const totalSuccess = summary.imagesCount + summary.videosCount + summary.audiosCount;
  const hasFailures = summary.failures.length > 0;
  const lines: string[] = [];

  if (hasFailures) {
    lines.push("媒体同步完成，部分文件处理失败。");
    lines.push("");
    lines.push(`成功：${totalSuccess} 个`);
    lines.push(`失败：${summary.failures.length} 个`);
    if (summary.skippedCount > 0) {
      lines.push(`已跳过：${summary.skippedCount} 个`);
    }
    lines.push("");
    const displayFailures = summary.failures.slice(0, 6);
    for (const f of displayFailures) {
      lines.push(`${f.name}：${f.reason}`);
    }
    if (summary.failures.length > displayFailures.length) {
      lines.push(`...另有 ${summary.failures.length - displayFailures.length} 个文件失败`);
    }
    if (summary.imageOriginalBytes > 0 && summary.imageFinalBytes < summary.imageOriginalBytes) {
      lines.push("");
      lines.push(
        `图片压缩：${formatBytes(summary.imageOriginalBytes)} → ${formatBytes(summary.imageFinalBytes)}（节省 ${formatSavedPercent(summary.imageOriginalBytes, summary.imageFinalBytes)}）`
      );
    }
    if (summary.transcodingVideosCount > 0) {
      lines.push(`${summary.transcodingVideosCount} 个视频正在云端转码`);
    }
    lines.push("");
    lines.push("可再次点击同步按钮重试。");
  } else {
    lines.push("媒体同步完成");
    lines.push("");
    if (summary.imagesCount > 0) lines.push(`图片：${summary.imagesCount} 张`);
    if (summary.videosCount > 0) lines.push(`视频：${summary.videosCount} 个`);
    if (summary.audiosCount > 0) lines.push(`音频：${summary.audiosCount} 个`);
    if (summary.skippedCount > 0) lines.push(`已跳过：${summary.skippedCount} 个`);

    // Only report confirmed image compression stats (never unconfirmed transcoding videos)
    if (summary.imageOriginalBytes > 0) {
      lines.push(
        `图片压缩：${formatBytes(summary.imageOriginalBytes)} → ${formatBytes(summary.imageFinalBytes)}`
      );
      if (summary.imageFinalBytes < summary.imageOriginalBytes) {
        lines.push(
          `节省空间：${formatSavedPercent(summary.imageOriginalBytes, summary.imageFinalBytes)}`
        );
      }
    }

    if (summary.transcodingVideosCount > 0) {
      lines.push(`${summary.transcodingVideosCount} 个视频正在云端转码`);
    }
  }

  if (summary.warnings.length > 0) {
    lines.push("");
    for (const w of summary.warnings.slice(0, 3)) {
      lines.push(`提示：${w}`);
    }
  }

  return lines.join("\n");
}

export class FeedbackManager {
  private statusBarEl: HTMLElement | null;
  private activeNotice: Notice | null = null;
  private lastProgressUpdateMs = 0;

  constructor(statusBarEl: HTMLElement | null = null) {
    this.statusBarEl = statusBarEl;
  }

  startProgress(initialState: SyncProgressState): void {
    this.dismissProgress();
    const msg = formatProgressMessage(initialState);
    this.activeNotice = new Notice(msg, 0);
    this.updateStatusBar(`同步媒体 ${initialState.completedItems}/${initialState.totalItems}`);
    this.lastProgressUpdateMs = Date.now();
  }

  updateProgress(state: SyncProgressState, force = false): void {
    const now = Date.now();
    if (!force && now - this.lastProgressUpdateMs < 150) {
      return;
    }
    this.lastProgressUpdateMs = now;

    const msg = formatProgressMessage(state);
    if (this.activeNotice) {
      this.activeNotice.setMessage(msg);
    } else {
      this.activeNotice = new Notice(msg, 0);
    }
    this.updateStatusBar(
      `同步媒体 ${state.completedItems}/${state.totalItems}${
        state.totalBytes > 0 ? ` (${formatBytes(state.uploadedBytes)}/${formatBytes(state.totalBytes)})` : ""
      }`
    );
  }

  dismissProgress(): void {
    if (this.activeNotice) {
      this.activeNotice.hide();
      this.activeNotice = null;
    }
    this.updateStatusBar("");
  }

  showSummary(summary: SyncSummary): void {
    this.dismissProgress();
    const msg = formatSummaryMessage(summary);
    const duration = summary.nothingToSync ? 3500 : summary.failures.length > 0 ? 10000 : 7000;
    new Notice(msg, duration);
  }

  showInfo(message: string, duration = 4500): void {
    new Notice(message, duration);
  }

  showError(message: string, duration = 7000): void {
    new Notice(message, duration);
  }

  private updateStatusBar(text: string): void {
    if (!this.statusBarEl) return;
    this.statusBarEl.setText(text);
    this.statusBarEl.style.display = text ? "" : "none";
  }
}
