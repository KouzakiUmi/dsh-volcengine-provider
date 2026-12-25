// test/client-model-settings.test.mjs —— 设置页模型管理的交互测试。
//
// ⚠️ 与 test/client.test.mjs 一样：本机没有可用的 React DOM 运行时，
// 所以这里用一个最小的 React 替身（createElement + useState/useRef/useCallback/useEffect）
// 驱动**真实的**组件源码，断言的是「组件逻辑 + 与 remote 的交互契约」：
// 每个用例都检查实际发出的 op 与 payload，而不是只比对渲染出来的字符串。
//
// 组件源码不能被直接 import：构建产物是一个 CommonJS 工厂。测试复刻
// scripts/build.mjs 的同一段文本变换后再加载，保证测到的就是构建时的那份代码。
//
// 依赖：无第三方包，无网络，无 GUI。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { getModelRows, normalizeCatalog } from '../src/catalog.mjs';
import { initialState } from '../src/state.mjs';
import { buildClientBundleSyncFromDisk } from '../scripts/client-bundle.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const readSource = (relative) => readFileSync(join(ROOT, relative), 'utf8');
const tick = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ── 迷你 React 替身（与 test/client.test.mjs 保持同一套机制） ──────────────────

function createMiniReact() {
  const instances = new Map();
  const pendingEffects = [];
  let current = null;
  let dirty = false;

  const instanceOf = (path) => {
    let instance = instances.get(path);
    if (!instance) {
      instance = { state: [], refs: [], deps: [], callbacks: [], cleanups: [], index: 0 };
      instances.set(path, instance);
    }
    return instance;
  };

  const depsChanged = (instance, index, deps) => {
    const previous = instance.deps[index];
    if (!previous || !deps) return true;
    if (previous.length !== deps.length) return true;
    return deps.some((dep, i) => !Object.is(dep, previous[i]));
  };

  function useState(initial) {
    const instance = current;
    const index = instance.index++;
    if (!(index in instance.state)) instance.state[index] = typeof initial === 'function' ? initial() : initial;
    const setState = (value) => {
      const next = typeof value === 'function' ? value(instance.state[index]) : value;
      if (Object.is(next, instance.state[index])) return;
      instance.state[index] = next;
      dirty = true;
    };
    return [instance.state[index], setState];
  }

  function useRef(initial) {
    const instance = current;
    const index = instance.index++;
    if (!(index in instance.refs)) instance.refs[index] = { current: initial };
    return instance.refs[index];
  }

  function useCallback(fn, deps) {
    const instance = current;
    const index = instance.index++;
    if (depsChanged(instance, index, deps)) instance.callbacks[index] = fn;
    instance.deps[index] = deps ? [...deps] : undefined;
    return instance.callbacks[index];
  }

  function useEffect(fn, deps) {
    const instance = current;
    const index = instance.index++;
    if (!depsChanged(instance, index, deps)) return;
    instance.deps[index] = deps ? [...deps] : undefined;
    const previous = instance.cleanups[index];
    if (typeof previous === 'function') previous();
    pendingEffects.push(() => { instance.cleanups[index] = fn(); });
  }
  // 替身无 DOM，layout 与 passive effect 时机无差别；提供同形 API 让生产代码可用。
  const useLayoutEffect = useEffect;

  function createElement(type, props, ...children) {
    const next = props ? { ...props } : {};
    if (children.length === 1) next.children = children[0];
    else if (children.length > 1) next.children = children;
    return { type, props: next };
  }

  function render(element, path = '') {
    if (element === null || element === undefined || typeof element === 'boolean') return null;
    if (typeof element === 'string' || typeof element === 'number') return element;
    if (Array.isArray(element)) return element.map((child, index) => render(child, `${path}.${index}`));
    if (typeof element.type === 'function') {
      const instance = instanceOf(path);
      instance.index = 0;
      const previous = current;
      current = instance;
      let output;
      try {
        output = element.type(element.props);
      } finally {
        current = previous;
      }
      return render(output, `${path}>`);
    }
    return { type: element.type, props: element.props, children: render(element.props.children, `${path}.c`) };
  }

  function flushEffects() {
    let guard = 0;
    while (pendingEffects.length > 0 && guard < 200) {
      guard++;
      pendingEffects.shift()();
    }
  }

  function unmount() {
    for (const instance of instances.values()) {
      for (const cleanup of instance.cleanups) {
        if (typeof cleanup === 'function') cleanup();
      }
      instance.cleanups.length = 0;
    }
    instances.clear();
    pendingEffects.length = 0;
  }

  return {
    createElement, useState, useRef, useCallback, useEffect, useLayoutEffect, render, flushEffects, unmount,
    isDirty: () => dirty,
    clearDirty: () => { dirty = false; }
  };
}

// ── 构建产物装载 ──────────────────────────────────────────────────────────────

/** 拼接顺序由 scripts/client-bundle.mjs 统一维护，与真实构建产物保持一致。 */
function buildBundleSource() {
  return buildClientBundleSyncFromDisk(ROOT);
}

function loadBundle(bundleSource, react) {
  let loaded = null;
  const previousWindow = globalThis.window;
  globalThis.window = { __ModuleLoader__: { load(spec) { loaded = spec; } } };
  try {
    new Function(bundleSource)();
  } finally {
    if (previousWindow === undefined) delete globalThis.window;
    else globalThis.window = previousWindow;
  }
  assert.ok(loaded, 'ModuleLoader 未被调用');
  return loaded.factory((id) => {
    if (id === 'react') return react;
    throw new Error(`未预期的 require: ${id}`);
  });
}

// ── 假后端 ────────────────────────────────────────────────────────────────────

const PLANS = ['agent-plan', 'coding-plan'];

/** 目录里的模型（含能力默认值与生效值），与后端 catalogs[].models 的形状一致。 */
const CATALOG_MODELS = {
  'default:agent-plan': [
    {
      id: 'doubao-seed-2-1-pro-260915',
      name: 'Doubao Seed 2.1 Pro',
      consumption: { plan: 'agent-plan', multiplier: 2.5, regularMultiplier: 2.5, discounted: false },
      capabilityUnverified: false,
      defaults: {
        contextWindow: 1048576, maxTokens: 256000,
        imageInput: true, toolsEnabled: true,
        reasoningEfforts: { low: 'low', medium: 'medium', high: 'high' },
        defaultReasoning: null, forceAdaptiveThinking: false
      }
    },
    {
      id: 'ark-code-latest',
      name: 'ark-code-latest',
      capabilityUnverified: true,
      defaults: {
        contextWindow: 32768, maxTokens: 32000,
        imageInput: false, toolsEnabled: true,
        reasoningEfforts: { off: null, low: 'low' },
        defaultReasoning: null, forceAdaptiveThinking: false
      }
    }
  ],
  'default:coding-plan': [
    {
      id: 'doubao-seed-code',
      name: 'Doubao Seed Code',
      capabilityUnverified: false,
      defaults: {
        contextWindow: 262144, maxTokens: 65536,
        imageInput: true, toolsEnabled: false,
        reasoningEfforts: { low: 'low', medium: 'medium', high: 'high' },
        defaultReasoning: null, forceAdaptiveThinking: false
      }
    }
  ]
};

