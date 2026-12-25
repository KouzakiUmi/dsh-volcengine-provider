# 模型能力参数与来源

快照核验日期：2026-12-09（2026-10-27 首次核验，2026-10-28 复核模态边界与来源冲突，2026-11-03 按官方 Pi 接入与套餐概览刷新参数量并探针核对控制台路由；2026-12-09 按真实 Plan 清单新增 MiniMax M4、移除已退役的 Kimi K3，并为 Coding Plan 增加声明式前缀兜底；2026-12-25 增补清单实测字段直接进入目录的规则）。此表是插件采用的配置快照，不是推理边界实测。模型清单仍从所选账号的 ArkCli Plan 查询；清单行内的 `context_window`、`max_completion_tokens`、`input_modalities`（过滤到当前传输支持的 text/image）会直接进入目录并随缓存保存，新模型无需逐版本补快照即可获得容量与图片输入能力。快照补足清单没有的思考档位、默认档位、常驻控制与输出上限；已固化模型在清单给出容量或输入模态时也以清单为准。

## 来源优先级

1. 官方 Plan 目录（`dsh-volcengine-plugin@0.8.4` [plan-models.json](https://unpkg.com/dsh-volcengine-plugin@0.8.4/plan-models.json)）的注册精确整数与厂商公开参数（阿里云/智谱/月之暗面/深度求索官方模型页）：Pi 接入示例的文案值与之冲突时，以注册整数为准。
2. [Agent Plan Pi 接入](https://ark.volcengine.com/region:cn-beijing/docs/agent-plan-personal-pi.md)、[Coding Plan Pi 接入](https://ark.volcengine.com/region:cn-beijing/docs/coding-plan-personal-ai-pi.md)与对应套餐概览：仅用于确认模型清单归属、别名、1M 上下文能力与思考档位声明；其 `contextWindow`/`maxTokens` 文案值不作为参数依据。
3. 官方文档明确指向的 `dsh-volcengine-plugin@0.8.4` [Plan 目录](https://unpkg.com/dsh-volcengine-plugin@0.8.4/plan-models.json)：补缺失整数、别名。其官方来源链见 [DeepSeek Harness 接入文档](https://ark.volcengine.com/region:cn-beijing/docs/agent-plan-personal-deepseek-harness.md#configure-via-plugin)。参考文件 SHA-256：`9d921b7a989af72c49ee69ad61d9ab4fc1863af6fc7c4f1c6c6b04968716a9ad`。
4. 目标 Core（Peer 声明 `>=0.2.1-rc.4 <0.3.0 || >=0.2.2-rc.1 <0.3.0`，已核验宿主 `0.2.1-rc.4` 与 `0.2.2-rc.1`）消费的 `@earendil-works/pi-ai@1.1.0` [发行元数据](https://registry.npmjs.org/@earendil-works/pi-ai/1.1.0)、[类型契约](https://unpkg.com/@earendil-works/pi-ai@1.1.0/dist/types.d.ts)与[模型源](https://github.com/earendil-works/pi/tree/main/packages/ai)。类型契约限定 `Model.input` 只含 `text`、`image`，并规定 `thinkingLevelMap` 的 `null` 表示该思考档位不受支持。本机手机版宿主消费的 `1.5.0` 已用真实 Core/SDK smoke 复核该模态与思考档位行为未变，但未逐字段比对类型定义；据此把声明放宽为 `>=1.1.0 <2.0.0`。其他 Provider 的原厂参数仅用于交叉核对，不覆盖更窄的 Plan 配置。旧 `@mariozechner/pi-ai` 不能冒充目标消费版本。

## 固化配置

表中名称为便于查阅的模型族；实际请求 ID 保留 ArkCli 返回的 `output_name`。精确控制面版本与调用别名的对应关系在快照 `aliases` 中逐条声明，不去日期、不替换标点猜测版本。

| 模型 | 上下文 | 最大输出 | 输入 | 来源/说明 |
|---|---:|---:|---|---|
| Doubao Seed Evolving | 1048576 | 262144 | text、image | 官方 Plan 目录注册值（Pi 的 256000 为文案取整） |
| Doubao Seed 2.1 Pro | 1048576 | 262144 | text、image | 官方 Plan 目录注册值 |
| Doubao Seed 2.1 Lite | 1048576 | 262144 | text、image | 官方 Plan 目录注册值 |
| Doubao Seed 2.0 Mini | 262144 | 131072 | text、image | 官方 Plan 目录注册值（Pi 的 128000 为文案取整） |
| MiniMax M4 | 1048576 | 262144 | text、image | 真实 Agent Plan 清单注册值（2026-12-09，上游 `minimax-m4-261201`）；官方 Plan 目录 0.8.5 尚未收录。思考按 MiniMax 官方目录 forced_on 五档；清单另有 `max_input_tokens` 262144，当前快照无承载字段，落差见[验证记录](validation.md) |
| Kimi K3.1 Pro | 1048576 | 131072（上限 1048576） | text、image | 厂商默认输出 131072，`max_completion_tokens` 上限 1M 可显式设置；阿里云注册 1048576/1048576 |
| DeepSeek V4.1 Flash | 1048576 | 393216（思考时 131072） | text、image | 两套 Plan Pi 与原厂注册一致；思考模式输出上限 128K |
| DeepSeek V4.1 Flash 1214 | 1048576 | 393216（最大思维链 131072） | text、image | [Coding Plan](https://docs.volcengine.com/docs/ark/coding-plan-personal-plan-overview)、[Agent Plan](https://docs.volcengine.com/docs/ark/agent-plan-personal-plan-overview) 与 [方舟模型列表](https://docs.volcengine.com/docs/ark/model-list) 标注 1024K/384K。沿用该模型族的二进制整数；仅匹配官方套餐别名和方舟版本 ID，实际请求 ID 不改写。 |
| DeepSeek V4.1 Flash Economy | 1048576 | 393216（思考时 131072） | text、image | 官方 Plan 目录 `1048576`（Pi 的 1024000 为文案值）；思考模式输出上限 128K |
| Kimi K2.8 Preview | 1048576 | 131072（上限 1048576） | text、image | 官方 Plan 目录 `131072`（Pi/概览的 1024k 输出为文案误抄上下文）；厂商 `max_completion_tokens` 上限 1M |
| GLM 5.3 Flash | 1048576 | 131072 | text、image | 官方 Plan 目录 `131072`；智谱文档"128K" |
| GLM 5.3 | 1048576 | 131072 | text | 官方 Plan 目录 `131072` |
| GLM 5.4 | 1048576 | 131072 | text、image | 真实 Plan 清单注册值 `context_window`/`max_completion_tokens`（2026-11-24）；官方 Plan 目录 0.8.5 尚未收录，Pi 文案值为 1024000/128000。清单另有 `max_input_tokens` 131072，当前快照无承载字段，落差见[验证记录](validation.md) |
| DeepSeek V4 Pro GA | 1048576 | 393216（思考时 131072） | text | 两套 Plan Pi，不从 V4.1 推导视觉能力；思考模式输出上限 128K |
| DeepSeek V4 Flash GA | 1048576 | 393216（思考时 131072） | text | 两套 Plan Pi；思考模式输出上限 128K |
| Kimi K2.7 Code | 262144 | 32768 | text、image | 官方 Plan 插件精确整数，两套套餐概览均记 256k/32k |
| ark-code-latest（Auto） | 256000 | 32000 | text | 官方插件的控制台路由配置，不代表固定模型的真实边界 |

### 控制台路由：清单记 `auto`，调用用 `ark-code-latest`

真实账号探针（2026-11-03）：两套套餐的 Anthropic Messages 入口把 `auto` 作为模型名调用时返回 `404 UnsupportedModel`（提示“该模型不支持 Agent/Coding Plan 功能”），而同一路径改用 `ark-code-latest` 返回 200，响应 `model` 字段为 `auto`。[Coding Plan Pi 文档](https://ark.volcengine.com/region:cn-beijing/docs/coding-plan-personal-ai-pi.md)也明确“Model Name 不支持配置为 `Auto`，如需使用请通过控制台切换”。因此：

- 上游 `plans model-list` 仍把该条目列为 `model_id`/`output_name` = `auto`，但目录归一阶段把它映射为可用请求 ID `ark-code-latest`；设置页沿用上游语义显示为“Auto（智能调度）”，技术标识显示真实请求 ID。
- 该条目仍是调度策略：目标模型由控制台选择（含 Auto 模式），能力随目标模型变化。容量沿用官方插件的配置值 256000/32000，并标记“能力未核实”——它是保守声明，不是目标模型的真实上限，也不代表所有目标都支持这个长度。
- 旧缓存与目录归一前保存在 `auto` 名下的逐模型设置按只读方式继续生效；新写入使用 `ark-code-latest`，不改写用户状态文件。
- 目录同时返回 `auto` 与 `ark-code-latest` 时按首次出现合并为一条；同一个原始名字重复出现仍判为坏目录。
- 未命中快照的未来版本仍不按日期或名称猜测；但清单给出的容量与输入模态会直接采用，只有缺失或非法的字段才走 32K/8K/text 保守回退。未手工声明的思考档位提供通用 `off/low/medium/high/max`（不强制默认档位）；清单明确 `enabled_thinking: false` 时不提供档位。通用档位不代表服务端逐档核验通过。

模型退役以真实拉取清单为准：`minimax-m3` 与 `kimi-k3` 均已不在 2026-12-09 的两套餐清单中，快照与倍率表相应移除（官方概览仍把 `kimi-k3` 标为"即将下线"，清单已先行剔除）；`kimi-k2.7-code` 仍在清单中，继续保留。旧缓存中的退役行按首次拉取时的固化值继续展示直到下次拉取，但不再挂倍率徽标。

### 声明式前缀兜底（Coding Plan 的 MiniMax M4）

Coding Plan 未来会上架 M4，但精确版本后缀未定。快照允许条目显式声明 `idPrefixes`：只匹配「前缀本身」或「前缀-」开头的名字（如 `minimax-m4-261215`），相邻名字（`minimax-m40`、`minimax-m4.1`）不继承手工思考协议。前缀只用于提供思考档位与倍率等快照信息；清单给出的容量与输入模态始终优先，缺失字段才回退快照或 32K/8K。这不是按日期猜思考协议的通用规则：未声明前缀且没有手工条目的模型使用通用五档兜底。

- Agent Plan 的 M4 条目在 `models` 中（上游已返回），同时声明别名 `minimax-m4-261201` 与前缀 `minimax-m4`。
- Coding Plan 的 M4 条目放在独立的 `prefixModels` 兜底表：参数按 Agent Plan 注册值与 MiniMax 官方目录预先固化，**不进入本地回退清单**，只在上游真实返回匹配名字时命中；上架后应以真实清单注册值复核。`prefixModels` 与 `idPrefixes` 都是本地匹配元数据，进入 Core 前剥离。

### 模型层模态与当前传输边界

上表“输入”列是当前传输可表达的模态子集，不是模型能力的完整声明。官方模型页与 Plan 目录另有音频、视频输入声明：

| 模型 | 官方声明的额外输入模态 | 来源 |
|---|---|---|
| Doubao Seed 2.1 Lite、Doubao Seed 2.0 Mini | audio | 官方 Plan 目录 `input` |
| Doubao Seed Evolving、2.1 Pro、2.1 Lite、2.0 Mini | video | 官方 Plan 目录 `input` |
| DeepSeek V4.1 Flash、V4.1 Flash Economy | video | 官方 Plan 目录 `input`；V4.1 专页写方舟支持视频理解 |
| Kimi K3、Kimi K2.8 Preview、Kimi K2.7 Code | video | 官方 Plan 目录 `input`；Coding 概览写 K2.7 Code“支持文本、图片与视频输入” |
| Kimi K3.1 Pro | video | 方舟模型页写“支持文本、图片和视频输入”；该模型不在 0.8.4 版官方 Plan 目录中 |
| GLM 5.3 Flash | video | 官方 Plan 目录 `input` |
| GLM 5.4 | video | 真实 Plan 清单 `input_modalities`（`text`/`image`/`video`）；Agent Plan Pi 只写 `text`/`image` |
| MiniMax M4 | video | MiniMax 官方目录 `modalities.input`（`text`/`image`/`video`）；真实 Plan 清单只返回 `text`/`image` |
| GLM 5.3、DeepSeek V4 Pro GA、DeepSeek V4 Flash GA | 无额外声明，目录 `input` 仅 text | 官方 Plan 目录 |

当前传输无法表达这些模态：`@earendil-works/pi-ai@1.1.0`（并在本机 `1.5.0` 上以真实 Core/SDK 复核）的 `Model.input` 只允许 `text` 与 `image`，[Messages 接口](https://ark.volcengine.com/region:cn-beijing/docs/messages-api.md)没有音频、视频内容块，[DSH 接入文档](https://ark.volcengine.com/region:cn-beijing/docs/agent-plan-personal-deepseek-harness.md#configure-manually)也只让在模型上写 `input: [text, image]`。因此快照只声明 text/image 是传输边界下的子集，不代表模型不支持音频或视频；官方目录与模型页的 audio/video 声明单独记录，不据此改动快照声明。

### 按原厂/注册值修正的文案冲突

Pi 接入示例是面向配置文件的"文案值"，与模型注册的真实整数值不一致时，一律以官方 Plan 目录注册整数与厂商公开参数为准（Pi 的十进制取整与"输出=上下文"的误抄不进入快照）：

- Doubao 2.1/Evolving 输出：Pi `256000` → 注册 `262144`；Mini `128000` → `131072`。
- Kimi K3.1 Pro：上下文 `1024000`（Pi）→ `1048576`（阿里云注册）；输出 `1024000`（Pi，等于上下文的可疑值）→ 厂商默认 `131072`，`max_completion_tokens` 上限 1M 可显式设置；上限以快照 `maxTokensCeiling` 单独声明，设置页滑块可到顶档。
- Kimi K2.8 Preview 输出：`1048576`（Pi/概览，复制上下文的文案错误）→ 注册 `131072`；`max_completion_tokens` 上限 1M 同以 `maxTokensCeiling` 声明。
- V4.1 Flash Economy 上下文：`1024000`（Pi）→ `1048576`（官方 Plan 目录）。
- GLM 5.3/5.3 Flash 输出：`128000`（Pi）→ `131072`（官方 Plan 目录，智谱"128K"）。
- Kimi K3 输出：Agent `128000`/Coding `65536`（保守示例）→ 统一 `131072`（厂商默认，上限 1M）。
- MiniMax M4：MiniMax 官方 mcode 目录的准入档位为 400000/128000（另有 1M 上下文档位），是托管渠道的准入限制，不是方舟 Plan 注册值；容量一律取真实 Plan 清单的 1048576/262144，厂商目录只用于思考档位与模态交叉核对。
- MiniMax M3：已下线，上游清单不再返回，从快照移除；官方概览的"即将下线"标注对应本次实际状态。

## 消耗倍率

核验日期：2026-12-09（2026-10-30 首次核验，GLM 5.4 于 2026-11-24 补录；本次按同一两份官方页面刷新 M4 上线折扣与延期/长期活动）。设置页的倍率来自[套餐内 AFP 抵扣规则](https://ark.volcengine.com/region:cn-beijing/docs/agent-plan-personal-afp-credits-billing-rules)与[Agent/Coding Plan 指定模型抵扣系数限时折扣活动](https://ark.volcengine.com/region:cn-beijing/docs/agent-plan-personal-model-discount)。文本模型的输入与输出系数相同；AFP 公式为 `(输入 token × 输入系数 + 输出 token × 输出系数) / 10000`。本地快照只保存常规值和折扣窗口，读取设置页时判断活动是否有效，不把限时值永久固化为常规值；官方标注「长期」的活动没有公布截止时间，`endsAt` 记为 `null`，只校验开始时间，徽标显示「活动」而不编造剩余天数。

| 模型 | 常规倍率 | 限时倍率与结束时间（UTC+8） |
|---|---:|---|
| Doubao Seed 2.0 Mini | 0.25 | — |
| DeepSeek V4 Flash、Doubao Seed 2.1 Lite、GLM 5.3 Flash | 0.5 | — |
| DeepSeek V4.1 Flash Economy | 2 | 1，长期（官方未公布截止时间） |
| DeepSeek V4.1 Flash 1214 | 2.5 | 0.75，2026-12-15 至 2027-01-31 23:59:59（[官方活动](https://docs.volcengine.com/docs/ark/agent-plan-personal-model-discount)） |
| DeepSeek V4.1 Flash | 2.5 | 0.75，2026-11-25 起至 2027-01-31 23:59:59（11-25 前为 0.875；活动页另列长期 1.25，见下方说明） |
| Doubao Seed Evolving、2.1 Pro | 2.5 | — |
| MiniMax M4 | 2 | 1.6，至 2026-12-21 23:59:59（新模型上线 8 折，2026-12-08 起） |
| Kimi K3.1 Pro | 7 | 3.5，延期至 2027-01-31 23:59:59 |
| Kimi K2.7 Code、GLM 5.3 | 4.5 | — |
| GLM 5.4 | 4.5 | 3.6，延期至 2027-01-31 23:59:59（新模型上线 8 折，2026-11-23 起） |
| Kimi K2.8 Preview | 8 | 4.8，长期（官方未公布截止时间） |
| DeepSeek V4 Pro | 5.5 | — |

- Agent Plan 的标识直接表示上述 AFP 抵扣系数。Coding Plan 界面沿用上述模型系数作相对消耗参考，但额度接口只给百分比，不能用该标识推算固定调用次数或 AFP 绝对量。
- DeepSeek V4.1 Flash 在活动页有两段：带窗口的 0.75（至 2027-01-31）与其后的长期 1.25。快照只有一个折扣窗口，当前固化 0.75；窗口结束后读取会回到常规 2.5，直到下次按官方页面刷新，这是已知的表达限制，不代表官方恢复原价。
- 展示位置有两处、共用一个 [徽标契约](../src/rate-badge.mjs)：**会话模型选择器**（Core `LlmModelInfo.badge`，由适配器 `withRateBadges` 在 `listModels` 外面补）与**设置页模型卡片**。规则：两位小数 `x3.60`；活动期 tone `info` 并附剩余天数；未知倍率不挂徽标（不谎报免费）；点倍率 0 显示“免费”。徽标只进目录发现，不进入请求载荷、路由配置或用户覆盖，`resolveModel` 按 Core 契约不带 badge。
- AFP 规则页与活动页的展示更新时间可能不同；Kimi K3 在活动页列明的 5 折窗口已经结束，本地快照不记录任何折扣起止时间，直接展示常规值 10，不继续沿用规则页残留的“限时 5”文案。
- `auto`、`ark-code-latest` 和未知版本不显示固定倍率。现行抵扣表不再列出 MiniMax M3 与 Kimi K3，两者已从倍率表移除，旧缓存里的对应行不再挂徽标。经前缀兜底命中的未来版本按固化 ID 解析到同一条倍率。精确 ID 与别名映射见[倍率快照](../src/consumption-rates.json)；倍率用于模型目录和设置页，不进入推理请求。
- 官方活动页另写 Auto 模式在活动期内的抵扣系数（Agent 0.5，至 2027-03-31 23:59:59）。该值按套餐不同、且目标模型由控制台切换，单一倍率字段无法如实表达，因此控制台路由仍不显示倍率，也不据活动值推算调用次数。

## 显示名称

固定模型在快照中声明可读标签，例如“豆包 Seed 2.1 Pro”“DeepSeek V4.1 Flash”“Kimi K3.1 Pro”。读取旧缓存或重新拉取时，ID、带日期的别名和代码式名称采用该标签，已有可读的服务端名称保留。动态路由显示为“Auto（智能调度）”，其容量仍按未知项处理。

名称只用于展示；模型匹配、请求参数、开关和覆盖配置继续使用原调用 ID。设置页将 ID 收入默认折叠的“模型技术标识”，模型选择器获得相同的可读名称。

## 思考档位与传输边界

Plan 使用 `anthropic-messages`，原生档位字段为 `output_config.effort`。[Messages 文档](https://ark.volcengine.com/region:cn-beijing/docs/messages-api.md)明确将支持模型、默认与折叠规则链接到[深度思考表](https://ark.volcengine.com/region:cn-beijing/docs/deep-thinking.md)。逐模型证据、来源层级、精确缺项及验证状态见[模型思考审计](<model-thinking-audit.md>)；已确认的能力与线上请求验证分别记录。

| 模型 | 独立思考强度 / 其他状态 | 插件继承默认 | 默认关闭入口 | Messages 原生模式 |
|---|---|---|---|---|
| Doubao Evolving、2.1 Pro、2.1 Lite | low/medium/high（官方另有 minimal 不思考、none→minimal；本地只开放三档） | high | 提供 | enabled + effort |
| Doubao 2.0 Mini 260428 | low/medium/high（官方另有 minimal 不思考、none→minimal；本地只开放三档） | medium | 提供 | enabled + effort |
| DeepSeek V4.1 Flash 1214 / Flash 与 Economy 261017 | low/high/max（官方 minimal→low；本地未开放 minimal） | high | 提供 | adaptive + effort |
| DeepSeek V4 Pro / Flash GA | low/high/max（官方 none/minimal→关闭；本地用关闭入口表达） | high | 提供 | enabled + effort |
| Kimi K3.1 Pro | low/high/max；常驻思考，只开放三档 | max | 不提供 | enabled + effort |
| Kimi K3 | low/high/max；常驻思考 | 服务端默认，官方未列档位默认 | 不提供 | enabled + effort |
| Kimi K2.8 Preview | low/high/max | 服务端默认，官方未列 | 不提供，关闭未单列 | enabled + effort |
| Kimi K2.7 Code | 思考已确认（Coding 概览；Agent 侧未确认），可调独立档未列 | 服务端默认 | 不提供，关闭未单列 | server-default |
| GLM 5.3 | low/high/max；常驻思考 | 服务端默认；原厂为 max，火山未单列 | 不提供 | enabled + effort |
| GLM 5.3 Flash | low/high/max；常驻思考 | max，依据 Platform 260828；Plan backend260901 未另列 | 不提供 | enabled + effort |
| GLM 5.4 | low/high/max（按 GLM-5.2 及以上 reasoning_effort 声明与 5.3 系列档位推导；5.4 专页与火山深度表未单列） | 服务端默认 | 不提供；关闭入口未获声明 | enabled + effort |
| MiniMax M4 | low/medium/high/xhigh/max（MiniMax 官方目录 effort_options；forced_on 常驻思考） | 服务端默认（厂商 default_effort=default，火山未单列） | 不提供；forced_on 常驻思考 | enabled + effort |
| Auto / ark-code-latest | 动态目标，无固定统一档位 | 服务端默认 | 不提供统一保证 | server-default |
| 未手工声明的未来模型 | 通用兜底 `off/low/medium/high/max`；清单 `enabled_thinking: false` 时不提供档位 | 服务端默认（`null`，不强制默认档位） | 通用兜底提供 off 入口，不保证服务端支持 | enabled + effort |

该列前半为项目实际开放的思考强度，括号内为官方折叠规则。官方折叠描述服务端如何处理收到的值，不增加本地开放的档位；逐档位的 wire 取值见[本地实际开放档位](<model-thinking-audit.md#本地实际开放档位与-wire-取值>)。

- 模型级请求载荷适配将 Core 档位选择与最终 `thinking.type` 分开：V4.1 两款采用专页要求的 adaptive，其余已知可调模型采用 enabled；二者均使用 `output_config.effort`，不附带 Claude 预算/显示字段。关闭请求使用 disabled；未指定且官方默认未列时不补 effort。server-default 不注入思考控制。
- 快照是思考协议的人工核验来源，清单只有 `enabled_thinking` 布尔值，无法判断可调档位；因此已命中快照的模型保留快照档位，未命中的模型使用通用五档，具体可用档位仍以服务端为准。
- [官方插件 0.8.4 transport](https://unpkg.com/dsh-volcengine-plugin@0.8.4/transport.js)通用地把 adaptive 改为 enabled，与 [V4.1 专页](https://ark.volcengine.com/region:cn-beijing/docs/deepseek-v4-1-flash.md#reasoning-effort)“adaptive 才使 effort 生效”冲突；项目采用模型专页优先，不统一改写 V4.1。
- 兼容别名不增加独立强度；官方折叠规则描述服务端对传入值的处理，不是项目开放的档位集合。具体折叠与本地开放档位的对应按[逐模型规则](<model-thinking-audit.md#兼容别名折叠>)与[本地实际开放档位](<model-thinking-audit.md#本地实际开放档位与-wire-取值>)处理。
- 旧用户显式预算覆盖保留为兼容模式，与模型原生 effort 分开；Core 的 minimal=1024 预算仍开启思考，不等价于 Doubao 官方折叠里的 minimal 不思考。`reasoningEfforts:false` 仅表示不提供可调档，不表示模型无思考或强制关闭。

## 缓存与用户覆盖

- 旧目录中的通用 32768/8192 回退会在读取时与最新固化配置合并，更新内存中的能力默认值；不改写生产状态文件，不改变账号绑定、模型请求 ID 或启用状态。
- 新拉取的目录把清单实测结果保存在条目内的 `observedCapabilities`（`contextWindow`、`maxTokens`、`input`）。读取缓存时重新叠加到最新快照之上：容量与输入模态以清单为准，思考档位、默认档位和常驻控制以快照为准。该元数据进入 Core 前剥离。
- 清单字段逐项校验：只接受正安全整数与 Core 支持的模态，音频/视频不进入当前传输的能力声明；输出上限高于上下文时收敛到上下文。若清单同时给出更大的输出上限，已固化模型用于展示的输出滑杆上限也会同步抬高。控制台路由 `ark-code-latest` 是动态调度，忽略原始行的固定能力字段并保留保守声明。
- 旧目录把控制台路由记在 `auto` 名下时，读取阶段归一为 `ark-code-latest` 后仍走同一条固化配置；重名条目按首次出现去重，避免同一路由进入 Core 两次。
- `modelSettings` 仍是用户显式覆盖，优先于快照，恢复默认才清除覆盖。若目录更新移除了已保存的默认思考档位，原值保留，调用暂不强制失效档位；设置页提供提示和重新选择入口。显式自定义映射仍可定义自己的有效档位。
- 目录归一前可能把设置保存在 `auto` 名下；读取控制台路由时继续采用该设置，新保存写入 `ark-code-latest`，不改写旧键。
- 用户只缩小上下文而未显式指定输出时，继承输出被约束到有效上下文，避免更新默认值后出现输出大于上下文。
- 显式输出高于当前目录上下文（多由快照下调引起）时，原设置保留在 `modelSettings` 中，有效调用按上下文收敛并在设置页提示；这样单个模型不会让整条路由更新失败。
- `aliases` 和未核实标签只用于匹配/展示，进入 Core 模型描述前剥离，避免未知字段泄漏到第三方 schema。

## 维护与验收

更新时同时检查当前 Plan `model_id` / `output_name` 映射、对应套餐资料、冲突表和回归样本。`test/catalog-snapshot.test.mjs` 覆盖当前清单、整数值、显式别名、不同版本拒绝猜测、`auto`→`ark-code-latest` 归一、旧缓存与旧设置键升级、覆盖优先级和 Core 参数传播；`test/catalog-upstream-capabilities.test.mjs` 覆盖清单容量/图片模态进入新模型与 Core、快照协议保留、上限收敛、通用思考档位、显式 `enabled_thinking: false` 和坏字段回退。测试只验证本地声明，不代替真实服务端边界测量；控制台路由的可用请求 ID 以真实调用探针为准，见[验证记录](validation.md)。
