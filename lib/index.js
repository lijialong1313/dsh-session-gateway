/**
 * dsh-session-gateway —— DeepSeek Harness 插件（Host 半）
 *
 * 三件事：
 *   1. 为每个 LLM 请求注入 `x-session-id`（携带本次调用实际的会话 id）；
 *   2. 把上游的 `Retry-After` 头桥接给重试策略（`failure.providerRetryAfterMs`），
 *      让 `dsh-llm-retry` 按服务端指定的时间精确等待，而不是盲目 ~500ms 退避；
 *   3. （v0.2.0 新增，Plugins 页可勾选）`autoRetry`：当网关排队（503/429 带
 *      Retry-After）时，按「排队轮询」无限重试，直到请求真正完成或被用户取消，
 *      不再受 `dsh-llm-retry` 默认的 ~5 次预算限制。对主会话与所有 in-process
 *      subagent 都生效。
 *
 * ── `llm/stream` 契约 ──
 *   · listener 必须同步返回，不能是 async function；
 *   · 返回值必须是同步产出的 AsyncIterable（adapterStream 是 `async *`，
 *     调用它同步得到 generator，宿主随后 `for await` 它）。
 *   返回 Promise 会让宿主对 Promise 取 `Symbol.asyncIterator` 时抛错，
 *   直接中断所有 LLM 流。
 *
 * ── 会话标识使用 ALS 而非单变量 ──
 *   DSH 会并行执行多个 subagent，各有 sessionId。单变量会让后发起的调用覆盖
 *   先发起的，导致 A 会话的请求带上 B 的 id，网关的「按会话并发控制」随之失效，
 *   且两个 id 都合法，日志中难以分辨。
 *
 * ── agent.id === session.id（关键，决定 subagent 也能排队）──
 *   dsh-agent-loop 的工厂 `initializeAgent` 里 `const id = session.id`，然后
 *   `new ReactLoopAgent(loopCtx, id, ..., session, ...)`——同一个值。所以
 *   `agent/request-error` payload 里的 `agent.id` 与 `llm/stream` 的
 *   `options.sessionId` 完全相等。本插件用该 id 作为 per-session 表的主键：
 *   fetch 补丁按「本调用绑定的 sessionId」记 Retry-After，错误钩子按
 *   `agent.id` 取走它。主会话与 subagent 各自独立，不会串号，也不会把
 *   一个会话的排队时间误用到另一个会话。
 *
 * ── 错误钩子是 waterfall 的 PREPEND（最外层）──
 *   `agent/request-error` 是 waterfall 事件（宿主 `await` 其组合结果，
 *   `if (action?.kind !== 'retry') throw`）。
 *   · autoRetry 开 且 取到本会话的 Retry-After：等待该时长后**不**调用
 *     `next()`，直接返回 `{ kind: 'retry' }` —— 最外层 listener 的返回值就是
 *     组合结果，且不调 `next()` 会「veto」掉内层（含 dsh-llm-retry 的 normal-5
 *     预算），于是无限排队轮询；
 *   · 其余情况（autoRetry 关 / 没取到）：用「带 `providerRetryAfterMs` 字段的
 *     浅拷贝**替换** `payload.failure`」（原记录是宿主 `Object.freeze` 的 frozen
 *     对象，不可直接加属性；payload 信封可换引用），再调用 `next()` 交给
 *     dsh-llm-retry 按预算重试（它真正读取的就是这个字段）。
 *
 * 全部逻辑只用 Node 内置模块 + schemastery（经 peerDependencies 指向安装目录的
 * 规范拷贝），无安装脚本。
 *
 * @module lib/index.js
 */

import { AsyncLocalStorage } from 'node:async_hooks'

/**
 * 解析 `@deepseek-ai/schemastery`（构建 Config 用）。
 *
 * 用顶层动态 import + 兜底，而不是静态 `import z from ...`：
 *   · 真实 DSH 运行时里，本插件是 junction 到 `D:\0AI\...` 的 linked 包，宿主
 *     的 profile-resolution 拦截会把它 import 的 `@deepseek-ai/schemastery`
 *     路由到安装目录（ASAR）里的规范拷贝（v3.19.0，带 `.volatile()`/`.simplify()`），
 *     于是拿到的是**真** schemastery —— Config schema 由此构建（页面由
 *     browser 半 lib/client.js 渲染，DSH 无自动生成页机制，见其头注释）。
 *   · 本地 `node --test`（不在 DSH 宿主里）时，该包从 `D:\0AI` 向上解析不到，
 *     动态 import 会 reject —— 此时回退到一个**仅满足模块可加载**的最小桩，
 *     让单元测试能跑起来。桩不参与任何生产逻辑：DSH 里 import 永远成功，桩永不执行。
 *
 * `await import()` 使本模块带顶层 await；宿主本就用 `import(fileUrl)` 加载插件
 * 并 await 其模块命名空间，TLA 不影响加载（import() 返回的 Promise 在 TLA 完成时兑现）。
 */
