import { App, TFile } from "obsidian";
import { describe, expect, it } from "vitest";
import { AttachmentCleaner } from "../src/cleanup/AttachmentCleaner";
import { CosClient, HttpRequest, HttpResponse, HttpTransport } from "../src/cos/CosClient";
import { MediaIndex } from "../src/dedup/MediaIndex";
import { ImageProcessor } from "../src/image/ImageProcessor";
import { NoteUpdater } from "../src/note/NoteUpdater";
import { CredentialStore } from "../src/settings/CredentialStore";
import { SyncEngine } from "../src/tasks/SyncEngine";
import { TaskStore } from "../src/tasks/TaskStore";
import { CosConfig, DEFAULT_SETTINGS, PersistedPluginData } from "../src/types";
import { FeedbackManager, formatProgressMessage, formatSummaryMessage } from "../src/ui/FeedbackManager";
import { sha256Hex } from "../src/utils/crypto";
import { VideoProcessor } from "../src/video/VideoProcessor";

function createInMemoryCos(objects: Map<string, Uint8Array>): HttpTransport {
  return async (req: HttpRequest): Promise<HttpResponse> => {
    const url = new URL(req.url);
    const key = decodeURIComponent(url.pathname.replace(/^\/+/, ""));
    if (req.method === "PUT") {
      const data =
        typeof req.body === "string"
          ? new TextEncoder().encode(req.body)
          : req.body instanceof ArrayBuffer
            ? new Uint8Array(req.body)
            : new Uint8Array(0);
      objects.set(key, data);
      return { status: 200, headers: { etag: `"e-${data.byteLength}"` }, text: "", arrayBuffer: new ArrayBuffer(0) };
    }
    if (req.method === "HEAD") {
      const data = objects.get(key);
      if (!data) return { status: 404, headers: {}, text: "", arrayBuffer: new ArrayBuffer(0) };
      return { status: 200, headers: { "content-length": String(data.byteLength) }, text: "", arrayBuffer: new ArrayBuffer(0) };
    }
    if (req.method === "GET") {
      const data = objects.get(key);
      if (!data) return { status: 404, headers: {}, text: "", arrayBuffer: new ArrayBuffer(0) };
      return {
        status: 200,
        headers: { "content-length": String(data.byteLength) },
        text: new TextDecoder().decode(data),
        arrayBuffer: data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer,
      };
    }
    if (req.method === "DELETE") {
      objects.delete(key);
      return { status: 204, headers: {}, text: "", arrayBuffer: new ArrayBuffer(0) };
    }
    return { status: 400, headers: {}, text: "", arrayBuffer: new ArrayBuffer(0) };
  };
}

function makeTFile(filePath: string, size = 0): TFile {
  const file = new TFile();
  const idx = filePath.lastIndexOf("/");
  const name = idx >= 0 ? filePath.slice(idx + 1) : filePath;
  const dot = name.lastIndexOf(".");
  file.path = filePath;
  file.name = name;
  file.extension = dot > 0 ? name.slice(dot + 1) : "";
  file.basename = dot > 0 ? name.slice(0, dot) : name;
  file.stat = { ctime: Date.now(), mtime: Date.now(), size };
  return file;
}

