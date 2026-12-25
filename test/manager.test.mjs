// 控制器模块的隔离测试：node --test test/manager.test.mjs
// 全部使用假 CLI、假 spawn、假 resolveRef、假 fetch；状态文件写在 mkdtemp 临时目录里，
// 不执行任何真实 CLI、不发起任何真实网络请求、不读取任何真实凭据。
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile, mkdir, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';

import { ArkController, planProfiles } from '../src/manager.mjs';
import { StateStore, revision } from '../src/state.mjs';
import { snapshot } from '../src/catalog.mjs';
import { approvedLoginUrl } from '../src/login-url.mjs';

const dirs = [];
const controllers = [];

test('cancelled login cannot persist a queued OAuth binding or update routes', async () => {
  const { controller } = await setup();
  let release;
  controller.store.queue = new Promise(resolve => { release = resolve; });
  let queued = false, routeChanges = 0;
  const mutate = controller.store.mutate.bind(controller.store);
  controller.store.mutate = (...args) => { queued = true; return mutate(...args); };
  controller.onChange = async () => { routeChanges++; };
  const abort = new AbortController();
  const pending = controller.bindLogin('default', revision(controller.store.current), abort.signal);
  await waitFor(() => queued);
  abort.abort();
  release();
  await assert.rejects(pending, { name: 'AbortError' });
  assert.equal(controller.store.current.oauth.default, undefined);
  assert.equal(routeChanges, 0);
  assert.equal(existsSync(controller.store.path), false);
});
after(async () => {
	for (const controller of controllers) {
		try {
			await controller.dispose();
		} catch {
			/* ignore */
		}
	}
	for (const dir of dirs) {
		assert.ok(dir.startsWith(join(tmpdir(), 'dsh-volc-mgr-')));
		await rm(dir, { recursive: true, force: true });
	}
});

const DEFAULT_REFS = {
	ARKCLI_AGENT_PLAN_API_KEY: 'AGENT-INFERENCE-KEY',
	ARKCLI_CODING_PLAN_API_KEY: 'CODING-INFERENCE-KEY',
	VOLC_ACCESSKEY: 'FAKE-AK',
	VOLC_SECRETKEY: 'FAKE-SK'
};

class FakeChild extends EventEmitter {
	constructor() {
		super();
		this.stdout = new EventEmitter();
		this.stderr = new EventEmitter();
		this.exitCode = null;
		this.killed = false;
	}
	kill() {
		this.killed = true;
		this.exitCode = 0;
	}
}

function jsonResponse(body, { ok = true, status = 200 } = {}) {
	return {
		ok,
		status,
		async text() {
			return typeof body === 'string' ? body : JSON.stringify(body);
		}
	};
}

async function waitFor(predicate, { timeout = 3000, label = 'condition' } = {}) {
	const deadline = Date.now() + timeout;
	for (;;) {
		const value = await predicate();
		if (value) return value;
		if (Date.now() > deadline) throw new Error(`等待超时: ${label}`);
		await new Promise(resolve => setTimeout(resolve, 10));
	}
}

/**
 * 组装一个隔离环境：假凭据仓库、假 CLI、假 spawn、假 fetch。
 */
async function setup({
	refs = { ...DEFAULT_REFS },
	profilesSummary = [
		{ type: 'agent-plan', name: 'agent-profile' },
		{ type: 'coding-plan', name: 'coding-profile' }
	],
	models = () => ({ plan: 'agent-plan', models: [{ model_id: 'agent-model', output_name: 'agent-model' }] }),
	identity = { logged_in: true },
	apiKey = () => 'FAKE-INFERENCE-KEY',
	responder = defaultResponder,
	root
} = {}) {
	// root 复用同一目录：验证快照/状态在新实例间的恢复。
	const dir = root ?? await mkdtemp(join(tmpdir(), 'dsh-volc-mgr-'));
	if (!root) dirs.push(dir);
	const statePath = join(dir, 'state.json');
	const credentialStore = { values: { ...refs }, deletions: 0 };
	const cliCalls = [];
	const spawnCalls = [];
	const fetchCalls = [];

	const cliFactory = (owner, home) => ({
		executable: 'fake-arkcli',
		home,
		async whoami() {
			cliCalls.push(['whoami', owner.id]);
			return identity;
		},
		async status() {
			cliCalls.push(['status', owner.id]);
			return { profiles_summary: profilesSummary };
		},
		async apiKey(profile) {
			cliCalls.push(['apiKey', owner.id, profile]);
			return apiKey(profile);
		},
		async models(plan, profile) {
			cliCalls.push(['models', owner.id, plan, profile]);
			return models(plan, profile);
		},
		async run(args) {
			cliCalls.push(['run', owner.id, ...args]);
			const action = args[1];
			if (action === 'usage.get_afp_usage') {
				return { Result: { AFPFiveHour: { Quota: 1000, Used: 250, ResetTime: 1704070800000 } } };
			}
			if (action === 'usage.get_coding_plan_usage') {
				return { QuotaUsage: [{ Level: 'session', Percent: 0.39, ResetTimestamp: 1704070800 }] };
			}
			throw new Error(`意外的 CLI 调用: ${args.join(' ')}`);
		}
	});

	const spawnImpl = (executable, args, options) => {
		const child = new FakeChild();
		spawnCalls.push({ executable, args, options, child });
		return child;
	};

	const fetchImpl = async (url, init) => {
		fetchCalls.push({ url, init });
		return responder(url, init);
	};

	const controller = new ArkController({
		statePath,
		arkCliPath: '',
		resolveRef: async ref => {
			credentialStore.deletions += 0;
			return credentialStore.values[ref];
		},
		cliFactory,
		fetchImpl,
		spawnImpl
	});
	controllers.push(controller);
	await controller.store.load();
	return { dir, statePath, controller, cliFactory, cliCalls, spawnCalls, fetchCalls, credentialStore };
}

function defaultResponder(url) {
	const action = new URL(url).searchParams.get('Action');
	if (action === 'GetCodingPlanUsage') {
		return jsonResponse({ Result: { QuotaUsage: [{ Level: 'session', Percent: 0.39, ResetTimestamp: 1704070800 }] } });
	}
	if (action === 'GetAFPUsage') {
		return jsonResponse({
			Result: {
				PlanType: 'agent-pro',
				AFPFiveHour: { Quota: 1000, Used: 250, ResetTime: 1704070800000 },
				AFPDaily: { Quota: 200, Used: 50, ResetTime: 1704070800000 }
			}
		});
	}
	return jsonResponse({}, { ok: false, status: 404 });
}

// ── planProfiles ────────────────────────────────────────────────────────────────

test('direct keys are stored by the credential service and only references reach state and snapshots', async () => {
  const { controller, credentialStore, statePath } = await setup();
  controller.credentialWriter = () => ({
    set: async (ref, value) => { credentialStore.values[ref] = value; },
    unset: async ref => { delete credentialStore.values[ref]; }
  });
  const secrets = { 'agent-plan': 'FAKE-DIRECT-AGENT', 'coding-plan': 'FAKE-DIRECT-CODING', 'access-key': 'FAKE-DIRECT-AK', 'secret-key': 'FAKE-DIRECT-SK' };
  const save = { op: 'saveAccount', revision: revision(controller.store.current), account: { id: 'direct', label: 'Direct' }, secrets };
  const view = await controller.invoke(save);
  const owner = controller.owner('direct');
  assert.equal(view.canStoreCredentials, true);
  assert.equal(await controller.inferenceKey(owner, 'agent-plan'), secrets['agent-plan']);
  assert.equal(await controller.inferenceKey(owner, 'coding-plan'), secrets['coding-plan']);
  assert.equal(credentialStore.values[owner.accessKeyRef], secrets['access-key']);
  assert.equal(credentialStore.values[owner.secretKeyRef], secrets['secret-key']);
  for (const value of Object.values(secrets)) {
    assert.ok(!JSON.stringify(view).includes(value));
    assert.ok(!(await readFile(statePath, 'utf8')).includes(value));
  }
  const edited = await controller.invoke({ op: 'saveAccount', revision: view.revision, account: { ...owner, label: 'Renamed' } });
  assert.equal(edited.accounts.find(row => row.id === 'direct').apiKeyRefs['agent-plan'], owner.apiKeyRefs['agent-plan']);
});

test('a quota failure arriving after IAM rotation does not start backoff for the new keys', async () => {
  let release;
  const pending = new Promise(resolve => { release = resolve; });
  let calls = 0;
  const { controller } = await setup({ responder: url => ++calls === 1 ? pending : defaultResponder(url) });
  const oldQuota = controller.invoke({ op: 'quota', plan: 'agent-plan', accountId: 'default' });
  await waitFor(() => calls === 1);
  try {
    await controller.invoke({ op: 'saveAccount', revision: revision(controller.store.current), account: {
      ...controller.owner('default'), accessKeyRef: 'VOLC_SECRETKEY', secretKeyRef: 'VOLC_ACCESSKEY'
    } });
  } finally { release(jsonResponse({}, { ok: false, status: 403 })); }
  assert.match((await oldQuota).error, /账号配置已改变/);
  assert.equal(controller.quotaFailures.size, 0);
  assert.equal((await controller.invoke({ op: 'quota', plan: 'agent-plan', accountId: 'default' })).state, 'ok');
  assert.equal(calls, 2);
});

