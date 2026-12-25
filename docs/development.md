# 开发、CI 与发布

[返回主页](../README.md) · [使用说明](usage.md) · [验证记录](validation.md)

## 本地开发

Node.js >=22.19.0；打包使用 Python >=3.9 标准库。

```sh
node scripts/check.mjs
node scripts/build.mjs
node --test test/*.test.mjs
python -m unittest discover -s test -p 'test_*.py'
python scripts/pack.py --output-dir test-output/local-package
python scripts/verify-package.py test-output/local-package
```

`lib/` 为生成目录。构建前整体清空 `lib/` 再复制 `src/` 下全部 `.mjs` 模块与 `.json` 快照（`client.js` 与 `remote.mjs` 合并进 bundle），避免已删除模块的残留文件被一起打包或加载。`check.mjs` 校验 `src/` 内相对导入闭包，`verify-package.py` 校验归档内 `lib/*.mjs` 相对导入都能解析——曾发生 `login-url.mjs` 漏入 `modules` 列表导致产物加载即失败。不再构建或打包 Windows 原生桥二进制，也不再恢复 Windows CI 桥产物；归档校验不再要求桥文件或 POSIX opener 执行位。

本地装到 Profile 用 `link:` 协议（`dsh plugin --profile desktop add "link:D:/Software Projects/dsh-volcengine-provider"`，路径含空格须加引号）：`file:` 目录安装是安装时拷贝，重建后宿主仍跑旧代码；`link:` 符号链接到工作区，`scripts/build.mjs` 重建 `lib/` 后重启 DSH 即生效。

本机 `.dsh` 运行时（node/python）带 Low Mandatory Level：在 `danger-full-access` 会话里运行会降为 Low 进程，`rm`/`tempfile` 等写 Medium 目录时报 EPERM/PermissionError。本地构建与测试用无 Low 标签的系统 Node/Python（如 `C:\Program Files\nodejs\node.exe`、用户级 Python312）；若只用 `.dsh` 运行时，需把临时目录指向 `.dsh` 内（Low 可写）。

打包产出 `.tgz` 与同名 `.tgz.sha256`；已有同名文件会报错，可换用新的输出目录。

## CI 流程

[工作流](../.github/workflows/ci.yml) 包含四步：**检查 → 打包 → npm 发布 → GitHub Release**。

| 触发 | 测试 / 构建 / artifact | npm 与 Release |
|---|---|---|
| 推送 `main` | 执行 | 跳过 |
| Pull Request | 执行 | 跳过 |
| 手动运行 | 执行 | 跳过 |
| 推送 `v*` 标签 | 执行 | 所有检查通过后执行 |

检查矩阵为 Ubuntu / Windows × Node 22.19.0 / 24。单元测试使用假 CLI、假凭据和外部网络替身。CI 不再产出或恢复 Windows 原生桥 artifact；Ubuntu 打包任务使用 Python 3.12 验证入口、归档路径、校验和及标签版本，归档校验不再要求桥文件，上传 `plugin-package` artifact，保留 14 天。

标签发布使用同一次运行已验证的插件包。npm job 使用 GitHub OIDC 短期身份，授权为 `id-token: write`；Release job 单独获取 `contents: write`。其余 job 为只读，官方 Actions 固定到 commit SHA。

## npm Trusted Publisher

包设置中的信任字段必须与工作流精确一致：

| 字段 | 值 |
|---|---|
| GitHub owner | `KouzakiUmi` |
| Repository | `dsh-volcengine-provider` |
| Workflow filename | `ci.yml` |
| Environment | 留空 |
| Allowed action | 允许直接 `npm publish` |

npm 默认的 staged publishing 权限与直接发布不同，需要选择允许直接发布。发布 job 实际检查 Node >=22.14、npm >=11.5.1，并显示运行版本。

绑定信任要求包已存在、账号有写权限且启用 2FA。可在 npm 官网包设置中完成；使用 npm >=11.15.0 时，也可执行：

```sh
npm trust github dsh-volcengine-provider --repo KouzakiUmi/dsh-volcengine-provider --file ci.yml --allow-publish
npm trust list dsh-volcengine-provider --json
```