CATALOG_MODELS['other:agent-plan'] = CATALOG_MODELS['default:agent-plan'];
CATALOG_MODELS['other:coding-plan'] = CATALOG_MODELS['default:coding-plan'];

class FakeBackend {
  /**
   * @param {object} [options]
   * @param {boolean} [options.legacySnapshot] 旧快照：没有 enabled 字段
   * @param {boolean} [options.legacyCatalogs] 旧目录：没有 models 明细
   */
  constructor(options = {}) {
    this.options = options;
    this.calls = [];
    this.revision = 'rev-1';
    this.accounts = [{
      id: 'default', label: '现有方舟账号',
      apiKeyRefs: { 'agent-plan': 'ARKCLI_AGENT_PLAN_API_KEY', 'coding-plan': 'ARKCLI_CODING_PLAN_API_KEY' },
      accessKeyRef: 'VOLC_ACCESSKEY', secretKeyRef: 'VOLC_SECRETKEY',
      hasApiKeys: { 'agent-plan': true, 'coding-plan': true }, hasQuotaKeys: true, authMode: 'references'
    }];
    if (options.secondAccount) this.accounts.push({
      id: 'other', label: '另一个方舟账号',
      apiKeyRefs: { 'agent-plan': 'OTHER_AGENT_PLAN_API_KEY', 'coding-plan': 'OTHER_CODING_PLAN_API_KEY' },
      accessKeyRef: 'OTHER_ACCESSKEY', secretKeyRef: 'OTHER_SECRETKEY',
      hasApiKeys: { 'agent-plan': true, 'coding-plan': true }, hasQuotaKeys: true, authMode: 'references'
    });
    this.active = { 'agent-plan': 'default', 'coding-plan': 'default' };
    this.enabled = { 'agent-plan': true, 'coding-plan': true };
    this.modelEnabled = {};
    this.modelSettings = {};
    this.login = { jobId: null, state: 'idle', message: '' };
  }

  bump() { this.revision = `rev-${this.calls.length}-${Math.random().toString(16).slice(2, 8)}`; }

  modelKey(accountId, plan, modelId) { return `${accountId}:${plan}:${modelId}`; }

  readShape() {
    return {
      revision: this.revision,
      accounts: this.accounts.map((account) => ({ ...account })),
      active: { ...this.active },
      // 旧快照没有 enabled：客户端必须按启用处理。
      ...(this.options.legacySnapshot ? {} : { enabled: { ...this.enabled } }),
      catalogs: this.accounts.flatMap((account) => PLANS.map((plan) => {
        const rows = CATALOG_MODELS[`${account.id}:${plan}`] ?? [];
        const base = {
          accountId: account.id, plan,
          count: rows.length,
          source: 'remote',
          updatedAt: '2026-01-01T00:00:00.000Z'
        };
        if (this.options.legacyCatalogs) return base; // 旧目录：没有 models 明细
        const models = rows.map((row) => {
          const key = this.modelKey(account.id, plan, row.id);
          const settings = this.modelSettings[key] ?? {};
          const efforts = Object.hasOwn(settings, 'reasoningEfforts')
            ? settings.reasoningEfforts
            : row.defaults.reasoningEfforts;
          return {
            id: row.id,
            name: row.name,
            consumption: row.consumption ?? null,
            enabled: this.modelEnabled[key] !== false,
            capabilityUnverified: row.capabilityUnverified,
            settings,
            defaults: { ...row.defaults },
            effective: {
              ...row.defaults,
              ...(Object.hasOwn(settings, 'contextWindow') ? { contextWindow: settings.contextWindow } : {}),
              ...(Object.hasOwn(settings, 'maxTokens') ? { maxTokens: settings.maxTokens } : {}),
              ...(Object.hasOwn(settings, 'temperature') ? { temperature: settings.temperature } : {}),
              ...(Object.hasOwn(settings, 'imageInput') ? { imageInput: settings.imageInput } : {}),
              ...(Object.hasOwn(settings, 'toolsEnabled') ? { toolsEnabled: settings.toolsEnabled } : {}),
              reasoningEfforts: efforts,
              ...(Object.hasOwn(settings, 'defaultReasoning') ? { defaultReasoning: settings.defaultReasoning } : {}),
              ...(Object.hasOwn(settings, 'forceAdaptiveThinking') ? { forceAdaptiveThinking: settings.forceAdaptiveThinking } : {})
            }
          };
        });
        return { ...base, enabledCount: models.filter((item) => item.enabled).length, models };
      })),
      login: { ...this.login },
      routes: { 'agent-plan': 'volcengine-agent-plan', 'coding-plan': 'volcengine-coding-plan' }
    };
  }

  handle(request) {
    this.calls.push(request);
    switch (request.op) {
      case 'read':
        return { ok: true, value: this.readShape() };
      case 'loginStatus':
        return { ok: true, value: { ...this.login } };
      case 'select': {
        if (request.revision !== this.revision) return { ok: false, error: new Error('设置已改变，请刷新后重试') };
        this.active = { ...this.active, [request.plan]: request.accountId };
        this.bump();
        return { ok: true, value: this.readShape() };
      }
      case 'setProviderEnabled': {
        if (request.revision !== this.revision) return { ok: false, error: new Error('设置已改变，请刷新后重试') };
        this.enabled = { ...this.enabled, [request.plan]: request.enabled };
        this.bump();
        return { ok: true, value: this.readShape() };
      }
      case 'setModelEnabled': {
        if (request.revision !== this.revision) return { ok: false, error: new Error('设置已改变，请刷新后重试') };
        this.modelEnabled[this.modelKey(request.accountId, request.plan, request.modelId)] = request.enabled;
        this.bump();
        return { ok: true, value: this.readShape() };
      }
      case 'saveModelSettings': {
        if (request.revision !== this.revision) return { ok: false, error: new Error('设置已改变，请刷新后重试') };
        this.modelSettings[this.modelKey(request.accountId, request.plan, request.modelId)] = structuredClone(request.settings);
        this.bump();
        return { ok: true, value: this.readShape() };
      }
      case 'resetModelSettings': {
        if (request.revision !== this.revision) return { ok: false, error: new Error('设置已改变，请刷新后重试') };
        delete this.modelSettings[this.modelKey(request.accountId, request.plan, request.modelId)];
        this.bump();
        return { ok: true, value: this.readShape() };
      }
      case 'quota':
        return { ok: true, value: { accountId: request.accountId, plan: request.plan, state: 'ok', windows: [] } };
      default:
        return { ok: false, error: new Error(`未知 op: ${request.op}`) };
    }
  }
}

// ── 测试夹具 ──────────────────────────────────────────────────────────────────

