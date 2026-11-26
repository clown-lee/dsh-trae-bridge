# Changelog

格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本号遵循 [SemVer](https://semver.org/lang/zh-CN/)。

## [0.2.0] — 2026-11-26

### 新增

- **每日签到**：启动 5 秒后自动查一次 Trae 的签到状态，未签就领；之后每个北京日 0 点后自动重跑，不需要用户记得点。
- `lib/checkin.js`：`POST /trae/api/v2/ug/checkin_credits/status` 与 `/claim`，独立 origin `https://api.trae.cn`（聊天用的 `trae-api-cn.mchost.guru` 上同路径是 404）。
- 服务端 `9074`（「当前参与用户太多」）按活动限流处理：当天最多自动重试 3 次、每次间隔 20 分钟，不当作失败刷日志。
- 新路由 `GET /plugins/dsh-trae-bridge/checkin`（`?force=1` 忽略本地「今天已签」的记录）。
- 配置项 `autoCheckin`（默认开）。

## [0.1.0] — 2026-11-25

首个版本。

### 新增

- 把 Trae CN 与 Trae 国际版的模型接进 DSH，两条独立路由（`trae` / `trae-intl`），各自用自己账号的额度。
- 模型清单双来源：先读 Trae 自己的 `state.vscdb` 缓存（`AI.agent.model.model_list_map`），再用服务端 `model_list` 合并补齐；都失败时退回内置快照。
- 两条上游通道：基础 5 个模型走 `/api/ide/v1/chat`，其余走 `/api/ide/v1/agents/runs`。
- 思考内容：上游的 `reasoning_content` 转成 DSH 的思考块。
- 工具调用：把工具清单渲染成 `<tool_call>{...}</tool_call>` 提示词协议，流式扫描并切回 OpenAI 的 `tool_calls`（含跨 chunk 的标记处理）。
- 只读状态路由 `/plugins/dsh-trae-bridge/status` 与 `/refresh`。

### 已知问题

- 上游 agent 通道按账号配额放行，配额耗尽返回 `5003`。本插件把它映射为 **402 `insufficient_quota`**（永久性错误），而不是 429 —— 429 会被宿主当作可重试软限流反复重打。
- Trae SOLO 产品线的那批新模型（DeepSeek-V4.1-Flash、GLM-5.x、Kimi-K3.x）不在 IDE 的 HTTP API 里，插件无法调用，详见 README「为什么 Trae 客户端能用 V4.1-Flash，插件却不行」。