function createFakeVaultApp(initialNotes: Record<string, string>, initialBinaries: Record<string, Uint8Array>) {
  const notes = new Map<string, string>(Object.entries(initialNotes));
  const binaries = new Map<string, Uint8Array>(Object.entries(initialBinaries));
  const trashed: string[] = [];
  const files = new Map<string, TFile>();

  for (const [p, content] of notes.entries()) {
    files.set(p, makeTFile(p, content.length));
  }
  for (const [p, bytes] of binaries.entries()) {
    files.set(p, makeTFile(p, bytes.byteLength));
  }

  // Dynamic resolvedLinks computed from current notes
  const computeResolvedLinks = (): Record<string, Record<string, number>> => {
    const out: Record<string, Record<string, number>> = {};
    for (const [notePath, content] of notes.entries()) {
      const counts: Record<string, number> = {};
      for (const binPath of binaries.keys()) {
        const base = binPath.split("/").pop()!;
        if (
          content.includes(`![[${binPath}]]`) ||
          content.includes(`![[${binPath}|`) ||
          content.includes(`![[${base}]]`) ||
          content.includes(`![[${base}|`) ||
          content.includes(`(${binPath})`)
        ) {
          counts[binPath] = (counts[binPath] ?? 0) + 1;
        }
      }
      out[notePath] = counts;
    }
    return out;
  };

  const app = {
    vault: {
      getAbstractFileByPath(p: string) {
        return files.get(p) ?? null;
      },
      getMarkdownFiles() {
        return Array.from(files.values()).filter((f) => f.extension === "md");
      },
      async read(file: TFile) {
        const c = notes.get(file.path);
        if (c === undefined) throw new Error(`Missing note: ${file.path}`);
        return c;
      },
      async cachedRead(file: TFile) {
        return notes.get(file.path) ?? "";
      },
      async readBinary(file: TFile) {
        const b = binaries.get(file.path);
        if (!b) throw new Error(`Missing binary: ${file.path}`);
        return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
      },
      async process(file: TFile, fn: (data: string) => string) {
        const cur = notes.get(file.path) ?? "";
        const next = fn(cur);
        notes.set(file.path, next);
        return next;
      },
      async trash(file: TFile) {
        trashed.push(file.path);
        binaries.delete(file.path);
        files.delete(file.path);
      },
      adapter: {
        getResourcePath(p: string) {
          return `app://local/${p}`;
        },
      },
    },
    fileManager: {
      async trashFile(file: TFile) {
        trashed.push(file.path);
        binaries.delete(file.path);
        files.delete(file.path);
      },
    },
    metadataCache: {
      get resolvedLinks() {
        return computeResolvedLinks();
      },
      unresolvedLinks: {},
      getFirstLinkpathDest(linkpath: string) {
        if (files.has(linkpath)) return files.get(linkpath)!;
        for (const [p, f] of files.entries()) {
          if (p.endsWith(`/${linkpath}`) || p === linkpath) return f;
        }
        return null;
      },
    },
  } as unknown as App;

  return { app, notes, binaries, trashed, files };
}