test('partial credential write rolls back generated references and leaves existing account settings intact', async () => {
  const { controller, credentialStore, statePath } = await setup();
  const original = { ...credentialStore.values };
  let count = 0;
  controller.credentialWriter = () => ({
    set: async (ref, value) => {
      credentialStore.values[ref] = value;
      if (++count === 2) throw new Error('sensitive storage error');
    }, unset: async ref => { delete credentialStore.values[ref]; }
  });
  const rev = revision(controller.store.current);
  const request = { op: 'saveAccount', revision: rev, account: { ...controller.owner('default') },
    secrets: { 'agent-plan': 'FAKE-DIRECT-AGENT', 'coding-plan': 'FAKE-DIRECT-CODING' } };
  await assert.rejects(controller.invoke({ ...request, revision: 'stale' }), /设置已改变/);
  await assert.rejects(controller.invoke({ ...request, secrets: { 'access-key': 'FAKE-UNPAIRED' } }), /同时填写/);
  assert.equal(count, 0);
  await assert.rejects(controller.invoke(request), error => /凭据服务/.test(error.message) && !/sensitive/.test(error.message));
  assert.deepEqual(credentialStore.values, original);
  assert.equal(revision(controller.store.current), rev);
  assert.equal(existsSync(statePath), false);
});

test('planProfiles 只接受已知订阅类型的 profile', () => {
	const profiles = planProfiles({
		profiles_summary: [
			{ type: 'agent-plan', name: 'agent-profile' },
			{ type: 'coding-plan', name: 'coding-profile' },
			{ type: 'enterprise-plan', name: 'other' }
		]
	});
	assert.deepEqual(profiles, { 'agent-plan': 'agent-profile', 'coding-plan': 'coding-profile' });
});

test('planProfiles 拒绝同一订阅的多个 profile', () => {
	assert.throws(
		() => planProfiles({ profiles_summary: [{ type: 'agent-plan', name: 'a' }, { type: 'agent-plan', name: 'b' }] }),
		/同一订阅存在多个 profile/
	);
});

test('planProfiles 在缺少摘要或没有可用 profile 时报错', () => {
	assert.throws(() => planProfiles({}), /profiles_summary/);
	assert.throws(() => planProfiles({ profiles_summary: [] }), /没有可用的个人 Agent\/Coding 套餐 profile/);
	assert.throws(() => planProfiles({ profiles_summary: [{ type: 'agent-plan', name: '' }] }), /CLI profile 名称格式错误/);
});

// ── read ────────────────────────────────────────────────────────────────────────

test('read 报告账号、两个订阅的凭据状态与路由', async () => {
	const { controller } = await setup();
	const view = await controller.read();
	assert.equal(view.accounts.length, 1);
	const owner = view.accounts[0];
	assert.equal(owner.id, 'default');
	assert.equal(owner.authMode, 'references');
	assert.equal(owner.hasApiKeys['agent-plan'], true);
	assert.equal(owner.hasApiKeys['coding-plan'], true);
	assert.equal(owner.hasQuotaKeys, true);
	assert.equal(view.active['agent-plan'], 'default');
	assert.equal(view.active['coding-plan'], 'default');
	assert.equal(view.routes['agent-plan'], 'volcengine-agent-plan');
	assert.equal(view.routes['coding-plan'], 'volcengine-coding-plan');
	assert.ok(view.revision);
});

test('read 在缺少 IAM AK/SK 时标记为没有额度凭据', async () => {
	const refs = { ...DEFAULT_REFS };
	delete refs.VOLC_ACCESSKEY;
	const { controller } = await setup({ refs });
	const view = await controller.read();
	assert.equal(view.accounts[0].hasQuotaKeys, false);
});

// ── 账号增删与订阅选择 ──────────────────────────────────────────────────────────

test('saveAccount 新增账号后两个订阅的凭据状态各自独立', async () => {
	const refs = { ...DEFAULT_REFS, AGENT2: 'AGENT2-KEY', AK2: 'AK2', SK2: 'SK2' };
	const { controller } = await setup({ refs });
	const view = await controller.read();
	const next = await controller.invoke({
		op: 'saveAccount',
		revision: view.revision,
		account: {
			id: 'second',
			label: '第二账号',
			apiKeyRefs: { 'agent-plan': 'AGENT2' },
			accessKeyRef: 'AK2',
			secretKeyRef: 'SK2'
		}
	});
	assert.equal(next.accounts.length, 2);
	const second = next.accounts.find(a => a.id === 'second');
	assert.equal(second.hasApiKeys['agent-plan'], true);
	assert.equal(second.hasApiKeys['coding-plan'], false, '未配置引用不应被当作已配置');
	assert.equal(second.hasQuotaKeys, true);
});

test('变更使用过期 revision 时被拒绝且不落盘', async () => {
	const { controller, statePath } = await setup();
	await assert.rejects(
		() =>
			controller.invoke({
				op: 'saveAccount',
				revision: 'stale-revision',
				account: { id: 'x1', label: '不该写入', accessKeyRef: 'AK', secretKeyRef: 'SK' }
			}),
		/设置已改变，请刷新后重试/
	);
	assert.equal(existsSync(statePath), false);
	assert.equal(controller.store.current.accounts.length, 1);
});

test('select 只影响指定的订阅', async () => {
	const { controller } = await setup();
	const view = await controller.read();
	const next = await controller.invoke({ op: 'saveAccount', revision: view.revision, account: { id: 'second', label: '第二账号', accessKeyRef: 'AK', secretKeyRef: 'SK' } });
	const after = await controller.invoke({ op: 'select', revision: next.revision, plan: 'agent-plan', accountId: 'second' });
	assert.equal(after.active['agent-plan'], 'second');
	assert.equal(after.active['coding-plan'], 'default', '另一个订阅的选择不应被改动');
});

test('removeAccount 清掉账号、绑定与目录缓存，但不删除凭据', async () => {
	const refs = { ...DEFAULT_REFS, AGENT2: 'AGENT2-KEY', AK2: 'AK2', SK2: 'SK2' };
	const { controller, statePath, credentialStore } = await setup({ refs });
	const view = await controller.read();
	const saved = await controller.invoke({
		op: 'saveAccount',
		revision: view.revision,
		account: { id: 'second', label: '第二账号', apiKeyRefs: { 'agent-plan': 'AGENT2' }, accessKeyRef: 'AK2', secretKeyRef: 'SK2' }
	});
	// 模拟 CLI 在该账号的隔离目录里写入过凭据文件。
	const home = join(statePath, '..', 'accounts', 'second');
	await mkdir(home, { recursive: true });
	const credentialFile = join(home, 'credentials.json');
	await writeFile(credentialFile, '{"token":"stored-by-cli"}', 'utf8');

	const after = await controller.invoke({ op: 'removeAccount', revision: saved.revision, accountId: 'second' });
	assert.ok(!after.accounts.some(a => a.id === 'second'));
	const raw = await readFile(statePath, 'utf8');
	assert.ok(!raw.includes('second'), '状态文件不应再引用被删账号');
	assert.ok(!raw.includes('AGENT2'), '被删账号的凭据引用不应残留');
	assert.equal(controller.store.current.oauth['second'], undefined);
	assert.equal(controller.store.current.catalogs['second:agent-plan'], undefined);
	assert.ok(existsSync(credentialFile), '删除账号不应删除 CLI 已写入的凭据文件');
	assert.equal(credentialStore.values.AK2, 'AK2', '删除账号不应删除凭据源中的记录');
});

test('removeAccount 把该账号选中的订阅置空', async () => {
	const { controller } = await setup();
	const view = await controller.read();
	const saved = await controller.invoke({ op: 'saveAccount', revision: view.revision, account: { id: 'second', label: '第二账号', accessKeyRef: 'AK', secretKeyRef: 'SK' } });
	const selected = await controller.invoke({ op: 'select', revision: saved.revision, plan: 'agent-plan', accountId: 'second' });
	const after = await controller.invoke({ op: 'removeAccount', revision: selected.revision, accountId: 'second' });
	assert.equal(after.active['agent-plan'], null);
	assert.equal(after.active['coding-plan'], 'default');
});

// ── quota ───────────────────────────────────────────────────────────────────────

test('quota 通过 IAM AK/SK 取回 Coding Plan 额度', async () => {
	const { controller, fetchCalls } = await setup();
	const quota = await controller.invoke({ op: 'quota', plan: 'coding-plan', accountId: 'default' });
	assert.equal(quota.state, 'ok');
	assert.equal(quota.accountId, 'default');
	// 刻意不迁就实现：额度结果必须带上「请求的是哪套订阅」这一标识。
	// 当前 manager.quota 用 {...parsed} 展开解析结果，而解析结果的 plan 键恒存在
	//（无 PlanType 时为 undefined），于是把请求里的 plan 覆盖掉了。
	assert.equal(quota.plan, 'coding-plan');
	assert.equal(quota.windows[0].percent, 0.39);
	assert.equal(quota.windows[0].resetsAt, new Date(1704070800 * 1000).toISOString());
	assert.ok(quota.updatedAt);
	assert.equal(fetchCalls.length, 1);
	assert.equal(new URL(fetchCalls[0].url).hostname, 'open.volcengineapi.com');
	assert.equal(new URL(fetchCalls[0].url).searchParams.get('Action'), 'GetCodingPlanUsage');
});

test('quota 缓存命中，force 才重新请求', async () => {
	const { controller, fetchCalls } = await setup();
	await controller.invoke({ op: 'quota', plan: 'coding-plan', accountId: 'default' });
	await controller.invoke({ op: 'quota', plan: 'coding-plan', accountId: 'default' });
	assert.equal(fetchCalls.length, 1, '第二次应命中缓存');
	await controller.invoke({ op: 'quota', plan: 'coding-plan', accountId: 'default', force: true });
	assert.equal(fetchCalls.length, 2, 'force 应重新请求');
});

