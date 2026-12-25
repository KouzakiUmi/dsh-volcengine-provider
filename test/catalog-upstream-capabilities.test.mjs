import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeCatalog, getModelRows, profilesFor, usableModels } from '../src/catalog.mjs';
import { initialState, ROUTES } from '../src/state.mjs';

const genericLevels = {off:null, low:'low', medium:'medium', high:'high', max:'max'};
const metadata = ['aliases', 'idPrefixes', 'capabilityUnverified', 'defaultReasoning', 'messagesThinkingMode', 'canDisableThinking', 'capabilityStatus', 'capabilityNote', 'observedCapabilities'];

test('upstream capacities and image input reach new models, cache rows and Core', () => {
  const plans = ['agent-plan', 'coding-plan'];
  for (const plan of plans) {
    const catalog = normalizeCatalog(plan, {plan, models: [{
      model_id: 'future-vision-270101', output_name: 'future-vision-270101', model_name: 'Future Vision',
      context_window: 2097152, max_input_tokens: 524288, max_completion_tokens: 131072,
      input_modalities: ['text', 'image', 'video', 'audio', 'image'], output_modalities: ['text'], enabled_thinking: true
    }]});
    const [entry] = catalog.models;
    assert.equal(entry.id, 'future-vision-270101');
    assert.equal(entry.contextWindow, 2097152);
    assert.equal(entry.maxTokens, 131072);
    assert.deepEqual(entry.input, ['text', 'image']);
    assert.deepEqual(entry.observedCapabilities, {contextWindow: 2097152, maxTokens: 131072, input: ['text', 'image']});
    assert.equal(entry.reasoningEfforts, false);
    assert.equal(entry.defaultReasoning, null);
    assert.equal(entry.messagesThinkingMode, 'server-default');
    assert.equal(entry.canDisableThinking, null);
    assert.equal(entry.compat.forceAdaptiveThinking, false);
    assert.equal(entry.capabilityStatus, 'partial');
    assert.equal(entry.capabilityUnverified, true);
    assert.match(entry.capabilityNote, /官方模型清单/);
    assert.match(entry.capabilityNote, /继承服务端/);

    const state = initialState();
    state.catalogs[`default:${plan}`] = catalog;
    const row = getModelRows(state, 'default', plan).find(item => item.id === entry.id);
    assert.equal(row.defaults.contextWindow, 2097152);
    assert.equal(row.defaults.maxTokens, 131072);
    assert.equal(row.defaults.imageInput, true);
    assert.equal(row.defaults.reasoningEfforts, false);
    assert.equal(row.effective.forceAdaptiveThinking, false);
    assert.equal(row.capabilityStatus, 'partial');

    const core = profilesFor(state)[ROUTES[plan]].models.find(model => model.id === entry.id);
    assert.equal(core.contextWindow, 2097152);
    assert.equal(core.maxTokens, 131072);
    assert.deepEqual(core.input, ['text', 'image']);
    assert.equal(core.reasoningEfforts, false);
    for (const field of metadata) assert.equal(Object.hasOwn(core, field), false, field);
    const usable = usableModels(catalog, plan)[0];
    for (const field of metadata) assert.equal(Object.hasOwn(usable, field), false, field);
  }
});

test('cached rows reapply observed capabilities over stale top-level fields', () => {
  const state = initialState();
  state.catalogs['default:agent-plan'] = {models: [
    {
      id: 'future-cached-270101', name: 'Future Cached', contextWindow: 32768, maxTokens: 8192,
      input: ['text'], reasoningEfforts: genericLevels, defaultReasoning:'high', canDisableThinking:true, messagesThinkingMode:'enabled', compat:{forceAdaptiveThinking:true},
      observedCapabilities: {contextWindow: 1048576, maxTokens: 65536, input: ['text', 'image']}
    },
    {
      id: 'doubao-seed-evolving', name: 'Doubao Seed Evolving', contextWindow: 32768, maxTokens: 8192,
      input: ['text'], observedCapabilities: {contextWindow: 524288, maxTokens: 65536, input: ['text', 'image']}
    }
  ]};
  const rows = getModelRows(state, 'default', 'agent-plan');
  const cached = rows.find(row => row.id === 'future-cached-270101');
  assert.equal(cached.defaults.contextWindow, 1048576);
  assert.equal(cached.defaults.maxTokens, 65536);
  assert.equal(cached.defaults.imageInput, true);
  assert.equal(cached.defaults.reasoningEfforts, false);
  assert.equal(cached.defaults.defaultReasoning, null);
  assert.equal(cached.canDisableThinking, null);
  assert.equal(cached.messagesThinkingMode, 'server-default');
  assert.equal(cached.effective.forceAdaptiveThinking, false);
  const pinned = rows.find(row => row.id === 'doubao-seed-evolving');
  assert.equal(pinned.defaults.contextWindow, 524288);
  assert.equal(pinned.defaults.maxTokens, 65536);
  assert.equal(pinned.defaults.imageInput, true);
  assert.equal(pinned.defaults.defaultReasoning, 'high');
  const core = profilesFor(state)[ROUTES['agent-plan']].models;
  for (const [id, contextWindow] of [['future-cached-270101', 1048576], ['doubao-seed-evolving', 524288]]) {
    const model = core.find(item => item.id === id);
    assert.equal(model.contextWindow, contextWindow, id);
    assert.equal(model.maxTokens, 65536, id);
    assert.deepEqual(model.input, ['text', 'image'], id);
  }
});

