/**
 * Media reference scanner for Obsidian Markdown notes.
 *
 * Scans Wiki embeds (![[...]]), Markdown embeds (![...](...)), and HTML media tags
 * (<img ...>, <video ...>, <audio ...>), while skipping:
 * - YAML frontmatter
 * - Fenced code blocks (``` / ~~~)
 * - Inline code spans (`...`)
 * - HTML comments (<!-- ... -->)
 * - Obsidian comments (%% ... %%)
 * - Remote URLs (http/https/data/blob/etc.)
 * - Plain non-embed hyperlinks ([[...]] or [...](...))
 * - Unsupported attachment types (PDF, Office, zip, etc.)
 */

import { App, TFile } from "obsidian";
import {
  MediaCategory,
  MediaDisplayMeta,
  MediaReferenceSyntax,
  ScannedMediaReference,
} from "../types";
import { safeDecodeUriComponent } from "../utils/format";
import { classifyMediaType } from "../utils/mediaTypes";

export interface ScanResult {
  /** Local supported media references pending sync */
  localMedia: ScannedMediaReference[];
  /** Number of remote/already-synced media links skipped */
  skippedRemoteCount: number;
  /** Number of unsupported local attachment embeds skipped */
  skippedUnsupportedCount: number;
}

interface TextRange {
  start: number;
  end: number;
}

const REMOTE_SCHEME_RE = /^(?:https?:|data:|blob:|app:|capacitor:|file:|\/\/)/i;

export function isRemoteUrl(target: string): boolean {
  return REMOTE_SCHEME_RE.test(target.trim());
}

/**
 * Compute all excluded character ranges (frontmatter, fenced code blocks, inline code, comments)
 * where media references must NOT be scanned or replaced.
 */