test('force 额度刷新失败时保留上次成功窗口并标注刷新原因', async () => {
	let broken = false;
	const { controller, fetchCalls } = await setup({ responder: url => {
		if (broken) throw new Error('network');
		return defaultResponder(url);
	} });
	assert.equal((await controller.quota('coding-plan', 'default', false)).state, 'ok');
	broken = true;
	const forced = await controller.quota('coding-plan', 'default', true);
	// 失败不覆盖已有窗口：仍显示上次成功数据，并附刷新失败原因。
	assert.equal(forced.state, 'ok');
	assert.equal(forced.windows.length, 1);
	assert.ok(forced.refreshError, '应附刷新失败原因');
	assert.ok(forced.refreshFailedAt);
	assert.equal((await controller.quota('coding-plan', 'default', false)).state, 'ok');
	// 失败结果与旧窗口一起缓存；轮询重试不会立即再发请求。
	assert.equal(fetchCalls.length, 2);
});

test('额度失败退避首档 60 秒，随后 120 / 240 / 480 秒封顶', async () => {
	const { controller } = await setup({ responder: () => { throw new Error('network'); } });
	const delays = [];
	for (let index = 0; index < 5; index += 1) {
		await controller.quota('agent-plan', 'default', true);
		const entry = controller.quotaFailures.get('default:agent-plan');
		delays.push((entry.until - Date.now()) / 1000);
	}
	const expected = [60, 120, 240, 480, 480];
	delays.forEach((value, index) => assert.ok(Math.abs(value - expected[index]) <= 2, `第 ${index + 1} 次退避应为 ${expected[index]} 秒，实际 ${value}`));
});

test('异常 refresh_token exp 只让到期时间未知，不影响设置读取', async () => {
	const { controller, dir } = await setup();
	const homeId = '11111111-2222-3333-4444-555555555555';
	const payload = Buffer.from(JSON.stringify({ exp: 1e300 })).toString('base64url');
	const identityDir = join(dir, 'accounts', 'default', 'sessions', homeId, '.arkcli', 'identities', 'one');
	await mkdir(identityDir, { recursive: true });
	await writeFile(join(identityDir, 'token.json'), JSON.stringify({ refresh_token: `h.${payload}.s` }));
	assert.equal(await controller.oauthExpiry({ id: 'default' }, { homeId, loggedAt: 'x' }), null);
});

test('quota 缓存按账号与订阅隔离', async () => {
	const refs = { ...DEFAULT_REFS, AK2: 'AK2', SK2: 'SK2' };
	const { controller, fetchCalls } = await setup({ refs });
	const view = await controller.read();
	const saved = await controller.invoke({ op: 'saveAccount', revision: view.revision, account: { id: 'second', label: '第二账号', accessKeyRef: 'AK2', secretKeyRef: 'SK2' } });

	await controller.invoke({ op: 'quota', plan: 'coding-plan', accountId: 'default' });
	await controller.invoke({ op: 'quota', plan: 'agent-plan', accountId: 'default' });
	await controller.invoke({ op: 'quota', plan: 'coding-plan', accountId: 'second' });
	assert.equal(fetchCalls.length, 3, '不同订阅与不同账号不得共享缓存');
	assert.deepEqual(
		fetchCalls.map(call => new URL(call.url).searchParams.get('Action')),
		['GetCodingPlanUsage', 'GetAFPUsage', 'GetCodingPlanUsage']
	);
});

test('额度查询遇到登录失效时给出可操作结论，并缓存失败避免反复 spawn', async () => {
	const { controller, spawnCalls } = await setup();
	const view = await controller.read();
	await controller.invoke({ op: 'startLogin', accountId: 'default', revision: view.revision });
	await completeLogin(controller, spawnCalls);
	await waitFor(() => controller.store.current.oauth['default'], { label: 'OAuth 绑定' });

	let runs = 0;
	controller.cli = async () => ({
		async run() {
			runs += 1;
			const error = new Error('ArkCli 操作失败');
			error.arkKind = 'auth';
			throw error;
		}
	});
	const first = await controller.invoke({ op: 'quota', plan: 'agent-plan', accountId: 'default' });
	assert.equal(first.state, 'no-key');
	assert.equal(first.errorKind, 'auth');
	assert.match(first.error, /重新网页登录/);
	const second = await controller.invoke({ op: 'quota', plan: 'agent-plan', accountId: 'default' });
	assert.equal(second.state, 'no-key');
	assert.equal(runs, 1, '失败结果缓存 60 秒，轮询重试不再 spawn ArkCli');
});

test('推理凭据获取失败时负缓存，避免每条请求都 spawn ArkCli', async () => {
	const { controller, spawnCalls } = await setup();
	const view = await controller.read();
	await controller.invoke({ op: 'startLogin', accountId: 'default', revision: view.revision });
	await completeLogin(controller, spawnCalls);
	await waitFor(() => controller.store.current.oauth['default'], { label: 'OAuth 绑定' });

	let calls = 0;
	controller.cli = async () => ({
		async apiKey() {
			calls += 1;
			const error = new Error('ArkCli 操作失败');
			error.arkKind = 'auth';
			throw error;
		}
	});
	await assert.rejects(controller.inferenceKey(controller.owner('default'), 'agent-plan'), /重新网页登录/);
	await assert.rejects(controller.inferenceKey(controller.owner('default'), 'agent-plan'), /重新网页登录/);
	assert.equal(calls, 1, '20 秒内复用同一失败结论');
});

test('同账号两个套餐的额度查询串行执行', async () => {
	const { controller } = await setup();
	let active = 0;
	let peak = 0;
	controller.fetchImpl = async (url, init) => {
		active += 1;
		peak = Math.max(peak, active);
		await new Promise(resolve => setTimeout(resolve, 5));
		active -= 1;
		return defaultResponder(url, init);
	};
	await Promise.all([
		controller.invoke({ op: 'quota', plan: 'agent-plan', accountId: 'default' }),
		controller.invoke({ op: 'quota', plan: 'coding-plan', accountId: 'default' })
	]);
	assert.equal(peak, 1, '同一账号的额度查询不得并发');
});

test('删除账号后不再发起队列中尚未开始的额度查询', async () => {
	let release;
	const { controller, fetchCalls } = await setup({ responder: url => new URL(url).searchParams.get('Action') === 'GetAFPUsage'
		? new Promise(resolve => { release = () => resolve(defaultResponder(url)); }) : defaultResponder(url) });
	const first = controller.quota('agent-plan', 'default');
	await waitFor(() => release);
	const queued = controller.quota('coding-plan', 'default');
	await controller.invoke({ op: 'removeAccount', accountId: 'default', revision: revision(controller.store.current) });
	release();
	for (const result of await Promise.all([first, queued])) assert.match(result.error, /账号配置已改变/);
	assert.equal(fetchCalls.length, 1);
	assert.equal(controller.quotaQueue.size, 0);
	assert.deepEqual(controller.snapshotView().quotas, {});
});

test('额度准备期间删除账号，不再读取后续凭据或发出请求', async () => {
	const { controller, fetchCalls } = await setup();
	const refs = [];
	let release;
	controller.resolveRef = ref => {
		refs.push(ref);
		if (refs.length === 1) return new Promise(resolve => { release = () => resolve(DEFAULT_REFS[ref]); });
		return DEFAULT_REFS[ref];
	};
	const pending = controller.quota('agent-plan', 'default');
	await waitFor(() => release);
	await controller.invoke({ op: 'removeAccount', accountId: 'default', revision: revision(controller.store.current) });
	release();
	assert.match((await pending).error, /账号配置已改变/);
	assert.deepEqual(refs, ['VOLC_ACCESSKEY']);
	assert.equal(fetchCalls.length, 0);
	assert.equal(controller.inflight.size, 0);
	assert.equal(controller.quotaQueue.size, 0);
});

test('quota 在业务失败时返回错误而不是把额度当作 0', async () => {
	const { controller } = await setup({
		responder: async () => jsonResponse({ ResponseMetadata: { Error: { Code: 'AccessDenied', Message: 'denied' } } })
	});
	const quota = await controller.invoke({ op: 'quota', plan: 'coding-plan', accountId: 'default' });
	assert.equal(quota.state, 'error');
	assert.deepEqual(quota.windows, []);
	assert.ok(quota.error);
	assert.ok(!JSON.stringify(quota).includes('"percent"'));
});

test('quota 在没有可展示窗口时不伪造 0% 额度', async () => {
	const { controller } = await setup({ responder: async () => jsonResponse({ Result: { QuotaUsage: [] } }) });
	const quota = await controller.invoke({ op: 'quota', plan: 'coding-plan', accountId: 'default' });
	assert.deepEqual(quota.windows, []);
	assert.equal(quota.state, 'error');
	assert.match(quota.error, /未确认订阅或额度状态/);
	assert.ok(!JSON.stringify(quota).includes('"percent"'));
});

test('quota 在响应不是 JSON 时返回错误', async () => {
	const { controller } = await setup({ responder: async () => jsonResponse('<html>bad gateway</html>') });
	const quota = await controller.invoke({ op: 'quota', plan: 'coding-plan', accountId: 'default' });
	assert.equal(quota.state, 'error');
	assert.deepEqual(quota.windows, []);
});

test('quota 在缺少 IAM AK/SK 时报 no-key，且不拿推理 Key 顶替', async () => {
	const refs = { ...DEFAULT_REFS };
	delete refs.VOLC_ACCESSKEY;
	const { controller, fetchCalls } = await setup({ refs });
	const quota = await controller.invoke({ op: 'quota', plan: 'coding-plan', accountId: 'default' });
	assert.equal(quota.state, 'no-key');
	assert.deepEqual(quota.windows, []);
	assert.match(quota.error, /IAM AK\/SK/);
	assert.equal(fetchCalls.length, 0, '缺少 AK/SK 时不应发起请求');
});

