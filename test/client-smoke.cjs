// Smoke test for dsh-session-gateway lib/client.js — runs in plain node.
// Stubs the browser module table (react / primitives / store) and a fake
// Cordis Context, then drives apply() through the whileServed path and the
// card's summary/page views. Asserts shape, keys, and slot registration.
'use strict';
const assert = require('node:assert');
const path = require('node:path');

// ── minimal React stand-in ─────────────────────────────────────────────────
const React = {
  createElement: (type, props, ...children) => {
    // invoke function components (e.g. the Switch stub) and keep their result
    if (typeof type === 'function') {
      const el = type(props || {});
      el.children = children.flat();
      return el;
    }
    return { $$typeof: 'element', type, props: props || {}, children: children.flat() };
  },
  useState: (init) => { const v = typeof init === 'function' ? init() : init; return [v, () => {}]; },
  useEffect: () => {},
  useSyncExternalStoreWithSelector: () => undefined,
};

// ── minimal UI-primitives stand-in (just Switch, what we require) ──────────
const primitives = {
  Switch: function Switch(props) {
    return { $$typeof: 'element', type: 'switch', props };
  },
};

// ── minimal dsh-client-store stand-in (createSnapshotStore) ────────────────
function createSnapshotStore(init) {
  let state = { ...init };
  const listeners = [];
  return {
    getSnapshot: () => state,
    subscribe: (l) => { listeners.push(l); return () => { const i = listeners.indexOf(l); if (i !== -1) listeners.splice(i, 1); }; },
    update: (fn) => { const draft = { ...state }; fn(draft); state = draft; for (const l of listeners) l(); },
    set: (s) => { state = { ...s }; for (const l of listeners) l(); },
  };
}
const clientStore = { createSnapshotStore };

// ── module table stub ──────────────────────────────────────────────────────
const table = {
  'react': React,
  'react/jsx-runtime': React,
  '@deepseek-ai/dsh-client-ui-primitives': primitives,
  '@deepseek-ai/dsh-client-store': clientStore,
};
const requireStub = (spec) => {
  const mod = table[spec];
  if (mod === undefined) throw new Error('module table miss: ' + spec);
  return mod;
};

// ── fake window with __ModuleLoader__ ──────────────────────────────────────
const registrations = [];
global.window = {
  __ModuleLoader__: {
    load: (reg) => { registrations.push(reg); },
  },
};

// ── execute the factory (registers into the stub loader) ───────────────────
require(path.resolve('D:/0AI/dsh-session-gateway/lib/client.js'));
assert.strictEqual(registrations.length, 1, 'exactly one registration');
assert.strictEqual(registrations[0].id, 'dsh-session-gateway', 'registration id');
assert.strictEqual(typeof registrations[0].factory, 'function', 'factory is a function');

// materialize
const mod = registrations[0].factory(requireStub);
assert.strictEqual(typeof mod.NS, 'string');
assert.strictEqual(mod.NS, 'settings.sessionGateway', 'NS');
assert.deepStrictEqual(mod.inject, ['slots', 'locale', 'configForms'], 'inject list');
assert.strictEqual(typeof mod.apply, 'function', 'apply is a function');

// ── fake Cordis Context ────────────────────────────────────────────────────
const effectCalls = [];
const registrationsBySlot = {};
const localeDicts = {};

function makeForm() {
  // mimic ConfigFormController: getSnapshot/subscribe/set/unset/mutate
  let snap = { status: 'ready', value: { enabled: true, autoRetry: false }, base: {}, user: {}, revision: 1, writable: true };
  const listeners = [];
  const publish = (s) => { snap = s; for (const l of listeners) l(); };
  return {
    getSnapshot: () => snap,
    subscribe: (l) => { listeners.push(l); return () => { const i = listeners.indexOf(l); if (i !== -1) listeners.splice(i, 1); }; },
    set: async (field, value) => {
      publish({ ...snap, value: { ...snap.value, [field]: value } });
      return true;
    },
    unset: async (field) => {
      const v = { ...snap.value }; delete v[field];
      publish({ ...snap, value: v });
      return true;
    },
    mutate: async (ops) => true,
    dispose: async () => {},
  };
}

const gwForm = makeForm();
const servedNamespaces = new Set(['session-gateway']); // served from the start

const ctx = {
  effect: (fn, label) => {
    const r = fn();
    effectCalls.push({ label, r });
    return r;
  },
  locale: {
    register: (ns, dicts) => { localeDicts[ns] = dicts; return () => {}; },
    bind: (ns) => (key) => { const d = localeDicts[ns]; return d ? d[key] ?? key : key; },
    getSnapshot: () => ({ revision: 1 }),
    subscribe: () => () => {},
  },
  configForms: {
    get: (ns) => { if (ns === 'session-gateway') return gwForm; throw new Error('unexpected ns ' + ns); },
    whileServed: (namespaces, register) => {
      const served = new Set(servedNamespaces);
      if (namespaces.some((n) => served.has(n))) {
        return register(served);
      }
      return () => {};
    },
  },
  slots: {
    inject: (slotName, registerFn) => {
      const regHandle = registerFn(); // runs the register callback
      (registrationsBySlot[slotName] ||= []).push(regHandle);
      return () => {};
    },
    register: (options, component) => ({ options, component }),
    entries: (slotName) => (registrationsBySlot[slotName] || []).map((r) => r.options),
    getVersion: () => 1,
    subscribe: () => () => {},
  },
  remote: {},
};

