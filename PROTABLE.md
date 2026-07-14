# 移植到其他电脑

完整配置清单、移植步骤、排错已并入 README，本文件不再单独维护，以 README 为准：

- 关键配置清单 → README「关键配置清单」
- 移植步骤 → README「移植到其他电脑」
- 排错 → README「排错」

要点（仍成立）：不走 GitHub，拷源码文件夹（排除 `node_modules`、`dist`），目标机自己 `npm install && npm run build`。路径换目标机绝对值。MCP 配在 `~/.claude.json`（**不是** settings.json）。代理独立终端启动，须先于 Claude Code。