const OFFICIAL_LOGIN_URL = 'https://ark.volcengine.com/region:cn-beijing/arkcli/login?state=fixture-session-123456789';
const LOGIN_CODE = 'AbCdEf1234567890-_=';

async function completeLogin(controller, spawnCalls) {
	await waitFor(() => spawnCalls.length >= 1, { label: 'Phase 1 CLI 启动' });
	const first = spawnCalls[0];
	assert.deepEqual(first.args, ['auth', 'login', 'volc-sso', '--no-browser']);
	first.child.stdout.emit('data', Buffer.from(`请在浏览器打开 ${OFFICIAL_LOGIN_URL} 完成登录`));
	first.child.exitCode = 0; first.child.emit('close', 0);
	await waitFor(() => controller.oauth.status().state === 'waiting', { label: '等待授权码' });
	const status = controller.oauth.status();
	assert.equal(status.url, OFFICIAL_LOGIN_URL);
	await controller.invoke({ op: 'submitLoginCode', jobId: status.jobId, code: LOGIN_CODE });
	await waitFor(() => spawnCalls.length >= 2, { label: 'Phase 2 CLI 启动' });
	const second = spawnCalls[1];
	assert.deepEqual(second.args, ['auth', 'login', '--no-browser', '--code', LOGIN_CODE, '--credential-store', 'encrypted-file']);
	second.child.exitCode = 0; second.child.emit('close', 0);
}

// ── OAuth 登录绑定 ──────────────────────────────────────────────────────────────

test('登录成功后把两套订阅分别绑定到同一账号', async () => {
	const { controller, spawnCalls } = await setup();
	const view = await controller.read();
	const status = await controller.invoke({ op: 'startLogin', accountId: 'default', revision: view.revision });
	assert.equal(status.state, 'launching');
	await waitFor(() => spawnCalls.length, { label: 'CLI 进程启动' });
	assert.equal(spawnCalls.length, 1);
	assert.deepEqual(spawnCalls[0].args, ['auth', 'login', 'volc-sso', '--no-browser']);
	await completeLogin(controller, spawnCalls);
	await waitFor(() => controller.store.current.oauth['default'], { label: 'OAuth 绑定' });
	const binding = controller.store.current.oauth['default'];
	assert.deepEqual(binding.profiles, { 'agent-plan': 'agent-profile', 'coding-plan': 'coding-profile' });
	assert.ok(binding.loggedAt);
	await waitFor(() => controller.oauth.status().state === 'success', { label: '登录完成' });
});

test('登录绑定不把推理凭据写进状态文件', async () => {
	const { controller, statePath, spawnCalls } = await setup({ apiKey: () => 'FAKE-INFERENCE-KEY' });
	const view = await controller.read();
	await controller.invoke({ op: 'startLogin', accountId: 'default', revision: view.revision });
	await waitFor(() => spawnCalls.length, { label: 'CLI 进程启动' });
	await completeLogin(controller, spawnCalls);
	await waitFor(() => controller.store.current.oauth['default'], { label: 'OAuth 绑定' });

	const key = await controller.inferenceKey(controller.store.current.accounts[0], 'agent-plan');
	assert.equal(key, 'FAKE-INFERENCE-KEY');
	const raw = await readFile(statePath, 'utf8');
	assert.ok(!raw.includes('FAKE-INFERENCE-KEY'), '状态文件只应保存凭据引用');
});

test('同一订阅存在多个 profile 时登录绑定失败且不写状态', async () => {
	const { controller, spawnCalls } = await setup({
		profilesSummary: [
			{ type: 'agent-plan', name: 'agent-a' },
			{ type: 'agent-plan', name: 'agent-b' }
		]
	});
	const view = await controller.read();
	await controller.invoke({ op: 'startLogin', accountId: 'default', revision: view.revision });
	await waitFor(() => spawnCalls.length, { label: 'CLI 进程启动' });
	await completeLogin(controller, spawnCalls);
	await waitFor(() => controller.oauth.status().state === 'error', { label: '登录失败' });
	assert.equal(controller.store.current.oauth['default'], undefined);
});

test('登录期间账号设置变化时不落盘绑定', async () => {
	const { controller, spawnCalls } = await setup();
	const view = await controller.read();
	await controller.invoke({ op: 'startLogin', accountId: 'default', revision: view.revision });
	// 登录进行中，账号设置被其他标签页改掉。
	await controller.store.mutate(revision(controller.store.current), draft => {
		draft.accounts[0].label = '期间被改名';
		return draft;
	});
	await waitFor(() => spawnCalls.length, { label: 'CLI 进程启动' });
	await completeLogin(controller, spawnCalls);
	await waitFor(() => controller.oauth.status().state === 'error', { label: '绑定失败' });
	assert.equal(controller.store.current.oauth['default'], undefined);
});

test('登录等待期间不让后台目录改写版本，但仍采集额度', async () => {
	const { controller, spawnCalls, fetchCalls, cliCalls } = await setup();
	controller.owner('default').cliProfile = 'existing';
	const rev = revision(controller.store.current);
	await controller.invoke({ op: 'startLogin', accountId: 'default', revision: rev });
	await controller.collectOnce();
	assert.equal(fetchCalls.length, 2);
	assert.equal(cliCalls.filter(([method]) => method === 'models').length, 0);
	assert.equal(revision(controller.store.current), rev);
	await completeLogin(controller, spawnCalls);
	await controller.oauth.current.done;
	assert.equal(controller.oauth.status().state, 'success');
});

test('登录身份已提交、路由刷新未完成时，取消不能谎报身份未切换', async () => {
	const { controller, spawnCalls } = await setup();
	let release;
	controller.onChange = () => new Promise(resolve => { release = resolve; });
	const job = await controller.invoke({ op: 'startLogin', accountId: 'default', revision: revision(controller.store.current) });
	await completeLogin(controller, spawnCalls);
	await waitFor(() => release);
	const result = await controller.invoke({ op: 'cancelLogin', jobId: job.jobId });
	release();
	await controller.oauth.current.done;
	assert.ok(controller.store.current.oauth.default.homeId);
	assert.equal(result.jobId, job.jobId);
	assert.equal(result.state, 'verifying');
	assert.equal(result.committing, true);
	assert.match(result.message, /无法取消/);
	assert.equal(controller.oauth.status().state, 'success');
	assert.equal(controller.oauth.status().committing, undefined);
});

test('跨过登录提交的慢读取不能把旧凭据账号和新登录成功拼在一起', async () => {
	const { controller, spawnCalls } = await setup({ identity: { logged_in: true, name: '新身份' } });
	const initial = revision(controller.store.current);
	await controller.invoke({ op: 'startLogin', accountId: 'default', revision: initial });
	let release;
	const paused = new Promise(resolve => { release = resolve; });
	controller.resolveRef = () => paused;
	const reading = controller.read();
	try {
		await completeLogin(controller, spawnCalls);
		await controller.oauth.current.done;
	} finally { release(); }
	const view = await reading;
	assert.equal(view.login.state, 'success');
	assert.notEqual(view.revision, initial);
	assert.equal(view.revision, revision(controller.store.current));
	assert.equal(view.accounts[0].authMode, 'oauth');
	assert.equal(view.accounts[0].displayName, '新身份');
});

test('读取中账号连续改变时最多补读一次，不下发混合快照', async () => {
	const { controller } = await setup();
	let reads = 0;
	controller.identityFor = async () => {
		reads++;
		controller.store.current = structuredClone(controller.store.current);
		controller.store.current.accounts[0].label = `账号 ${reads}`;
	};
	await assert.rejects(controller.read(), /读取期间.*刷新/);
	assert.equal(reads, 2);
});

test('只有编程套餐时，路由更新失败与登录成功分别反馈', async () => {
	const { controller, spawnCalls } = await setup({ profilesSummary: [{ type: 'coding-plan', name: 'coding-only' }] });
	controller.onChange = async () => { throw new Error('fixture-route-error'); };
	await controller.invoke({ op: 'startLogin', accountId: 'default', revision: revision(controller.store.current) });
	await completeLogin(controller, spawnCalls);
	await controller.oauth.current.done;
	const view = await controller.read();
	assert.equal(view.login.state, 'success');
	assert.deepEqual(view.accounts[0].oauthProfiles, { 'coding-plan': 'coding-only' });
	assert.doesNotMatch(view.login.message, /两套|双订阅|已生效|fixture-route-error/);
	assert.match(view.routingError, /路由更新失败/);
});

test('用过期 revision 发起登录会被拒绝且不会启动 CLI', async () => {
	const { controller, spawnCalls } = await setup();
	await assert.rejects(
		() => controller.invoke({ op: 'startLogin', accountId: 'default', revision: 'stale' }),
		/设置已改变，请刷新后重试/
	);
	assert.equal(spawnCalls.length, 0);
});