function createHarness(options = {}) {
  const backend = options.backend ?? new FakeBackend(options.backendOptions ?? {});
  const mini = createMiniReact();
  const exported = loadBundle(buildBundleSource(), mini);

  let registered = null;
  const disposers = [];

  const service = { invoke: async (request) => backend.handle(request) };
  const ctx = {
    slots: {
      inject(name, fn) { fn(); },
      register(slotOptions, Component) {
        if (slotOptions.name === 'settings.section') registered = { options: slotOptions, Component, props: slotOptions.inject ? slotOptions.inject() : {} };
      }
    },
    remote: { $mount() { return Promise.resolve(() => {}); } },
    inject(deps, callback) { callback({ remote: { volcengineProvider: service } }); return { dispose() {} }; },
    effect(fn) { disposers.push(fn()); },
    get() { return service; }
  };

  exported.apply(ctx);
  assert.ok(registered, '设置页分区未注册');

  let tree = null;
  const render = () => { tree = mini.render({ type: registered.Component, props: registered.props }, 'root'); };
  const flush = async (rounds = 12) => {
    for (let i = 0; i < rounds; i++) {
      mini.clearDirty();
      render();
      mini.flushEffects();
      await tick(0);
      if (!mini.isDirty()) break;
    }
  };
  const find = (node, predicate, out = []) => {
    if (!node || typeof node !== 'object') return out;
    if (Array.isArray(node)) { node.forEach((child) => find(child, predicate, out)); return out; }
    if (node.type) {
      if (predicate(node)) out.push(node);
      find('children' in node ? node.children : node.props?.children, predicate, out);
    }
    return out;
  };
  const byLabel = (type, label) => find(tree, (node) => node.type === type && node.props?.['aria-label'] === label)[0];
  const texts = () => {
    const out = [];
    const walk = (node) => {
      if (node === null || node === undefined) return;
      if (typeof node === 'string' || typeof node === 'number') { out.push(String(node)); return; }
      if (Array.isArray(node)) { node.forEach(walk); return; }
      if (node.type) walk('children' in node ? node.children : node.props?.children);
    };
    walk(tree);
    return out;
  };
  const joined = () => texts().join(' | ');
  const checkboxes = () => find(tree, (node) => node.type === 'input' && node.props.type === 'checkbox');
  const planCheckboxes = () => checkboxes().filter((node) => /启用.*套餐/u.test(String(node.props['aria-label'] ?? '')));
  const clicks = async (node) => {
    assert.ok(node, '要点击的控件不存在');
    node.props.onClick({ preventDefault() {} });
    await flush();
  };
  const change = async (node, value) => {
    assert.ok(node, '要修改的控件不存在');
    node.props.onChange({ target: { value } });
    await flush();
  };
  const toggle = async (node, checked) => {
    assert.ok(node, '要切换的复选框不存在');
    node.props.onChange({ target: { checked } });
    await flush();
  };
  const select = () => find(tree, (node) => node.type === 'select');
  const keys = async (node, ...keyNames) => {
    assert.ok(node, '要按键的控件不存在');
    for (const key of keyNames) node.props.onKeyDown({ key, preventDefault() {} });
    await flush();
  };
  /**
   * 容量滑块：先取消「继承」复选框激活滑块，再把滑块移到目标档位。
   * value 必须等于该行的某个刻度；固定档位之外的值需先在 stops 中出现（如保存过的自定义值）。
   */
  const slide = async (label, value, { inherited } = {}) => {
    const inheritBox = byLabel('input', `继承 ${label}`);
    if (inherited !== undefined) {
      assert.ok(inheritBox, `缺少继承复选框：${label}`);
      if (inheritBox.props.checked !== inherited) await toggle(inheritBox, inherited);
    } else if (inheritBox?.props.checked) {
      await toggle(inheritBox, false);
    }
    const slider = find(tree, (node) => node.props?.role === 'slider' && node.props?.['aria-label'] === label)[0];
    assert.ok(slider, `缺少容量滑块：${label}`);
    const choices = String(slider.props['data-stops'] ?? '').split(',').filter(Boolean).map(Number);
    const index = choices.indexOf(value);
    assert.ok(index >= 0, `刻度中没有 ${label}=${value}（可选：${choices.join(', ')}）`);
    let current = slider.props['aria-valuenow'];
    const key = index > current ? 'ArrowRight' : 'ArrowLeft';
    // 每步重新取节点：组件重渲染后 props 更新，aria-valuenow 前进。
    while (current !== index) {
      const node = find(tree, (n) => n.props?.role === 'slider' && n.props?.['aria-label'] === label)[0];
      node.props.onKeyDown({ key, preventDefault() {} });
      await flush();
      current = find(tree, (n) => n.props?.role === 'slider' && n.props?.['aria-label'] === label)[0].props['aria-valuenow'];
    }
    return slider;
  };
  const dispose = () => {
    mini.unmount();
    for (const disposer of disposers) disposer();
  };

  return {
    backend, mini, flush, find, texts, joined, checkboxes, planCheckboxes, clicks, change, toggle, select, keys, slide, dispose, byLabel,
    get tree() { return tree; }
  };
}

// ── 用例 ──────────────────────────────────────────────────────────────────────

test('套餐启用开关：发 setProviderEnabled，关闭后仍保留账号选择', async () => {
  const harness = createHarness();
  await harness.flush();

  const providerCheckbox = harness.byLabel('input', '启用火山方舟 · Agent 套餐');
  assert.ok(providerCheckbox, '缺少 Agent 套餐启用复选框');
  assert.equal(providerCheckbox.props.checked, true, '默认应为启用');

  await harness.toggle(providerCheckbox, false);

  const call = harness.backend.calls.find((item) => item.op === 'setProviderEnabled');
  assert.ok(call, '未发起 setProviderEnabled');
  assert.equal(call.plan, 'agent-plan');
  assert.equal(call.enabled, false);
  assert.equal(call.revision, 'rev-1');

  // 关闭套餐不得清掉账号选择。
  assert.equal(harness.backend.active['agent-plan'], 'default');
  // 账号选择现在只出现在「账号与登录」标签，按 aria-label 定位而不是取第一个 select。
  assert.equal(harness.byLabel('select', '火山方舟 · Agent 套餐使用账号').props.value, 'default');
  // The redesigned layout separates the state badge from the routing hint.
  assert.match(harness.joined(), /套餐已停用/);
  assert.match(harness.joined(), /路由已停用/);

  // Coding 套餐不受影响。
  assert.equal(harness.backend.enabled['coding-plan'], true);
  harness.dispose();
});

test('模型行以友好名称为标题，调用 ID 收入默认折叠详情且操作仍按 ID', async () => {
  const h = createHarness(); await h.flush();
  const id = 'doubao-seed-2-1-pro-260915';
  const row = h.find(h.tree, node => node.props.className === 'vcp-model')[0];
  const title = h.find(row, node => node.props.className === 'vcp-model-name')[0];
  assert.equal(title.props.children, 'Doubao Seed 2.1 Pro'); assert.equal(title.props.title, id);
  const details = h.find(row, node => node.type === 'details')[0];
  assert.ok(details && details.props.open !== true);
  assert.equal(h.find(details, node => node.props.className === 'vcp-model-id')[0].props.children, `调用 ID：${id}`);
  await h.toggle(h.byLabel('input', `启用模型 ${id}`), false);
  assert.equal(h.backend.calls.find(call => call.op === 'setModelEnabled').modelId, id);
  h.dispose();
});

