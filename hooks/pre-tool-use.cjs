#!/usr/bin/env node
/*
 * PreToolUse hook：阻止图片进入 Claude Code 上下文。
 * 背景：当前默认模型 glm-5.2（haiku 档）不支持视觉，图片一旦进上下文，
 *       每轮请求都会重发并报错，且事后无法清除（只能 /clear）。
 *
 * 拦截两类：
 *   1) Read 读图片文件 → block，提示改用 mcp__kimi-vision__describe_image
 *   2) 截图工具未传存盘参数 → block，提示补上 filePath/filename 存盘
 *
 * block 机制：退出码 2 + stderr 文本（Claude Code 会把 stderr 反馈给模型让其重试）。
 * 放行：退出码 0 且无输出。
 */
"use strict";

const SCREENSHOT_TOOLS = {
  "mcp__chrome-devtools-mcp__take_screenshot": ["filePath"],
  "mcp__playwright__browser_take_screenshot": ["filename"],
};

const IMAGE_EXT = /\.(png|jpe?g|gif|webp|bmp|tiff?|svg|heic|avif)$/i;

function block(reason) {
  console.error(reason);
  process.exit(2);
}

let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (c) => (buf += c));
process.stdin.on("end", () => {
  let data;
  try {
    data = JSON.parse(buf);
  } catch (e) {
    // 输入无法解析，不阻断正常流程
    process.exit(0);
  }

  const tool = data.tool_name || "";
  const input = data.tool_input || {};

  // 1) Read 读图片
  if (tool === "Read") {
    const fp = typeof input.file_path === "string" ? input.file_path : "";
    if (fp && IMAGE_EXT.test(fp)) {
      block(
        "当前默认模型 glm-5.2 不支持图片：禁止用 Read 读图片（图片进上下文会导致每轮报错）。\n" +
          '改用 mcp__kimi-vision__describe_image 工具传文件路径识图：\n' +
          `  image: "${fp}"\n` +
          "若只需要文件名等元信息，用 Glob/Bash 查询，不要 Read 图像内容。"
      );
    }
    process.exit(0);
  }

  // 2) 截图工具未传存盘参数
  const saveParams = SCREENSHOT_TOOLS[tool];
  if (saveParams) {
    const hasSave = saveParams.some(
      (p) => typeof input[p] === "string" && input[p].trim() !== ""
    );
    if (!hasSave) {
      block(
        `当前默认模型 glm-5.2 不支持图片：截图必须存盘，不能返回到上下文。\n` +
          `请重试 ${tool} 并传入存盘参数 ${saveParams.join(" / ")}（例如 D:/screenshots/shot.png），\n` +
          "然后用 mcp__kimi-vision__describe_image 传该路径识别图片内容。"
      );
    }
    process.exit(0);
  }

  process.exit(0);
});