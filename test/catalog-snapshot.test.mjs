// Source-audited fixed model limits, not live API or inference tests.
import test from 'node:test';
import assert from 'node:assert/strict';
import { snapshot, normalizeCatalog, getModelRows, usableModels, profilesFor, resolveConsumption } from '../src/catalog.mjs';
import { initialState, ROUTES } from '../src/state.mjs';
const current = [
  ['auto','auto','auto'],
  ['doubao-seed-evolving-latest-version','doubao-seed-evolving','doubao-seed-evolving'],
  ['doubao-seed-2-1-pro-260915','doubao-seed-2-1-pro-260915','doubao-seed-2-1-pro'],
  ['doubao-seed-2-1-lite-260915','doubao-seed-2-1-lite-260915','doubao-seed-2-1-lite'],
  ['doubao-seed-2-0-mini-260428','doubao-seed-2-0-mini-260428','doubao-seed-2-0-mini'],
  ['kimi-k3-1-pro-261001','kimi-k3-1-pro-261024','kimi-k3.1-pro'],
  ['kimi-k2-8-260901','kimi-k2-8-preview','kimi-k2-8-preview'],
  ['deepseek-v4-1-flash-261017','deepseek-v4-1-flash-261017','deepseek-v4-1-flash'],
  ['deepseek-v4-1-flash-economy-261017','deepseek-v4-1-flash-economy-261017','deepseek-v4-1-flash-economy'],
  ['glm-5-3-flash-260901','glm-5-3-flash-260828','glm-5-3-flash'],
  ['glm-5-3-260801','glm-5.3','glm-5.3'],
  ['deepseek-v4-pro-ga-260801','deepseek-v4-pro-ga-260813','deepseek-v4-pro'],
  ['deepseek-v4-flash-260801','deepseek-v4-flash-ga-260731','deepseek-v4-flash'],
  ['kimi-k2-7-code-260601','kimi-k2.7-code','kimi-k2.7-code']
];
function catalog(plan) {
  const index = plan === 'agent-plan' ? 1 : 2;
  return normalizeCatalog(plan, { plan, models: current.map(row => ({ model_id: row[0], output_name: row[index] })) });
}
test('all current fixed models use pinned parameters rather than the 32K/8K unknown fallback', () => {
  for (const plan of ['agent-plan','coding-plan']) {
    const value = catalog(plan);
    assert.equal(value.models.length,14);
    for (const model of value.models) {
      if (model.id === 'ark-code-latest') {
        // 控制台路由保留保守容量，但仍必须走固化的动态路由条目。
        assert.equal(model.capabilityUnverified,true);
        assert.equal(model.capabilityStatus,'dynamic');
        assert.equal(model.contextWindow,256000);
        assert.equal(model.maxTokens,32000);
        continue;
      }
      assert.ok(model.contextWindow > 32768,model.id);
      assert.ok(model.maxTokens > 8192,model.id);
      assert.equal(model.aliases,undefined);
    }
  }
});
test('upstream auto entry routes through ark-code-latest because auto is rejected as a model name', () => {
  // 上游清算 lists auto，但服务端以 UnsupportedModel 拒绝把 auto 当模型名；
  // 官方接入文档要求改用 ark-code-latest 由控制台选择目标模型。
  for (const plan of ['agent-plan','coding-plan']) {
    const refreshed = normalizeCatalog(plan, { plan, models: [{ model_id: 'auto', model_name: 'auto', output_name: 'auto' }] });
    assert.deepEqual(refreshed.models.map(model => model.id), ['ark-code-latest']);
    assert.equal(refreshed.models[0].name, 'Auto（智能调度）');
    assert.equal(refreshed.models[0].capabilityStatus, 'dynamic');
    assert.equal(refreshed.models[0].contextWindow, 256000);
    assert.equal(refreshed.models[0].maxTokens, 32000);
    // 旧缓存与旧设置键（auto）继续可用，但不改写用户状态。
    const state = initialState(), key = `default:${plan}`;
    state.catalogs[key] = { models: [{ id: 'auto', name: 'auto', contextWindow: 32768, maxTokens: 8192 }] };
    state.modelSettings[key] = { auto: { enabled: false, maxTokens: 2048 } };
    const before = structuredClone(state);
    const row = getModelRows(state, 'default', plan).find(model => model.id === 'ark-code-latest');
    assert.equal(row.settings.enabled, false);
    assert.equal(row.effective.maxTokens, 2048);
    assert.deepEqual(state, before);
    // 旧键上的启用状态同样影响路由：停用的控制台路由不进入 Core。
    const routed = profilesFor(structuredClone(before))[ROUTES[plan]];
    assert.equal(routed.models.some(model => model.id === 'ark-code-latest'), false);
  }
});
test('a catalog listing both auto and ark-code-latest collapses to one usable route', () => {
  for (const plan of ['agent-plan','coding-plan']) {
    const refreshed = normalizeCatalog(plan, { plan, models: [
      { model_id: 'auto', model_name: 'auto', output_name: 'auto' },
      { model_id: 'ark-code-latest', model_name: 'ark-code-latest', output_name: 'ark-code-latest' }
    ] });
    assert.deepEqual(refreshed.models.map(model => model.id), ['ark-code-latest']);
    for (const [first, second] of [['auto', 'ark-code-latest'], ['ark-code-latest', 'auto']]) {
      assert.throws(() => normalizeCatalog(plan, { plan, models: [first, second, second].map(model_id => ({ model_id })) }), /重复 ID/);
    }
    // 同一个原始 ID 重复出现仍是坏目录，不能被静默吞掉。
    assert.throws(() => normalizeCatalog(plan, { plan, models: [
      { model_id: 'auto', output_name: 'auto' },
      { model_id: 'auto', output_name: 'auto' }
    ] }), /重复 ID/);
  }
});
test('explicit output above the refreshed context is clamped for the call and reported', () => {
  const state = initialState(), key = 'default:coding-plan', id = 'deepseek-v4-1-flash';
  state.modelSettings[key] = { [id]: { maxTokens: 2097152 } };
  const row = getModelRows(state, 'default', 'coding-plan').find(model => model.id === id);
  assert.equal(row.effective.contextWindow, 1048576);
  // 原设置保留，但有效调用收敛到上下文，Core 路由不会因单个模型失效。
  assert.equal(row.settings.maxTokens, 2097152);
  assert.equal(row.effective.maxTokens, 1048576);
  assert.match(row.settingsWarning, /大于目录上下文/);
  const core = profilesFor(state)[ROUTES['coding-plan']].models.find(model => model.id === id);
  assert.equal(core.maxTokens, 1048576);
  // 未显式设置输出时仍按新上下文收敛，不产生提示。
  state.modelSettings[key] = {};
  const defaults = getModelRows(state, 'default', 'coding-plan').find(model => model.id === id);
  assert.equal(defaults.effective.maxTokens, 393216);
  assert.equal(defaults.settingsWarning, undefined);
});
test('friendly display names cover snapshot, live aliases, old code-name caches and Core while IDs stay stable', () => {
  for (const plan of ['agent-plan','coding-plan']) {
    for (const model of snapshot[plan].models) { assert.notEqual(model.name,model.id);assert.ok(/[\s\u3400-\u9fff]/.test(model.name)); }
    const value=catalog(plan);
    assert.equal(value.models.find(model=>model.id==='ark-code-latest').name,'Auto（智能调度）');
    const id=plan==='agent-plan'?'kimi-k3-1-pro-261024':'kimi-k3.1-pro';
    assert.equal(value.models.find(model=>model.id===id).name,'Kimi K3.1 Pro');
    const state=initialState(),key='default:'+plan;
    state.catalogs[key]={models:[{id,name:id,contextWindow:32768,maxTokens:8192}]};
    state.modelSettings[key]={[id]:{maxTokens:2048,temperature:0.2}};
    const before=structuredClone(state),row=getModelRows(state,'default',plan)[0];
    assert.equal(row.id,id);assert.equal(row.name,'Kimi K3.1 Pro');assert.equal(row.effective.maxTokens,2048);
    const core=profilesFor(state)[ROUTES[plan]].models[0];assert.equal(core.id,id);assert.equal(core.name,'Kimi K3.1 Pro');assert.deepEqual(state,before);
    const refreshed=normalizeCatalog(plan,{plan,models:[{model_id:'kimi-k3-1-pro-261001',output_name:id,model_name:id.toUpperCase()}]});
    assert.equal(refreshed.models[0].id,id);assert.equal(refreshed.models[0].name,'Kimi K3.1 Pro');
    assert.equal(normalizeCatalog(plan,{plan,models:[{model_id:id,model_name:'My readable Kimi label'}]}).models[0].name,'My readable Kimi label');
    assert.equal(normalizeCatalog(plan,{plan,models:[{model_id:id,model_name:'FastKimi'}]}).models[0].name,'FastKimi');
  }
});