let z
try {
    z = (await import('@deepseek-ai/schemastery')).default
} catch {
    z = makeMinimalSchemastery()
}

/**
 * 最小 schemastery 桩：仅供非 DSH 环境（本地 `node --test`）让本模块可加载。
 *
 * 生产（DSH）里 `z` 是真 schemastery，本函数永不执行。它只需让下面的
 * `z.object({...}).boolean().default(...).volatile()` 链不抛错，并让导出的
 * `Config` 带上宿主 loader 做 duck-type 判断时看的 `['~standard'].vendor`。
 * 测试从不调用 `Config.validate` / 读取其内部，故无需实现校验语义。
 */
function makeMinimalSchemastery() {
    const makeChain = () => {
        const c = {}
        c.default = () => c
        c.volatile = () => c
        c.optional = () => c
        c.describe = () => c
        return c
    }
    return {
        boolean: makeChain,
        number: makeChain,
        string: makeChain,
        object: (shape) => {
            const base = makeChain()
            base.simplify = () => ({ ...shape })
            base['~standard'] = { version: 1, vendor: 'schemastery', validate: () => ({ value: shape } ) }
            base.meta = { volatile: Object.fromEntries(Object.keys(shape).map(k => [k, true])) }
            return base
        },
    }
}

/** 注入的请求头名，与网关读取的头一致 */
const SESSION_HEADER = 'x-session-id'

/**
 * Plugins 页可编辑的配置（browser 半 lib/client.js 渲染，DSH 无自动生成页
 * 机制）。两个字段都是 `.volatile()`：切换**就地生效、不重启插件**，事件处理时
 * 实时读取最新值。
 *
 *   · enabled    总开关。false 时不再注入 x-session-id（网关按匿名请求处理：
 *                满槽直接 429 快速失败，不排队），也不做任何 Retry-After 处理。
 *   · autoRetry  「自动无限重试」勾选。true 时按服务端 Retry-After 排队轮询，
 *                直到请求完成或被取消，不受 dsh-llm-retry 的 ~5 次预算限制。
 *
 * 宿主契约：声明 Config 的行，其 settings 命名空间 = 行 id（session-gateway）。
 * DSH 没有「声明 Config 就自动生成设置页」的机制（Host 侧 autoGenerate 标记
 * 无 web 端消费方）——页面由本包的 browser 半 lib/client.js 手写（Plugins 页
 * 的 plugins.bundle.config / plugins.row.config 槽位，见其头注释）。写入走
 * configEditor.edit，volatile 字段不触发重启。
 */
export const Config = z.object({
    enabled: z.boolean().default(true).volatile(),
    autoRetry: z.boolean().default(false).volatile(),
})

/** 幂等标记（跨模块实例共享）：插件被 HMR 重复加载时不叠加 fetch 补丁。 */
const INSTALL_KEY = Symbol.for('dsh-session-gateway.fetch.v2')

/** AsyncLocalStorage：把当前请求的 sessionId 绑到异步调用链 */
const als = new AsyncLocalStorage()

/**
 * per-session 的 Retry-After 捕获表：sessionId -> { ms, ts }。
 *
 * 用 Map 而非全局 FIFO 队列：主会话与多个 subagent 并发 503 时，各自按
 * sessionId 存取，互不覆盖/串号。错误钩子按 `agent.id`（= sessionId）取走，
 * 取后即删。
 */
const retryAfterBySession = new Map()

/** 表的软上限（防泄漏）；超出时丢最旧的一条。 */
const RETRY_AFTER_CAP = 64

/**
 * 读取一个可能为 volatile 引用的配置字段的当前值。
 *
 * volatile 字段在 `fiber.effectiveConfig` 里是冻结的 `{ get }` 引用；
 * 非 volatile / 缺省时是普通值或 undefined。统一处理，取不到用 `def` 兜底。
 *
 * @param {any} v 字段值（引用或普通值）
 * @param {any} def 缺省值
 * @returns {any} 当前值
 */
function readVolatile(v, def) {
    if (v && typeof v === 'object' && typeof v.get === 'function') {
        return v.get()
    }
    return (v === undefined || v === null) ? def : v
}

