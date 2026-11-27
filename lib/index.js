/**
 * dsh-trae-bridge：把 Trae 桌面端自带的模型接进 the agent runtime。
 *
 * 结构上照抄 `dsh-workbuddy-bridge` 的做法：
 *
 * ```text
 *   DSH 模型选择器
 *        │  pi-ai openai-completions
 *        ▼
 *   本地回环 shim（127.0.0.1，随机 Bearer）      ← 翻译成 Trae 会话协议
 *        │  POST {trae}/api/ide/v1/chat
 *        ▼
 *   Trae 上游（用本机 App 的登录态与设备指纹）
 * ```
 *
 * 登录态不复制、不落盘：每次请求现读 Trae 自己的 `storage.json`（国内版是
 * "tc" 加密串，国际版是明文 JSON），解出来只在本进程内存里用一次。
 *
 * @module dsh-trae-bridge
 */

import z from '@deepseek-ai/schemastery'
import { createProvider } from '@earendil-works/pi-ai'
import { openAICompletionsApi } from '@earendil-works/pi-ai/api/openai-completions.lazy'
import { resolveRetryPolicy } from '@deepseek-ai/dsh-llm'
import { PiAiAdapter } from '@deepseek-ai/dsh-llm-pi-ai'
import { TRAE_VARIANTS, readCachedModelMap, readTraeCredential } from './credential.js'
import { TraeCatalog, combineCatalogs, mergeCachedCatalog, normalizeCatalog } from './catalog.js'
import { TraeUpstreamClient, buildHeaders } from './client.js'
import {
  beijingDayKey,
  claimCheckin,
  fetchCheckinStatus,
  msUntilNextBeijingMidnight,
} from './checkin.js'
import { createTraeShim } from './shim.js'

/** 插件自己的名字，用于日志前缀。 */
export const name = 'llm-trae'

/** 只有拿到 LLM 服务才能注册路由。 */
export const inject = ['llm']

/** 一个流读取的最长空转时间。 */
const STREAM_IDLE_TIMEOUT_MS = 300_000

/** 未登录时多久扫一次本机登录态（毫秒）。 */
const CREDENTIAL_POLL_MS = 30_000

/**
 * 所有图片预算都取 dsh-llm-pi-ai 的默认值。
 *
 * Trae 的 raw chat 实测是纯文本的（`multi_media` 需要它自己的上传流程），所以
 * 模型一律声明 `input: ['text']`，这些预算只是让 profile 类型完整。
 */
const REQUEST_IMAGE_BUDGETS = {
  maxRequestImageBytes: 20_971_520,
  maxRequestImages: 50,
  imageOffloadCountQuantum: 10,
  requestImagePixelBudget: 4_194_304,
  requestImageMaxBytes: 1_048_576,
}

/**
 * 惰性 auth 面：这条路由只靠 shim 的共享密钥，pi-ai 自己的凭据生命周期与
 * 环境探测必须什么都造不出来。
 */
const INERT_AUTH = {
  credentials: {
    async read() {},
    async list() {
      return []
    },
    async modify() {
      throw new Error('dsh-trae-bridge: the trae route has no pi-ai credential lifecycle')
    },
    async delete() {},
  },
  authContext: {
    async env() {},
    async fileExists() {
      return false
    },
  },
}

/** 订阅额度没有可算的单价，报 0。 */
const NO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }

/** 一个发行版一个配置项：显式指定 userData 目录时用。 */
const USER_DATA_DIR_FIELD = z.string().default('').volatile().description("Trae userData directory (defaults to the app's own location)")

/** 插件配置。 */
export const Config = z.object({
  cnUserDataDir: USER_DATA_DIR_FIELD,
  intlUserDataDir: USER_DATA_DIR_FIELD,
  refreshCatalogOnStart: z.boolean().default(true).volatile().description('Fetch the model list at startup (falls back to a built-in snapshot when the request fails)'),
  autoCheckin: z.boolean().default(true).volatile().description('Claim the daily credits bonus automatically (Trae CN only)'),
})

/** 读当前配置的普通对象。 */
function configOf(refs) {
  return {
    cnUserDataDir: refs.cnUserDataDir?.get() ?? '',
    intlUserDataDir: refs.intlUserDataDir?.get() ?? '',
    refreshCatalogOnStart: refs.refreshCatalogOnStart?.get() ?? true,
    autoCheckin: refs.autoCheckin?.get() ?? true,
  }
}