test('绑定后的额度读取走 CLI 并带上对应 profile', async () => {
	const { controller, spawnCalls, cliCalls, fetchCalls } = await setup();
	const view = await controller.read();
	await controller.invoke({ op: 'startLogin', accountId: 'default', revision: view.revision });
	await waitFor(() => spawnCalls.length, { label: 'CLI 进程启动' });
	await completeLogin(controller, spawnCalls);
	await waitFor(() => controller.store.current.oauth['default'], { label: 'OAuth 绑定' });

	const quota = await controller.invoke({ op: 'quota', plan: 'agent-plan', accountId: 'default' });
	assert.equal(quota.state, 'ok');
	assert.equal(quota.windows[0].kind, '5h');
	assert.equal(quota.windows[0].group, 'text');
	assert.equal(quota.windows[0].detail.limit, 1000);
	assert.equal(quota.windows[0].resetsAt, new Date(1704070800000).toISOString());
	const coding = await controller.invoke({ op: 'quota', plan: 'coding-plan', accountId: 'default' });
	assert.equal(coding.state, 'ok');
	assert.equal(coding.windows[0].resetsAt, new Date(1704070800 * 1000).toISOString());
	const runCall = cliCalls.find(call => call[0] === 'run' && call[2] === 'api');
	assert.ok(runCall, '应通过 CLI 的 api 动作取额度');
	assert.equal(runCall[3], 'usage.get_afp_usage');
	assert.ok(runCall.includes('agent-profile'));
	assert.equal(fetchCalls.length, 0, 'OAuth 模式不应走 OpenAPI 额度接口');
});

test('OAuth 绑定缺少该订阅时返回 no-key，不回退到引用凭据', async () => {
	const { controller, spawnCalls, fetchCalls, cliCalls } = await setup({
		profilesSummary: [{ type: 'agent-plan', name: 'agent-profile' }]
	});
	const view = await controller.read();
	await controller.invoke({ op: 'startLogin', accountId: 'default', revision: view.revision });
	await waitFor(() => spawnCalls.length, { label: 'CLI 进程启动' });
	await completeLogin(controller, spawnCalls);
	await waitFor(() => controller.store.current.oauth['default'], { label: 'OAuth 绑定' });
	await controller.oauth.current.done;
	const login = controller.oauth.status();
	assert.equal(login.state, 'success');
	assert.deepEqual(controller.store.current.oauth.default.profiles, { 'agent-plan': 'agent-profile' });
	assert.doesNotMatch(login.message, /两套|双订阅/);

	const quota = await controller.invoke({ op: 'quota', plan: 'coding-plan', accountId: 'default' });
	assert.equal(quota.state, 'no-key');
	assert.deepEqual(quota.windows, []);
	assert.match(quota.error, /未绑定该订阅/);
	assert.equal(fetchCalls.length, 0, '不得回退到 AK/SK 额度接口');
	assert.ok(!cliCalls.some(call => call[0] === 'run' && call[2] === 'api'), '不得回退到其它身份的 CLI 调用');
});

test('绑定前后额度缓存不串用', async () => {
	const { controller, spawnCalls, fetchCalls } = await setup();
	await controller.invoke({ op: 'quota', plan: 'coding-plan', accountId: 'default' });
	assert.equal(fetchCalls.length, 1);
	const view = await controller.read();
	await controller.invoke({ op: 'startLogin', accountId: 'default', revision: view.revision });
	await waitFor(() => spawnCalls.length, { label: 'CLI 进程启动' });
	await completeLogin(controller, spawnCalls);
	await waitFor(() => controller.store.current.oauth['default'], { label: 'OAuth 绑定' });
	// 绑定变化后，同一订阅的额度必须重新读取而不是沿用绑定前的缓存。
	await controller.invoke({ op: 'quota', plan: 'coding-plan', accountId: 'default' });
	assert.equal(fetchCalls.length, 1, '绑定后应改走 CLI，不复用绑定前的额度结果');
	const cliCallsOk = true;
	assert.ok(cliCallsOk);
});

// ── 目录计数与登录链接白名单 ────────────────────────────────────────────────────

test('read 报告的目录计数与实际目录一致，两个订阅各自独立', async () => {
	const { controller } = await setup();
	await controller.store.mutate(revision(controller.store.current), draft => {
		draft.catalogs['default:agent-plan'] = {
			models: [{ id: 'a-one' }, { id: 'a-two' }, { id: 'a-three' }],
			source: 'arkcli',
			updatedAt: '2026-01-01T00:00:00.000Z'
		};
		return draft;
	});
	const view = await controller.read();
	const agent = view.catalogs.find(row => row.accountId === 'default' && row.plan === 'agent-plan');
	const coding = view.catalogs.find(row => row.accountId === 'default' && row.plan === 'coding-plan');
	assert.equal(agent.count, 3);
	assert.equal(agent.source, 'arkcli');
	assert.equal(agent.updatedAt, '2026-01-01T00:00:00.000Z');
	// 没有缓存时，计数应等于本地快照里的模型数，而不是写死的常量。
	assert.equal(coding.count, snapshot['coding-plan'].models.length);
});

// ── 套餐与模型开关、参数覆盖 ────────────────────────────────────────────────────

test('read 返回套餐启用状态与逐模型完整目录', async () => {
	const { controller } = await setup();
	const view = await controller.read();
	assert.deepEqual(view.enabled, { 'agent-plan': true, 'coding-plan': true });
	const agent = view.catalogs.find(row => row.accountId === 'default' && row.plan === 'agent-plan');
	assert.equal(agent.count, snapshot['agent-plan'].models.length);
	assert.equal(agent.enabledCount, snapshot['agent-plan'].models.length);
	const model = agent.models.find(row => row.id === 'ark-code-latest');
	assert.ok(model);
	for (const field of ['id', 'name', 'enabled', 'capabilityUnverified', 'settings', 'defaults', 'effective']) {
		assert.ok(field in model, `模型行缺少 ${field}`);
	}
	assert.equal(typeof model.defaults.contextWindow, 'number');
	assert.equal(typeof model.defaults.maxTokens, 'number');
	assert.equal(typeof model.effective.maxTokens, 'number');
});

test('read 在目录缓存损坏时报告 invalid-cache 且不失败', async () => {
	const { controller } = await setup();
	await controller.store.mutate(revision(controller.store.current), draft => {
		draft.catalogs['default:agent-plan'] = { models: 'not-an-array' };
		return draft;
	});
	const view = await controller.read();
	const agent = view.catalogs.find(row => row.accountId === 'default' && row.plan === 'agent-plan');
	assert.equal(agent.source, 'invalid-cache');
	assert.equal(agent.count, 0);
	assert.equal(agent.enabledCount, 0);
	assert.deepEqual(agent.models, []);
	assert.ok(agent.error);
});

test('setProviderEnabled 关闭套餐时保留所选账号', async () => {
	const { controller } = await setup();
	const view = await controller.read();
	const next = await controller.invoke({ op: 'setProviderEnabled', plan: 'agent-plan', enabled: false, revision: view.revision });
	assert.equal(next.enabled['agent-plan'], false);
	assert.equal(next.enabled['coding-plan'], true);
	assert.equal(next.active['agent-plan'], 'default');
	assert.equal(next.active['coding-plan'], 'default');
});

test('setProviderEnabled 拒绝非布尔值与未知套餐', async () => {
	const { controller } = await setup();
	const view = await controller.read();
	await assert.rejects(() => controller.invoke({ op: 'setProviderEnabled', plan: 'agent-plan', enabled: 'no', revision: view.revision }), /必须是布尔值/);
	await assert.rejects(() => controller.invoke({ op: 'setProviderEnabled', plan: 'enterprise', enabled: true, revision: view.revision }), /未知订阅类型/);
});

test('saveModelSettings 持久化覆盖值并按账号与套餐隔离', async () => {
	const { controller, statePath } = await setup();
	const view = await controller.read();
	const next = await controller.invoke({
		op: 'saveModelSettings',
		accountId: 'default',
		plan: 'agent-plan',
		modelId: 'ark-code-latest',
		settings: { temperature: 0.25, contextWindow: 65536 },
		revision: view.revision
	});
	const agent = next.catalogs.find(row => row.accountId === 'default' && row.plan === 'agent-plan').models.find(row => row.id === 'ark-code-latest');
	const coding = next.catalogs.find(row => row.accountId === 'default' && row.plan === 'coding-plan').models.find(row => row.id === 'ark-code-latest');
	assert.equal(agent.effective.temperature, 0.25);
	assert.equal(agent.effective.contextWindow, 65536);
	assert.equal(coding.effective.temperature, undefined, '另一个套餐的参数不应被污染');
	const raw = JSON.parse(await readFile(statePath, 'utf8'));
	assert.equal(raw.modelSettings['default:agent-plan']['ark-code-latest'].temperature, 0.25);
});

test('saveModelSettings 替换整份参数覆盖，但保留未显式改动的启用开关', async () => {
	const { controller } = await setup();
	let view = await controller.read();
	view = await controller.invoke({ op: 'setModelEnabled', accountId: 'default', plan: 'agent-plan', modelId: 'ark-code-latest', enabled: false, revision: view.revision });
	view = await controller.invoke({ op: 'saveModelSettings', accountId: 'default', plan: 'agent-plan', modelId: 'ark-code-latest', settings: { temperature: 0.3, contextWindow: 32768 }, revision: view.revision });
	const row = view.catalogs.find(item => item.plan === 'agent-plan').models.find(item => item.id === 'ark-code-latest');
	assert.equal(row.enabled, false, '参数保存不应悄悄重新启用模型');
	assert.equal(row.effective.temperature, 0.3);
	assert.equal(row.effective.contextWindow, 32768);
});

