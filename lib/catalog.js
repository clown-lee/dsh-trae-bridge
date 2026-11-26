/**
 * Trae 自带的模型目录。
 *
 * 目录有两个来源，按可信度排序：
 *
 * 1. **Trae 自己的缓存**（`state.vscdb` 的 `…_AI.agent.model.model_list_map`）。
 *    这是 App 的模型选择器实际渲染的那份清单，包含 `chat_v3` / `solo_agent`
 *    等场景下全部 20+ 个模型（GLM-5.4、DeepSeek-V4.1-Flash、Kimi-K3.1-Pro…）。
 * 2. **服务端 `model_list` 接口**。它只下发 `llm_raw_chat` 场景的 5 个基础模型
 *    —— 实测同一账号在 App 里能选 20+ 个，接口却只给 5 个，所以接口只能当
 *    补充，不能当唯一事实。
 *
 * 缓存读不到（App 没启动过、键不存在、SQLite 不可用）时才退回接口结果，
 * 再不行退回内置快照。
 *
 * @module dsh-trae-bridge/catalog
 */

/** 拉取失败时的内置模型快照（2026-11 国内版实测返回的 5 个基础模型）。 */
export const FALLBACK_MODELS = [
  { id: 'deepseek-V3-0324', name: 'DeepSeek-V3-0324', contextWindow: 40000, maxTokens: 8192, reasoning: false, channel: 'chat' },
  { id: 'deepseek-V3', name: 'DeepSeek-V3', contextWindow: 40000, maxTokens: 8192, reasoning: false, channel: 'chat' },
  { id: 'deepseek-R1', name: 'DeepSeek-Reasoner（R1）', contextWindow: 40000, maxTokens: 8192, reasoning: true, channel: 'chat' },
  { id: 'Doubao_1_5_thinking_pro', name: 'Doubao-1.5-thinking-pro', contextWindow: 40000, maxTokens: 8192, reasoning: true, channel: 'chat' },
  { id: 'seed_m8', name: 'Doubao-1.5-pro', contextWindow: 28000, maxTokens: 8192, reasoning: false, channel: 'chat' },
]

/** 目录里没有声明输出上限时使用的保守默认值。 */
const DEFAULT_MAX_TOKENS = 8192

/** 默认上下文窗口：缓存里没有 `context_window_size` 时使用。 */
const DEFAULT_CONTEXT_WINDOW = 40000

/**
 * 从一条 `model_configs` 记录里取上下文窗口。
 *
 * 新模型带 `context_window_size: { default: n, max: [n] }`，老模型只有
 * `prompt_max_tokens`（那是**输入**上限，不是总窗口）。两者都缺时用默认值。
 */
function contextWindowOf(entry) {
  const sized = entry.context_window_size
  if (sized !== null && typeof sized === 'object') {
    const value = Number(sized.default)
    if (Number.isFinite(value) && value > 0) return Math.floor(value)
    if (Array.isArray(sized.max)) {
      const max = Number(sized.max[0])
      if (Number.isFinite(max) && max > 0) return Math.floor(max)
    }
  }
  const prompt = Number(entry.prompt_max_tokens)
  if (Number.isFinite(prompt) && prompt > 0) return Math.floor(prompt)
  return DEFAULT_CONTEXT_WINDOW
}

/** 该条目的 `custom_config` 里是否打开原生函数调用。 */
function nativeToolsOf(entry) {
  const raw = entry.custom_config
  if (typeof raw !== 'string' || raw === '') return false
  try {
    return JSON.parse(raw)?.native_function_call === true
  } catch {
    return false
  }
}

/**
 * 把上游的 `model_configs` 数组归一成 DSH 需要的形态。
 * @param configs - 上游返回的 `model_configs`。
 * @param channel - 这条模型走的调用通道，默认 `chat`。
 * @returns 归一化后的模型列表；上游形状不对时返回空数组。
 */
export function normalizeCatalog(configs, channel = 'chat') {
  if (!Array.isArray(configs)) return []
  const seen = new Set()
  const models = []
  for (const entry of configs) {
    if (entry === null || typeof entry !== 'object') continue
    const id = typeof entry.name === 'string' ? entry.name : ''
    if (id === '' || seen.has(id)) continue
    if (entry.status === false) continue
    seen.add(id)
    models.push({
      id,
      name: typeof entry.display_name === 'string' && entry.display_name !== '' ? entry.display_name : id,
      contextWindow: contextWindowOf(entry),
      maxTokens: DEFAULT_MAX_TOKENS,
      reasoning: entry.model_type === 'reasoning_model',
      nativeTools: nativeToolsOf(entry),
      channel,
    })
  }
  return models
}

/**
 * 把 Trae 缓存里的 `model_list_map`（按场景分组的字典）合并成一份清单。
 *
 * 场景优先级：`chat_v3`（IDE 聊天用的新清单）→ `solo_agent` → `builder_v3`
 * → 其余。同一模型出现在多个场景时保留先见到的那条，因为上下文窗口与
 * `model_type` 在不同场景里会不一样，而列表只该给用户一个答案。
 * @param map - 解析好的 `model_list_map`。
 * @returns 归一化后的模型列表。
 */
export function mergeCachedCatalog(map) {
  if (map === null || typeof map !== 'object') return []
  const order = ['chat_v3', 'solo_agent', 'builder_v3', 'builder', 'solo_agent_lite', 'solo_coder']
  const scenes = Object.keys(map)
  scenes.sort((a, b) => {
    const ia = order.indexOf(a)
    const ib = order.indexOf(b)
    return (ia < 0 ? order.length : ia) - (ib < 0 ? order.length : ib)
  })
  const merged = []
  const seen = new Set()
  for (const scene of scenes) {
    merged.push(...mergeScene(map[scene], seen))
  }
  return merged
}