/** 该发行版在配置里对应的目录字段。 */
function configuredDir(config, variant) {
  const value = variant.id === 'cn' ? config.cnUserDataDir : config.intlUserDataDir
  return value === '' ? undefined : value
}

/** 把一条目录条目翻成 pi-ai 的模型描述。 */
function toPiModel(info, baseUrl, providerId) {
  return {
    id: info.id,
    name: info.name,
    api: 'openai-completions',
    provider: providerId,
    baseUrl,
    input: ['text'],
    // Trae 没有 `reasoning_effort` 参数：思考模型的思考过程由上游自己决定要不要
    // 吐 `reasoning_content`，所以不声明可调档位 —— 否则选择器会出现一个实测
    // 无效的控件。
    reasoning: false,
    cost: NO_COST,
    contextWindow: info.contextWindow,
    maxTokens: info.maxTokens,
    compat: { maxTokensField: 'max_tokens' },
  }
}

/**
 * 组装一条路由的 pi-ai provider 与 adapter。
 * @param params.providerId - 路由名（模型选择器里的分组 key）。
 * @param params.displayName - 分组显示名。
 * @param params.catalog - 模型目录。
 * @param params.shim - 回环 shim。
 */
function createTraeAdapter({ providerId, displayName, catalog, shim }) {
  const buildModels = () => {
    const baseUrl = `${shim.baseUrl()}/v1`
    return catalog.current().map((info) => toPiModel(info, baseUrl, providerId))
  }
  const provider = {
    ...createProvider({
      id: providerId,
      name: displayName,
      auth: {
        apiKey: {
          name: 'Trae shim bearer token',
          async resolve({ credential }) {
            const apiKey = credential?.key
            return apiKey === undefined || apiKey.length === 0
              ? undefined
              : { auth: { apiKey }, source: 'Trae' }
          },
        },
      },
      models: buildModels(),
      api: openAICompletionsApi(),
    }),
    getModels: () => buildModels(),
  }
  const profile = {
    provider: providerId,
    displayName,
    streamIdleTimeoutMs: STREAM_IDLE_TIMEOUT_MS,
    retryPolicy: resolveRetryPolicy(undefined, 'dsh-trae-bridge retryPolicy'),
    configuredMaxTokens: new Map(),
    modelErrors: new Map(),
    ...REQUEST_IMAGE_BUDGETS,
    piProvider: provider,
  }
  const profiles = new Map([[providerId, profile]])
  return {
    adapter: new PiAiAdapter({
      profiles: () => profiles,
      auth: INERT_AUTH,
      resolveApiKey: async () => shim.token(),
    }),
  }
}

/**
 * 一个发行版的运行时：shim、目录、上游客户端、注册状态。
 *
 * 凭据是**惰性**读的：每次要发请求才现读 App 的 `storage.json`，所以用户在
 * Trae 里换账号或续期之后，下一次对话立刻生效，不需要重启 DSH。
 * @param params.variant - 目标发行版。
 * @param params.config - 读当前配置的函数。
 * @param params.logger - 日志。
 */
