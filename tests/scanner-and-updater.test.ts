import { describe, expect, it } from "vitest";
import {
  buildRemoteMediaMarkup,
  replaceMatchingReferencesInContent,
} from "../src/note/NoteUpdater";
import { resolveRelativeVaultPath, scanNoteMedia } from "../src/scanner/MediaScanner";

describe("MediaScanner", () => {
  it("recognizes Wiki, Markdown, and HTML local media references in exact document order", () => {
    const note = [
      "---",
      "cover: ![[frontmatter.jpg]]",
      "---",
      "",
      "日记开始：",
      "![[照片.jpg]]",
      "![[照片.jpg|300]]",
      "![[照片.jpg|300x200]]",
      "![[attachments/照片.jpg]]",
      "![[视频.mp4]]",
      "![](attachments/照片.png)",
      "![图片描述](attachments/照片.jpg)",
      "![](attachments/hello%20world.jpg)",
      "![](<attachments/my photo 2.png>)",
      `<img src="attachments/html_pic.jpg" alt="截图" width="480" height="320">`,
      `<video src="attachments/clip.mov" controls></video>`,
      `<audio src="attachments/voice.m4a" controls></audio>`,
    ].join("\n");

    const res = scanNoteMedia(note);
    expect(res.localMedia).toHaveLength(12);
    expect(res.localMedia.map((m) => m.decodedTarget)).toEqual([
      "照片.jpg",
      "照片.jpg",
      "照片.jpg",
      "attachments/照片.jpg",
      "视频.mp4",
      "attachments/照片.png",
      "attachments/照片.jpg",
      "attachments/hello world.jpg",
      "attachments/my photo 2.png",
      "attachments/html_pic.jpg",
      "attachments/clip.mov",
      "attachments/voice.m4a",
    ]);

    expect(res.localMedia[1].displayMeta).toEqual({ width: 300, height: undefined, alt: undefined });
    expect(res.localMedia[2].displayMeta).toEqual({ width: 300, height: 200, alt: undefined });
    expect(res.localMedia[6].displayMeta).toEqual({ alt: "图片描述" });
    expect(res.localMedia[9].displayMeta).toEqual({ alt: "截图", width: 480, height: 320 });
    expect(res.localMedia[10].category).toBe("video");
    expect(res.localMedia[11].category).toBe("audio");
  });

  it("skips remote links, code blocks, inline code, comments, plain links, and unsupported attachments", () => {
    const note = [
      "已同步图片：![](https://bucket.cos.ap-shanghai.myqcloud.com/obsidian/images/2026/12/a.webp)",
      `已同步视频：<video src="https://bucket.cos.ap-shanghai.myqcloud.com/obsidian/videos/2026/12/v.mp4" controls></video>`,
      "外部链接：![](https://example.com/pic.png)",
      "普通超链接：[查看图片](attachments/link_only.jpg) 和 [[wiki_link_only.jpg]]",
      "不支持附件：![[report.pdf]] ![[slides.pptx]] ![[archive.zip]]",
      "行内代码：`![[inline_code.jpg]]` 和 ``![](inline_code2.png)``",
      "```markdown",
      "![[fenced_code.jpg]]",
      "<video src=\"fenced_video.mp4\"></video>",
      "```",
      "~~~",
      "![](tilde_fenced.png)",
      "~~~",
      "<!-- ![[html_comment.jpg]] -->",
      "%% ![[obsidian_comment.jpg]] %%",
      "真正需要同步的：![[real_photo.jpg]]",
    ].join("\n");

    const res = scanNoteMedia(note);
    expect(res.localMedia).toHaveLength(1);
    expect(res.localMedia[0].decodedTarget).toBe("real_photo.jpg");
    expect(res.skippedRemoteCount).toBe(3);
    expect(res.skippedUnsupportedCount).toBe(3);
  });

  it("resolves relative paths correctly", () => {
    expect(resolveRelativeVaultPath("Daily/2026/12-28.md", "./img.jpg")).toBe("Daily/2026/img.jpg");
    expect(resolveRelativeVaultPath("Daily/2026/12-28.md", "../attachments/a.png")).toBe(
      "Daily/attachments/a.png"
    );
    expect(resolveRelativeVaultPath("note.md", "attachments/b.jpg")).toBe("attachments/b.jpg");
  });
});

