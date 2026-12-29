/**
 * Formatting, path normalization, and URL encoding helpers.
 */

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(1)} KB`;
  const mb = kb / 1024;
  if (mb < 1024) return `${mb.toFixed(1)} MB`;
  const gb = mb / 1024;
  return `${gb.toFixed(2)} GB`;
}

export function formatSavedPercent(originalBytes: number, finalBytes: number): string {
  if (originalBytes <= 0 || finalBytes >= originalBytes) return "0.0%";
  const saved = ((originalBytes - finalBytes) / originalBytes) * 100;
  return `${saved.toFixed(1)}%`;
}

/**
 * Normalize COS path prefix: trim slashes and whitespace; default to "obsidian" if empty.
 */
export function normalizePathPrefix(prefix: string): string {
  const cleaned = prefix.trim().replace(/^\/+|\/+$/g, "").replace(/\/{2,}/g, "/");
  return cleaned || "obsidian";
}

/**
 * Extract year and zero-padded month from a Date (local time of upload).
 */
export function getYearMonth(date: Date = new Date()): { year: string; month: string } {
  const year = String(date.getFullYear());
  const month = String(date.getMonth() + 1).padStart(2, "0");
  return { year, month };
}

/**
 * RFC 3986 URI encoding required by Tencent Cloud COS signing and URLs.
 * Encodes !'()* and ensures uppercase percent escapes.
 */
export function camSafeUrlEncode(str: string): string {
  return encodeURIComponent(str)
    .replace(/!/g, "%21")
    .replace(/'/g, "%27")
    .replace(/\(/g, "%28")
    .replace(/\)/g, "%29")
    .replace(/\*/g, "%2A");
}

/**
 * Encode a COS object key segment-by-segment, preserving forward slashes.
 */
export function encodeCosObjectKey(key: string): string {
  return key
    .replace(/^\/+/, "")
    .split("/")
    .map((seg) => camSafeUrlEncode(seg))
    .join("/");
}

/**
 * Build public HTTPS COS URL using Tencent Cloud default domain.
 */
export function buildCosPublicUrl(bucket: string, region: string, objectKey: string): string {
  const cleanBucket = bucket.trim();
  const cleanRegion = region.trim();
  const encodedKey = encodeCosObjectKey(objectKey);
  return `https://${cleanBucket}.cos.${cleanRegion}.myqcloud.com/${encodedKey}`;
}

/**
 * Build structured COS storage key according to PRD Section 7.1:
 * {prefix}/{folder}/{YYYY}/{MM}/{hash}.{ext}
 */
export function buildMediaObjectKey(
  pathPrefix: string,
  folder: "images" | "videos" | "posters" | "audio" | "temp",
  hash: string,
  ext: string,
  date: Date = new Date()
): string {
  const prefix = normalizePathPrefix(pathPrefix);
  const { year, month } = getYearMonth(date);
  const cleanExt = ext.toLowerCase().replace(/^\./, "");
  return `${prefix}/${folder}/${year}/${month}/${hash}.${cleanExt}`;
}

/**
 * Build O(1) cloud deduplication index object key for a given file SHA-256 hash.
 */
export function buildCloudIndexKey(pathPrefix: string, hash: string): string {
  const prefix = normalizePathPrefix(pathPrefix);
  return `${prefix}/.index/${hash}.json`;
}

/**
 * Safely decode a URI component without throwing on malformed % sequences.
 */
export function safeDecodeUriComponent(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/**
 * Extract file basename from a vault path or URL.
 */
export function getBasename(filePath: string): string {
  const normalized = filePath.replace(/\\/g, "/");
  const idx = normalized.lastIndexOf("/");
  return idx >= 0 ? normalized.slice(idx + 1) : normalized;
}

/**
 * Extract lowercase extension without leading dot.
 */
export function getExtension(filePath: string): string {
  const base = getBasename(filePath);
  const queryStripped = base.split(/[?#]/)[0];
  const dot = queryStripped.lastIndexOf(".");
  if (dot <= 0 || dot === queryStripped.length - 1) return "";
  return queryStripped.slice(dot + 1).toLowerCase();
}
