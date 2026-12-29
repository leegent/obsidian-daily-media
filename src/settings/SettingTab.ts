/**
 * Plugin Settings Tab (PRD Section 13).
 * Follows the clean, minimal configuration layout of Tencent COS for Imgur while separating
 * SecretId/SecretKey into device-local CredentialStore.
 */

import { App, PluginSettingTab, Setting } from "obsidian";
import { CosClient } from "../cos/CosClient";
import type DailyMediaPlugin from "../main";
import { COS_REGIONS } from "../types";
import { normalizePathPrefix } from "../utils/format";

export class DailyMediaSettingTab extends PluginSettingTab {
  private readonly plugin: DailyMediaPlugin;

  constructor(app: App, plugin: DailyMediaPlugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display(): void {
    const { containerEl } = this;
    containerEl.empty();
    containerEl.addClass("odm-settings");

    const settings = this.plugin.store.getSettings();
    const creds = this.plugin.credentials.getCredentials();

    // =========================================================================
    // 1. 腾讯云 COS 配置 (PRD 13.1)
    // =========================================================================
    containerEl.createEl("h2", { text: "腾讯云 COS 配置" });

    new Setting(containerEl)
      .setName("SecretId")
      .setDesc("腾讯云 API 密钥 SecretId（仅保存在当前设备本地，不写入插件配置文件）")
      .addText((text) =>
        text
          .setPlaceholder("AKIDxxxxxxxxxxxxxxxx")
          .setValue(creds.secretId)
          .onChange((value) => {
            this.plugin.credentials.setSecretId(value);
          })
      );

    new Setting(containerEl)
      .setName("SecretKey")
      .setDesc("腾讯云 API 密钥 SecretKey（默认隐藏，仅保存在当前设备本地）")
      .addText((text) => {
        text.inputEl.type = "password";
        text.inputEl.autocomplete = "off";
        text
          .setPlaceholder("请输入 SecretKey")
          .setValue(creds.secretKey)
          .onChange((value) => {
            this.plugin.credentials.setSecretKey(value);
          });
      })
      .addExtraButton((btn) => {
        let visible = false;
        btn
          .setIcon("eye")
          .setTooltip("显示/隐藏 SecretKey")
          .onClick(() => {
            visible = !visible;
            const input = btn.extraSettingsEl.parentElement?.querySelector("input");
            if (input) {
              input.type = visible ? "text" : "password";
            }
            btn.setIcon(visible ? "eye-off" : "eye");
          });
      });

    new Setting(containerEl)
      .setName("Bucket")
      .setDesc("完整存储桶名称（例如 my-bucket-1250000000）")
      .addText((text) =>
        text
          .setPlaceholder("bucket-1250000000")
          .setValue(settings.bucket)
          .onChange(async (value) => {
            await this.plugin.store.updateSettings({ bucket: value.trim() });
          })
      );

    new Setting(containerEl)
      .setName("Region")
      .setDesc("COS 存储桶所在地域")
      .addDropdown((dropdown) => {
        for (const r of COS_REGIONS) {
          dropdown.addOption(r.value, r.label);
        }
        // Preserve custom region value if user previously configured one outside preset list
        if (settings.region && !COS_REGIONS.some((r) => r.value === settings.region)) {
          dropdown.addOption(settings.region, settings.region);
        }
        dropdown.setValue(settings.region || "ap-shanghai").onChange(async (value) => {
          await this.plugin.store.updateSettings({ region: value });
        });
      });

    new Setting(containerEl)
      .setName("存储路径前缀")
      .setDesc("云端文件根目录（默认 obsidian，沿用历史目录结构）")
      .addText((text) =>
        text
          .setPlaceholder("obsidian")
          .setValue(settings.pathPrefix)
          .onChange(async (value) => {
            await this.plugin.store.updateSettings({
              pathPrefix: normalizePathPrefix(value),
            });
          })
      );

    const testResultEl = containerEl.createDiv({ cls: "odm-test-result" });
    testResultEl.style.display = "none";

    new Setting(containerEl)
      .setName("测试连接")
      .setDesc("验证身份凭证、存储桶权限及公有读访问是否正常，测试后自动清理临时文件")
      .addButton((btn) =>
        btn
          .setButtonText("测试连接")
          .setCta()
          .onClick(async () => {
            btn.setDisabled(true);
            btn.setButtonText("正在测试...");
            testResultEl.style.display = "block";
            testResultEl.removeClass("odm-test-ok", "odm-test-error");
            testResultEl.setText("正在验证腾讯云 COS 配置...");

            try {
              const latestSettings = this.plugin.store.getSettings();
              const latestCreds = this.plugin.credentials.getCredentials();
              const client = new CosClient({
                secretId: latestCreds.secretId,
                secretKey: latestCreds.secretKey,
                bucket: latestSettings.bucket,
                region: latestSettings.region,
                pathPrefix: latestSettings.pathPrefix,
              });
              const result = await client.testConnection();
              testResultEl.addClass(result.ok ? "odm-test-ok" : "odm-test-error");
              const detailLines =
                result.details.length > 0 ? `\n${result.details.join("\n")}` : "";
              testResultEl.setText(`${result.message}${detailLines}`);
            } catch (err) {
              const msg = err instanceof Error ? err.message : String(err);
              testResultEl.addClass("odm-test-error");
              testResultEl.setText(`测试连接异常：${msg}`);
            } finally {
              btn.setDisabled(false);
              btn.setButtonText("测试连接");
            }
          })
      );

    // =========================================================================
    // 2. 图片处理 (PRD 13.2)
    // =========================================================================
    containerEl.createEl("h2", { text: "图片处理" });

    new Setting(containerEl)
      .setName("启用图片压缩")
      .setDesc("上传前在本地将静态图片压缩为 WebP；关闭后将原样上传")
      .addToggle((toggle) =>
        toggle.setValue(settings.enableImageCompression).onChange(async (value) => {
          await this.plugin.store.updateSettings({ enableImageCompression: value });
        })
      );

    new Setting(containerEl)
      .setName("图片最长边（px）")
      .setDesc("超过该尺寸时按原始比例缩小，不放大小尺寸图片（默认 1920）")
      .addText((text) => {
        text.inputEl.type = "number";
        text.inputEl.min = "64";
        text.inputEl.max = "10000";
        text
          .setPlaceholder("1920")
          .setValue(String(settings.maxImageEdge))
          .onChange(async (value) => {
            const parsed = parseInt(value, 10);
            if (Number.isFinite(parsed) && parsed >= 64) {
              await this.plugin.store.updateSettings({ maxImageEdge: parsed });
            }
          });
      });

    const qualitySetting = new Setting(containerEl)
      .setName(`WebP 压缩质量（${settings.imageQuality}%）`)
      .setDesc("数值越低体积越小，推荐 75% - 85%（默认 80%）");

    qualitySetting.addSlider((slider) =>
      slider
        .setLimits(10, 100, 1)
        .setValue(settings.imageQuality)
        .setDynamicTooltip()
        .onChange(async (value) => {
          qualitySetting.setName(`WebP 压缩质量（${value}%）`);
          await this.plugin.store.updateSettings({ imageQuality: value });
        })
    );

    new Setting(containerEl)
      .setName("跳过压缩阈值（KB）")
      .setDesc("小于该体积的图片直接上传原文件（默认 300）")
      .addText((text) => {
        text.inputEl.type = "number";
        text.inputEl.min = "0";
        text.inputEl.max = "51200";
        text
          .setPlaceholder("300")
          .setValue(String(settings.skipCompressionThresholdKB))
          .onChange(async (value) => {
            const parsed = parseInt(value, 10);
            if (Number.isFinite(parsed) && parsed >= 0) {
              await this.plugin.store.updateSettings({ skipCompressionThresholdKB: parsed });
            }
          });
      });

    // =========================================================================
    // 3. 视频处理 (PRD 13.3)
    // =========================================================================
    containerEl.createEl("h2", { text: "视频处理" });

    new Setting(containerEl)
      .setName("启用云端转码")
      .setDesc("开启后上传至 temp 目录触发数据万象云端转码；关闭后直接原样上传至 videos 目录")
      .addToggle((toggle) =>
        toggle.setValue(settings.enableCloudTranscode).onChange(async (value) => {
          await this.plugin.store.updateSettings({ enableCloudTranscode: value });
        })
      );

    new Setting(containerEl)
      .setName("自动生成视频封面")
      .setDesc("在 video 标签中写入云端截帧封面（poster 属性）；关闭后不生成 poster 属性")
      .addToggle((toggle) =>
        toggle.setValue(settings.autoGeneratePoster).onChange(async (value) => {
          await this.plugin.store.updateSettings({ autoGeneratePoster: value });
        })
      );

    // =========================================================================
    // 4. 上传行为 (PRD 13.4)
    // =========================================================================
    containerEl.createEl("h2", { text: "上传行为" });

    new Setting(containerEl)
      .setName("桌面端粘贴、拖拽自动上传")
      .setDesc("在 Mac/Windows 粘贴截图或拖拽媒体文件时自动后台压缩并上传（移动端始终为手动同步）")
      .addToggle((toggle) =>
        toggle.setValue(settings.desktopAutoUpload).onChange(async (value) => {
          await this.plugin.store.updateSettings({ desktopAutoUpload: value });
        })
      );

    new Setting(containerEl)
      .setName("上传成功后清理本地附件")
      .setDesc("确认上传、替换及无其他笔记引用后，将本地附件移入 Obsidian 回收站")
      .addToggle((toggle) =>
        toggle.setValue(settings.cleanLocalAfterUpload).onChange(async (value) => {
          await this.plugin.store.updateSettings({ cleanLocalAfterUpload: value });
        })
      );
  }
}
