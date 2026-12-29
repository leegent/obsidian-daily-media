# Obsidian Daily Media

面向个人用户的 Obsidian 媒体管理插件，同时支持 **Android 手机端** 与 **Mac 电脑端**（以及 Windows / Linux）。

插件可将笔记中的本地图片、视频、音频自动压缩/上传至 **腾讯云 COS**（视频通过 **腾讯云数据万象 CI** 实现云端异步转码与自动截帧），将笔记中的本地引用无感替换为可直接在 Obsidian 中预览/播放的永久远程媒体链接，并在确认安全后自动将本地附件移入 Obsidian 回收站。

---

## 核心特性

- **双端一致的轻量体验**
  - **手机端（Android）**：遵循原生编辑习惯，正常使用相册/附件插入媒体，编辑完毕后一键点击功能区云上传图标或执行命令「同步当前笔记媒体」。
  - **电脑端（Mac）**：同时支持手动一键同步与粘贴截图/拖拽媒体即时后台上传（可在设置中关闭），多文件保持原始顺序，不干扰普通文本与非媒体文件粘贴。
- **本地图片智能压缩**：基于浏览器 Canvas API 本地转码为 WebP（默认最长边 `1920px`、质量 `80%`、小于 `300KB` 自动跳过），保留宽高比与透明背景、正确处理手机照片 EXIF 旋转、自动跳过并保留 GIF / APNG / 动态 WebP / SVG 动图与矢量图，压缩后体积未变小时自动回退原文件。
- **云端异步视频转码 + 自动封面**：支持大视频分块上传与断点续传，上传至 `temp/` 目录触发数据万象云端转码与截帧，上传完即生成单行 `<video ... poster="..." controls playsinline preload="none">` 标签，无需等待转码完成或保持 Obsidian 运行；转码输出校验通过后自动清理云端临时原视频，失败时保留原视频并支持云端重试。
- **音频原生播放**：直接上传原文件并生成单行 `<audio ... controls preload="none">` 标签。
- **跨设备、跨月份内容去重**：基于原文件 SHA-256 哈希，结合本地索引与 COS `.index/<hash>.json` 的 O(1) 云端索引，不遍历存储桶即可跨设备、跨月份复用已有文件。
- **并发编辑保护与幂等性**：所有笔记更新按笔记串行执行并基于 Obsidian `vault.process()` 原子修改最新内容，同步期间继续打字、删图或切换笔记都不会丢内容或被覆盖；多次点击同步自动跳过已同步的远程链接与历史旧插件（`Tencent COS for Imgur`）链接。
- **安全清理本地附件**：仅当「上传成功 + 引用替换保存 + 当前笔记无残留引用 + 全库无其他笔记引用 + 云端可恢复」五项条件全部满足时，才移入 Obsidian 回收站，永不永久删除，也绝不触碰手机系统相册或外部源文件。
- **凭证本地隔离**：`SecretId` 和 `SecretKey` 仅保存在当前设备本地存储（优先使用 Obsidian `SecretStorage` / Vault `localStorage`），绝不写入 `data.json`、笔记正文或日志。
- **零 Node.js 依赖**：构建产物 `main.js` 仅依赖 `obsidian`，完全兼容 Android 移动端 WebView 运行环境。

---

## 安装说明（Mac & Android）

构建产物位于仓库根目录，只需复制以下 3 个文件即可直接使用：

- `manifest.json`
- `main.js`
- `styles.css`

### Mac 电脑端安装

1. 打开你的 Obsidian 仓库目录，进入插件目录（若不存在则手动创建）：
   ```bash
   mkdir -p "<你的Vault路径>/.obsidian/plugins/obsidian-daily-media"
   ```
2. 将 `manifest.json`、`main.js`、`styles.css` 复制到该目录中。
3. 打开 Obsidian -> **设置（Settings）** -> **第三方插件（Community plugins）** -> 刷新已安装插件列表，启用 **Obsidian Daily Media**。
4. 进入插件设置页，填写腾讯云 COS 的 `SecretId`、`SecretKey`、`Bucket`、`Region`、`存储路径前缀`（默认 `obsidian`），点击 **测试连接** 确认通过。

### Android 手机端安装

> 注意：为防止密钥通过同步服务泄露，`SecretId` 与 `SecretKey` 仅保存在当前设备本地，因此首次在手机端启用后需单独填写一次密钥（其余非敏感设置如 `Bucket`、`Region` 等若已同步 `data.json` 则会自动沿用）。

1. 将 `manifest.json`、`main.js`、`styles.css` 放入手机端 Obsidian 仓库目录：
   ```text
   <手机Vault路径>/.obsidian/plugins/obsidian-daily-media/
   ```
   （可通过 Obsidian Sync / Syncthing / Git / 数据线或网盘将 `.obsidian/plugins/obsidian-daily-media/` 文件夹同步到手机，注意不要把含个人本地数据的临时文件复制过去）。
2. 打开手机端 Obsidian -> **设置** -> **第三方插件** -> 启用 **Obsidian Daily Media**。
3. 进入插件设置页，填写 `SecretId`、`SecretKey`（以及核对 `Bucket`、`Region`、`存储路径前缀`），点击 **测试连接** 验证网络、上传与公有读访问均通过。
4. 在任意笔记中通过手机相册插入照片或视频后，点击左侧/底部功能区的 **云上传图标（同步当前笔记媒体）**，或在命令面板搜索 **同步当前笔记媒体** 即可一键同步。

