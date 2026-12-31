/**
 * Device-local credential storage for Tencent Cloud COS SecretId & SecretKey.
 *
 * Security guarantees (PRD Section 13.5):
 * - Credentials are NEVER written to plugin data.json (prevents accidental sync via Obsidian Sync / Git / iCloud).
 * - Credentials are NEVER written to notes or logs.
 * - Uses Obsidian's native SecretStorage (Obsidian 1.11+) when available, otherwise falls back to
 *   Obsidian's vault-scoped localStorage (`app.saveLocalStorage` / `window.localStorage`), both of which
 *   work identically on Desktop and Android Mobile and stay strictly local to the device.
 */

import { App } from "obsidian";
import { CosCredentials } from "../types";

interface ObsidianSecretStorageLike {
  getSecret(name: string): string | null;
  setSecret(name: string, value: string): void;
}

interface ObsidianLocalStorageAppLike {
  appId?: string;
  secretStorage?: ObsidianSecretStorageLike;
  loadLocalStorage?: (key: string) => unknown;
  saveLocalStorage?: (key: string, data: unknown) => void;
  vault?: {
    getName?: () => string;
  };
}

const SECRET_ID_KEY = "daily-media-cos-secret-id";
const SECRET_KEY_KEY = "daily-media-cos-secret-key";
const LEGACY_SECRET_ID_KEY = "obsidian-daily-media-cos-secret-id";
const LEGACY_SECRET_KEY_KEY = "obsidian-daily-media-cos-secret-key";

export interface CredentialStorageBackend {
  get(key: string): string | null;
  set(key: string, value: string): void;
}

/**
 * Create the most secure available device-local backend for the current Obsidian version.
 */
export function createObsidianCredentialBackend(app: App): CredentialStorageBackend {
  const appExt = app as unknown as ObsidianLocalStorageAppLike;

  // 1. Prefer Obsidian native SecretStorage API when available
  if (
    appExt.secretStorage &&
    typeof appExt.secretStorage.getSecret === "function" &&
    typeof appExt.secretStorage.setSecret === "function"
  ) {
    const ss = appExt.secretStorage;
    return {
      get(key: string): string | null {
        try {
          return ss.getSecret(key) ?? null;
        } catch {
          return null;
        }
      },
      set(key: string, value: string): void {
        try {
          ss.setSecret(key, value);
        } catch {
          // Ignore storage error
        }
      },
    };
  }

  // 2. Fallback: Obsidian vault-scoped localStorage API (Obsidian 1.7.2+, Desktop + Mobile)
  if (
    typeof appExt.loadLocalStorage === "function" &&
    typeof appExt.saveLocalStorage === "function"
  ) {
    return {
      get(key: string): string | null {
        try {
          const val = appExt.loadLocalStorage!(key);
          return typeof val === "string" ? val : null;
        } catch {
          return null;
        }
      },
      set(key: string, value: string): void {
        try {
          appExt.saveLocalStorage!(key, value);
        } catch {
          // Ignore
        }
      },
    };
  }

  // 3. Fallback: standard browser/WebView localStorage scoped by vault identifier
  const scope = appExt.appId || appExt.vault?.getName?.() || "default";
  const prefix = `daily-media:${scope}:`;
  return {
    get(key: string): string | null {
      try {
        if (typeof window !== "undefined" && window.localStorage) {
          return window.localStorage.getItem(prefix + key);
        }
      } catch {
        // Ignore
      }
      return null;
    },
    set(key: string, value: string): void {
      try {
        if (typeof window !== "undefined" && window.localStorage) {
          if (value) {
            window.localStorage.setItem(prefix + key, value);
          } else {
            window.localStorage.removeItem(prefix + key);
          }
        }
      } catch {
        // Ignore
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
