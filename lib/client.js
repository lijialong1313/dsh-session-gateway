/**
 * dsh-session-gateway — browser half (Plugins-page configuration).
 *
 * The Host half (lib/index.js) registers the loader entry `session-gateway`
 * with a volatile `enabled` / `autoRetry` configuration. This file gives that
 * configuration a face on the Plugins page:
 *
 *   - the bundle's detail page shows a configuration section
 *     (`plugins.bundle.config`, keyed by the package name), and
 *   - the single row's own detail page shows one too (`plugins.row.config`,
 *     keyed by `<package name>#<row id>`),
 *
 * both gated by `ctx.configForms.whileServed(['session-gateway'])`, so a
 * deployment that never composed the namespace shows no trace of the page —
 * the same pattern as the official companion packages
 * (dsh-client-ui-settings-session-log, dsh-client-ui-settings-agent-loop).
 *
 * Booleans have no `settingsBooleanField` in the UI primitives, so — exactly
 * like the session-log upload preference — each field is a plain `Switch`
 * whose toggle calls `ConfigForm.set(field, value)` directly (the form's own
 * revision fence + recovery read apply). A `createSnapshotStore` tracks which
 * write is in flight so a toggle cannot be double-fired.
 *
 * Wire format: `window.__ModuleLoader__.load({ id, factory })`. Executing this
 * script only registers the factory; materialization (requiring react / the UI
 * primitives from the browser module table) happens once, when the Loader
 * activates the entry. All side effects live inside `apply` as `ctx.effect` —
 * the factory body has none.
 */
