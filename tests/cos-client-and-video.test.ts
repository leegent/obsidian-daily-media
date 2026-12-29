import { describe, expect, it } from "vitest";
import {
  CosClient,
  HttpRequest,
  HttpResponse,
  HttpTransport,
  uint8ArrayDataSource,
} from "../src/cos/CosClient";
import { MediaIndex } from "../src/dedup/MediaIndex";
import { TaskStore } from "../src/tasks/TaskStore";
import { CosConfig, DEFAULT_SETTINGS, PersistedPluginData } from "../src/types";
import { VideoProcessor } from "../src/video/VideoProcessor";

interface MockCosState {
  objects: Map<string, { data: Uint8Array; contentType: string; etag: string }>;
  multiparts: Map<string, { key: string; parts: Map<number, { data: Uint8Array; etag: string }> }>;
  publicReadable: boolean;
  failDeleteOnce?: boolean;
  failNextPartNumber?: number;
  copyCalls: Array<{ source: string; dest: string }>;
}

function createMockCosTransport(state: MockCosState): HttpTransport {
  let uploadCounter = 0;

  return async (req: HttpRequest): Promise<HttpResponse> => {
    const url = new URL(req.url);
    const key = decodeURIComponent(url.pathname.replace(/^\/+/, ""));
    const hasAuth = Boolean(req.headers?.Authorization);

    // Anonymous public-read GET
    if (req.method === "GET" && !hasAuth && !url.searchParams.has("uploadId")) {
      if (!state.publicReadable) {
        return { status: 403, headers: {}, text: "<Error><Code>AccessDenied</Code></Error>", arrayBuffer: new ArrayBuffer(0) };
      }
      const obj = state.objects.get(key);
      if (!obj) {
        return { status: 404, headers: {}, text: "", arrayBuffer: new ArrayBuffer(0) };
      }
      const text = new TextDecoder().decode(obj.data);
      return {
        status: 200,
        headers: { "content-length": String(obj.data.byteLength), etag: obj.etag },
        text,
        arrayBuffer: obj.data.buffer.slice(obj.data.byteOffset, obj.data.byteOffset + obj.data.byteLength) as ArrayBuffer,
      };
    }

    // Multipart Init: POST ?uploads
    if (req.method === "POST" && url.searchParams.has("uploads")) {
      uploadCounter++;
      const uploadId = `uid-${uploadCounter}`;
      state.multiparts.set(uploadId, { key, parts: new Map() });
      return {
        status: 200,
        headers: {},
        text: `<InitiateMultipartUploadResult><UploadId>${uploadId}</UploadId></InitiateMultipartUploadResult>`,
        arrayBuffer: new ArrayBuffer(0),
      };
    }

    // Multipart ListParts: GET ?uploadId=...
    if (req.method === "GET" && url.searchParams.has("uploadId")) {
      const uploadId = url.searchParams.get("uploadId")!;
      const mp = state.multiparts.get(uploadId);
      if (!mp) return { status: 404, headers: {}, text: "", arrayBuffer: new ArrayBuffer(0) };
      const partsXml = Array.from(mp.parts.entries())
        .map(([num, p]) => `<Part><PartNumber>${num}</PartNumber><ETag>${p.etag}</ETag></Part>`)
        .join("");
      return {
        status: 200,
        headers: {},
        text: `<ListPartsResult>${partsXml}</ListPartsResult>`,
        arrayBuffer: new ArrayBuffer(0),
      };
    }

    // Multipart UploadPart: PUT ?partNumber=...&uploadId=...
    if (req.method === "PUT" && url.searchParams.has("partNumber") && url.searchParams.has("uploadId")) {
      const uploadId = url.searchParams.get("uploadId")!;
      const partNumber = Number(url.searchParams.get("partNumber"));
      if (state.failNextPartNumber === partNumber) {
        state.failNextPartNumber = undefined;
        throw new Error("Simulated network drop during part upload");
      }
      const mp = state.multiparts.get(uploadId);
      if (!mp) return { status: 404, headers: {}, text: "", arrayBuffer: new ArrayBuffer(0) };
      const chunk = req.body instanceof ArrayBuffer ? new Uint8Array(req.body) : new Uint8Array(0);
      const etag = `"etag-p${partNumber}-${chunk.byteLength}"`;
      mp.parts.set(partNumber, { data: chunk, etag });
      return { status: 200, headers: { etag }, text: "", arrayBuffer: new ArrayBuffer(0) };
    }

    // Multipart Complete: POST ?uploadId=...
    if (req.method === "POST" && url.searchParams.has("uploadId")) {
      const uploadId = url.searchParams.get("uploadId")!;
      const mp = state.multiparts.get(uploadId);
      if (!mp) return { status: 404, headers: {}, text: "", arrayBuffer: new ArrayBuffer(0) };
      const ordered = Array.from(mp.parts.entries()).sort((a, b) => a[0] - b[0]);
      const total = ordered.reduce((acc, [, p]) => acc + p.data.byteLength, 0);
      const merged = new Uint8Array(total);
      let offset = 0;
      for (const [, p] of ordered) {
        merged.set(p.data, offset);
        offset += p.data.byteLength;
      }
      state.objects.set(mp.key, { data: merged, contentType: "video/mp4", etag: `"merged-${total}"` });
      state.multiparts.delete(uploadId);
      return {
        status: 200,
        headers: {},
        text: `<CompleteMultipartUploadResult><Key>${mp.key}</Key></CompleteMultipartUploadResult>`,
        arrayBuffer: new ArrayBuffer(0),
      };
    }

    // PUT CopyObject
    if (req.method === "PUT" && req.headers?.["x-cos-copy-source"]) {
      state.copyCalls.push({ source: req.headers["x-cos-copy-source"], dest: key });
      return { status: 200, headers: {}, text: "<CopyObjectResult/>", arrayBuffer: new ArrayBuffer(0) };
    }

    // Standard PUT
    if (req.method === "PUT") {
      const data =
        typeof req.body === "string"
          ? new TextEncoder().encode(req.body)
          : req.body instanceof ArrayBuffer
            ? new Uint8Array(req.body)
            : new Uint8Array(0);
      const etag = `"etag-${data.byteLength}"`;
      state.objects.set(key, {
        data,
        contentType: req.headers?.["Content-Type"] ?? "application/octet-stream",
        etag,
      });
      return { status: 200, headers: { etag }, text: "", arrayBuffer: new ArrayBuffer(0) };
    }

    // HEAD
    if (req.method === "HEAD") {
      const obj = state.objects.get(key);
      if (!obj) return { status: 404, headers: {}, text: "", arrayBuffer: new ArrayBuffer(0) };
      return {
        status: 200,
        headers: {
          "content-length": String(obj.data.byteLength),
          "content-type": obj.contentType,
          etag: obj.etag,
        },
        text: "",
        arrayBuffer: new ArrayBuffer(0),
      };
    }

    // Authenticated GET
    if (req.method === "GET") {
      const obj = state.objects.get(key);
      if (!obj) return { status: 404, headers: {}, text: "", arrayBuffer: new ArrayBuffer(0) };
      return {
        status: 200,
        headers: { "content-length": String(obj.data.byteLength), etag: obj.etag },
        text: new TextDecoder().decode(obj.data),
        arrayBuffer: obj.data.buffer.slice(obj.data.byteOffset, obj.data.byteOffset + obj.data.byteLength) as ArrayBuffer,
      };
    }

    // DELETE
    if (req.method === "DELETE") {
      if (state.failDeleteOnce) {
        state.failDeleteOnce = false;
        return { status: 500, headers: {}, text: "<Error><Code>InternalError</Code></Error>", arrayBuffer: new ArrayBuffer(0) };
      }
      state.objects.delete(key);
      return { status: 204, headers: {}, text: "", arrayBuffer: new ArrayBuffer(0) };
    }

    return { status: 400, headers: {}, text: "", arrayBuffer: new ArrayBuffer(0) };
  };
}