test('upstream capacities override stale pinned numbers while pinned thinking protocol remains', () => {
  const catalog = normalizeCatalog('agent-plan', {plan: 'agent-plan', models: [{
    model_id: 'doubao-seed-evolving', output_name: 'doubao-seed-evolving',
    context_window: 524288, max_completion_tokens: 65536,
    input_modalities: ['text', 'image', 'video'], enabled_thinking: true
  }]});
  const [entry] = catalog.models;
  assert.equal(entry.id, 'doubao-seed-evolving');
  assert.equal(entry.contextWindow, 524288);
  assert.equal(entry.maxTokens, 65536);
  assert.deepEqual(entry.input, ['text', 'image']);
  assert.deepEqual(Object.keys(entry.reasoningEfforts), ['off', 'low', 'medium', 'high']);
  assert.equal(entry.defaultReasoning, 'high');
  assert.equal(entry.messagesThinkingMode, 'enabled');
  assert.equal(entry.canDisableThinking, true);
  assert.equal(entry.capabilityStatus, 'documented');

  const state = initialState();
  state.catalogs['default:agent-plan'] = catalog;
  const row = getModelRows(state, 'default', 'agent-plan').find(item => item.id === entry.id);
  assert.equal(row.defaults.contextWindow, 524288);
  assert.equal(row.defaults.maxTokens, 65536);
  const core = profilesFor(state)[ROUTES['agent-plan']].models.find(model => model.id === entry.id);
  assert.equal(core.contextWindow, 524288);
  assert.equal(core.maxTokens, 65536);
  assert.deepEqual(Object.keys(core.reasoningEfforts), ['off', 'low', 'medium', 'high']);
  for (const field of metadata) assert.equal(Object.hasOwn(core, field), false, field);
});

test('observed capacity output above upstream context is clamped and never breaks the route', () => {
  const catalog = normalizeCatalog('agent-plan', {plan: 'agent-plan', models: [{
    model_id: 'future-small-270101', output_name: 'future-small-270101',
    context_window: 65536, max_completion_tokens: 131072, input_modalities: ['text']
  }]});
  assert.equal(catalog.models[0].contextWindow, 65536);
  assert.equal(catalog.models[0].maxTokens, 65536);
  assert.deepEqual(catalog.models[0].input, ['text']);
  const state = initialState();
  state.catalogs['default:agent-plan'] = catalog;
  const core = profilesFor(state)[ROUTES['agent-plan']].models.find(model => model.id === 'future-small-270101');
  assert.equal(core.contextWindow, 65536);
  assert.equal(core.maxTokens, 65536);
});

test('missing and boolean thinking declarations do not prove effort support', () => {
  const catalog = normalizeCatalog('agent-plan', {plan: 'agent-plan', models: [
    {model_id: 'future-unlabelled-270101', output_name: 'future-unlabelled-270101', context_window: 262144},
    {model_id: 'future-plain-270101', output_name: 'future-plain-270101', context_window: 262144, enabled_thinking: false}
  ]});
  const [generic, plain] = catalog.models;
  assert.equal(generic.reasoningEfforts, false);
  assert.equal(generic.messagesThinkingMode, 'server-default');
  assert.equal(generic.compat.forceAdaptiveThinking, false);
  assert.equal(generic.capabilityStatus, 'partial');
  assert.equal(plain.reasoningEfforts, false);
  assert.equal(plain.messagesThinkingMode, 'server-default');
  assert.equal(plain.canDisableThinking, null);
  assert.equal(plain.compat.forceAdaptiveThinking, false);
  assert.equal(plain.capabilityStatus, 'partial');
  assert.match(plain.capabilityNote, /继承服务端/);
  const state = initialState();
  state.catalogs['default:agent-plan'] = catalog;
  const rows = getModelRows(state, 'default', 'agent-plan');
  assert.equal(rows[0].defaults.reasoningEfforts, false);
  assert.equal(rows[1].defaults.reasoningEfforts, false);
});