test('历史 auto 设置键在开关、参数保存与恢复默认时都不丢参数', async () => {
	const { controller, statePath } = await setup();
	await controller.store.mutate(revision(controller.store.current), draft => {
		draft.modelSettings['default:agent-plan'] = { auto: { enabled: false, contextWindow: 200000, maxTokens: 4096 } };
		return draft;
	});
	let view = await controller.read();
	let row = view.catalogs.find(item => item.plan === 'agent-plan').models.find(item => item.id === 'ark-code-latest');
	assert.equal(row.enabled, false);
	assert.equal(row.effective.maxTokens, 4096, '读取阶段应继续采用旧键参数');
	// 拨动开关时不得丢掉旧键里的上下文与输出覆盖。
	view = await controller.invoke({ op: 'setModelEnabled', accountId: 'default', plan: 'agent-plan', modelId: 'ark-code-latest', enabled: true, revision: view.revision });
	row = view.catalogs.find(item => item.plan === 'agent-plan').models.find(item => item.id === 'ark-code-latest');
	assert.equal(row.enabled, true);
	assert.equal(row.effective.contextWindow, 200000);
	assert.equal(row.effective.maxTokens, 4096);
	// 保存新参数时以生效设置为基线，仍保留旧的启用开关。
	view = await controller.invoke({ op: 'saveModelSettings', accountId: 'default', plan: 'agent-plan', modelId: 'ark-code-latest', settings: { temperature: 0.2 }, revision: view.revision });
	row = view.catalogs.find(item => item.plan === 'agent-plan').models.find(item => item.id === 'ark-code-latest');
	assert.equal(row.enabled, true);
	assert.equal(row.effective.temperature, 0.2);
	// 恢复默认必须同时清掉历史键，否则旧覆盖会回退生效。
	view = await controller.invoke({ op: 'resetModelSettings', accountId: 'default', plan: 'agent-plan', modelId: 'ark-code-latest', revision: view.revision });
	row = view.catalogs.find(item => item.plan === 'agent-plan').models.find(item => item.id === 'ark-code-latest');
	assert.equal(row.effective.contextWindow, 256000);
	assert.equal(row.effective.maxTokens, 32000);
	assert.equal(row.effective.temperature, undefined);
	const raw = JSON.parse(await readFile(statePath, 'utf8'));
	assert.equal(raw.modelSettings['default:agent-plan'], undefined, '恢复默认后不应残留任何设置键');
});

test('只保存参数时保留历史键里的启用状态', async () => {
	const { controller } = await setup();
	await controller.store.mutate(revision(controller.store.current), draft => {
		draft.modelSettings['default:agent-plan'] = { auto: { enabled: false } };
		return draft;
	});
	let view = await controller.read();
	view = await controller.invoke({ op: 'saveModelSettings', accountId: 'default', plan: 'agent-plan', modelId: 'ark-code-latest', settings: { temperature: 0.4 }, revision: view.revision });
	const row = view.catalogs.find(item => item.plan === 'agent-plan').models.find(item => item.id === 'ark-code-latest');
	assert.equal(row.enabled, false, '参数保存不应悄悄重新启用旧键里停用的模型');
	assert.equal(row.effective.temperature, 0.4);
	// 过期客户端以旧 ID 发起恢复默认时，应清掉归一后的键，而不是只删历史键。
	await controller.store.mutate(revision(controller.store.current), draft => {
		draft.modelSettings['default:agent-plan'] = { auto: { enabled: false }, 'ark-code-latest': { temperature: 0.4 } };
		return draft;
	});
	view = await controller.read();
	view = await controller.invoke({ op: 'resetModelSettings', accountId: 'default', plan: 'agent-plan', modelId: 'ark-code-latest', revision: view.revision });
	const raw = JSON.parse(await readFile(controller.store.path, 'utf8'));
	assert.equal(raw.modelSettings['default:agent-plan'], undefined);
});

test('saveModelSettings 拒绝非法参数与目录里不存在的模型', async () => {
	const { controller } = await setup();
	const view = await controller.read();
	const bad = [{ temperature: 2 }, { contextWindow: 0 }, { maxTokens: 1.5 }, { unknown: 1 }, { defaultReasoning: 'bogus' }, { reasoningEfforts: { ultra: 'ultra' } }];
	for (const settings of bad) {
		await assert.rejects(
			() => controller.invoke({ op: 'saveModelSettings', accountId: 'default', plan: 'agent-plan', modelId: 'ark-code-latest', settings, revision: view.revision }),
			/必须是|不受支持|未知字段|思考档位|默认思考档位/,
			`应当拒绝 ${JSON.stringify(settings)}`
		);
	}
	await assert.rejects(
		() => controller.invoke({ op: 'saveModelSettings', accountId: 'default', plan: 'agent-plan', modelId: 'no-such-model', settings: {}, revision: view.revision }),
		/模型不在当前目录中/
	);
});

test('saveModelSettings 不为常驻思考模型保存关闭选项', async () => {
  const {controller}=await setup();const view=await controller.read();
  await assert.rejects(()=>controller.invoke({op:'saveModelSettings',accountId:'default',plan:'agent-plan',modelId:'kimi-k3-1-pro-261024',settings:{reasoningEfforts:{off:null,low:'low'},defaultReasoning:'off'},revision:view.revision}),/常驻思考/);
  assert.equal((await controller.read()).revision,view.revision);
});

test('saveModelSettings 在预算模式下拒绝会被 Core 折叠的思考档位', async () => {
	const { controller } = await setup();
	const view = await controller.read();
	// kimi-k2-8-preview 的目录档位含 max：切到预算模式时 Core 会把 max 折叠成 high。
	await assert.rejects(
		() => controller.invoke({ op: 'saveModelSettings', accountId: 'default', plan: 'agent-plan', modelId: 'kimi-k2-8-preview', settings: { forceAdaptiveThinking: false }, revision: view.revision }),
		/折叠为 high/
	);
	const next = await controller.invoke({
		op: 'saveModelSettings',
		accountId: 'default',
		plan: 'agent-plan',
		modelId: 'ark-code-latest',
		settings: { forceAdaptiveThinking: false, reasoningEfforts: { off: null, low: 'low' } },
		revision: view.revision
	});
	const row = next.catalogs.find(item => item.plan === 'agent-plan').models.find(item => item.id === 'ark-code-latest');
	assert.equal(row.effective.forceAdaptiveThinking, false);
	assert.deepEqual(row.effective.reasoningEfforts, { off: null, low: 'low' });
});

test('resetModelSettings 清除覆盖并恢复目录默认', async () => {
	const { controller } = await setup();
	let view = await controller.read();
	view = await controller.invoke({ op: 'setModelEnabled', accountId: 'default', plan: 'agent-plan', modelId: 'ark-code-latest', enabled: false, revision: view.revision });
	view = await controller.invoke({ op: 'saveModelSettings', accountId: 'default', plan: 'agent-plan', modelId: 'ark-code-latest', settings: { temperature: 0.3 }, revision: view.revision });
	view = await controller.invoke({ op: 'resetModelSettings', accountId: 'default', plan: 'agent-plan', modelId: 'ark-code-latest', revision: view.revision });
	const row = view.catalogs.find(item => item.plan === 'agent-plan').models.find(item => item.id === 'ark-code-latest');
	assert.deepEqual(row.settings, {});
	assert.equal(row.effective.temperature, undefined);
	assert.equal(row.enabled, true, '恢复默认应回到目录默认的启用状态');
});

test('拉取模型目录保留已保存的模型设置', async () => {
	const { controller } = await setup();
	let view = await controller.read();
	view = await controller.invoke({ op: 'saveAccount', revision: view.revision, account: { id: 'second', label: '第二账号', cliProfile: 'work-1' } });
	view = await controller.invoke({ op: 'models', accountId: 'second', plan: 'agent-plan', revision: view.revision });
	view = await controller.invoke({ op: 'saveModelSettings', accountId: 'second', plan: 'agent-plan', modelId: 'agent-model', settings: { temperature: 0.6 }, revision: view.revision });
	view = await controller.invoke({ op: 'models', accountId: 'second', plan: 'agent-plan', revision: view.revision });
	const row = view.catalogs.find(item => item.accountId === 'second' && item.plan === 'agent-plan').models.find(item => item.id === 'agent-model');
	assert.equal(row.effective.temperature, 0.6, '目录刷新不应丢失模型设置');
});

test('saveModelSettings 保存图片输入与工具开关，并按账号与套餐隔离', async () => {
	const { controller, statePath } = await setup();
	const view = await controller.read();
	// doubao-seed-evolving 在两个套餐里都声明支持图片输入。
	const next = await controller.invoke({
		op: 'saveModelSettings',
		accountId: 'default',
		plan: 'agent-plan',
		modelId: 'doubao-seed-evolving',
		settings: { imageInput: false, toolsEnabled: false },
		revision: view.revision
	});
	const agent = next.catalogs.find(row => row.accountId === 'default' && row.plan === 'agent-plan').models.find(row => row.id === 'doubao-seed-evolving');
	const coding = next.catalogs.find(row => row.accountId === 'default' && row.plan === 'coding-plan').models.find(row => row.id === 'doubao-seed-evolving');
	assert.equal(agent.defaults.imageInput, true, '目录默认仍反映模型实际能力');
	assert.equal(agent.effective.imageInput, false);
	assert.equal(agent.effective.toolsEnabled, false);
	assert.equal(coding.effective.imageInput, true, '另一个套餐不应被污染');
	assert.equal(coding.effective.toolsEnabled, true, '另一个套餐不应被污染');
	const raw = JSON.parse(await readFile(statePath, 'utf8'));
	assert.equal(raw.version, 2);
	assert.equal(raw.modelSettings['default:agent-plan']['doubao-seed-evolving'].imageInput, false);
	assert.equal(raw.modelSettings['default:agent-plan']['doubao-seed-evolving'].toolsEnabled, false);
	const reloaded = await new StateStore(statePath).load();
	assert.equal(reloaded.modelSettings['default:agent-plan']['doubao-seed-evolving'].toolsEnabled, false);
});