/**
 * 取事件时刻的「活」配置：优先 `ctx.fiber.effectiveConfig`（运行时就地更新的
 * volatile 引用），回退到 apply 时捕获的 config。保证用户在 Plugins 页切换后，
 * 下一次事件就用到新值。
 *
 * @param {object} ctx Cordis 上下文
 * @param {object} captured apply 时捕获的 config
 * @returns {object|undefined} 活配置
 */
function liveConfig(ctx, captured) {
    const eff = ctx?.fiber?.effectiveConfig
    if (eff && typeof eff === 'object') {
        return eff
    }
    return captured
}

/**
 * 记录一条 Retry-After（毫秒）到对应会话，超上限丢最旧的。
 *
 * @param {string|undefined} sessionId 本次调用的会话 id
 * @param {number} ms 等待毫秒
 */
function pushRetryAfter(sessionId, ms) {
    if (!sessionId || !Number.isFinite(ms) || ms <= 0) {
        return
    }
    retryAfterBySession.set(sessionId, { ms, ts: Date.now() })
    if (retryAfterBySession.size > RETRY_AFTER_CAP) {
        let oldestKey = undefined
        let oldestTs = Infinity
        for (const [k, e] of retryAfterBySession) {
            if (e.ts < oldestTs) {
                oldestTs = e.ts
                oldestKey = k
            }
        }
        if (oldestKey !== undefined) {
            retryAfterBySession.delete(oldestKey)
        }
    }
}

/**
 * 取走某会话最近一条 Retry-After（取后即删，避免串用到下一条无关错误）。
 *
 * @param {string|undefined} sessionId 会话 id
 * @returns {number|undefined} 毫秒
 */
function takeRetryAfter(sessionId) {
    if (!sessionId) {
        return undefined
    }
    const entry = retryAfterBySession.get(sessionId)
    if (!entry) {
        return undefined
    }
    retryAfterBySession.delete(sessionId)
    return entry.ms
}

/**
 * 解析 `Retry-After`（RFC 9110 的两种形式：秒数 或 HTTP-date）。
 *
 * @param {string|null} value 头值
 * @returns {number|undefined} 毫秒
 */
function parseRetryAfter(value) {
    if (!value) {
        return undefined
    }
    const trimmed = String(value).trim()
    if (/^\d+$/.test(trimmed)) {
        return Number(trimmed) * 1000
    }
    const at = Date.parse(trimmed)
    if (!Number.isNaN(at)) {
        const delta = at - Date.now()
        return delta > 0 ? delta : undefined
    }
    return undefined
}

/**
 * 可被 AbortSignal 提前结束、且不会因已 abort 而悬挂的延时。
 *
 * 排队轮询期间用户可能取消该 turn：此时不应继续等满，应尽快让出，由宿主
 * `signal.throwIfAborted()` 把这次「retry」判定丢弃。已 abort 则立即返回。
 *
 * @param {number} ms 等待毫秒
 * @param {AbortSignal|undefined} signal turn 的中止信号
 * @returns {Promise<void>}
 */
function abortableDelay(ms, signal) {
    return new Promise((resolve) => {
        if (signal?.aborted) {
            return resolve()
        }
        let timer
        const onAbort = () => {
            clearTimeout(timer)
            resolve()
        }
        signal?.addEventListener('abort', onAbort, { once: true })
        timer = setTimeout(() => {
            signal?.removeEventListener('abort', onAbort)
            resolve()
        }, ms)
    })
}

/**
 * 把 sessionId 写进一次 fetch 的请求头，返回应交给原始 fetch 的参数。
 *
 * 规则：
 *   · 调用方已显式带该头 → 不覆盖；
 *   · 没有 sessionId → 原样返回；
 *   · 否则优先「重建 Request」。重建失败（某些非标准形态）则退到改 init.headers。
 *
 * @param {any} input 原始 input
 * @param {any} init 原始 init
 * @param {string|undefined} sessionId 本次会话 id
 * @returns {{input: any, init: any}} 处理后的参数
 */
function injectSessionHeader(input, init, sessionId) {
    if (!sessionId) {
        return { input, init }
    }

    try {
        // 用标准构造器统一处理 string/URL/Request + 可选 init：
        // `new Request(input, init)` 三种 input 都合法，且会正确让 init 覆盖 input。
        const base = new Request(input, init)
        const headers = new Headers(base.headers)
        if (headers.has(SESSION_HEADER)) {
            return { input, init }   // 调用方已指定该头 → 完全不改，原样透传
        }
        headers.set(SESSION_HEADER, String(sessionId))
        // 头已并入 request，不再传 init（传入会用 init.headers 覆盖上面的合并结果）。
        // method/body 已由 new Request(base,...) 保留，signal 与原 request 状态联动。
        return { input: new Request(base, { headers }), init: undefined }
    } catch {
        // 退回：合并进 init.headers（不丢调用方原有头）
        const headers = mergeHeader(init?.headers, SESSION_HEADER, String(sessionId))
        return { input, init: { ...(init ?? {}), headers } }
    }
}

