/**
 * Plugin Settings Tab (PRD Section 13).
 * Implements Obsidian 1.13+ declarative `getSettingDefinitions()` for native settings search,
 * while retaining `display()` as a seamless fallback for Obsidian 1.11–1.12.
 */

import { App, PluginSettingTab, Setting, SettingDefinitionItem } from "obsidian";
import { CosClient } from "../cos/CosClient";
import type DailyMediaPlugin from "../main";
import { COS_REGIONS, DailyMediaSettings } from "../types";
import { normalizePathPrefix } from "../utils/format";

export class DailyMediaSettingTab extends PluginSettingTab {
  private readonly plugin: DailyMediaPlugin;

  constructor(app: App, plugin: DailyMediaPlugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  private buildRegionOptions(currentRegion: string): Record<string, string> {
    const options: Record<string, string> = {};
    for (const r of COS_REGIONS) {
      options[r.value] = r.label;
    }
    if (currentRegion && !options[currentRegion]) {
      options[currentRegion] = currentRegion;
    }
    return options;
  }

  override getControlValue(key: string): unknown {
    const settings = this.plugin.store.getSettings();
    return settings[key as keyof DailyMediaSettings];
  }

  override async setControlValue(key: string, value: unknown): Promise<void> {
    const k = key as keyof DailyMediaSettings;
    if (k === "bucket" && typeof value === "string") {
      await this.plugin.store.updateSettings({ bucket: value.trim() });
    } else if (k === "region" && typeof value === "string") {
      await this.plugin.store.updateSettings({ region: value });
    } else if (k === "pathPrefix" && typeof value === "string") {
      await this.plugin.store.updateSettings({ pathPrefix: normalizePathPrefix(value) });
    } else if (k === "enableImageCompression" && typeof value === "boolean") {
      await this.plugin.store.updateSettings({ enableImageCompression: value });
    } else if (k === "maxImageEdge" && typeof value === "number" && Number.isFinite(value) && value >= 64) {
      await this.plugin.store.updateSettings({ maxImageEdge: Math.round(value) });
    } else if (k === "imageQuality" && typeof value === "number" && Number.isFinite(value)) {
      await this.plugin.store.updateSettings({
        imageQuality: Math.min(100, Math.max(10, Math.round(value))),
      });
    } else if (
      k === "skipCompressionThresholdKB" &&
      typeof value === "number" &&
      Number.isFinite(value) &&
      value >= 0
    ) {
      await this.plugin.store.updateSettings({ skipCompressionThresholdKB: Math.round(value) });
    } else if (k === "enableCloudTranscode" && typeof value === "boolean") {
      await this.plugin.store.updateSettings({ enableCloudTranscode: value });
    } else if (k === "autoGeneratePoster" && typeof value === "boolean") {
      await this.plugin.store.updateSettings({ autoGeneratePoster: value });
    } else if (k === "desktopAutoUpload" && typeof value === "boolean") {
      await this.plugin.store.updateSettings({ desktopAutoUpload: value });
    } else if (k === "cleanLocalAfterUpload" && typeof value === "boolean") {
      await this.plugin.store.updateSettings({ cleanLocalAfterUpload: value });
    }
  }

  private renderSecretIdControl(setting: Setting): void {
    const creds = this.plugin.credentials.getCredentials();
    setting.addText((text) =>
      text
        .setPlaceholder("AKIDxxxxxxxxxxxxxxxx")
        .setValue(creds.secretId)
        .onChange((value) => {
          this.plugin.credentials.setSecretId(value);
        })
    );
  }

  private renderSecretKeyControl(setting: Setting): void {
    const creds = this.plugin.credentials.getCredentials();
    setting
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
  }

  private renderTestConnectionControl(setting: Setting, resultParent: HTMLElement): void {
    const testResultEl = resultParent.createDiv({ cls: ["odm-test-result", "odm-hidden"] });
    setting.addButton((btn) =>
      btn
        .setButtonText("测试连接")
        .setCta()
        .onClick(async () => {
          btn.setDisabled(true);
          btn.setButtonText("正在测试...");
          testResultEl.removeClass("odm-hidden", "odm-test-ok", "odm-test-error");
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
            const detailLines = result.details.length > 0 ? `\n${result.details.join("\n")}` : "";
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
  }

  override getSettingDefinitions(): SettingDefinitionItem[] {
    const settings = this.plugin.store.getSettings();
    const regionOptions = this.buildRegionOptions(settings.region);

    return [
      {
        type: "group",
        cls: "odm-settings",
        items: [
          {
            name: "SecretId",
            desc: "腾讯云 API 密钥 SecretId（仅保存在当前设备本地，不写入插件配置文件）",
            aliases: ["COS", "Tencent", "secret", "key"],
            render: (setting) => {
              this.renderSecretIdControl(setting);
            },
          },
          {
            name: "SecretKey",
            desc: "腾讯云 API 密钥 SecretKey（默认隐藏，仅保存在当前设备本地）",
            aliases: ["COS", "Tencent", "secret", "password"],
            render: (setting) => {
              this.renderSecretKeyControl(setting);
            },
          },
          {
            name: "Bucket",
            desc: "完整存储桶名称（例如 my-bucket-1250000000）",
            aliases: ["COS", "Tencent", "存储桶"],
            control: {
              type: "text",
              key: "bucket",
              placeholder: "bucket-1250000000",
            },
          },
          {
            name: "Region",
            desc: "COS 存储桶所在地域",
            aliases: ["COS", "地域"],
            control: {
              type: "dropdown",
              key: "region",
              options: regionOptions,
              defaultValue: "ap-shanghai",
            },
          },
          {
            name: "存储路径前缀",
            desc: "云端文件根目录（默认 obsidian，沿用历史目录结构）",
            aliases: ["prefix", "folder", "path"],
            control: {
              type: "text",
              key: "pathPrefix",
              placeholder: "obsidian",
              defaultValue: "obsidian",
            },
          },
          {
            name: "测试连接",
            desc: "验证身份凭证、存储桶权限及公有读访问是否正常，测试后自动清理临时文件",
            aliases: ["test", "connection", "verify"],
            render: (setting) => {
              this.renderTestConnectionControl(setting, setting.settingEl.parentElement ?? setting.settingEl);
            },
          },
        ],
      },
      {
        type: "group",
        heading: "图片处理",
        items: [
          {
            name: "启用图片压缩",
            desc: "上传前在本地将静态图片压缩为 WebP；关闭后将原样上传",
            aliases: ["image", "compress", "webp"],
            control: {
              type: "toggle",
              key: "enableImageCompression",
              defaultValue: true,
            },
          },
          {
            name: "图片最长边（px）",
            desc: "超过该尺寸时按原始比例缩小，不放大小尺寸图片（默认 1920）",
            aliases: ["max edge", "resize", "width", "height"],
            control: {
              type: "number",
              key: "maxImageEdge",
              placeholder: "1920",
              min: 64,
              max: 10000,
              defaultValue: 1920,
            },
          },
          {
            name: "WebP 压缩质量（%）",
            desc: "数值越低体积越小，推荐 75% - 85%（默认 80%）",
            aliases: ["quality", "webp"],
            control: {
              type: "slider",
              key: "imageQuality",
              min: 10,
              max: 100,
              step: 1,
              defaultValue: 80,
            },
          },
          {
            name: "跳过压缩阈值（KB）",
            desc: "小于该体积的图片直接上传原文件（默认 300）",
            aliases: ["threshold", "skip"],
            control: {
              type: "number",
              key: "skipCompressionThresholdKB",
              placeholder: "300",
              min: 0,
              max: 51200,
              defaultValue: 300,
            },
          },
        ],
      },
      {
        type: "group",
        heading: "视频处理",
        items: [
          {
            name: "启用云端转码",
            desc: "开启后上传至 temp 目录触发数据万象云端转码；关闭后直接原样上传至 videos 目录",
            aliases: ["video", "transcode", "CI"],
            control: {
              type: "toggle",
              key: "enableCloudTranscode",
              defaultValue: true,
            },
          },
          {
            name: "自动生成视频封面",
            desc: "在 video 标签中写入云端截帧封面（poster 属性）；关闭后不生成 poster 属性",
            aliases: ["poster", "thumbnail", "cover"],
            control: {
              type: "toggle",
              key: "autoGeneratePoster",
              defaultValue: true,
            },
          },
        ],
      },
      {
        type: "group",
        heading: "上传行为",
        items: [
          {
            name: "桌面端粘贴、拖拽自动上传",
            desc: "在 Mac/Windows 粘贴截图或拖拽媒体文件时自动后台压缩并上传（移动端始终为手动同步）",
            aliases: ["paste", "drop", "auto upload"],
            control: {
              type: "toggle",
              key: "desktopAutoUpload",
              defaultValue: true,
            },
          },
          {
            name: "上传成功后清理本地附件",
            desc: "确认上传、替换及无其他笔记引用后，将本地附件移入 Obsidian 回收站",
            aliases: ["cleanup", "trash", "delete local"],
            control: {
              type: "toggle",
              key: "cleanLocalAfterUpload",
              defaultValue: true,
            },
          },
        ],
      },
    ];
  }

  /**
   * Fallback renderer for Obsidian versions prior to 1.13.0.
   * On Obsidian 1.13.0+, Obsidian renders declaratively from `getSettingDefinitions()`.
   */
  override display(): void {
    const { containerEl } = this;
    containerEl.empty();
    containerEl.addClass("odm-settings");

    const settings = this.plugin.store.getSettings();

    const secretIdSetting = new Setting(containerEl)
      .setName("SecretId")
      .setDesc("腾讯云 API 密钥 SecretId（仅保存在当前设备本地，不写入插件配置文件）");
    this.renderSecretIdControl(secretIdSetting);

    const secretKeySetting = new Setting(containerEl)
      .setName("SecretKey")
      .setDesc("腾讯云 API 密钥 SecretKey（默认隐藏，仅保存在当前设备本地）");
    this.renderSecretKeyControl(secretKeySetting);

    new Setting(containerEl)
      .setName("Bucket")
      .setDesc("完整存储桶名称（例如 my-bucket-1250000000）")
      .addText((text) =>
        text
          .setPlaceholder("bucket-1250000000")
          .setValue(settings.bucket)
          .onChange(async (value) => {
            await this.setControlValue("bucket", value);
          })
      );

    new Setting(containerEl)
      .setName("Region")
      .setDesc("COS 存储桶所在地域")
      .addDropdown((dropdown) => {
        dropdown.addOptions(this.buildRegionOptions(settings.region));
        dropdown.setValue(settings.region || "ap-shanghai").onChange(async (value) => {
          await this.setControlValue("region", value);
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
            await this.setControlValue("pathPrefix", value);
          })
      );

    const testSetting = new Setting(containerEl)
      .setName("测试连接")
      .setDesc("验证身份凭证、存储桶权限及公有读访问是否正常，测试后自动清理临时文件");
    this.renderTestConnectionControl(testSetting, containerEl);

    new Setting(containerEl).setName("图片处理").setHeading();

    new Setting(containerEl)
      .setName("启用图片压缩")
      .setDesc("上传前在本地将静态图片压缩为 WebP；关闭后将原样上传")
      .addToggle((toggle) =>
        toggle.setValue(settings.enableImageCompression).onChange(async (value) => {
          await this.setControlValue("enableImageCompression", value);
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
            await this.setControlValue("maxImageEdge", parseInt(value, 10));
          });
      });

    const qualitySetting = new Setting(containerEl)
      .setName(`WebP 压缩质量（${settings.imageQuality}%）`)
      .setDesc("数值越低体积越小，推荐 75% - 85%（默认 80%）");

    qualitySetting.addSlider((slider) =>
      slider
        .setLimits(10, 100, 1)
        .setValue(settings.imageQuality)
        .onChange(async (value) => {
          qualitySetting.setName(`WebP 压缩质量（${value}%）`);
          await this.setControlValue("imageQuality", value);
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
            await this.setControlValue("skipCompressionThresholdKB", parseInt(value, 10));
          });
      });

    new Setting(containerEl).setName("视频处理").setHeading();

    new Setting(containerEl)
      .setName("启用云端转码")
      .setDesc("开启后上传至 temp 目录触发数据万象云端转码；关闭后直接原样上传至 videos 目录")
      .addToggle((toggle) =>
        toggle.setValue(settings.enableCloudTranscode).onChange(async (value) => {
          await this.setControlValue("enableCloudTranscode", value);
        })
      );

    new Setting(containerEl)
      .setName("自动生成视频封面")
      .setDesc("在 video 标签中写入云端截帧封面（poster 属性）；关闭后不生成 poster 属性")
      .addToggle((toggle) =>
        toggle.setValue(settings.autoGeneratePoster).onChange(async (value) => {
          await this.setControlValue("autoGeneratePoster", value);
        })
      );

    new Setting(containerEl).setName("上传行为").setHeading();

    new Setting(containerEl)
      .setName("桌面端粘贴、拖拽自动上传")
      .setDesc("在 Mac/Windows 粘贴截图或拖拽媒体文件时自动后台压缩并上传（移动端始终为手动同步）")
      .addToggle((toggle) =>
        toggle.setValue(settings.desktopAutoUpload).onChange(async (value) => {
          await this.setControlValue("desktopAutoUpload", value);
        })
      );

    new Setting(containerEl)
      .setName("上传成功后清理本地附件")
      .setDesc("确认上传、替换及无其他笔记引用后，将本地附件移入 Obsidian 回收站")
      .addToggle((toggle) =>
        toggle.setValue(settings.cleanLocalAfterUpload).onChange(async (value) => {
          await this.setControlValue("cleanLocalAfterUpload", value);
        })
      );
  }
}
