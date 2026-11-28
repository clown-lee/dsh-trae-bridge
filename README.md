# dsh-trae-bridge

把 **Trae 桌面端（Trae CN / Trae 国际版）自带的模型**接进 [DeepSeek Harness](https://github.com/deepseek-ai) 的模型选择器。装完重启，模型分组自己出现。

不需要 API Key，不需要另配 provider，不需要复制令牌 —— 直接用你本机已经登录的那个 Trae。

> **凭据不出本机**：登录态取自 Trae App 自己的 `storage.json`，每次请求现读现用，只在本进程内存里存在一次。令牌不进浏览器、不落盘、不写日志。

<p align="center">
  <img src="assets/icon-180.png" width="88" alt="dsh-trae-bridge">
</p>

| | |
|---|---|
| 平台 | Windows（凭据解密走 Windows DPAPI / AES-CBC） |
| 宿主 | DSH `^0.2.2-rc.3` |
| 依赖 | 无第三方运行时依赖 |
| 许可 | MIT |

## 快速开始

```sh
dsh plugin --profile desktop add github:clown-lee/dsh-trae-bridge
```

或在 DSH 插件页 →「添加插件」→ 粘贴 `github:clown-lee/dsh-trae-bridge`。装完在插件页把 **DSH Trae Bridge** 打开，然后**重启 DSH**；模型选择器里就会出现「Trae CN」分组。

> 用上面那条 `dsh plugin` 命令装的时候只装依赖，不会自动启用；启用这一步在插件页点一下即可。用市场页安装则两者一起做完。

从本地目录装也行：

```sh
dsh plugin --profile desktop add /path/to/dsh-trae-bridge
```

## 它做什么

- **完整模型清单** —— 目录取自 Trae 自己的模型缓存（`state.vscdb` 的 `AI.agent.model.model_list_map`），也就是 App 模型选择器里渲染的那份，因此能看到 DeepSeek-V4.1-Flash、GLM-5.4、Kimi-K3.1-Pro 等全部模型；服务端 `model_list` 接口只发 5 个基础模型，会作为补充并入。
- **两版隔离** —— 国内版在模型选择器里是「Trae CN」，国际版是「Trae」；两个都装就出现两组，各自用自己账号的额度。
- **思考可见** —— 上游把思考模型的推理过程作为 `reasoning_content` 单独下发，插件把它转成 DSH 的思考块，与正文分开显示。
- **零配置** —— 登录态、设备指纹、版本号都从 App 自己的文件里读，不需要你填任何东西。

## 两条通道（重要）

同一份清单里的模型走两条不同的上游通道，能力与配额互不相干：

| 通道 | 模型 | 端点 |
|---|---|---|
| chat | 5 个基础模型（`deepseek-V3-0324`、`deepseek-V3`、`deepseek-R1`、`Doubao-1.5-pro`、`Doubao-1.5-thinking-pro`） | `/api/ide/v1/chat` |
| agent | 其余全部（V4.1-Flash、GLM-5.x、Kimi-K3.x…） | `/api/ide/v1/agents/runs` |

`chat` 通道不需要 agent 配额；`agent` 通道有**账号级运行配额**，配额用尽时上游返回 `5003 your agent running quota limit is exceeded`。插件把它映射成 **402（额度用尽）** 而不是 429：429 在宿主看来可重试，会被重试策略连打多次，反而把上游打成真限流（实测过一轮）。

实测结论（2026-11-25，国内版个人账号）：`agent` 通道对老模型（如 `deepseek-V3-0324`）同样返回 5003，所以那是**账号配额**问题，不是模型名问题，插件无法绕过。

### 为什么 Trae 客户端能用 V4.1-Flash，插件却不行

那批新模型**不在 IDE 的 HTTP API 里**，而在 Trae 的 SOLO 产品线里，走完全不同的本地通道。证据链：

1. `GET /api/ide/v1/model_list` 无论 `type=chat` 还是 `type=llm_raw_chat`，服务端**只下发同样 5 个基础模型**。这份目录是账号级、服务端决定的，客户端改不了。
2. 客户端 UI 里那 33 个模型来自本地缓存 `state.vscdb` → `ItemTable` → `<uid>_AI.agent.model.model_list_map`，是 SOLO 的目录快照，不代表 IDE API 能用它们。
3. 客户端日志显示会话是 `window_type: "SOLO"`、`app_is_solo_mode: "1"`、`agent_runtime_implementation: "harness"`。SOLO 的 agent 跑在 `resources/app/modules/ai-agent/` 的原生模块里（`harness.dll` 293MB + `ai_agent.dll` 272MB），通过**本地 socket（端口 40005）**与 UI 通信，按 **credits 计费**。
4. 该账号的额度包 `available_endpoint: 0` —— 免费套餐不给 API 端点权限，所以 `agents/runs` 对任何模型都回 5003。

其他试过但走不通的端点（勿重复尝试）：

| 端点 | 结果 |
|---|---|
| `/api/ide/v1/chat` + 新模型名 | `4023 the model is unknown` |
| `/api/ide/v1/agents/runs` | `5003` 配额/权限（换 `x-trae-agent-env`、`practiceAppId`、真实 `x-ide-version-code: 20260212`、真实 `X-Device-Id`、`x-icube-token` 均无效） |
| `/api/agent/v3/llm_utils_chat` | **认识** `deepseek-v4.1-flash`，但 `messages[].content` 必须是 parts 数组，填对后卡在 `[LLMUtilsChat.resolveByUsage] function is empty` —— `usage` 需服务端注册的内部值 |

**因此：想让插件用上 V4.1-Flash / GLM-5.x / Kimi-K3.x，只能等 Trae 把这批模型下放进 IDE 的 `model_list`，或账号获得 API 端点权限。** 插件本身没有可绕过的路径 —— 这不是配置问题，也不是插件能修的问题。

## 配置

插件页里三项，都可以留空：

| 配置 | 默认 | 说明 |
|---|---|---|
| `cnUserDataDir` | 空 | 国内版 userData 目录，留空用 App 自身位置（`%APPDATA%\Trae CN`） |
| `intlUserDataDir` | 空 | 国际版 userData 目录，留空用 `%APPDATA%\Trae` |
| `refreshCatalogOnStart` | `true` | 启动时拉一次模型清单（失败则退回内置快照） |

## 每日签到

Trae 每天能领一次签到积分（当前是 100 credits）。插件在启动 5 秒后自动查一次状态，没签就领；之后每个北京日 0 点后自动重跑，不需要你记得点。

- 手动触发：`GET /plugins/dsh-trae-bridge/checkin`（加 `?force=1` 忽略「今天已签」的本地记录，重新问一遍服务端）
- 状态里能看：`checkin.checkedIn`（今天签过没）、`checkin.credits`、`checkin.claimed`（这次是不是刚领的）、`checkin.message`
- 关掉：配置项 `autoCheckin: false`
- 服务端忙（返回 `9074`「当前参与用户太多」）时按活动限流处理：前两次隔 10 分钟、随后 20 分钟、再往后 30–45 分钟，一天最多试 20 次，不报错也不刷日志。刚过 0 点那阵最容易放行，所以前面密、后面疏

> **关于 `9074`**：这个码看起来像名额风控，但实测早先的版本一直撞它、客户端却一点就过。真因是请求头里的 `x-device-id` 用了 `machineid`（安装标识的十六进制串），而签到接口只认设备注册服务给的 `guaranteedDeviceId`（纯数字，如 `1026302000020282`）。换成正确的设备 ID 后**首次请求即成功**。这个 ID 存在 `storage.json` 的键名 `iCubeAuthInfo://icube-dc:<digits>` 里。0.2.2 起插件自动读取它。

签到接口在 `api.trae.cn` 上，和聊天用的 `trae-api-cn.mchost.guru` 不是同一个 origin，所以插件单独维护了它；它也不吃聊天那套 `x-app-id` / `x-machine-id` 头，只要 `Authorization` + `Content-Type` + `x-device-id` + `x-app-version`。

## 状态接口

两个只读路由，只接受本机回环请求，不需要令牌：

```text
GET /plugins/dsh-trae-bridge/status              两个发行版的登录态、目录来源、模型清单
GET /plugins/dsh-trae-bridge/refresh?variant=cn  立即重拉模型清单
```

## 限制

- **纯文本** —— Trae 的 raw chat 接口不吃图片，模型一律按 `input: ['text']` 声明。
- **agent 通道要配额** —— 见上面「两条通道」。基础 5 个模型随时可用；其余模型需要 Trae 账号的 agent 运行配额。
- **工具调用是模拟的** —— Trae 的 IDE 接口**没有**原生工具调用：实测传 `tools` 只会得到一段自然语言回答。插件因此把工具清单写成提示词里的 `<tool_call>{...}</tool_call>` 协议，再把模型输出切回 OpenAI 的 `tool_calls`。单步、结构清晰的工具调用可靠；长链路、需要多轮纠错的任务明显不如原生支持工具调用的模型稳定。
- **系统提示词的位置** —— 上游的 `chat_history` 会丢弃 `role: "system"` 的消息，所以系统提示词被并进首条用户消息。
- **无 `max_tokens` 控制** —— 上游不接受输出上限参数，配置里的 `maxTokens` 只用于 DSH 侧的容量描述。
- **只支持 Windows 形态的凭据** —— `tc` 格式解密依赖 AES-CBC + App 写入的 `machineid`。

## 协议说明

请求走 `POST {base}/api/ide/v1/chat`，body 是 Trae IDE 自己的形状：

```json
{
  "chat_history": [{ "role": "user", "content": "...", "status": "success", "locale": "zh-cn" }],
  "conversation_id": "<uuid>", "session_id": "<uuid>", "current_turn": 0,
  "model_name": "deepseek-V3-0324", "user_input": "...", "valid_turns": [0],
  "intent_name": "general_qa_intent", "is_preset": true,
  "multi_media": [], "provider": "", "context_resolvers": [],
  "generate_suggested_questions": false, "last_llm_response_info": {},
  "variables": "{\"locale\":\"zh-cn\",\"current_time\":\"20261125 14:05:06 Wednesday\"}"
}
```

返回是 SSE，事件为 `progress_notice` / `prompt` / `metadata` / `output` / `token_usage` / `done` / `error`。插件只消费 `output`、`token_usage`、`done`、`error`。

认证需要四个头，缺一不可：`Authorization: Cloud-IDE-JWT <token>`、`X-Cloudide-Token: <token>`、`x-app-id`、以及 `x-device-id` / `x-machine-id`（后者必须沿用 App 自己写入的 `machineid`，服务端会做绑定校验）。

## 隐私

| 读什么 | 为什么 |
|---|---|
| `%APPDATA%\Trae CN\User\globalStorage\storage.json` | 取 `iCubeAuthInfo://icube.cloudide` 里的登录令牌 |
| `%APPDATA%\Trae CN\machineid` | 设备指纹，服务端绑定校验用 |
| `%APPDATA%\Trae CN\User\globalStorage\state.vscdb` | 只读模型清单缓存（`ItemTable`） |

不联网上报、不写入这些文件、不把令牌转发给除 Trae 官方端点以外的任何地址。

## 免责声明

本项目仅供个人学习和研究使用，仅驱动使用者自己的 Trae 账号在本机调用。使用者需自行遵守 Trae 的服务条款；因使用本项目产生的任何后果由使用者自行承担。

本项目与字节跳动、Trae、DeepSeek 均无关联，未获其授权或认可；文中出现的名称仅用于描述兼容关系，商标权利归各自所有。

## 许可

MIT