(function () {
  'use strict';

  var loader = typeof window !== 'undefined' ? window.__ModuleLoader__ : undefined;
  if (!loader) return;

  loader.load({
    id: 'dsh-session-gateway',
    factory: function (require) {
      var React = require('react');
      var h = React.createElement;
      var Switch = require('@deepseek-ai/dsh-client-ui-primitives').Switch;
      var createSnapshotStore = require('@deepseek-ai/dsh-client-store').createSnapshotStore;

      // ── constants ────────────────────────────────────────────────────────
      // Spelled rather than imported: a client package must not depend on a
      // Host package (same convention as AGENT_LOOP_NS in
      // dsh-client-ui-settings-agent-loop).
      var NAMESPACE = 'session-gateway';        // loader entry id (cordis.patch.yml row)
      var BUNDLE = 'dsh-session-gateway';       // npm package name
      var NS = 'settings.sessionGateway';       // locale dictionary namespace

      // ── locale dictionaries ──────────────────────────────────────────────
      var en = {
        title: 'Session Gateway',
        description: 'Session-scoped request gateway with queue-aware retry.',
        enabled: 'Enabled',
        enabledHint: 'Route requests through the gateway: injects the session id and captures provider retry hints.',
        autoRetry: 'Auto-retry on 503 / 429',
        autoRetryHint: 'When the provider answers 503 or 429 with a Retry-After, wait it out instead of failing the request.',
        unavailable: 'These settings are not available right now.',
      };
      var zh = {
        title: '会话网关',
        description: '带排队感知重试的会话级请求网关。',
        enabled: '启用',
        enabledHint: '通过网关处理请求：注入会话 id，并捕获供应商的重试提示。',
        autoRetry: '503 / 429 自动重试',
        autoRetryHint: '供应商以 503 或 429 应答且携带 Retry-After 时，等待重试而非直接失败。',
        unavailable: '这些设置当前不可用。',
      };

      // ── one labelled switch row ──────────────────────────────────────────
      function row(label, hint, checked, disabled, onChange) {
        return h('div', {
          style: {
            display: 'flex', alignItems: 'center', justifyContent: 'space-between',
            gap: '0.75rem', padding: '0.5rem 0',
          },
        },
          h('div', { style: { minWidth: 0 } },
            h('span', { style: { fontWeight: 500 } }, label),
            hint !== undefined
              ? h('div', { style: { fontSize: '0.85em', opacity: 0.65, marginTop: '0.1em' } }, hint)
              : null,
          ),
          h(Switch, { checked: checked, label: label, disabled: disabled, onChange: onChange }),
        );
      }

      // ── the card ─────────────────────────────────────────────────────────
      /**
       * Rendered by the Plugins page for the view it asks for.
       *
       * @param props.view 'summary' — the one-liner under the row's name;
       *                   'page' — the form (both switches).
       * @param props.form the owner's ConfigPageForm (page view; unused here —
       *                   the card reads its own form so it works on both the
       *                   bundle page, which passes no form, and the row page).
       * @param props.useGateway selector hook over the live `session-gateway`
       *                   ConfigFormSnapshot.
       * @param props.useGatewayBusy selector hook over the in-flight flags.
       * @param props.setEnabled / props.setAutoRetry the field writers.
       * @param props.t  locale translator bound to NS.
       */
      function SessionGatewayCard(props) {
        // Hooks first and unconditionally — the renderer synthesises these as
        // useSyncExternalStoreWithSelector hooks from the `hooks` face.
        var snap = props.useGateway(function (v) { return v; });
        var busy = props.useGatewayBusy(function (v) { return v; });
        var t = props.t;

        if (props.view === 'summary') return t('description');
        if (snap === undefined || snap.status !== 'ready') {
          return h('p', { role: 'status' }, t('unavailable'));
        }
        var disabled = !snap.writable;

        return h('div', { role: 'group', 'aria-label': t('title') },
          row(t('enabled'), t('enabledHint'),
            snap.value?.enabled === true, disabled || busy.enabled, props.setEnabled),
          row(t('autoRetry'), t('autoRetryHint'),
            snap.value?.autoRetry === true, disabled || busy.autoRetry, props.setAutoRetry),
        );
      }

      // ── module exports ───────────────────────────────────────────────────
      return {
        NS: NS,
        inject: ['slots', 'locale', 'configForms'],
        apply: function (ctx) {
          // 1. Locale dictionaries.
          ctx.effect(function () {
            return ctx.locale.register(NS, { en: en, zh: zh });
          }, 'dsh-session-gateway: dictionaries');
          var t = ctx.locale.bind(NS);

          // 2. The live form over our namespace, owned by the settings provider
          //    (it disposes its own forms on teardown — do not dispose here).
          var gwForm = ctx.configForms.get(NAMESPACE);
          var busy = createSnapshotStore({ enabled: false, autoRetry: false });

          // 3. Field writers: one wire call each, guarded by the in-flight flag;
          //    the form carries the revision fence and recovery read.
          var setEnabled = function (value) {
            if (busy.getSnapshot().enabled) return;
            busy.update(function (s) { s.enabled = true; });
            return gwForm.set('enabled', value)
              .then(function (ok) { if (!ok) console.warn('[dsh-session-gateway] write to "enabled" was rejected'); })
              .finally(function () { busy.update(function (s) { s.enabled = false; }); });
          };
          var setAutoRetry = function (value) {
            if (busy.getSnapshot().autoRetry) return;
            busy.update(function (s) { s.autoRetry = true; });
            return gwForm.set('autoRetry', value)
              .then(function (ok) { if (!ok) console.warn('[dsh-session-gateway] write to "autoRetry" was rejected'); })
              .finally(function () { busy.update(function (s) { s.autoRetry = false; }); });
          };

          // 4. The face the slot registration injects: two snapshot sources
          //    (bound by the renderer into useGateway / useGatewayBusy) and the
          //    two writers.
          var face = function () {
            return {
              hooks: { gateway: gwForm, gatewayBusy: busy },
              setEnabled: setEnabled,
              setAutoRetry: setAutoRetry,
            };
          };

          // 5. Mount the page while the Host serves the namespace: on the
          //    bundle's own page and on the single row's page.
          ctx.effect(function () {
            return ctx.configForms.whileServed([NAMESPACE], function () {
              var off1 = ctx.slots.inject('plugins.bundle.config', function () {
                return ctx.slots.register({
                  name: 'plugins.bundle.config',
                  key: BUNDLE,
                  locale: NS,
                  inject: face,
                }, SessionGatewayCard);
              });
              var off2 = ctx.slots.inject('plugins.row.config', function () {
                return ctx.slots.register({
                  name: 'plugins.row.config',
                  key: BUNDLE + '#' + NAMESPACE,
                  locale: NS,
                  inject: face,
                }, SessionGatewayCard);
              });
              return function () { off1(); off2(); };
            });
          }, 'dsh-session-gateway: configuration page');
        },
      };
    },
  });
})();