/**
 * 把缓存清单与接口清单合并。
 *
 * 两边**不重叠**：接口给的是 5 个基础模型（`seed_m8` / `deepseek-V3-0324` 等），
 * 缓存给的是 20+ 个新模型（`glm-5.4` / `deepseek-v4.1-flash` 等），所以两份都要
 * 留下 —— 只取缓存会丢掉那 5 个真能直接调用的，只取接口会丢掉用户想选的新模型。
 * @param cached - 缓存清单。
 * @param live - 接口清单。
 */
export function combineCatalogs(cached, live) {
  const seen = new Set()
  const out = []
  for (const model of [...cached, ...live]) {
    if (seen.has(model.id)) continue
    seen.add(model.id)
    out.push(model)
  }
  return out
}

/** 合并一个场景里的模型，跳过 `seen` 里已有的 id。 */
function mergeScene(models, seen) {
  const out = []
  // 缓存清单里的模型（`chat_v3` / `solo_agent` 等）走 agent 通道；
  // 服务端 `llm_raw_chat` 那份走轻量 chat 通道。两者请求体不同，所以要分开记。
  for (const model of normalizeCatalog(models, 'agent')) {
    if (seen.has(model.id)) continue
    seen.add(model.id)
    out.push(model)
  }
  return out
}

/**
 * 一个按账号缓存的目录，带失败重试节流。
 *
 * 拉取是廉价的只读 GET，但账号可能被限流，所以失败后至少隔
 * {@link RETRY_AFTER_FAILURE_MS} 才重试；成功一次之后不再自动重拉，
 * 只有登录态变化或用户手动刷新才会触发。
 */
const RETRY_AFTER_FAILURE_MS = 60_000

export class TraeCatalog {
  /**
   * 当前模型列表。
   *
   * 初始为**空**：还没确认这个 App 是否登录过，给出模型等于给出一组必然失败的
   * 选项。宿主把空目录读成「没有模型」，于是分组在登录前就是不显示。
   */
  #models = []
  /** 本列表的来源，插件页据此解释「为什么看到这些模型」。 */
  #source = 'signed-out'
  /** 最近一次拉取失败的原因，成功时为 undefined。 */
  #error
  /** 最近一次成功拉取的时间戳（毫秒）。 */
  #fetchedAtMs
  /** 最近一次尝试拉取的时间戳，用于失败节流。 */
  #lastAttemptMs = 0
  /** 进行中的拉取，避免并发请求各发一次。 */
  #inflight

  /** 当前模型列表的快照。 */
  current() {
    return this.#models
  }

  /** 目录来源：`cache`、`live`、`fallback`（登录了但拉不到，用内置快照）、`signed-out`。 */
  get source() {
    return this.#source
  }

  /** 最近一次拉取失败的原因。 */
  get error() {
    return this.#error
  }

  /** 最近一次成功拉取的时间。 */
  get fetchedAtMs() {
    return this.#fetchedAtMs
  }

  /**
   * 拉取一次目录。
   * @param loaders - `{ fromCache, fromApi }`，各自返回归一化后的模型列表，
   *                  抛错或返回空数组表示这一路拿不到。
   * @param options.force - 忽略失败节流，立即重试。
   * @returns 是否因为这次调用而更新了模型列表。
   */
  async refresh(loaders, options = {}) {
    const now = Date.now()
    if (this.#inflight !== undefined) return this.#inflight
    if (!options.force && this.#source === 'live' && this.#error === undefined) return false
    if (!options.force && now - this.#lastAttemptMs < RETRY_AFTER_FAILURE_MS && this.#error !== undefined) return false
    this.#lastAttemptMs = now
    this.#inflight = (async () => {
      const errors = []
      // 缓存优先：它是 App 自己渲染的那份完整清单。
      for (const [loader, source] of [[loaders.fromCache, 'cache'], [loaders.fromApi, 'live']]) {
        try {
          const models = await loader()
          if (models.length === 0) throw new Error('returned no models')
          const changed = JSON.stringify(models) !== JSON.stringify(this.#models)
          this.#models = models
          this.#source = source
          this.#error = undefined
          this.#fetchedAtMs = Date.now()
          return changed
        } catch (error) {
          errors.push(`${source}: ${error instanceof Error ? error.message : String(error)}`)
        }
      }
      // 两路都拿不到：登录着就退回内置快照（至少还能用基础模型），否则清空。
      this.#error = errors.join('; ')
      this.#models = [...FALLBACK_MODELS]
      this.#source = 'fallback'
      return false
    })()
    try {
      return await this.#inflight
    } finally {
      this.#inflight = undefined
    }
  }

  /**
   * 换账号（或登出）时复位。
   *
   * 登出必须把模型清空：留着旧账号的清单，选择器会为一个已经失效的登录态
   * 继续提供一组必然失败的选项。反过来，同一账号的令牌轮换不该清空任何东西，
   * 所以只在登出时动手。
   * @param signedIn - 当前是否还有凭据。
   */
  reset(signedIn) {
    this.#lastAttemptMs = 0
    this.#error = undefined
    if (!signedIn) {
      this.#models = []
      this.#source = 'signed-out'
      this.#fetchedAtMs = undefined
    }
  }
}
