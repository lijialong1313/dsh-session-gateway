/**
 * dsh-session-gateway 自测。
 *
 * 不依赖 DSH 运行时：构造一个最小假 ctx，按宿主契约驱动事件。
 *
 * 宿主契约：
 *   · `llm/stream` 的 listener 必须同步调用 next()；
 *   · next() 同步返回一个 async generator（AsyncIterable）；
 *   · listener 必须同步返回 AsyncIterable（返回 Promise 会让宿主对 Promise 取
 *     Symbol.asyncIterator 时抛错，所有 LLM 流中断）。
 * 本测试据此驱动，并在关键处直接断言返回类型，用于拦截这类回归。
 *
 * 运行：node --test test/plugin.test.js
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { apply } from '../lib/index.js'

/**
 * 最小假 ctx：收集事件处理器，提供 logger / dispose / 手动 emit。
 *
 * @returns {object} 假 ctx
 */
function fakeCtx() {
    const handlers = new Map()
    const disposeHandlers = []
    return {
        logger: { info() {}, warn() {}, debug() {} },
        on(event, handler) {
            if (event === 'dispose') {
                disposeHandlers.push(handler)
                return
            }
            if (!handlers.has(event)) {
                handlers.set(event, [])
            }
            handlers.get(event).push(handler)
        },
        /**
         * 触发事件。对 llm/stream 采用真实契约：handler 同步返回。
         *
         * @param {string} event 事件名
         * @param {...any} args 参数（最后一个是 next，对 waterfall）
         * @returns {any} 结果
         */
        emit(event, ...args) {
            const list = handlers.get(event) ?? []
            if (list.length === 0) {
                // 没有处理器：直接调用 next（若有）
                const last = args[args.length - 1]
                return typeof last === 'function' ? last() : last
            }
            // 只有一个 handler（本插件场景）：同步调用
            const [handler] = list
            return handler(...args)
        },
        dispose() {
            for (const fn of disposeHandlers) {
                fn()
            }
        },
    }
}

/**
 * 造底层 fetch：记录收到的请求头/方法，返回可控响应。
 *
 * @param {object} [options] 行为
 * @param {number} [options.status] 响应状态
 * @param {object} [options.headers] 响应头
 * @returns {object} { calls } —— 但注意调用要经 globalThis.fetch
 */
function makeFetchRecorder({ status = 200, headers = {} } = {}) {
    const calls = []
    /** 底层 fetch（apply 之前装，插件会包在它之上） */
    function base(input, init) {
        const request = (input instanceof Request || input instanceof URL)
            ? new Request(input, init)
            : new Request(String(input), init)
        calls.push({
            url: request.url,
            method: request.method,
            headers: Object.fromEntries(request.headers.entries()),
            body: request.method === 'GET' ? null : request.clone?.().text?.(),
        })
        return Promise.resolve(new Response('{}', { status, headers }))
    }
    return { base, calls }
}

/**
 * 一个真实的 async generator，模拟 adapterStream。
 *
 * 在迭代（next）时才发出 fetch —— 这与宿主 `for await` 的时序一致。
 *
 * @param {Function} fireFetch 触发一次 fetch 的函数
 * @returns {AsyncGenerator} generator
 */
function makeAdapterStream(fireFetch) {
    return (async function* adapter() {
        await fireFetch()
        yield { type: 'start' }
        yield { type: 'text', value: 'hi' }
        yield { type: 'finish' }
    })()
}

test('llm/stream 同步返回 AsyncIterable（不是 Promise）——关键契约', async () => {
    const original = globalThis.fetch
    const { base, calls } = makeFetchRecorder()
    globalThis.fetch = base          // 底层先装
    const ctx = fakeCtx()
    apply(ctx)                        // 插件包在其上
    try {
        const next = () => makeAdapterStream(
            () => globalThis.fetch('http://g/v1/chat/completions', { method: 'POST' }))

        // 同步调用 handler，拿到返回值
        const returned = ctx.emit('llm/stream', { sessionId: 'sess-A' }, next)

        // 核心断言：返回值不能是 Promise，否则宿主 for-await 会中断
        assert.notEqual(typeof returned?.then, 'function',
            'llm/stream 不能返回 Promise（宿主对返回取 asyncIterator，Promise 会断流）')
        assert.equal(typeof returned?.[Symbol.asyncIterator], 'function',
            'llm/stream 必须返回 AsyncIterable')

        // 消费流，fetch 应带上会话头
        const seen = []
        for await (const chunk of returned) {
            seen.push(chunk)
        }
        assert.equal(calls.length, 1, '迭代时应发出一次 fetch')
        assert.equal(calls[0].headers['x-session-id'], 'sess-A',
            'x-session-id 应等于本次 sessionId')
    } finally {
        ctx.dispose()
        globalThis.fetch = original
    }
})