test('模型卡片在名称旁展示倍率与能力标签，动态路由不伪造倍率', async () => {
  const h = createHarness(); await h.flush();
  const rows = h.find(h.tree, node => node.props.className === 'vcp-model');
  const first = rows[0];
  const badge = h.find(first, node => node.props.className === 'vcp-rate-badge')[0];
  // 与选择器徽标共用同一份倍率文案契约：两位小数带 x 前缀。
  assert.equal(badge.props.children[0], 'x2.50');
  assert.match(badge.props.title, /Agent Plan AFP 输入\/输出抵扣系数/);
  const tags = h.find(first, node => node.props.className === 'vcp-model-tag').map(node => node.props.children);
  assert.deepEqual(tags, ['视觉', '可调思考', '上下文 1M', '输出 250K']);
  assert.equal(h.find(rows[1], node => node.props.className === 'vcp-rate-badge').length, 0);
  h.dispose();
});

test('旧默认档位失效时显示修复入口，重新选择后更新配置', async t => {
  const backend = new FakeBackend(), state = initialState(), key = 'default:agent-plan', modelId = 'glm-5.3';
  backend.modelSettings[`${key}:${modelId}`] = { defaultReasoning: 'medium' };
  state.catalogs[key] = { models: [{ id: modelId, name: modelId }] };
  const originalRead = backend.readShape.bind(backend);
  backend.readShape = () => {
    const shape = originalRead();
    state.modelSettings[key] = { [modelId]: backend.modelSettings[`${key}:${modelId}`] };
    const catalog = shape.catalogs.find(row => row.plan === 'agent-plan');
    catalog.models = getModelRows(state, 'default', 'agent-plan'); catalog.count = 1; catalog.enabledCount = 1;
    return shape;
  };
  const h = createHarness({ backend }); t.after(() => h.dispose()); await h.flush();
  assert.match(h.joined(), /已保存的默认思考档位 medium/);
  assert.match(h.joined(), /部分模型设置需要确认/);
  assert.match(h.joined(), /展开模型列表可查看原因并调整/);
  await h.clicks(h.byLabel('button', `模型参数 ${modelId}`));
  const select = h.byLabel('select', '默认思考档位 defaultReasoning');
  const oldOption = h.find(select, node => node.type === 'option' && node.props.value === 'medium')[0];
  assert.equal(oldOption.props.disabled, true); assert.match(oldOption.props.children, /已失效/);
  await h.change(select, 'high');
  await h.clicks(h.find(h.tree, node => node.type === 'button' && node.props.children === '保存参数')[0]);
  assert.equal(backend.calls.find(call => call.op === 'saveModelSettings').settings.defaultReasoning, 'high');
  assert.doesNotMatch(h.joined(), /已保存的默认思考档位 medium/);
});

test('能力状态区分文档缺项和动态路由，常驻模型不提供关闭档位', async t => {
  const backend=new FakeBackend(),state=initialState(),key='default:agent-plan';
  state.catalogs[key]={models:[{id:'kimi-k3-1-pro-261024'},{id:'kimi-k2.7-code'},{id:'auto'}]};
  const read=backend.readShape.bind(backend);
  backend.readShape=()=>{const shape=read(),catalog=shape.catalogs.find(row=>row.plan==='agent-plan');catalog.models=getModelRows(state,'default','agent-plan');catalog.count=3;catalog.enabledCount=3;return shape;};
  const h=createHarness({backend});t.after(()=>h.dispose());await h.flush();
  assert.doesNotMatch(h.joined(),/能力未核实/);assert.match(h.joined(),/动态路由/);assert.match(h.joined(),/部分参数未公开/);assert.match(h.joined(),/常驻思考/);assert.match(h.joined(),/默认档位 max/);
  await h.clicks(h.byLabel('button','模型参数 kimi-k3-1-pro-261024'));
  // 取消「继承目录默认」先落回目录默认 131072，而非直接跳到顶档。
  await h.toggle(h.byLabel('input','继承 最大输出 token maxTokens'),false);
  const sliderNow=h.find(h.tree,node=>node.props?.role==='slider'&&node.props?.['aria-label']==='最大输出 token maxTokens')[0];
  assert.equal(String(sliderNow.props['aria-valuetext']),'128K','取消继承未落回目录默认值');
  await h.toggle(h.byLabel('input','继承 最大输出 token maxTokens'),true);
  // 输出滑块顶档是模型可协商上限 1M（厂商注册），而非目录默认 128K；
  // 显式拖到顶档保存为 1048576（不超过上下文 1M，校验通过）。
  const mtSlider=h.find(h.tree,node=>node.props?.role==='slider'&&node.props?.['aria-label']==='最大输出 token maxTokens')[0];
  assert.match(String(mtSlider.props['data-stops']),/1048576/,'输出滑块缺少 1M 顶档');
  await h.slide('最大输出 token maxTokens',1048576);
  assert.ok(!h.find(h.byLabel('select','默认思考档位 defaultReasoning'),node=>node.type==='option').some(node=>node.props.value==='off'));
  await h.change(h.byLabel('select','思考档位映射 reasoningEfforts'),'map');
  await h.change(h.byLabel('textarea','JSON 映射'),'{"off":null,"low":"low"}');
  await h.clicks(h.find(h.tree,node=>node.type==='button'&&node.props.children==='保存参数')[0]);
  assert.match(h.joined(),/请移除 off 映射/);assert.equal(backend.calls.some(call=>call.op==='saveModelSettings'),false);
  await h.change(h.byLabel('textarea','JSON 映射'),'{"off":"low","low":"high"}');
  await h.change(h.byLabel('select','默认思考档位 defaultReasoning'),'off');
  await h.clicks(h.find(h.tree,node=>node.type==='button'&&node.props.children==='保存参数')[0]);
  const saved=backend.calls.find(call=>call.op==='saveModelSettings');assert.equal(saved.settings.defaultReasoning,'off');assert.equal(saved.settings.maxTokens,1048576);assert.deepEqual(saved.settings.reasoningEfforts,{off:'low',low:'high'});
});

test('旧快照缺少 enabled 时按启用处理', async () => {
  const harness = createHarness({ backendOptions: { legacySnapshot: true } });
  await harness.flush();
  const providerCheckbox = harness.byLabel('input', '启用火山方舟 · Agent 套餐');
  assert.ok(providerCheckbox, '缺少 Agent 套餐启用复选框');
  assert.equal(providerCheckbox.props.checked, true, '旧快照默认应为启用');
  await harness.toggle(providerCheckbox, false);
  const call = harness.backend.calls.find((item) => item.op === 'setProviderEnabled');
  assert.ok(call, '未发起 setProviderEnabled');
  assert.equal(call.enabled, false);
  harness.dispose();
});

