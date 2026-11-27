# 客户端 DSH 配置说明

## 1. 目标

让分布在不同位置的多个 DeepSeek Harness（DSH）能够：

- 把请求统一发往中间件，而不是直连 vLLM；
- 每个请求携带稳定的 `x-session-id`，供中间件做会话并发控制（按 Key 配置上限，默认 1 即串行）；
- 在中间件返回 `503 + Retry-After` 时按服务端指定时间等待并重试；
- 支持长时间排队。

---

## 2. 插件

### 2.1 注入会话标识

`dsh-session-gateway`（本仓库）在 `llm/stream` 钩子中捕获当前调用的 `sessionId`，
并写入请求头 `x-session-id`。中间件据此判定「同一会话的在途数不超过该 Key 的并发上限（默认 1 即串行）」。

DSH Provider 配置中的 `headers` 字段只能设置静态值，无法按会话注入动态值；
并行 subagent 会共用同一个静态值，会话隔离随即失效。

### 2.2 遵循 `Retry-After`

重试策略本身支持按服务端指定时间等待，但 OpenAI 兼容路由没有把 `Retry-After`
传下来。`dsh-session-gateway` 在 fetch 边缘捕获该头，并把 `payload.failure` 替换为带
`providerRetryAfterMs` 的浅拷贝（原 frozen 记录不可加属性），由 `dsh-llm-retry`
精确等待。

若使用其他重试插件（如 `dsh-auto-rerun`），需确认其重试天花板足够覆盖单次等待；
默认约 2 小时。

### 2.3 链路中的中间代理

若中间件链路中还有 LiteLLM 一类会丢弃客户端 HTTP 头的代理，需考虑
`dsh-litellm-extra-headers`，它把 `extra_headers` 放入请求 body 以规避头部丢失。
自研代理且链路中没有 LiteLLM 时不需要该插件。

---

## 3. Provider 配置

### 3.1 baseURL 指向中间件

```yaml
llm-pi-ai:
  providers:
    java-queue-gateway:
      baseURL: http://<中间件地址>:<端口>/v1
      apiKeyEnv: DSH_GATEWAY_KEY
      timeout: 600000
```

要点：

- baseURL 指向中间件的 `/v1`，不直接指向 vLLM；
- API Key 只发给中间件，不直接持有 vLLM 的访问权限。

### 3.2 超时预算

DSH 单步请求的超时应大于：

```text
单次 Retry-After 最大值 + 单次生成耗时
```

否则排队尚未结束客户端已超时断开，形成无效重试。

### 3.3 重试策略

确认 `Retry-After` 感知生效，且重试天花板覆盖最长单次等待。手工配置时可用：

```yaml
retryPolicy:
  mode: normal
  maxRetries: 20
  retryableCodes: [RATE_LIMIT, SERVER, TIMEOUT, TRANSPORT]
  backoff:
    initialDelayMs: 5000
    maxDelayMs: 60000
    jitterRatio: 0.2
```

---

## 4. 请求头与标识

### 4.1 `x-session-id`

由 `dsh-session-gateway` 按调用注入。中间件用它做会话并发控制：
默认上限 1，同一会话的多轮请求不会交错；上限调高后同一会话的多个请求可并行
（上限在中间件后台按 Key 配置，客户端无感知）。

中间件对 `x-session-id` 是**按有无可分流**，不再强制要求：

- **携带**（DSH 客户端常态）：会话并发控制（默认串行）+ 忙时 `503 + Retry-After` 排队；
- **不携带**（curl / Python 等）：按普通 OpenAI 网关处理——有空闲槽位立即放行，
  槽位已满返回 `429`（`X-Queue-Reason: backend_full`，**无 `Retry-After`**，快速失败不进排队）。

因此「拉模型列表 / 调 `/v1/models`」这类无会话请求即使不发 `x-session-id` 也能工作；
DSH 始终携带会话头，走排队路径，不受影响。

### 4.2 `Authorization` / API Key

DSH 只持有中间件颁发的 Key。中间件按 Key 查权重，实现加权公平调度。

### 4.3 可选 `request_id`

若服务端启用幂等去重，DSH 应为一次逻辑调用生成唯一 `request_id`，
并在所有重试中携带同一值，使重试仍能找回原队列位置。

---

## 5. 行为注意事项

1. 不使用客户端本地队列替代服务端排队：多设备场景下客户端队列无法协调全局顺序。
2. 不绕过中间件直连 vLLM：否则全局单并发和会话并发控制都会失效。
3. 收到 503 不等于失败：`503 + Retry-After` 表示排队中，由重试插件处理。
   注意区分：`429`（无 `Retry-After`）是中间件对**未携带 `x-session-id`** 请求的满槽
   快速失败，表示「现在没有可用槽位」，客户端可自行退避重试。
4. 不设置过短的请求超时：排队时间可能较长，超时过短会导致反复断开重试。
5. 流式请求需完整消费响应：中间件在流式响应结束后释放槽位，客户端提前断开也会触发释放。
6. 所有设备都安装相同插件并指向同一中间件。
7. 确认重试天花板覆盖最长单次等待。
8. 确认 `Retry-After` 真正生效：若重试间隔过短，检查 `providerRetryAfterMs` 是否被填充。

---

## 6. 最小安装清单

| 组件 | 是否必须 | 作用 |
|---|---|---|
| `dsh-session-gateway` | 必须 | 注入 `x-session-id`，桥接 `Retry-After` |
| 重试插件 | 必须 | 遵循 `Retry-After`，长等待不中断 |
| Provider baseURL | 必须 | 指向中间件 `/v1` |
| 足够大的 timeout | 必须 | 覆盖排队与生成时间 |
| `request_id` | 可选 | 幂等重试，找回原队列位置 |

---

## 7. 验证步骤

1. 发一次普通对话，确认中间件日志出现 `x-session-id`。
2. 从两个 DSH 设备同时发起请求，确认中间件只放行一个到 vLLM，另一个收到 `503 + Retry-After`。
3. 观察 DSH 是否按 `Retry-After` 等待后重发。
4. 模拟客户端在排队期间断开，确认服务端租约到期后清理该请求，后续请求不被阻塞。
5. 配置两个不同权重的 API Key 持续发起请求，确认高权重 Key 获得更高服务比例，低权重 Key 仍有保底份额。
6. 发起同一会话的多轮请求，确认同一会话的请求按该 Key 的并发上限执行
   （默认 1，串行；上限调高后同会话请求可并行）。
