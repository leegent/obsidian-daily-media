/**
 * Tencent Cloud COS XML API v5 HTTP Client.
 * Built on Obsidian's `requestUrl` (with injectable transport for testing) so it works
 * across Desktop & Android Mobile without CORS restrictions or Node.js dependencies.
 */

import { requestUrl } from "obsidian";
import { CosConfig, MultipartCheckpoint } from "../types";
import { buildCosPublicUrl, camSafeUrlEncode, encodeCosObjectKey, normalizePathPrefix } from "../utils/format";
import { buildCosAuthorization } from "./CosSigner";

export interface HttpRequest {
  url: string;
  method: "GET" | "HEAD" | "PUT" | "POST" | "DELETE";
  headers?: Record<string, string>;
  body?: string | ArrayBuffer;
}

export interface HttpResponse {
  status: number;
  headers: Record<string, string>;
  text: string;
  arrayBuffer: ArrayBuffer;
}

export type HttpTransport = (req: HttpRequest) => Promise<HttpResponse>;

export class CosError extends Error {
  readonly status: number;
  readonly code?: string;
  readonly retryable: boolean;

  constructor(message: string, status: number, code?: string, retryable = false) {
    super(message);
    this.name = "CosError";
    this.status = status;
    this.code = code;
    this.retryable = retryable;
  }
}

export interface HeadObjectResult {
  exists: boolean;
  contentLength: number;
  etag?: string;
  contentType?: string;
}

export interface ConnectionTestResult {
  ok: boolean;
  message: string;
  details: string[];
}

export interface MultipartUploadOptions {
  /** Threshold in bytes above which multipart upload is used (default 5MB) */
  thresholdBytes?: number;
  /** Chunk size in bytes (default 4MB; COS requires >= 1MB for all parts except last) */
  partSizeBytes?: number;
  /** Content hash for checkpoint lookup */
  hash: string;
  /** Existing checkpoint to resume from if any */
  checkpoint?: MultipartCheckpoint;
  /** Persist checkpoint updates during upload */
  onCheckpointUpdate?: (checkpoint: MultipartCheckpoint) => Promise<void> | void;
  /** Clear checkpoint once upload completes */
  onCheckpointClear?: (hash: string) => Promise<void> | void;
  /** Progress callback with cumulative uploaded bytes and total bytes */
  onProgress?: (uploadedBytes: number, totalBytes: number) => void;
}

export interface DataSource {
  size: number;
  readSlice(start: number, end: number): Promise<Uint8Array>;
  readAll(): Promise<Uint8Array>;
}

/**
 * Wrap a Uint8Array in a DataSource.
 */
export function uint8ArrayDataSource(bytes: Uint8Array): DataSource {
  return {
    size: bytes.byteLength,
    async readSlice(start: number, end: number): Promise<Uint8Array> {
      return bytes.subarray(start, end);
    },
    async readAll(): Promise<Uint8Array> {
      return bytes;
    },
  };
}

/**
 * Wrap a Blob/File in a memory-friendly DataSource that slices lazily from disk.
 */
export function blobDataSource(blob: Blob): DataSource {
  return {
    size: blob.size,
    async readSlice(start: number, end: number): Promise<Uint8Array> {
      const buf = await blob.slice(start, end).arrayBuffer();
      return new Uint8Array(buf);
    },
    async readAll(): Promise<Uint8Array> {
      const buf = await blob.arrayBuffer();
      return new Uint8Array(buf);
    },
  };
}

const DEFAULT_MULTIPART_THRESHOLD = 5 * 1024 * 1024; // 5MB
const DEFAULT_PART_SIZE = 4 * 1024 * 1024; // 4MB

/**
 * Default transport powered by Obsidian's requestUrl (bypasses CORS on Desktop & Mobile).
 */
export const obsidianHttpTransport: HttpTransport = async (req: HttpRequest): Promise<HttpResponse> => {
  const res = await requestUrl({
    url: req.url,
    method: req.method,
    headers: req.headers,
    body: req.body,
    throw: false,
  });

  const normalizedHeaders: Record<string, string> = {};
  if (res.headers) {
    for (const [k, v] of Object.entries(res.headers)) {
      normalizedHeaders[k.toLowerCase()] = v;
    }
  }

  return {
    status: res.status,
    headers: normalizedHeaders,
    text: res.text ?? "",
    arrayBuffer: res.arrayBuffer ?? new ArrayBuffer(0),
  };
};

function toExactArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  if (bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength) {
    return bytes.buffer as ArrayBuffer;
  }
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

function extractXmlTag(xml: string, tag: string): string | undefined {
  const re = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`, "i");
  const match = xml.match(re);
  return match ? match[1].trim() : undefined;
}

function parseCosError(status: number, bodyText: string): CosError {
  const code = extractXmlTag(bodyText, "Code");
  const msg = extractXmlTag(bodyText, "Message");
  const retryable = status === 408 || status === 429 || status >= 500;

  if (status === 401 || status === 403) {
    const detail = code ? `（${code}）` : "";
    return new CosError(
      `COS 鉴权或权限失败${detail}：请检查 SecretId、SecretKey 及存储桶写权限`,
      status,
      code,
      false
    );
  }
  if (status === 404) {
    const detail = code ? `（${code}）` : "";
    return new CosError(
      `COS 存储桶或对象不存在${detail}：请检查 Bucket 名称与 Region 配置`,
      status,
      code,
      false
    );
  }

  return new CosError(
    `COS 请求失败 (HTTP ${status}${code ? ` / ${code}` : ""})${msg ? `: ${msg}` : ""}`,
    status,
    code,
    retryable
  );
}

export class CosClient {
  private readonly config: CosConfig;
  private readonly transport: HttpTransport;

  constructor(config: CosConfig, transport: HttpTransport = obsidianHttpTransport) {
    this.config = {
      secretId: config.secretId.trim(),
      secretKey: config.secretKey.trim(),
      bucket: config.bucket.trim(),
      region: config.region.trim(),
      pathPrefix: normalizePathPrefix(config.pathPrefix),
    };
    this.transport = transport;
  }

  get host(): string {
    return `${this.config.bucket}.cos.${this.config.region}.myqcloud.com`;
  }

  getPublicUrl(objectKey: string): string {
    return buildCosPublicUrl(this.config.bucket, this.config.region, objectKey);
  }

  private buildRequestUrl(objectKey: string, query?: Record<string, string>): string {
    const encodedKey = encodeCosObjectKey(objectKey);
    let url = `https://${this.host}/${encodedKey}`;
    if (query && Object.keys(query).length > 0) {
      const qs = Object.entries(query)
        .map(([k, v]) => (v === "" ? camSafeUrlEncode(k) : `${camSafeUrlEncode(k)}=${camSafeUrlEncode(v)}`))
        .join("&");
      url += `?${qs}`;
    }
    return url;
  }

  private async signedRequest(params: {
    method: HttpRequest["method"];
    objectKey: string;
    query?: Record<string, string>;
    headers?: Record<string, string>;
    body?: string | ArrayBuffer;
  }): Promise<HttpResponse> {
    const cleanKey = params.objectKey.replace(/^\/+/, "");
    const pathname = `/${cleanKey}`;

    const signHeaders: Record<string, string> = {
      host: this.host,
      ...(params.headers ?? {}),
    };

    const authorization = buildCosAuthorization({
      secretId: this.config.secretId,
      secretKey: this.config.secretKey,
      method: params.method,
      pathname,
      query: params.query,
      headers: signHeaders,
    });

    // Note: Do not force a manual `Host` header into requestUrl if the runtime sets it automatically,
    // wait — in Electron/Capacitor requestUrl, passing `Host` is accepted, OR omitting it lets the HTTP
    // stack send the exact same host. We sign `host` (which COS verifies against the actual HTTP Host header)
    // and send `Authorization` + user headers.
    const requestHeaders: Record<string, string> = {
      ...(params.headers ?? {}),
      Authorization: authorization,
    };

    try {
      return await this.transport({
        url: this.buildRequestUrl(cleanKey, params.query),
        method: params.method,
        headers: requestHeaders,
        body: params.body,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      throw new CosError(`网络连接异常: ${message}`, 0, "NetworkError", true);
    }
  }

  /**
   * Simple single-request PUT Object.
   */
  async putObject(
    objectKey: string,
    data: Uint8Array | string,
    contentType: string,
    extraHeaders?: Record<string, string>
  ): Promise<{ etag?: string }> {
    const body = typeof data === "string" ? data : toExactArrayBuffer(data);
    const headers: Record<string, string> = {
      "Content-Type": contentType,
      ...(extraHeaders ?? {}),
    };

    const res = await this.signedRequest({
      method: "PUT",
      objectKey,
      headers,
      body,
    });

    if (res.status < 200 || res.status >= 300) {
      throw parseCosError(res.status, res.text);
    }

    return { etag: res.headers["etag"] };
  }

  /**
   * HEAD Object to verify existence and retrieve size/ETag without downloading body.
   */
  async headObject(objectKey: string): Promise<HeadObjectResult> {
    const res = await this.signedRequest({
      method: "HEAD",
      objectKey,
    });

    if (res.status === 404) {
      return { exists: false, contentLength: 0 };
    }
    if (res.status < 200 || res.status >= 300) {
      throw parseCosError(res.status, res.text);
    }

    const len = parseInt(res.headers["content-length"] ?? "0", 10);
    return {
      exists: true,
      contentLength: Number.isFinite(len) ? len : 0,
      etag: res.headers["etag"],
      contentType: res.headers["content-type"],
    };
  }

  /**
   * GET Object as UTF-8 text (used for O(1) cloud deduplication index JSON).
   * Returns null if object does not exist (404).
   */
  async getObjectText(objectKey: string): Promise<string | null> {
    const res = await this.signedRequest({
      method: "GET",
      objectKey,
    });

    if (res.status === 404) {
      return null;
    }
    if (res.status < 200 || res.status >= 300) {
      throw parseCosError(res.status, res.text);
    }
    return res.text;
  }

  /**
   * DELETE Object. Treats 204/200/404 as successful cleanup.
   */
  async deleteObject(objectKey: string): Promise<void> {
    const res = await this.signedRequest({
      method: "DELETE",
      objectKey,
    });

    if (res.status === 404 || (res.status >= 200 && res.status < 300)) {
      return;
    }
    throw parseCosError(res.status, res.text);
  }

  /**
   * Server-side PUT Object Copy. Used to re-trigger cloud CI workflows on an existing temp video.
   */
  async copyObject(
    sourceKey: string,
    destKey: string,
    extraHeaders?: Record<string, string>
  ): Promise<void> {
    const encodedSource = `${this.host}/${encodeCosObjectKey(sourceKey)}`;
    const headers: Record<string, string> = {
      "x-cos-copy-source": encodedSource,
      ...(extraHeaders ?? {}),
    };

    const res = await this.signedRequest({
      method: "PUT",
      objectKey: destKey,
      headers,
    });

    if (res.status < 200 || res.status >= 300) {
      throw parseCosError(res.status, res.text);
    }
  }

  // ============================================================================
  // Multipart Upload (Resumable for large videos)
  // ============================================================================

  async initiateMultipartUpload(objectKey: string, contentType: string): Promise<string> {
    const res = await this.signedRequest({
      method: "POST",
      objectKey,
      query: { uploads: "" },
      headers: { "Content-Type": contentType },
    });

    if (res.status < 200 || res.status >= 300) {
      throw parseCosError(res.status, res.text);
    }

    const uploadId = extractXmlTag(res.text, "UploadId");
    if (!uploadId) {
      throw new CosError("初始化分块上传失败：未返回 UploadId", res.status, "InvalidResponse", true);
    }
    return uploadId;
  }

  async listUploadedParts(objectKey: string, uploadId: string): Promise<Record<number, string>> {
    const res = await this.signedRequest({
      method: "GET",
      objectKey,
      query: { uploadId },
    });

    if (res.status === 404) {
      return {};
    }
    if (res.status < 200 || res.status >= 300) {
      throw parseCosError(res.status, res.text);
    }

    const parts: Record<number, string> = {};
    const partRegex = /<Part>([\s\S]*?)<\/Part>/gi;
    let match: RegExpExecArray | null;
    while ((match = partRegex.exec(res.text)) !== null) {
      const partNumStr = extractXmlTag(match[1], "PartNumber");
      const etag = extractXmlTag(match[1], "ETag");
      if (partNumStr && etag) {
        const partNum = parseInt(partNumStr, 10);
        if (Number.isFinite(partNum) && partNum > 0) {
          parts[partNum] = etag.replace(/^&quot;|&quot;$/g, '"');
        }
      }
    }
    return parts;
  }

  async uploadPart(
    objectKey: string,
    uploadId: string,
    partNumber: number,
    chunk: Uint8Array
  ): Promise<string> {
    const res = await this.signedRequest({
      method: "PUT",
      objectKey,
      query: {
        partNumber: String(partNumber),
        uploadId,
      },
      body: toExactArrayBuffer(chunk),
    });

    if (res.status < 200 || res.status >= 300) {
      throw parseCosError(res.status, res.text);
    }

    const etag = res.headers["etag"];
    if (!etag) {
      throw new CosError(`分块 ${partNumber} 上传未返回 ETag`, res.status, "MissingETag", true);
    }
    return etag;
  }

  async completeMultipartUpload(
    objectKey: string,
    uploadId: string,
    parts: Array<{ partNumber: number; etag: string }>
  ): Promise<void> {
    const sorted = [...parts].sort((a, b) => a.partNumber - b.partNumber);
    const xmlParts = sorted
      .map((p) => {
        const cleanEtag = p.etag.startsWith('"') ? p.etag : `"${p.etag}"`;
        return `<Part><PartNumber>${p.partNumber}</PartNumber><ETag>${cleanEtag}</ETag></Part>`;
      })
      .join("");
    const xmlBody = `<CompleteMultipartUpload>${xmlParts}</CompleteMultipartUpload>`;

    const res = await this.signedRequest({
      method: "POST",
      objectKey,
      query: { uploadId },
      headers: { "Content-Type": "application/xml" },
      body: xmlBody,
    });

    if (res.status < 200 || res.status >= 300) {
      throw parseCosError(res.status, res.text);
    }
    // COS may return 200 with an <Error> body on async complete failure
    if (res.text.includes("<Error>") && !res.text.includes("<CompleteMultipartUploadResult>")) {
      throw parseCosError(500, res.text);
    }
  }

  async abortMultipartUpload(objectKey: string, uploadId: string): Promise<void> {
    try {
      await this.signedRequest({
        method: "DELETE",
        objectKey,
        query: { uploadId },
      });
    } catch {
      // Best-effort abort
    }
  }

  /**
   * Smart upload: uses single PUT for small files and resumable Multipart Upload for large files.
   */
  async uploadDataSource(
    objectKey: string,
    source: DataSource,
    contentType: string,
    options: MultipartUploadOptions
  ): Promise<void> {
    const threshold = options.thresholdBytes ?? DEFAULT_MULTIPART_THRESHOLD;
    const partSize = Math.max(1024 * 1024, options.partSizeBytes ?? DEFAULT_PART_SIZE);

    if (source.size <= threshold) {
      const allBytes = await source.readAll();
      await this.putObject(objectKey, allBytes, contentType);
      options.onProgress?.(source.size, source.size);
      return;
    }

    // Resumable multipart upload
    let checkpoint: MultipartCheckpoint | undefined = options.checkpoint;
    let uploadId: string;
    let uploadedParts: Record<number, string> = {};

    const canResume =
      checkpoint &&
      checkpoint.objectKey === objectKey &&
      checkpoint.totalSize === source.size &&
      checkpoint.partSize === partSize;

    if (canResume && checkpoint) {
      uploadId = checkpoint.uploadId;
      try {
        const remoteParts = await this.listUploadedParts(objectKey, uploadId);
        // Merge remote confirmed parts with checkpoint
        uploadedParts = { ...checkpoint.parts, ...remoteParts };
      } catch {
        // UploadId may have expired on COS; re-initiate cleanly
        uploadId = await this.initiateMultipartUpload(objectKey, contentType);
        uploadedParts = {};
      }
    } else {
      uploadId = await this.initiateMultipartUpload(objectKey, contentType);
      uploadedParts = {};
    }

    const nowIso = new Date().toISOString();
    checkpoint = {
      hash: options.hash,
      objectKey,
      uploadId,
      totalSize: source.size,
      partSize,
      parts: uploadedParts,
      createdAt: checkpoint?.createdAt ?? nowIso,
      updatedAt: nowIso,
    };
    await options.onCheckpointUpdate?.(checkpoint);

    const totalParts = Math.ceil(source.size / partSize);

    // Calculate already-uploaded bytes for accurate resumed progress
    let uploadedBytes = 0;
    for (let p = 1; p <= totalParts; p++) {
      if (uploadedParts[p]) {
        const start = (p - 1) * partSize;
        const end = Math.min(start + partSize, source.size);
        uploadedBytes += end - start;
      }
    }
    options.onProgress?.(uploadedBytes, source.size);

    for (let partNumber = 1; partNumber <= totalParts; partNumber++) {
      if (uploadedParts[partNumber]) {
        continue;
      }

      const start = (partNumber - 1) * partSize;
      const end = Math.min(start + partSize, source.size);
      const chunk = await source.readSlice(start, end);

      const etag = await this.uploadPart(objectKey, uploadId, partNumber, chunk);
      uploadedParts[partNumber] = etag;
      uploadedBytes += end - start;

      checkpoint = {
        ...checkpoint,
        parts: { ...uploadedParts },
        updatedAt: new Date().toISOString(),
      };
      await options.onCheckpointUpdate?.(checkpoint);
      options.onProgress?.(uploadedBytes, source.size);
    }

    const partList = Object.entries(uploadedParts).map(([num, etag]) => ({
      partNumber: Number(num),
      etag,
    }));

    await this.completeMultipartUpload(objectKey, uploadId, partList);
    await options.onCheckpointClear?.(options.hash);
  }

  /**
   * Connection test per PRD Section 13.1:
   * 1. Validate credentials & bucket/region config
   * 2. Upload temporary test file (checks credentials + bucket + write permission)
   * 3. Verify anonymous public HTTPS GET (checks public-read access)
   * 4. Delete temporary test file (cleanup)
   */
  async testConnection(): Promise<ConnectionTestResult> {
    const details: string[] = [];

    if (!this.config.secretId || !this.config.secretKey) {
      return {
        ok: false,
        message: "请先填写 SecretId 和 SecretKey。",
        details,
      };
    }
    if (!this.config.bucket || !this.config.region) {
      return {
        ok: false,
        message: "请先填写 Bucket 名称并选择 Region。",
        details,
      };
    }

    const testKey = `${this.config.pathPrefix}/.connection-test-${Date.now()}.txt`;
    const payload = `obsidian-daily-media-test-${Date.now()}`;
    let uploaded = false;

    try {
      // Step 1: Authenticated upload
      await this.putObject(testKey, payload, "text/plain; charset=utf-8");
      uploaded = true;
      details.push("✓ 身份凭证、存储桶及上传权限验证通过");

      // Step 2: Anonymous public-read GET
      const publicUrl = this.getPublicUrl(testKey);
      const publicRes = await this.transport({
        url: publicUrl,
        method: "GET",
      });

      if (publicRes.status < 200 || publicRes.status >= 300 || publicRes.text.trim() !== payload) {
        details.push(`✗ 公开访问校验失败（HTTP ${publicRes.status}）`);
        return {
          ok: false,
          message: "文件上传成功，但无法通过公开链接访问，请确认存储桶已设置为「公有读私有写」。",
          details,
        };
      }
      details.push("✓ 公开 HTTPS 链接访问验证通过");

      return {
        ok: true,
        message: "COS 连接测试成功！凭证、上传权限及公开读访问均正常。",
        details,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      details.push(`✗ ${msg}`);
      return {
        ok: false,
        message: `连接测试失败：${msg}`,
        details,
      };
    } finally {
      if (uploaded) {
        try {
          await this.deleteObject(testKey);
          details.push("✓ 已清理临时测试文件");
        } catch {
          details.push("! 临时测试文件清理失败，请手动删除 " + testKey);
        }
      }
    }
  }
}
