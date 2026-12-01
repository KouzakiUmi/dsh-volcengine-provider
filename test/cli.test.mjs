// ArkCli 输出分类的隔离测试：不执行真实 CLI、不读取任何凭据。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { ArkCli } from '../src/cli.mjs';

function cliWith(stdout) {
  return {
    executable: 'fake-arkcli',
    home: null,
    exec: (_file, _args, _options, callback) => callback(null, stdout)
  };
}

test('ArkCli.run 把退出码 0 的 {"ok":false} 当作可分类失败', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-volc-cli-'));
  try {
    const cli = new ArkCli({
      ...cliWith(JSON.stringify({ ok: false, error: { type: 'auth', message: 'login required' } })),
      home: dir
    });
    await assert.rejects(cli.run(['auth', 'whoami']), (error) => {
      assert.equal(error.arkKind, 'auth', '应按结构化错误分类为登录失效');
      assert.equal(error.arkFailure?.type, 'auth');
      assert.ok(!String(error.message).includes('login required'), '不回显原始输出');
      return true;
    });
    const plainFailure = new ArkCli({
      ...cliWith(JSON.stringify({ ok: false, error: { type: 'auth', message: 'login required' } })),
      home: dir
    });
    await assert.rejects(plainFailure.run(['profile', 'apikey', 'get', '--plain'], { plain: true }), { arkKind: 'auth' });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('ArkCli.run 正常 JSON 与 --plain 输出仍按成功解析', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-volc-cli-'));
  try {
    const json = new ArkCli({ ...cliWith('{"ok":true,"value":1}'), home: dir });
    assert.deepEqual(await json.run(['auth', 'status']), { ok: true, value: 1 });
    const plain = new ArkCli({ ...cliWith('  sk-plain-key\n'), home: dir });
    assert.equal(await plain.run(['profile', 'apikey', 'get', '--plain'], { plain: true }), 'sk-plain-key');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