/**
 * 在给定 headers 上补一个头（已存在则不动），返回新的 Headers。
 *
 * @param {HeadersInit|undefined} existing 原头
 * @param {string} name 头名
 * @param {string} value 头值
 * @returns {Headers}
 */
function mergeHeader(existing, name, value) {
    const headers = new Headers(existing ?? {})
    if (!headers.has(name)) {
        headers.set(name, value)
    }
    return headers
}

/**
 * 同步地把 AsyncIterable 的每一环包进 ALS 上下文。
 *
 * 本函数必须同步返回 AsyncIterable。若写成 async function，返回值变为 Promise，
 * 宿主 `for await` 时取不到 asyncIterator，流会中断。真正的 fetch 发生在
 * {@code it.next()} 被消费的时刻，因此 ALS 绑定必须落在每次 {@code it.next()} 上。
 *
 * @param {any} value 待包装的值
 * @param {object} store ALS store
 * @returns {any} AsyncIterable → 包装后的 AsyncIterable；其它 → 原样
 */
function bindIterable(value, store) {
    if (!value || typeof value[Symbol.asyncIterator] !== 'function') {
        // 非 AsyncIterable（异常形态）：原样返回，不改变类型。
        return value
    }

    return {
        [Symbol.asyncIterator]() {
            const inner = value[Symbol.asyncIterator]()
            return {
                next(...args) {
                    return als.run(store, () => inner.next(...args))
                },
                return(...args) {
                    return als.run(store, () => inner.return?.(...args)
                        ?? Promise.resolve({ done: true, value: undefined }))
                },
                throw(...args) {
                    return als.run(store, () => inner.throw?.(...args)
                        ?? Promise.reject(args[0]))
                },
            }
        },
    }
}

/**
 * 安装 fetch 补丁（幂等）。
 *
 * 补丁做两件事（都在调用时实时读取活配置，因此 enabled/autoRetry 就地生效）：
 *   · 注入 x-session-id（仅当 enabled）；
 *   · 在 503/429 响应上读 Retry-After，按「本次调用的 sessionId」记入
 *     per-session 表（仅当 enabled；匿名请求没有会话，不记）。
 *
 * @param {object} ctx Cordis 上下文
 * @returns {Function} 卸载函数
 */
function installFetchPatch(ctx) {
    if (globalThis[INSTALL_KEY]) {
        return globalThis[INSTALL_KEY].dispose
    }

    const original = globalThis.fetch
    if (typeof original !== 'function') {
        ctx.logger?.warn?.('[session-gateway] globalThis.fetch 不存在，跳过补丁')
        return () => {}
    }

    /**
     * 补丁后的 fetch。
     *
     * 声明为 async function：内部 `return original(...)` 会自然 await 原函数的结果；
     * 若某个第三方补丁同步返回 Response，也能原样透传，不破坏链式叠加。
     */
    const patched = async function patchedFetch(input, init) {
        const store = als.getStore()
        const sessionId = store?.sessionId

        // 总开关：关掉时不注入头、也不记 Retry-After（请求按匿名走）。
        const enabled = readVolatile(
            (ctx.fiber?.effectiveConfig ?? ctx._sgConfig)?.enabled, true)

        const injected = enabled ? injectSessionHeader(input, init, sessionId)
            : { input, init }

        const response = await original.call(globalThis, injected.input, injected.init)

        // 只读头，不动 body：按会话旁路记录 Retry-After
        try {
            if (enabled && sessionId
                    && response && (response.status === 503 || response.status === 429)) {
                const ms = parseRetryAfter(response.headers?.get?.('retry-after'))
                if (ms !== undefined) {
                    pushRetryAfter(sessionId, ms)
                }
            }
        } catch {
            // 读头失败绝不影响主流程
        }

        return response
    }

    globalThis.fetch = patched

    /**
     * 卸载：仅当当前补丁仍是自己时才还原，避免移除其他插件后来叠加的补丁。
     */
    const dispose = () => {
        if (globalThis.fetch === patched) {
            globalThis.fetch = original
        }
        delete globalThis[INSTALL_KEY]
    }

    globalThis[INSTALL_KEY] = { patched, original, dispose }
    ctx.logger?.info?.('[session-gateway] fetch 补丁已安装（注入 %s + 按会话捕获 Retry-After）',
        SESSION_HEADER)
    return dispose
}

