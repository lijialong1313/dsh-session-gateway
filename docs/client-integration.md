# DSH 客户端接入说明

本文说明客户端如何连接到排队网关、需要哪些插件，以及各插件的选型依据。
结论依据 DSH 0.2.2-rc.3 的 `app.asar` 源码核对。

---

## 1. 能力缺口

DSH 走 OpenAI 兼容路由时存在两处缺口，需要插件补齐。

### 1.1 `x-session-id` 不会自动发送

`dsh-llm-pi-ai` 中以下两项固定为 `"withhold"`：

```js
sendSessionAffinityHeaders: "withhold",
sessionAffinityFormat:      "withhold",
```

`withhold` 表示该能力由宿主保留，不暴露、不可在配置中开启。因此网关收不到会话标识，
无法做会话并发控制（按 Key 配置上限，默认 1 即严格串行），只能拒绝请求。

补充：原生 `dsh-llm-deepseek` 会发送自己的 `x-deepseek-harness-session-id`，
OpenRouter 路由会自动带上 `x-session-id`；但走自定义 OpenAI 兼容网关时需由插件注入。

### 1.2 `Retry-After` 会被路由丢弃

| 模块 | 是否解析 `retry-after` | 是否写 `providerRetryAfterMs` |
|---|---|---|
| `dsh-llm-pi-ai` | 无 | 无 |
| `dsh-llm-retry` | — | 有（会读取） |

重试策略支持按服务端指定时间等待，但 pi-ai 路由未把该头传下来。网关计算的
`Retry-After` 因此失效，客户端退化为默认约 500ms 的盲退避。

---

## 2. 插件选型

### 2.1 选用本仓库的 `dsh-session-gateway`

`dsh-session-gateway` 合并了两个能力：按调用注入 `x-session-id`，以及把
`Retry-After` 桥接为 `failure.providerRetryAfterMs`（替换 frozen 的 failure 记录）。
两者都只对 `globalThis.fetch` 做一层链式补丁，行为可在同一处推理。

### 2.2 备选插件的对照

| 插件 | 安装标识 | 核对版本 | 许可证 | 安装脚本 |
|---|---|---|---|---|
| `dsh-session-header` | `github:homily707/dsh-session-header` | 0.1.0-rc.8（跨版本线） | MIT | 无 |
| `dsh-retry-after` | `github:PandaAQI/dsh-retry-after` | 0.2.2-rc.1（同线） | MIT | 无 |

两个插件均不在 npm（镜像源返回 404，同通道下其他包返回 200），只能以 `github:`
引用安装；引用会浮动，建议锁定 commit 后以本地路径安装。

两者均无生命周期脚本（无 prepare/postinstall），安装过程不执行构建代码；
两者都是对 `globalThis.fetch` 的链式补丁并带有保留前序补丁的卸载保护，同时安装
不会相互覆盖。

注意 npm 上存在同名分叉 `@chenxu233/dsh-session-header`，其描述与 homily707 版
逐字相同但来源仓库不同，维护状态与代码可能已分叉。

### 2.3 不使用 `dsh-provider-transport`

该插件（`github:BiteyCulter/dsh-provider-transport`，同版本线，MIT）提供
`${sessionId}` 宏，但本方案不需要它：

1. 不解决 `Retry-After`：其 `core.js` 中 `retry-after` / `providerRetryAfterMs`
   均无引用，仅处理代理与请求头。
2. 依赖 `dsh-client-ui-settings-models` 等三个客户端注入点，版本升级时适配成本高；
   而原生 Provider UI 没有 headers 字段可供锚定。
3. 静态请求头可直接写入 Provider 配置（`dsh-llm-pi-ai` 的 profile schema 含
   `headers: z.dict(z.string())`），无需插件。

---

## 3. 安装步骤

```powershell
# 装到正在使用的 profile
dsh plugin --profile web add D:\path\to\dsh-session-gateway

# 重启 DSH 生效（插件需要重新加载 fetch 补丁）
```

验证：

```powershell
dsh plugin --profile web list | Select-String session-gateway
```

---

## 4. Provider 配置

在 profile 的 `cordis.patch.yml`（或设置页 → 模型）中新增：

```yaml
llm-pi-ai:
  providers:
    ai-api-center:
      type: openai-completions
      baseURL: http://<中间件地址>:8090/v1
      apiKey: <后台「API Key 管理」中创建的 Key>
      # 超时大于「单次 Retry-After 上限 120s + 单次生成耗时」
      timeout: 600000
```

要点：

- baseURL 指向中间件的 `/v1`；
- apiKey 只填中间件颁发的 Key（`sk-ac-` 开头）；
- 不在 provider 的 `headers` 中手写 `x-session-id`：静态值会让所有会话共用同一 id，
  会话并发控制（会话隔离）随之失效。需由插件按调用注入。

---

## 5. 验证清单

1. 插件生效：发一次普通对话，确认中间件日志出现 `x-session-id`。
   未出现则检查插件是否加载（重启 DSH 或查看 `dsh plugin --profile web list`）。
2. 单请求打通：

   ```powershell
   curl -H "Authorization: Bearer sk-ac-..." -H "x-session-id: t1" `
        -d '{"model":"...","messages":[...]}' http://<中间件>/v1/chat/completions
   ```

   返回 200 与模型输出。
3. 会话并发控制：两个请求使用同一 `x-session-id` 并发发出，该 Key 并发上限为 1（默认）时
   应一个 200、一个 503 + `Retry-After`（响应头 `X-Queue-Reason: session_busy`）；
   后台把该 Key 的并发上限调高后，两个请求可并行放行。
4. 不同会话并行：两个不同 `x-session-id` 并发，后端容量足够时都应放行。
5. `Retry-After` 生效：制造 503，确认客户端按响应头给出的秒数等待。
6. 加权公平：建立权重 5 与权重 1 的两个 Key 各持续发起请求，高权重端应获得
   约 5 倍服务次数，低权重端仍有保底份额。