本机登录及首次发布的安全确认由维护者在官方网页使用 Windows Hello 完成。CI 使用 OIDC，仓库无需保存本机 npm token。

## 首次发布与后续版本

首次创建包时，维护者使用已核验的插件包发布。普通版本（包括 `0.x`）使用 `latest`：

```sh
npm publish ./<插件包.tgz> --access public --tag latest --ignore-scripts --registry=https://registry.npmjs.org/
```

后续更新版本、提交代码，再推送同版本标签：

```sh
git tag -a v<version> -m "Release v<version>"
git push origin v<version>
```

- 普通版本（包括 `0.x`，如 `0.1.0`）发布到 npm `latest`，供插件市场默认检测与安装。
- 只有带预发行后缀的版本（如 `0.2.0-beta.1`、`1.0.0-rc.1`）使用 npm `next`，GitHub Release 标为 prerelease。
- 标签须与包版本一致，且该版本尚未发布；已存在版本会明确报错，应更新版本号后创建新标签。
- 发布后核验精确版本、dist-tag、tarball integrity 与 provenance；npm 成功后再创建 GitHub Release。
- npm 可能在接受上传后继续异步处理；核验最多 61 轮、间隔 5 秒，并受 job 总时限约束。遇到暂时不可见时先确认已上传版本，避免重复发布。

真实账号和接口的验证状态见[验证记录](validation.md)。

## 额外本地验证

- [Host 验证脚本](../scripts/host-smoke.mjs)：`DSH_TEST_HOST_ROOT` 指向目标 Core 的 `dsh` 目录，ASAR 使用对应 Electron 的 Node 模式。
- [逐模型思考验证](../scripts/model-thinking-smoke.mjs)：使用同一目标 Core 与 SDK，覆盖两套餐的声明默认、原生档、关闭、未强制及动态 Auto，HTTP 全部由本地替身响应。
- [模型能力验证](../scripts/model-capabilities-smoke.mjs)：使用同一目标 Core 与 SDK，验证两套餐的图片能力声明、工具选择和已准备请求的隔离；使用临时状态、假凭据与 HTTP 替身。
- [浏览器验证脚本](../scripts/browser-smoke.cjs)：使用外部环境提供的 Playwright（经 `DSH_TEST_PLAYWRIGHT_ROOT` 解析）、Chrome 与目标前端资产；插件本身不再依赖 `playwright-core`。RPC 为假数据，HTTP(S) 请求被阻断。
- [Provider 浏览器冒烟](../scripts/client-browser-smoke.cjs)：直接加载构建后的 Client 工厂，以 React 18 和 Chromium 验证设置页分区、登录任务切换与授权码输入隔离。只使用假 RPC，不依赖 DSH 前端启动流程。
- 两段式登录 Phase 1 使用 `arkcli auth login volc-sso --no-browser`（不带 volc-sso 的 `auth login --no-browser` 是同设备回调流程，会持续等待本地回调端口）。Phase 1 输出、session 接力与 Phase 2 解析已用真实 ArkCli 1.0.37（Windows）核验；真实授权码端到端登录未验收。

浏览器脚本环境变量：

```text
DSH_TEST_FRONTEND_ASSETS   旧版宿主浏览器脚本使用的 dist/assets 目录
DSH_TEST_PLAYWRIGHT_ROOT   能解析 playwright-core 的目录
DSH_TEST_SCREENSHOT        截图输出位置
DSH_TEST_BROWSER_EXECUTABLE 可选 Chromium/Chrome 可执行文件路径
DSH_TEST_REACT_ROOT        Provider 冒烟使用的 React 18 与 ReactDOM 18 所在 node_modules
```

旧版宿主浏览器脚本需要在 `staticModules` 中公开 React 与 ReactDOM 的前端。Windows 桌面宿主可用 `asar extractAll` 或等价工具从 `resources/app.asar` 提取 `node_modules/@deepseek-ai/dsh-web-frontend/dist/assets/`。已验证 `DSH_TEST_PLAYWRIGHT_ROOT` 可指向已安装 `playwright-core` 的宿主 profile 的 `node_modules`。
