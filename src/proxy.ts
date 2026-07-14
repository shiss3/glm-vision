#!/usr/bin/env node
/*
 * 反向代理：兜底处理用户手动粘贴的图片。
 *
 * Claude Code -> 本代理(127.0.0.1:PORT) -> 方舟网关(UPSTREAM_BASE_URL)
 *
 * 只做两件事：
 *   1. 入参：遍历 /v1/messages body，把所有 type:image 块调 kimi 识图后
 *      替换成 type:text。glm-5.2 永远只收 text，不报错。
 *   2. 出参：SSE 流式响应原样直通透传，一字不改。
 *
 * 识图调用走 UPSTREAM_BASE_URL（直连上游，绕过代理自身），避免循环。
 * 无图请求 fast-path 透传，零 parse 开销。
 */
import http from "node:http";
import { Readable } from "node:stream";
import {
  DEFAULT_MAX_TOKENS,
  DEFAULT_MODEL,
  DEFAULT_PROMPT,
  assertConfigured,
  describeImage,
  sanitizeMediaType,
  type ImageSource,
} from "./vision.js";

const PORT = Number(process.env.KIMI_PROXY_PORT) || 8788;
const UPSTREAM = process.env.UPSTREAM_BASE_URL;
const MODEL = DEFAULT_MODEL;
const MAX_TOKENS = DEFAULT_MAX_TOKENS;
const PROMPT = process.env.KIMI_VISION_PROXY_PROMPT || DEFAULT_PROMPT;

if (!UPSTREAM) {
  console.error(
    "缺少 UPSTREAM_BASE_URL：请把原方舟网关地址（原 ANTHROPIC_BASE_URL 的值）填入该环境变量。",
  );
  process.exit(1);
}
assertConfigured();

/** image block -> text block。失败降级为错误提示 text，绝不把 image 漏给上游。 */
async function rewriteImageBlock(block: any): Promise<any> {
  const source = block.source || {};
  let src: ImageSource;
  if (source.type === "url" && typeof source.url === "string") {
    const r = await fetch(source.url);
    const buf = Buffer.from(await r.arrayBuffer());
    const ct = r.headers.get("content-type")?.split(";")[0].trim();
    src = {
      type: "base64",
      mediaType: sanitizeMediaType(ct),
      data: buf.toString("base64"),
    };
  } else {
    src = {
      type: "base64",
      mediaType: sanitizeMediaType(source.media_type),
      data: source.data,
    };
  }

  try {
    const desc = await describeImage(src, {
      model: MODEL,
      maxTokens: MAX_TOKENS,
      prompt: PROMPT,
    });
    return { type: "text", text: `[图片描述] ${desc}` };
  } catch (e: any) {
    return {
      type: "text",
      text: `[图片识别失败: ${e?.message || String(e)}]`,
    };
  }
}

/** 就地改写 body：messages[].content[] 与 system 数组里的 image 块。 */
async function rewriteBody(body: any): Promise<void> {
  const msgs = body?.messages;
  if (Array.isArray(msgs)) {
    for (const msg of msgs) {
      if (Array.isArray(msg.content)) {
        msg.content = await Promise.all(
          msg.content.map((b: any) =>
            b?.type === "image" ? rewriteImageBlock(b) : b,
          ),
        );
      }
    }
  }
  if (Array.isArray(body?.system)) {
    body.system = await Promise.all(
      body.system.map((b: any) => (b?.type === "image" ? rewriteImageBlock(b) : b)),
    );
  }
}

// 逐跳头部：转发时丢弃，交由 fetch / Node 自管。
const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "upgrade",
  "host",
  "content-length",
  "content-encoding",
  "transfer-encoding",
]);

const server = http.createServer(async (req, res) => {
  try {
    const chunks: Buffer[] = [];
    for await (const c of req) {
      chunks.push(typeof c === "string" ? Buffer.from(c) : c);
    }
    const raw = Buffer.concat(chunks);

    let outBody: Buffer | undefined =
      req.method === "GET" || req.method === "HEAD" ? undefined : raw;

    // fast-path：非 JSON 或不含 image 块的请求直接透传原文
    const ct = (req.headers["content-type"] || "").toLowerCase();
    if (
      req.method === "POST" &&
      ct.includes("json") &&
      raw.length > 0 &&
      raw.includes('"image"')
    ) {
      try {
        const body = JSON.parse(raw.toString("utf8"));
        await rewriteBody(body);
        outBody = Buffer.from(JSON.stringify(body), "utf8");
      } catch {
        // parse 失败则透传原文
      }
    }

    const url = UPSTREAM.replace(/\/+$/, "") + req.url;

    const upHeaders: Record<string, string> = {};
    for (const [k, v] of Object.entries(req.headers)) {
      if (v == null || HOP_BY_HOP.has(k.toLowerCase())) continue;
      upHeaders[k] = Array.isArray(v) ? v.join(", ") : v;
    }

    const up = await fetch(url, {
      method: req.method,
      headers: upHeaders,
      body: outBody,
    });

    const respHeaders: Record<string, string> = {};
    up.headers.forEach((v, k) => {
      if (!HOP_BY_HOP.has(k.toLowerCase())) respHeaders[k] = v;
    });
    res.writeHead(up.status, respHeaders);

    if (up.body) {
      Readable.fromWeb(up.body as any).pipe(res);
    } else {
      res.end();
    }
  } catch (e: any) {
    if (!res.headersSent) {
      res.writeHead(502, { "content-type": "text/plain; charset=utf-8" });
    }
    res.end(`[kimi-vision-proxy] error: ${e?.message || String(e)}`);
  }
});

server.listen(PORT, "127.0.0.1", () => {
  console.error(
    `[kimi-vision-proxy] listening http://127.0.0.1:${PORT} -> ${UPSTREAM}`,
  );
});
