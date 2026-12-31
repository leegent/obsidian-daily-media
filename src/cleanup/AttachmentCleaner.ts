/**
 * Safe Local Attachment Cleaner (PRD Section 10).
 *
 * Only moves a local vault attachment to Obsidian Trash when ALL 5 conditions hold:
 * 1. Media file has been successfully uploaded.
 * 2. Corresponding references in the synced note have been replaced and saved.
 * 3. Current note no longer contains any local reference resolving to this attachment.
 * 4. No other note in the vault references this attachment (checked via metadataCache.resolvedLinks,
 *    unresolvedLinks, and conservative HTML tag guard).
 * 5. Cloud copy is confirmed recoverable (for videos, temp source is uploaded & protected until transcode finishes).
 *
 * Uses Obsidian's trash mechanism (`fileManager.trashFile` / `vault.trash`), never permanent delete.
 */

import { App, TFile } from "obsidian";
import { readLiveNoteContent } from "../note/NoteUpdater";
import { resolveMediaFile, scanNoteMedia } from "../scanner/MediaScanner";
import { getBasename } from "../utils/format";

export interface CleanupContext {
  attachmentFile: TFile;
  syncedNoteFile: TFile;
  uploadConfirmed: boolean;
  replacementConfirmed: boolean;
  cloudRecoverable: boolean;
}

export interface CleanupResult {
  cleaned: boolean;
  reason: string;
}

export interface VaultReferenceChecker {
  isReferencedByOtherNotes(attachmentFile: TFile, excludeNotePath: string): Promise<{
    referenced: boolean;
    confident: boolean;
    referencedBy?: string;
  }>;
}

/**
 * Default Obsidian reference checker using metadataCache + conservative HTML fallback.
 */
export class ObsidianReferenceChecker implements VaultReferenceChecker {
  private readonly app: App;

  constructor(app: App) {
    this.app = app;
  }

  async isReferencedByOtherNotes(
    attachmentFile: TFile,
    excludeNotePath: string
  ): Promise<{ referenced: boolean; confident: boolean; referencedBy?: string }> {
    try {
      const resolvedLinks = this.app.metadataCache?.resolvedLinks;
      if (!resolvedLinks || typeof resolvedLinks !== "object") {
        // Cannot verify references safely -> keep local file (PRD 10.2)
        return { referenced: false, confident: false };
      }

      // 1. Check metadataCache.resolvedLinks across all notes
      for (const [sourcePath, targets] of Object.entries(resolvedLinks)) {
        if (sourcePath === excludeNotePath) continue;
        if (targets && Object.prototype.hasOwnProperty.call(targets, attachmentFile.path)) {
          if (targets[attachmentFile.path] > 0) {
            return { referenced: true, confident: true, referencedBy: sourcePath };
          }
        }
      }

      // 2. Check metadataCache.unresolvedLinks for basename or full path match
      const unresolvedLinks = this.app.metadataCache?.unresolvedLinks;
      const basename = getBasename(attachmentFile.path);
      if (unresolvedLinks && typeof unresolvedLinks === "object") {
        for (const [sourcePath, targets] of Object.entries(unresolvedLinks)) {
          if (sourcePath === excludeNotePath) continue;
          if (!targets) continue;
          for (const linkText of Object.keys(targets)) {
            if (linkText === attachmentFile.path || getBasename(linkText) === basename) {
              return { referenced: true, confident: true, referencedBy: sourcePath };
            }
          }
        }
      }

      // 3. Conservative HTML media tag guard: Obsidian's metadataCache does not index raw
      // `<img src="...">`, `<video src="...">`, or `<audio src="...">` tags in other notes.
      // Scan markdown notes in cachedRead if vault size is reasonable (<= 2000 notes) to avoid
      // deleting an attachment referenced via HTML in another note.
      const mdFiles = this.app.vault.getMarkdownFiles();
      if (mdFiles.length <= 2000) {
        const encodedBasename = encodeURIComponent(basename);
        for (const mdFile of mdFiles) {
          if (mdFile.path === excludeNotePath) continue;
          const text = await this.app.vault.cachedRead(mdFile);
          if (!text.includes(basename) && !text.includes(encodedBasename)) {
            continue;
          }
          // Fast substring hit — confirm with actual scanner
          const { localMedia } = scanNoteMedia(text);
          for (const ref of localMedia) {
            const resolved = resolveMediaFile(this.app, ref, mdFile.path);
            if (resolved && resolved.path === attachmentFile.path) {
              return { referenced: true, confident: true, referencedBy: mdFile.path };
            }
          }
        }
      }

      return { referenced: false, confident: true };
    } catch {
      // Any error during reference verification -> conservative keep
      return { referenced: false, confident: false };
    }
  }
}