test('并发不同会话交错迭代：各自带各自 sessionId，不串号', async () => {
    const original = globalThis.fetch
    const { base, calls } = makeFetchRecorder()
    globalThis.fetch = base
    const ctx = fakeCtx()
    apply(ctx)
    try {
        // 两个会话各拿到一条流，交错消费（模拟并行 subagent）
        const mk = (sid) => ctx.emit('llm/stream', { sessionId: sid },
            () => makeAdapterStream(() => globalThis.fetch(`http://g/${sid}`, { method: 'POST' })))
        const streamA = mk('sess-A')
        const streamB = mk('sess-B')

        const itA = streamA[Symbol.asyncIterator]()
        const itB = streamB[Symbol.asyncIterator]()
        // 交错：A 消费一环，让出；B 消费；再回到 A
        await itA.next()
        await new Promise(r => setTimeout(r, 5))
        await itB.next()
        await itA.next()
        await itB.next()

        const byUrl = {}
        for (const c of calls) {
            byUrl[c.url] = c.headers['x-session-id']
        }
        assert.equal(byUrl['http://g/sess-A'], 'sess-A', 'A 的请求必须是 A 的会话')
        assert.equal(byUrl['http://g/sess-B'], 'sess-B', 'B 的请求必须是 B 的会话')
    } finally {
        ctx.dispose()
        globalThis.fetch = original
    }
})

test('缺 sessionId：handler 原样透传 next() 的返回值', async () => {
    const original = globalThis.fetch
    const { base, calls } = makeFetchRecorder()
    globalThis.fetch = base
    const ctx = fakeCtx()
    apply(ctx)
    try {
        const sentinel = makeAdapterStream(
            () => globalThis.fetch('http://g/x', { method: 'POST' }))
        const returned = ctx.emit('llm/stream', {}, () => sentinel)
        // 无 sessionId 时不包装，返回 next() 原始结果
        assert.equal(returned, sentinel, '无 sessionId 应原样返回 next() 的结果')

        for await (const _ of returned) { /* 消费 */ }
        assert.equal(calls[0].headers['x-session-id'], undefined,
            '无 sessionId 时不应伪造头')
    } finally {
        ctx.dispose()
        globalThis.fetch = original
    }
})

test('调用方已显式设置 x-session-id 时不覆盖', async () => {
    const original = globalThis.fetch
    const { base, calls } = makeFetchRecorder()
    globalThis.fetch = base
    const ctx = fakeCtx()
    apply(ctx)
    try {
        const stream = ctx.emit('llm/stream', { sessionId: 'from-harness' },
            () => makeAdapterStream(() => globalThis.fetch('http://g/x', {
                method: 'POST',
                headers: { 'x-session-id': 'from-caller' },
            })))
        for await (const _ of stream) { /* 消费 */ }
        assert.equal(calls[0].headers['x-session-id'], 'from-caller',
            '调用方显式指定的值优先')
    } finally {
        ctx.dispose()
        globalThis.fetch = original
    }
})

test('init 覆盖 input（Request）场景：不丢调用方 method/signal，仍注入会话头', async () => {
    const original = globalThis.fetch
    const { base, calls } = makeFetchRecorder()
    globalThis.fetch = base
    const ctx = fakeCtx()
    apply(ctx)
    try {
        const stream = ctx.emit('llm/stream', { sessionId: 'S' },
            () => makeAdapterStream(async () => {
                // input 是 Request，init 里改 method —— 标准 fetch 语义应以 init 为准
                const req = new Request('http://g/req', { method: 'GET' })
                await globalThis.fetch(req, { method: 'POST' })
            }))
        for await (const _ of stream) { /* 消费 */ }
        assert.equal(calls[0].method, 'POST',
            'init.method 应覆盖 input.method（标准 fetch 语义）')
        assert.equal(calls[0].headers['x-session-id'], 'S', '会话头仍应注入')
    } finally {
        ctx.dispose()
        globalThis.fetch = original
    }
})

test('503 的 Retry-After 被附加为 providerRetryAfterMs', async () => {
    const original = globalThis.fetch
    const recorder = makeFetchRecorder({ status: 503, headers: { 'retry-after': '7' } })
    globalThis.fetch = recorder.base
    const ctx = fakeCtx()
    apply(ctx)
    try {
        const stream = ctx.emit('llm/stream', { sessionId: 's1' },
            () => makeAdapterStream(() => globalThis.fetch('http://g/limited', { method: 'POST' })))
        for await (const _ of stream) { /* 消费触发 503 */ }

        const failure = {}
        // 错误钩子：单个 handler，同步或异步返回均可
        const ret = ctx.emit('agent/request-error', failure, () => undefined)
        assert.equal(failure.providerRetryAfterMs, 7000,
            'Retry-After: 7 应解析成 7000ms 写入 providerRetryAfterMs')
        await ret
    } finally {
        ctx.dispose()
        globalThis.fetch = original
    }
})

test('dispose 后 fetch 被还原', () => {
    const original = globalThis.fetch
    const { base } = makeFetchRecorder()
    globalThis.fetch = base
    const ctx = fakeCtx()
    apply(ctx)
    assert.notEqual(globalThis.fetch, base, '启用后 fetch 应被补丁')
    ctx.dispose()
    assert.equal(globalThis.fetch, base, 'dispose 后应还原')
    globalThis.fetch = original
})

test('重复 apply 不叠加补丁', () => {
    const original = globalThis.fetch
    const { base } = makeFetchRecorder()
    globalThis.fetch = base
    const c1 = fakeCtx(); apply(c1)
    const afterFirst = globalThis.fetch
    const c2 = fakeCtx(); apply(c2)
    assert.equal(globalThis.fetch, afterFirst, '第二次 apply 不应再包一层')
    c1.dispose(); c2.dispose()
    globalThis.fetch = original
})
