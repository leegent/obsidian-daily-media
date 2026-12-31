/**
 * Device-local credential storage for Tencent Cloud COS SecretId & SecretKey.
 *
 * Security guarantees (PRD Section 13.5):
 * - Credentials are NEVER written to plugin data.json (prevents accidental sync via Obsidian Sync / Git / iCloud).
 * - Credentials are NEVER written to notes or logs.
 * - Uses Obsidian's official SecretStorage API (Obsidian 1.11.0+, Desktop & Mobile).
 */

import { App } from "obsidian";
import { CosCredentials } from "../types";

const SECRET_ID_KEY = "daily-media-cos-secret-id";
const SECRET_KEY_KEY = "daily-media-cos-secret-key";
const LEGACY_SECRET_ID_KEY = "obsidian-daily-media-cos-secret-id";
const LEGACY_SECRET_KEY_KEY = "obsidian-daily-media-cos-secret-key";

export interface CredentialStorageBackend {
  get(key: string): string | null;
  set(key: string, value: string): void;
}

/**
 * Create the device-local credential backend powered by Obsidian's official SecretStorage API.
 */
export function createObsidianCredentialBackend(app: App): CredentialStorageBackend {
  const secretStorage = app.secretStorage;
  if (
    secretStorage &&
    typeof secretStorage.getSecret === "function" &&
    typeof secretStorage.setSecret === "function"
  ) {
    return {
      get(key: string): string | null {
        try {
          return secretStorage.getSecret(key) ?? null;
        } catch {
          return null;
        }
      },
      set(key: string, value: string): void {
        try {
          secretStorage.setSecret(key, value);
        } catch {
          // Ignore storage error
        }
      },
    };
  }

  // In-memory fallback for non-Obsidian unit test environments
  const mem = new Map<string, string>();
  return {
    get(key: string): string | null {
      return mem.get(key) ?? null;
    },
    set(key: string, value: string): void {
      if (value) {
        mem.set(key, value);
      } else {
        mem.delete(key);
      }
    },
  };
}

export class CredentialStore {
  private readonly backend: CredentialStorageBackend;

  constructor(backend: CredentialStorageBackend) {
    this.backend = backend;
  }

  getCredentials(): CosCredentials {
    const secretId = (
      this.backend.get(SECRET_ID_KEY) ??
      this.backend.get(LEGACY_SECRET_ID_KEY) ??
      ""
    ).trim();
    const secretKey = (
      this.backend.get(SECRET_KEY_KEY) ??
      this.backend.get(LEGACY_SECRET_KEY_KEY) ??
      ""
    ).trim();
    return { secretId, secretKey };
  }

  setSecretId(secretId: string): void {
    this.backend.set(SECRET_ID_KEY, secretId.trim());
  }

  setSecretKey(secretKey: string): void {
    this.backend.set(SECRET_KEY_KEY, secretKey.trim());
  }

  setCredentials(creds: CosCredentials): void {
    this.setSecretId(creds.secretId);
    this.setSecretKey(creds.secretKey);
  }

  hasCredentials(): boolean {
    const creds = this.getCredentials();
    return creds.secretId.length > 0 && creds.secretKey.length > 0;
  }
}