test('vendor-registered exact integers are preserved, including mixed units', () => {
  for (const plan of ['agent-plan','coding-plan']) {
    const rows = catalog(plan).models;
    const find = value => rows.find(model => model.id===value || model.id.startsWith(value));
    assert.equal(find('doubao-seed-2-0-mini').contextWindow,262144);
    assert.equal(find('doubao-seed-2-0-mini').maxTokens,131072);
    assert.equal(find('doubao-seed-2-1-pro').maxTokens,262144);
    assert.equal(find('doubao-seed-evolving').maxTokens,262144);
    assert.equal(find('deepseek-v4-1-flash-economy').contextWindow,1048576);
    assert.equal(find('deepseek-v4-1-flash-economy').maxTokens,393216);
    assert.equal(find('deepseek-v4-1-flash-economy').maxReasoningTokenLength,131072);
    assert.equal(find('deepseek-v4-pro').maxTokens,393216);
    assert.equal(find('deepseek-v4-pro').maxReasoningTokenLength,131072);
    assert.equal(find('deepseek-v4-flash').maxReasoningTokenLength,131072);
    assert.equal(find('kimi-k2-8-preview').maxTokens,131072);
    const k31=plan==='agent-plan'?find('kimi-k3-1-pro'):rows.find(model=>model.id==='kimi-k3.1-pro');
    assert.equal(k31.contextWindow,1048576);
    assert.equal(k31.maxTokens,131072);
    assert.equal(k31.maxTokensCeiling,1048576);
    assert.equal(find('glm-5.3').maxTokens,131072);
    assert.equal(find('kimi-k2.7-code').contextWindow,262144);
    assert.equal(find('kimi-k2.7-code').maxTokens,32768);
  }
});
test('text-only V4 is not upgraded to V4.1 vision', () => {
  for (const plan of ['agent-plan','coding-plan']) {
    const rows=catalog(plan).models;
    assert.deepEqual(rows.find(model=>model.id.startsWith('deepseek-v4-pro')).input,['text']);
    assert.deepEqual(rows.find(model=>model.id.startsWith('deepseek-v4-1-flash')).input,['text','image']);
  }
});
test('explicit aliases retain server output IDs and do not guess other version capabilities', () => {
  const result=normalizeCatalog('agent-plan',{plan:'agent-plan',models:[{model_id:'kimi-k3-1-pro-261001',output_name:'kimi-k3-1-pro-261024'},{model_id:'deepseek-v4-1-flash-991231',output_name:'deepseek-v4-1-flash-991231'}]});
  assert.equal(result.models[0].id,'kimi-k3-1-pro-261024');assert.equal(result.models[0].contextWindow,1048576);
  assert.equal(result.models[1].contextWindow,32768);assert.equal(result.models[1].capabilityUnverified,true);
});
test('old 32K cached metadata reconciles in memory without changing user settings, identity or model IDs', () => {
  const state=initialState(),key='default:coding-plan',id='kimi-k3.1-pro';
  state.catalogs[key]={source:'arkcli',updatedAt:'2026-10-01T00:00:00Z',models:[{id,name:'Official Kimi',contextWindow:32768,maxTokens:8192,input:['text'],reasoningEfforts:false,compat:{forceAdaptiveThinking:false},capabilityUnverified:true}]};
  state.modelSettings[key]={[id]:{enabled:false,contextWindow:50000,maxTokens:2048,temperature:0.2}};
  const before=structuredClone(state),row=getModelRows(state,'default','coding-plan')[0];
  assert.equal(row.id,id);assert.equal(row.name,'Official Kimi');assert.equal(row.defaults.contextWindow,1048576);assert.equal(row.defaults.maxTokens,131072);
  assert.equal(row.effective.contextWindow,50000);assert.equal(row.effective.maxTokens,2048);assert.equal(row.settings.enabled,false);assert.deepEqual(state,before);
  const model=usableModels(state.catalogs[key],'coding-plan')[0];assert.deepEqual(model.input,['text','image']);assert.equal(model.aliases,undefined);assert.equal(model.capabilityUnverified,undefined);
});
test('updated default output cannot exceed an explicit smaller context, but explicit output is preserved', () => {
  const state=initialState(),key='default:agent-plan',id='deepseek-v4-1-flash-261017';
  state.modelSettings[key]={[id]:{contextWindow:50000}};
  let row=getModelRows(state,'default','agent-plan').find(model=>model.id===id);
  assert.equal(row.defaults.maxTokens,393216);assert.equal(row.effective.maxTokens,50000);
  state.modelSettings[key][id].maxTokens=4096;
  row=getModelRows(state,'default','agent-plan').find(model=>model.id===id);assert.equal(row.effective.maxTokens,4096);
});
test('refreshed input and token capacities reach Core without metadata-only aliases', () => {
  const state=initialState();state.catalogs['default:agent-plan']=catalog('agent-plan');
  const models=profilesFor(state)[ROUTES['agent-plan']].models;
  const kimi=models.find(model=>model.id==='kimi-k3-1-pro-261024');assert.equal(kimi.contextWindow,1048576);assert.deepEqual(kimi.input,['text','image']);
  for (const model of models) { assert.equal(model.aliases,undefined);assert.equal(model.capabilityUnverified,undefined); }
});
test('snapshot aliases are unique and partial capability notes do not erase documented effort maps', () => {
  for (const plan of ['agent-plan','coding-plan']) {
    const seen=new Set();for(const model of snapshot[plan].models)for(const id of [model.id,...model.aliases]){assert.equal(seen.has(id),false,id);seen.add(id);}
    const kimi=snapshot[plan].models.find(row=>row.id==='kimi-k2.7-code');assert.equal(kimi.reasoningEfforts,false);assert.equal(kimi.capabilityStatus,'partial');assert.match(kimi.capabilityNote,plan==='coding-plan'?/思考能力已确认/:/尚未单独确认/);
    assert.deepEqual(Object.keys(snapshot[plan].models.find(model=>model.id==='glm-5.3').reasoningEfforts),['low','high','max']);
  }
});

