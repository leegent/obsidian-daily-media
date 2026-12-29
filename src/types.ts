/**
 * Shared types, constants, and settings definitions for Obsidian Daily Media.
 */

export interface CosRegionOption {
  value: string;
  label: string;
}

export const COS_REGIONS: CosRegionOption[] = [
  { value: "ap-shanghai", label: "上海 (ap-shanghai)" },
  { value: "ap-beijing", label: "北京 (ap-beijing)" },
  { value: "ap-guangzhou", label: "广州 (ap-guangzhou)" },
  { value: "ap-nanjing", label: "南京 (ap-nanjing)" },
  { value: "ap-chengdu", label: "成都 (ap-chengdu)" },
  { value: "ap-chongqing", label: "重庆 (ap-chongqing)" },
  { value: "ap-shenzhen-fsi", label: "深圳金融 (ap-shenzhen-fsi)" },
  { value: "ap-shanghai-fsi", label: "上海金融 (ap-shanghai-fsi)" },
  { value: "ap-beijing-fsi", label: "北京金融 (ap-beijing-fsi)" },
  { value: "ap-hongkong", label: "中国香港 (ap-hongkong)" },
  { value: "ap-singapore", label: "新加坡 (ap-singapore)" },
  { value: "ap-tokyo", label: "东京 (ap-tokyo)" },
  { value: "ap-seoul", label: "首尔 (ap-seoul)" },
  { value: "ap-bangkok", label: "曼谷 (ap-bangkok)" },
  { value: "ap-jakarta", label: "雅加达 (ap-jakarta)" },
  { value: "na-siliconvalley", label: "硅谷 (na-siliconvalley)" },
  { value: "na-ashburn", label: "弗吉尼亚 (na-ashburn)" },
  { value: "na-toronto", label: "多伦多 (na-toronto)" },
  { value: "eu-frankfurt", label: "法兰克福 (eu-frankfurt)" },
  { value: "sa-saopaulo", label: "圣保罗 (sa-saopaulo)" },
];

/**
 * Non-secret plugin settings persisted in Obsidian plugin data.json.
 * SecretId and SecretKey are intentionally excluded and stored in device-local CredentialStore.
 */
export interface DailyMediaSettings {
  // COS config (non-secret)
  bucket: string;
  region: string;
  pathPrefix: string;

  // Image processing
  enableImageCompression: boolean;
  maxImageEdge: number;
  imageQuality: number; // 1 - 100
  skipCompressionThresholdKB: number;

  // Video processing
  enableCloudTranscode: boolean;
  autoGeneratePoster: boolean;

  // Upload behavior
  desktopAutoUpload: boolean;
  cleanLocalAfterUpload: boolean;
}

export const DEFAULT_SETTINGS: DailyMediaSettings = {
  bucket: "",
  region: "ap-shanghai",
  pathPrefix: "obsidian",

  enableImageCompression: true,
  maxImageEdge: 1920,
  imageQuality: 80,
  skipCompressionThresholdKB: 300,

  enableCloudTranscode: true,
  autoGeneratePoster: true,

  desktopAutoUpload: true,
  cleanLocalAfterUpload: true,
};

export interface CosCredentials {
  secretId: string;
  secretKey: string;
}

export interface CosConfig extends CosCredentials {
  bucket: string;
  region: string;
  pathPrefix: string;
}

export type MediaCategory = "image" | "video" | "audio" | "unsupported";

export type MediaReferenceSyntax = "wiki" | "markdown" | "html-img" | "html-video" | "html-audio";

export interface MediaDisplayMeta {
  alt?: string;
  width?: number;
  height?: number;
}

export interface ScannedMediaReference {
  /** Exact raw matched string in the note */
  raw: string;
  /** Start offset in the note content */
  start: number;
  /** End offset in the note content */
  end: number;
  /** Syntax variant used in the note */
  syntax: MediaReferenceSyntax;
  /** Raw path/link target extracted from syntax (before decoding) */
  rawTarget: string;
  /** URL-decoded link path */
  decodedTarget: string;
  /** Media category inferred from extension */
  category: MediaCategory;
  /** Display metadata (alt text, width, height) preserved for images */
  displayMeta: MediaDisplayMeta;
}

export type MediaProcessingStatus =
  | "uploading"
  | "uploaded"
  | "transcoding"
  | "transcoded"
  | "transcode_failed";