---

## 腾讯云端配置

详细的腾讯云 COS 存储桶、CAM 最小权限策略 JSON、数据万象（CI）视频转码模板（720p H.264 / AAC）、视频截帧模板（WebP 封面）、工作流路径映射及云端临时文件清理配置，请阅读：

- [腾讯云 COS 与数据万象（CI）配置指南](./docs/tencent-cloud-setup.md)

---

## 本地开发与构建

环境要求：Node.js 18+（已验证 Node.js 22）。

```bash
# 1. 安装开发依赖
npm install

# 2. 运行类型检查
npm run typecheck

# 3. 运行单元测试与集成测试
npm test

# 4. 生产构建（输出压缩后的 main.js）
npm run build

# 开发监听模式（修改源码自动重新打包）
npm run dev
```

---

## 模块架构

源码位于 `src/`，按职责划分为独立模块：

| 模块 | 路径 | 职责 |
|---|---|---|
| 插件入口 | `src/main.ts` | 插件生命周期、Ribbon 按钮、命令面板、桌面端粘贴/拖拽监听、启动恢复与定时轮询 |
| 设置与凭证 | `src/settings/CredentialStore.ts`<br>`src/settings/SettingTab.ts` | 设备本地凭证隔离存储、COS/图片/视频/上传行为设置页及连接测试 |
| 媒体扫描 | `src/scanner/MediaScanner.ts` | 识别 Wiki/Markdown/HTML 本地媒体引用，排除代码块/行内代码/注释/远程链接，复用 Obsidian 路径解析 |
| 图片处理 | `src/image/ImageProcessor.ts` | Canvas API 解码、EXIF 旋转、等比缩放、WebP 编码、动图/SVG 识别与回退保护 |
| 视频处理 | `src/video/VideoProcessor.ts` | 临时目录上传、输出与封面路径计算、转码任务持久化轮询、安全清理临时原视频、失败任务云端重试 |
| COS 客户端 | `src/cos/CosSigner.ts`<br>`src/cos/CosClient.ts` | 纯 Web 实现的 COS XML API v5 签名、PUT/HEAD/GET/DELETE/COPY、可断点续传分块上传、连接测试 |
| 文件去重 | `src/dedup/MediaIndex.ts` | SHA-256 内容哈希、本地索引 + COS O(1) 云端哈希索引、并发上传合并 |
| 任务管理 | `src/tasks/TaskStore.ts`<br>`src/tasks/SyncEngine.ts` | 持久化状态存储、平台感知并发控制、指数退避重试、单篇笔记同步与桌面即时同步、启动中断恢复 |
| 笔记更新 | `src/note/NoteUpdater.ts` | Markdown 图片 / HTML `<video>` / `<audio>` 生成、按笔记加锁 + `vault.process()` 并发编辑保护 |
| 附件清理 | `src/cleanup/AttachmentCleaner.ts` | 五条件安全门禁、全库引用检查、Obsidian 回收站移入 |
| 用户反馈 | `src/ui/FeedbackManager.ts` | 非阻塞可更新进度 Notice、桌面状态栏与结构化同步统计报告 |

---

## 核心测试用例与测试结果

测试套件位于 `tests/`，使用 Vitest 运行（`npm test`）。最近一次全量测试与生产构建验证结果：**5 个测试文件 / 24 项测试全部通过，TypeScript 严格模式 0 报错，`main.js` 打包成功（71 KB，外部依赖仅 `obsidian`）**。

| 测试文件 | 覆盖范围 | 测试数 | 结果 |
|---|---|---|---|
| `tests/crypto-and-signer.test.ts` | SHA-256（含流式分块哈希与边界长度）、SHA-1、HMAC-SHA1 与 Node 原生结果逐字节对齐；COS XML API v5 签名头与参数排序编码精确验证 | 3 | 通过 |
| `tests/scanner-and-updater.test.ts` | Wiki/Markdown/HTML 本地引用扫描、中文与 URL 编码路径、排除 Frontmatter/代码块/行内代码/注释/远程链接/普通超链接/不支持附件；图片尺寸与描述保留；单行 video/audio 标签；并发编辑保护与幂等性 | 5 | 通过 |
| `tests/image-processor.test.ts` | 长边等比缩放且不放大、GIF/APNG/动态 WebP/SVG 二进制识别并保留原文件、静态图压缩为 WebP、低于 300KB 跳过、关闭压缩开关、压缩变大/非 WebP 输出/HEIC 解码失败回退与预览提示 | 6 | 通过 |
| `tests/cos-client-and-video.test.ts` | 大文件分块上传中断后基于持久化断点续传（跳过已完成分块）；`testConnection` 鉴权/公有读校验及临时文件清理；数据万象视频转码全生命周期（temp 上传 -> 轮询校验 -> 清理失败自动重试 -> 超时保留原视频 -> CopyObject 重新提交）；关闭转码与关闭封面分支 | 4 | 通过 |
| `tests/dedup-cleanup-and-integration.test.ts` | 跨设备/跨月份 O(1) 云端去重索引与云端失效对象重建；`SecretId`/`SecretKey` 与 `data.json` 严格隔离；多笔记共享附件引用保护与二次同步复用清理（场景 7/9）；混合照片+视频+音频保序同步与移动端中断启动恢复（场景 1/3/6）；无法确认引用时保守保留；进度/完成/空状态/部分失败反馈文案（PRD 第 12 节） | 6 | 通过 |