function createMemoryStore(): { store: TaskStore; getSaved: () => PersistedPluginData | null } {
  let saved: PersistedPluginData | null = null;
  const store = new TaskStore({
    load: async () => saved,
    save: async (d) => {
      saved = JSON.parse(JSON.stringify(d));
    },
  });
  return { store, getSaved: () => saved };
}

const TEST_CONFIG: CosConfig = {
  secretId: "AKIDtest",
  secretKey: "SKtest",
  bucket: "daily-1250000000",
  region: "ap-shanghai",
  pathPrefix: "obsidian",
};

describe("CosClient (resumable multipart upload & connection test)", () => {
  it("resumes interrupted multipart upload from persisted checkpoint without re-uploading finished parts", async () => {
    const state: MockCosState = {
      objects: new Map(),
      multiparts: new Map(),
      publicReadable: true,
      failNextPartNumber: 2,
      copyCalls: [],
    };
    const client = new CosClient(TEST_CONFIG, createMockCosTransport(state));
    const { store } = createMemoryStore();
    await store.load();

    // 2.5MB file with 1MB partSize & 1MB threshold -> 3 parts
    const data = new Uint8Array(2.5 * 1024 * 1024);
    for (let i = 0; i < data.length; i += 1024) data[i] = i & 0xff;
    const hash = "videohash123";
    const key = "obsidian/temp/2026/12/videohash123.mov";

    // Attempt 1: fails on part 2, checkpoint should record part 1
    await expect(
      client.uploadDataSource(key, uint8ArrayDataSource(data), "video/quicktime", {
        hash,
        thresholdBytes: 1024 * 1024,
        partSizeBytes: 1024 * 1024,
        onCheckpointUpdate: (cp) => store.saveMultipartCheckpoint(cp),
        onCheckpointClear: (h) => store.clearMultipartCheckpoint(h),
      })
    ).rejects.toThrow();

    const cp = store.getMultipartCheckpoint(hash);
    expect(cp).toBeDefined();
    expect(Object.keys(cp!.parts)).toEqual(["1"]);

    // Attempt 2: resumes with checkpoint, uploads only parts 2 & 3, completes & clears checkpoint
    const progressPoints: number[] = [];
    await client.uploadDataSource(key, uint8ArrayDataSource(data), "video/quicktime", {
      hash,
      thresholdBytes: 1024 * 1024,
      partSizeBytes: 1024 * 1024,
      checkpoint: cp,
      onCheckpointUpdate: (c) => store.saveMultipartCheckpoint(c),
      onCheckpointClear: (h) => store.clearMultipartCheckpoint(h),
      onProgress: (uploaded) => progressPoints.push(uploaded),
    });

    // First resumed progress starts already at 1MB (part 1 skipped!)
    expect(progressPoints[0]).toBe(1024 * 1024);
    expect(progressPoints[progressPoints.length - 1]).toBe(data.byteLength);
    expect(store.getMultipartCheckpoint(hash)).toBeUndefined();
    expect(state.objects.get(key)?.data.byteLength).toBe(data.byteLength);
  });

  it("validates credentials, public-read access, and cleans up temp file during testConnection", async () => {
    const state: MockCosState = { objects: new Map(), multiparts: new Map(), publicReadable: true, copyCalls: [] };
    const client = new CosClient(TEST_CONFIG, createMockCosTransport(state));

    const okRes = await client.testConnection();
    expect(okRes.ok).toBe(true);
    expect(state.objects.size).toBe(0); // Temporary test file cleaned up

    // Private bucket fails public-read check AND still cleans up temp file
    state.publicReadable = false;
    const privRes = await client.testConnection();
    expect(privRes.ok).toBe(false);
    expect(privRes.message).toContain("公有读私有写");
    expect(state.objects.size).toBe(0);
  });
});

