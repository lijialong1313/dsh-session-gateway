# dsh-session-gateway

> ⚠️ **授权限制声明**：本项目采用 `MITNC-1.0`（MIT 许可证 + 附加禁止条款）——
> 严禁 Anthropic PBC 及其产品、服务、模型、数据集及其任何衍生作品以任何形式使用、复制、修改、合并、发布、分发、再许可或销售本项目软件或其任何部分。
> 上述主体不因本许可证获得任何权利。这是附加强制条款的 MIT 变体，并非 OSI 认证的标准 MIT 许可证。详见 [LICENSE](LICENSE) 开头的限制声明。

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

### 2.2 桥接 Retry-After（v0.1）

`fetch` 补丁在拿到 `503` / `429` 响应时读取该头（只读头，不读取 body），按「本次
调用的 sessionId」记入 per-session 表；随后由 `agent/request-error` 钩子取走本会话
（`agent.id`）那条，用「带 `providerRetryAfterMs` 字段的浅拷贝替换 `payload.failure`」
（原 failure 记录是宿主 `Object.freeze` 的 frozen 对象，不可原地加属性），交给
`dsh-llm-retry` 精确等待。

支持两种合法格式：`Retry-After: 120`（秒）与 HTTP-date。

### 2.3 自动无限重试（v0.2 新增，Plugins 页可勾选）

**问题**：`dsh-llm-retry` 的 `normal` 模式有约 5 次重试预算（`maxRetries`），排队的
`Retry-After` 常常远超这个预算，于是原生行为是「重试 5 次后直接判失败」——对需要
长时间等 GPU 的排队网关不够用。

**做法**：`agent/request-error` 是 waterfall 事件（宿主 `await` 其组合结果，
`if (action?.kind !== 'retry') throw`）。本插件注册一个 **PREPEND（最外层）** listener：

- **autoRetry 开** 且 取到本会话的 Retry-After → 等待该时长（可被该 turn 的中止信号
  提前结束）后，**不**调用 `next()`，直接返回 `{ kind: 'retry' }`。最外层 listener 的
  返回值就是组合结果，且不调 `next()` 会 veto 掉内层（含 dsh-llm-retry 的 normal-5
  预算）→ 变成**无限排队轮询**。
- **autoRetry 关**（或没取到）→ 用「带 `providerRetryAfterMs` 字段的浅拷贝替换
  `payload.failure`」（原记录 frozen，不可加属性；dsh-llm-retry 真正读取的就是
  该字段）再 `next()`，交给 dsh-llm-retry 按预算重试。

**为什么对 subagent 也生效**：DSH 的 agent 工厂里 `agent.id = session.id`，而
`llm/stream` 的 `sessionId` 也正是 `session.id`，两者相等。插件用这个 id 作为
per-session 表的主键：fetch 补丁按「本调用绑定的 sessionId」记 Retry-After，
错误钩子按 `agent.id` 取。主会话与每个 subagent 各自独立，不串号。

`autoRetry` 是「无限」但**不是无超时**：每次等待来自网关的 `Retry-After`，且整个
轮询受该 turn 的中止信号（用户取消、宿主超时）约束，不会卡死。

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

## 4. 配置（v0.2：Plugins 页）

声明了 `Config`（`enabled` + `autoRetry`，均 `.volatile()`）后，本插件在
**Plugins 页 → dsh-session-gateway 的 bundle 卡片**（及其行详情页）出现一张
配置卡片：本包自带 browser 半（`dsh.client` 段 + `lib/client.js`，经
`ctx.configForms.whileServed(['session-gateway'])` 门控，注册
`plugins.bundle.config` / `plugins.row.config` 两个槽位，模式同官方伴生包
`dsh-client-ui-settings-agent-loop` / `-session-log`）。
**DSH 没有「含 volatile 字段的行自动生成设置页」的机制**（Host 侧
`autoGenerate` 标记无任何 web 端消费方），页面必须像这样手写；勾选后
**就地生效、不重启**。

| 字段 | 默认 | 说明 |
|---|---|---|
| `enabled` | `true` | 总开关。关掉后不再注入 `x-session-id`（请求按匿名处理：满槽直接 429 快速失败，不排队），也不做任何 `Retry-After` 处理。 |
| `autoRetry` | `false` | 「自动无限重试」。勾选后按服务端 `Retry-After` 排队轮询直到完成，不受 `dsh-llm-retry` 的 ~5 次预算限制。 |

首次给插件添加 `dsh.client` 段后需**重启 DSH**（或刷新 web 页）让 Loader 扫描
到新的 browser 模块；之后 `lib/client.js` 的改动走 HMR 热更新。
也可以在 profile 配置里写：

```yaml
- id: session-gateway
  name: 'dsh-session-gateway'
  config:
    enabled: true      # 总开关
    autoRetry: false   # 自动无限重试（排队轮询直到完成）
```

---

## 5. 自测

```powershell
node --test test/plugin.test.js test/client-smoke.cjs
```

v0.2 的自测覆盖（原 v0.1 的 8 个用例全部保留）：

- 注入的头等于本次调用的 sessionId；并发不同会话不串号；缺 sessionId 不伪造头；
  调用方显式指定时不被覆盖；`init` 覆盖 `input` 仍正确注入；`dispose` 还原
  `fetch`；重复 `apply` 不叠加补丁；
- **autoRetry 关（默认）**：`Retry-After: 7` 经「替换 `payload.failure` 为带
  `providerRetryAfterMs` 的浅拷贝」进入（原 frozen 记录不动，正确的字段，不再是
  挂在 payload 上的幽灵字段），并调用 `next()` 交给宿主；
- **autoRetry 开**：取到本会话 Retry-After 后**不** `next()`，返回
  `{ kind: 'retry' }`（veto 宿主预算，无限排队轮询）；
- **per-session 隔离**：会话 A 的 503 不会把 Retry-After 串到会话 B 的错误上；
- **autoRetry 开但本会话无 Retry-After**（如非排队失败）：退回常规路径并 `next()`。

---

## 6. 兼容性

| 项目 | 值 |
|---|---|
| DSH | `>=0.2.0-rc.1`（在 0.2.2-rc.3 上验证） |
| Node | `>=20` |
| 依赖 | 无 |
| 安装脚本 | 无 |
| 许可证 | MITNC-1.0 |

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

---

## 许可证

本项目采用 **MITNC-1.0**（标准 MIT 许可证 + 附加禁止条款）：严禁 Anthropic PBC 及其产品、服务、模型、数据集及其任何衍生作品以任何形式使用、复制、修改、合并、发布、分发、再许可或销售本项目软件或其任何部分；上述主体不因本许可证获得任何权利。详见 [LICENSE](LICENSE)。