test('GLM 5.4 is pinned on both plans from their own live listings', () => {
  // 真实 ArkCli 清单（2026-11-26）：两套套餐都返回 output_name glm-5-4-261123；
  // agent-plan 的上游 model_id 是 glm-5-4-261101，coding-plan 与 output_name 相同。
  const agent = snapshot['agent-plan'].models.find(model => model.id === 'glm-5-4-261123');
  const coding = snapshot['coding-plan'].models.find(model => model.id === 'glm-5-4-261123');
  assert.ok(agent);
  assert.ok(coding);
  for (const entry of [agent, coding]) {
    assert.equal(entry.name, 'GLM 5.4');
    assert.equal(entry.contextWindow, 1048576);
    assert.equal(entry.maxTokens, 131072);
    assert.deepEqual(entry.input, ['text', 'image']);
    assert.deepEqual(entry.reasoningEfforts, {low: 'low', high: 'high', max: 'max'});
    assert.equal(entry.canDisableThinking, false);
    assert.equal(entry.capabilityStatus, 'partial');
    assert.match(entry.capabilityNote, /推导/);
    assert.ok(entry.aliases.includes('glm-5.4'));
  }
  // 上游 model_id 只存在于 agent-plan，别名必须按套餐各自声明。
  assert.ok(agent.aliases.includes('glm-5-4-261101'));
  assert.equal(coding.aliases.includes('glm-5-4-261101'), false);

  // 上游 output_name 尚未固化时，靠 model_id 别名兜底命中同一条配置（catalog 的第二查找分支）。
  const state = initialState();
  const byModelId = normalizeCatalog('agent-plan', {plan: 'agent-plan', models: [{model_id: 'glm-5-4-261101', output_name: 'glm-5-4-270101'}]});
  assert.equal(byModelId.models[0].id, 'glm-5-4-270101');
  assert.equal(byModelId.models[0].maxTokens, 131072);
  assert.equal(byModelId.models[0].contextWindow, 1048576);
  assert.deepEqual(byModelId.models[0].input, ['text', 'image']);
  // 对照：同族但未声明的名字不得继承 5.4 的能力。
  const unknown = normalizeCatalog('agent-plan', {plan: 'agent-plan', models: [{model_id: 'glm-5-4-991231', output_name: 'glm-5-4-991231'}]});
  assert.equal(unknown.models[0].maxTokens, 8192);
  assert.equal(unknown.models[0].capabilityUnverified, true);
  const row = getModelRows(state, 'default', 'agent-plan').find(model => model.id === 'glm-5-4-261123');
  assert.equal(row.effective.contextWindow, 1048576);
  assert.equal(row.consumption.regularMultiplier, 4.5);
});