// drive apply
mod.apply(ctx);

// ── assertions ─────────────────────────────────────────────────────────────
// 1. Locale registered with en + zh.
assert.ok(localeDicts['settings.sessionGateway'], 'locale dict registered');
assert.ok(localeDicts['settings.sessionGateway'].en, 'en dict');
assert.ok(localeDicts['settings.sessionGateway'].zh, 'zh dict');
assert.strictEqual(localeDicts['settings.sessionGateway'].en.autoRetry, 'Auto-retry on 503 / 429');

// 2. whileServed fired → both slot registrations happened with correct keys.
const bundleReg = (registrationsBySlot['plugins.bundle.config'] || [])[0];
const rowReg = (registrationsBySlot['plugins.row.config'] || [])[0];
assert.ok(bundleReg, 'plugins.bundle.config registered');
assert.ok(rowReg, 'plugins.row.config registered');
assert.strictEqual(bundleReg.options.name, 'plugins.bundle.config');
assert.strictEqual(bundleReg.options.key, 'dsh-session-gateway', 'bundle config key = package name');
assert.strictEqual(bundleReg.options.locale, 'settings.sessionGateway');
assert.strictEqual(rowReg.options.name, 'plugins.row.config');
assert.strictEqual(rowReg.options.key, 'dsh-session-gateway#session-gateway', 'row config key = pkg#rowId');
assert.strictEqual(rowReg.options.locale, 'settings.sessionGateway');

// 3. The component is the card; face() exposes hooks + writers.
assert.strictEqual(bundleReg.component, rowReg.component, 'same card component on both slots');
const Card = bundleReg.component;
assert.strictEqual(typeof Card, 'function');

const face = bundleReg.options.inject();
assert.ok(face.hooks, 'face has hooks');
assert.strictEqual(face.hooks.gateway, gwForm, 'gateway hook is the ConfigForm');
assert.ok(face.hooks.gatewayBusy, 'gatewayBusy hook is a snapshot store');
assert.strictEqual(typeof face.setEnabled, 'function');
assert.strictEqual(typeof face.setAutoRetry, 'function');

// 4. Card renders summary (one-liner) and page (two switches).
const t = (k) => localeDicts['settings.sessionGateway'].en[k] ?? k;
// Build props the way the renderer would: useGateway/useGatewayBusy are
// selector hooks over the sources. In this test we call the card with a
// synchronous accessor that returns the current snapshot.
const propsSummary = {
  view: 'summary',
  form: undefined,
  // mimic the renderer's bindSnapshotSelector: a selector hook
  useGateway: (sel) => sel(gwForm.getSnapshot()),
  useGatewayBusy: (sel) => sel(face.hooks.gatewayBusy.getSnapshot()),
  setEnabled: face.setEnabled,
  setAutoRetry: face.setAutoRetry,
  t,
};
const summaryOut = Card(propsSummary);
assert.strictEqual(summaryOut, 'Session-scoped request gateway with queue-aware retry.', 'summary = description');

const propsPage = {
  ...propsSummary,
  view: 'page',
};
const pageOut = Card(propsPage);
// page is a <div> with two <div> rows, each containing a switch
assert.ok(pageOut.$$typeof === 'element' && pageOut.type === 'div', 'page root is a div');
function countSwitches(node) {
  if (!node || typeof node !== 'object') return 0;
  if (node.type === 'switch') return 1;
  if (Array.isArray(node.children)) return node.children.reduce((a, c) => a + countSwitches(c), 0);
  return 0;
}
assert.strictEqual(countSwitches(pageOut), 2, 'page has exactly two switches');
// check the checked states reflect the form snapshot (enabled=true, autoRetry=false)
const switches = [];
(function walk(n) { if (!n || typeof n !== 'object') return; if (n.type === 'switch') switches.push(n); (n.children||[]).forEach(walk); })(pageOut);
assert.strictEqual(switches[0].props.checked, true, 'enabled switch checked=true');
assert.strictEqual(switches[1].props.checked, false, 'autoRetry switch checked=false');
assert.strictEqual(switches[0].props.disabled, false, 'enabled switch enabled (writable)');

// 5. Toggle writes through the form and clears the busy flag.
(async () => {
  const busyBefore = face.hooks.gatewayBusy.getSnapshot();
  assert.strictEqual(busyBefore.enabled, false, 'busy.enabled starts false');
  await face.setAutoRetry(true);
  const busyAfter = face.hooks.gatewayBusy.getSnapshot();
  assert.strictEqual(busyAfter.autoRetry, false, 'busy cleared after write settles');
  // form value updated
  const snap2 = gwForm.getSnapshot();
  assert.strictEqual(snap2.value.autoRetry, true, 'autoRetry written to form');
  assert.strictEqual(snap2.value.enabled, true, 'enabled untouched');

  console.log('\nALL ASSERTIONS PASSED');
  console.log('  - registration id:', registrations[0].id);
  console.log('  - NS:', mod.NS);
  console.log('  - inject:', JSON.stringify(mod.inject));
  console.log('  - bundle key:', bundleReg.options.key);
  console.log('  - row key:', rowReg.options.key);
  console.log('  - summary:', JSON.stringify(summaryOut));
  console.log('  - page switches: enabled=' + switches[0].props.checked + ' autoRetry=' + switches[1].props.checked);
  console.log('  - after setAutoRetry(true): form.autoRetry=' + snap2.value.autoRetry);
})().catch((e) => { console.error('FAIL', e); process.exit(1); });