test('模型开关：发 setModelEnabled，并展示启用数/总数', async () => {
  const harness = createHarness();
  await harness.flush();

  const modelCheckbox = harness.byLabel('input', '启用模型 doubao-seed-2-1-pro-260915');
  assert.ok(modelCheckbox, '缺少模型启用复选框');
  assert.equal(modelCheckbox.props.checked, true);

  await harness.toggle(modelCheckbox, false);

  const call = harness.backend.calls.find((item) => item.op === 'setModelEnabled');
  assert.ok(call, '未发起 setModelEnabled');
  assert.equal(call.accountId, 'default');
  assert.equal(call.plan, 'agent-plan');
  assert.equal(call.modelId, 'doubao-seed-2-1-pro-260915');
  assert.equal(call.enabled, false);
  assert.equal(call.revision, 'rev-1');

  assert.match(harness.joined(), /模型列表（已启用 1 \/ 共 2）/);
  harness.dispose();
});

test('模型参数保存：只发有效字段，负载形状符合契约', async () => {
  const harness = createHarness();
  await harness.flush();

  await harness.clicks(harness.byLabel('button', '模型参数 doubao-seed-2-1-pro-260915'));
  await harness.slide('上下文长度 contextWindow', 131072);
  await harness.change(harness.byLabel('input', '温度 temperature'), '0.3');
  await harness.change(harness.byLabel('select', '默认思考档位 defaultReasoning'), 'high');
  await harness.clicks(harness.find(harness.tree, (node) => node.type === 'button' && String(node.props.children) === '保存参数')[0]);

  const call = harness.backend.calls.find((item) => item.op === 'saveModelSettings');
  assert.ok(call, '未发起 saveModelSettings');
  assert.equal(call.accountId, 'default');
  assert.equal(call.plan, 'agent-plan');
  assert.equal(call.modelId, 'doubao-seed-2-1-pro-260915');
  assert.equal(call.revision, 'rev-1');
  assert.deepEqual(call.settings, { contextWindow: 131072, temperature: 0.3, defaultReasoning: 'high' });
  // 未填写的字段不得出现在负载里（空值＝继承）。
  assert.ok(!Object.hasOwn(call.settings, 'maxTokens'));
  assert.ok(!Object.hasOwn(call.settings, 'reasoningEfforts'));
  assert.ok(!Object.hasOwn(call.settings, 'forceAdaptiveThinking'));
  harness.dispose();
});

test('模型参数：空数字等于继承，档位与思考模式按三态写入', async () => {
  const harness = createHarness();
  await harness.flush();

  await harness.clicks(harness.byLabel('button', '模型参数 doubao-seed-2-1-pro-260915'));
  // 「继承目录默认」勾选 → 负载里不应出现该字段（默认值即勾选态，无需再动）。
  await harness.toggle(harness.byLabel('input', '继承 上下文长度 contextWindow'), true);
  await harness.change(harness.byLabel('select', '思考档位映射 reasoningEfforts'), 'none');
  await harness.change(harness.byLabel('select', '默认思考档位 defaultReasoning'), 'none');
  await harness.change(harness.byLabel('select', '思考模式 forceAdaptiveThinking'), 'true');
  await harness.clicks(harness.find(harness.tree, (node) => node.type === 'button' && String(node.props.children) === '保存参数')[0]);

  const call = harness.backend.calls.find((item) => item.op === 'saveModelSettings');
  assert.ok(call, '未发起 saveModelSettings');
  assert.deepEqual(call.settings, { reasoningEfforts: false, defaultReasoning: null, forceAdaptiveThinking: true });
  assert.ok(!Object.hasOwn(call.settings, 'contextWindow'));
  harness.dispose();
});

test('图片输入与工具调用：复选框载荷、独立恢复继承和回显均正确', async t => {
  const backend = new FakeBackend();
  const key = 'default:agent-plan:doubao-seed-2-1-pro-260915';
  backend.modelSettings[key] = { contextWindow: 65536, temperature: 0.2, imageInput: false, toolsEnabled: false };
  backend.modelEnabled[key] = false;
  const harness = createHarness({ backend });
  t.after(() => harness.dispose());
  await harness.flush();
  await harness.clicks(harness.byLabel('button', '模型参数 doubao-seed-2-1-pro-260915'));

  const image = () => harness.byLabel('input', '图片输入');
  const tools = () => harness.byLabel('input', '工具调用');
  const save = () => harness.clicks(harness.find(harness.tree, node => node.type === 'button' && node.props.children === '保存参数')[0]);
  const text = harness.byLabel('input', '文本输入（固定开启）');
  assert.equal(text.props.checked, true); assert.equal(text.props.disabled, true);
  assert.equal(image().props.checked, false);
  assert.equal(tools().props.checked, false);
  assert.match(harness.joined(), /已覆盖 · 禁用/);
  assert.match(harness.joined(), /生效值：.*图片输入 禁用.*工具调用 禁用/);
  assert.match(harness.joined(), /历史消息中的工具调用回放保留/);
  assert.match(harness.joined(), /音频 \/ 视频：本 DSH 通道不可用/);
  assert.match(harness.joined(), /独立 JSON Schema 结构化输出：本 DSH 通道暂不可用/);

  // 只恢复图片继承：显示 defaults=true，保留工具覆盖和数值草稿。
  await harness.clicks(harness.byLabel('button', '恢复图片输入默认'));
  assert.equal(image().props.checked, true);
  assert.equal(tools().props.checked, false);
  assert.match(harness.joined(), /继承 · 目录默认：启用/);
  await save();
  let call = backend.calls.filter(item => item.op === 'saveModelSettings').pop();
  assert.deepEqual(call.settings, { contextWindow: 65536, temperature: 0.2, toolsEnabled: false });
  assert.ok(!Object.hasOwn(call.settings, 'imageInput'));
  assert.equal(backend.modelEnabled[key], false, '保存能力覆盖不得改动模型开关');

  await harness.toggle(image(), false);
  await harness.toggle(tools(), true);
  await save();
  call = backend.calls.filter(item => item.op === 'saveModelSettings').pop();
  assert.deepEqual(call.settings, { contextWindow: 65536, temperature: 0.2, imageInput: false, toolsEnabled: true });
  assert.equal(image().props.checked, false);
  assert.equal(tools().props.checked, true);

  await harness.toggle(image(), true);
  assert.match(harness.joined(), /仅是本地能力声明，服务端可能仍不支持图片/);
  // 只恢复工具继承，图片显式 true 与其他参数保持原样。
  await harness.clicks(harness.byLabel('button', '恢复工具调用默认'));
  await save();
  call = backend.calls.filter(item => item.op === 'saveModelSettings').pop();
  assert.deepEqual(call.settings, { contextWindow: 65536, temperature: 0.2, imageInput: true });
  assert.ok(!Object.hasOwn(call.settings, 'toolsEnabled'));
  assert.equal(tools().props.checked, true);
  assert.match(harness.joined(), /生效值：.*图片输入 启用.*工具调用 启用/);

  await harness.clicks(harness.byLabel('button', '恢复图片输入默认'));
  await save();
  call = backend.calls.filter(item => item.op === 'saveModelSettings').pop();
  assert.deepEqual(call.settings, { contextWindow: 65536, temperature: 0.2 });
  assert.equal(image().props.checked, true);
  assert.equal(tools().props.checked, true);
});

