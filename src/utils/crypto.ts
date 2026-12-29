/**
 * Pure TypeScript + Web Crypto cryptographic utilities.
 * Zero Node.js dependencies — works identically on Obsidian Desktop, Android Mobile, and Node test runners.
 *
 * Provides:
 * - Streaming/chunked SHA-256 (avoids loading large videos fully into RAM for hashing)
 * - SHA-1 & HMAC-SHA1 (for Tencent Cloud COS XML API v5 signing)
 */

const HEX_CHARS = "0123456789abcdef";

export function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i];
    out += HEX_CHARS[(b >>> 4) & 0x0f] + HEX_CHARS[b & 0x0f];
  }
  return out;
}

export function utf8ToBytes(str: string): Uint8Array {
  return new TextEncoder().encode(str);
}

// ============================================================================
// SHA-256 (FIPS 180-4) — Incremental / Streaming
// ============================================================================

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

export class Sha256Hasher {
  private h0 = 0x6a09e667;
  private h1 = 0xbb67ae85;
  private h2 = 0x3c6ef372;
  private h3 = 0xa54ff53a;
  private h4 = 0x510e527f;
  private h5 = 0x9b05688c;
  private h6 = 0x1f83d9ab;
  private h7 = 0x5be0cd19;

  private readonly block = new Uint8Array(64);
  private blockLen = 0;
  private totalBytes = 0;
  private readonly w = new Uint32Array(64);
  private finalized = false;

  update(data: Uint8Array): this {
    if (this.finalized) {
      throw new Error("Sha256Hasher already finalized");
    }
    let offset = 0;
    const len = data.length;
    this.totalBytes += len;

    if (this.blockLen > 0) {
      const needed = 64 - this.blockLen;
      if (len < needed) {
        this.block.set(data, this.blockLen);
        this.blockLen += len;
        return this;
      }
      this.block.set(data.subarray(0, needed), this.blockLen);
      this.compress(this.block, 0);
      this.blockLen = 0;
      offset = needed;
    }

    while (offset + 64 <= len) {
      this.compress(data, offset);
      offset += 64;
    }

    if (offset < len) {
      this.block.set(data.subarray(offset), 0);
      this.blockLen = len - offset;
    }
    return this;
  }

