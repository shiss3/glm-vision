#!/usr/bin/env node
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import {
  DEFAULT_MAX_TOKENS,
  DEFAULT_MODEL,
  DEFAULT_PROMPT,
  assertConfigured,
  describeImage,
  resolveImage,
} from "./vision.js";

const server = new Server(
  { name: "kimi-vision-mcp", version: "1.0.0" },
  { capabilities: { tools: {} } },
);

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    {
      name: "describe_image",
      description:
        "通过 Kimi 视觉模型识别图片并返回文字描述。当前模型（如 glm-5.2）不支持识图，或 playwright/浏览器截图后需要理解画面内容时调用。" +
        "image 参数支持：本地文件路径、http(s) URL、data URL（data:image/...;base64,...）、或纯 base64 字符串。",
      inputSchema: {
        type: "object",
        properties: {
          image: {
            type: "string",
            description:
              "图片：本地路径 / URL / data URL / 纯 base64。playwright 截图存盘后传路径最省 token。",
          },
          prompt: {
            type: "string",
            description: "识图指令，例如「描述页面布局」「这个按钮文字是什么」。",
          },
          model: {
            type: "string",
            description: "覆盖默认识图模型（默认 kimi-k2.7）。",
          },
          max_tokens: {
            type: "integer",
            description: "返回描述的最大 token 数，默认 1024。",
          },
        },
        required: ["image"],
      },
    },
  ],
}));

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  if (request.params.name !== "describe_image") {
    throw new Error(`未知工具: ${request.params.name}`);
  }

  const args = request.params.arguments ?? {};
  const image = args.image;
  if (typeof image !== "string" || !image.trim()) {
    throw new Error("参数 image 必填且为非空字符串");
  }

  assertConfigured();

  const model = (args.model as string) || DEFAULT_MODEL;
  const maxTokens = Number(args.max_tokens) || DEFAULT_MAX_TOKENS;
  const prompt = (args.prompt as string) || DEFAULT_PROMPT;

  const src = await resolveImage(image);
  const text = await describeImage(src, { model, maxTokens, prompt });

  return {
    content: [{ type: "text", text }],
  };
});

const transport = new StdioServerTransport();
await server.connect(transport);
