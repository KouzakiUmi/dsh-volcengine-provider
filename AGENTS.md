# 火山方舟 Provider：项目设计与维护

## 项目目的

为 DeepSeek Harness 提供国内个人版火山方舟 Agent Plan / Coding Plan 接入，集中管理账号、官方 CLI 两段式登录、模型目录和套餐额度。功能说明见 [README](README.md)，接口依据见 [ArkCli 文档](docs/arkcli-contract.md)。

## 命名约定

| 用途 | 固定名称 |
|---|---|
| 用户可见名称、设置页标题、文档标题 | **火山方舟 Provider** |
| npm 包名、插件导出名、仓库名 | `dsh-volcengine-provider` |
| RPC 服务 / namespace | `volcengineProvider` |
| 设置分区 ID | `volcengine-provider` |
| Agent Plan 路由 | `volcengine-agent-plan` |
| Coding Plan 路由 | `volcengine-coding-plan` |

显示名称与技术标识分开维护。包名用于安装命令、模块加载、日志来源和数据目录，不作为用户界面标题。调整显示文案时保留技术标识及已有数据路径，避免破坏 RPC、账号状态和模型路由。

## 采用方案与关键取舍

- Client 构建产物注册懒加载工厂 `factory(require)`，直接返回 `{ name, inject, apply }`；宿主不传入 CommonJS 的 `module` 或 `exports`。隔离和浏览器测试使用相同的单参数调用契约。
- Host 使用目标 Core 的公开 `PiAiAdapter` 与其消费的 `@earendil-works/pi-ai`；五个 Core 包的 peer 声明为 `>=0.2.1-rc.4 <0.3.0 || >=0.2.2-rc.1 <0.3.0`，pi-ai 声明为 `>=1.1.0 <2.0.0`。已核验宿主为桌面 `DSH NEXT` 的 `0.2.1-rc.4`（pi-ai `1.1.0`）与手机版 the agent harness `0.2.2-rc.1`（pi-ai `1.5.0`），范围内其他版本未逐一验证。并集范围让 npm 默认 semver 与宿主 `includePrerelease` 判定同时匹配两个已核验的预发行宿主；不设置 `engines.dsh`，避免宿主改为忽略 peer 判定。插件为每个已准备调用建立独立 Provider 请求钩子，区分原始 off 与未设置档位；V4.1 使用 adaptive+effort，其余已确认可调模型使用 enabled+effort，未指定档位保持服务端默认。Client 通过统一 RPC 调用 Host。入口见 [Host](src/index.mjs)、[模型级适配器](src/ark-adapter.mjs)、[载荷处理](src/messages-payload.mjs)、[设置页](src/client.js)及[RPC](src/remote.mjs)。
- 两套套餐分别保存启用状态与所选账号，关闭套餐保留账号选择；逐模型开关和参数按账号、套餐、模型隔离。图片输入与工具调用以复选框调整并分别支持恢复继承，文本输入始终开启；图片开关只影响本地声明，工具禁用保留历史并阻止新工具调用。当前 Core/SDK 仅支持文本和图片输入，模型原生音频/视频能力与当前传输边界分开记录。账号元数据与凭据引用由 [状态模块](src/state.mjs) 管理；版本 1 状态兼容迁移为版本 2，修改采用 revision 校验与原子写入。写入新能力字段后的旧版回退限制与处置见[使用说明](docs/usage.md)。
- 登录使用官方 CLI `arkcli auth login volc-sso --no-browser` 两段式。Phase 1：CLI 打印跨设备官方登录 URL、把 PKCE session 落盘后退出（真实 1.0.37 已验证；不带 volc-sso 的 `auth login --no-browser` 是同设备回调流程，会持续等待本地回调，不能用），插件只校验官方主机/路径白名单后把链接展示在设置页；用户在任意设备浏览器完成 SSO，官方页面给出 base64 授权码。Phase 2：用户在设置页粘贴授权码，插件调用 `arkcli auth login --no-browser --code <授权码> --credential-store encrypted-file`，由官方 CLI 完成 PKCE 交换与凭据落盘。插件不处理 token 端点、不读取网页或授权码内容（授权码只在内存传给 CLI 子进程 argv，不落盘、不进 UI 状态、不进日志）、不启动浏览器、不拦截系统 URL opener。每次登录仍使用独立 session CLI home，身份和个人套餐核验完成后原子切换绑定；取消、失败或冲突不覆盖上次可用身份。旧绑定没有 homeId 时继续使用原账号目录；已准备请求固定其绑定目录。
- 登录态到期提醒：官方 SSO cross-device refresh_token 有效期固定 48 小时、续期不轮换不延长（ArkCli 1.0.48 实测，JWT `exp - iat` = 48h；STS/ID token 15 分钟由 CLI 自动续期），到期后服务端拒绝续期、CLI 要求重新登录，这是官方策略而非插件缺陷。Host [到期元数据模块](src/oauth-expiry.mjs) 只从隔离身份目录的 token.json 提取 refresh_token 的 exp 时间戳（不读取、保存、返回或记录其他凭据内容），`read` 按 OAuth 绑定下发 `oauthExpiresAt`（ISO 或 null），按绑定缓存并在身份级事件失效；凭据引用账号不带该字段。Client 账号卡片展示正常 / 临期（剩余 ≤2 小时）/ 到期三态，登录确认与等待授权码界面说明 48 小时登录态与 10 分钟授权码时限；到期未知不显示文字，剩余时间随页面轮询重算、不额外发请求。48 小时是实测值不是长期契约，依据见[验证记录](docs/validation.md)。
- 安全边界改为只放行官方 CLI 输出的白名单官方链接 + 两段式流程，不再限定「仅已核验的 Windows ArkCli 1.0.37」，也不再写「不回退 cross-device 授权码流程」。插件不再打包 Windows 原生桥二进制、不再依赖 `playwright-core`；CI 不再产出 Windows 桥 artifact，归档校验不再要求桥文件。身份核验（whoami / auth status / 双套餐 profile）、账号隔离目录、原子绑定、取消/超时/写入保护、白名单身份摘要、OAuth 账号走 CLI raw action 查额度（不需要 AK/SK）全部保留。
- 验收边界：已用真实 ArkCli 1.0.37 验证 Phase 1 的 URL 输出格式、session 落盘接力、Phase 2 pending session 解析与错误分支 `{"ok":false}` 退出码 0 的行为；真实授权码端到端登录仍未验收，不得表述为已通过完整真实登录。验证边界见验证记录。
- ArkCli 在 DSH Host 上发现和执行。[发现](src/cli.mjs) 优先显式 `arkCliPath`，其次是已由用户安装的插件专用副本，再查 npm 子包、宿主 PATH 和用户安装位置。显式路径无效不回退。网页登录识别官方 `update_execution_boundary` 并仅返回安全分类；CLI 缺失或自动发现的版本被拒绝时，用户可点击安装插件专用副本。安装使用[固定平台包及 SHA-512](src/arkcli-release.mjs)，限制下载、解压与时限，自检后原子落位；可取消，卸载时中断。安装不修改全局 CLI、不运行 npm 生命周期、不自动登录。见[安装与检测说明](docs/usage.md#找不到-cli)。
- 账号表单默认直接填写套餐 API Key 与可选 IAM AK/SK（IAM 同次成对提交），已有引用留在高级设置。只有保存请求携带本次输入；[Host](src/index.mjs) 通过 DSH 凭据服务保存，账号与响应仅含随机生成的引用及配置状态。状态写锁内验证磁盘 revision 后暂存新凭据，再原子提交引用；保存失败时尝试清理本次新写入的引用，已有值不被覆盖。编辑留空保留现有引用；网页登录账号不能借此切换身份，已提交的旧凭据不随账号元数据自动删除。
- 空账号直接提供登录入口（生成官方登录链接 + 粘贴授权码）；新增 OAuth 身份在用户确认后自动创建本地账号，无需先填写技术 ID。已有账号时保留“登录其他账号”，不覆盖原账号及套餐选择。已验证账号可通过显式动作选择并启用指定套餐。
- 登录进度传输错误保留进行中状态、取消入口及写入保护，退避重试；启动响应丢失时先读回任务；补读同样失败时保留结果未知的保护态并持续退避同步，确认无任务后才允许重新操作。额度查询按套餐独立忙态，不阻塞账号编辑或切换；身份变化后丢弃旧额度响应。缺少绑定或隔离 Profile 时说明受限操作，不提供必失败的请求。
- 删除账号后清理其编辑草稿；模型继承参数基于目录 defaults 而非含覆盖的 effective；路由更新失败时保存配置不得称为已生效。停用模型的恢复默认入口需明确会重新启用。
- 官方 `whoami` 的 name/user_id/account_id 只以白名单摘要持久化并展示，不保存完整响应。界面优先显示官方名称，本地 label 作为独立备注；旧 OAuth 绑定缺少摘要时，只读恢复身份，不要求重复登录。
- 账号快照按套餐提供 oauthProfiles、hasQuotaAccess；OAuth 未绑定的套餐不得回退到手填 profile 或凭据引用。路由更新失败时同时展示所选账号与 appliedAccounts 实际生效账号，避免把保存成功等同于路由生效。
- 设置页按功能分四个分区：额度、模型、图片生成、账号与登录；标签为 `role=tablist` 并支持方向键/Home/End。每个分区内按套餐分可折叠面板（默认展开，摘要给出关键值：额度显示最长周期窗口的剩余比例，模型显示已启用数，账号显示套餐状态），因此同一功能下两个套餐可直接对比，不必在套餐标签之间来回切换。套餐启用开关与账号选择只出现在账号与登录分区（接入配置），额度与模型分区不重复提供，避免同一个开关散落在多处。工作区隐藏不卸载，模型编辑器、账号表单与登录状态跨标签保留；空账号自动进入账号与登录，额度/图片的受限入口可跳转对应分区。已有账号时账号管理默认收起，空账号时登录入口是该分区首屏，编辑和活动登录保留完整入口。模型列表内已启用模型排在前面，同组保持目录原序；额度窗口以剩余比例、状态条和明细分层展示，并按可用空间形成紧凑网格；模型使用卡片呈现名称旁倍率、视觉、思考、上下文和输出标签，模型列表与技术信息默认折叠，避免单页高度超出宿主设置对话框。额度与模型目录由 Host 中间层提供：采集器与设置页是否打开无关，按 `QUOTA_TTL`（60 秒）采集额度、按 `CATALOG_TTL`（15 分钟）采集模型目录（只采集已启用且有选中账号的套餐），额度写入内存 + 同目录 `quota-snapshot.json`（原子写、只存展示字段），目录写入既有 `state.catalogs`。Client 只读 `read`/`snapshots`：打开设置立即渲染中间层快照，不再自己发起查询；页面按 `QUOTA_POLL_MS`（30 秒）读中间层，`revision` 变化时重读整份设置（模型列表由此更新），隐藏时暂停、回前台补读、卸载回收定时器。额度失败按次数指数退避（60/120/240/480 秒封顶），手动「刷新额度」走 force 突破退避并立即重采；失败保留上次窗口并附原因，快照按「账号 + 绑定」指纹隔离，凭据引用变化、重新登录、卸载时整份作废。冷启动无快照时 Client 补一次采集请求，Host 无快照会等待回填。额度仅对接口实际返回的有效重置时间显示本地实时倒计时与绝对时间；缺失、无效或到期状态明确提示，到期不推断额度已恢复，由下一次轮询更新而不额外强制查询。同一套餐的窗口共用时钟，只有额度组件随秒更新；卸载、身份切换或全部到期时回收。状态提示采用主题表面色和主要文字色，使用不同图形及状态色边缘区分结果；原生下拉选项显式使用主题文字及表面色，并按宿主深浅色设置原生控件色系。样式按插件实例独立持有并回收；开关、按钮与折扣文字不得在主题切换时产生低对比度中间态；深浅色、窄视口与窄内容栏用离线浏览器验证。登录后刷新身份并使旧额度失效；切换账号隔离模型草稿；额度有效百分比、AFP 分组与异步保护不因美化改写。设置页尺寸层级适配宿主设置对话框严格受限的小容器（实测内容列约 360px、固定高度滚动）：控件 minHeight 26px、主标题 15px、卡片标题 13px、卡片内边距 12px、区块间距 10px、开关 30×18；额度主数字 18px、状态条 6px 与状态色、对比度不变；窄容器无横向溢出用离线浏览器复核。
- 状态写入采用独占文件锁、锁内磁盘 revision 校验和唯一临时文件，防止独立实例覆盖；刷新会同步外部变更并重建路由。异常退出残留锁不自动抢占，须确认无写入进程后处理。
- 登录绑定写入遵循取消信号，取消检查覆盖排队、临时写入及原子替换前；坏模型目录保持设置页可读，路由更新仍显式拒绝损坏数据。
- 凭据引用模式分别使用推理 Key 与 IAM AK/SK；OAuth 模式使用隔离 CLI 身份。账号切换后清除相应缓存，防止身份串用。
- CLI 失败先分类再报告：只有 ArkCli 结构化错误里的类型/文案参与判定，原始输出与 message 不落盘、不回显；`auth`（SSO/STS 过期、需重新确认协议）归类为可操作结论「重新网页登录」，其余区分网络/超时与未知。额度失败结果在 Host 缓存 60 秒、同一账号两个套餐的额度查询串行执行（额度查询超时 15 秒），推理 Key 失败 20 秒负缓存：登录或网络异常时不再按轮询节奏反复 spawn ArkCli 拖慢宿主。
- 模型清单优先采用官方返回的 `output_name`。清单行内的 `context_window`、`max_completion_tokens`、`input_modalities` 直接归一为 `contextWindow`/`maxTokens`/`input`（只保留当前 Core 传输支持的 text/image，去重）并随目录保存到 `observedCapabilities`；新模型无需逐版本补快照即可获得容量与图片输入能力。`max_input_tokens` 当前没有承载字段，只在验证记录留档；Pi 文案值仍不采用。快照只补清单没有的思考档位、默认档位、常驻控制与输出上限：已固化模型保留其思考协议，但清单给出的容量与输入模态覆盖快照；未命中快照时 `enabled_thinking: false` 不提供档位，否则提供通用 `off/low/medium/high/max`（`mode: enabled`，不强制默认档位，不保证服务端逐档支持）。清单缺失或非法字段回退 32K/8K/text。来源、核验边界与冲突见 [能力快照来源](docs/model-capabilities.md)。只匹配逐条声明的 aliases，不去日期猜版本；条目可显式声明 `idPrefixes` 前缀兜底（仅匹配前缀本身或「前缀-」开头名字，只提供思考协议与倍率等快照信息；Coding Plan 的 M4 放在 `prefixModels` 兜底表，不进本地回退清单），别名、`observedCapabilities` 与前缀元数据进入 Core 前剥离。模型退役以真实拉取清单为准（`kimi-k3`、`minimax-m3` 已移除）。控制台路由是唯一例外：上游清单仍把它列为 `auto`，但 `auto` 当模型名会被服务端以 `UnsupportedModel` 拒绝，目录归一阶段改用官方要求的 `ark-code-latest`，展示名称保留“Auto（智能调度）”，并忽略原始行的固定能力字段；同一个原始名重复仍是坏目录，两个不同名字归一到该路由时按首次出现合并。模型名称使用固化可读标签修正代码式缓存名，可读服务端名称保留；请求及配置键始终使用归一后的 ID，技术 ID 在设置页默认折叠。旧缓存能力在读取时与快照及已保存的 `observedCapabilities` 合并，不改写生产状态或清除用户 modelSettings；显式用户覆盖优先，继承输出不超过用户缩小后的上下文。历史 `auto` 设置键在读取时继续生效，开关与参数保存以当前生效设置为基线写入新键，恢复默认同时清除历史键。显式输出高于当前上下文时保留原设置、收敛有效调用并提示，避免单个模型让整条路由失败。继承能力变化导致默认档位失效时保留原设置、有效调用不强制该档位，并向页面返回可修复提示。Auto 与未提供字段的未知模型保守标记；空目录、损坏缓存和读取错误分别处理。
- 模型消耗倍率独立固化于 [倍率快照](src/consumption-rates.json)，按模型精确 ID 或已声明别名匹配（前缀兜底命中的未来版本经固化 ID 解析到同一条倍率）；折扣包含起止时间，读取时解析当前值，活动结束后恢复常规倍率；官方标注「长期」的活动 `endsAt: null`，只校验开始时间，徽标显示「活动」不附天数。倍率进两处展示、共用一份 [徽标契约](src/rate-badge.mjs)（两位小数 `x3.60`；活动期 tone `info` 并附剩余天数；未知倍率不挂徽标；0 视为免费）：Core 模型选择器徽标 `LlmModelInfo.badge` 由 [适配器](src/ark-adapter.mjs) 的 `withRateBadges` 在 `listModels` 外面补（PiAiAdapter 只回 provider/id/name/inputModalities，描述符上的 badge 会被丢弃），设置页角标由同一契约渲染。徽标只随目录发现下发，不进入请求载荷、路由配置或用户覆盖；`resolveModel` 按 Core 契约不带 badge。Agent 按 AFP 输入/输出抵扣系数解释，Coding 仅作相对消耗参考；Auto、ark-code-latest 与未知模型不继承目标模型倍率。资料来源与冲突见[能力快照来源](docs/model-capabilities.md#消耗倍率)。
- 图片生成（Seedream）在设置页用单个「启用图片生成」开关控制，开启时一次 `setMedia` 同时写入 `riskAcknowledged` 与 `imageTool`，关闭即撤销确认并停用工具；状态落 `state.media` 并经 `setMedia` revision 校验；`riskAcknowledged: false` 归一化时强制关闭图片工具，旧 `videoTool` 字段读取时丢弃。设置页默认模型选择器与工具显式参数共用 [共享目录](src/media-config.mjs) 的三个 Agent Plan 别名：5.0 Pro / 5.5 / 5.0 Flash。请求统一走 Agent Plan 数据面 `ark.cn-beijing.volces.com/api/plan/v3`，凭据取该账号 `agent-plan` 推理 Key，不做 5 小时/周额度预检（官方仅按日/月额度约束）。原始 PNG/JPEG 经 `saveFile` 逐字节保存，会话视觉输入另经 `saveImage` 接受宿主规范化；下载字节先 sniff 并与 `output_format` 对照，不一致时明确失败。Client 的 [图片数据解析](src/client-media-data.js)、[大图组件](src/client-media-lightbox.js) 与 [工具卡片](src/client-media.js) 在 `tool.call.toolview` 注册 `volc_imagine`，新结果优先显示原图，旧结果依次回退 `owner.loadImage` / `sessions.readAttachment`；样式和旧版 Blob URL 均随卸载回收。回环原图路由 `GET /plugins/dsh-volcengine-provider/image/file` 先过宿主准入（宿主装载 `connection` 时调用 `connection.requestRejection`，401/403 直接返回；未装载时跳过），再放行回环来源、回环 Host 与同源/宿主 Origin，按文件附件引用从附件服务流式回源并复核长度。参考图参数不要求模型报告元数据：Core 的 pi-ai 适配器只注入 `Image "name" (sha256:…)` handle（不含 mediaType/bytes/尺寸），而附件服务 `readImage` 要求完整 `ImageAttachmentRef`；[附件索引](src/attachment-index.mjs) 在每次模型请求装配后扫描 messages 图片块、按内容哈希记住完整引用并按会话记最近一张，工具接受 handle 原文／完整或短 sha256／`attachment={…}`／`session-latest` 并自动补全参数，结果文本为每张图给出可直接复制的完整引用。索引有界（全局 512、每会话 64、最多 32 个会话，全局淘汰时同步剔除会话表悬空条目）、只存引用不存字节、卸载清空；`session-latest` 严格限本会话，会话标识缺失或本会话无图时明确报错而不回退全局最近；未命中与短摘要歧义给可操作错误。详见[图片生成与渲染](docs/media-generation.md)。
- [Seedream 图片契约](src/media-image-contract.mjs) 负责按模式校验参数和投影响应：普通生成支持 `background`，图层拆分只接收单张 PNG/JPEG 并禁止 `background`，底图按请求格式保存、上层按透明 PNG 校验。三种 Agent Plan 别名均可拆分；5.5 支持设置最多 100 张（含底图）和富文本 OCR。结果按 `z_index` 排列，保留图层名称、描述、边界框和 OCR，逐张下载并保存原始文件；模型视觉上下文只自动载入底图，图层可按引用再用。会话卡片逐页渲染图层并提供独立原图下载。
- Coding 额度沿用上游百分比单位；Agent 额度保留 AFP 绝对量并按能力范围分组。缺数据或请求失败时报告状态。
- 路由更新先构造和校验新配置，再原子替换；更新失败时保留此前可用路由与模型默认参数。已准备的调用固定其配置快照。卸载时回收服务、适配器、进程、定时器和缓存。
- Provider 不设置全局默认思考档位；仅采用模型明确声明且受有效映射支持的默认值，未声明或显式不强制时继承服务端。思考能力、动态路由和未公开控制分项记录，依据见[逐模型核验表](docs/model-thinking-audit.md)；调用测试状态不代替文档能力判定。显式请求优先于保存默认；旧预算设置保留为兼容模式，读取时过滤继承映射中的预算不可表达档，新保存仍校验原映射。常驻思考不提供真正关闭，旧无效设置保留原值并提示修复。原生映射仅 off:null 表示关闭；off 的非空字符串值仍是用户 wire 别名，经每调用钩子独立发送，不得被 Core 的 off 省略规则吞掉；预算模式仍只接受 off:null。详见[模型管理设计](docs/model-management.md)。

## 验收标准

1. 安装元数据、设置导航、页面标题和文档使用正确的显示名；包名、RPC、路由和数据目录保持兼容。
2. Agent/Coding 独立启停并保留账号选择；逐模型开关、参数及额度按账号与套餐隔离，错误结果不产生伪造额度。
3. 登录取消、超时、设置冲突和卸载具有明确结果；凭据内容不进入 UI 或插件元数据，授权码只在内存传给 CLI 子进程 argv，不落盘、不进 UI 状态、不进日志；只放行官方 CLI 输出的白名单官方链接与两段式流程，不启动浏览器、不拦截系统 URL opener。
4. 显示名变更须同步相关测试和真实组件截图，同时保留模块技术标识断言。
5. 当前目标 Core 与外部接口的已验证范围以 [验证记录](docs/validation.md) 为准；`volc-sso` 两段式的 Phase 1 命令、URL 输出与 Phase 2 session 接力已用真实 ArkCli 1.0.37 核验；真实授权码端到端登录仍未验收。

## 构建与测试

```sh
node scripts/check.mjs
node scripts/build.mjs
node --test test/*.test.mjs
python -m unittest discover -s test -p 'test_*.py'
```

构建先清空 `lib/` 再复制 `src/` 全部 `.mjs`/`.json` 模块，源码与生成产物分开维护；`check.mjs` 校验 `src/` 相对导入闭包，`verify-package.py` 校验归档内 `lib/*.mjs` 相对导入可解析。归档包含运行入口、必要模型快照、用户文档与许可证。额外 Core / 离线界面验证入口与 `.dsh` 运行时 Low 标签注意事项见 [开发文档](docs/development.md)。

## 发布约定

- 普通版本（包括 `0.x`）发布到 npm `latest`；带 `-beta`、`-rc` 等预发行后缀的版本发布到 `next`。
- GitHub Actions 通过 OIDC Trusted Publishing 发布已验证的同一份归档，版本标签与包版本必须一致。
- 发布后检查精确版本、渠道、完整性和 provenance。npm 异步处理期间先核验现有上传状态，再决定恢复步骤。
- 提交采用 GitHub 可识别的签名；已发布标签与对应归档保留，以维持 provenance 的可追溯性。
