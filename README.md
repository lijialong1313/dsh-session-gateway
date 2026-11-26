# dsh-session-gateway

DeepSeek Harness 插件：为每个 LLM 请求注入 `x-session-id`，并将 `Retry-After`
响应头桥接到重试策略。用于对接自建的 GPU 排队网关。

零三方依赖、无安装脚本，只使用 Node 内置模块。

---

## 1. 解决的问题

对接「会话并发控制（按 Key 配置上限，默认串行）+ 忙时 503」的排队网关时，DSH 原生存在两处缺口。

### 1.1 不会发送 `x-session-id`

`dsh-llm-pi-ai` 中以下两项固定为 `"withhold"`：

```js
sendSessionAffinityHeaders: "withhold",
sessionAffinityFormat:      "withhold",
```

`withhold` 表示该能力由宿主保留，不暴露、不可在配置中开启。因此走自定义
OpenAI 兼容路由时，网关收不到会话标识，无法做「按会话并发控制」（默认串行），只能拒绝请求。

### 1.2 `Retry-After` 会被丢弃

| 模块 | 解析 `retry-after` | 写 `providerRetryAfterMs` |
|---|---|---|
| `dsh-llm-pi-ai` | 无 | 无 |
| `dsh-llm-retry` | — | 有（会读取） |

重试策略本身支持按服务端指定时间等待，但 pi-ai 路由没有把该头传下来，
网关计算的 `Retry-After` 因此失效，客户端退化为默认约 500ms 的盲退避。

---

## 2. 工作原理

### 2.1 注入会话头

监听 `llm/stream` waterfall，取 `options.sessionId`——该值是本次调用实际的会话 id
（主会话、subagent、辅助调用各自独立）。

用 `AsyncLocalStorage` 把该 id 绑到这条异步链上，`fetch` 补丁发请求时读出并写入请求头。

采用 ALS 而非单一变量的原因：DSH 会并行执行多个 subagent。单一变量下后发起的调用会覆盖
先发起的，A 会话的请求会带上 B 的 sessionId，网关的「按会话并发控制」随之失效，
且两个 id 都合法，日志中难以分辨。

### 2.2 桥接 Retry-After

`fetch` 补丁在拿到 `503` / `429` 响应时读取该头（只读头，不读取 body），旁路记录；
随后由 `agent/request-error` 钩子写入 `failure.providerRetryAfterMs`，
交给 `dsh-llm-retry` 精确等待。

支持两种合法格式：`Retry-After: 120`（秒）与 HTTP-date。

---

## 3. 安装

```powershell
# 本地目录安装
dsh plugin --profile web add D:\path\to\dsh-session-gateway

# 重启 DSH 生效（插件需要重新加载 fetch 补丁）
```

安装后验证：

```powershell
dsh plugin --profile web list | Select-String session-gateway
```

---

## 4. 配置

无需配置。若需临时关闭：

```yaml
- id: session-gateway
  name: 'dsh-session-gateway'
  config:
    enabled: false
```

---

## 5. 自测

```powershell
node --test test/plugin.test.js
```

7 个用例覆盖：

- 注入的头等于本次调用的 sessionId；
- 并发不同会话不串号；
- 缺 sessionId 时不伪造头；
- 调用方显式指定时不被覆盖；
- `init` 覆盖 `input` 的场景下仍正确注入；
- `Retry-After: 7` 转为 `providerRetryAfterMs: 7000`；
- `dispose` 后 `fetch` 被还原，且重复 `apply` 不叠加补丁。

---

## 6. 兼容性

| 项目 | 值 |
|---|---|
| DSH | `>=0.2.0-rc.1`（在 0.2.2-rc.3 上验证） |
| Node | `>=20` |
| 依赖 | 无 |
| 安装脚本 | 无 |
| 许可证 | MIT |

---

## 7. 实现要点

### 7.1 `als.run` 需覆盖整个异步流程

```js
// 错误：als.run 在 next() 返回 Promise 的那一刻就退出，
//      而 next() 的 async 体是之后才执行的
const p = als.run(store, () => next())
```

正确写法是让上下文延续到整个异步流程结束：

```js
return als.run(store, async () => {
    const result = await next()
    return bindContext(result, store)   // 覆盖「消费者稍后才迭代」的形态
})
```

### 7.2 `next()` 的返回形态不止一种

`llm/stream` 的 `next()` 可能返回 Promise、AsyncIterable 或同步值。
三种形态都需要各自绑定上下文，否则注入会静默失效——不报错，只是请求头缺失。
`bindContext()` 逐种处理。

### 7.3 卸载只还原自己那一层

```js
if (globalThis.fetch === patched) {
    globalThis.fetch = original
}
```

若之后有其他插件又叠加了一层，直接还原会一并移除该插件的补丁。

---

## 8. 配套文档

- [docs/client-setup.md](docs/client-setup.md)：DSH 侧的 Provider 配置与重试策略建议
- [docs/client-integration.md](docs/client-integration.md)：插件选型与验证步骤

服务端实现见 [ai-api-center](https://github.com/lijialong1313/ai-api-center)。