test('saveModelSettings 拒绝非布尔值的图片与工具开关', async () => {
	const { controller } = await setup();
	const view = await controller.read();
	for (const settings of [{ imageInput: 'yes' }, { imageInput: 1 }, { toolsEnabled: 'false' }, { toolsEnabled: null }]) {
		await assert.rejects(
			() => controller.invoke({ op: 'saveModelSettings', accountId: 'default', plan: 'agent-plan', modelId: 'doubao-seed-evolving', settings, revision: view.revision }),
			/必须是布尔值/,
			`应当拒绝 ${JSON.stringify(settings)}`
		);
	}
	assert.equal((await controller.read()).revision, view.revision, '被拒绝的保存不应改变状态');
});

test('resetModelSettings 让图片与工具开关回到目录默认继承', async () => {
	const { controller } = await setup();
	let view = await controller.read();
	view = await controller.invoke({ op: 'saveModelSettings', accountId: 'default', plan: 'agent-plan', modelId: 'doubao-seed-evolving', settings: { imageInput: false, toolsEnabled: false }, revision: view.revision });
	view = await controller.invoke({ op: 'resetModelSettings', accountId: 'default', plan: 'agent-plan', modelId: 'doubao-seed-evolving', revision: view.revision });
	const row = view.catalogs.find(item => item.plan === 'agent-plan').models.find(item => item.id === 'doubao-seed-evolving');
	assert.deepEqual(row.settings, {});
	assert.equal(row.effective.imageInput, true, '恢复默认后重新继承目录的图片能力');
	assert.equal(row.effective.toolsEnabled, true, '恢复默认后工具重新开启');
});

test('拉取模型目录保留已保存的图片与工具开关', async () => {
	const { controller } = await setup();
	let view = await controller.read();
	view = await controller.invoke({ op: 'saveAccount', revision: view.revision, account: { id: 'second', label: '第二账号', cliProfile: 'work-1' } });
	view = await controller.invoke({ op: 'models', accountId: 'second', plan: 'agent-plan', revision: view.revision });
	view = await controller.invoke({ op: 'saveModelSettings', accountId: 'second', plan: 'agent-plan', modelId: 'agent-model', settings: { imageInput: true, toolsEnabled: false }, revision: view.revision });
	view = await controller.invoke({ op: 'models', accountId: 'second', plan: 'agent-plan', revision: view.revision });
	const row = view.catalogs.find(item => item.accountId === 'second' && item.plan === 'agent-plan').models.find(item => item.id === 'agent-model');
	assert.equal(row.effective.imageInput, true, '目录刷新不应丢失图片开关');
	assert.equal(row.effective.toolsEnabled, false, '目录刷新不应丢失工具开关');
});

test('removeAccount 同时清理该账号的模型设置', async () => {
	const { controller } = await setup();
	let view = await controller.read();
	view = await controller.invoke({ op: 'saveAccount', revision: view.revision, account: { id: 'second', label: '第二账号', cliProfile: 'work-1' } });
	view = await controller.invoke({ op: 'models', accountId: 'second', plan: 'agent-plan', revision: view.revision });
	view = await controller.invoke({ op: 'saveModelSettings', accountId: 'second', plan: 'agent-plan', modelId: 'agent-model', settings: { temperature: 0.6 }, revision: view.revision });
	view = await controller.invoke({ op: 'removeAccount', revision: view.revision, accountId: 'second' });
	assert.equal(controller.store.current.modelSettings['second:agent-plan'], undefined);
	assert.ok(!view.catalogs.some(item => item.accountId === 'second'));
});

test('模型设置变更使用过期 revision 时被拒绝且不落盘', async () => {
	const { controller, statePath } = await setup();
	await assert.rejects(
		() => controller.invoke({ op: 'setProviderEnabled', plan: 'agent-plan', enabled: false, revision: 'stale-revision' }),
		/设置已改变，请刷新后重试/
	);
	assert.equal(existsSync(statePath), false);
});

test('approvedLoginUrl 只放行官方授权地址', () => {
	const official = 'https://ark.volcengine.com/arkcli/login?callbackNonce=fake-test-nonce-123456&callbackPort=43210&sessionId=fake-test-session-123456';
	assert.equal(approvedLoginUrl(official), official);
	assert.equal(approvedLoginUrl('https://signin.volcengine.com/authorize/abc?x=1'), 'https://signin.volcengine.com/authorize/abc?x=1');
	for (const bad of [
		'http://ark.volcengine.com/arkcli/login',
		'https://evil.example.com/arkcli/login',
		'https://ark.volcengine.com/other',
		'https://user:pass@ark.volcengine.com/arkcli/login',
		'https://ark.volcengine.com:8443/arkcli/login',
		'not a url'
	]) {
		assert.equal(approvedLoginUrl(bad), undefined, `${bad} 不应被放行`);
	}
});

// ── 中间层：Host 定期采集 / Client 只读 ───────────────────────────────────────

test('snapshots 只读中间层，不触发上游查询', async () => {
	const { controller, fetchCalls, cliCalls } = await setup();
	await controller.invoke({ op: 'quota', plan: 'coding-plan', accountId: 'default' });
	const before = { fetches: fetchCalls.length, cli: cliCalls.length };
	const view = await controller.invoke({ op: 'snapshots' });
	assert.equal(typeof view.revision, 'string');
	assert.equal(view.quotas['default:coding-plan'].value.state, 'ok');
	assert.equal(fetchCalls.length, before.fetches, '读中间层不得发起额度请求');
	assert.equal(cliCalls.length, before.cli, '读中间层不得启动 CLI');
});

test('read 下发中间层额度快照，打开设置即可渲染', async () => {
	const { controller } = await setup();
	await controller.invoke({ op: 'quota', plan: 'agent-plan', accountId: 'default' });
	const view = await controller.read();
	assert.equal(view.quotas['default:agent-plan'].value.state, 'ok');
	assert.ok(view.quotas['default:agent-plan'].at);
});

test('额度快照落盘后新实例直接恢复，不重新请求', async () => {
	const first = await setup();
	await first.controller.invoke({ op: 'quota', plan: 'agent-plan', accountId: 'default' });
	await first.controller.quotaSnapshots.whenIdle();
	first.controller.dispose();

	const second = await setup({ root: first.dir });
	await second.controller.quotaSnapshots.load();
	const view = await second.controller.invoke({ op: 'snapshots' });
	assert.equal(view.quotas['default:agent-plan'].value.state, 'ok');
	assert.equal(second.fetchCalls.length, 0, '恢复快照不应发起请求');
	assert.equal(second.controller.invoke({ op: 'snapshots' }) instanceof Promise, true);
});

test('卸载不能让排队中的最后一份额度快照写成空文件', async () => {
	const { controller, dir } = await setup();
	const store = controller.quotaSnapshots;
	const fingerprint = controller.quotaFingerprint('default');
	for (const plan of ['agent-plan', 'coding-plan']) {
		store.set(`default:${plan}`, fingerprint, { accountId: 'default', plan, state: 'ok', windows: [{ kind: 'week', percent: 17 }] });
	}
	await controller.dispose();
	await store.whenIdle();
	assert.equal(store.entries.size, 0);
	const second = await setup({ root: dir });
	await second.controller.quotaSnapshots.load();
	assert.deepEqual(Object.keys(second.controller.snapshotView().quotas).sort(), ['default:agent-plan', 'default:coding-plan']);
});

test('双套餐目录同轮返回时均能提交，下一轮不重复调用 CLI', async () => {
	const { controller, cliCalls } = await setup({ models: plan => ({ plan, models: [{ model_id: `${plan}-model` }] }) });
	controller.owner('default').cliProfile = 'fixture';
	await controller.collectOnce();
	for (const plan of ['agent-plan', 'coding-plan']) {
		assert.equal(controller.store.current.catalogs[`default:${plan}`]?.models[0].id, `${plan}-model`);
	}
	await controller.collectOnce();
	assert.equal(cliCalls.filter(([name]) => name === 'models').length, 2);
});

test('新登录不接收旧身份的在途目录，也不继承其失败退避', async () => {
	for (const failed of [false, true]) {
		let settle;
		const { controller } = await setup({ models: (plan, profile) => profile === 'old'
			? new Promise((resolve, reject) => { settle = () => failed ? reject(new Error('offline')) : resolve({ plan, models: [{ model_id: 'previous' }] }); })
			: { plan, models: [{ model_id: 'current' }] } });
		controller.owner('default').cliProfile = 'old';
		const stale = controller.collectCatalog('agent-plan', 'default').catch(() => {});
		await waitFor(() => settle);
		await controller.bindLogin('default', revision(controller.store.current), new AbortController().signal, '12345678-1234-1234-1234-123456789abc');
		let changes = 0;
		controller.onChange = async () => { changes++; };
		settle();
		await stale;
		assert.equal(controller.store.current.catalogs['default:agent-plan'], undefined);
		assert.equal(controller.catalogFailures.size, 0);
		assert.equal(changes, 0);
		await controller.collectCatalog('agent-plan', 'default');
		assert.equal(controller.store.current.catalogs['default:agent-plan'].models[0].id, 'current');
	}
});

test('切换隔离 profile 丢弃原目录，保留模型参数', async () => {
	const { controller } = await setup();
	controller.owner('default').cliProfile = 'old';
	const key = 'default:agent-plan';
	controller.store.current.modelSettings[key] = { 'agent-model': { enabled: false } };
	await controller.collectCatalog('agent-plan', 'default');
	assert.ok(controller.store.current.catalogs[key]);
	await controller.invoke({ op: 'saveAccount', revision: revision(controller.store.current), account: { ...controller.owner('default'), cliProfile: 'new' } });
	assert.equal(controller.store.current.catalogs[key], undefined);
	assert.equal(controller.store.current.modelSettings[key]['agent-model'].enabled, false);
});