describe("Cross-device deduplication, credential isolation & safe attachment cleanup", () => {
  it("reuses previously uploaded media across devices and across months via O(1) cloud index", async () => {
    const cosObjects = new Map<string, Uint8Array>();
    const cfg: CosConfig = {
      secretId: "id",
      secretKey: "key",
      bucket: "b-125",
      region: "ap-shanghai",
      pathPrefix: "obsidian",
    };
    const client = new CosClient(cfg, createInMemoryCos(cosObjects));

    // Device A uploads in Nov 2026
    const storeA = new TaskStore({ load: async () => null, save: async () => {} });
    await storeA.load();
    const indexA = new MediaIndex(storeA);
    const bytes = new Uint8Array([1, 2, 3, 4, 5, 6]);
    const hash = await sha256Hex(bytes);

    await client.putObject(`obsidian/images/2026/11/${hash}.webp`, bytes, "image/webp");
    await indexA.recordEntry(
      {
        hash,
        originalType: "image/jpeg",
        originalExt: "jpg",
        originalSize: 1000,
        finalSize: 300,
        category: "image",
        objectKey: `obsidian/images/2026/11/${hash}.webp`,
        uploadedAt: "2026-11-20T00:00:00.000Z",
        status: "uploaded",
        finalMimeType: "image/webp",
      },
      client,
      "obsidian"
    );

    // Device B starts with empty local index in Dec 2026 -> resolves 2026/11 key via O(1) cloud index!
    const storeB = new TaskStore({ load: async () => null, save: async () => {} });
    await storeB.load();
    const indexB = new MediaIndex(storeB);

    const found = await indexB.lookupReusable(hash, client, "obsidian");
    expect(found).not.toBeNull();
    expect(found!.objectKey).toBe(`obsidian/images/2026/11/${hash}.webp`);
    expect(storeB.getIndexEntry(hash)?.objectKey).toBe(`obsidian/images/2026/11/${hash}.webp`);

    // If cloud object is later deleted manually, lookup detects 404 and does NOT return stale URL
    cosObjects.delete(`obsidian/images/2026/11/${hash}.webp`);
    const afterDelete = await indexB.lookupReusable(hash, client, "obsidian");
    expect(afterDelete).toBeNull();
  });

  it("keeps SecretId and SecretKey strictly isolated from persisted data.json", async () => {
    let savedJson = "";
    const store = new TaskStore({
      load: async () => null,
      save: async (d: PersistedPluginData) => {
        savedJson = JSON.stringify(d);
      },
    });
    await store.load();

    const secretMap = new Map<string, string>();
    const creds = new CredentialStore({
      get: (k) => secretMap.get(k) ?? null,
      set: (k, v) => secretMap.set(k, v),
    });

    creds.setCredentials({ secretId: "AKID_SUPER_SECRET", secretKey: "KEY_SUPER_SECRET" });
    await store.updateSettings({ bucket: "my-bucket-125", region: "ap-shanghai" });

    expect(savedJson).toContain("my-bucket-125");
    expect(savedJson).not.toContain("AKID_SUPER_SECRET");
    expect(savedJson).not.toContain("KEY_SUPER_SECRET");
    expect(creds.getCredentials()).toEqual({
      secretId: "AKID_SUPER_SECRET",
      secretKey: "KEY_SUPER_SECRET",
    });
  });

  it("Scenario 7 & 9 end-to-end: preserves shared attachment until last note syncs, reuses remote URL, and skips legacy COS links", async () => {
    const cosObjects = new Map<string, Uint8Array>();
    const transport = createInMemoryCos(cosObjects);
    const sharedPhoto = new Uint8Array(400_000).fill(0x2a);
    const legacyUrl = "https://b-125.cos.ap-shanghai.myqcloud.com/obsidian/2025/01/old_imgur_photo.png";

    const { app, notes, trashed, files } = createFakeVaultApp(
      {
        "Daily/A.md": `历史图片：![](${legacyUrl})\n新增图片：![[attachments/shared.jpg]]\n缺失图片：![[attachments/missing.jpg]]`,
        "Work/B.md": `工作笔记引用同一张图：![[attachments/shared.jpg|500]]`,
      },
      {
        "attachments/shared.jpg": sharedPhoto,
      }
    );

    const store = new TaskStore({ load: async () => null, save: async () => {} });
    await store.load();
    await store.updateSettings({ ...DEFAULT_SETTINGS, bucket: "b-125", region: "ap-shanghai" });

    const secretMap = new Map<string, string>();
    const creds = new CredentialStore({
      get: (k) => secretMap.get(k) ?? null,
      set: (k, v) => secretMap.set(k, v),
    });
    creds.setCredentials({ secretId: "id", secretKey: "key" });

    // Fake WebP encoder shrinking 400KB -> 50KB
    const compressedWebp = new Uint8Array(50_000);
    compressedWebp.set([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50], 0);
    const imageProcessor = new ImageProcessor(async () => ({
      bytes: compressedWebp,
      width: 1920,
      height: 1080,
    }));

    const mediaIndex = new MediaIndex(store);
    const videoProcessor = new VideoProcessor(store, mediaIndex);
    const noteUpdater = new NoteUpdater(app);
    const cleaner = new AttachmentCleaner(app);
    const feedback = new FeedbackManager(null);

    const engine = new SyncEngine({
      app,
      store,
      credentials: creds,
      imageProcessor,
      mediaIndex,
      videoProcessor,
      noteUpdater,
      cleaner,
      feedback,
    });

    // Inject mock COS client for test
    const mockClient = new CosClient(
      { secretId: "id", secretKey: "key", bucket: "b-125", region: "ap-shanghai", pathPrefix: "obsidian" },
      transport
    );
    engine.createCosClient = () => ({ client: mockClient });

    // 1. Sync Note A:
    // - legacyUrl untouched & counted as skipped
    // - shared.jpg compressed & uploaded
    // - missing.jpg recorded as failure ("本地文件不存在")
    // - attachments/shared.jpg MUST NOT be trashed because Work/B.md still references it!
    const summaryA = await engine.syncNote(files.get("Daily/A.md")!);
    expect(summaryA).not.toBeNull();
    expect(summaryA!.imagesCount).toBe(1);
    expect(summaryA!.skippedCount).toBe(1);
    expect(summaryA!.failures).toEqual([{ name: "missing.jpg", reason: "本地文件不存在" }]);
    expect(summaryA!.imageOriginalBytes).toBe(400_000);
    expect(summaryA!.imageFinalBytes).toBe(50_000);
    expect(notes.get("Daily/A.md")).toContain(`![](${legacyUrl})`);
    expect(notes.get("Daily/A.md")).toMatch(/!\[\]\(https:\/\/b-125\.cos\.ap-shanghai\.myqcloud\.com\/obsidian\/images\/\d{4}\/\d{2}\/[0-9a-f]{64}\.webp\)/);
    expect(trashed).toEqual([]); // Still referenced by Work/B.md!

    // 2. Re-sync Note A (Scenario 2 idempotency): shared.jpg is already remote -> only missing.jpg fails, zero re-upload
    const cosCountBefore = cosObjects.size;
    const summaryA2 = await engine.syncNote(files.get("Daily/A.md")!);
    expect(summaryA2!.imagesCount).toBe(0);
    expect(summaryA2!.skippedCount).toBe(2);
    expect(cosObjects.size).toBe(cosCountBefore);

    // 3. Sync Note B: reuses existing remote URL, preserves |500 display width, AND NOW cleans up attachments/shared.jpg!
    const summaryB = await engine.syncNote(files.get("Work/B.md")!);
    expect(summaryB!.imagesCount).toBe(1);
    expect(summaryB!.reusedCount).toBe(1);
    expect(notes.get("Work/B.md")).toMatch(/!\[\|500\]\(https:\/\/b-125\.cos\.ap-shanghai\.myqcloud\.com\/obsidian\/images\/\d{4}\/\d{2}\/[0-9a-f]{64}\.webp\)/);
    expect(trashed).toEqual(["attachments/shared.jpg"]);
  });

  it("Scenario 1, 3 & 6 end-to-end: preserves mixed media order (photos + video + audio) and recovers interrupted replacements on startup", async () => {
    const cosObjects = new Map<string, Uint8Array>();
    const transport = createInMemoryCos(cosObjects);

    const img1 = new Uint8Array(100_000).fill(0x11); // < 300KB -> uploaded as-is
    const img2 = new Uint8Array(100_000).fill(0x22);
    const vid = new Uint8Array(12_000).fill(0x33);
    const aud = new Uint8Array(8_000).fill(0x44);

    const { app, notes, trashed, files } = createFakeVaultApp(
      {
        "Daily/2026-12-28.md": [
          "# 日记",
          "![[attachments/p1.jpg]]",
          "![[attachments/p2.png]]",
          "![[attachments/v1.mov]]",
          "![[attachments/a1.m4a]]",
        ].join("\n"),
        "Daily/interrupted.md": "![[attachments/p1.jpg]]",
      },
      {
        "attachments/p1.jpg": img1,
        "attachments/p2.png": img2,
        "attachments/v1.mov": vid,
        "attachments/a1.m4a": aud,
      }
    );

    const store = new TaskStore({ load: async () => null, save: async () => {} });
    await store.load();
    await store.updateSettings({ ...DEFAULT_SETTINGS, bucket: "b-125", region: "ap-shanghai" });

    const creds = new CredentialStore({
      get: (k) => (k.includes("id") ? "id" : "key"),
      set: () => {},
    });

    const mediaIndex = new MediaIndex(store);
    const videoProcessor = new VideoProcessor(store, mediaIndex);
    const engine = new SyncEngine({
      app,
      store,
      credentials: creds,
      imageProcessor: new ImageProcessor(),
      mediaIndex,
      videoProcessor,
      noteUpdater: new NoteUpdater(app),
      cleaner: new AttachmentCleaner(app),
      feedback: new FeedbackManager(null),
    });

    const mockClient = new CosClient(
      { secretId: "id", secretKey: "key", bucket: "b-125", region: "ap-shanghai", pathPrefix: "obsidian" },
      transport
    );
    engine.createCosClient = () => ({ client: mockClient });

    const summary = await engine.syncNote(files.get("Daily/2026-12-28.md")!);
    expect(summary).not.toBeNull();
    expect(summary!.imagesCount).toBe(2);
    expect(summary!.videosCount).toBe(1);
    expect(summary!.audiosCount).toBe(1);
    expect(summary!.transcodingVideosCount).toBe(1);

    const lines = notes.get("Daily/2026-12-28.md")!.split("\n");
    const h1 = await sha256Hex(img1);
    const h2 = await sha256Hex(img2);
    const hv = await sha256Hex(vid);
    const ha = await sha256Hex(aud);

    // Exact original order preserved!
    expect(lines[1]).toContain(`/obsidian/images/`);
    expect(lines[1]).toContain(`${h1}.jpg`);
    expect(lines[2]).toContain(`${h2}.png`);
    expect(lines[3]).toContain(
      `<video src="https://b-125.cos.ap-shanghai.myqcloud.com/obsidian/videos/${hv}.mp4"`
    );
    expect(lines[3]).toContain(
      `poster="https://b-125.cos.ap-shanghai.myqcloud.com/obsidian/posters/${hv}_0.jpg"`
    );
    expect(lines[3]).toContain(`controls playsinline preload="none"`);
    expect(lines[4]).toContain(`<audio src="https://b-125.cos.ap-shanghai.myqcloud.com/obsidian/audio/`);
    expect(lines[4]).toContain(`${ha}.m4a" controls preload="none"></audio>`);

    // p2, v1, a1 trashed; p1 kept because Daily/interrupted.md still references it!
    expect(trashed).toContain("attachments/p2.png");
    expect(trashed).toContain("attachments/v1.mov");
    expect(trashed).toContain("attachments/a1.m4a");
    expect(trashed).not.toContain("attachments/p1.jpg");

    // Simulate mobile interruption after upload succeeded but before note replacement ran:
    await store.addPendingReplacement({
      notePath: "Daily/interrupted.md",
      localFilePath: "attachments/p1.jpg",
      hash: h1,
      createdAt: new Date().toISOString(),
    });
    await engine.recoverOnStartup();

    expect(notes.get("Daily/interrupted.md")).toContain(`${h1}.jpg`);
    expect(store.getPendingReplacements()).toHaveLength(0);
    expect(trashed).toContain("attachments/p1.jpg");
  });

  it("replaces pasted media immediately in live open editor (before disk auto-save) and auto-migrates or re-triggers legacy video index entries", async () => {
    const cosObjects = new Map<string, Uint8Array>();
    const copyCalls: Array<{ source: string; dest: string }> = [];
    const transport: HttpTransport = async (req: HttpRequest): Promise<HttpResponse> => {
      if (req.method === "PUT" && req.headers?.["x-cos-copy-source"]) {
        const url = new URL(req.url);
        const dest = decodeURIComponent(url.pathname.replace(/^\/+/, ""));
        copyCalls.push({ source: req.headers["x-cos-copy-source"], dest });
        return { status: 200, headers: {}, text: "<CopyObjectResult/>", arrayBuffer: new ArrayBuffer(0) };
      }
      return createInMemoryCos(cosObjects)(req);
    };

    const videoBytes = new Uint8Array(10_000).fill(0x55);
    const hv = await sha256Hex(videoBytes);

    // Pre-seed COS with an old temp video + legacy index pointing to videos/2026/12/
    cosObjects.set(`obsidian/temp/2026/12/${hv}.mp4`, videoBytes);
    const legacyEntry = {
      hash: hv,
      originalType: "video/mp4",
      originalExt: "mp4",
      originalSize: videoBytes.byteLength,
      finalSize: 0,
      category: "video" as const,
      objectKey: `obsidian/videos/2026/12/${hv}.mp4`,
      posterKey: `obsidian/posters/2026/12/${hv}.webp`,
      tempKey: `obsidian/temp/2026/12/${hv}.mp4`,
      uploadedAt: "2026-12-31T01:00:00.000Z",
      status: "transcoding" as const,
      finalMimeType: "video/mp4",
    };
    cosObjects.set(
      `obsidian/.index/${hv}.json`,
      new TextEncoder().encode(JSON.stringify(legacyEntry))
    );

    // Simulate Obsidian Desktop: on-disk note does NOT have the pasted embed yet,
    // ONLY the open MarkdownView's in-memory editor has it!
    const { app, notes, trashed, files } = createFakeVaultApp(
      { "Daily/live.md": "# Live Note\n" }, // On disk: no video yet!
      { "attachments/pasted.mp4": videoBytes }
    );

    let editorBuffer = "# Live Note\n![[attachments/pasted.mp4]]\n";
    const posToOffset = (buf: string, pos: { line: number; ch: number }) => {
      const lines = buf.split("\n");
      let off = 0;
      for (let i = 0; i < pos.line; i++) off += lines[i].length + 1;
      return off + pos.ch;
    };
    const offsetToPos = (buf: string, offset: number) => {
      const before = buf.slice(0, offset);
      const lines = before.split("\n");
      return { line: lines.length - 1, ch: lines[lines.length - 1].length };
    };
    const mockEditor = {
      getValue: () => editorBuffer,
      offsetToPos: (off: number) => offsetToPos(editorBuffer, off),
      replaceRange: (
        text: string,
        from: { line: number; ch: number },
        to: { line: number; ch: number }
      ) => {
        const start = posToOffset(editorBuffer, from);
        const end = posToOffset(editorBuffer, to);
        editorBuffer = editorBuffer.slice(0, start) + text + editorBuffer.slice(end);
      },
    };

    const liveNoteFile = files.get("Daily/live.md")!;
    (app as unknown as { workspace: unknown }).workspace = {
      getLeavesOfType: (type: string) =>
        type === "markdown"
          ? [
              {
                view: {
                  file: liveNoteFile,
                  editor: mockEditor,
                  save: async () => {
                    notes.set(liveNoteFile.path, editorBuffer);
                  },
                },
              },
            ]
          : [],
    };

    const store = new TaskStore({ load: async () => null, save: async () => {} });
    await store.load();
    await store.updateSettings({ ...DEFAULT_SETTINGS, bucket: "b-125", region: "ap-shanghai" });
    await store.setIndexEntry(legacyEntry);
    await store.upsertTranscodeTask({
      hash: hv,
      tempKey: `obsidian/temp/2026/12/${hv}.mp4`,
      videoKey: `obsidian/videos/2026/12/${hv}.mp4`,
      posterKey: `obsidian/posters/2026/12/${hv}.webp`,
      status: "transcoding",
      notePath: "Daily/old.md",
      originalName: "pasted.mp4",
      originalSize: videoBytes.byteLength,
      submittedAt: "2026-12-31T01:00:00.000Z",
      tempCleaned: false,
      retryCount: 0,
    });

    const creds = new CredentialStore({
      get: (k) => (k.includes("id") ? "id" : "key"),
      set: () => {},
    });
    const mediaIndex = new MediaIndex(store);
    const videoProcessor = new VideoProcessor(store, mediaIndex);
    const engine = new SyncEngine({
      app,
      store,
      credentials: creds,
      imageProcessor: new ImageProcessor(),
      mediaIndex,
      videoProcessor,
      noteUpdater: new NoteUpdater(app),
      cleaner: new AttachmentCleaner(app),
      feedback: new FeedbackManager(null),
    });

    const mockClient = new CosClient(
      { secretId: "id", secretKey: "key", bucket: "b-125", region: "ap-shanghai", pathPrefix: "obsidian" },
      transport
    );
    engine.createCosClient = () => ({ client: mockClient });

    const pastedFile = files.get("attachments/pasted.mp4")!;
    await engine.syncNote(liveNoteFile, {
      explicitJobs: [
        {
          file: pastedFile,
          category: "video",
          rawTargets: ["attachments/pasted.mp4", "pasted.mp4"],
          size: videoBytes.byteLength,
        },
      ],
    });

    // 1. Re-triggered CI via CopyObject on existing temp file (no full re-upload needed!)
    expect(copyCalls).toHaveLength(1);
    expect(copyCalls[0].dest).toBe(`obsidian/temp/2026/12/${hv}.mp4`);

    // 2. Replaced immediately inside the live open editor with canonical video & _0.jpg poster URLs!
    expect(editorBuffer).toContain(
      `<video src="https://b-125.cos.ap-shanghai.myqcloud.com/obsidian/videos/${hv}.mp4" poster="https://b-125.cos.ap-shanghai.myqcloud.com/obsidian/posters/${hv}_0.jpg"`
    );
    expect(editorBuffer).not.toContain("![[attachments/pasted.mp4]]");

    // 3. Cleaned up the local pasted attachment safely
    expect(trashed).toEqual(["attachments/pasted.mp4"]);

    // 4. Local index upgraded to canonical keys
    expect(store.getIndexEntry(hv)?.objectKey).toBe(`obsidian/videos/${hv}.mp4`);
    expect(store.getIndexEntry(hv)?.posterKey).toBe(`obsidian/posters/${hv}_0.jpg`);
  });

  it("refuses local cleanup if reference verification is not confident", async () => {
    const { app, trashed, files } = createFakeVaultApp(
      { "note.md": "已同步 ![](https://example.com/a.webp)" },
      { "attachments/a.jpg": new Uint8Array(100) }
    );
    const cleaner = new AttachmentCleaner(app, {
      async isReferencedByOtherNotes() {
        return { referenced: false, confident: false };
      },
    });
    const res = await cleaner.cleanIfSafe({
      attachmentFile: files.get("attachments/a.jpg")!,
      syncedNoteFile: files.get("note.md")!,
      uploadConfirmed: true,
      replacementConfirmed: true,
      cloudRecoverable: true,
    });
    expect(res.cleaned).toBe(false);
    expect(trashed).toEqual([]);
  });
});