test('GLM 5.4 launch discount resolves inside its documented window only', () => {
  const inside = Date.parse('2026-11-24T12:00:00+08:00');
  const before = Date.parse('2026-11-22T23:59:59+08:00');
  // 官方活动页已把 8 折活动延期至 2027-01-31（2026-12-09 核验）。
  const after = Date.parse('2027-02-01T00:00:00+08:00');
  assert.deepEqual(resolveConsumption('agent-plan', 'glm-5-4-261123', inside), {
    plan: 'agent-plan', multiplier: 3.6, regularMultiplier: 4.5, discounted: true, discountEndsAt: '2027-01-31T23:59:59+08:00'
  });
  for (const at of [before, after]) {
    assert.equal(resolveConsumption('agent-plan', 'glm-5-4-261123', at).multiplier, 4.5);
    assert.equal(resolveConsumption('agent-plan', 'glm-5-4-261123', at).discounted, false);
  }
  // 别名与上游 model_id 都能解析到同一条倍率。
  assert.equal(resolveConsumption('agent-plan', 'glm-5-4-261101', inside).multiplier, 3.6);
});

test('consumption badges resolve aliases and active discounts without entering Core configuration', () => {
  const now = Date.parse('2026-12-09T12:00:00+08:00');
  for (const plan of ['agent-plan', 'coding-plan']) {
    const id = plan === 'agent-plan' ? 'deepseek-v4-1-flash-261017' : 'deepseek-v4-1-flash';
    assert.deepEqual(resolveConsumption(plan, id, now), {
      plan, multiplier: 0.75, regularMultiplier: 2.5, discounted: true, discountEndsAt: '2027-01-31T23:59:59+08:00'
    });
    const state = initialState();
    const row = getModelRows(state, 'default', plan).find(model => model.id === id);
    assert.equal(row.consumption.regularMultiplier, 2.5);
    const core = profilesFor(state)[ROUTES[plan]].models.find(model => model.id === id);
    assert.equal(Object.hasOwn(core, 'consumption'), false);
    for (const model of snapshot[plan].models) {
      if (model.id === 'ark-code-latest') assert.equal(resolveConsumption(plan, model.id, now), null);
      else assert.ok(resolveConsumption(plan, model.id, now)?.multiplier > 0, `${plan}:${model.id}`);
    }
    assert.equal(resolveConsumption(plan, 'auto', now), null);
    assert.equal(resolveConsumption(plan, 'unknown-future-model', now), null);
  }
});