test('invalid upstream capability fields fall back without poisoning the catalog', () => {
  const catalog = normalizeCatalog('coding-plan', {plan: 'coding-plan', models: [
    {model_id: 'future-invalid-270101', output_name: 'future-invalid-270101', context_window: '1048576', max_completion_tokens: -1, input_modalities: ['audio'], enabled_thinking: false},
    {model_id: 'future-partial-270101', output_name: 'future-partial-270101', context_window: 1048576, max_completion_tokens: 1.5, input_modalities: 'text/image', enabled_thinking: true},
    {model_id: 'future-duplicates-270101', output_name: 'future-duplicates-270101', context_window: 1048576, max_completion_tokens: 262144, input_modalities: ['image', 'image', 'audio'], enabled_thinking: true}
  ]});
  const [invalid, partial, duplicates] = catalog.models;
  assert.equal(invalid.contextWindow, 32768);
  assert.equal(invalid.maxTokens, 8192);
  assert.deepEqual(invalid.input, ['text']);
  assert.equal(invalid.reasoningEfforts, false);
  assert.equal(invalid.capabilityStatus, 'unknown');
  assert.equal(invalid.observedCapabilities, undefined);
  assert.equal(partial.contextWindow, 1048576);
  assert.equal(partial.maxTokens, 8192);
  assert.deepEqual(partial.input, ['text']);
  assert.equal(partial.reasoningEfforts, false);
  assert.equal(partial.capabilityStatus, 'partial');
  assert.deepEqual(partial.observedCapabilities, {contextWindow: 1048576});
  assert.deepEqual(duplicates.input, ['image']);
  assert.deepEqual(duplicates.observedCapabilities, {contextWindow: 1048576, maxTokens: 262144, input: ['image']});
});

test('control route ignores raw capacities and keeps its conservative pinned contract', () => {
  const catalog = normalizeCatalog('agent-plan', {plan: 'agent-plan', models: [{
    model_id: 'auto', output_name: 'ark-code-latest', context_window: 2097152, max_completion_tokens: 262144,
    input_modalities: ['text', 'image'], enabled_thinking: true
  }]});
  const [entry] = catalog.models;
  assert.equal(entry.id, 'ark-code-latest');
  assert.equal(entry.contextWindow, 256000);
  assert.equal(entry.maxTokens, 32000);
  assert.deepEqual(entry.input, ['text']);
  assert.equal(entry.reasoningEfforts, false);
  assert.equal(entry.observedCapabilities, undefined);
});


test('shrunk Kimi catalog constrains output ceiling on refresh/cache while preserving explicit overrides', () => {
  const id = 'kimi-k3-1-pro-261024', plan = 'agent-plan', key = `default:${plan}`;
  const state = initialState();
  const catalog = normalizeCatalog(plan, {plan, models: [{model_id:id, context_window:65536, max_completion_tokens:32768, input_modalities:['text','image']}]});
  assert.equal(catalog.models[0].maxTokensCeiling, 65536);
  const persisted = JSON.parse(JSON.stringify(catalog));
  persisted.models[0].maxTokensCeiling = 1048576;
  persisted.models[0].contextWindow = 1048576;
  state.catalogs[key] = persisted;
  state.modelSettings[key] = {[id]:{maxTokens:131072, temperature:0.2}};
  const row = getModelRows(state,'default',plan)[0];
  assert.equal(row.defaults.maxTokensCeiling,65536);
  assert.equal(row.defaults.contextWindow,65536);
  assert.equal(row.settings.maxTokens,131072);
  assert.equal(row.effective.maxTokens,65536);
  assert.match(row.settingsWarning,/131072/);
  assert.equal(profilesFor(state)[ROUTES[plan]].models[0].maxTokens,65536);
  state.modelSettings[key][id].maxTokens = 32768;
  assert.equal(getModelRows(state,'default',plan)[0].effective.maxTokens,32768);
  assert.equal(getModelRows(state,'default',plan)[0].effective.temperature,0.2);
});
