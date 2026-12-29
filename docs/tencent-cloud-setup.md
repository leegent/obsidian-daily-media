# 腾讯云 COS 与数据万象（CI）配置指南

本指南覆盖 **Obsidian Daily Media** 所需的全部云端配置：COS 存储桶、CAM 最小权限策略、数据万象（CI）视频转码与截帧模板、自动工作流，以及云端临时原视频清理方案。无需自建常驻后端服务器。

---

## 1. 腾讯云 COS 存储桶配置

如果你此前已使用 `Tencent COS for Imgur` 插件，**可直接沿用原有存储桶和 `obsidian` 目录前缀**，无需迁移历史文件，历史笔记中的远程媒体链接保持不变。

### 1.1 创建或核对存储桶

1. 登录 [腾讯云对象存储（COS）控制台](https://console.cloud.tencent.com/cos)。
2. 选择已有存储桶或新建存储桶：
   - **地域（Region）**：推荐与日常使用地较近的地域（插件默认上海 `ap-shanghai`）。
   - **访问权限**：选择 **公有读私有写**（Public Read, Private Write）。
   - **默认域名**：无需绑定自定义域名，插件直接使用 COS 默认 HTTPS 永久访问域名：
     ```text
     https://<Bucket>.cos.<Region>.myqcloud.com/<ObjectKey>
     ```
3. 记录以下信息，填入插件设置页：
   - **Bucket**：完整存储桶名称（含末尾 APPID，例如 `daily-media-1250000000`）。
   - **Region**：地域代码（例如 `ap-shanghai`）。
   - **存储路径前缀**：默认 `obsidian`。

### 1.2 云端目录结构

插件会自动按以下结构组织文件（以默认前缀 `obsidian` 为例）：

```text
obsidian/
├── images/YYYY/MM/<sha256>.webp    # 压缩后的图片（或原格式动图/SVG/小图）
├── videos/YYYY/MM/<sha256>.mp4     # 数据万象转码后的正式视频
├── posters/YYYY/MM/<sha256>.webp   # 数据万象截帧生成的视频封面
├── audio/YYYY/MM/<sha256>.<ext>    # 原样上传的音频文件
├── temp/YYYY/MM/<sha256>.<ext>     # 待数据万象转码的临时原视频
└── .index/<sha256>.json            # 跨设备 O(1) 内容哈希去重索引（插件内部维护）
```

> **安全提示**：公有读意味着持有完整 URL 的人均可访问该文件。由于文件名使用 64 位 SHA-256 哈希值，不具备可枚举性，请勿关闭公有读，否则笔记中无法免鉴权加载媒体。

---

## 2. 所需腾讯云访问权限（CAM 最小权限策略）

强烈建议在 [腾讯云访问管理（CAM）控制台](https://console.cloud.tencent.com/cam) 为插件创建专用子账号，仅授予目标存储桶的必要对象操作权限，避免使用主账号密钥。

### 2.1 创建自定义策略

在 CAM 控制台 -> **策略** -> **新建自定义策略** -> **按策略语法创建**，填入以下 JSON（请将 `<APPID>`、`<Region>`、`<BucketName-APPID>` 替换为你的实际值）：

```json
{
  "version": "2.0",
  "statement": [
    {
      "effect": "allow",
      "action": [
        "name/cos:PutObject",
        "name/cos:HeadObject",
        "name/cos:GetObject",
        "name/cos:DeleteObject",
        "name/cos:InitiateMultipartUpload",
        "name/cos:ListParts",
        "name/cos:UploadPart",
        "name/cos:CompleteMultipartUpload",
        "name/cos:AbortMultipartUpload",
        "name/cos:PutObjectCopy"
      ],
      "resource": [
        "qcs::cos:<Region>:uid/<APPID>:<BucketName-APPID>/obsidian/*"
      ]
    }
  ]
}
```

### 2.2 权限用途说明

| 权限 | 用途 |
|---|---|
| `PutObject` | 上传图片、音频、小视频、云端去重索引及连接测试文件 |
| `HeadObject` | 校验云端去重文件是否存在、检测视频转码与封面是否生成完成 |
| `GetObject` | 读取 `.index/<hash>.json` 跨设备去重索引 |
| `DeleteObject` | 转码完成后清理 `temp/` 临时原视频、清理测试连接临时文件 |
| `InitiateMultipartUpload` / `UploadPart` / `ListParts` / `CompleteMultipartUpload` / `AbortMultipartUpload` | 大视频分块上传与断点续传 |
| `PutObjectCopy` | 视频转码失败后在云端重新触发转码工作流（无需本地原视频） |

> 如修改了插件设置中的「存储路径前缀」，请同步调整 `resource` 中的 `/obsidian/*`。

### 2.3 获取 API 密钥

为该子账号生成并保存 `SecretId` 与 `SecretKey`，在各设备（Mac / Android）的 Obsidian 插件设置中分别填入。密钥仅保存在当前设备本地存储中，不会写入 `data.json`。

---

## 3. 腾讯云数据万象（CI）媒体处理配置

数据万象直接绑定 COS 存储桶，当插件将原始视频上传至 `obsidian/temp/` 时自动触发云端转码与截帧，全程不依赖 Obsidian 保持运行。

### 3.1 开通数据万象并绑定存储桶

1. 登录 [腾讯云数据万象（CI）控制台](https://console.cloud.tencent.com/ci)。
2. 进入 **存储桶管理** -> **绑定存储桶**，选择上述 COS 存储桶并开启 **媒体处理** 能力。

### 3.2 创建视频转码模板

进入该存储桶管理页 -> **任务与工作流** -> **模板** -> **视频转码** -> **创建转码模板**：

| 参数 | 推荐配置 | 说明 |
|---|---|---|
| 模板名称 | `obsidian-720p-mp4` | 自定义名称 |
| 封装格式（Container） | `mp4` | 通用性最佳，桌面端与移动端原生播放 |
| 视频编码（Codec） | `H.264` | 兼容性最好 |
| 分辨率 | 宽留空、高填 `720`（或开启长短边自适应：长边 `1280`、短边 `720`） | 保持原始宽高比与横竖屏方向 |
| 长短边自适应（LongShortMode） | **开启** | 兼容手机竖屏与横屏视频 |
| 不放大低分辨率视频（IsCheckReso） | **开启**，调整方式选择 **使用原视频分辨率** | 避免低清视频被无意义放大 |
| 视频码率（Bitrate） | `2000` Kbps（约 2Mbps） | 兼顾清晰度与体积 |
| 最大帧率（Fps） | `30` fps | 降低高帧率手机视频体积 |
| 音频编码（Codec） | `AAC` | 移动端/桌面端通用 |
| 音频码率（Bitrate） | `96` Kbps | 满足日记与日常语音清晰度 |
| 旋转方向 | 跟随源视频元数据自动旋转（默认） | 保持手机拍摄正确朝向 |

### 3.3 创建视频截帧模板（生成封面）

进入 **任务与工作流** -> **模板** -> **视频截帧** -> **创建视频截帧模板**：

| 参数 | 推荐配置 | 说明 |
|---|---|---|
| 模板名称 | `obsidian-poster-webp` | 自定义名称 |
| 截帧模式 | 按时间截帧（精确或关键帧模式） | 关键帧模式速度更快、成本更低 |
| 开始时间（Start） | `1` 秒 | 默认截取第 1 秒画面；极短视频自动回退至可用首帧 |
| 截帧数量（Count） | `1` 张 | 每个视频仅生成一张封面 |
| 输出格式 | `webp`（如控制台截帧模板仅支持 `jpg`/`png`，可在后接图片处理节点转 WebP，或调整对应配置） | 与插件默认 `posters/.../<hash>.webp` 对应 |
| 宽 / 高 | 宽 `1280`、高留空（等比缩放）或保持与转码分辨率一致 | 减小封面加载流量 |

> **说明**：如果当前地域的数据万象截帧模板仅提供 `jpg` 输出，可在工作流中给截帧节点再串联一个「图片处理（转 WebP）」节点输出到 `posters/.../${InputName}.webp`；若不需要封面，也可直接在插件设置中关闭「自动生成视频封面」。

### 3.4 创建数据万象工作流

进入 **任务与工作流** -> **工作流管理** -> **创建工作流**：

1. **工作流名称**：`obsidian-video-pipeline`
2. **输入存储桶**：选择你的 COS 存储桶
3. **输入路径**：`/obsidian/temp/`（必须与插件的 `{存储路径前缀}/temp/` 保持一致，以 `/` 开头和结尾）
4. **格式匹配**：选择 **系统默认音视频过滤规则**（或勾选 `mp4, mov, m4v, mkv, avi, webm, 3gp, flv, ts, mts, mpeg, mpg`）
5. **添加并行处理节点**：
   - **节点 1：媒体处理 -> 音视频转码**
     - 转码模板：选择 `obsidian-720p-mp4`
     - 输出存储桶：当前存储桶
     - 目标路径与文件名：确保输入 `obsidian/temp/2026/12/<hash>.mov` 映射输出为：
       ```text
       obsidian/videos/2026/12/<hash>.mp4
       ```
       在工作流节点中填写目标路径 `/obsidian/videos/${InputPath}`、目标文件名 `${InputName}.mp4`（注意：部分控制台版本中 `${InputPath}` 包含输入路径前缀 `obsidian/temp/`，请务必使用下方第 7 步的「测试工作流」功能核对实际生成路径，若重复出现 `obsidian/temp/` 则调整目标路径表达式）。
   - **节点 2：媒体处理 -> 视频截帧**（与节点 1 并行挂在「输入」之后，这样封面失败不会阻塞视频转码！）
     - 截帧模板：选择 `obsidian-poster-webp`
     - 输出存储桶：当前存储桶
     - 目标路径：`/obsidian/posters/${InputPath}`
     - 目标文件名：`${InputName}.webp`（不要添加 `${Number}` 后缀，确保封面与视频文件名主体完全一致）
6. 保存并点击 **开启上传触发执行**（启用后约 5 分钟内生效）。
7. **验证工作流（强烈推荐）**：
   - 手动上传一个测试视频至 `obsidian/temp/2026/12/test_video.mov`。
   - 在工作流列表点击 **测试**，选择该文件执行一次。
   - 在 **工作流实例** 中确认成功生成了以下两个对象：
     - `obsidian/videos/2026/12/test_video.mp4`
     - `obsidian/posters/2026/12/test_video.webp`
   - 验证完成后手动删除测试文件即可。

---

## 4. 云端临时原视频清理配置

为了避免原始大视频长期占用 COS 存储费用，同时确保转码完成前不会误删唯一原文件，推荐采用 **双层保障机制**：

### 方案 A（内置自动清理，零额外配置）

插件自身持久化记录每个视频的转码任务：
- 在插件启动时及运行期间每 60 秒自动检查待处理任务。
- **仅当确认 `obsidian/videos/YYYY/MM/<hash>.mp4` 已成功生成且大小大于 0**（并等待封面生成或短暂宽限期）后，插件才会调用 COS `DELETE` 删除对应的 `obsidian/temp/YYYY/MM/<hash>.<ext>`。
- 若转码失败或超时，插件会保留 `temp/` 原视频，支持后续重新提交转码任务。
- 若删除临时文件时网络异常，插件会自动保留清理任务并在下次检查时重试。

### 方案 B（推荐叠加：COS 生命周期兜底规则）

为防止用户上传视频后长期未打开 Obsidian（或个别孤立临时文件残留），建议在 COS 控制台配置生命周期规则作为云端自动兜底：

1. 进入 COS 控制台 -> 目标存储桶 -> **基础配置** -> **生命周期** -> **添加规则**。
2. 规则名称：`clean-obsidian-temp-videos`
3. 匹配前缀：`obsidian/temp/`
4. 清理策略：对象创建 **7 天后自动删除**（7 天足够所有转码完成及人工排查异常）。
5. 可选：同时勾选「删除过期的分块上传碎片（7 天后）」，自动清理异常中断且未续传的分块碎片，进一步节省存储费用。

### 方案 C（可选：腾讯云 SCF 云函数即时清理）

如果你希望在手机上传视频并立即退出 Obsidian 后，云端也能在转码完成几秒内自动删除 `temp/` 原视频，可在腾讯云 SCF（无服务器云函数，按量计费几乎免费）中配置一个由 **COS `videos/` 目录 PutObject 事件触发** 的轻量函数：

1. 触发器：COS 触发器，监听前缀 `obsidian/videos/`、后缀 `.mp4`。
2. 函数逻辑：收到 `obsidian/videos/{YYYY}/{MM}/{hash}.mp4` 事件且文件大小 > 0 后，查询并删除 `obsidian/temp/{YYYY}/{MM}/{hash}.*` 下的同名原视频。

---

## 5. 与旧插件（Tencent COS for Imgur）的平滑切换

1. 使用相同的 `Bucket`、`Region` 和 `obsidian` 前缀。
2. 在插件设置页点击 **测试连接**，确认凭证、上传权限和公有读访问全部显示 `✓`。
3. 禁用旧插件（无需删除历史文件或修改旧笔记）。
4. 对包含旧远程链接和新本地附件的笔记执行「同步当前笔记媒体」，旧链接会被自动跳过并保留原样，仅同步新增本地媒体。
