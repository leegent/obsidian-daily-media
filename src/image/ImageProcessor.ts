/**
 * Client-side image compression powered by Web Canvas API.
 * Compatible with both Obsidian Desktop (Electron) and Obsidian Mobile (Android WebView).
 *
 * Implements all PRD Section 4 rules:
 * - Static images -> WebP, max edge 1920px, quality 80%, skip threshold 300KB
 * - Preserves aspect ratio, never upscales smaller images
 * - Preserves alpha transparency (PNG/WebP)
 * - Strips EXIF while respecting EXIF orientation via `imageOrientation: "from-image"`
 * - Preserves GIF, Animated WebP, APNG, SVG without rasterization
 * - Falls back to original file if compressed >= original, decode fails, or WebP unsupported
 * - Releases bitmap/canvas/objectURL memory immediately in finally blocks
 */

import { DailyMediaSettings, ImageProcessResult } from "../types";
import {
  getMimeTypeForExtension,
  isPotentiallyUnpreviewableImage,
  isWebpBytes,
  shouldPreserveOriginalImage,
} from "../utils/mediaTypes";

export interface ImageEncodeInput {
  bytes: Uint8Array;
  mimeType: string;
  maxEdge: number;
  quality: number; // 0..1
}

export interface ImageEncodeOutput {
  bytes: Uint8Array;
  width: number;
  height: number;
}

export type WebpEncoderFn = (input: ImageEncodeInput) => Promise<ImageEncodeOutput>;

/**
 * Compute target dimensions preserving aspect ratio without upscaling.
 */
export function computeScaledDimensions(
  width: number,
  height: number,
  maxEdge: number
): { width: number; height: number; resized: boolean } {
  if (width <= 0 || height <= 0 || maxEdge <= 0) {
    return { width, height, resized: false };
  }
  const longest = Math.max(width, height);
  if (longest <= maxEdge) {
    return { width, height, resized: false };
  }
  const scale = maxEdge / longest;
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
    resized: true,
  };
}

/**
 * Browser/WebView WebP encoder using Canvas API + createImageBitmap (with Image fallback).
 */
export async function defaultBrowserWebpEncoder(input: ImageEncodeInput): Promise<ImageEncodeOutput> {
  if (typeof document === "undefined" || typeof Blob === "undefined") {
    throw new Error("当前运行环境不支持 Canvas 图像压缩");
  }

  const exactBuf =
    input.bytes.byteOffset === 0 && input.bytes.byteLength === input.bytes.buffer.byteLength
      ? (input.bytes.buffer as ArrayBuffer)
      : (input.bytes.buffer.slice(
          input.bytes.byteOffset,
          input.bytes.byteOffset + input.bytes.byteLength
        ) as ArrayBuffer);

  const blob = new Blob([exactBuf], { type: input.mimeType });
  let bitmap: ImageBitmap | null = null;
  let objectUrl: string | null = null;
  let canvas: HTMLCanvasElement | null = null;

  try {
    let source: CanvasImageSource;
    let srcWidth: number;
    let srcHeight: number;

    if (typeof createImageBitmap === "function") {
      try {
        // `from-image` applies EXIF orientation automatically on Chromium / Android WebView / Electron
        bitmap = await createImageBitmap(blob, { imageOrientation: "from-image" });
      } catch {
        bitmap = await createImageBitmap(blob);
      }
      source = bitmap;
      srcWidth = bitmap.width;
      srcHeight = bitmap.height;
    } else {
      objectUrl = URL.createObjectURL(blob);
      const img = await loadHtmlImage(objectUrl);
      source = img;
      srcWidth = img.naturalWidth || img.width;
      srcHeight = img.naturalHeight || img.height;
    }

    if (srcWidth <= 0 || srcHeight <= 0) {
      throw new Error("解码图片尺寸无效");
    }

    const target = computeScaledDimensions(srcWidth, srcHeight, input.maxEdge);
    canvas = document.createElement("canvas");
    canvas.width = target.width;
    canvas.height = target.height;

    const ctx = canvas.getContext("2d", { alpha: true });
    if (!ctx) {
      throw new Error("无法获取 Canvas 2D 上下文");
    }

    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    // Leave canvas background transparent to preserve alpha channel
    ctx.clearRect(0, 0, target.width, target.height);
    ctx.drawImage(source, 0, 0, target.width, target.height);

    const outBlob = await canvasToWebpBlob(canvas, input.quality);
    if (!outBlob) {
      throw new Error("WebP 编码失败");
    }

    const outBuf = await outBlob.arrayBuffer();
    const outBytes = new Uint8Array(outBuf);

    // Some WebViews silently fall back to PNG if WebP encoding is unsupported
    if (!isWebpBytes(outBytes)) {
      throw new Error("当前环境不支持 WebP 编码，已回退原文件");
    }

    return {
      bytes: outBytes,
      width: target.width,
      height: target.height,
    };
  } finally {
    if (bitmap) {
      try {
        bitmap.close();
      } catch {
        // ignore
      }
    }
    if (objectUrl) {
      try {
        URL.revokeObjectURL(objectUrl);
      } catch {
        // ignore
      }
    }
    if (canvas) {
      canvas.width = 0;
      canvas.height = 0;
    }
  }
}

function loadHtmlImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error("图片解码失败"));
    img.src = src;
  });
}

function canvasToWebpBlob(canvas: HTMLCanvasElement, quality: number): Promise<Blob | null> {
  return new Promise((resolve) => {
    canvas.toBlob((blob) => resolve(blob), "image/webp", quality);
  });
}

export class ImageProcessor {
  private readonly encoder: WebpEncoderFn;

  constructor(encoder: WebpEncoderFn = defaultBrowserWebpEncoder) {
    this.encoder = encoder;
  }

  async processImage(
    rawBytes: Uint8Array,
    originalExt: string,
    settings: DailyMediaSettings
  ): Promise<ImageProcessResult> {
    const cleanExt = originalExt.toLowerCase().replace(/^\./, "") || "bin";
    const originalMime = getMimeTypeForExtension(cleanExt, "application/octet-stream");
    const originalSize = rawBytes.byteLength;

    const fallbackOriginal = (skippedReason?: string, addPreviewWarning = false): ImageProcessResult => ({
      data: rawBytes,
      ext: cleanExt,
      mimeType: originalMime,
      originalSize,
      finalSize: originalSize,
      compressed: false,
      skippedReason,
      previewWarning:
        addPreviewWarning && isPotentiallyUnpreviewableImage(cleanExt)
          ? `${cleanExt.toUpperCase()} 格式本地无法转码，已原样上传，Obsidian 中可能无法直接预览`
          : undefined,
    });

    // 1. User disabled compression
    if (!settings.enableImageCompression) {
      return fallbackOriginal("已关闭图片压缩", true);
    }

    // 2. Animated images (GIF / APNG / Animated WebP) & SVG must preserve original
    const preserveCheck = shouldPreserveOriginalImage(cleanExt, rawBytes);
    if (preserveCheck.preserve) {
      return fallbackOriginal(preserveCheck.reason, false);
    }

    // 3. Skip compression threshold (default 300KB)
    const thresholdBytes = Math.max(0, settings.skipCompressionThresholdKB) * 1024;
    if (originalSize < thresholdBytes) {
      return fallbackOriginal(`小于压缩阈值 (${settings.skipCompressionThresholdKB}KB)`, true);
    }

    // 4. Attempt local Canvas WebP compression
    const quality = Math.min(1, Math.max(0.05, settings.imageQuality / 100));
    const maxEdge = Math.max(64, settings.maxImageEdge || 1920);

    try {
      const encoded = await this.encoder({
        bytes: rawBytes,
        mimeType: originalMime,
        maxEdge,
        quality,
      });

      // Verify encoded bytes are genuine WebP and strictly smaller than original
      if (!isWebpBytes(encoded.bytes) || encoded.bytes.byteLength === 0) {
        return fallbackOriginal("WebP 输出无效，已回退原文件", true);
      }

      if (encoded.bytes.byteLength >= originalSize) {
        return fallbackOriginal("压缩后体积未减小，已上传原文件", true);
      }

      return {
        data: encoded.bytes,
        ext: "webp",
        mimeType: "image/webp",
        originalSize,
        finalSize: encoded.bytes.byteLength,
        compressed: true,
      };
    } catch (err) {
      const reason = err instanceof Error ? err.message : "图片压缩失败";
      return fallbackOriginal(`${reason}，已回退原文件`, true);
    }
  }
}