test('能力复选框显示原始继承 true/false，未知默认使用未定态', async t => {
  const backend = new FakeBackend();
  const read = backend.readShape.bind(backend);
  backend.readShape = () => {
    const shape = read();
    const model = shape.catalogs.find(row => row.plan === 'agent-plan').models.find(row => row.id === 'ark-code-latest');
    delete model.defaults.toolsEnabled;
    return shape;
  };
  const harness = createHarness({ backend });
  t.after(() => harness.dispose());
  await harness.flush();

  await harness.clicks(harness.byLabel('button', '模型参数 doubao-seed-2-1-pro-260915'));
  assert.equal(harness.byLabel('input', '图片输入').props.checked, true);
  assert.equal(harness.byLabel('input', '工具调用').props.checked, true);
  assert.equal(harness.byLabel('button', '恢复图片输入默认'), undefined);
  assert.equal(harness.byLabel('button', '恢复工具调用默认'), undefined);

  await harness.clicks(harness.byLabel('button', '模型参数 ark-code-latest'));
  assert.equal(harness.byLabel('input', '图片输入').props.checked, false);
  assert.match(harness.joined(), /继承 · 目录默认：禁用/);
  const unknown = harness.byLabel('input', '工具调用');
  assert.equal(unknown.props['aria-checked'], 'mixed');
  assert.equal(unknown.props.disabled, false, '未知默认仍可手动覆盖');
  const element = { indeterminate: false };
  unknown.props.ref(element);
  assert.equal(element.indeterminate, true);
  assert.match(harness.joined(), /继承 · 目录默认：未知/);

  await harness.toggle(unknown, true);
  const overridden = harness.byLabel('input', '工具调用');
  assert.equal(overridden.props['aria-checked'], undefined);
  assert.equal(overridden.props.checked, true);
  const overriddenElement = { indeterminate: true };
  overridden.props.ref(overriddenElement);
  assert.equal(overriddenElement.indeterminate, false, '手动覆盖后应清除未定态');
  assert.equal(harness.byLabel('button', '恢复工具调用默认').props.disabled, false);

  await harness.clicks(harness.byLabel('button', '恢复工具调用默认'));
  const restored = harness.byLabel('input', '工具调用');
  assert.equal(restored.props['aria-checked'], 'mixed');
  const restoredElement = { indeterminate: false };
  restored.props.ref(restoredElement);
  assert.equal(restoredElement.indeterminate, true, '恢复未知默认后应回到未定态');
  assert.equal(harness.byLabel('button', '恢复工具调用默认'), undefined);
});

test('模型能力草稿按账号隔离，切换账号不串用未保存值', async t => {
  const backend = new FakeBackend({ secondAccount: true });
  const harness = createHarness({ backend });
  t.after(() => harness.dispose());
  await harness.flush();
  const id = 'doubao-seed-2-1-pro-260915';
  const account = () => harness.byLabel('select', '火山方舟 · Agent 套餐使用账号');
  const open = () => harness.clicks(harness.byLabel('button', `模型参数 ${id}`));

  await open();
  await harness.slide('上下文长度 contextWindow', 131072);
  await harness.toggle(harness.byLabel('input', '图片输入'), false);
  await harness.toggle(harness.byLabel('input', '工具调用'), false);
  await harness.change(account(), 'other');
  assert.equal(harness.byLabel('input', '图片输入'), undefined, '切换账号后旧编辑器应立即关闭');

  await open();
  assert.equal(harness.byLabel('input', '继承 上下文长度 contextWindow').props.checked, true);
  assert.equal(harness.byLabel('input', '图片输入').props.checked, true);
  assert.equal(harness.byLabel('input', '工具调用').props.checked, true);
  await harness.slide('上下文长度 contextWindow', 131072);
  await harness.toggle(harness.byLabel('input', '图片输入'), false);

  await harness.change(account(), 'default');
  await open();
  assert.equal(harness.byLabel('input', '继承 上下文长度 contextWindow').props.checked, true);
  assert.equal(harness.byLabel('input', '图片输入').props.checked, true);
  assert.equal(harness.byLabel('input', '工具调用').props.checked, true);
});

test('模型参数：非法输入只提示错误，不发 RPC', async () => {
  const harness = createHarness();
  await harness.flush();

  // 容量字段已是档位滑块，非法文本输入不再可能；温度仍保留数字输入并校验。
  await harness.clicks(harness.byLabel('button', '模型参数 doubao-seed-2-1-pro-260915'));
  await harness.change(harness.byLabel('input', '温度 temperature'), '5');
  await harness.clicks(harness.find(harness.tree, (node) => node.type === 'button' && String(node.props.children) === '保存参数')[0]);
  assert.ok(!harness.backend.calls.some((item) => item.op === 'saveModelSettings'), '越界温度不应发起 saveModelSettings');
  assert.match(harness.joined(), /温度 temperature 须为 0 到 1/);
  harness.dispose();
});

test('模型参数：预算模式拦截 xhigh/max，并提示手工调整 JSON', async () => {
  const harness = createHarness();
  await harness.flush();

  await harness.clicks(harness.byLabel('button', '模型参数 ark-code-latest'));
  await harness.change(harness.byLabel('select', '思考档位映射 reasoningEfforts'), 'map');
  await harness.change(harness.byLabel('textarea', 'JSON 映射'), '{"off": null, "low": "low", "xhigh": "xhigh"}');
  await harness.change(harness.byLabel('select', '思考模式 forceAdaptiveThinking'), 'false');
  await harness.clicks(harness.find(harness.tree, (node) => node.type === 'button' && String(node.props.children) === '保存参数')[0]);

  assert.ok(!harness.backend.calls.some((item) => item.op === 'saveModelSettings'), '预算模式下的 xhigh 不应发起 saveModelSettings');
  assert.match(harness.joined(), /预算模式仅支持 off\/minimal\/low\/medium\/high，非 off 映射值与档位同名/);
  // 不得静默删掉已有映射：JSON 文本仍保留原样。
  assert.equal(harness.byLabel('textarea', 'JSON 映射').props.value, '{"off": null, "low": "low", "xhigh": "xhigh"}');

  // 原生 effort 模式按声明的映射值发送，同样的 JSON 可以保存。
  await harness.change(harness.byLabel('select', '思考模式 forceAdaptiveThinking'), 'true');
  await harness.clicks(harness.find(harness.tree, (node) => node.type === 'button' && String(node.props.children) === '保存参数')[0]);
  const call = harness.backend.calls.find((item) => item.op === 'saveModelSettings');
  assert.ok(call, '原生 effort 模式应能保存');
  assert.deepEqual(call.settings.reasoningEfforts, { off: null, low: 'low', xhigh: 'xhigh' });
  assert.equal(call.settings.forceAdaptiveThinking, true);
  harness.dispose();
});

