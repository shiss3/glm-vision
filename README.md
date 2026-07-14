# kimi-vision-mcp

给不支持视觉的主力模型（如 `glm-5.2`）增加识图能力。两部分：

- **MCP server**（`describe_image`）：模型主动调用，把图片交给视觉模型（`doubao-seed-2.0-pro`）识图返回文字。
- **反向代理**：兜底用户**手动粘贴**的图片--hook 拦不住的盲区。在 Claude Code 与方舟网关之间插一层，把请求体里所有 `type:"image"` 块调视觉模型识图后换成 `type:"text"`，glm 永远只收 text，不报错。

## 原理

复用 Claude Code 已配置的 Anthropic 兼容网关（火山方舟 AgentPlan，1:1 兼容 `/v1/messages`）：

- 视觉模型：`doubao-seed-2.0-pro`（plan 内**唯一**真视觉模型；`kimi-k2.7-code`/`glm-5.2`/`DeepSeek-V4-Pro` 均不支持视觉）
- MCP server 作为 Claude Code 子进程，自动继承 settings.json 的 env

## 关键配置清单

共 3 个配置文件 + 1 个代理启动命令：

| 配置点 | 文件 | 关键项 |
|---|---|---|
| CC + MCP 运行 env | `~/.claude/settings.json` 的 `env` | `ANTHROPIC_BASE_URL`(=代理地址), `UPSTREAM_BASE_URL`(=方舟地址), `ANTHROPIC_AUTH_TOKEN`, 模型映射 |
| 图片拦截 hook | `~/.claude/settings.json` 的 `hooks.PreToolUse` | `pre-tool-use.cjs` 绝对路径 |
| MCP server | `~/.claude.json` 的 `mcpServers.kimi-vision` | `args`(=`dist/index.js` 绝对路径), `env.KIMI_VISION_MODEL`(=`doubao-seed-2.0-pro`) |
| 反向代理 | 独立终端启动命令 | env: `UPSTREAM_BASE_URL`, `ANTHROPIC_AUTH_TOKEN`, `KIMI_VISION_MODEL` |
| 软规则（可选）| 项目 `CLAUDE.md` | 禁 Read 图 / 截图存盘 / 用 describe_image |

关键环境变量：

| 变量 | 值 | 谁读 |
|---|---|---|
| `ANTHROPIC_BASE_URL` | `http://127.0.0.1:8788` | CC（走代理）|
| `UPSTREAM_BASE_URL` | `https://ark.cn-beijing.volces.com/api/plan` | 代理 + MCP 识图（直连上游，绕过代理）|
| `ANTHROPIC_AUTH_TOKEN` | 方舟 token | 代理 + CC + MCP |
| `KIMI_VISION_MODEL` | `doubao-seed-2.0-pro` | MCP（per-server env）+ 代理（启动命令）|

> **`UPSTREAM_BASE_URL` 的作用**：代理模式下 `ANTHROPIC_BASE_URL` 指向代理自身，识图（MCP + 代理自用调视觉模型）必须绕过代理直连上游，故走 `UPSTREAM_BASE_URL`，否则死循环。
>
> **`KIMI_VISION_MODEL` 必须显式传给代理**：代理是独立进程，读不到 `~/.claude.json` 的 per-server env；不传会落到 `kimi-k2.7-code` -> 识图 400。

## 安装

需要 Node.js ≥ 18（内置 `fetch`）。

```bash
cd <MCP_DIR>
npm install
npm run build
```

产物：`dist/index.js`（MCP）、`dist/proxy.js`（反向代理）。

## 接入 Claude Code

### 1. MCP server（配在 `~/.claude.json`，不是 settings.json）

在 `~/.claude.json` 顶层 `mcpServers` 加（路径换成本机绝对路径）：

```json
{
  "mcpServers": {
    "kimi-vision": {
      "command": "node",
      "args": ["<MCP_DIR>/dist/index.js"],
      "env": { "KIMI_VISION_MODEL": "doubao-seed-2.0-pro" }
    }
  }
}
```

> `~/.claude.json` 被 CC 频繁读-改-写，手编易被 "file modified since read" 截胡；建议 CC 关闭时改，或用 `claude mcp add kimi-vision -e KIMI_VISION_MODEL=doubao-seed-2.0-pro -- node <MCP_DIR>/dist/index.js`。

### 2. settings.json（env + hooks）

`~/.claude/settings.json`：

```json
{
  "env": {
    "ANTHROPIC_BASE_URL": "http://127.0.0.1:8788",
    "UPSTREAM_BASE_URL": "https://ark.cn-beijing.volces.com/api/plan",
    "ANTHROPIC_AUTH_TOKEN": "ark-...",
    "ANTHROPIC_DEFAULT_OPUS_MODEL": "glm-5.2",
    "ANTHROPIC_DEFAULT_SONNET_MODEL": "kimi-k2.7-code",
    "ANTHROPIC_DEFAULT_HAIKU_MODEL": "DeepSeek-V4-Pro"
  },
  "hooks": {
    "PreToolUse": [
      {
        "matcher": "^(Read|mcp__chrome-devtools-mcp__take_screenshot|mcp__playwright__browser_take_screenshot)$",
        "hooks": [
          { "type": "command", "command": "node \"<MCP_DIR>/hooks/pre-tool-use.cjs\"" }
        ]
      }
    ]
  }
}
```

## 工具：`describe_image`

