// Mount the provider's actual browser bundle with React in Chromium and fake RPC data.
// No DSH bootstrap, provider account, credential, or outbound HTTP request is used.
const assert = require('node:assert/strict');
const { mkdirSync } = require('node:fs');
const path = require('node:path');
const { chromium } = require(require.resolve('playwright-core', {
  paths: [process.env.DSH_TEST_PLAYWRIGHT_ROOT || process.cwd()]
}));

const reactRoot = process.env.DSH_TEST_REACT_ROOT || path.resolve('node_modules');
const reactScript = path.join(reactRoot, 'react/umd/react.development.js');
const domScript = path.join(reactRoot, 'react-dom/umd/react-dom.development.js');
const clientScript = path.resolve('lib/client.js');
const browserPath = process.env.DSH_TEST_BROWSER_EXECUTABLE;

async function main() {
  const browser = await chromium.launch({
    ...(browserPath ? { executablePath: browserPath } : { channel: 'chrome' }),
    headless: true
  });
  try {
    const page = await browser.newPage({ viewport: { width: 900, height: 820 } });
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.route(/^https?:/, route => route.abort());
    await page.route('http://localhost/vcp-fixture', route => route.fulfill({
      contentType: 'text/html', body: '<!doctype html><html><body><main id="root"></main></body></html>'
    }));
    await page.goto('http://localhost/vcp-fixture');
    await page.addScriptTag({ path: reactScript });
    await page.addScriptTag({ path: domScript });
    await page.evaluate(() => { window.loadedProvider = null; window.__ModuleLoader__ = { load: value => { window.loadedProvider = value; } }; });
    await page.addScriptTag({ path: clientScript });
    await page.waitForFunction(() => window.loadedProvider);
    await page.evaluate(() => {
      const snapshot = {
        revision: 'browser-fixture',
        canStoreCredentials: true,
        accounts: [],
        active: { 'agent-plan': null, 'coding-plan': null },
        enabled: { 'agent-plan': false, 'coding-plan': false },
        catalogs: [],
        login: { jobId: null, accountId: null, state: 'idle', message: '', url: null },
        routes: {},
        media: { riskAcknowledged: false, imageTool: false, imageModel: 'doubao-seedream-5-0-pro' },
        quotas: {}
      };
      window.fixtureLoginCalls = [];
      window.fixtureBeginLogin = () => {
        snapshot.accounts.push({ id: 'default', label: '测试账号', authMode: 'references' });
        snapshot.login = { jobId: 'a', accountId: 'default', state: 'waiting', url: 'https://signin.volcengine.com/authorize/volc?state=a' };
      };
      let releaseStatus;
      window.fixtureReleaseStatus = () => releaseStatus?.();
      const service = { async invoke(request) {
        if (request.op === 'read') return { ok: true, value: snapshot };
        if (request.op === 'arkCliStatus') return { ok: true, value: { state: 'ready', version: '1.0.70', platform: 'linux-arm64', source: 'managed' } };
        if (request.op === 'snapshots') return { ok: true, value: { revision: snapshot.revision, quotas: {} } };
        if (request.op === 'loginStatus') {
          if (snapshot.login.jobId === 'b' && snapshot.login.state === 'waiting' && !releaseStatus) {
            await new Promise(resolve => { releaseStatus = resolve; });
          }
          return { ok: true, value: { ...snapshot.login } };
        }
        if (request.op === 'cancelLogin' && request.jobId === 'a') {
          window.fixtureLoginCalls.push(request);
          snapshot.login = { jobId: 'b', accountId: 'default', state: 'waiting', url: 'https://signin.volcengine.com/authorize/volc?state=b' };
          return { ok: true, value: { ...snapshot.login } };
        }
        if (request.op === 'submitLoginCode' && request.jobId === 'b') {
          window.fixtureLoginCalls.push(request);
          snapshot.login = { jobId: 'b', accountId: 'default', state: 'verifying', url: null };
          return { ok: true, value: { ...snapshot.login } };
        }
        throw new Error('Unexpected fake RPC operation: ' + request.op);
      } };
      const React = window.React;
      const plugin = window.loadedProvider.factory(name => {
        if (name === 'react') return React;
        throw new Error('Unexpected module ' + name);
      });
      const root = ReactDOM.createRoot(document.getElementById('root'));
      const cleanups = [];
      const ctx = {
        get: () => service,
        inject(_deps, callback) { callback({ remote: { volcengineProvider: service } }); },
        remote: { $mount: async () => () => {} },
        effect(callback) {
          const cleanup = callback();
          if (typeof cleanup === 'function') cleanups.push(cleanup);
          return cleanup;
        },
        slots: {
          inject(_name, callback) { callback(); },
          register(options, Component) {
            if (options.name === 'settings.section') root.render(React.createElement(Component, options.inject()));
          }
        }
      };
      plugin.apply(ctx);
      window.disposeProvider = () => { root.unmount(); for (const cleanup of cleanups.reverse()) cleanup(); };
    });
    await page.getByRole('heading', { name: '火山方舟 Provider', exact: true }).waitFor();
    const tabCount = await page.getByRole('tab').count();
    assert.equal(tabCount, 4, await page.locator('body').innerText());
    assert.equal(await page.getByRole('tab', { name: '账号与登录 (0)' }).count(), 1);
    await page.getByRole('tab', { name: '模型', exact: true }).click();
    assert.equal(await page.getByRole('tabpanel').isVisible(), true);
    await page.evaluate(() => window.fixtureBeginLogin());
    await page.getByRole('button', { name: '刷新状态', exact: true }).click();
    await page.getByRole('tab', { name: /账号与登录/ }).click();
    const code = page.getByPlaceholder('授权码', { exact: true });
    const submit = page.getByRole('button', { name: '提交授权码', exact: true });
    const link = page.getByRole('link', { name: '打开官方登录链接', exact: true });
    await code.fill('FIXTURE-ONLY-FOR-A');
    await page.getByRole('button', { name: '取消登录', exact: true }).click();
    await page.getByText(/取消结果未确认/).first().waitFor();
    assert.equal(await submit.isDisabled(), true);
    await page.getByRole('button', { name: '刷新状态', exact: true }).click();
    await page.waitForFunction(() => document.querySelector('a[href$="state=b"]'));
    await page.evaluate(() => window.fixtureReleaseStatus());
    assert.match(await link.getAttribute('href'), /state=b$/);
    assert.equal(await code.inputValue(), '');
    assert.equal(await submit.isDisabled(), true);
    await page.getByText(/原任务已不在当前记录中，取消结果无法确认/).waitFor();
    assert.equal(await page.getByText(/登录已取消/).count(), 0);
    await code.press('Enter');
    assert.equal(await page.evaluate(() => window.fixtureLoginCalls.length), 1);
    const screenshot = path.resolve(process.env.DSH_TEST_SCREENSHOT || 'test-output/client-browser-preview.png');
    mkdirSync(path.dirname(screenshot), { recursive: true });
    await page.screenshot({ path: screenshot, fullPage: true });
    await code.fill('FIXTURE-ONLY-FOR-B');
    await submit.click();
    await code.waitFor({ state: 'detached' });
    assert.deepEqual(await page.evaluate(() => window.fixtureLoginCalls), [
      { op: 'cancelLogin', jobId: 'a' },
      { op: 'submitLoginCode', jobId: 'b', code: 'FIXTURE-ONLY-FOR-B' }
    ]);
    assert.deepEqual(errors, []);
    await page.evaluate(() => window.disposeProvider());
    assert.equal(await page.locator('#root').innerText(), '');
    console.log('Provider browser smoke passed: real React and Chromium, task replacement and isolated code entry, fake RPC only.');
    console.log('Screenshot:', screenshot);
  } finally {
    await browser.close();
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
