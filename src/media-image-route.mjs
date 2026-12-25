// 原始图片文件附件的受控回源：GET /plugins/dsh-volcengine-provider/image/file?…
// 引用由工具结果公开给当前会话；路由只接受回环来源与同源/宿主 Origin。
import { imageFileReference } from './media-config.mjs';

export const IMAGE_FILE_PATH = '/plugins/dsh-volcengine-provider/image/file';

function fail(response, status, error) {
  response.statusCode = status;
  response.setHeader('content-type', 'application/json; charset=utf-8');
  response.setHeader('cache-control', 'no-store');
  response.setHeader('x-content-type-options', 'nosniff');
  response.end(JSON.stringify({ error }));
  // 返回响应便于调用方与测试断言实际状态，handler 的返回类型仍是 void。
  return response;
}

function loopbackHostname(hostHeader) {
  const value = String(hostHeader ?? '').trim().toLowerCase();
  const host = value.startsWith('[') ? value.slice(1, value.indexOf(']')) : value.split(':')[0];
  return ['127.0.0.1', 'localhost', '::1'].includes(host) ? host : undefined;
}

export function isTrustedRequest(remoteAddress, headers, method) {
  const remote = String(remoteAddress ?? '');
  if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(remote)) return false;
  if (!loopbackHostname(headers?.host)) return false;
  const origin = typeof headers?.origin === 'string' ? headers.origin : undefined;
  const site = typeof headers?.['sec-fetch-site'] === 'string' ? headers['sec-fetch-site'] : undefined;
  if (site === 'cross-site') return false;
  if (origin === 'dsh-app://app') return true;
  if (String(method ?? 'GET').toUpperCase() === 'GET' && origin === undefined) return true;
  try { return new URL(origin).host === new URL(`http://${headers.host}`).host; }
  catch { return false; }
}

/**
 * 宿主准入：宿主 `connection.requestRejection` 同时施加 Host/Origin 围栏与
 * 浏览器/API 凭据校验，是本路由的第一道闸门；本地回环与 Origin 检查是第二道。
 * 宿主未装载该服务时返回 undefined，交给本地检查继续把关，插件仍可工作。
 * @param {unknown} connection 宿主 connection 服务，可能缺失。
 * @param {Record<string, unknown>} headers 本次请求头。
 * @returns {401 | 403 | undefined} 拒绝状态，或 undefined 表示可以继续。
 */
export function hostRejection(connection, headers) {
  if (typeof connection?.requestRejection !== 'function') return undefined;
  try {
    const rejection = connection.requestRejection({ headers });
    return rejection === 401 || rejection === 403 ? rejection : undefined;
  } catch {
    // 准入判定本身失败时按拒绝处理，不把请求交给后续检查。
    return 403;
  }
}

function readReference(url) {
  const keys = ['attachmentId', 'name', 'bytes', 'mediaType'];
  if (keys.some(key => url.searchParams.getAll(key).length !== 1)) return undefined;
  const mediaType = url.searchParams.get('mediaType');
  const ref = imageFileReference({
    attachmentId: url.searchParams.get('attachmentId'), name: url.searchParams.get('name'), bytes: url.searchParams.get('bytes')
  }, mediaType);
  return ref ? { ref, mediaType } : undefined;
}

function safeName(name) {
  return name.replace(/[^\w.-]+/gu, '_').slice(0, 120) || 'image.bin';
}

/**
 * 背压等待与中断竞争：客户端断开（close/error）或插件卸载（abort）时，
 * drain 永远不会触发，必须让这个等待立刻结束，否则 handler 永久挂起，
 * 泄漏 TCP 连接与宿主 readFileStream 的文件描述符。
 */
function awaitBackpressure(response, signal) {
  return new Promise(resolve => {
    if (signal.aborted) return resolve();
    const finish = () => {
      response.off('drain', finish);
      signal.removeEventListener('abort', finish);
      resolve();
    };
    response.once('drain', finish);
    signal.addEventListener('abort', finish);
  });
}

export function registerImageFileRoute(webCtx, options) {
  const active = new Set();
  let disposed = false;
  const unregister = webCtx.webServer.register({
    kind: 'exact', path: IMAGE_FILE_PATH,
    async handler(request, response) {
      // 宿主准入先行：与官方插件同口径，未认证请求不进入本地判定与附件读取。
      const rejection = hostRejection(options.resolveConnection?.(), request.headers);
      if (rejection !== undefined) return fail(response, rejection, rejection === 401 ? 'unauthorized' : 'forbidden');
      const method = String(request.method ?? 'GET').toUpperCase();
      if (method !== 'GET') return fail(response, 405, 'method not allowed');
      if (!isTrustedRequest(request.socket?.remoteAddress, request.headers, method)) return fail(response, 403, 'forbidden');
      if (disposed) return fail(response, 503, 'plugin disposed');
      const parsed = readReference(new URL(request.url ?? '', 'http://localhost'));
      if (!parsed) return fail(response, 400, '图片附件参数不合法');
      const attachments = options.resolveAttachments();
      if (!attachments || typeof attachments.readFileStream !== 'function') return fail(response, 503, '附件服务不可用');
      if (response.destroyed || response.writableEnded) return;
      const controller = new AbortController();
      const { signal } = controller;
      const stop = () => controller.abort();
      response.once('close', stop);
      response.once('error', stop);
      active.add(controller);
      try {
        const stream = await attachments.readFileStream(parsed.ref, signal);
        signal.throwIfAborted();
        response.statusCode = 200;
        response.setHeader('content-type', parsed.mediaType);
        response.setHeader('content-length', String(parsed.ref.bytes));
        response.setHeader('cache-control', 'private, max-age=3600');
        response.setHeader('x-content-type-options', 'nosniff');
        const disposition = new URL(request.url ?? '', 'http://localhost').searchParams.get('download') === '1' ? 'attachment' : 'inline';
        response.setHeader('content-disposition', `${disposition}; filename="${safeName(parsed.ref.name)}"`);
        let total = 0;
        for await (const chunk of stream) {
          signal.throwIfAborted();
          total += chunk.byteLength;
          if (total > parsed.ref.bytes) throw new Error('图片附件超出声明长度');
          if (!response.write(chunk)) await awaitBackpressure(response, signal);
          signal.throwIfAborted();
        }
        signal.throwIfAborted();
        if (total !== parsed.ref.bytes) throw new Error('图片附件长度不一致');
        response.end();
      } catch {
        if (response.destroyed || response.writableEnded) return;
        if (!signal.aborted && !response.headersSent) fail(response, 500, '附件读取失败');
        else response.destroy();
      } finally {
        response.off('close', stop);
        response.off('error', stop);
        active.delete(controller);
        controller.abort();
      }
    }
  });
  return () => {
    disposed = true;
    for (const controller of active) controller.abort();
    unregister();
  };
}