test('consumption discounts apply only inside their explicit time windows', () => {
  const id = 'deepseek-v4-1-flash-261017';
  // 2026-11-25 起优惠升级为 0.75，活动至 2027-01-31（官方活动页 2026-12-09 核验）。
  assert.equal(resolveConsumption('agent-plan', id, Date.parse('2026-11-24T23:59:59+08:00')).multiplier, 2.5);
  assert.equal(resolveConsumption('agent-plan', id, Date.parse('2026-12-09T12:00:00+08:00')).multiplier, 0.75);
  const expired = resolveConsumption('agent-plan', id, Date.parse('2027-02-01T00:00:00+08:00'));
  assert.equal(expired.multiplier, 2.5);
  assert.equal(expired.discounted, false);
  assert.equal(expired.discountEndsAt, undefined);
  // kimi-k3 已按 2026-12-09 真实清单从快照与倍率表移除；旧缓存名字不再挂徽标。
  assert.equal(resolveConsumption('agent-plan', 'kimi-k3', Date.parse('2026-12-09T12:00:00+08:00')), null);
});

test('MiniMax M4 is pinned on agent-plan from the live listing with vendor thinking levels', () => {
  // 真实 ArkCli 清单（2026-12-09）：output_name minimax-m4，model_id minimax-m4-261201，
  // 注册 1048576/262144，text+image；思考按 MiniMax 官方目录 forced_on 五档。
  const entry = snapshot['agent-plan'].models.find(model => model.id === 'minimax-m4');
  assert.ok(entry);
  assert.equal(entry.name, 'MiniMax M4');
  assert.equal(entry.contextWindow, 1048576);
  assert.equal(entry.maxTokens, 262144);
  assert.deepEqual(entry.input, ['text', 'image']);
  assert.deepEqual(entry.reasoningEfforts, {low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'max'});
  assert.equal(entry.canDisableThinking, false);
  assert.equal(entry.defaultReasoning, null);
  assert.equal(entry.capabilityStatus, 'partial');
  assert.ok(entry.aliases.includes('minimax-m4-261201'));
  const refreshed = normalizeCatalog('agent-plan', {plan: 'agent-plan', models: [
    {model_id: 'minimax-m4-261201', output_name: 'minimax-m4', model_name: 'minimax-m4'}
  ]});
  assert.equal(refreshed.models[0].id, 'minimax-m4');
  assert.equal(refreshed.models[0].name, 'MiniMax M4');
  assert.equal(refreshed.models[0].contextWindow, 1048576);
  assert.equal(refreshed.models[0].maxTokens, 262144);
  // 上游 model_id 直接作 output_name 时经声明别名命中同一条配置。
  const byAlias = normalizeCatalog('agent-plan', {plan: 'agent-plan', models: [
    {model_id: 'minimax-m4-261201', output_name: 'minimax-m4-261201'}
  ]});
  assert.equal(byAlias.models[0].maxTokens, 262144);
  // 未来精确版本经声明前缀兜底，而不是落到 32K/8K。
  const future = normalizeCatalog('agent-plan', {plan: 'agent-plan', models: [
    {model_id: 'minimax-m4-270101', output_name: 'minimax-m4-270101'}
  ]});
  assert.equal(future.models[0].contextWindow, 1048576);
  assert.equal(future.models[0].capabilityStatus, 'partial');
  const now = Date.parse('2026-12-09T12:00:00+08:00');
  assert.deepEqual(resolveConsumption('agent-plan', 'minimax-m4', now), {
    plan: 'agent-plan', multiplier: 1.6, regularMultiplier: 2, discounted: true, discountEndsAt: '2026-12-21T23:59:59+08:00'
  });
  assert.equal(resolveConsumption('agent-plan', 'minimax-m4', Date.parse('2026-12-22T00:00:00+08:00')).multiplier, 2);
  assert.equal(resolveConsumption('agent-plan', 'minimax-m4', Date.parse('2026-12-07T23:59:59+08:00')).multiplier, 2);
});

