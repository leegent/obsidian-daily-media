/**
 * Note content markup generator & concurrent-edit-safe reference replacer (PRD Sections 4.5, 5.5, 6, 9).
 *
 * Guarantees:
 * - Never overwrites the note with a pre-upload snapshot.
 * - Serializes edits per note path via an async lock so concurrently finishing tasks cannot clobber each other.
 * - Uses `app.vault.process()` to read and transform the latest live note content atomically.
 * - Re-scans the latest note (excluding code blocks & comments) right before replacing:
 *   - If user edited surrounding text -> preserved intact.
 *   - If user deleted the reference -> never re-inserted.
 *   - If user modified the reference to another target -> untouched.
 *   - If multiple references point to the same local file -> all replaced while preserving each reference's alt/size.
 *   - Works even if the user switched away to another note.
 */

import { App, MarkdownView, TFile } from "obsidian";
import { resolveMediaFile, scanNoteMedia } from "../scanner/MediaScanner";
import { MediaCategory, MediaDisplayMeta, ScannedMediaReference } from "../types";

export interface ReplacementTarget {
  /** Final public media URL */
  remoteUrl: string;
  /** Optional poster URL for videos */
  posterUrl?: string;
  /** Category of uploaded media */
  category: Exclude<MediaCategory, "unsupported">;
}

/**
 * Find an open MarkdownView currently editing `notePath`, if any.
 */
export function findOpenMarkdownView(app: App, notePath: string): MarkdownView | null {
  const workspace = app.workspace as unknown as {
    getLeavesOfType?: (type: string) => Array<{ view?: unknown }>;
  };
  if (!workspace || typeof workspace.getLeavesOfType !== "function") {
    return null;
  }
  const leaves = workspace.getLeavesOfType("markdown");
  for (const leaf of leaves) {
    const view = leaf?.view as MarkdownView | undefined;
    if (view && view.file?.path === notePath && view.editor && typeof view.editor.getValue === "function") {
      return view;
    }
  }
  return null;
}

/**
 * Read the live content of a note: prefers an open MarkdownView's in-memory editor buffer
 * (which includes unsaved edits from recent paste/drop/typing), falling back to `vault.read`.
 */
export async function readLiveNoteContent(app: App, noteFile: TFile): Promise<string> {
  const openView = findOpenMarkdownView(app, noteFile.path);
  if (openView?.editor) {
    return openView.editor.getValue();
  }
  return app.vault.read(noteFile);
}