/**
 * 插件入口。
 *
 * @param {object} ctx Cordis 上下文
 * @param {object} [config] 解析后的配置（volatile 字段为就地更新的引用）
 */
export function apply(ctx, config = {}) {
    // 把本次 apply 捕获的 config 挂到 ctx 上，供 fetch 补丁与事件钩子在调用时
    // 读取（优先 fiber.effectiveConfig，回退到这里）。
    ctx._sgConfig = config

    const disposeFetch = installFetchPatch(ctx)
    // 卸载：随 fiber 生命周期自动清理。事件 listener 由 cordis 随 fiber 自动注销，
    // 这里只需还原全局 fetch 补丁 + 清空 per-session 表（幂等）。
    ctx.effect?.(() => () => {
        disposeFetch()
        retryAfterBySession.clear()
    })

    /**
     * llm/stream：把 sessionId 绑到本调用的异步链，并同步返回包装后的流。
     *
     * 同步函数，返回 AsyncIterable（见 bindIterable）。若 next() 返回的不是
     * AsyncIterable，原样透传，保持协议不被破坏。
     */
    ctx.on('llm/stream', (options, next) => {
        const sessionId = options?.sessionId
        if (!sessionId) {
            return next()
        }
        const store = { sessionId: String(sessionId) }
        // 同步调用 next() 拿到 generator，再同步包装它 —— 全程不产生 Promise。
        return bindIterable(next(), store)
    })

    /**
     * agent/request-error（waterfall，PREPEND = 最外层）：
     *
     *   · enabled 关 → 直接 next()（不做任何处理，交给宿主默认）；
     *   · autoRetry 开 且 取到本会话（agent.id）的 Retry-After → 等待该时长后
     *     返回 { kind:'retry' } 且**不** next()：veto 掉 dsh-llm-retry 的 normal-5
     *     预算 → 无限排队轮询（主会话与 subagent 都覆盖）；
     *   · 其余 → 用「带 providerRetryAfterMs 字段的浅拷贝替换 payload.failure」
     *     （原记录是 frozen，不可加属性；dsh-llm-retry 真正读取的就是该字段），
     *     再 next() 交给 dsh-llm-retry 按预算重试。
     *
     * 事件为 scope-filtered：主会话与各 subagent 的失败都会到达这里，且
     * payload.agent.id 等于该会话 id，故 per-session 表天然对齐。
     */
    ctx.on('agent/request-error', async (payload, next) => {
        const advance = typeof next === 'function' ? next : () => undefined
        const failure = payload?.failure
        if (!failure) {
            return advance()
        }

        const cfg = liveConfig(ctx, config)
        const enabled = readVolatile(cfg?.enabled, true)
        if (!enabled) {
            return advance()
        }

        const autoRetry = readVolatile(cfg?.autoRetry, false)
        const agentId = payload?.agent?.id
        const ms = takeRetryAfter(agentId)

        if (autoRetry && ms !== undefined) {
            // 排队轮询：按服务端指定时间等待，可被该 turn 的中止信号提前结束。
            await abortableDelay(ms, payload?.signal)
            // 不 next()：最外层返回值即组合结果 {kind:'retry'}，veto 内层预算。
            // 若期间被中止，宿主随后 signal.throwIfAborted() 会丢弃这次 retry。
            return { kind: 'retry' }
        }

        // 常规路径：把服务端 Retry-After 交给 dsh-llm-retry 精确等待（≤ 其 maxDelayMs）。
        //
        // 宿主构建的 LlmFailure 记录是 frozen（Object.freeze，见 dsh-llm
        // adapter-failure.ts / index.ts；接口字段全 readonly）。在 ESM strict 下
        // 对它直接加属性会抛 TypeError（Cannot add property providerRetryAfterMs,
        // object is not extensible）——这正是曾经打断整轮运行的那个报错。
        //
        // 修法：不碰原对象，而是用「带该字段的浅拷贝」替换 payload.failure。
        // payload 信封本身是 waterfall dispatch 处的普通对象（可扩展、且在所有
        // listener 之间共享引用），替换后内层 dsh-llm-retry 读 payload.failure 时
        // 就能拿到 providerRetryAfterMs，按服务端时间精确等待。
        if (ms !== undefined && failure.providerRetryAfterMs === undefined) {
            payload.failure = Object.freeze({ ...failure, providerRetryAfterMs: ms })
        }
        return advance()
    }, { prepend: true })

    ctx.logger?.info?.('[session-gateway] 已启用（autoRetry=%s）',
        readVolatile(config?.autoRetry, false))
}

export default { apply, Config }
