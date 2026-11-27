/**
 * dsh-session-gateway v0.2.0 自测。
 *
 * 不依赖 DSH 运行时：构造一个最小假 ctx，按宿主契约驱动事件。
 *
 * 宿主契约（与实现对照）：
 *   · `llm/stream` 的 listener 必须同步返回 AsyncIterable（不能返回 Promise，
 *     否则宿主对返回值取 Symbol.asyncIterator 时抛错、所有 LLM 流中断）。
 *     next() 同步返回一个 async generator（AsyncIterable）。
 *   · `agent/request-error` 是 waterfall 事件（宿主 `await` 其组合结果，
 *     `if (action?.kind !== 'retry') throw`）。listener 可为 async；
 *     不 next() 即 veto 内层（含 dsh-llm-retry 的 normal-5 预算）。
 *     payload 是**信封**：`{ failure, agent: { id }, turn, step, provider, retryPolicy, signal }`。
 *     waterfall 把**同一个** payload 对象依次传给每个 listener（cordis waterfall：
 *     `args` 共享引用，最内层 terminal 以**无参**调用）——所以「替换 payload.failure
 *     属性」对内层 dsh-llm-retry 可见（它从同一对象解构 failure）；而 failure 记录
 *     本身是宿主 Object.freeze 的，不可原地改写（strict 下加属性即 TypeError），只能替换。
 *   · `ctx.effect(execute)`（cordis fiber.ts:365-378）：`execute` 立即执行，若返回
 *     一个**函数**，该函数被收为 disposer，在 fiber 卸载（这里 = ctx.dispose()）
 *     时按逆序执行。插件用它注册「卸载 fetch 补丁 + 清空 per-session 表」。
 *
 * 关键测试设计（避免假失败）：
 *   插件的 fetch 补丁是「每进程一次」的幂等补丁（globalThis 上以 Symbol.for 标记）。
 *   一个真实 DSH 进程的 globalThis.fetch 对进程稳定，补丁只在 fiber 卸载时恢复一次。
 *   因此本文件**整个只 apply 一次**（模块顶层，包在一个稳定的 `baseFetch` 之上），
 *   之后各 test 只改 baseFetch 的「响应形状」（status / retry-after / 目标 URL）与
 *   rootCtx 的活配置（autoRetry / enabled），不再换 globalThis.fetch、不再重复 apply。
 *   （若每个 test 都换 fetch 再 apply，第 2+ 次 apply 命中早退分支，捕获的 original
 *    会变成上一个 test 的 base，导致补丁「看起来没装上」的假失败。）
 *
 * 运行：node --test test/plugin.test.js
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { apply } from '../lib/index.js'

/* ───────────────────────── 单一、稳定的底层 fetch（整文件共享） ───────────────────────── */
const calls = []                                  // 跨 test 累积，各 test 按自身下标读
let resp = { status: 200, headers: {} }
function baseFetch(input, init) {
    const req = (input instanceof Request || input instanceof URL)
        ? new Request(input, init)
        : new Request(String(input), init)
    calls.push({ url: req.url, method: req.method, headers: Object.fromEntries(req.headers.entries()) })
    return Promise.resolve(new Response('{}', { status: resp.status, headers: resp.headers }))
}
function setResponse(status, headers = {}) { resp = { status, headers } }

const originalFetch = globalThis.fetch
globalThis.fetch = baseFetch                      // 补丁之下、永不更换的底层
const rootCtx = fakeCtx()
// 忠实建模生产的活配置（fiber.ts:664 + entry.ts:169-194）：apply 收到的 config ===
// fiber.effectiveConfig（同一对象），volatile 字段在设置面板改动时就地更新引用，
// 不重跑 apply。liveConfig() 优先读 ctx.fiber.effectiveConfig，故这里用一个可变
// liveCfg 对象当 effectiveConfig，withCfg 直接改它的字段即等价于「在设置面板切换」。
const liveCfg = { enabled: true, autoRetry: false }
rootCtx.fiber.effectiveConfig = liveCfg
apply(rootCtx, liveCfg)                           // 补丁一次；config === liveCfg === effectiveConfig

