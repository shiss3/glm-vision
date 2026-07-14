import Anthropic from "@anthropic-ai/sdk";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

// 默认模型优先级：显式 KIMI_VISION_MODEL > Claude Code 配的 SONNET 模型 > kimi-k2.7
export const DEFAULT_MODEL =
  process.env.KIMI_VISION_MODEL ||
  process.env.ANTHROPIC_DEFAULT_SONNET_MODEL ||
  "kimi-k2.7";

export const DEFAULT_MAX_TOKENS = Number(process.env.KIMI_VISION_MAX_TOKENS) || 1024;

export const DEFAULT_PROMPT = "请详细、准确地描述这张图片的内容。";

export type ImageMediaType = "image/jpeg" | "image/png" | "image/gif" | "image/webp";

export type ImageSource = {
  type: "base64";
  mediaType: ImageMediaType;
  data: string;
};

const KNOWN_IMAGE_TYPES: readonly string[] = [
  "image/jpeg",
  "image/png",
  "image/gif",
  "image/webp",
];

export function sanitizeMediaType(s: string | undefined): ImageMediaType {
  return s && KNOWN_IMAGE_TYPES.includes(s) ? (s as ImageMediaType) : "image/png";
}

export function guessMediaType(filename: string): ImageMediaType {
  switch (path.extname(filename).toLowerCase()) {
    case ".jpg":
    case ".jpeg":
      return "image/jpeg";
    case ".gif":
      return "image/gif";
    case ".webp":
      return "image/webp";
    default:
      return "image/png";
  }
}

/**
 * 把任意形式的图片输入解析成 base64 source。
 * 支持：本地文件路径、http(s) URL、data URL、纯 base64 字符串。
 */
export async function resolveImage(input: string): Promise<ImageSource> {
  const trimmed = input.trim();

  // data URL: data:image/png;base64,xxxx
  const dataUrl = trimmed.match(
    /^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/s,
  );
  if (dataUrl) {
    return {
      type: "base64",
      mediaType: sanitizeMediaType(dataUrl[1]),
      data: dataUrl[2].replace(/\s/g, ""),
    };
  }

  // http(s) URL：下载后转 base64
  if (/^https?:\/\//i.test(trimmed)) {
    const res = await fetch(trimmed);
    if (!res.ok) {
      throw new Error(`下载图片失败: HTTP ${res.status} ${res.statusText}`);
    }
    const buf = Buffer.from(await res.arrayBuffer());
    const ct = res.headers.get("content-type")?.split(";")[0].trim();
    return {
      type: "base64",
      mediaType: sanitizeMediaType(ct),
      data: buf.toString("base64"),
    };
  }

  // 本地文件路径
  try {
    if (fs.existsSync(trimmed) && fs.statSync(trimmed).isFile()) {
      const buf = fs.readFileSync(trimmed);
      return {
        type: "base64",
        mediaType: guessMediaType(trimmed),
        data: buf.toString("base64"),
      };
    }
  } catch {
    // 路径异常则继续往下当 base64 处理
  }

  // 纯 base64 字符串
  if (/^[A-Za-z0-9+/=\s]+$/.test(trimmed)) {
    return {
      type: "base64",
      mediaType: "image/png",
      data: trimmed.replace(/\s/g, ""),
    };
  }
  throw new Error(
    "无法识别的图片输入：既不是有效文件路径、URL、data URL，也不是合法 base64",
  );
}

/**
 * 识图调用的上游地址。
 * 代理场景下 ANTHROPIC_BASE_URL 指向代理自身(127.0.0.1:PORT)，
 * 识图必须绕过代理直连真实网关，故优先取 UPSTREAM_BASE_URL。
 */
export function resolveBaseURL(): string | undefined {
  return process.env.UPSTREAM_BASE_URL || process.env.ANTHROPIC_BASE_URL;
}

export function assertConfigured(): void {
  const token =
    process.env.ANTHROPIC_AUTH_TOKEN || process.env.ANTHROPIC_API_KEY;
  const baseURL = resolveBaseURL();
  if (!token || !baseURL) {
    throw new Error(
      "缺少环境变量 UPSTREAM_BASE_URL(或 ANTHROPIC_BASE_URL) / ANTHROPIC_AUTH_TOKEN(或 ANTHROPIC_API_KEY)。" +
        "MCP server 由 Claude Code 启动时会继承 settings.json 中的 env，请确认已在那里配置。",
    );
  }
}

// 会话级缓存：同一张图（同 model / prompt / maxTokens）不重复调用 LLM。
// key = sha256(model \0 maxTokens \0 prompt \0 base64data)
const descriptionCache = new Map<string, string>();

/** 调 kimi 视觉模型识图，返回文字描述。命中缓存不重复调用。 */
export async function describeImage(
  src: ImageSource,
  opts: { model: string; maxTokens: number; prompt: string },
): Promise<string> {
  const { model, maxTokens, prompt } = opts;

  const cacheKey = crypto
    .createHash("sha256")
    .update(`${model}\0${maxTokens}\0${prompt}\0${src.data}`)
    .digest("hex");

  const cached = descriptionCache.get(cacheKey);
  if (cached) {
    console.error("cache hit");
    return cached;
  }

  const client = new Anthropic({ baseURL: resolveBaseURL() });
  const message = await client.messages.create({
    model,
    max_tokens: maxTokens,
    messages: [
      {
        role: "user",
        content: [
          { type: "text", text: prompt },
          {
            type: "image",
            source: {
              type: "base64",
              media_type: src.mediaType,
              data: src.data,
            },
          },
        ],
      },
    ],
  });

  let text = "";
  if (Array.isArray(message.content)) {
    for (const block of message.content) {
      if (block.type === "text" && block.text) {
        text += block.text;
      }
    }
  }
  if (!text) {
    text = JSON.stringify(message);
  }

  descriptionCache.set(cacheKey, text);
  return text;
}
