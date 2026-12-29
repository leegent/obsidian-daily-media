/**
 * Tencent Cloud COS XML API v5 Request Signer.
 * Reference: https://cloud.tencent.com/document/product/436/7778
 *
 * Pure TypeScript — uses local SHA-1 & HMAC-SHA1 without Node.js crypto.
 */

import { hmacSha1Hex, sha1Hex } from "../utils/crypto";
import { camSafeUrlEncode } from "../utils/format";

export interface CosSignParams {
  secretId: string;
  secretKey: string;
  method: string;
  /** Pathname starting with '/', NOT URL-encoded (e.g. "/obsidian/images/2026/12/abc.webp") */
  pathname: string;
  /** Query parameters as key -> value (empty string for valueless params like `uploads`) */
  query?: Record<string, string>;
  /** HTTP headers to sign (at least `host`) */
  headers: Record<string, string>;
  /** Current Unix timestamp in seconds (optional, defaults to Math.floor(Date.now() / 1000)) */
  nowSec?: number;
  /** Signature validity duration in seconds (default 600) */
  expiresSec?: number;
}

/**
 * Compute Tencent Cloud COS Authorization header string.
 */
export function buildCosAuthorization(params: CosSignParams): string {
  const now = params.nowSec ?? Math.floor(Date.now() / 1000);
  // Allow 60s clock skew backwards
  const startTime = now - 60;
  const endTime = now + (params.expiresSec ?? 600);
  const keyTime = `${startTime};${endTime}`;
  const signTime = keyTime;

  const signKey = hmacSha1Hex(params.secretKey, keyTime);

  // Format query parameters: lowercase key, sorted lexicographically by encoded key
  const queryEntries: Array<[string, string]> = [];
  if (params.query) {
    for (const [rawKey, rawVal] of Object.entries(params.query)) {
      const k = camSafeUrlEncode(rawKey).toLowerCase();
      const v = camSafeUrlEncode(rawVal ?? "");
      queryEntries.push([k, v]);
    }
  }
  queryEntries.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const urlParamList = queryEntries.map(([k]) => k).join(";");
  const httpParameters = queryEntries.map(([k, v]) => `${k}=${v}`).join("&");

  // Format headers: lowercase key, trimmed value, sorted lexicographically
  const headerEntries: Array<[string, string]> = [];
  for (const [rawKey, rawVal] of Object.entries(params.headers)) {
    if (rawVal === undefined || rawVal === null) continue;
    const k = rawKey.trim().toLowerCase();
    if (!k) continue;
    // Sign host, content-type, content-md5, content-length, and x-cos-* headers
    if (
      k === "host" ||
      k === "content-type" ||
      k === "content-md5" ||
      k === "content-length" ||
      k.startsWith("x-cos-")
    ) {
      headerEntries.push([camSafeUrlEncode(k), camSafeUrlEncode(String(rawVal).trim())]);
    }
  }
  headerEntries.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const headerList = headerEntries.map(([k]) => k).join(";");
  const httpHeaders = headerEntries.map(([k, v]) => `${k}=${v}`).join("&");

  // Ensure pathname starts with '/'
  const normalizedPath = params.pathname.startsWith("/") ? params.pathname : `/${params.pathname}`;

  const httpString = [
    params.method.toLowerCase(),
    normalizedPath,
    httpParameters,
    httpHeaders,
    "",
  ].join("\n");

  const stringToSign = ["sha1", signTime, sha1Hex(httpString), ""].join("\n");
  const signature = hmacSha1Hex(signKey, stringToSign);

  return [
    `q-sign-algorithm=sha1`,
    `q-ak=${params.secretId}`,
    `q-sign-time=${signTime}`,
    `q-key-time=${keyTime}`,
    `q-header-list=${headerList}`,
    `q-url-param-list=${urlParamList}`,
    `q-signature=${signature}`,
  ].join("&");
}