  private compress(buf: Uint8Array, offset: number): void {
    const w = this.w;
    for (let i = 0; i < 16; i++) {
      const j = offset + i * 4;
      w[i] = ((buf[j] << 24) | (buf[j + 1] << 16) | (buf[j + 2] << 8) | buf[j + 3]) >>> 0;
    }
    for (let i = 16; i < 64; i++) {
      const w15 = w[i - 15];
      const w2 = w[i - 2];
      const s0 = ((w15 >>> 7) | (w15 << 25)) ^ ((w15 >>> 18) | (w15 << 14)) ^ (w15 >>> 3);
      const s1 = ((w2 >>> 17) | (w2 << 15)) ^ ((w2 >>> 19) | (w2 << 13)) ^ (w2 >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }

    let a = this.h0;
    let b = this.h1;
    let c = this.h2;
    let d = this.h3;
    let e = this.h4;
    let f = this.h5;
    let g = this.h6;
    let h = this.h7;

    for (let i = 0; i < 64; i++) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    this.h0 = (this.h0 + a) >>> 0;
    this.h1 = (this.h1 + b) >>> 0;
    this.h2 = (this.h2 + c) >>> 0;
    this.h3 = (this.h3 + d) >>> 0;
    this.h4 = (this.h4 + e) >>> 0;
    this.h5 = (this.h5 + f) >>> 0;
    this.h6 = (this.h6 + g) >>> 0;
    this.h7 = (this.h7 + h) >>> 0;
  }

  digest(): Uint8Array {
    if (!this.finalized) {
      this.finalized = true;
      const totalBits = this.totalBytes * 8;
      const padBlock = new Uint8Array(this.blockLen < 56 ? 64 : 128);
      padBlock.set(this.block.subarray(0, this.blockLen), 0);
      padBlock[this.blockLen] = 0x80;

      const high = Math.floor(totalBits / 0x100000000);
      const low = totalBits >>> 0;
      const lenPos = padBlock.length - 8;
      padBlock[lenPos] = (high >>> 24) & 0xff;
      padBlock[lenPos + 1] = (high >>> 16) & 0xff;
      padBlock[lenPos + 2] = (high >>> 8) & 0xff;
      padBlock[lenPos + 3] = high & 0xff;
      padBlock[lenPos + 4] = (low >>> 24) & 0xff;
      padBlock[lenPos + 5] = (low >>> 16) & 0xff;
      padBlock[lenPos + 6] = (low >>> 8) & 0xff;
      padBlock[lenPos + 7] = low & 0xff;

      this.compress(padBlock, 0);
      if (padBlock.length === 128) {
        this.compress(padBlock, 64);
      }
    }

    const out = new Uint8Array(32);
    const view = new DataView(out.buffer);
    view.setUint32(0, this.h0, false);
    view.setUint32(4, this.h1, false);
    view.setUint32(8, this.h2, false);
    view.setUint32(12, this.h3, false);
    view.setUint32(16, this.h4, false);
    view.setUint32(20, this.h5, false);
    view.setUint32(24, this.h6, false);
    view.setUint32(28, this.h7, false);
    return out;
  }

  digestHex(): string {
    return bytesToHex(this.digest());
  }
}

/**
 * Compute SHA-256 hex digest using Web Crypto API when available, with pure-JS fallback.
 */
export async function sha256Hex(data: Uint8Array | ArrayBuffer): Promise<string> {
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
  if (typeof globalThis.crypto !== "undefined" && globalThis.crypto.subtle) {
    try {
      const digest = await globalThis.crypto.subtle.digest(
        "SHA-256",
        bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer
      );
      return bytesToHex(new Uint8Array(digest));
    } catch {
      // Fallback to pure JS implementation
    }
  }
  return new Sha256Hasher().update(bytes).digestHex();
}

/**
 * Compute SHA-256 hex digest incrementally from a Blob/File in fixed-size slices.
 * Keeps peak memory bounded for large videos on mobile.
 */
export async function sha256BlobHex(blob: Blob, chunkSize = 2 * 1024 * 1024): Promise<string> {
  const hasher = new Sha256Hasher();
  let offset = 0;
  while (offset < blob.size) {
    const end = Math.min(offset + chunkSize, blob.size);
    const chunkBuf = await blob.slice(offset, end).arrayBuffer();
    hasher.update(new Uint8Array(chunkBuf));
    offset = end;
  }
  return hasher.digestHex();
}

// ============================================================================
// SHA-1 & HMAC-SHA1 (FIPS 180-4 / RFC 2104) — For Tencent Cloud COS v5 Signing
// ============================================================================

export function sha1Bytes(input: Uint8Array): Uint8Array {
  let h0 = 0x67452301;
  let h1 = 0xefcdab89;
  let h2 = 0x98badcfe;
  let h3 = 0x10325476;
  let h4 = 0xc3d2e1f0;

  const msgLen = input.length;
  const bitLen = msgLen * 8;
  const totalLen = Math.ceil((msgLen + 9) / 64) * 64;
  const padded = new Uint8Array(totalLen);
  padded.set(input, 0);
  padded[msgLen] = 0x80;

  const high = Math.floor(bitLen / 0x100000000);
  const low = bitLen >>> 0;
  padded[totalLen - 8] = (high >>> 24) & 0xff;
  padded[totalLen - 7] = (high >>> 16) & 0xff;
  padded[totalLen - 6] = (high >>> 8) & 0xff;
  padded[totalLen - 5] = high & 0xff;
  padded[totalLen - 4] = (low >>> 24) & 0xff;
  padded[totalLen - 3] = (low >>> 16) & 0xff;
  padded[totalLen - 2] = (low >>> 8) & 0xff;
  padded[totalLen - 1] = low & 0xff;

  const w = new Uint32Array(80);
  for (let offset = 0; offset < totalLen; offset += 64) {
    for (let i = 0; i < 16; i++) {
      const j = offset + i * 4;
      w[i] = ((padded[j] << 24) | (padded[j + 1] << 16) | (padded[j + 2] << 8) | padded[j + 3]) >>> 0;
    }
    for (let i = 16; i < 80; i++) {
      const n = w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16];
      w[i] = ((n << 1) | (n >>> 31)) >>> 0;
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;

    for (let i = 0; i < 80; i++) {
      let f: number;
      let k: number;
      if (i < 20) {
        f = (b & c) | (~b & d);
        k = 0x5a827999;
      } else if (i < 40) {
        f = b ^ c ^ d;
        k = 0x6ed9eba1;
      } else if (i < 60) {
        f = (b & c) | (b & d) | (c & d);
        k = 0x8f1bbcdc;
      } else {
        f = b ^ c ^ d;
        k = 0xca62c1d6;
      }
      const temp = ((((a << 5) | (a >>> 27)) >>> 0) + f + e + k + w[i]) >>> 0;
      e = d;
      d = c;
      c = ((b << 30) | (b >>> 2)) >>> 0;
      b = a;
      a = temp;
    }

    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
  }

  const out = new Uint8Array(20);
  const view = new DataView(out.buffer);
  view.setUint32(0, h0, false);
  view.setUint32(4, h1, false);
  view.setUint32(8, h2, false);
  view.setUint32(12, h3, false);
  view.setUint32(16, h4, false);
  return out;
}

export function sha1Hex(text: string): string {
  return bytesToHex(sha1Bytes(utf8ToBytes(text)));
}

export function hmacSha1Hex(keyStr: string, messageStr: string): string {
  const blockSize = 64;
  let keyBytes = utf8ToBytes(keyStr);
  if (keyBytes.length > blockSize) {
    keyBytes = sha1Bytes(keyBytes);
  }
  const paddedKey = new Uint8Array(blockSize);
  paddedKey.set(keyBytes, 0);

  const oKeyPad = new Uint8Array(blockSize);
  const iKeyPad = new Uint8Array(blockSize);
  for (let i = 0; i < blockSize; i++) {
    oKeyPad[i] = paddedKey[i] ^ 0x5c;
    iKeyPad[i] = paddedKey[i] ^ 0x36;
  }

  const msgBytes = utf8ToBytes(messageStr);
  const innerInput = new Uint8Array(blockSize + msgBytes.length);
  innerInput.set(iKeyPad, 0);
  innerInput.set(msgBytes, blockSize);
  const innerHash = sha1Bytes(innerInput);

  const outerInput = new Uint8Array(blockSize + innerHash.length);
  outerInput.set(oKeyPad, 0);
  outerInput.set(innerHash, blockSize);
  return bytesToHex(sha1Bytes(outerInput));
}