export class AttachmentCleaner {
  private readonly app: App;
  private readonly checker: VaultReferenceChecker;

  constructor(app: App, checker?: VaultReferenceChecker) {
    this.app = app;
    this.checker = checker ?? new ObsidianReferenceChecker(app);
  }

  /**
   * Verify all 5 safety conditions and move local attachment to Obsidian Trash if safe.
   */
  async cleanIfSafe(ctx: CleanupContext): Promise<CleanupResult> {
    // Condition 1: Upload confirmed
    if (!ctx.uploadConfirmed) {
      return { cleaned: false, reason: "文件尚未确认上传成功，保留本地附件" };
    }

    // Condition 2: Replacement confirmed
    if (!ctx.replacementConfirmed) {
      return { cleaned: false, reason: "笔记引用替换未确认成功，保留本地附件" };
    }

    // Condition 5: Cloud recoverability confirmed
    if (!ctx.cloudRecoverable) {
      return { cleaned: false, reason: "云端文件可恢复性未确认，保留本地附件" };
    }

    // Verify file still exists in vault
    const existing = this.app.vault.getAbstractFileByPath(ctx.attachmentFile.path);
    if (!(existing instanceof TFile)) {
      return { cleaned: false, reason: "本地附件已不存在" };
    }

    // Condition 3: Re-scan current note (live editor buffer if open) to verify zero remaining references
    try {
      const latestNoteContent = await readLiveNoteContent(this.app, ctx.syncedNoteFile);
      const { localMedia } = scanNoteMedia(latestNoteContent);
      for (const ref of localMedia) {
        const resolved = resolveMediaFile(this.app, ref, ctx.syncedNoteFile.path);
        if (resolved && resolved.path === ctx.attachmentFile.path) {
          return { cleaned: false, reason: "当前笔记中仍存在该附件的本地引用，保留本地附件" };
        }
      }
    } catch {
      return { cleaned: false, reason: "无法读取当前笔记验证引用，保留本地附件" };
    }

    // Condition 4: Verify no other note in vault references this attachment
    const refCheck = await this.checker.isReferencedByOtherNotes(
      ctx.attachmentFile,
      ctx.syncedNoteFile.path
    );
    if (!refCheck.confident) {
      return { cleaned: false, reason: "无法确认其他笔记引用关系，保留本地附件" };
    }
    if (refCheck.referenced) {
      return {
        cleaned: false,
        reason: `其他笔记（${refCheck.referencedBy ?? "未知"}）仍引用该附件，保留本地附件`,
      };
    }

    // All 5 conditions satisfied -> move to Obsidian Trash (never permanent delete)
    try {
      const fileManager = this.app.fileManager as unknown as {
        trashFile?: (file: TFile) => Promise<void>;
      };
      if (fileManager && typeof fileManager.trashFile === "function") {
        await fileManager.trashFile(existing);
      } else {
        await this.app.vault.trash(existing, false);
      }
      return { cleaned: true, reason: "已移入回收站" };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { cleaned: false, reason: `本地附件清理失败（不影响已替换的链接）: ${msg}` };
    }
  }
}