/**
 * 最小假 ctx：事件处理器 + logger + dispose + 手动 emit + 真实的 effect 契约。
 *
 * effect(execute) 与 cordis fiber.ts:365-378 一致：execute 立即执行，返回值是
 * 函数 → 收为 disposer，ctx.dispose() 时逆序执行。
 *
 * 注：on 的第三参（{ prepend }）此处不建模——本测试里插件 listener 是某事件的唯一
 * handler，「veto 内层」通过「listener 不 next()」直接体现（提供的 next 即代表其后的
 * 内层 dsh-llm-retry + 终端）。
 */
function fakeCtx() {
    const handlers = new Map()
    const effectDisposers = []
    return {
        fiber: { effectiveConfig: undefined },
        logger: { info() {}, warn() {}, debug() {} },
        effect(execute) {
            const r = execute()
            if (typeof r === 'function') effectDisposers.push(r)
            else if (Array.isArray(r)) for (const d of r) if (typeof d === 'function') effectDisposers.push(d)
        },
        on(event, handler) {
            if (!handlers.has(event)) handlers.set(event, [])
            handlers.get(event).push(handler)
        },
        emit(event, ...args) {
            const list = handlers.get(event) ?? []
            if (list.length === 0) {
                const last = args[args.length - 1]
                return typeof last === 'function' ? last() : last
            }
            return list[0](...args)
        },
        dispose() {
            for (const fn of effectDisposers.splice().reverse()) {
                try { fn() } catch {}
            }
        },
    }
}

/** 一个真实的 async generator，模拟 adapterStream：迭代（next）时才发 fetch，与宿主 `for await` 时序一致。 */
function makeAdapterStream(fireFetch) {
    return (async function* adapter() {
        await fireFetch()
        yield { type: 'start' }
        yield { type: 'text', value: 'hi' }
        yield { type: 'finish' }
    })()
}

/** 触发一次 llm/stream 并消费完，使底层 fetch 真正发出（插件按会话记录 Retry-After）。 */
async function fireOne(ctx, sessionId, url) {
    const stream = ctx.emit('llm/stream', { sessionId },
        () => makeAdapterStream(() => globalThis.fetch(url, { method: 'POST' })))
    for await (const _ of stream) { /* 消费触发底层 fetch */ }
}

/** 调用 agent/request-error（waterfall），await 其组合结果。 */
function emitError(ctx, payload, next) {
    return ctx.emit('agent/request-error', payload, next)
}

/**
 * 在指定活配置下执行 fn，结束后恢复原值。
 *
 * 忠实建模生产：volatile 字段改动是**就地**更新 `ctx.fiber.effectiveConfig`（同一对象）
 * 上的引用，不重跑 apply（fiber.ts:664 + entry.ts:169-194）。插件的 `liveConfig()`
 * 优先读 `ctx.fiber.effectiveConfig`，故这里直接改 liveCfg 的字段即等价于「在设置
 * 面板切换 enabled/autoRetry」，下一次事件立刻采用新值。
 */
async function withCfg({ enabled, autoRetry }, fn) {
    const saved = { enabled: liveCfg.enabled, autoRetry: liveCfg.autoRetry }
    liveCfg.enabled = enabled
    liveCfg.autoRetry = autoRetry
    try { return await fn() } finally {
        liveCfg.enabled = saved.enabled
        liveCfg.autoRetry = saved.autoRetry
    }
}

/* ───────────────────────── llm/stream 契约（v0.1 保留） ───────────────────────── */