test('coding-plan prefix fallback pins future MiniMax M4 versions without listing them early', () => {
  // Coding Plan 尚未上架 M4（2026-12-09 真实清单）；兜底表不进本地回退清单。
  assert.equal(snapshot['coding-plan'].models.some(model => model.id === 'minimax-m4'), false);
  const state = initialState();
  const rows = getModelRows(state, 'default', 'coding-plan');
  assert.equal(rows.some(row => row.id === 'minimax-m4'), false);
  assert.ok(snapshot['coding-plan'].prefixModels.some(model => model.id === 'minimax-m4'));
  // 未来后缀未定的精确版本经声明前缀命中固化参数。
  for (const id of ['minimax-m4', 'minimax-m4-261215', 'minimax-m4-270101']) {
    const refreshed = normalizeCatalog('coding-plan', {plan: 'coding-plan', models: [{model_id: id, output_name: id}]});
    assert.equal(refreshed.models[0].contextWindow, 1048576, id);
    assert.equal(refreshed.models[0].maxTokens, 262144, id);
    assert.deepEqual(refreshed.models[0].input, ['text', 'image'], id);
    assert.equal(refreshed.models[0].name, 'MiniMax M4', id);
    assert.equal(refreshed.models[0].capabilityStatus, 'partial', id);
    assert.match(refreshed.models[0].capabilityNote, /尚未上架/, id);
  }
  // 前缀只匹配「前缀本身」或「前缀-」开头；相邻名字不得继承能力。
  for (const id of ['minimax-m40', 'minimax-m4x', 'minimax-m4.1']) {
    const refreshed = normalizeCatalog('coding-plan', {plan: 'coding-plan', models: [{model_id: id, output_name: id}]});
    assert.equal(refreshed.models[0].contextWindow, 32768, id);
    assert.equal(refreshed.models[0].capabilityUnverified, true, id);
  }
  // 兜底命中的模型同样解析倍率（经固化 ID 候选），且 idPrefixes 不进入 Core。
  const cached = {models: [{id: 'minimax-m4-261215', name: 'minimax-m4-261215', contextWindow: 32768, maxTokens: 8192}]};
  const withCache = initialState();
  withCache.catalogs['default:coding-plan'] = cached;
  const row = getModelRows(withCache, 'default', 'coding-plan').find(model => model.id === 'minimax-m4-261215');
  assert.equal(row.defaults.contextWindow, 1048576);
  assert.equal(row.consumption.regularMultiplier, 2);
  const core = profilesFor(withCache)[ROUTES['coding-plan']].models.find(model => model.id === 'minimax-m4-261215');
  assert.equal(core.contextWindow, 1048576);
  assert.equal(Object.hasOwn(core, 'idPrefixes'), false);
  assert.equal(Object.hasOwn(profilesFor(withCache)[ROUTES['coding-plan']], 'prefixModels'), false);
});