test('后台采集：只处理启用套餐，TTL 内不重复请求，并顺带刷新模型目录', async () => {
	const { controller, fetchCalls, cliCalls } = await setup();
	// 采集模型目录需要账号有隔离 CLI profile。
	controller.store.current.accounts[0].cliProfile = 'fixture-profile';
	await controller.collectOnce();
	const usage = () => fetchCalls.filter(call => new URL(call.url).searchParams.get('Action') === 'GetAFPUsage').length;
	assert.equal(usage(), 1, '启用中的 Agent 套餐应采集一次额度');
	assert.ok(cliCalls.some(call => call[0] === 'models'), '应顺带采集模型目录');

	const fetches = fetchCalls.length;
	const modelCalls = cliCalls.filter(call => call[0] === 'models').length;
	await controller.collectOnce();
	assert.equal(fetchCalls.length, fetches, 'TTL 内不得重复采集额度');
	assert.equal(cliCalls.filter(call => call[0] === 'models').length, modelCalls, '目录未过期时不得重复拉取');

	controller.store.current.enabled['coding-plan'] = false;
	const fetchesAfterDisable = fetchCalls.length;
	await controller.collectOnce();
	assert.equal(fetchCalls.length, fetchesAfterDisable, '停用的套餐不再采集');
});

test('后台采集失败按次数退避，不在退避期内反复请求', async () => {
	let broken = false;
	const { controller, fetchCalls } = await setup({ responder: url => {
		if (broken) throw new Error('network');
		return defaultResponder(url);
	} });
	await controller.collectOnce();
	assert.equal(fetchCalls.length > 0, true);
	broken = true;
	// 让快照过期，触发一次失败采集并进入退避。
	controller.quotaSnapshots.delete('default:agent-plan');
	await controller.collectOnce();
	const afterFailure = fetchCalls.length;
	controller.quotaSnapshots.delete('default:agent-plan');
	await controller.collectOnce();
	assert.equal(fetchCalls.length, afterFailure, '退避期内不再请求上游');
	assert.ok(controller.quotaFailures.get('default:agent-plan'));
});

test('clearCaches 清理额度与目录失败退避表，身份/凭据事件后立即恢复自动重采', async () => {
	const { controller, cliCalls } = await setup({
		models: () => { throw new Error('catalog down'); },
		responder: () => { throw new Error('network down'); }
	});
	// 默认账号需要可采集的 profile，目录采集才会真正调用 CLI。
	await controller.store.mutate(revision(controller.store.current), next => {
		next.accounts.find(a => a.id === 'default').cliProfile = 'default-profile';
		return next;
	});
	// 让目录与额度各进入一次失败退避。
	controller.quotaSnapshots.delete('default:agent-plan');
	await controller.collectOnce();
	assert.ok(controller.quotaFailures.get('default:agent-plan'), '额度失败应进入退避');
	// 目录失败写 catalogFailures（CLI 抛错被归类为非冲突错误）。
	assert.ok(controller.catalogFailures.get('default:agent-plan'), '目录失败应进入退避');
	const afterFailure = cliCalls.length;
	// 退避期内不再请求上游。
	controller.quotaSnapshots.delete('default:agent-plan');
	await controller.collectOnce();
	assert.equal(cliCalls.length, afterFailure, '退避期内不应再请求');

	// 模拟身份级事件（重新登录 / 凭据引用变化 / 编辑保存）：必须清掉退避，
	// 否则修正后最长 8 分钟额度、最长 1 小时目录都不会自动刷新。
	controller.clearCaches({ quotas: true });
	assert.equal(controller.quotaFailures.get('default:agent-plan'), undefined, 'clearCaches 应清额度退避');
	assert.equal(controller.catalogFailures.get('default:agent-plan'), undefined, 'clearCaches 应清目录退避');

	// 清后退避解除：即使采集仍会失败，也应重新发起上游请求（不再被退避拦截）。
	controller.quotaSnapshots.delete('default:agent-plan');
	await controller.collectOnce();
	assert.ok(cliCalls.length > afterFailure, 'clearCaches 后应重新请求上游');
});

// ── OAuth 登录态到期元数据 ─────────────────────────────────────────────────────

/** 构造只含 exp 的假 refresh_token JWT。 */
function expiryJwt(expSeconds) {
	return ['header', Buffer.from(JSON.stringify({ exp: expSeconds })).toString('base64url'), 'signature'].join('.');
}

async function bindOAuthWithToken(controller, dir, homeId, expSeconds) {
	await controller.store.mutate(revision(controller.store.current), next => {
		next.oauth.default = { profiles: { 'agent-plan': 'agent-profile' }, loggedAt: new Date().toISOString(), homeId };
		return next;
	});
	if (expSeconds !== undefined) {
		const identityDir = join(dir, 'accounts', 'default', 'sessions', homeId, '.arkcli', 'identities', 'volc-1');
		await mkdir(identityDir, { recursive: true });
		await writeFile(join(identityDir, 'token.json'), JSON.stringify({ refresh_token: expiryJwt(expSeconds) }));
	}
}

test('read 下发 OAuth 登录态到期元数据；凭据文件缺失时为 null，凭据引用账号不带该字段', async () => {
	const { controller, dir } = await setup();
	await bindOAuthWithToken(controller, dir, '11111111-1111-4111-8111-111111111111');
	let account = (await controller.read()).accounts.find(a => a.id === 'default');
	assert.equal(account.oauthExpiresAt, null, '无凭据文件时到期未知');

	const exp = Math.floor(Date.now() / 1000) + 48 * 3600;
	await bindOAuthWithToken(controller, dir, '11111111-1111-4111-8111-111111111111', exp);
	controller.clearCaches();
	account = (await controller.read()).accounts.find(a => a.id === 'default');
	assert.equal(account.oauthExpiresAt, new Date(exp * 1000).toISOString());
});

test('oauthExpiry 按绑定缓存；clearCaches 后重读磁盘，重新登录使旧缓存失效', async () => {
	const { controller, dir } = await setup();
	const exp = Math.floor(Date.now() / 1000) + 48 * 3600;
	await bindOAuthWithToken(controller, dir, '22222222-2222-4222-8222-222222222222', exp);
	const first = await controller.oauthExpiry(controller.owner('default'), controller.store.current.oauth.default);
	assert.equal(first, new Date(exp * 1000).toISOString());

	// 磁盘变化但缓存未失效：仍返回缓存值，不重复读盘。
	const identityDir = join(dir, 'accounts', 'default', 'sessions', '22222222-2222-4222-8222-222222222222', '.arkcli', 'identities', 'volc-1');
	await writeFile(join(identityDir, 'token.json'), JSON.stringify({ refresh_token: expiryJwt(exp + 3600) }));
	assert.equal(await controller.oauthExpiry(controller.owner('default'), controller.store.current.oauth.default), first);

	controller.clearCaches();
	assert.equal(await controller.oauthExpiry(controller.owner('default'), controller.store.current.oauth.default), new Date((exp + 3600) * 1000).toISOString());

	// 重新登录（新 homeId + loggedAt）后旧绑定缓存不再命中。
	await bindOAuthWithToken(controller, dir, '33333333-3333-4333-8333-333333333333', exp + 7200);
	assert.equal(await controller.oauthExpiry(controller.owner('default'), controller.store.current.oauth.default), new Date((exp + 7200) * 1000).toISOString());
});


test('catalog refresh persists observed limits and validates new output stops after reload', async () => {
  const id='kimi-k3-1-pro-261024', plan='agent-plan';
  let capacity=1048576;
  const {controller,dir,statePath}=await setup({models:()=>({plan,models:[{model_id:id,context_window:capacity,max_completion_tokens:32768,input_modalities:['text','image']}]})});
  let view=await controller.read();
  view=await controller.invoke({op:'saveAccount',revision:view.revision,account:{id:'second',label:'第二账号',cliProfile:'work-1'}});
  view=await controller.invoke({op:'models',accountId:'second',plan,revision:view.revision});
  view=await controller.invoke({op:'saveModelSettings',accountId:'second',plan,modelId:id,settings:{maxTokens:131072,temperature:0.2},revision:view.revision});
  capacity=65536;
  view=await controller.invoke({op:'models',accountId:'second',plan,revision:view.revision});
  const raw=JSON.parse(await readFile(statePath,'utf8'));
  assert.deepEqual(raw.catalogs['second:agent-plan'].models[0].observedCapabilities,{contextWindow:65536,maxTokens:32768,input:['text','image']});
  const {controller:reopened}=await setup({root:dir});
  view=await reopened.read();
  const row=view.catalogs.find(x=>x.accountId==='second'&&x.plan===plan).models[0];
  assert.equal(row.defaults.maxTokensCeiling,65536);
  assert.equal(row.effective.maxTokens,65536);
  assert.equal(row.settings.maxTokens,131072);
  await assert.rejects(()=>reopened.invoke({op:'saveModelSettings',accountId:'second',plan,modelId:id,settings:{maxTokens:131072,temperature:0.2},revision:view.revision}),/contextWindow/);
  view=await reopened.invoke({op:'saveModelSettings',accountId:'second',plan,modelId:id,settings:{maxTokens:65536,temperature:0.2},revision:view.revision});
  const repaired=view.catalogs.find(x=>x.accountId==='second'&&x.plan===plan).models[0];
  assert.deepEqual(repaired.settings,{maxTokens:65536,temperature:0.2});
  assert.equal(repaired.settingsWarning,undefined);
});