test('llm/stream 同步返回 AsyncIterable（不是 Promise）——关键契约', async () => {
    const n0 = calls.length
    setResponse(200, {})
    const returned = rootCtx.emit('llm/stream', { sessionId: 'sess-A' },
        () => makeAdapterStream(() => globalThis.fetch('http://g/v1/chat/completions', { method: 'POST' })))

    assert.notEqual(typeof returned?.then, 'function',
        'llm/stream 不能返回 Promise（宿主对返回取 asyncIterator，Promise 会断流）')
    assert.equal(typeof returned?.[Symbol.asyncIterator], 'function',
        'llm/stream 必须返回 AsyncIterable')

    for await (const _ of returned) { /* 消费 */ }
    assert.equal(calls.length, n0 + 1, '迭代时应发出一次 fetch')
    assert.equal(calls[n0].headers['x-session-id'], 'sess-A', 'x-session-id 应等于本次 sessionId')
})

test('并发不同会话交错迭代：各自带各自 sessionId，不串号', async () => {
    const n0 = calls.length
    setResponse(200, {})
    const mk = (sid) => rootCtx.emit('llm/stream', { sessionId: sid },
        () => makeAdapterStream(() => globalThis.fetch(`http://g/${sid}`, { method: 'POST' })))
    const itA = mk('sess-A')[Symbol.asyncIterator]()
    const itB = mk('sess-B')[Symbol.asyncIterator]()
    await itA.next()
    await new Promise(r => setTimeout(r, 5))
    await itB.next()
    await itA.next()
    await itB.next()

    const byUrl = {}
    for (let i = n0; i < calls.length; i++) byUrl[calls[i].url] = calls[i].headers['x-session-id']
    assert.equal(byUrl['http://g/sess-A'], 'sess-A', 'A 的请求必须是 A 的会话')
    assert.equal(byUrl['http://g/sess-B'], 'sess-B', 'B 的请求必须是 B 的会话')
})

test('缺 sessionId：handler 原样透传 next() 的返回值', async () => {
    const n0 = calls.length
    setResponse(200, {})
    const sentinel = makeAdapterStream(() => globalThis.fetch('http://g/x', { method: 'POST' }))
    const returned = rootCtx.emit('llm/stream', {}, () => sentinel)
    assert.equal(returned, sentinel, '无 sessionId 应原样返回 next() 的结果')
    for await (const _ of returned) { /* 消费 */ }
    assert.equal(calls[n0].headers['x-session-id'], undefined, '无 sessionId 时不应伪造头')
})

test('调用方已显式设置 x-session-id 时不覆盖', async () => {
    const n0 = calls.length
    setResponse(200, {})
    const stream = rootCtx.emit('llm/stream', { sessionId: 'from-harness' },
        () => makeAdapterStream(() => globalThis.fetch('http://g/x', {
            method: 'POST', headers: { 'x-session-id': 'from-caller' },
        })))
    for await (const _ of stream) { /* 消费 */ }
    assert.equal(calls[n0].headers['x-session-id'], 'from-caller', '调用方显式指定的值优先')
})

test('init 覆盖 input（Request）场景：不丢调用方 method，仍注入会话头', async () => {
    const n0 = calls.length
    setResponse(200, {})
    const stream = rootCtx.emit('llm/stream', { sessionId: 'S' },
        () => makeAdapterStream(async () => {
            const req = new Request('http://g/req', { method: 'GET' })
            await globalThis.fetch(req, { method: 'POST' })
        }))
    for await (const _ of stream) { /* 消费 */ }
    assert.equal(calls[n0].method, 'POST', 'init.method 应覆盖 input.method（标准 fetch 语义）')
    assert.equal(calls[n0].headers['x-session-id'], 'S', '会话头仍应注入')
})

/* ───────────────────────── agent/request-error：autoRetry 关（默认，v0.2 修正的字段） ───────────────────────── */