export function findExcludedRanges(content: string): TextRange[] {
  const ranges: TextRange[] = [];
  const len = content.length;
  let i = 0;

  // 1. YAML frontmatter at the very start of the file
  if (content.startsWith("---\n") || content.startsWith("---\r\n")) {
    const firstLineEnd = content.indexOf("\n");
    const closeMatch = content.slice(firstLineEnd + 1).match(/^---[ \t]*(?:\r?\n|$)/m);
    if (closeMatch && closeMatch.index !== undefined) {
      const endPos = firstLineEnd + 1 + closeMatch.index + closeMatch[0].length;
      ranges.push({ start: 0, end: endPos });
      i = endPos;
    }
  }

  let atLineStart = i === 0 || content[i - 1] === "\n";

  while (i < len) {
    // 2. Fenced code blocks at start of line (up to 3 spaces indentation, ``` or ~~~)
    if (atLineStart) {
      const lineEndIdx = content.indexOf("\n", i);
      const lineEnd = lineEndIdx === -1 ? len : lineEndIdx;
      const line = content.slice(i, lineEnd).replace(/\r$/, "");
      const fenceMatch = line.match(/^ {0,3}(`{3,}|~{3,})/);
      if (fenceMatch) {
        const fenceChar = fenceMatch[1][0];
        const fenceLen = fenceMatch[1].length;
        const start = i;
        let searchPos = lineEndIdx === -1 ? len : lineEndIdx + 1;
        let end = len;

        while (searchPos < len) {
          const nextNl = content.indexOf("\n", searchPos);
          const nextLineEnd = nextNl === -1 ? len : nextNl;
          const nextLine = content.slice(searchPos, nextLineEnd).replace(/\r$/, "");
          const closeRe = new RegExp(`^ {0,3}${fenceChar}{${fenceLen},}[ \\t]*$`);
          if (closeRe.test(nextLine)) {
            end = nextNl === -1 ? len : nextNl + 1;
            break;
          }
          searchPos = nextNl === -1 ? len : nextNl + 1;
        }

        ranges.push({ start, end });
        i = end;
        atLineStart = true;
        continue;
      }
    }

    const ch = content[i];

    // 3. HTML comments: <!-- ... -->
    if (ch === "<" && content.startsWith("<!--", i)) {
      const closeIdx = content.indexOf("-->", i + 4);
      const end = closeIdx === -1 ? len : closeIdx + 3;
      ranges.push({ start: i, end });
      atLineStart = content[end - 1] === "\n";
      i = end;
      continue;
    }

    // 4. Obsidian comments: %% ... %%
    if (ch === "%" && content[i + 1] === "%") {
      const closeIdx = content.indexOf("%%", i + 2);
      const end = closeIdx === -1 ? len : closeIdx + 2;
      ranges.push({ start: i, end });
      atLineStart = content[end - 1] === "\n";
      i = end;
      continue;
    }

    // 5. Inline code spans: one or more backticks matched by the exact same count
    if (ch === "`") {
      let tickCount = 1;
      while (i + tickCount < len && content[i + tickCount] === "`") {
        tickCount++;
      }
      let searchPos = i + tickCount;
      let foundEnd = -1;
      while (searchPos < len) {
        const nextTick = content.indexOf("`", searchPos);
        if (nextTick === -1) break;
        let run = 1;
        while (nextTick + run < len && content[nextTick + run] === "`") {
          run++;
        }
        if (run === tickCount) {
          foundEnd = nextTick + run;
          break;
        }
        searchPos = nextTick + run;
      }
      if (foundEnd !== -1) {
        ranges.push({ start: i, end: foundEnd });
        atLineStart = content[foundEnd - 1] === "\n";
        i = foundEnd;
        continue;
      }
      // Unclosed backticks — treat literally
      i += tickCount;
      atLineStart = false;
      continue;
    }

    atLineStart = ch === "\n";
    i++;
  }

  return ranges;
}

function isInsideRanges(start: number, end: number, ranges: TextRange[]): boolean {
  for (const r of ranges) {
    if (start < r.end && end > r.start) return true;
    if (r.start >= end) break;
  }
  return false;
}

/**
 * Parse Obsidian dimension suffix such as "300" or "300x200".
 */
export function parseDimensionToken(token: string): { width?: number; height?: number } | null {
  const trimmed = token.trim();
  const match = trimmed.match(/^(\d+)(?:x(\d+))?$/i);
  if (!match) return null;
  const width = parseInt(match[1], 10);
  const height = match[2] ? parseInt(match[2], 10) : undefined;
  if (!Number.isFinite(width) || width <= 0) return null;
  if (height !== undefined && (!Number.isFinite(height) || height <= 0)) return null;
  return { width, height };
}

/**
 * Parse Markdown alt text that may include Obsidian size suffix: "desc|300" or "desc|300x200" or "|300".
 */
function parseMarkdownAlt(altRaw: string): MediaDisplayMeta {
  const trimmed = altRaw.trim();
  if (!trimmed) return {};
  const pipeIdx = trimmed.lastIndexOf("|");
  if (pipeIdx !== -1) {
    const maybeDim = parseDimensionToken(trimmed.slice(pipeIdx + 1));
    if (maybeDim) {
      const alt = trimmed.slice(0, pipeIdx).trim();
      return {
        alt: alt || undefined,
        width: maybeDim.width,
        height: maybeDim.height,
      };
    }
  }
  const wholeDim = parseDimensionToken(trimmed);
  if (wholeDim && trimmed === String(wholeDim.width) + (wholeDim.height ? `x${wholeDim.height}` : "")) {
    // Only treat bare alt as alt text in markdown (standard `![300](...)` is alt, `![|300](...)` is size)
    return { alt: trimmed };
  }
  return { alt: trimmed };
}

/**
 * Parse Wiki embed alias segments after the first `|`.
 * Supports:
 * - ![[a.jpg|300]] -> { width: 300 }
 * - ![[a.jpg|300x200]] -> { width: 300, height: 200 }
 * - ![[a.jpg|caption]] -> { alt: "caption" }
 * - ![[a.jpg|caption|300x200]] -> { alt: "caption", width: 300, height: 200 }
 */
function parseWikiMeta(aliasPart: string | undefined): MediaDisplayMeta {
  if (!aliasPart) return {};
  const parts = aliasPart.split("|").map((p) => p.trim()).filter(Boolean);
  if (parts.length === 0) return {};

  const last = parts[parts.length - 1];
  const dim = parseDimensionToken(last);
  if (dim) {
    const altParts = parts.slice(0, -1);
    return {
      alt: altParts.length > 0 ? altParts.join(" | ") : undefined,
      width: dim.width,
      height: dim.height,
    };
  }
  return { alt: parts.join(" | ") };
}

function getHtmlAttr(tag: string, attrName: string): string | undefined {
  const re = new RegExp(`\\b${attrName}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'=<>` + "`" + `]+))`, "i");
  const m = tag.match(re);
  if (!m) return undefined;
  return (m[1] ?? m[2] ?? m[3] ?? "").trim();
}

function stripFragmentAndQuery(target: string): string {
  return target.split(/[?#]/)[0];
}

/**
 * Scan a Markdown note and return all local supported media references in exact document order.
 */
export function scanNoteMedia(content: string): ScanResult {
  const excluded = findExcludedRanges(content);
  const found: ScannedMediaReference[] = [];
  let skippedRemoteCount = 0;
  let skippedUnsupportedCount = 0;

  const occupied: TextRange[] = [];
  const overlapsExisting = (start: number, end: number): boolean =>
    occupied.some((r) => start < r.end && end > r.start);

  const registerRef = (
    raw: string,
    start: number,
    end: number,
    syntax: MediaReferenceSyntax,
    rawTarget: string,
    displayMeta: MediaDisplayMeta,
    fallbackCategory?: MediaCategory
  ) => {
    if (isInsideRanges(start, end, excluded) || overlapsExisting(start, end)) {
      return;
    }

    const trimmedTarget = rawTarget.trim();
    if (!trimmedTarget) return;

    if (isRemoteUrl(trimmedTarget)) {
      skippedRemoteCount++;
      occupied.push({ start, end });
      return;
    }

    const withoutAnchor = stripFragmentAndQuery(trimmedTarget);
    const decodedTarget = safeDecodeUriComponent(withoutAnchor);
    let category = classifyMediaType(decodedTarget);

    if (category === "unsupported" && fallbackCategory && fallbackCategory !== "unsupported") {
      // Only use tag-based fallback if extension is missing (not for explicit unsupported extensions like .pdf)
      const hasExplicitExt = /\.[a-z0-9]{1,8}$/i.test(decodedTarget);
      if (!hasExplicitExt) {
        category = fallbackCategory;
      }
    }

    if (category === "unsupported") {
      skippedUnsupportedCount++;
      occupied.push({ start, end });
      return;
    }

    found.push({
      raw,
      start,
      end,
      syntax,
      rawTarget: trimmedTarget,
      decodedTarget,
      category,
      displayMeta,
    });
    occupied.push({ start, end });
  };

  // 1. Wiki embeds: ![[path/to/file.ext]] or ![[path/to/file.ext|alt|300x200]]
  const wikiRe = /!\[\[([^\]\r\n]+?)\]\]/g;
  let m: RegExpExecArray | null;
  while ((m = wikiRe.exec(content)) !== null) {
    const inner = m[1];
    const pipeIdx = inner.indexOf("|");
    const target = (pipeIdx === -1 ? inner : inner.slice(0, pipeIdx)).trim();
    const aliasPart = pipeIdx === -1 ? undefined : inner.slice(pipeIdx + 1);
    const meta = parseWikiMeta(aliasPart);
    registerRef(m[0], m.index, m.index + m[0].length, "wiki", target, meta);
  }

  // 2. Markdown embeds: ![alt](<path with spaces>) or ![alt](path "optional title")
  const mdRe = /!\[([^\]\r\n]*)\]\(\s*(?:<([^>\r\n]+)>|([^)\s\r\n]+))(?:\s+(?:"[^"\r\n]*"|'[^'\r\n]*'))?\s*\)/g;
  while ((m = mdRe.exec(content)) !== null) {
    const altRaw = m[1] ?? "";
    const target = (m[2] ?? m[3] ?? "").trim();
    const meta = parseMarkdownAlt(altRaw);
    registerRef(m[0], m.index, m.index + m[0].length, "markdown", target, meta);
  }

  // 3. HTML <img ...> tags
  const imgRe = /<img\b[^>]*>/gi;
  while ((m = imgRe.exec(content)) !== null) {
    const tag = m[0];
    const src = getHtmlAttr(tag, "src");
    if (!src) continue;
    const alt = getHtmlAttr(tag, "alt");
    const widthAttr = getHtmlAttr(tag, "width");
    const heightAttr = getHtmlAttr(tag, "height");
    const width = widthAttr ? parseInt(widthAttr, 10) : undefined;
    const height = heightAttr ? parseInt(heightAttr, 10) : undefined;
    const meta: MediaDisplayMeta = {
      alt: alt || undefined,
      width: width && Number.isFinite(width) && width > 0 ? width : undefined,
      height: height && Number.isFinite(height) && height > 0 ? height : undefined,
    };
    registerRef(tag, m.index, m.index + tag.length, "html-img", src, meta);
  }

  // 4. HTML <video ...>...</video> or self-closing <video ... />
  const videoRe = /<video\b[^>]*>(?:[\s\S]*?<\/video>)?/gi;
  while ((m = videoRe.exec(content)) !== null) {
    const tag = m[0];
    const src = getHtmlAttr(tag, "src") ?? (() => {
      const sourceMatch = tag.match(/<source\b[^>]*>/i);
      return sourceMatch ? getHtmlAttr(sourceMatch[0], "src") : undefined;
    })();
    if (!src) continue;
    registerRef(tag, m.index, m.index + tag.length, "html-video", src, {});
  }

  // 5. HTML <audio ...>...</audio> or self-closing <audio ... />
  const audioRe = /<audio\b[^>]*>(?:[\s\S]*?<\/audio>)?/gi;
  while ((m = audioRe.exec(content)) !== null) {
    const tag = m[0];
    const src = getHtmlAttr(tag, "src") ?? (() => {
      const sourceMatch = tag.match(/<source\b[^>]*>/i);
      return sourceMatch ? getHtmlAttr(sourceMatch[0], "src") : undefined;
    })();
    if (!src) continue;
    registerRef(tag, m.index, m.index + tag.length, "html-audio", src, {});
  }

  // Sort strictly by document position so multi-file ordering is preserved
  found.sort((a, b) => a.start - b.start);

  return {
    localMedia: found,
    skippedRemoteCount,
    skippedUnsupportedCount,
  };
}

/**
 * Resolve relative path segments (`./` and `../`) against a source note directory.
 */
export function resolveRelativeVaultPath(notePath: string, targetPath: string): string {
  const cleanTarget = targetPath.replace(/\\/g, "/").replace(/^\/+/, "");
  if (!targetPath.startsWith("./") && !targetPath.startsWith("../")) {
    return cleanTarget;
  }

  const noteDirParts = notePath.replace(/\\/g, "/").split("/").slice(0, -1);
  const targetParts = targetPath.replace(/\\/g, "/").split("/");

  for (const part of targetParts) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      noteDirParts.pop();
    } else {
      noteDirParts.push(part);
    }
  }
  return noteDirParts.join("/");
}

/**
 * Resolve a scanned media reference to an Obsidian Vault TFile.
 * Follows Obsidian's native link resolution rules first so duplicate filenames in different folders
 * resolve to the exact file referenced by this note.
 */
export function resolveMediaFile(
  app: App,
  ref: ScannedMediaReference,
  notePath: string
): TFile | null {
  const candidates = Array.from(
    new Set([
      ref.decodedTarget,
      ref.rawTarget,
      resolveRelativeVaultPath(notePath, ref.decodedTarget),
      resolveRelativeVaultPath(notePath, ref.rawTarget),
    ])
  ).filter(Boolean);

  // 1. Primary: Obsidian native metadataCache resolution (handles shortest-path, relative, attachment folder)
  for (const candidate of candidates) {
    const dest = app.metadataCache.getFirstLinkpathDest(candidate, notePath);
    if (dest instanceof TFile) {
      return dest;
    }
  }

  // 2. Direct vault path lookup (covers relative paths from note dir & vault root)
  const noteDir = notePath.includes("/") ? notePath.slice(0, notePath.lastIndexOf("/")) : "";
  for (const candidate of candidates) {
    const normalized = candidate.replace(/^\/+/, "");
    const direct = app.vault.getAbstractFileByPath(normalized);
    if (direct instanceof TFile) {
      return direct;
    }
    if (noteDir) {
      const joined = `${noteDir}/${normalized}`;
      const fromDir = app.vault.getAbstractFileByPath(joined);
      if (fromDir instanceof TFile) {
        return fromDir;
      }
    }
  }

  return null;
}
