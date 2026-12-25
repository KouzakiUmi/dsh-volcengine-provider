import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { cliEnvironment, parseCliFailure } from './cli.mjs';
import { extractLoginUrl } from './login-url.mjs';

const ACTIVE = new Set(['launching', 'waiting', 'verifying']);
/** 官方 SSO 页面给出的一次性授权码文本（字母数字与 + / = - _ 字符），限制长度，避免把任意文本塞进 CLI argv。 */
const CODE_PATTERN = /^[A-Za-z0-9+/=_-]{8,4096}$/;

/**
 * 拥有官方 CLI 的无浏览器两段式登录任务。
 * 插件不启动浏览器、不拦截系统 opener、不接触 token 端点；授权码只在内存中
 * 交给 CLI 子进程，不写入状态、日志或下发给设置页。
 */
export class ArkOAuth {
  constructor({ spawn, onSuccess, onUpdateRequired = () => {}, timeoutMs = 10 * 60_000 }) {
    Object.assign(this, { spawn, onSuccess, onUpdateRequired, timeoutMs });
    this.current = null; this.disposed = false;
  }
  get active() { return ACTIVE.has(this.current?.public.state); }
  status() {
    return this.current
      ? structuredClone(this.current.public)
      : { jobId: null, accountId: null, state: 'idle', message: '', url: null };
  }
  start({ accountId, executable, home, homeId, revision }) {
    if (this.disposed) throw new Error('插件已卸载');
    if (this.active) throw new Error('已有登录正在进行，请先完成或取消');
    const job = {
      public: { jobId: randomUUID(), accountId, state: 'launching', message: '正在启动官方无浏览器登录', url: null },
      home, homeId, revision, controller: new AbortController(), bytes: 0
    };
    this.current = job;
    job.timer = setTimeout(() => this.finish(job, 'error', '登录超时，请重新开始'), this.timeoutMs);
    job.done = this.run(job, executable);
    return this.status();
  }
  alive(job) { return this.current === job && (!this.disposed || job.committing) && !job.controller.signal.aborted; }
  finish(job, state, message) {
    if (!this.alive(job)) return;
    clearTimeout(job.timer);
    delete job.public.committing;
    Object.assign(job.public, { state, message, url: null });
    job.controller.abort();
    if (job.process && job.process.exitCode === null) job.process.kill();
    job.codeResolve = undefined;
  }
  /** 运行一条官方 CLI 命令，收集受限长度的输出文本（Phase 1 需要解析登录链接）。 */
  async command(job, executable, args, env) {
    if (!this.alive(job)) throw new Error('登录已结束');
    return new Promise((resolve, reject) => {
      const child = this.spawn(executable, args, {
        cwd: job.home, env, windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'], signal: job.controller.signal
      });
      job.process = child;
      let stdout = '', stderr = '';
      const abort = () => reject(new Error('登录已结束'));
      job.controller.signal.addEventListener('abort', abort, { once: true });
      const collect = (chunk, isErr) => {
        if (!this.alive(job)) return;
        job.bytes += Buffer.byteLength(chunk);
        if (job.bytes > 1024 * 1024) { this.finish(job, 'error', '登录输出异常，已停止'); return; }
        if (isErr) stderr += chunk.toString('utf8');
        else stdout += chunk.toString('utf8');
      };
      child.stdout?.on('data', chunk => collect(chunk, false));
      child.stderr?.on('data', chunk => collect(chunk, true));
      child.once('error', () => { job.controller.signal.removeEventListener('abort', abort); reject(new Error('无法启动 ArkCli')); });
      child.once('close', code => {
        job.controller.signal.removeEventListener('abort', abort);
        if (job.process === child) job.process = undefined;
        // 官方 CLI 的错误分支也可能以退出码 0 返回（输出 {"ok":false}），成功必须两者都满足。
        const output = `${stdout}\n${stderr}`;
        const updateRequired = [stderr, stdout].some(stream =>
          (parseCliFailure(stream) ?? stream.split(/\r?\n/u).map(parseCliFailure).find(Boolean))?.type === 'update_execution_boundary');
        if (updateRequired) reject(Object.assign(new Error('ArkCli 要求更新'), { code: 'ARKCLI_UPDATE_REQUIRED' }));
        else if (code === 0 && this.alive(job) && !/"ok"\s*:\s*false/.test(output)) resolve(output);
        else reject(new Error('ArkCli 命令未完成'));
      });
    });
  }
  waitForCode(job) {
    return new Promise((resolve, reject) => {
      job.codeResolve = resolve;
      job.controller.signal.addEventListener('abort', () => reject(new Error('登录已结束')), { once: true });
    });
  }
  submitCode(jobId, code) {
    const job = this.current;
    if (!job || job.public.jobId !== jobId || job.public.state !== 'waiting') throw new Error('当前没有等待授权码的登录任务');
    const trimmed = typeof code === 'string' ? code.trim() : code;
    if (typeof trimmed !== 'string' || !CODE_PATTERN.test(trimmed)) throw new Error('授权码格式不正确');
    // 先收起输入入口，避免同一任务的第二次提交覆盖或滞留在内存中。
    Object.assign(job.public, { state: 'verifying', url: null, message: '正在通过官方 CLI 交换授权码' });
    job.codeResolve(trimmed);
    job.codeResolve = undefined;
    return this.status();
  }
  async run(job, executable) {
    let phase = 'link';
    try {
      await mkdir(job.home, { recursive: true, mode: 0o700 });
      if (!this.alive(job)) return;
      const env = cliEnvironment(job.home);
      // Phase 1：`auth login volc-sso --no-browser` 打印跨设备登录链接、把 PKCE session 落盘到
      // 隔离目录后退出（真机 ArkCli 1.0.37 验证）。注意与官方随包文档的说法相反：实测
      // `auth login --no-browser`（非 TTY）打印 callbackPort URL 后不退出、持续等待本地
      // 回调并阻塞；以实测行为为准，故 Phase 1 必须用 volc-sso 形态。
      const phase1 = await this.command(job, executable, ['auth', 'login', 'volc-sso', '--no-browser'], env);
      if (!this.alive(job)) return;
      const url = extractLoginUrl(phase1);
      if (!url) throw new Error('CLI 未输出可核验的官方登录链接');
      job.public.url = url;
      job.public.state = 'waiting';
      job.public.message = '请在任意设备的浏览器打开官方登录链接完成 SSO，把页面显示的授权码粘贴到下方提交';
      if (!this.alive(job)) return;
      // 授权码直接交给当前等待者，不挂在任务对象上。
      const code = await this.waitForCode(job);
      if (!this.alive(job) || !code) return;
      phase = 'exchange';
      // Phase 2：官方 CLI 用落盘 session + 授权码完成交换（官方 next_command 形态），凭据由 encrypted-file 管理。
      await this.command(job, executable, ['auth', 'login', '--no-browser', '--code', code, '--credential-store', 'encrypted-file'], env);
      if (!this.alive(job)) return;
      job.public.message = '正在核验登录身份和可用的个人套餐';
      try {
        await this.onSuccess(job.public.accountId, job.revision, job.controller.signal, job.homeId, () => {
          // 排队和写临时文件时仍可取消。开始原子替换之后只接受真实提交结果。
          job.committing = true;
          job.public.committing = true;
          clearTimeout(job.timer);
          job.public.message = '正在保存已核验的身份，已无法取消';
        });
        if (this.alive(job)) this.finish(job, 'success', '已保存核验通过的套餐绑定，可在账号卡片查看。');
      } catch {
        if (job.committing) job.public.errorKind = 'binding-save-unconfirmed';
        this.finish(job, 'error', job.committing
          ? '登录身份已核验，但保存结果未确认。请刷新状态，核对账号绑定后再决定是否重试。'
          : '订阅身份核验失败或账号设置已改变，请刷新状态后重试。');
      }
    } catch (error) {
      if (!this.alive(job)) return;
      if (error.code === 'ARKCLI_UPDATE_REQUIRED') {
        this.onUpdateRequired(executable);
        job.public.errorKind = 'arkcli-update-required';
        this.finish(job, 'error', '当前 ArkCli 版本已被官方停止执行登录命令。请更新 ArkCli，再重新生成登录链接。');
      } else this.finish(job, 'error', phase === 'link'
        ? '未能生成官方登录链接。请检查 ArkCli 是否支持跨设备登录，以及 DSH Host 的网络和目录权限。'
        : '授权码交换未完成。请检查是否使用本次链接对应的授权码，再重新登录。');
    }
  }
  cancel(jobId) {
    if (this.active && this.current.public.jobId === jobId && !this.current.committing) this.finish(this.current, 'cancelled', '登录已取消；已由 CLI 写入的隔离凭据不会自动删除');
    return this.status();
  }
  dispose() { if (this.active && !this.current.committing) this.finish(this.current, 'cancelled', '插件已卸载'); this.disposed = true; }
}
