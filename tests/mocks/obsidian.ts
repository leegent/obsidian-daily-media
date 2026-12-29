/**
 * Minimal runtime mock for the `obsidian` package used in Vitest unit & integration tests.
 */

export class TAbstractFile {
  path: string;
  name: string;

  constructor(path = "") {
    this.path = path;
    const idx = path.lastIndexOf("/");
    this.name = idx >= 0 ? path.slice(idx + 1) : path;
  }
}

export class TFile extends TAbstractFile {
  extension: string;
  basename: string;
  stat: { ctime: number; mtime: number; size: number };

  constructor(path = "", size = 0) {
    super(path);
    const dot = this.name.lastIndexOf(".");
    this.extension = dot > 0 ? this.name.slice(dot + 1) : "";
    this.basename = dot > 0 ? this.name.slice(0, dot) : this.name;
    this.stat = { ctime: Date.now(), mtime: Date.now(), size };
  }
}

export const Platform = {
  isMobile: false,
  isDesktop: true,
};

export class Notice {
  message: string;
  timeout: number;
  hidden = false;

  constructor(message: string, timeout = 5000) {
    this.message = message;
    this.timeout = timeout;
  }

  setMessage(message: string): this {
    this.message = message;
    return this;
  }

  hide(): void {
    this.hidden = true;
  }
}

export async function requestUrl(): Promise<never> {
  throw new Error("requestUrl mock should be overridden via HttpTransport injection in tests");
}

export class Plugin {}
export class PluginSettingTab {}
export class Setting {}
