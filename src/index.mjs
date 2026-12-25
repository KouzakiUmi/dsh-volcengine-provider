import { join } from 'node:path';
import { homedir } from 'node:os';
import z from '@deepseek-ai/schemastery';
import { credentialRef } from '@deepseek-ai/dsh-credentials';
import { launchEnvironmentOf } from '@deepseek-ai/dsh-launch-environment';
import { LlmAdapter, LlmError, resolveImageAttachmentAccess, resolveRetryPolicy } from '@deepseek-ai/dsh-llm';
import { PiAiAdapter } from '@deepseek-ai/dsh-llm-pi-ai';
import { InMemoryCredentialStore } from '@earendil-works/pi-ai';
import { anthropicMessagesApi } from '@earendil-works/pi-ai/api/anthropic-messages.lazy';
import { TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol';
import { ArkController } from './manager.mjs';
import { ROUTES, PLANS } from './state.mjs';
import { profilesFor, getModelRows, resolveConsumption } from './catalog.mjs';
import { arkRemote } from './remote.mjs';
import { rateBadge } from './rate-badge.mjs';
import { captureModelDefaults, getModelDefaults, applyModelDefaults, describeModelDefaults } from './model-defaults.mjs';
import { createAdapterLease, leasedStream } from './adapter-lease.mjs';
import { createArkAdapter } from './ark-adapter.mjs';
import { createAttachmentIndex } from './attachment-index.mjs';
import { mediaToolEnabled } from './media.mjs';
import { registerVolcImagineTool } from './media-image.mjs';
import { registerImageFileRoute } from './media-image-route.mjs';

export const name = 'dsh-volcengine-provider';
export const inject = ['llm'];
export const Config = z.object({
  statePath: z.string().description('账号元数据文件（不存密钥）；默认使用用户目录').default(''),
  arkCliPath: z.string().description('可选：官方 ArkCli 原生可执行文件绝对路径').default('')
});
export function apply(ctx, config) {
  const root = config.statePath || join(homedir(), '.dsh', 'dsh-volcengine-provider', 'state.json');
  const controller = new ArkController({ statePath: root, arkCliPath: config.arkCliPath, credentialWriter: () => {
    const credentials = ctx.get('credentials');
    if (typeof credentials?.set !== 'function' || typeof credentials?.unset !== 'function') return undefined;
    return { set: (ref, value) => credentials.set(credentialRef(ref), value), unset: ref => credentials.unset(credentialRef(ref)) };
  }, resolveRef: async ref => {
    const credentials = ctx.get('credentials');
    const value = credentials ? (await credentials.resolve(credentialRef(ref)))?.value : launchEnvironmentOf(ctx).get(ref)?.value;
    return typeof value === 'string' && value.length ? value : undefined;
  } });
  let registration, currentGeneration;
  const generations = new Set();
  // 会话图片附件索引：让图片工具在模型只给出 sha256（或 session-latest）时自动补全参数。
  const attachmentIndex = createAttachmentIndex();
  const finalizers = new FinalizationRegistry(release => {
    void release().catch(() => ctx.logger.error('旧模型适配器清理失败'));
  });
  function generation() {
    if (!currentGeneration?.adapter || currentGeneration.lease.closed) throw new Error('模型路由未启用');
    return currentGeneration;
  }
  function requestOptions(options, defaults) {
    return {
      ...applyModelDefaults(options, defaults),
      signal: options.signal ? AbortSignal.any([options.signal, controller.life.signal]) : controller.life.signal
    };
  }
  // 请求装配后、发往方舟前登记本次请求里的图片引用；索引失败不得影响模型请求。
  function observeRequestImages(options) {
    try { attachmentIndex.observeRequest({ sessionId: options?.sessionId, messages: options?.messages }); }
    catch { ctx.logger.warn('火山方舟 Provider 无法登记会话图片附件；volc_imagine 将退回显式引用'); }
  }
  async function withGeneration(operation) {
    const held = generation();
    const release = held.lease.retain();
    try { return await operation(held); } finally { await release(); }
  }
  // Each prepared call retains its adapter scope and defaults until consumption or collection.
  class ManagedAdapter extends LlmAdapter {
    providerInfo(provider) { return generation().adapter.providerInfo(provider); }
    providerRetryPolicy(provider) { return generation().adapter.providerRetryPolicy(provider); }
    imageRequestPricing(provider, model) { return generation().adapter.imageRequestPricing(provider, model); }
    imageRequestTarget(provider, model, image) { return generation().adapter.imageRequestTarget(provider, model, image); }
    listModels(provider) { return withGeneration(held => held.adapter.listModels(provider)); }
    resolveModel(provider, model, signal) {
      return withGeneration(async held => describeModelDefaults(await held.adapter.resolveModel(provider, model, signal), getModelDefaults(held.defaults, provider, model)));
    }
    async prepareCall(provider, model, signal) {
      const held = generation();
      const release = held.lease.retain();
      try {
        const defaults = getModelDefaults(held.defaults, provider, model);
        const prepared = await held.adapter.prepareCall(provider, model, signal);
        const token = {};
        let consumed = false;
        const wrapped = {
          ...prepared,
          model: describeModelDefaults(prepared.model, defaults),
          stream: options => {
            if (consumed) throw new Error('已准备的模型请求只能使用一次');
            consumed = true;
            finalizers.unregister(token);
            observeRequestImages(options);
            return leasedStream(() => prepared.stream(requestOptions(options, defaults)), held.lease, release, finalizers);
          }
        };
        finalizers.register(wrapped, release, token);
        return wrapped;
      } catch (error) { await release(); throw error; }
    }
    stream(options) {
      const held = generation();
      const defaults = getModelDefaults(held.defaults, options.provider, options.model);
      observeRequestImages(options);
      return leasedStream(() => held.adapter.stream(requestOptions(options, defaults)), held.lease, undefined, finalizers);
    }
  }
  const managedAdapter = new ManagedAdapter();
  async function refreshAdapters() {
    if (controller.disposed) return;
    const state = structuredClone(controller.store.current);
    const providers = profilesFor(state);
    const nextDefaults = captureModelDefaults(state);
    const routes = Object.keys(providers);
    const factsByProvider = new Map(PLANS.filter(plan => providers[ROUTES[plan]]).map(plan => [
      ROUTES[plan], new Map(getModelRows(state, state.active[plan], plan).map(row => [row.id, row]))
    ]));
    const previous = currentGeneration;
    let nextGeneration, nextAdapter;
    try {
      nextAdapter = await createArkAdapter({ LlmAdapter, LlmError, PiAiAdapter, InMemoryCredentialStore, anthropicMessagesApi, resolveRetryPolicy }, {
        providers, factsByProvider,
        resolveApiKey: async provider => {
          const plan = PLANS.find(value => ROUTES[value] === provider);
          const owner = plan && state.accounts.find(account => account.id === state.active[plan]);
          return owner ? controller.inferenceKey(owner, plan, { binding: state.oauth[owner.id] }) : undefined;
        },
        resolveAttachments: () => ctx.get('attachments'),
        // 模型选择器徽标：只读当前生效倍率，活动结束自动回常规价。
        rateBadgeOf: (provider, modelId) => {
          const plan = PLANS.find(value => ROUTES[value] === provider);
          return plan ? rateBadge(resolveConsumption(plan, modelId)) : undefined;
        },
        resolveImageAccess: (attachments, ref) => {
          try { attachmentIndex.remember(ref); } catch { /* 索引是可选加速，不阻断请求图片解析 */ }
          return resolveImageAttachmentAccess(attachments, hostPath => ctx.get('fs')?.processPathFromHostPath(hostPath), ref);
        }
      });
      if (controller.disposed) { await nextAdapter.dispose(); return; }
      nextGeneration = { adapter: nextAdapter, defaults: nextDefaults };
      nextGeneration.lease = createAdapterLease(async () => {
        try { await nextAdapter.dispose(); } finally { generations.delete(nextGeneration); }
      }, () => ctx.logger.error('旧模型适配器清理失败'));
      generations.add(nextGeneration);
      currentGeneration = nextGeneration;
      try {
        if (registration) registration.replace(routes);
        else if (routes.length) registration = ctx.llm.registerAdapter(routes, managedAdapter);
      } catch (error) { currentGeneration = previous; throw error; }
      controller.appliedAccounts = Object.fromEntries(PLANS.map(plan => {
        const owner = state.accounts.find(a => a.id === state.active[plan]);
        const identity = owner && state.oauth[owner.id]?.identity;
        return [plan, owner && routes.includes(ROUTES[plan])
          ? { id: owner.id, displayName: identity?.name || (identity?.accountId ? `方舟账号 ${identity.accountId}` : owner.label) }
          : null];
      }));
      controller.routingError = undefined;
    } catch {
      if (nextGeneration) await nextGeneration.lease.dispose(); else await nextAdapter?.dispose();
      controller.routingError = '模型路由更新失败；已保留此前可用路由。请检查路由冲突、模型缓存或 Core 兼容性后重试。';
      throw new Error(controller.routingError);
    }
    if (previous) await previous.lease.retire().catch(() => ctx.logger.error('旧模型适配器清理失败'));
  }
  let routingQueue = Promise.resolve();
  const queueRoutingUpdate = () => {
    const operation = routingQueue.then(refreshAdapters).catch(error => {
      controller.routingError ??= '模型缓存或路由校验失败；已保留此前可用路由，请重新拉取模型后重试。';
      throw error;
    });
    routingQueue = operation.catch(() => {});
    return operation;
  };
  controller.onChange = queueRoutingUpdate;
  class ArkService extends TypertRemoteService {
    constructor(scope) { super(scope, 'volcengineProvider'); }
    async invoke(request) { await controller.ready; return controller.invoke(request); }
  }
  ctx.inject(['typert'], scope => scope.effect(() => scope.typert.register({ package: arkRemote.package, face: 'host', schemas: [], model: { services: [], events: [], objects: [] }, invocations: arkRemote.descriptors })));
  ctx.plugin(ArkService);
  ctx.on('credentials/reference-updated', () => controller.clearCaches({ quotas: true }));
  // ── 图片生成工具与原始文件回源：风险确认前置，原始字节不经图片规范化 ──
  const mediaEnabled = key => () => {
    if (controller.disposed) return false;
    try { return mediaToolEnabled(controller.media(), key); }
    catch { return false; }
  };
  const toolContext = {
    enabled: mediaEnabled,
    credentials: accountId => controller.mediaContext().credentials(accountId),
    resolveAttachments: () => ctx.get('attachments'),
    attachmentIndex
  };
  ctx.inject(['tools'], toolCtx => toolCtx.effect(() => {
    const disposeImagine = registerVolcImagineTool(toolCtx, {
      enabled: mediaEnabled('imageTool'),
      credentials: toolContext.credentials,
      defaultModel: () => controller.media().imageModel,
      resolveAttachments: toolContext.resolveAttachments,
      attachmentIndex: toolContext.attachmentIndex
    });
    return disposeImagine;
  }, '火山方舟图片工具'));
  ctx.inject(['webServer'], webCtx => webCtx.effect(() => registerImageFileRoute(webCtx, {
    resolveAttachments: toolContext.resolveAttachments,
    // 宿主 connection 服务可能未装载（精简宿主）；缺失时路由退回本地回环与 Origin 检查。
    resolveConnection: () => webCtx.get('connection')
  }), '火山方舟图片原文件路由'));
  controller.ready = controller.store.load()
    .then(async () => {
      // 中间层先于采集：上次进程的额度快照在首屏就能读，采集失败也不影响设置页。
      await controller.quotaSnapshots.load();
      await queueRoutingUpdate();
      controller.startCollector();
    })
    .catch(() => {
      controller.routingError ??= '初始化失败：请检查账号元数据和模型缓存；原文件未覆盖。';
      ctx.logger.error('火山方舟 Provider 初始化失败；请在设置页查看状态');
    });
  ctx.on('dispose', async () => {
    const flushed = controller.dispose();
    attachmentIndex.clear();
    if (registration) registration();
    const results = await Promise.allSettled([flushed, ...[...generations].map(held => held.lease.dispose())]);
    if (results.some(result => result.status === 'rejected')) ctx.logger.error('模型适配器卸载失败');
  });
}