describe("NoteUpdater markup & concurrent-edit-safe replacement", () => {
  it("builds standard Markdown image, single-line HTML video, and HTML audio tags", () => {
    const imgUrl = "https://b.cos.ap-shanghai.myqcloud.com/obsidian/images/2026/12/abc.webp";
    expect(buildRemoteMediaMarkup({ category: "image", remoteUrl: imgUrl })).toBe(`![](${imgUrl})`);
    expect(buildRemoteMediaMarkup({ category: "image", remoteUrl: imgUrl }, { width: 300 })).toBe(
      `![|300](${imgUrl})`
    );
    expect(
      buildRemoteMediaMarkup({ category: "image", remoteUrl: imgUrl }, { alt: "夕阳", width: 300, height: 200 })
    ).toBe(`![夕阳|300x200](${imgUrl})`);

    const vidUrl = "https://b.cos.ap-shanghai.myqcloud.com/obsidian/videos/2026/12/def.mp4";
    const posterUrl = "https://b.cos.ap-shanghai.myqcloud.com/obsidian/posters/2026/12/def.webp";
    expect(buildRemoteMediaMarkup({ category: "video", remoteUrl: vidUrl, posterUrl })).toBe(
      `<video src="${vidUrl}" poster="${posterUrl}" controls playsinline preload="none" style="max-width:100%;border-radius:8px;"></video>`
    );
    expect(buildRemoteMediaMarkup({ category: "video", remoteUrl: vidUrl })).toBe(
      `<video src="${vidUrl}" controls playsinline preload="none" style="max-width:100%;border-radius:8px;"></video>`
    );

    const audUrl = "https://b.cos.ap-shanghai.myqcloud.com/obsidian/audio/2026/12/ghi.m4a";
    expect(buildRemoteMediaMarkup({ category: "audio", remoteUrl: audUrl })).toBe(
      `<audio src="${audUrl}" controls preload="none"></audio>`
    );
  });

  it("protects concurrent user edits, never re-inserts deleted refs, and replaces duplicate occurrences", () => {
    // Suppose during upload the user added new paragraphs, deleted photo2.jpg, and kept two refs to photo1.jpg
    const liveNote = [
      "用户新增的标题段落",
      "",
      "  ![[photo1.jpg|400]]",
      "用户在上传期间新写的文字！",
      "![说明](photo1.jpg)",
      "```\n![[photo1.jpg]]\n```",
    ].join("\n");

    const url1 = "https://b.cos.ap-shanghai.myqcloud.com/obsidian/images/2026/12/hash1.webp";
    const r1 = replaceMatchingReferencesInContent(
      liveNote,
      (ref) => ref.decodedTarget === "photo1.jpg",
      { category: "image", remoteUrl: url1 }
    );

    expect(r1.replacedCount).toBe(2);
    expect(r1.updatedContent).toContain("用户新增的标题段落");
    expect(r1.updatedContent).toContain("用户在上传期间新写的文字！");
    expect(r1.updatedContent).toContain(`  ![|400](${url1})`);
    expect(r1.updatedContent).toContain(`![说明](${url1})`);
    // Code block untouched
    expect(r1.updatedContent).toContain("```\n![[photo1.jpg]]\n```");

    // Deleted photo2.jpg finishes uploading -> must NOT be re-inserted!
    const url2 = "https://b.cos.ap-shanghai.myqcloud.com/obsidian/images/2026/12/hash2.webp";
    const r2 = replaceMatchingReferencesInContent(
      r1.updatedContent,
      (ref) => ref.decodedTarget === "photo2.jpg",
      { category: "image", remoteUrl: url2 }
    );
    expect(r2.replacedCount).toBe(0);
    expect(r2.updatedContent).toBe(r1.updatedContent);

    // Idempotency: re-running scan finds zero local media
    expect(scanNoteMedia(r2.updatedContent).localMedia).toHaveLength(0);
  });
});
