/**
 * Media type detection by extension, MIME type, and binary header inspection.
 * Accurately distinguishes static images from animated GIF / Animated WebP / APNG / SVG.
 */

import { MediaCategory } from "../types";
import { getExtension } from "./format";

export const STATIC_COMPRESSIBLE_IMAGE_EXTS = new Set([
  "jpg",
  "jpeg",
  "png",
  "webp",
  "heic",
  "heif",
  "bmp",
  "avif",
]);

export const PRESERVE_ORIGINAL_IMAGE_EXTS = new Set(["gif", "svg", "apng"]);

export const IMAGE_EXTS = new Set([
  ...STATIC_COMPRESSIBLE_IMAGE_EXTS,
  ...PRESERVE_ORIGINAL_IMAGE_EXTS,
]);

export const VIDEO_EXTS = new Set([
  "mp4",
  "mov",
  "m4v",
  "mkv",
  "avi",
  "webm",
  "3gp",
  "3g2",
  "flv",
  "wmv",
  "ts",
  "mts",
  "m2ts",
  "mpeg",
  "mpg",
  "ogv",
]);

export const AUDIO_EXTS = new Set([
  "mp3",
  "m4a",
  "wav",
  "ogg",
  "oga",
  "aac",
  "flac",
  "opus",
  "wma",
  "amr",
  "aiff",
  "aif",
]);

const EXT_TO_MIME: Record<string, string> = {
  // Images
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  png: "image/png",
  apng: "image/apng",
  webp: "image/webp",
  gif: "image/gif",
  svg: "image/svg+xml",
  heic: "image/heic",
  heif: "image/heif",
  bmp: "image/bmp",
  avif: "image/avif",
  // Videos
  mp4: "video/mp4",
  mov: "video/quicktime",
  m4v: "video/x-m4v",
  mkv: "video/x-matroska",
  avi: "video/x-msvideo",
  webm: "video/webm",
  "3gp": "video/3gpp",
  "3g2": "video/3gpp2",
  flv: "video/x-flv",
  wmv: "video/x-ms-wmv",
  ts: "video/mp2t",
  mts: "video/mp2t",
  m2ts: "video/mp2t",
  mpeg: "video/mpeg",
  mpg: "video/mpeg",
  ogv: "video/ogg",
  // Audio
  mp3: "audio/mpeg",
  m4a: "audio/mp4",
  wav: "audio/wav",
  ogg: "audio/ogg",
  oga: "audio/ogg",
  aac: "audio/aac",
  flac: "audio/flac",
  opus: "audio/opus",
  wma: "audio/x-ms-wma",
  amr: "audio/amr",
  aiff: "audio/aiff",
  aif: "audio/aiff",
};

const MIME_TO_EXT: Record<string, string> = {
  "image/jpeg": "jpg",
  "image/jpg": "jpg",
  "image/png": "png",
  "image/apng": "apng",
  "image/webp": "webp",
  "image/gif": "gif",
  "image/svg+xml": "svg",
  "image/heic": "heic",
  "image/heif": "heif",
  "image/bmp": "bmp",
  "image/avif": "avif",
  "video/mp4": "mp4",
  "video/quicktime": "mov",
  "video/x-m4v": "m4v",
  "video/x-matroska": "mkv",
  "video/x-msvideo": "avi",
  "video/webm": "webm",
  "video/3gpp": "3gp",
  "audio/mpeg": "mp3",
  "audio/mp4": "m4a",
  "audio/x-m4a": "m4a",
  "audio/wav": "wav",
  "audio/x-wav": "wav",
  "audio/ogg": "ogg",
  "audio/aac": "aac",
  "audio/flac": "flac",
  "audio/opus": "opus",
  "audio/webm": "webm",
};

export function classifyMediaType(filePathOrName: string, mimeType?: string): MediaCategory {
  const normalizedMime = mimeType?.trim().toLowerCase() ?? "";
  if (normalizedMime) {
    if (normalizedMime.startsWith("image/")) return "image";
    if (normalizedMime.startsWith("video/")) return "video";
    if (normalizedMime.startsWith("audio/")) return "audio";
  }

  const ext = getExtension(filePathOrName);
  if (!ext) return "unsupported";
  if (IMAGE_EXTS.has(ext)) return "image";
  if (VIDEO_EXTS.has(ext)) return "video";
  if (AUDIO_EXTS.has(ext)) return "audio";
  return "unsupported";
}

export function getMimeTypeForExtension(ext: string, fallback = "application/octet-stream"): string {
  const clean = ext.toLowerCase().replace(/^\./, "");
  return EXT_TO_MIME[clean] ?? fallback;
}

export function getExtensionForMimeType(mimeType: string): string {
  const clean = mimeType.trim().toLowerCase().split(";")[0];
  return MIME_TO_EXT[clean] ?? "";
}

/**
 * Inspect PNG binary bytes to determine if it is an animated PNG (APNG).
 * APNG contains an `acTL` chunk before the first `IDAT` chunk.
 */