function escapeHtmlAttr(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function escapeMarkdownAlt(value: string): string {
  return value.replace(/[[\]\r\n]/g, " ").trim();
}

/**
 * Generate the final remote Markdown / HTML snippet for a synced media item.
 *
 * - Image: `![alt|widthxheight](url)` / `![](url)` (preserving original alt & size metadata)
 * - Video: single-line `<video src="..." [poster="..."] controls playsinline preload="none" style="max-width:100%;border-radius:8px;"></video>`
 * - Audio: single-line `<audio src="..." controls preload="none"></audio>`
 */
export function buildRemoteMediaMarkup(
  target: ReplacementTarget,
  displayMeta: MediaDisplayMeta = {}
): string {
  if (target.category === "image") {
    const altText = displayMeta.alt ? escapeMarkdownAlt(displayMeta.alt) : "";
    let sizeSuffix = "";
    if (displayMeta.width && displayMeta.height) {
      sizeSuffix = `${displayMeta.width}x${displayMeta.height}`;
    } else if (displayMeta.width) {
      sizeSuffix = `${displayMeta.width}`;
    }

    let label = "";
    if (altText && sizeSuffix) {
      label = `${altText}|${sizeSuffix}`;
    } else if (altText) {
      label = altText;
    } else if (sizeSuffix) {
      label = `|${sizeSuffix}`;
    }

    return `![${label}](${target.remoteUrl})`;
  }

  if (target.category === "video") {
    const srcAttr = escapeHtmlAttr(target.remoteUrl);
    const posterPart = target.posterUrl
      ? ` poster="${escapeHtmlAttr(target.posterUrl)}"`
      : "";
    return `<video src="${srcAttr}"${posterPart} controls playsinline preload="none" style="max-width:100%;border-radius:8px;"></video>`;
  }

  // Audio
  const srcAttr = escapeHtmlAttr(target.remoteUrl);
  return `<audio src="${srcAttr}" controls preload="none"></audio>`;
}

/**
 * Pure function that re-scans `latestContent` and replaces all live references matching `predicate`.
 * Operates from right-to-left on character offsets so earlier offsets stay exact and surrounding
 * user edits, indentation, newlines, code blocks, and comments remain untouched.
 */
export function replaceMatchingReferencesInContent(
  latestContent: string,
  predicate: (ref: ScannedMediaReference) => boolean,
  target: ReplacementTarget
): { updatedContent: string; replacedCount: number } {
  const { localMedia } = scanNoteMedia(latestContent);
  const matching = localMedia.filter(predicate);
  if (matching.length === 0) {
    return { updatedContent: latestContent, replacedCount: 0 };
  }

  // Sort descending by start index to splice cleanly without shifting offsets
  const descending = [...matching].sort((a, b) => b.start - a.start);
  let result = latestContent;
  for (const ref of descending) {
    const replacement = buildRemoteMediaMarkup(target, ref.displayMeta);
    result = result.slice(0, ref.start) + replacement + result.slice(ref.end);
  }

  return {
    updatedContent: result,
    replacedCount: matching.length,
  };
}

export class NoteUpdater {
  private readonly app: App;
  private readonly noteLocks = new Map<string, Promise<unknown>>();

  constructor(app: App) {
    this.app = app;
  }

  /**
   * Serialize mutations for a given note path to guarantee concurrent media completions
   * never overwrite each other's changes.
   */
  private withNoteLock<T>(notePath: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.noteLocks.get(notePath) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    const tail = next.then(
      () => undefined,
      () => undefined
    );
    this.noteLocks.set(notePath, tail);
    void tail.finally(() => {
      if (this.noteLocks.get(notePath) === tail) {
        this.noteLocks.delete(notePath);
      }
    });
    return next;
  }

  /**
   * Atomically replace all live references in `noteFile` that resolve to `localAttachmentPath`
   * (or match any of `fallbackRawTargets` if the file was already resolved before).
   *
   * If `noteFile` is currently open in a MarkdownView, applies surgical `editor.replaceRange`
   * edits directly to the live editor buffer (avoiding Obsidian's ~2s auto-save flush delay on
   * fast dedup hits after paste/drop) and preserves cursor position and concurrent typing.
   * Otherwise uses `vault.process` on the file directly.
   */
  async replaceAttachmentReferences(
    noteFile: TFile,
    localAttachmentPath: string,
    target: ReplacementTarget,
    fallbackRawTargets: string[] = []
  ): Promise<{ replacedCount: number }> {
    const rawTargetSet = new Set(fallbackRawTargets);
    const isMatch = (ref: ScannedMediaReference): boolean => {
      const resolved = resolveMediaFile(this.app, ref, noteFile.path);
      if (resolved) {
        return resolved.path === localAttachmentPath;
      }
      return rawTargetSet.has(ref.rawTarget) || rawTargetSet.has(ref.decodedTarget);
    };

    return this.withNoteLock(noteFile.path, async () => {
      const openView = findOpenMarkdownView(this.app, noteFile.path);
      if (openView?.editor) {
        const editor = openView.editor;
        const latestContent = editor.getValue();
        const { localMedia } = scanNoteMedia(latestContent);
        const matching = localMedia.filter(isMatch);

        if (matching.length > 0) {
          // Apply surgical replacements in descending offset order so positions remain exact
          const descending = [...matching].sort((a, b) => b.start - a.start);
          for (const ref of descending) {
            const replacement = buildRemoteMediaMarkup(target, ref.displayMeta);
            editor.replaceRange(
              replacement,
              editor.offsetToPos(ref.start),
              editor.offsetToPos(ref.end)
            );
          }
          // Flush editor changes to disk promptly when supported
          const saveable = openView as unknown as { save?: () => Promise<void> };
          if (typeof saveable.save === "function") {
            try {
              await saveable.save();
            } catch {
              // Non-fatal: Obsidian will auto-save shortly
            }
          }
          return { replacedCount: matching.length };
        }
      }

      let replacedCount = 0;

      await this.app.vault.process(noteFile, (latestContent) => {
        const res = replaceMatchingReferencesInContent(latestContent, isMatch, target);
        replacedCount = res.replacedCount;
        return res.updatedContent;
      });

      return { replacedCount };
    });
  }
}
