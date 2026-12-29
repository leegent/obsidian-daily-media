import { describe, expect, it, vi } from "vitest";
import { computeScaledDimensions, ImageProcessor } from "../src/image/ImageProcessor";
import { DEFAULT_SETTINGS } from "../src/types";
import { isAnimatedPng, isAnimatedWebp, isGifBytes, isWebpBytes } from "../src/utils/mediaTypes";

function makeFakeWebp(size: number, animated = false): Uint8Array {
  const buf = new Uint8Array(Math.max(size, 32));
  // RIFF....WEBP
  buf.set([0x52, 0x49, 0x46, 0x46, 0x00, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50], 0);
  if (animated) {
    // VP8X chunk with animation bit (0x02) set at offset 20
    buf.set([0x56, 0x50, 0x38, 0x58, 0x0a, 0x00, 0x00, 0x00, 0x02], 12);
  } else {
    // VP8  chunk (static)
    buf.set([0x56, 0x50, 0x38, 0x20, 0x04, 0x00, 0x00, 0x00], 12);
  }
  return buf;
}

function makeFakePng(size: number, animated = false): Uint8Array {
  const buf = new Uint8Array(Math.max(size, 64));
  // PNG signature
  buf.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  // IHDR chunk (length 13)
  buf.set([0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52], 8);
  const nextChunkOffset = 8 + 12 + 13; // 33
  if (animated) {
    // acTL chunk before IDAT
    buf.set([0x00, 0x00, 0x00, 0x08, 0x61, 0x63, 0x54, 0x4c], nextChunkOffset);
  } else {
    // IDAT chunk directly
    buf.set([0x00, 0x00, 0x00, 0x04, 0x49, 0x44, 0x41, 0x54], nextChunkOffset);
  }
  return buf;
}

describe("ImageProcessor & animated format detection", () => {
  it("computes aspect-preserving dimensions without upscaling", () => {
    expect(computeScaledDimensions(4000, 3000, 1920)).toEqual({
      width: 1920,
      height: 1440,
      resized: true,
    });
    expect(computeScaledDimensions(3000, 4000, 1920)).toEqual({
      width: 1440,
      height: 1920,
      resized: true,
    });
    expect(computeScaledDimensions(1200, 800, 1920)).toEqual({
      width: 1200,
      height: 800,
      resized: false,
    });
  });

  it("detects animated GIF, APNG, and Animated WebP accurately", () => {
    const gif = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x01, 0x00]);
    expect(isGifBytes(gif)).toBe(true);
    expect(isAnimatedPng(makeFakePng(64, true))).toBe(true);
    expect(isAnimatedPng(makeFakePng(64, false))).toBe(false);
    expect(isAnimatedWebp(makeFakeWebp(64, true))).toBe(true);
    expect(isAnimatedWebp(makeFakeWebp(64, false))).toBe(false);
    expect(isWebpBytes(makeFakeWebp(64, false))).toBe(true);
  });

  it("compresses large static images to WebP when compressed size is smaller", async () => {
    const encoder = vi.fn(async () => ({
      bytes: makeFakeWebp(120_000),
      width: 1920,
      height: 1080,
    }));
    const proc = new ImageProcessor(encoder);
    const largeJpg = new Uint8Array(600_000);

    const res = await proc.processImage(largeJpg, "jpg", DEFAULT_SETTINGS);
    expect(encoder).toHaveBeenCalledTimes(1);
    expect(res.compressed).toBe(true);
    expect(res.ext).toBe("webp");
    expect(res.mimeType).toBe("image/webp");
    expect(res.originalSize).toBe(600_000);
    expect(res.finalSize).toBe(120_000);
  });

  it("skips compression for images smaller than threshold or when compression is disabled", async () => {
    const encoder = vi.fn();
    const proc = new ImageProcessor(encoder);

    const smallJpg = new Uint8Array(200_000); // < 300KB
    const res1 = await proc.processImage(smallJpg, "jpg", DEFAULT_SETTINGS);
    expect(encoder).not.toHaveBeenCalled();
    expect(res1.compressed).toBe(false);
    expect(res1.ext).toBe("jpg");
    expect(res1.mimeType).toBe("image/jpeg");

    const largeJpg = new Uint8Array(500_000);
    const res2 = await proc.processImage(largeJpg, "jpg", {
      ...DEFAULT_SETTINGS,
      enableImageCompression: false,
    });
    expect(encoder).not.toHaveBeenCalled();
    expect(res2.compressed).toBe(false);
    expect(res2.ext).toBe("jpg");
  });

  it("preserves GIF, APNG, Animated WebP, and SVG without calling Canvas encoder", async () => {
    const encoder = vi.fn();
    const proc = new ImageProcessor(encoder);

    const gifBytes = new Uint8Array(500_000);
    gifBytes.set([0x47, 0x49, 0x46, 0x38, 0x39, 0x61], 0);
    const rGif = await proc.processImage(gifBytes, "gif", DEFAULT_SETTINGS);
    expect(rGif.compressed).toBe(false);
    expect(rGif.ext).toBe("gif");

    const rApng = await proc.processImage(makeFakePng(500_000, true), "png", DEFAULT_SETTINGS);
    expect(rApng.compressed).toBe(false);
    expect(rApng.ext).toBe("png");

    const rAwebp = await proc.processImage(makeFakeWebp(500_000, true), "webp", DEFAULT_SETTINGS);
    expect(rAwebp.compressed).toBe(false);
    expect(rAwebp.ext).toBe("webp");

    const svgBytes = new Uint8Array(500_000);
    const rSvg = await proc.processImage(svgBytes, "svg", DEFAULT_SETTINGS);
    expect(rSvg.compressed).toBe(false);
    expect(rSvg.ext).toBe("svg");
    expect(rSvg.mimeType).toBe("image/svg+xml");

    expect(encoder).not.toHaveBeenCalled();
  });

  it("falls back to original if compressed output is larger, invalid non-WebP, or HEIC decode fails", async () => {
    const raw500k = new Uint8Array(500_000);

    // 1. Larger output -> fallback
    const largerProc = new ImageProcessor(async () => ({
      bytes: makeFakeWebp(520_000),
      width: 1920,
      height: 1080,
    }));
    const r1 = await largerProc.processImage(raw500k, "png", DEFAULT_SETTINGS);
    expect(r1.compressed).toBe(false);
    expect(r1.ext).toBe("png");
    expect(r1.mimeType).toBe("image/png");

    // 2. Non-WebP bytes (simulated PNG fallback in old WebView) -> fallback
    const badFormatProc = new ImageProcessor(async () => ({
      bytes: makeFakePng(100_000, false),
      width: 1920,
      height: 1080,
    }));
    const r2 = await badFormatProc.processImage(raw500k, "jpg", DEFAULT_SETTINGS);
    expect(r2.compressed).toBe(false);
    expect(r2.ext).toBe("jpg");

    // 3. HEIC decode failure -> fallback with preview warning
    const failProc = new ImageProcessor(async () => {
      throw new Error("decode failed");
    });
    const r3 = await failProc.processImage(raw500k, "heic", DEFAULT_SETTINGS);
    expect(r3.compressed).toBe(false);
    expect(r3.ext).toBe("heic");
    expect(r3.mimeType).toBe("image/heic");
    expect(r3.previewWarning).toContain("HEIC");
  });
});