export function isAnimatedPng(bytes: Uint8Array): boolean {
  // PNG magic: 89 50 4E 47 0D 0A 1A 0A
  if (
    bytes.length < 33 ||
    bytes[0] !== 0x89 ||
    bytes[1] !== 0x50 ||
    bytes[2] !== 0x4e ||
    bytes[3] !== 0x47 ||
    bytes[4] !== 0x0d ||
    bytes[5] !== 0x0a ||
    bytes[6] !== 0x1a ||
    bytes[7] !== 0x0a
  ) {
    return false;
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 8;
  while (offset + 12 <= bytes.length) {
    const chunkLen = view.getUint32(offset, false);
    const t0 = bytes[offset + 4];
    const t1 = bytes[offset + 5];
    const t2 = bytes[offset + 6];
    const t3 = bytes[offset + 7];

    // 'acTL'
    if (t0 === 0x61 && t1 === 0x63 && t2 === 0x54 && t3 === 0x4c) {
      return true;
    }
    // 'IDAT' — acTL must appear before IDAT per APNG spec
    if (t0 === 0x49 && t1 === 0x44 && t2 === 0x41 && t3 === 0x54) {
      return false;
    }
    // Advance past length(4) + type(4) + data(chunkLen) + crc(4)
    const next = offset + 12 + chunkLen;
    if (next <= offset) break;
    offset = next;
  }
  return false;
}

/**
 * Inspect WebP binary bytes to determine if it is an animated WebP.
 * Checks RIFF/WEBP header, VP8X animation flag (bit 1), or ANIM chunk presence.
 */
export function isAnimatedWebp(bytes: Uint8Array): boolean {
  if (!isWebpBytes(bytes) || bytes.length < 21) return false;

  let offset = 12;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  while (offset + 8 <= bytes.length) {
    const c0 = bytes[offset];
    const c1 = bytes[offset + 1];
    const c2 = bytes[offset + 2];
    const c3 = bytes[offset + 3];
    const chunkSize = view.getUint32(offset + 4, true);

    // 'VP8X': byte at offset+8 has bit 1 (0x02) for animation
    if (c0 === 0x56 && c1 === 0x50 && c2 === 0x38 && c3 === 0x58) {
      if (offset + 8 < bytes.length && (bytes[offset + 8] & 0x02) !== 0) {
        return true;
      }
    }
    // 'ANIM' or 'ANMF'
    if (
      c0 === 0x41 &&
      c1 === 0x4e &&
      ((c2 === 0x49 && c3 === 0x4d) || (c2 === 0x4d && c3 === 0x46))
    ) {
      return true;
    }

    const paddedSize = chunkSize + (chunkSize & 1);
    const next = offset + 8 + paddedSize;
    if (next <= offset) break;
    offset = next;
  }
  return false;
}

/**
 * Check if bytes start with RIFF....WEBP header.
 */
export function isWebpBytes(bytes: Uint8Array): boolean {
  return (
    bytes.length >= 12 &&
    bytes[0] === 0x52 && // R
    bytes[1] === 0x49 && // I
    bytes[2] === 0x46 && // F
    bytes[3] === 0x46 && // F
    bytes[8] === 0x57 && // W
    bytes[9] === 0x45 && // E
    bytes[10] === 0x42 && // B
    bytes[11] === 0x50 // P
  );
}

/**
 * Check if bytes start with GIF87a or GIF89a header.
 */
export function isGifBytes(bytes: Uint8Array): boolean {
  return (
    bytes.length >= 6 &&
    bytes[0] === 0x47 && // G
    bytes[1] === 0x49 && // I
    bytes[2] === 0x46 && // F
    bytes[3] === 0x38 && // 8
    (bytes[4] === 0x37 || bytes[4] === 0x39) && // 7 or 9
    bytes[5] === 0x61 // a
  );
}

/**
 * Check if image should preserve original bytes without Canvas rasterization/compression.
 */
export function shouldPreserveOriginalImage(ext: string, bytes: Uint8Array): {
  preserve: boolean;
  reason?: string;
} {
  const lower = ext.toLowerCase().replace(/^\./, "");
  if (lower === "svg") {
    return { preserve: true, reason: "SVG 矢量图保留原文件" };
  }
  if (lower === "gif" || isGifBytes(bytes)) {
    return { preserve: true, reason: "GIF 动图保留原文件" };
  }
  if (lower === "apng" || isAnimatedPng(bytes)) {
    return { preserve: true, reason: "APNG 动图保留原文件" };
  }
  if (isAnimatedWebp(bytes)) {
    return { preserve: true, reason: "动态 WebP 保留原文件" };
  }
  return { preserve: false };
}

/**
 * Return true if this format may not render natively in all Obsidian clients when left uncompressed.
 */
export function isPotentiallyUnpreviewableImage(ext: string): boolean {
  const lower = ext.toLowerCase().replace(/^\./, "");
  return lower === "heic" || lower === "heif";
}
