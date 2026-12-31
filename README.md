# Daily Media

Compress and upload images, videos, and audio in your notes to Tencent Cloud COS (with asynchronous cloud video transcoding and thumbnail generation via Tencent Cloud CI), automatically replace local embeds with permanent remote media links, and safely move unused local attachments to Trash. Works on both Obsidian Desktop (macOS / Windows / Linux) and Obsidian Mobile (Android).

## Features

- **Manual & Instant Sync**
  - **Mobile (Android)**: Insert photos, videos, or audio natively and tap the cloud upload ribbon icon (or run `Daily Media: Sync media in current note`) when ready.
  - **Desktop**: Supports both one-click manual sync and optional instant background sync on screenshot paste, file paste, or drag-and-drop without blocking editing.
- **Local Image Compression**: Compresses static images locally to WebP via Web Canvas API (default max edge 1920px, quality 80%, skip threshold 300 KB) while preserving aspect ratio, transparency, EXIF orientation, and animated/vector formats (GIF, APNG, animated WebP, SVG).
- **Cloud Video Transcoding & Posters**: Resumable multipart upload for large videos to a `temp/` folder that triggers Tencent Cloud CI transcoding to MP4 and frame snapshot generation. Inserts a single-line `<video>` tag immediately, polls in the background, and cleans up the cloud temp video once outputs are verified.
- **Audio Support**: Uploads audio files as-is and generates single-line `<audio>` players with `preload="none"`.
- **Cross-Device Deduplication**: Computes SHA-256 hashes before processing and checks local index plus an O(1) cloud index (`{prefix}/.index/{hash}.json`) to reuse existing files across devices without listing the bucket.
- **Safe Editing & Cleanup**: Serializes per-note replacements using live editor ranges / `vault.process()` so concurrent typing is never lost, skips existing remote links and code blocks/comments, and only moves local attachments to Obsidian Trash when all safety and cross-note reference checks pass.

## Installation

### From Community Plugins

1. Open **Settings → Community plugins → Browse**.
2. Search for **Daily Media**, click **Install**, then **Enable**.

### Manual Installation

1. Download `main.js`, `manifest.json`, and `styles.css` from [GitHub Releases](https://github.com/leegent/obsidian-daily-media/releases).
2. Place all three files into your vault's `.obsidian/plugins/daily-media/` folder.
3. Restart Obsidian and enable **Daily Media** under **Settings → Community plugins**.

## Usage

1. Configure your Tencent Cloud COS bucket (Public Read, Private Write) and optional Tencent Cloud CI video workflow by following [docs/tencent-cloud-setup.md](./docs/tencent-cloud-setup.md).
2. Open **Settings → Daily Media** and enter your `SecretId`, `SecretKey`, `Bucket`, `Region`, and storage path prefix (default `obsidian`), then click **Test Connection** (`测试连接`).
3. Insert media into a note and click the cloud upload ribbon icon (or run `Daily Media: Sync media in current note` from the Command Palette). On Desktop, pasting or dragging media files syncs automatically in the background when enabled.

## Privacy & Network Usage

- This plugin sends your local media files (images, videos, audio) and lightweight deduplication metadata (`.index/<sha256>.json`) over HTTPS directly to **your own Tencent Cloud COS bucket** (`https://<bucket>.cos.<region>.myqcloud.com`). No third-party relay server or telemetry service is used.
- Public-read URLs are inserted into your notes as configured. Anyone with the exact URL can access the file.
- Your COS `SecretId` and `SecretKey` are stored strictly in device-local storage via Obsidian's built-in `SecretStorage` (requires Obsidian 1.11.4+) and are **never** written to `data.json`, notes, or console logs. Because credentials stay local to each device, enter them once per device (e.g. Mac and Android).

---

## 中文说明

面向个人用户的媒体管理插件，同时支持 **Android 手机端** 与 **Mac / Windows / Linux 电脑端**。插件可将笔记中的本地图片、视频、音频自动压缩并上传至你自己的 **腾讯云 COS**（视频支持通过 **腾讯云数据万象 CI** 实现云端异步转码与自动截帧），自动将本地引用替换为可直接预览与播放的永久远程媒体链接，并在确认安全后将不再被引用的本地附件移入 Obsidian 回收站。

### 安装

1. **社区插件市场**：打开「设置 → 第三方插件 → 浏览」，搜索 **Daily Media** 安装并启用。
2. **手动安装**：从 [GitHub Releases](https://github.com/leegent/obsidian-daily-media/releases) 下载 `main.js`、`manifest.json` 和 `styles.css`，放入笔记库的 `.obsidian/plugins/daily-media/` 文件夹，重启 Obsidian 并在第三方插件中启用。

### 使用与云端配置

- 腾讯云 COS 存储桶、CAM 最小权限策略、数据万象（CI）视频转码与截帧工作流及临时原视频清理配置，请查看完整指南：[docs/tencent-cloud-setup.md](./docs/tencent-cloud-setup.md)。
- 在「设置 → Daily Media」中填写 `SecretId`、`SecretKey`、`Bucket`、`Region` 与存储路径前缀（默认 `obsidian`，兼容旧版 `Tencent COS for Imgur` 历史链接），点击 **测试连接** 验证通过即可使用。
- **手机端**：用相册正常插图/视频后，点击左侧功能区云上传图标或执行命令「同步当前笔记媒体」。
- **电脑端**：支持同样的一键手动同步，同时默认开启粘贴截图、Finder 复制粘贴及拖拽媒体文件的后台即时上传（可在设置中关闭）。

### 隐私说明

- 插件仅将你同步的媒体文件与去重索引（`.index/<sha256>.json`）通过 HTTPS 直接上传至你自己配置的腾讯云 COS 存储桶，不经过任何第三方中转服务器，也不收集任何遥测数据。
- `SecretId` 和 `SecretKey` 仅保存在当前设备本地存储中，不写入 `data.json`、笔记正文或日志，避免随笔记同步服务传播；因此多设备（如 Mac 与 Android）需分别填写一次密钥。

### 本地开发与构建

```bash
npm install
npm run lint
npm test
npm run build
```

## License

[MIT](LICENSE)