function createVariantRuntime({ variant, config, logger }) {
  const providerId = variant.id === 'cn' ? 'trae' : 'trae-intl'
  const displayName = variant.id === 'cn' ? 'Trae CN' : 'Trae'
  const catalog = new TraeCatalog()
  const client = new TraeUpstreamClient({ variant, logger })
  /** 最近一次读到的凭据快照。 */
  let snapshot
  /** 最近一次读取失败的原因。 */
  let lastError
  /** 最近一次目录刷新尝试的结果，用来解释「为什么清单还是内置快照」。 */
  let lastRefresh
  /** adapter 是否已经注册进 LLM seam。 */
  let registered = false
  /** 构造/注册阶段的失败；与「未登录」分开记，免得被一次成功的凭据读取擦掉。 */
  let adapterError
  /** 最近一次签到尝试的结果，状态路由与 `/checkin` 路由都读它。 */
  let checkinState = {
    day: '',
    atMs: 0,
    /** 今天是否签成（服务端 `checked_in`）。 */
    checkedIn: false,
    /** 这次是不是我们刚领的。 */
    claimed: false,
    /** 活动是否对当前账号开放。 */
    enabled: false,
    /** 可领 / 已领的积分。 */
    credits: null,
    /** 活动限流（服务端 9074）。 */
    busy: false,
    message: '',
    error: '',
    attempts: 0,
  }
  /** 跨天定时的句柄。 */
  let checkinTimer
  /** 9074 之后的重试句柄。 */
  let checkinRetryTimer
  /** 当天已经因为限流重试过几次。 */
  let checkinBusyRetries = 0

  /**
   * 9074 之后还能再试几次。
   *
   * 官方客户端是用户手点，撞不上就等明天；没人手点时由插件替他试。刚过 0 点那阵
   * 最容易放行，所以前面密、后面疏，一天 20 次足够覆盖，也不会像刷接口。
   */
  const CHECKIN_BUSY_MAX_TRIES = 20

  /** 第 n 次限流重试要等多久。 */
  const checkinBusyRetryDelayMs = (attempt) => {
    if (attempt <= 2) return 10 * 60_000
    if (attempt <= 4) return 20 * 60_000
    return Math.min(45 * 60_000, 25 * 60_000 + (attempt - 4) * 5 * 60_000)
  }

  /** 重新读一次本机登录态。 */
  const reload = () => {
    const wasSignedIn = snapshot !== undefined
    const read = readTraeCredential(variant, configuredDir(config(), variant))
    if (read.error !== undefined) {
      snapshot = undefined
      lastError = read.error
      if (wasSignedIn) catalog.reset(false)
      return false
    }
    snapshot = read
    lastError = undefined
    if (!wasSignedIn) catalog.reset(true)
    return true
  }

  /** 供 shim 用的凭据解析。 */
  const resolveCredentials = async () => {
    if (!reload()) throw new Error(lastError ?? `${displayName} is not signed in`)
    return snapshot
  }

  const shim = createTraeShim({
    resolveCredentials,
    client,
    models: () => catalog.current(),
    logger,
  })

  /** 拉一次目录；未登录时什么都不做。 */
  const refreshCatalog = async (force) => {
    if (!reload()) {
      lastRefresh = { at: Date.now(), skipped: lastError ?? 'not signed in' }
      return false
    }
    const current = snapshot
    try {
      const changed = await catalog.refresh({
        // Trae 自己的缓存：App 模型选择器实际渲染的那份完整清单（20+ 个新模型）。
        fromCache: async () => {
          const cached = mergeCachedCatalog(await readCachedModelMap(current.appDataDir))
          // 接口那份是 5 个基础模型（缓存里没有它们），合并而不是二选一。
          let live = []
          try {
            live = normalizeCatalog(await client.fetchModelList(current.credential, current.machineId))
          } catch {
            // 接口拿不到不影响缓存那份的可用性。
          }
          return combineCatalogs(cached, live)
        },
        fromApi: async () => normalizeCatalog(await client.fetchModelList(current.credential, current.machineId)),
      }, { force })
      lastRefresh = {
        at: Date.now(),
        changed,
        source: catalog.source,
        error: catalog.error,
      }
      return changed
    } catch (error) {
      lastRefresh = { at: Date.now(), threw: error instanceof Error ? error.message : String(error) }
      throw error
    }
  }

  /** 本地记的「今天已签」。 */
  const alreadyDoneToday = () => checkinState.day === beijingDayKey() && checkinState.checkedIn

  /**
   * 跑一次签到：先看状态，活动开放且今天没签才领。
   * @param params.force - 忽略本地记忆，重新问一遍服务端。
   */
  const runCheckinInner = async ({ force = false } = {}) => {
    if (variant.id !== 'cn') {
      checkinState = { ...checkinState, message: 'the daily check-in only exists on Trae CN' }
      return checkinState
    }
    if (force === false && alreadyDoneToday()) return checkinState
    if (!reload()) {
      checkinState = { ...checkinState, error: lastError ?? `${displayName} is not signed in` }
      return checkinState
    }
    const current = snapshot
    const base = { day: beijingDayKey(), atMs: Date.now(), attempts: checkinState.attempts + 1 }
    try {
      const status = await fetchCheckinStatus({
        variant,
        credential: current.credential,
        machineId: current.machineId,
        buildHeaders,
      })
      let next = {
        ...checkinState,
        ...base,
        enabled: status.enable,
        checkedIn: status.checkedIn,
        credits: status.credits,
        claimed: false,
        busy: false,
        message: status.message,
        error: '',
      }
      if (status.enable && status.checkedIn === false) {
        // 客户端的 req_source 取决于开的是 IDE 还是 SOLO：`u = isLite ? 2 : 1`。
        // 我们看不出来，就先按 IDE(1) 发，被 9074 挡回来再按 SOLO(2) 试一次。
        let claim = await claimCheckin({
          variant,
          credential: current.credential,
          machineId: current.machineId,
          buildHeaders,
          reqSource: 1,
        })
        if (claim.busy) {
          claim = await claimCheckin({
            variant,
            credential: current.credential,
            machineId: current.machineId,
            buildHeaders,
            reqSource: 2,
          })
        }
        if (claim.ok) {
          // 领完再问一次，把「已签」与最新积分写回去，别让界面停在领之前。
          let after = status
          try {
            after = await fetchCheckinStatus({
              variant,
              credential: current.credential,
              machineId: current.machineId,
              buildHeaders,
            })
          } catch {
            // 查不到就用领之前的数字。
          }
          // `claimed` 只看服务端有没有真的翻成「已签」：已签状态下再发 claim
          // 同样回 code 0，光看返回码会把「本来就签过」误报成「刚领到」。
          const flipped = status.checkedIn === false && after.checkedIn === true
          next = {
            ...next,
            checkedIn: after.checkedIn === true,
            credits: after.credits ?? status.credits,
            claimed: flipped,
            message: after.message || claim.message,
            error: after.checkedIn === true ? '' : 'claim reported success but the server did not mark today as checked in',
          }
        } else {
          next = {
            ...next,
            checkedIn: false,
            busy: claim.busy,
            message: claim.message,
            error: claim.busy ? '' : `claim code ${String(claim.code)}: ${claim.message}`,
          }
        }
      }
      checkinState = next
      if (checkinState.busy) scheduleBusyRetry()
      return checkinState
    } catch (error) {
      checkinState = {
        ...checkinState,
        ...base,
        error: error instanceof Error ? error.message : String(error),
      }
      return checkinState
    }
  }

  /**
   * 跑一次签到。
   *
   * 同一时刻只允许一条在飞：跨天定时和限流重试可能同时到点，重复领虽然无害
   * （服务端已签会返回 code 0），但没必要每个窗口都发两遍。
   * @param params.force - 忽略本地记忆，重新问一遍服务端。
   */
  let checkinInFlight = false
  const runCheckin = async (options = {}) => {
    if (checkinInFlight) return checkinState
    checkinInFlight = true
    try {
      return await runCheckinInner(options)
    } finally {
      checkinInFlight = false
    }
  }

  /**
   * 9074 说明是活动名额紧张（「当前参与用户太多」），不是我们请求错了。
   *
   * 官方客户端是用户手点一次，撞不上就明天；没人手点的时候应当继续替他试。
   * 前几次密一点（刚过 0 点时最容易放行），之后逐步拉开，最多试 20 次。
   */
  const scheduleBusyRetry = () => {
    if (variant.id !== 'cn') return
    if (checkinBusyRetries >= CHECKIN_BUSY_MAX_TRIES || checkinRetryTimer !== undefined) return
    checkinBusyRetries += 1
    const delay = checkinBusyRetryDelayMs(checkinBusyRetries)
    checkinRetryTimer = setTimeout(() => {
      checkinRetryTimer = undefined
      void runCheckin({ force: true }).catch(() => {})
    }, delay)
    checkinRetryTimer.unref?.()
  }

  /** 排下一个北京日 0 点之后的签到。 */
  const scheduleCheckin = () => {
    checkinTimer = setTimeout(() => {
      checkinTimer = undefined
      checkinBusyRetries = 0
      void runCheckin({ force: true }).catch(() => {})
      scheduleCheckin()
    }, msUntilNextBeijingMidnight())
    checkinTimer.unref?.()
  }

  /** 启动 5 秒后补一次，然后改成跨天定时。 */
  const startCheckin = () => {
    if (variant.id !== 'cn') return
    checkinTimer = setTimeout(() => {
      checkinTimer = undefined
      void runCheckin().catch(() => {})
      scheduleCheckin()
    }, 5_000)
    checkinTimer.unref?.()
  }

  /** 卸载时清掉定时。 */
  const stopCheckin = () => {
    if (checkinTimer !== undefined) clearTimeout(checkinTimer)
    if (checkinRetryTimer !== undefined) clearTimeout(checkinRetryTimer)
    checkinTimer = undefined
    checkinRetryTimer = undefined
  }

  return {
    variant,
    providerId,
    displayName,
    catalog,
    shim,
    refreshCatalog,
    runCheckin,
    startCheckin,
    stopCheckin,
    /** 构造/注册阶段捕获到的失败，插件页与状态文档据此解释「为什么没有模型」。 */
    setFailure: (error) => {
      adapterError = error instanceof Error ? `adapter: ${error.message}` : `adapter: ${String(error)}`
    },
    /** 标记 adapter 已注册，状态文档据此区分「没登录」与「没挂上」。 */
    markRegistered: () => {
      registered = true
    },
    /** 状态文档；每次都现读一次登录态，所以 App 里登录/登出能立刻反映出来。 */
    status: () => {
      try {
        reload()
      } catch (error) {
        // reload 本身抛错（配置字段形状不对之类）不能被吞掉，否则界面只会显示
        // 「未登录」而看不到真正的原因。
        lastError = error instanceof Error ? `probe: ${error.message}` : `probe: ${String(error)}`
      }
      return {
        variant: variant.id,
        providerId,
        displayName,
        registered,
        signedIn: snapshot !== undefined,
        userName: snapshot?.credential.userName ?? '',
        appDataDir: snapshot?.appDataDir ?? '',
        error: lastError,
        adapterError,
        appDataEnv: process.env.APPDATA ?? '',
        catalogSource: catalog.source,
        catalogFetchedAtMs: catalog.fetchedAtMs,
        catalogError: catalog.error,
        lastRefresh,
        checkin: checkinState,
        models: catalog.current().map((model) => ({ id: model.id, name: model.name, channel: model.channel })),
      }
    },
  }
}

