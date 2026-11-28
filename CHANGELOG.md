# Changelog

格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本号遵循 [SemVer](https://semver.org/lang/zh-CN/)。

## [0.2.2] — 2026-11-28

### 修复

- **签到 9074 的真正原因**：`x-device-id` 一直用的是 `machineid`（安装标识的十六进制串），而签到接口只认设备注册服务写入的 `guaranteedDeviceId`（纯数字）。服务端把错配的设备身份当作未注册设备，于是每次都回 `9074`「当前参与用户太多」—— 看起来像名额风控，实际是设备校验没通过。
- `lib/credential.js`：`readTraeCredential()` 的返回值新增 `deviceId`，取自 `storage.json` 的键名 `iCubeAuthInfo://icube-dc:<digits>`。
- `lib/checkin.js`：请求头照抄客户端 `_requestCheckinCredits` —— 只要 `Content-Type`、`Authorization: Cloud-IDE-JWT <token>`、`x-device-id`、`x-app-version`；不再复用聊天通道那套 `x-app-id` / `x-machine-id` / `x-uid`。新增 `TRAE_APP_VERSION` 常量（当前 `3.4.24`）。
- `lib/index.js`：签到调用改为传 `deviceId`，`machineId` 只作兜底。

### 实测

- 2026-11-28 15:2x：换成真实 `x-device-id` 后**第一次请求就成功** —— `claim` 返回 `{"code":0,"message":"success"}`，随后 `status` 的 `checked_in` 与 `did_checked_in` 双双变成 `true`。同一份 token 用旧头（machineid）在此前 2.5 小时内连续 60 次全部 9074。

## [0.2.1] — 2026-11-27

### 修复

- 签到请求体改成官方客户端的样子：`{"req_source": N}`（IDE 发 1、SOLO 发 2），不再是空对象。客户端 `mb()` 里写死了 `data: i==="POST" ? {req_source:u} : void 0`，我们照抄。
- 9074（「当前参与用户太多」）不再「试 3 次就放弃」：改为 10/10/20/20 分钟、之后 30–45 分钟退避，一天最多 20 次。客户端是用户手点一次、撞不上就等明天；插件既然替他点，就该把整天的窗口都试到。
- 领取时先按 `req_source=1` 发，被 9074 挡回再按 `req_source=2` 试一次，覆盖 IDE 与 SOLO 两种来源。

### 实测

- 2026-11-27：在 Trae 客户端手点签到成功（`checked_in` 由 false 变 true），插件随后用同一批头与同一个 token 请求 `claim` 返回 `{"code":0,"message":"success"}` —— 说明协议、凭据、body 都对；此前连续返回 9074 是活动名额/风控，不是参数问题。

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