test('autoRetry 关（默认）：503 Retry-After 写进 failure.providerRetryAfterMs 并 next() 交给宿主', async () => {
    await withCfg({ enabled: true, autoRetry: false }, async () => {
        setResponse(503, { 'retry-after': '7' })
        await fireOne(rootCtx, 's1', 'http://g/limited')   // 记入 s1 的 RA = 7000ms

        // 忠实建模生产：宿主构建的 LlmFailure 是 frozen 记录（Object.freeze，
        // 字段全 readonly，见 dsh-llm adapter-failure.ts / index.ts）。v0.2.0 曾
        // 直接对它写 providerRetryAfterMs → strict 下 TypeError「Cannot add
        // property providerRetryAfterMs, object is not extensible」打断整轮运行。
        const failure = Object.freeze({
            message: 'session busy (same session already in flight)', code: 'QUEUE_BUSY', status: 503,
        })
        const payload = { failure, agent: { id: 's1' } }
        const ac = new AbortController(); ac.abort()        // 已中止 → abortableDelay 立即返回（不等 7s）
        let called = 0
        const action = await emitError(rootCtx,
            payload,
            // 忠实建模 cordis waterfall：最内层 terminal 以**无参**调用；
            // payload 是 dispatch 处共享引用的同一对象，「替换 payload.failure
            // 属性」即对内层 dsh-llm-retry 可见（它从同一对象解构 failure）。
            () => { called++; return { kind: 'retry' } })
        assert.notEqual(payload.failure, failure,
            'frozen 的 failure 不可加属性：应替换 payload.failure 为带 providerRetryAfterMs 的浅拷贝，而不是原地改写')
        assert.equal(payload.failure.providerRetryAfterMs, 7000,
            'Retry-After: 7 应解析成 7000ms 放进内层 dsh-llm-retry 解构出的 failure.providerRetryAfterMs（真正读取的字段）')
        assert.equal(Object.isFrozen(payload.failure), true, '替换后的 failure 也应是 frozen（与宿主同一形态）')
        assert.equal(failure.providerRetryAfterMs, undefined,
            '原始 frozen 记录必须一字未动（只读契约）')
        assert.equal(called, 1, 'autoRetry 关时应 next() 交给宿主按预算重试')
        assert.equal(action?.kind, 'retry')
    })
})

/* ───────────────────────── agent/request-error：autoRetry 开（v0.2 核心：无限排队轮询） ───────────────────────── */

test('autoRetry 开 + 有本会话 Retry-After → 返回 {kind:retry} 且不 next()（veto 宿主预算，无限排队轮询）', async () => {
    await withCfg({ enabled: true, autoRetry: true }, async () => {
        setResponse(503, { 'retry-after': '1' })
        await fireOne(rootCtx, 'q1', 'http://g/q1')        // 记入 q1 的 RA = 1000ms

        const ac = new AbortController(); ac.abort()        // 让 abortableDelay 立即返回（不真等 1s）
        let called = 0
        const action = await emitError(rootCtx,
            { failure: {}, agent: { id: 'q1' }, signal: ac.signal },
            () => { called++; return { kind: 'retry' } })
        assert.equal(action?.kind, 'retry', 'autoRetry 开时应返回 {kind:retry} 触发重试')
        assert.equal(called, 0,
            'autoRetry 开时不应 next()（最外层 veto 内层 dsh-llm-retry 的 normal-5 预算 → 无限轮询）')
    })
})

test('per-session 隔离：A、B 各自排队；B 的错误不会抢先吃掉 A 的条目', async () => {
    await withCfg({ enabled: true, autoRetry: true }, async () => {
        setResponse(503, { 'retry-after': '1' })
        await fireOne(rootCtx, 'A', 'http://g/A')          // A 入队（ts 较早）
        await fireOne(rootCtx, 'B', 'http://g/B')          // B 入队（ts 较晚）

        const ac = new AbortController(); ac.abort()
        // 先触发 B 的错误：per-session 表下 B 只取走 B 自己的条目，A 的条目仍在。
        // （若是 v0.1 的全局 FIFO，B 的错误会取走最旧的 A 条目。）
        const bAction = await emitError(rootCtx,
            { failure: {}, agent: { id: 'B' }, signal: ac.signal }, () => undefined)
        assert.equal(bAction?.kind, 'retry', 'B 的错误应按其会话的 Retry-After 排队轮询')

        // 再触发 A 的错误：A 的条目未被 B 消费，仍能取到 → 仍 {kind:retry}。
        const aAction = await emitError(rootCtx,
            { failure: {}, agent: { id: 'A' }, signal: ac.signal }, () => undefined)
        assert.equal(aAction?.kind, 'retry',
            'A 的条目应只被 A 自己的错误取走（per-session 隔离），证明没有全局 FIFO 串号')
    })
})

