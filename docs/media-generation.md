# 图片生成与渲染

[返回主页](../README.md)

插件向 DSH 会话注册 `volc_imagine`，经火山方舟 Agent Plan 数据面（`https://ark.cn-beijing.volces.com/api/plan/v3`）调用 Seedream 图片模型。计费走官方 Agent Plan 额度并消耗套餐 AFP，受每日与每月额度约束。

## 启用方式

设置页「图片生成」分区通过**启用图片生成**单个开关控制：开启时同时确认按用量计费并启用 `volc_imagine`，关闭即停用工具；已生成的附件保留。未开启时默认模型选择器保持禁用。

默认图片模型选择器提供三个 Agent Plan 调用别名：

| 显示名称 | 调用 ID |
|---|---|
| Doubao Seedream 5.0 Pro | `doubao-seedream-5-0-pro` |
| Doubao Seedream 5.5 | `doubao-seedream-5.5` |
| Doubao Seedream 5.0 Flash | `doubao-seedream-5.0-flash` |

选择保存在 `state.media.imageModel`，工具未显式传 `model` 时使用该值；单次工具调用仍可在上述三个别名中另行指定。默认沿用 5.0 Pro。

图片工具使用 Agent Plan 所选账号的推理凭据：OAuth 账号取其绑定 profile 的 Key，凭据引用账号解析 `apiKeyRefs['agent-plan']`。未选择 Agent Plan 账号、未绑定套餐 profile 或凭据解析失败时工具明确报错，不产生请求。

## `volc_imagine`

同步图片生成、编辑与图层拆分，单次 300 秒超时。

| 参数 | 说明 |
|---|---|
| `prompt` | 生成或编辑时必填，≤8000 字符；拆分时可省略，由模型自动识别主要元素 |
| `model` | 上表三个别名；省略时使用设置页默认模型 |
| `image` / `images` | 会话图片引用、`session-latest`、本地路径、HTTPS URL 或 data URI；生成最多 10 张参考图，图层拆分必须传一张 PNG/JPEG |
| `size` | `1K` / `1.5K` / `2K`；生成可传 `宽x高`，默认 `2K`；图层拆分可传 `auto`，默认 `auto` |
| `output_format` | `png` / `jpeg`，插件默认 `png`；拆分时只控制底图，上层始终是透明 PNG |
| `background` | `transparent` 输出带 Alpha 的 PNG；`opaque` 请求不透明图；5.5 还可用 `auto`。图层拆分不传此参数 |
| `layer_decomposition` | `true` 拆分单张图；默认关闭 |
| `layer_decomposition_options` | 仅 5.5 拆分可用：`max_images` 为含底图的输出总数上限（2–100，方舟默认 30）；`text_recognition: true` 开启规整文字图层的富文本 OCR |
| `watermark` | 默认 true |

参考图格式为 jpeg/png/webp/bmp/tiff/gif，单文件 <30 MB；本地上传编码为 data URI 随请求发送。生成图片经白名单域名下载，远程签名 URL 不进入任务状态、工具返回值或日志。

### 透明 PNG 与图层拆分

**透明 PNG**：5.5 支持文生图及最多 10 张参考图，输入图无需透明通道。5.0 Pro 和 5.0 Flash 需要一张带 Alpha 的 PNG 参考图。`background: "transparent"` 不能与 `output_format: "jpeg"` 一起使用。

```json
{"model":"doubao-seedream-5.5","prompt":"一枚红色邮票，主体外为透明背景","background":"transparent"}
```

**图层拆分**：5.5 最多 1 张底图和 99 个图层；5.0 Pro / Flash 最多 1 张底图和 16 个图层。输入图的总像素需为 262,144–36,000,000，宽高比 1:16–16:1；若会话附件已被宿主转码为 WebP，改用原始 PNG/JPEG 路径或 URL。

```json
{"model":"doubao-seedream-5.5","image":"session-latest","layer_decomposition":true,"layer_decomposition_options":{"max_images":12,"text_recognition":true}}
```

`originals` 按 `z_index` 从底图（0）向上排列，保留原始尺寸、名称、描述、底图坐标系的绝对和归一化边界框，以及方舟实际返回的 `text_recognition`（逐行坐标和样式片段）。会话卡片分页显示并逐层下载；文字和样式可在图层详情查看。拆分产物是独立图像与位置数据，卡片不合成或编辑 PSD。

### 会话图片引用

模型在请求里看到的每张图片都带 Core 注入的 handle 文本（`Image "name" (sha256:…)`），但 handle 只有内容 ID，没有 `mediaType`、字节数与尺寸，模型无法凭它构造附件服务要求的完整引用。插件据此自动补全参数，模型不需要也不应该自行报告这些元数据：

