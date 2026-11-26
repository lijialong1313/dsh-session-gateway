/**
 * dsh-session-gateway —— DeepSeek Harness 插件（Host 半）
 *
 * 两件事：
 *   1. 为每个 LLM 请求注入 `x-session-id`（携带本次调用实际的会话 id）；
 *   2. 把上游的 `Retry-After` 头桥接给重试策略（`failure.providerRetryAfterMs`）。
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
 * 全部逻辑只用 Node 内置模块，无三方依赖、无安装脚本。
 *
 * @module lib/index.js
 */

import { AsyncLocalStorage } from 'node:async_hooks'

/** 注入的请求头名，与网关读取的头一致 */
const SESSION_HEADER = 'x-session-id'

/**
 * 幂等标记（跨模块实例共享）：插件被 HMR 重复加载时不叠加 fetch 补丁。
 */
const INSTALL_KEY = Symbol.for('dsh-session-gateway.fetch.v2')

/** AsyncLocalStorage：把当前请求的 sessionId 绑到异步调用链 */
const als = new AsyncLocalStorage()

/** 旁路记录捕获到的 Retry-After（毫秒），用队列避免并发下互相覆盖 */
const retryAfterQueue = []

/**
 * 记录一条 Retry-After，超上限时丢弃最旧的。
 *
 * @param {number} ms 等待毫秒
 */
function pushRetryAfter(ms) {
    if (!Number.isFinite(ms) || ms <= 0) {
        return
    }
    retryAfterQueue.push(ms)
    if (retryAfterQueue.length > 32) {
        retryAfterQueue.shift()
    }
}

/**
 * 取走最近一条 Retry-After（取后即删，避免串用到下一条无关错误）。
 *
 * @returns {number|undefined} 毫秒
 */
function takeRetryAfter() {
    return retryAfterQueue.shift()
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
        const injected = injectSessionHeader(input, init, sessionId)

        const response = await original.call(globalThis, injected.input, injected.init)

        // 只读头，不动 body：旁路记录 Retry-After
        try {
            if (response && (response.status === 503 || response.status === 429)) {
                const ms = parseRetryAfter(response.headers?.get?.('retry-after'))
                if (ms !== undefined) {
                    pushRetryAfter(ms)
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
    ctx.logger?.info?.('[session-gateway] fetch 补丁已安装（注入 %s + 捕获 Retry-After）',
        SESSION_HEADER)
    return dispose
}

/**
 * 插件入口。
 *
 * @param {object} ctx Cordis 上下文
 * @param {object} [config] 配置；{@code enabled:false} 可整体停用
 */
export function apply(ctx, config = {}) {
    if (config.enabled === false) {
        ctx.logger?.info?.('[session-gateway] 已按配置禁用')
        return
    }

    const disposeFetch = installFetchPatch(ctx)
    ctx.on?.('dispose', () => {
        disposeFetch()
        retryAfterQueue.length = 0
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
     * 错误钩子：把捕获的 Retry-After 附到失败对象。
     *
     * 事件名做多重尝试：不同 DSH 版本的命名可能不同，对不存在的事件注册在部分
     * 实现会抛异常，故逐个包裹 try，注册失败则跳过。
     */
    for (const event of ['agent/request-error', 'llm/error', 'agent/error']) {
        try {
            ctx.on(event, (failure, next) => {
                const advance = typeof next === 'function' ? next : () => undefined
                if (failure && typeof failure === 'object'
                        && failure.providerRetryAfterMs === undefined) {
                    const ms = takeRetryAfter()
                    if (ms !== undefined) {
                        failure.providerRetryAfterMs = ms
                    }
                }
                return advance()
            })
        } catch (error) {
            ctx.logger?.debug?.('[session-gateway] 事件 %s 不可用，跳过: %s',
                event, error?.message ?? error)
        }
    }

    ctx.logger?.info?.('[session-gateway] 已启用')
}

export default { apply }