/**
 * 插件入口。
 * @param ctx - Cordis 上下文。
 * @param refs - 配置引用。
 */
export async function apply(ctx, refs) {
  const config = () => configOf(refs)
  const logger = ctx.logger
  const runtimes = TRAE_VARIANTS.map((variant) => createVariantRuntime({ variant, config, logger }))
  const timers = []
  const cleanups = []

  /** 目录变了就让选择器重读一遍。 */
  const publish = () => {
    ctx.emit('llm/adapters-updated')
  }

  ctx.inject(['webServer'], (webCtx) => {
    webCtx.effect(() => {
      const dispose = webCtx.webServer.register({
        kind: 'exact',
        path: '/plugins/dsh-trae-bridge/status',
        handler: (req, res) => {
          if (req.method !== 'GET') {
            writeJson(res, 405, { error: 'method-not-allowed' })
            return
          }
          if (!isTrustedLoopback(req)) {
            writeJson(res, 403, { error: 'request-not-trusted' })
            return
          }
          writeJson(res, 200, { variants: runtimes.map((runtime) => runtime.status()) })
        },
      })
      return () => {
        dispose()
      }
    }, 'dsh-trae-bridge: status route')
    webCtx.effect(() => {
      const dispose = webCtx.webServer.register({
        kind: 'exact',
        path: '/plugins/dsh-trae-bridge/refresh',
        handler: (req, res) => {
          // 宿主的 webServer 只把 GET 派发给 exact 路由，所以刷新走 GET + query。
          if (req.method !== 'GET') {
            writeJson(res, 405, { error: 'method-not-allowed' })
            return
          }
          if (!isTrustedLoopback(req)) {
            writeJson(res, 403, { error: 'request-not-trusted' })
            return
          }
          const variant = new URL(req.url ?? '/', 'http://127.0.0.1').searchParams.get('variant') ?? 'cn'
          const runtime = runtimes.find((entry) => entry.variant.id === variant)
          if (runtime === undefined) {
            writeJson(res, 404, { error: `unknown variant "${variant}"` })
            return
          }
          runtime.refreshCatalog(true)
            .then((changed) => {
              if (changed === true) publish()
              writeJson(res, 200, runtime.status())
            })
            .catch((error) => {
              writeJson(res, 200, { ...runtime.status(), refreshError: error instanceof Error ? error.message : String(error) })
            })
        },
      })
      return () => {
        dispose()
      }
    }, 'dsh-trae-bridge: refresh route')
    webCtx.effect(() => {
      const dispose = webCtx.webServer.register({
        kind: 'exact',
        path: '/plugins/dsh-trae-bridge/checkin',
        handler: (req, res) => {
          if (req.method !== 'GET') {
            writeJson(res, 405, { error: 'method-not-allowed' })
            return
          }
          if (!isTrustedLoopback(req)) {
            writeJson(res, 403, { error: 'request-not-trusted' })
            return
          }
          const query = new URL(req.url ?? '/', 'http://127.0.0.1').searchParams
          const variant = query.get('variant') ?? 'cn'
          const runtime = runtimes.find((entry) => entry.variant.id === variant)
          if (runtime === undefined) {
            writeJson(res, 404, { error: `unknown variant "${variant}"` })
            return
          }
          const force = query.get('force') === '1'
          runtime.runCheckin({ force })
            .then((state) => {
              writeJson(res, 200, { variant, checkin: state })
            })
            .catch((error) => {
              writeJson(res, 200, { variant, error: error instanceof Error ? error.message : String(error) })
            })
        },
      })
      return () => {
        dispose()
      }
    }, 'dsh-trae-bridge: checkin route')
  })

  for (const runtime of runtimes) {
    // shim 的监听端口在 `listen(0)` 之后才确定，adapter 建模型描述时要用它拼
    // baseUrl，所以必须等绑定完成再构造。
    await runtime.shim.ready
    let adapter
    try {
      adapter = createTraeAdapter({
        providerId: runtime.providerId,
        displayName: runtime.displayName,
        catalog: runtime.catalog,
        shim: runtime.shim,
      })
    } catch (error) {
      logger?.error?.(`dsh-trae-bridge: ${runtime.displayName} adapter construction failed`, error)
      runtime.setFailure(error)
      continue
    }
    let release
    try {
      release = ctx.llm.registerAdapter([runtime.providerId], adapter.adapter)
    } catch (error) {
      logger?.error?.(`dsh-trae-bridge: ${runtime.displayName} provider registration failed`, error)
      runtime.setFailure(error)
      void runtime.shim.close()
      continue
    }
    cleanups.push(() => {
      try {
        release()
      } catch {
        // 卸载阶段的失败不该再抛回宿主。
      }
      void runtime.shim.close()
    })
    runtime.markRegistered()

    // 自动签到：只要 CN 版登录着就每天补一次，用户不用记得点。
    if (config().autoCheckin !== false) runtime.startCheckin()

    if (config().refreshCatalogOnStart !== false) {
      void runtime.refreshCatalog(false)
        .then((changed) => {
          if (changed === true) publish()
        })
        .catch((error) => {
          logger?.warn?.(`dsh-trae-bridge: ${runtime.displayName} catalog refresh failed`, error)
        })
    }

    // 「先开 DSH 再登录 Trae」也要能看见模型，所以未登录时按固定间隔重扫。
    const timer = setInterval(() => {
      if (runtime.status().signedIn) return
      void runtime.refreshCatalog(false)
        .then((changed) => {
          if (changed === true) publish()
        })
        .catch(() => {})
    }, CREDENTIAL_POLL_MS)
    timer.unref?.()
    timers.push(timer)
  }

  ctx.effect(() => () => {
    for (const timer of timers) clearInterval(timer)
    for (const runtime of runtimes) runtime.stopCheckin()
    for (const cleanup of cleanups) cleanup()
  }, 'dsh-trae-bridge: teardown')
}

/** 请求是否来自本机浏览器。 */
function isTrustedLoopback(req) {
  const host = req.headers.host
  if (typeof host !== 'string') return false
  const hostname = host.startsWith('[') ? host.slice(0, host.indexOf(']') + 1) : host.split(':')[0]
  if (!['127.0.0.1', 'localhost', '[::1]', '::1'].includes(hostname.toLowerCase())) return false
  const origin = req.headers.origin
  if (origin === undefined) return true
  try {
    return ['127.0.0.1', 'localhost', '[::1]', '::1'].includes(new URL(origin).hostname.toLowerCase())
  } catch {
    return false
  }
}

/** 写一个 JSON 响应。 */
function writeJson(res, status, body) {
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(payload),
  })
  res.end(payload)
}
