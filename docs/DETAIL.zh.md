# Session Gateway（会话网关）

对接「按会话并发控制 + 忙时 503/Retry-After」的自建 GPU 排队网关（配套
[ai-api-center](https://github.com/lijialong1313/ai-api-center)）时，本插件补上 DSH 的两处缺口：

## 能力

- **注入 `x-session-id`** —— 每个 LLM 请求带上本次调用真实的会话 id。主会话、
  每个 subagent、辅助调用各自独立（用 `AsyncLocalStorage` 绑定，并行不串号）。
  网关据此做「按会话并发控制」，不再因收不到会话标识而拒绝请求。
- **桥接 `Retry-After`** —— 上游返回 503/429 带 `Retry-After` 时，用「带
  `providerRetryAfterMs` 字段的浅拷贝替换 `payload.failure`」（原 failure 记录是
  宿主 `Object.freeze` 的 frozen 对象，不可原地加属性），让 `dsh-llm-retry` 按
  服务端指定的时间精确等待，而不是退化到默认约 500ms 的盲退避。

## v0.2.0 新增：自动无限重试（Plugins 页可勾选）

排队网关的等待时间常常远超 `dsh-llm-retry` 默认的约 5 次重试预算，原生行为是
「重试 5 次后直接判定失败」。勾选 **Auto-retry（自动无限重试）** 后，插件改为
**排队轮询**：每次失败按服务端 `Retry-After` 等待，然后重试，直到请求真正完成
或被用户取消——不再受 5 次预算限制。

- 对**主会话**与**所有 in-process subagent** 都生效（DSH 里 `agent.id === session.id`，
  插件据此按会话对齐，主会话与子代理各自的排队互不影响）。
- 等待期间可随时被该 turn 的中止信号（取消）提前结束，不会卡死。
- 不勾选时行为退回上一版本：只桥接 `Retry-After`，重试次数仍由 `dsh-llm-retry`
  的策略决定。

## 配置（Plugins 页 → dsh-session-gateway 卡片）

| 字段 | 默认 | 说明 |
|---|---|---|
| Enabled | `true` | 总开关。关掉后不再注入 `x-session-id`（请求按匿名处理：满槽直接 429 快速失败，不排队），也不做 `Retry-After` 处理。 |
| Auto-retry | `false` | 「自动无限重试」。勾选后按服务端 `Retry-After` 排队轮询直到完成，不受 `dsh-llm-retry` 的 ~5 次预算限制。 |

两字段均为 `.volatile()`：在 Plugins 页切换后**就地生效、不重启插件**，下一次请求/事件
即采用新值。

## 限制

- 排队轮询只覆盖**带 `x-session-id` 的会话型请求**（DSH 的 LLM 调用）。匿名
  （不带会话头）请求不进排队，满槽直接 429，`autoRetry` 对其不生效。
- `autoRetry` 是「无限」但**不是无超时**：它受该 turn 的中止信号约束（用户取消、
  宿主超时等），且每次等待时长来自网关的 `Retry-After`。若网关长期不释放会话，
  请求会一直排队直到被取消。
- 本插件只做请求头注入与重试策略桥接/接管，不修改网关本身。