describe("VideoProcessor cloud transcode lifecycle", () => {
  it("uploads to temp, returns final video & poster immediately, verifies output, retries temp cleanup, and supports resubmission on failure", async () => {
    const state: MockCosState = {
      objects: new Map(),
      multiparts: new Map(),
      publicReadable: true,
      failDeleteOnce: true,
      copyCalls: [],
    };
    const client = new CosClient(TEST_CONFIG, createMockCosTransport(state));
    const { store } = createMemoryStore();
    await store.load();
    const index = new MediaIndex(store);
    const vp = new VideoProcessor(store, index, {
      transcodeTimeoutMs: 60_000,
      posterGracePeriodMs: 10_000,
    });

    const uploadTime = new Date("2026-12-15T10:00:00Z");
    const rawVideo = new Uint8Array(4096);
    const entry = await vp.processAndUploadVideo({
      hash: "vidabc",
      originalExt: "mov",
      originalName: "trip.mov",
      notePath: "Daily/2026-12-15.md",
      source: uint8ArrayDataSource(rawVideo),
      settings: DEFAULT_SETTINGS,
      cosClient: client,
      now: uploadTime,
    });

    expect(entry.status).toBe("transcoding");
    expect(entry.tempKey).toBe("obsidian/temp/2026/12/vidabc.mov");
    expect(entry.objectKey).toBe("obsidian/videos/2026/12/vidabc.mp4");
    expect(entry.posterKey).toBe("obsidian/posters/2026/12/vidabc.webp");
    expect(state.objects.has("obsidian/temp/2026/12/vidabc.mov")).toBe(true);

    // Before CI finishes: check keeps temp file intact
    const c1 = await vp.checkPendingTasks(client, "obsidian", uploadTime.getTime() + 5_000);
    expect(c1.stillPending).toBe(1);
    expect(state.objects.has("obsidian/temp/2026/12/vidabc.mov")).toBe(true);

    // Simulate Tencent Cloud CI finishing transcode + snapshot
    state.objects.set("obsidian/videos/2026/12/vidabc.mp4", {
      data: new Uint8Array(1024),
      contentType: "video/mp4",
      etag: '"mp4"',
    });
    state.objects.set("obsidian/posters/2026/12/vidabc.webp", {
      data: new Uint8Array(256),
      contentType: "image/webp",
      etag: '"webp"',
    });

    // First cleanup fails (failDeleteOnce=true) -> task marked transcoded, tempCleaned=false
    const c2 = await vp.checkPendingTasks(client, "obsidian", uploadTime.getTime() + 15_000);
    expect(c2.completed).toBe(1);
    expect(c2.tempCleaned).toBe(0);
    expect(store.getTranscodeTask("vidabc")?.status).toBe("transcoded");
    expect(store.getTranscodeTask("vidabc")?.tempCleaned).toBe(false);
    expect(store.getIndexEntry("vidabc")?.finalSize).toBe(1024);

    // Second check retries DELETE tempKey and succeeds!
    const c3 = await vp.checkPendingTasks(client, "obsidian", uploadTime.getTime() + 20_000);
    expect(c3.tempCleaned).toBe(1);
    expect(store.getTranscodeTask("vidabc")?.tempCleaned).toBe(true);
    expect(state.objects.has("obsidian/temp/2026/12/vidabc.mov")).toBe(false);

    // Now test transcode failure + cloud temp preservation + CopyObject resubmit
    const t2 = new Date("2026-12-16T10:00:00Z");
    await vp.processAndUploadVideo({
      hash: "vidfail",
      originalExt: "mp4",
      originalName: "stuck.mp4",
      notePath: "Daily/2026-12-16.md",
      source: uint8ArrayDataSource(rawVideo),
      settings: DEFAULT_SETTINGS,
      cosClient: client,
      now: t2,
    });

    // Exceed timeout -> transcode_failed, temp file MUST stay preserved on COS!
    const cFail = await vp.checkPendingTasks(client, "obsidian", t2.getTime() + 120_000);
    expect(cFail.failed).toBe(1);
    expect(store.getTranscodeTask("vidfail")?.status).toBe("transcode_failed");
    expect(state.objects.has("obsidian/temp/2026/12/vidfail.mp4")).toBe(true);

    // Resubmit via COS CopyObject
    const resubmitted = await vp.resubmitFailedTask("vidfail", client, "obsidian");
    expect(resubmitted).toBe(true);
    expect(state.copyCalls).toHaveLength(1);
    expect(state.copyCalls[0].dest).toBe("obsidian/temp/2026/12/vidfail.mp4");
    expect(store.getTranscodeTask("vidfail")?.status).toBe("transcoding");
    expect(store.getTranscodeTask("vidfail")?.retryCount).toBe(1);
  });

  it("uploads directly to videos/ when cloud transcode is disabled, and omits poster when poster disabled", async () => {
    const state: MockCosState = { objects: new Map(), multiparts: new Map(), publicReadable: true, copyCalls: [] };
    const client = new CosClient(TEST_CONFIG, createMockCosTransport(state));
    const { store } = createMemoryStore();
    await store.load();
    const vp = new VideoProcessor(store, new MediaIndex(store));

    const direct = await vp.processAndUploadVideo({
      hash: "directvid",
      originalExt: "mp4",
      originalName: "raw.mp4",
      notePath: "n.md",
      source: uint8ArrayDataSource(new Uint8Array(1000)),
      settings: { ...DEFAULT_SETTINGS, enableCloudTranscode: false },
      cosClient: client,
      now: new Date("2026-12-20T00:00:00Z"),
    });
    expect(direct.status).toBe("uploaded");
    expect(direct.objectKey).toBe("obsidian/videos/2026/12/directvid.mp4");
    expect(direct.tempKey).toBeUndefined();
    expect(direct.posterKey).toBeUndefined();
    expect(store.getAllTranscodeTasks()).toHaveLength(0);

    const noPoster = await vp.processAndUploadVideo({
      hash: "nopostervid",
      originalExt: "mov",
      originalName: "np.mov",
      notePath: "n.md",
      source: uint8ArrayDataSource(new Uint8Array(1000)),
      settings: { ...DEFAULT_SETTINGS, enableCloudTranscode: true, autoGeneratePoster: false },
      cosClient: client,
      now: new Date("2026-12-20T00:00:00Z"),
    });
    expect(noPoster.status).toBe("transcoding");
    expect(noPoster.posterKey).toBeUndefined();
  });
});