describe("FeedbackManager message formatting (PRD Section 12)", () => {
  it("formats progress, completion, empty, and partial-failure messages cleanly", () => {
    const prog = formatProgressMessage({
      totalItems: 8,
      completedItems: 3,
      completedImages: 3,
      completedVideos: 0,
      completedAudios: 0,
      currentStage: "uploading",
      currentCategory: "video",
      uploadedBytes: 12.6 * 1024 * 1024,
      totalBytes: 85.3 * 1024 * 1024,
    });
    expect(prog).toContain("正在同步媒体（3/8）");
    expect(prog).toContain("已完成图片 3 张，正在上传视频");
    expect(prog).toContain("12.6 MB / 85.3 MB");

    const done = formatSummaryMessage({
      notePath: "a.md",
      nothingToSync: false,
      imagesCount: 6,
      videosCount: 2,
      audiosCount: 0,
      skippedCount: 12,
      reusedCount: 0,
      transcodingVideosCount: 2,
      imageOriginalBytes: 32.6 * 1024 * 1024,
      imageFinalBytes: 2.8 * 1024 * 1024,
      failures: [],
      warnings: [],
    });
    expect(done).toContain("图片：6 张");
    expect(done).toContain("视频：2 个");
    expect(done).toContain("已跳过：12 个");
    expect(done).toContain("32.6 MB → 2.8 MB");
    expect(done).toContain("节省空间：91.4%");
    expect(done).toContain("2 个视频正在云端转码");

    expect(
      formatSummaryMessage({
        notePath: "a.md",
        nothingToSync: true,
        imagesCount: 0,
        videosCount: 0,
        audiosCount: 0,
        skippedCount: 0,
        reusedCount: 0,
        transcodingVideosCount: 0,
        imageOriginalBytes: 0,
        imageFinalBytes: 0,
        failures: [],
        warnings: [],
      })
    ).toBe("当前笔记没有需要同步的媒体。");

    const partial = formatSummaryMessage({
      notePath: "a.md",
      nothingToSync: false,
      imagesCount: 8,
      videosCount: 0,
      audiosCount: 0,
      skippedCount: 0,
      reusedCount: 0,
      transcodingVideosCount: 0,
      imageOriginalBytes: 0,
      imageFinalBytes: 0,
      failures: [
        { name: "IMG_001.jpg", reason: "本地文件不存在" },
        { name: "VID_002.mp4", reason: "网络连接超时" },
      ],
      warnings: [],
    });
    expect(partial).toContain("部分文件处理失败");
    expect(partial).toContain("成功：8 个");
    expect(partial).toContain("失败：2 个");
    expect(partial).toContain("IMG_001.jpg：本地文件不存在");
    expect(partial).toContain("可再次点击同步按钮重试。");
  });
});
