import { createHash, createHmac } from "crypto";
import { describe, expect, it } from "vitest";
import { buildCosAuthorization } from "../src/cos/CosSigner";
import { hmacSha1Hex, sha1Hex, Sha256Hasher, sha256Hex, utf8ToBytes } from "../src/utils/crypto";

describe("Crypto utilities (SHA-256, SHA-1, HMAC-SHA1)", () => {
  it("matches Node.js SHA-256 across empty, short, boundary, and multi-chunk inputs", async () => {
    const vectors = [
      "",
      "abc",
      "a".repeat(55),
      "a".repeat(56),
      "a".repeat(64),
      "a".repeat(128),
      "你好，Obsidian Daily Media! 🚀 ".repeat(50),
    ];

    for (const v of vectors) {
      const bytes = utf8ToBytes(v);
      const expected = createHash("sha256").update(bytes).digest("hex");

      expect(new Sha256Hasher().update(bytes).digestHex()).toBe(expected);
      expect(await sha256Hex(bytes)).toBe(expected);
    }

    // Incremental chunked streaming parity
    const big = new Uint8Array(100_000);
    for (let i = 0; i < big.length; i++) big[i] = (i * 31 + 7) & 0xff;
    const expectedBig = createHash("sha256").update(big).digest("hex");

    const hasher = new Sha256Hasher();
    for (let offset = 0; offset < big.length; offset += 137) {
      hasher.update(big.subarray(offset, Math.min(offset + 137, big.length)));
    }
    expect(hasher.digestHex()).toBe(expectedBig);
  });

  it("matches Node.js SHA-1 and HMAC-SHA1 exactly", () => {
    const samples = ["", "hello world", "sha1\n1557902800;1557910000\nabc\n", "x".repeat(200)];
    for (const s of samples) {
      expect(sha1Hex(s)).toBe(createHash("sha1").update(s).digest("hex"));
      expect(hmacSha1Hex("secret-key-123", s)).toBe(
        createHmac("sha1", "secret-key-123").update(s).digest("hex")
      );
      // Long key (> 64 bytes) exercises key hashing branch in RFC 2104
      const longKey = "K".repeat(100);
      expect(hmacSha1Hex(longKey, s)).toBe(
        createHmac("sha1", longKey).update(s).digest("hex")
      );
    }
  });
});

describe("Tencent Cloud COS XML API v5 Signer", () => {
  it("generates exact COS v5 Authorization header matching specification", () => {
    const secretId = "AKIDTestSecretId";
    const secretKey = "TestSecretKey123456";
    const nowSec = 1700000000;
    const auth = buildCosAuthorization({
      secretId,
      secretKey,
      method: "PUT",
      pathname: "/obsidian/images/2026/12/abc123.webp",
      query: { partNumber: "2", uploadId: "up-123" },
      headers: {
        Host: "mybucket-1250000000.cos.ap-shanghai.myqcloud.com",
        "Content-Type": "image/webp",
        "x-cos-meta-custom": "hello world",
      },
      nowSec,
      expiresSec: 600,
    });

    const keyTime = `${nowSec - 60};${nowSec + 600}`;
    const expectedSignKey = createHmac("sha1", secretKey).update(keyTime).digest("hex");
    const expectedHttpString =
      [
        "put",
        "/obsidian/images/2026/12/abc123.webp",
        "partnumber=2&uploadid=up-123",
        "content-type=image%2Fwebp&host=mybucket-1250000000.cos.ap-shanghai.myqcloud.com&x-cos-meta-custom=hello%20world",
        "",
      ].join("\n");
    const expectedStringToSign = [
      "sha1",
      keyTime,
      createHash("sha1").update(expectedHttpString).digest("hex"),
      "",
    ].join("\n");
    const expectedSig = createHmac("sha1", expectedSignKey)
      .update(expectedStringToSign)
      .digest("hex");

    expect(auth).toContain(`q-sign-algorithm=sha1`);
    expect(auth).toContain(`q-ak=${secretId}`);
    expect(auth).toContain(`q-sign-time=${keyTime}`);
    expect(auth).toContain(`q-key-time=${keyTime}`);
    expect(auth).toContain(`q-header-list=content-type;host;x-cos-meta-custom`);
    expect(auth).toContain(`q-url-param-list=partnumber;uploadid`);
    expect(auth).toContain(`q-signature=${expectedSig}`);
  });
});