test('open-ended official discounts stay active without inventing an end date', () => {
  // 官方活动页把 economy 1 与 k2.8 4.8 标为「长期」：endsAt null 只校验开始时间。
  const now = Date.parse('2026-12-09T12:00:00+08:00');
  const economy = resolveConsumption('agent-plan', 'deepseek-v4-1-flash-economy', now);
  assert.deepEqual(economy, {plan: 'agent-plan', multiplier: 1, regularMultiplier: 2, discounted: true});
  const far = Date.parse('2027-06-01T00:00:00+08:00');
  assert.equal(resolveConsumption('agent-plan', 'deepseek-v4-1-flash-economy', far).multiplier, 1);
  assert.equal(resolveConsumption('coding-plan', 'kimi-k2-8-preview', far).multiplier, 4.8);
  assert.equal(resolveConsumption('agent-plan', 'deepseek-v4-1-flash-economy', Date.parse('2026-10-19T23:59:59+08:00')).multiplier, 2);
});

test('1214 exact Plan alias and platform ID restore catalog capabilities without rewriting IDs', () => {
  const alias = 'deepseek-v4.1-flash-1214';
  const version = 'deepseek-v4-1-flash-261214';
  const unknown = 'deepseek-v4.1-flash-1214-future';
  for (const plan of ['agent-plan', 'coding-plan']) {
    const { models: [named, byVersion, future] } = normalizeCatalog(plan, { plan, models: [
      { model_id: version, output_name: alias }, { model_id: version }, { model_id: unknown }
    ] });
    for (const [row, id] of [[named, alias], [byVersion, version]]) {
      assert.equal(row.id, id);
      assert.equal(row.name, 'DeepSeek V4.1 Flash 1214');
      assert.equal(row.contextWindow, 1048576);
      assert.equal(row.maxTokens, 393216);
      assert.equal(row.capabilityStatus, 'documented');
      assert.deepEqual(row.input, ['text', 'image']);
      assert.deepEqual(row.reasoningEfforts, { off: null, low: 'low', high: 'high', max: 'max' });
      assert.equal(row.messagesThinkingMode, 'adaptive');
      assert.equal(resolveConsumption(plan, id, Date.parse('2026-12-14T23:59:59+08:00')).multiplier, 2.5);
      assert.equal(resolveConsumption(plan, id, Date.parse('2026-12-15T00:00:00+08:00')).multiplier, 0.75);
      assert.equal(resolveConsumption(plan, id, Date.parse('2027-02-01T00:00:00+08:00')).multiplier, 2.5);
    }
    assert.equal(future.contextWindow, 32768);
    assert.equal(future.maxTokens, 8192);
    assert.equal(resolveConsumption(plan, unknown), null);
    assert.equal(catalog(plan).models.find(m => m.name === 'DeepSeek V4.1 Flash').maxTokens, 393216);

    const state = initialState(), key = 'default:' + plan;
    assert.equal(profilesFor(state)[ROUTES[plan]].models.some(m => m.id === alias), false);
    state.catalogs[key] = { models: [{ id: alias, name: alias, contextWindow: 32768, maxTokens: 8192, input: ['text'] }] };
    state.modelSettings[key] = { [alias]: { maxTokens: 2048 } };
    const before = structuredClone(state);
    const row = getModelRows(state, 'default', plan)[0];
    assert.equal(row.defaults.contextWindow, 1048576);
    assert.equal(row.defaults.maxTokens, 393216);
    assert.equal(row.effective.maxTokens, 2048);
    const core = profilesFor(state)[ROUTES[plan]].models[0];
    assert.equal(core.id, alias);
    assert.equal(core.contextWindow, 1048576);
    assert.equal(core.maxTokens, 2048);
    assert.deepEqual(core.input, ['text', 'image']);
    assert.deepEqual(state, before);
  }
});