- **完整 `sha256` 或 handle 原文**：插件在装配模型请求时扫描 messages 里的图片块，按内容哈希记住完整 `ImageAttachmentRef`；工具命中后经 `attachments.readImage` 读取并校验字节，再编码为 data URI。内容 ID 是精确引用，可跨会话使用。
- **8 位以上短摘要**：按内容前缀唯一匹配同一索引；匹配到多张或零张时明确报错，要求改给完整 sha256。
- **`session-latest`（也可写 `session` / `latest`）**：取**本会话**最近一张图片，用户刚上传或工具刚生成的图都算。会话标识缺失或本会话没有图片时明确报错，不回退到"全局最近一张"，避免把别的会话的图当成用户刚给的那张。`auto` 不作为别名，它在方舟语境里是控制台路由名。
- **`attachment={…}`**：工具结果会为每张生成图给出可直接复制的完整引用，它可以不经索引再次作为参考图。结果里的 `Original` 行是文件附件引用（无 `mediaType`/尺寸），只用于取原图字节，不能当参考图。

索引按内容寻址全局去重、按会话记录"最近一张"，容量有界（全局 512 条、每会话 64 条、最多 32 个会话，全局淘汰时同步剔除会话表悬空条目），随插件卸载清空；图片字节只在调用时读取，不进入状态文件、日志或工具返回值。附件对象已被清理或损坏时，工具给出可操作的中文提示而不是原始存储错误。

## 原始文件与会话预览

每次生成保存两类附件：

- **原始文件附件**：`attachments.saveFile` 逐字节保存方舟返回的 PNG/JPEG，格式、文件名和字节内容不被图片规范化改变。
- **会话图片附件**：`attachments.saveImage` 保存供模型后续视觉输入使用的图片。当前宿主可能对图片降采样、去元数据并重编码；不透明图片可规范化为 JPEG，含透明通道的图片可规范化为 WebP。

工具按下载字节核对格式与透明通道。普通图和底图按 `output_format` 核对；上层按透明 PNG 核对。不符合要求的文件不会保存。`meta.originals` 记录原文件引用、真实媒体类型和原图尺寸；拆分时所有图层仍可通过工具结果中的引用继续编辑，只有底图自动进入模型的视觉上下文。

官方参数依据：

- [图片生成教程](https://docs.volcengine.com/docs/ark/image-generation-tutorial?lang=zh)
- [Doubao Seedream 5.0 pro / flash 教程](https://docs.volcengine.com/docs/ark/seedream-5-0-pro?lang=zh)
- [Doubao Seedream 5.5 教程](https://docs.volcengine.com/docs/ark/seedream-5-5?lang=zh)
- [图片生成 API](https://docs.volcengine.com/docs/ark/image-generation-api?lang=zh)
- [Agent Plan 个人版模型上线公告](https://docs.volcengine.com/docs/ark/agent-plan-personal-model-release?lang=zh)
- [Agent Plan 个人版功能发布公告](https://docs.volcengine.com/docs/ark/agent-plan-personal-feature-release?lang=zh&mode=pure)

## 会话内渲染

Client 在 `tool.call.toolview` 以 `volc_imagine` 注册专用卡片：

- 生成中显示参数接收/生成状态；失败显示工具错误；成功以图片画廊为主。
- 新结果优先从原始文件路由渲染和下载，支持大图、1–4 倍缩放、重置、Esc 关闭与复制提示词。
- 原图引用不合法（如文件名含路径、文件大于 48 MiB）时，只尝试该位置的会话预览；没有对应预览会单独提示。原图引用合法但加载失败时，点击重试仍读取原图。
- **生成完成**或**拆分完成**只说明工具已完成。会话预览加载成功后才能查看大图和下载预览图；加载失败可在该图上重试，不会重新生成图片。多图的查看和下载操作在各自图片下方。
- 会话预览（包括没有 `meta.originals` 的旧结果）优先使用 `owner.loadImage`；仅当宿主未提供它时使用旧版 `sessions.readAttachment`。旧版加载失败的 Blob URL 在重试时回收，其余随组件卸载回收。
- 长提示词、模型、附件 ID 和原始工具文本位于折叠详情。

组件离线预览：[图片卡片](client-media-preview.png) · [图片设置](client-media-settings-preview.png)。

### 原始图片回源

`GET /plugins/dsh-volcengine-provider/image/file` 先过宿主准入：宿主装载 `connection` 服务时调用 `connection.requestRejection`，返回 401/403 的请求不进入本地判定与附件读取；宿主未装载该服务时退回本地检查。随后只接受回环来源、回环 Host 与同源/dsh-app Origin。请求携带工具结果已经公开的文件附件 ID、名称、字节数和真实媒体类型；路由校验参数后通过 `attachments.readFileStream` 回源，并再次核对流出长度。原始附件按内容寻址且不可变，成功响应使用 `private, max-age=3600` 与 `nosniff`；错误响应使用 `no-store`。`download=1` 时转为附件下载。路由随插件卸载注销，活动读取全部中断。

## 状态字段

`state.json` 的 `media` 为 `{ riskAcknowledged, imageTool, imageModel }`，经 `setMedia` 按 revision 校验写入。读取旧状态时丢弃 `videoTool`；`riskAcknowledged: false` 强制关闭图片工具。媒体状态不保存图片字节或远程签名 URL。