| 参数 | 类型 | 说明 |
|------|------|------|
| `image` | string（必填）| 本地路径 / http(s) URL / data URL / 纯 base64 |
| `prompt` | string | 识图指令，默认「请详细、准确地描述这张图片的内容。」 |
| `model` | string | 覆盖默认模型 |
| `max_tokens` | int | 默认 1024 |

返回：模型对图片的文字描述。

## 反向代理（兜底：用户手动粘贴的图片）

hook 只能拦工具调用（Read 读图 / 截图不存盘），拦不住用户**手动粘贴**的图片--图片直接进 user message 的 `image` block，glm-5.2 每轮报错，只能 `/clear`。反向代理兜底：

```
Claude Code ──(ANTHROPIC_BASE_URL=127.0.0.1:8788)──▶ 本代理 ──(UPSTREAM_BASE_URL)──▶ 方舟网关
```

代理只做两件事：入参 `image`->`text` 改写；出参 SSE 原样直通透传，一字不改。无图请求 fast-path 零开销透传。同图 sha256 缓存，历史每轮重发不重复识图。

### 启动（独立终端，先于 CC）

```bash
cd <MCP_DIR>
UPSTREAM_BASE_URL=https://ark.cn-beijing.volces.com/api/plan \
ANTHROPIC_AUTH_TOKEN=ark-... \
KIMI_VISION_MODEL=doubao-seed-2.0-pro \
node dist/proxy.js
```

或 `npm run proxy`。常驻运行，监听 `127.0.0.1:8788`（`KIMI_PROXY_PORT` 可改）。代理须先于 Claude Code 启动。

> 代理读不到 settings.json 的 env，`UPSTREAM_BASE_URL` / `ANTHROPIC_AUTH_TOKEN` / `KIMI_VISION_MODEL` 须在启动命令（或系统环境变量）里可见。长期用建议存成 `.bat` 双击或加开机自启。

## 移植到其他电脑

### 前置条件（目标机必须满足）

1. **Node.js ≥ 18**。`node -v` 确认。
2. **方舟 AgentPlan 网关可用**：plan 内已启用 `doubao-seed-2.0-pro`（视觉）+ 主力模型（如 `glm-5.2`）。plan 外模型 ID 一律被拒。
3. **Claude Code 已装**。

### 步骤

1. **拷源码**：拷整个项目文件夹（**排除 `node_modules`、`dist`**）到目标机 `<MCP_DIR>`。
2. **装依赖 + 编译**：
   ```bash
   cd <MCP_DIR>
   npm install          # 私有镜像 500 加 --registry=https://registry.npmjs.org
   npm run build        # 产出 dist/index.js + dist/proxy.js
   ```
3. **配 `~/.claude/settings.json`**：按上文「settings.json（env + hooks）」，路径换成 `<MCP_DIR>` 实际值。
4. **配 `~/.claude.json`** 的 `mcpServers.kimi-vision`：按上文「MCP server」，`args` 换成 `<MCP_DIR>/dist/index.js`，`env.KIMI_VISION_MODEL` 保持 `doubao-seed-2.0-pro`。
5. **拷项目 `CLAUDE.md`** 到工作目录（可选，软规则；不拷只剩 hook 硬拦截）。
6. **启动代理**（独立终端，先于 CC）：按上文「反向代理 - 启动」命令，带三个 env。
7. **重启 Claude Code**：settings.json / .claude.json / 代理都就位后重启 CC 生效。

### 排错

| 现象 | 原因 / 处理 |
|---|---|
| 识图 400 `InvalidParameter` | `KIMI_VISION_MODEL` 没设或不是 `doubao-seed-2.0-pro`（落到 `kimi-k2.7-code`）|
| 识图返回 `no image provided` | 用了不支持视觉的模型，换 `doubao-seed-2.0-pro` |
| 图片报 `Image dimensions are too small` | 最小边需 ≥ 14px |
| 粘贴图后 glm 报 `Model only support text input` | 代理没启动 / CC 没重启加载新 `ANTHROPIC_BASE_URL` / 请求没走代理 |
| 代理启动报缺 `UPSTREAM_BASE_URL` | 启动命令没带该 env |
| MCP 启动报缺 env | settings.json 的 `env` 没配 `UPSTREAM_BASE_URL` / `ANTHROPIC_AUTH_TOKEN` |
| 代理 502 | 上游不可达或 token 错；看代理 stderr |
| 截图仍返回图片到上下文 | hook 没生效：检查 settings.json 路径、是否重启、matcher 是否匹配 |
| 调用报模型不存在 / 404 | 目标机 plan 没启用该模型 |

## 可选环境变量

- `KIMI_VISION_MODEL` - 固定识图模型（默认取 `ANTHROPIC_DEFAULT_SONNET_MODEL`，plan 内必须显式设 `doubao-seed-2.0-pro`）
- `KIMI_VISION_MAX_TOKENS` - 默认最大 token 数
- `KIMI_PROXY_PORT` - 代理监听端口，默认 8788
- `KIMI_VISION_PROXY_PROMPT` - 代理识图 prompt，默认同 `describe_image`

## 提示

- playwright 截图存盘后传**文件路径**最省 token（base64 全量进上下文）。
- 三层互补：hook 拦图片进上下文的源头；`describe_image` 供模型主动识图；**反向代理**兜底漏网的粘贴图片，保证 glm 不报错。
- 代理识图首轮有延迟（等视觉模型返回）；同图历史重发命中 sha256 缓存，不重复调。