export interface MediaIndexEntry {
  /** SHA-256 hex digest of original raw file bytes */
  hash: string;
  /** Original MIME type or extension descriptor */
  originalType: string;
  /** Original file extension (lowercase, without dot) */
  originalExt: string;
  /** Original file size in bytes */
  originalSize: number;
  /** Final uploaded/transcoded file size in bytes (may be updated after transcode) */
  finalSize: number;
  /** Media category */
  category: Exclude<MediaCategory, "unsupported">;
  /** Final public COS object key (e.g. obsidian/images/2026/12/abc.webp or obsidian/videos/2026/12/def.mp4) */
  objectKey: string;
  /** Optional poster object key for videos */
  posterKey?: string;
  /** Temporary source object key for cloud-transcoded videos */
  tempKey?: string;
  /** ISO timestamp of first upload */
  uploadedAt: string;
  /** Current processing status */
  status: MediaProcessingStatus;
  /** Final MIME type */
  finalMimeType: string;
  /** Whether original format might not preview natively in Obsidian (e.g. fallback HEIC) */
  previewWarning?: string;
}

export interface MultipartCheckpoint {
  /** Content SHA-256 hash */
  hash: string;
  /** Target COS object key (final key or tempKey for videos) */
  objectKey: string;
  /** COS UploadId */
  uploadId: string;
  /** Total file size in bytes */
  totalSize: number;
  /** Part size in bytes */
  partSize: number;
  /** Uploaded parts: partNumber (1-based) -> ETag */
  parts: Record<number, string>;
  /** ISO timestamp of creation */
  createdAt: string;
  /** ISO timestamp of last update */
  updatedAt: string;
}

export interface TranscodeTask {
  /** Original video SHA-256 hash */
  hash: string;
  /** Source temp video key in COS */
  tempKey: string;
  /** Expected transcoded MP4 key in COS */
  videoKey: string;
  /** Expected poster image key in COS (if poster enabled) */
  posterKey?: string;
  /** Current status */
  status: "uploading" | "uploaded" | "transcoding" | "transcoded" | "transcode_failed";
  /** Note path that triggered this upload */
  notePath: string;
  /** Original filename for user-facing messages */
  originalName: string;
  /** Original file size in bytes */
  originalSize: number;
  /** ISO timestamp when submitted */
  submittedAt: string;
  /** ISO timestamp when video output was first seen */
  videoReadyAt?: string;
  /** ISO timestamp of last poll check */
  lastCheckedAt?: string;
  /** Whether cloud temp file has been deleted */
  tempCleaned: boolean;
  /** Number of resubmit/cleanup retry attempts */
  retryCount: number;
  /** Last error message if any */
  lastError?: string;
}

export interface PendingNoteReplacement {
  notePath: string;
  localFilePath: string;
  hash: string;
  createdAt: string;
}

export interface PersistedPluginData {
  settings: DailyMediaSettings;
  mediaIndex: Record<string, MediaIndexEntry>;
  transcodeTasks: Record<string, TranscodeTask>;
  multipartCheckpoints: Record<string, MultipartCheckpoint>;
  pendingReplacements: PendingNoteReplacement[];
}

export interface ImageProcessResult {
  data: Uint8Array;
  ext: string;
  mimeType: string;
  originalSize: number;
  finalSize: number;
  compressed: boolean;
  skippedReason?: string;
  previewWarning?: string;
}

export interface SyncProgressState {
  totalItems: number;
  completedItems: number;
  completedImages: number;
  completedVideos: number;
  completedAudios: number;
  currentStage: "scanning" | "compressing" | "uploading" | "updating" | "cleaning";
  currentItemName?: string;
  currentCategory?: Exclude<MediaCategory, "unsupported">;
  uploadedBytes: number;
  totalBytes: number;
}

export interface SyncFailureItem {
  name: string;
  reason: string;
}

export interface SyncSummary {
  notePath: string;
  nothingToSync: boolean;
  imagesCount: number;
  videosCount: number;
  audiosCount: number;
  skippedCount: number;
  reusedCount: number;
  transcodingVideosCount: number;
  /** Confirmed image compression stats (excludes unconfirmed transcoding videos) */
  imageOriginalBytes: number;
  imageFinalBytes: number;
  failures: SyncFailureItem[];
  warnings: string[];
}
