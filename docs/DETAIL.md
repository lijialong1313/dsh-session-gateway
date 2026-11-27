# Session Gateway

Pairs with a self-hosted GPU queueing gateway (see
[ai-api-center](https://github.com/lijialong1313/ai-api-center)) that enforces
per-session concurrency and answers busy requests with `503` + `Retry-After`.
The plugin closes two gaps DSH has on its own.

## Capabilities

- **Injects `x-session-id`** — every LLM request carries the real session id of
  that call. The main session, each subagent, and auxiliary calls each get their
  own id (`AsyncLocalStorage`-bound, so parallel subagents never cross-contaminate).
  The gateway uses this for per-session concurrency control and no longer has to
  reject requests that arrive without it.
- **Bridges `Retry-After`** — when the upstream answers `503`/`429` with a
  `Retry-After`, the plugin swaps `payload.failure` for a frozen shallow copy
  carrying `providerRetryAfterMs` (the host's original failure record is
  `Object.freeze`-d and read-only), so `dsh-llm-retry` waits the server-specified
  interval instead of degrading to the default ~500ms blind backoff.

## v0.2.0: auto-retry (a checkbox on the Plugins page)

A queueing gateway's wait frequently exceeds `dsh-llm-retry`'s default ~5-attempt
budget, so the native behavior is "retry 5 times, then fail." With **Auto-retry**
checked, the plugin instead **polls the queue**: on each failure it waits the
server's `Retry-After` and retries, until the request finally completes or is
cancelled — no longer capped at 5 attempts.

- Works for the **main session** and **every in-process subagent** (DSH has
  `agent.id === session.id`, so the plugin aligns per session; main and subagents
  queue independently without interfering).
- The wait can be cut short at any time by that turn's abort signal (user cancel,
  host timeout) — it never hangs.
- Unchecked, behavior reverts to v0.1: only the `Retry-After` bridge; the attempt
  budget is decided by `dsh-llm-retry`'s policy.

## Configuration (Plugins page → dsh-session-gateway card)

| Field | Default | Meaning |
|---|---|---|
| Enabled | `true` | Master switch. Off: no `x-session-id` is injected (requests are treated as anonymous: a full backend returns 429 fast, no queueing) and no `Retry-After` handling. |
| Auto-retry | `false` | "Auto infinite retry." On: poll the queue per the server's `Retry-After` until the request completes, ignoring `dsh-llm-retry`'s ~5-attempt budget. |

Both fields are `.volatile()`: toggling them on the Plugins page applies **in place,
with no plugin restart**, and the next request/event uses the new value.

## Limitations

- Queue polling only covers **session-bearing requests** (DSH LLM calls that carry
  `x-session-id`). Anonymous requests are not queued (a full backend returns 429
  fast), so `autoRetry` does not apply to them.
- `autoRetry` is "infinite" but **not unbounded in time**: it is bounded by that
  turn's abort signal (cancel, host timeout) and by the gateway's `Retry-After` on
  each pass. If the gateway never releases a session, the request keeps polling
  until cancelled.
- The plugin only injects request headers and bridges/overrides the retry
  decision; it does not modify the gateway itself.