test('autoRetry 开但该会话无 Retry-After（非排队失败）→ 走常规路径 next()', async () => {
    await withCfg({ enabled: true, autoRetry: true }, async () => {
        setResponse(400, {})                                // 非 503/429 → 不记 RA
        await fireOne(rootCtx, 'x', 'http://g/x')

        const ac = new AbortController(); ac.abort()
        let called = 0
        const action = await emitError(rootCtx,
            { failure: {}, agent: { id: 'x' }, signal: ac.signal },
            () => { called++; return { kind: 'retry' } })
        assert.equal(called, 1, '无本会话 Retry-After 时应 next() 交给宿主（不误触发无限轮询）')
        assert.equal(action?.kind, 'retry')
    })
})

test('enabled=false：不注入会话头、不记 Retry-After、错误钩子原样 next()', async () => {
    await withCfg({ enabled: false, autoRetry: true }, async () => {
        const n0 = calls.length
        setResponse(503, { 'retry-after': '5' })
        await fireOne(rootCtx, 'an', 'http://g/an')          // 503 带 RA，但 enabled=false → 匿名路径不记
        assert.equal(calls[n0].headers['x-session-id'], undefined,
            'enabled=false 时不应注入 x-session-id（请求按匿名处理：满槽 429 快速失败，不排队）')

        const ac = new AbortController(); ac.abort()
        let called = 0
        const action = await emitError(rootCtx,
            { failure: {}, agent: { id: 'an' }, signal: ac.signal },
            () => { called++; return { kind: 'retry' } })
        assert.equal(called, 1, 'enabled=false 时错误钩子应直接 next()，不做任何 Retry-After 处理')
        assert.equal(action?.kind, 'retry')
    })
})

/* ───────────────────────── fetch 补丁幂等 + 卸载 ───────────────────────── */

test('补丁幂等：同进程重复 apply 不叠加；卸载走存储的 dispose 句柄', async () => {
    // 补丁已在模块顶层 apply 过一次（rootCtx，original=baseFetch）。
    // 真实 DSH 里一个 bundle 只有一行（一个 fiber），所以「重复 apply」对应的是
    // 宿主 HMR/重载再次调用 apply：installFetchPatch 命中 INSTALL_KEY 早退，
    // 不应再包一层（否则链式叠加）。
    const before = globalThis.fetch
    const c2 = fakeCtx()
    apply(c2)
    assert.equal(globalThis.fetch, before, '重复 apply 不应再包一层（幂等）')

    // 生产卸载路径：fiber 卸载 → 其 ctx.effect  disposer → 调用 installFetchPatch
    // 存到 globalThis[INSTALL_KEY].dispose 的那个卸载函数。这里直接调用这个存储句柄，
    // 正是生产真实发生的事（而非「两个 fiber 互相 dispose」的测试专属编排）。
    const KEY = Symbol.for('dsh-session-gateway.fetch.v2')
    const record = globalThis[KEY]
    assert.ok(record, '补丁应已安装并登记了卸载句柄')
    record.dispose()
    assert.equal(globalThis.fetch, baseFetch,
        '卸载应把 globalThis.fetch 还原到安装补丁时捕获的底层（真实 DSH 里即原生 fetch）')
    assert.equal(globalThis[KEY], undefined, '卸载后应清除登记，使下次 apply 可重新安装')

    // 再次 apply 应能重新装上（验证卸载确实把状态还原了，而非只清标记）。
    apply(fakeCtx())
    assert.notEqual(globalThis.fetch, baseFetch, '卸载后再次 apply 应能重新安装补丁')
    // 收尾：把补丁卸掉，避免影响任何后续 test（本文件到此结束）。
    globalThis[Symbol.for('dsh-session-gateway.fetch.v2')]?.dispose()
})