test('恢复默认：发 resetModelSettings，不带任何参数', async () => {
  const harness = createHarness();
  await harness.flush();

  await harness.clicks(harness.byLabel('button', '恢复默认 doubao-seed-2-1-pro-260915'));
  const call = harness.backend.calls.find((item) => item.op === 'resetModelSettings');
  assert.ok(call, '未发起 resetModelSettings');
  assert.equal(call.accountId, 'default');
  assert.equal(call.plan, 'agent-plan');
  assert.equal(call.modelId, 'doubao-seed-2-1-pro-260915');
  assert.equal(call.revision, 'rev-1');
  assert.ok(!Object.hasOwn(call, 'settings'), '恢复默认不应带参数负载');
  harness.dispose();
});

test('旧目录没有 models 明细时安全降级，不报错也没有模型开关', async () => {
  const harness = createHarness({ backendOptions: { legacyCatalogs: true } });
  await harness.flush();
  assert.match(harness.joined(), /该目录暂无模型明细/);
  assert.equal(harness.planCheckboxes().length, 2, '只有两个套餐启用复选框');
  assert.ok(!harness.backend.calls.some((item) => item.op === 'setModelEnabled'));
  harness.dispose();
});

test('模型列表可折叠，展开后仍可操作单个模型', async () => {
  const harness = createHarness();
  await harness.flush();
  const details = harness.find(harness.tree, (node) => node.type === 'details' && String(node.props.children?.[0]?.props.children).startsWith('模型列表'))[0];
  assert.ok(details, '缺少模型列表容器');
  assert.equal(details.props.open, false, '默认折叠');
  await harness.clicks(details.props.children[0]);
  const opened = harness.find(harness.tree, (node) => node.type === 'details' && String(node.props.children?.[0]?.props.children).startsWith('模型列表'))[0];
  assert.equal(opened.props.open, true, '展开后应处于展开状态');
  assert.ok(harness.byLabel('button', '模型参数 doubao-seed-2-1-pro-260915'), '展开后应有参数入口');
  harness.dispose();
});

test('两套套餐的启用开关互相独立', async () => {
  const harness = createHarness();
  await harness.flush();
  await harness.toggle(harness.byLabel('input', '启用火山方舟 · 编程套餐'), false);
  const call = harness.backend.calls.find((item) => item.op === 'setProviderEnabled');
  assert.ok(call, '未发起 setProviderEnabled');
  assert.equal(call.plan, 'coding-plan');
  assert.equal(call.enabled, false);
  assert.equal(harness.backend.enabled['agent-plan'], true, 'Agent 套餐不应受影响');
  assert.equal(harness.backend.enabled['coding-plan'], false);
  harness.dispose();
});

test('预算模式下 off 只能是 null，非法值不发 RPC', async () => {
  const harness = createHarness();
  await harness.flush();
  await harness.clicks(harness.byLabel('button', '模型参数 ark-code-latest'));
  await harness.change(harness.byLabel('select', '思考档位映射 reasoningEfforts'), 'map');
  await harness.change(harness.byLabel('textarea', 'JSON 映射'), '{"off": "off", "low": "low"}');
  await harness.change(harness.byLabel('select', '思考模式 forceAdaptiveThinking'), 'false');
  await harness.clicks(harness.find(harness.tree, (node) => node.type === 'button' && String(node.props.children) === '保存参数')[0]);
  assert.ok(!harness.backend.calls.some((item) => item.op === 'saveModelSettings'), '非法 off 映射不应发起 saveModelSettings');
  assert.match(harness.joined(), /预算模式下 off 档位只能为空值/);
  harness.dispose();
});

test('自定义思考映射切回继承时只显示目录档位并清除不兼容默认档位', async t => {
  const backend = new FakeBackend();
  backend.modelSettings['default:agent-plan:ark-code-latest'] = { reasoningEfforts: { high: 'high' }, defaultReasoning: 'high' };
  const harness = createHarness({ backend }); t.after(() => harness.dispose()); await harness.flush();
  await harness.clicks(harness.byLabel('button', '模型参数 ark-code-latest'));
  await harness.change(harness.byLabel('select', '思考档位映射 reasoningEfforts'), 'inherit');
  const select = harness.byLabel('select', '默认思考档位 defaultReasoning');
  assert.equal(select.props.value, 'inherit');
  const options = harness.find(select, node => node.type === 'option').map(node => node.props.value);
  assert.ok(options.includes('low')); assert.ok(!options.includes('high'));
  await harness.clicks(harness.find(harness.tree, node => node.type === 'button' && node.props.children === '保存参数')[0]);
  assert.deepEqual(backend.calls.find(call => call.op === 'saveModelSettings').settings, {});
});

test('路由失败时保存的模型配置不得称为生效值，恢复停用模型明确会启用', async t => {
  const backend = new FakeBackend(); const read = backend.readShape.bind(backend);
  backend.readShape = () => ({ ...read(), routingError: '模型路由更新失败' });
  backend.modelEnabled['default:agent-plan:ark-code-latest'] = false;
  const harness = createHarness({ backend }); t.after(() => harness.dispose()); await harness.flush();
  assert.match(harness.joined(), /已保存配置（路由尚未生效）/);
  assert.doesNotMatch(harness.joined(), /生效值：/);
  assert.match(harness.joined(), /恢复默认并启用/);
});

test('停用的模型仍可编辑参数，且参数负载不改动启用状态', async () => {
  const harness = createHarness();
  await harness.flush();
  await harness.toggle(harness.byLabel('input', '启用模型 doubao-seed-2-1-pro-260915'), false);
  // 停用后仍能打开参数编辑器。
  await harness.clicks(harness.byLabel('button', '模型参数 doubao-seed-2-1-pro-260915'));
  await harness.slide('最大输出 token maxTokens', 32768);
  await harness.clicks(harness.find(harness.tree, (node) => node.type === 'button' && String(node.props.children) === '保存参数')[0]);

  const call = harness.backend.calls.find((item) => item.op === 'saveModelSettings');
  assert.ok(call, '未发起 saveModelSettings');
  assert.deepEqual(call.settings, { maxTokens: 32768 });
  // 参数负载不得夹带启用状态：后端会保留模型原有的停用状态与参数。
  assert.ok(!Object.hasOwn(call.settings, 'enabled'));
  // 重新启用时也不清参数。
  await harness.toggle(harness.byLabel('input', '启用模型 doubao-seed-2-1-pro-260915'), true);
  const enableCall = harness.backend.calls.filter((item) => item.op === 'setModelEnabled').pop();
  assert.equal(enableCall.enabled, true);
  assert.ok(!Object.hasOwn(enableCall, 'settings'), '模型开关不应携带参数负载');
  assert.deepEqual(harness.backend.modelSettings['default:agent-plan:doubao-seed-2-1-pro-260915'], { maxTokens: 32768 });
  harness.dispose();
});

test('思考预设一键写入常用档位，无需手写 JSON', async t => {
  const harness = createHarness();
  t.after(() => harness.dispose());
  await harness.flush();
  const id = 'doubao-seed-2-1-pro-260915';
  await harness.clicks(harness.byLabel('button', `模型参数 ${id}`));
  // 该模型目录档位为 low/medium/high：关闭预设不可用且有原因。
  const offPreset = harness.byLabel('button', '思考预设：关闭思考（如模型支持）');
  assert.equal(offPreset.props.disabled, true);
  assert.match(offPreset.props.title, /未声明 off 档位/);
  const save = () => harness.clicks(harness.find(harness.tree, (node) => node.type === 'button' && String(node.props.children) === '保存参数')[0]);

  await harness.clicks(harness.byLabel('button', '思考预设：省 token（低档位）'));
  await save();
  const calls = harness.backend.calls.filter((item) => item.op === 'saveModelSettings');
  assert.deepEqual(calls.at(-1).settings, { defaultReasoning: 'low' });
  // 预设只改默认档位不动映射：负载里没有 reasoningEfforts 与思考模式。
  assert.ok(!Object.hasOwn(calls.at(-1).settings, 'reasoningEfforts'));
  assert.ok(!Object.hasOwn(calls.at(-1).settings, 'forceAdaptiveThinking'));

  await harness.clicks(harness.byLabel('button', '思考预设：最强思考（高档位）'));
  await save();
  assert.deepEqual(harness.backend.calls.filter((item) => item.op === 'saveModelSettings').at(-1).settings, { defaultReasoning: 'high' });

  await harness.clicks(harness.byLabel('button', '思考预设：服务端默认（不强制档位）'));
  await save();
  assert.deepEqual(harness.backend.calls.filter((item) => item.op === 'saveModelSettings').at(-1).settings, { defaultReasoning: null });

  await harness.clicks(harness.byLabel('button', '思考预设：继承目录默认'));
  await save();
  assert.deepEqual(harness.backend.calls.filter((item) => item.op === 'saveModelSettings').at(-1).settings, {});
});

test('关闭思考预设在目录已声明 off 时只改默认档位', async t => {
  const harness = createHarness();
  t.after(() => harness.dispose());
  await harness.flush();
  const id = 'ark-code-latest';
  await harness.clicks(harness.byLabel('button', `模型参数 ${id}`));
  const offPreset = harness.byLabel('button', '思考预设：关闭思考（如模型支持）');
  assert.equal(offPreset.props.disabled, false);
  await harness.clicks(offPreset);
  await harness.clicks(harness.find(harness.tree, (node) => node.type === 'button' && String(node.props.children) === '保存参数')[0]);
  const call = harness.backend.calls.find((item) => item.op === 'saveModelSettings');
  assert.ok(call, '未发起 saveModelSettings');
  // 目录已声明 off:null：预设只写默认档位，不重写映射 JSON。
  assert.deepEqual(call.settings, { defaultReasoning: 'off' });
});

test('参数校验错误定位到字段，修正后可保存', async t => {
  const harness = createHarness();
  t.after(() => harness.dispose());
  await harness.flush();
  const id = 'doubao-seed-2-1-pro-260915';
  await harness.clicks(harness.byLabel('button', `模型参数 ${id}`));
  // 容量已改档位滑块不再有文本错误；用温度触发字段级错误。
  await harness.change(harness.byLabel('input', '温度 temperature'), 'abc');
  await harness.clicks(harness.find(harness.tree, (node) => node.type === 'button' && String(node.props.children) === '保存参数')[0]);
  assert.equal(harness.backend.calls.some((item) => item.op === 'saveModelSettings'), false);
  // 字段级错误与汇总同时出现：用户知道错在哪一项。
  const alerts = harness.find(harness.tree, (node) => node.type === 'p' && node.props?.role === 'alert')
    .map((node) => String(node.props.children));
  assert.ok(alerts.some((text) => text.includes('温度')), '字段旁缺少定位错误');
  assert.ok(alerts.length >= 2, '应同时保留汇总错误');
  // 修正输入即清掉字段错误并可保存；容量滑块改值一同入负载。
  await harness.change(harness.byLabel('input', '温度 temperature'), '0.4');
  await harness.slide('上下文长度 contextWindow', 131072);
  await harness.clicks(harness.find(harness.tree, (node) => node.type === 'button' && String(node.props.children) === '保存参数')[0]);
  const call = harness.backend.calls.find((item) => item.op === 'saveModelSettings');
  assert.ok(call, '修正后应发起 saveModelSettings');
  assert.equal(call.settings.temperature, 0.4);
  assert.equal(call.settings.contextWindow, 131072);
});


test('observed smaller context limits new output choices while saved invalid value can be repaired', async t => {
  const backend=new FakeBackend(),state=initialState(),key='default:agent-plan',id='kimi-k3-1-pro-261024';
  const settingsKey=`${key}:${id}`;
  state.catalogs[key]=JSON.parse(JSON.stringify(normalizeCatalog('agent-plan',{plan:'agent-plan',models:[{model_id:id,context_window:65536,max_completion_tokens:32768}]})));
  state.catalogs[key].models[0].maxTokensCeiling=1048576;
  backend.modelSettings[settingsKey]={maxTokens:131072,temperature:0.2};
  const read=backend.readShape.bind(backend);
  backend.readShape=()=>{const result=read(),catalog=result.catalogs.find(row=>row.plan==='agent-plan');state.modelSettings[key]={[id]:backend.modelSettings[settingsKey]};catalog.models=getModelRows(state,'default','agent-plan');catalog.count=1;catalog.enabledCount=1;return result;};
  const h=createHarness({backend});t.after(()=>h.dispose());await h.flush();
  await h.clicks(h.byLabel('button',`模型参数 ${id}`));
  const stops=()=>h.find(h.tree,n=>n.props?.role==='slider'&&n.props?.['aria-label']==='最大输出 token maxTokens')[0].props['data-stops'].split(',').map(Number);
  assert.deepEqual(stops(),[32768,65536,131072]); // only the existing invalid override is exceptional
  await h.slide('最大输出 token maxTokens',65536);
  assert.deepEqual(stops(),[32768,65536]);
  await h.clicks(h.find(h.tree,node=>node.type==='button'&&node.props.children==='保存参数')[0]);
  assert.equal(backend.calls.find(call=>call.op==='saveModelSettings').settings.maxTokens,65536);
});


test('shrinking a context draft restricts ordinary output stops and inherited output can be explicitly saved', async t=>{
  const h=createHarness();t.after(()=>h.dispose());await h.flush();
  const id='doubao-seed-2-1-pro-260915';
  await h.clicks(h.byLabel('button',`模型参数 ${id}`));
  await h.slide('上下文长度 contextWindow',131072);
  const stops=()=>h.find(h.tree,n=>n.props?.role==='slider'&&n.props?.['aria-label']==='最大输出 token maxTokens')[0].props['data-stops'].split(',').map(Number);
  assert.deepEqual(stops(),[32768,65536,131072]);
  await h.toggle(h.byLabel('input','继承 最大输出 token maxTokens'),false);
  await h.clicks(h.find(h.tree,n=>n.type==='button'&&n.props.children==='保存参数')[0]);
  assert.deepEqual(h.backend.calls.find(c=>c.op==='saveModelSettings').settings,{contextWindow:131072,maxTokens:131072});
});
