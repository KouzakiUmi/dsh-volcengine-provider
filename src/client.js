// dsh-volcengine-provider —— 设置页（Client 侧）
//
// 页面职责：
//   1. 账号管理：密钥只在填写及保存请求中使用，读取账号时不回显。
//   2. 双套餐卡片：Agent 套餐与编程套餐各自独立选择账号、拉取模型目录、刷新额度。
//      页面可见时每 30 秒读取 Host 快照，自动采集和失败退避由 Host 负责。
//   3. 网页登录：用户打开官方链接，授权码只在本次提交时传给 Host，不接触 token。
//   4. 模型管理：套餐启用开关、逐模型启用开关、模型参数编辑与恢复默认。
//      套餐与模型的停用只影响路由注册，不会清掉账号选择与已保存的参数。
//
// 数据通道：所有交互都经由 remote.volcengineProvider.invoke({op: ...}) 单一接口往返，
// 返回 {ok, value} 或 {ok:false, error}。读取结果只带引用及配置状态。
//
// 实现约束：React createElement（无 JSX）、无 Node 依赖、无第三方新增安装。

// DSH 的 ModuleLoader 在工厂里注入 require；构建产物即浏览器端 CommonJS 工厂。
const react = typeof require === "function" ? require("react") : globalThis.React;
const h = (type, props, ...children) => {
  // Inline theme styles must not hide the native disabled state.
  const control = ['button', 'input', 'select', 'textarea'].includes(type);
  const buttonClass = type === 'button'
    ? `vcp-button${props?.style === style.primary ? ' vcp-button-primary' : ''}${props?.className ? ` ${props.className}` : ''}`
    : props?.className;
  const themedProps = buttonClass === props?.className ? props : { ...props, className: buttonClass };
  const visibleProps = control && props?.disabled
    ? { ...themedProps, style: { ...props.style, opacity: 0.5, cursor: 'not-allowed' } } : themedProps;
  return react.createElement(type, visibleProps, ...children);
};

// ── 常量 ─────────────────────────────────────────────────────────────────────

/** 两张套餐卡片，各自独立。 */
const PLANS = ['agent-plan', 'coding-plan'];

const PLAN_TITLES = {
  'agent-plan': '火山方舟 · Agent 套餐',
  'coding-plan': '火山方舟 · 编程套餐'
};

const PLAN_HINTS = {
  'agent-plan': '展示 5 小时 / 周 / 月 / 日四个窗口，并按能力范围分组；AFP 为绝对额度单位。',
  'coding-plan': '展示 5 小时 / 周 / 月三个额度窗口，接口只给已用百分比。'
};

const SETTINGS_TABS = [
  { id: 'quota', label: '额度' },
  { id: 'models', label: '模型' },
  { id: 'media', label: '图片生成' },
  // 账号与登录放最后：分区渲染顺序与标签顺序保持一致，读屏与脚本都不依赖隐式次序。
  { id: 'accounts', label: '账号与登录' }
];

function settingsTabAfter(key, current) {
  const index = SETTINGS_TABS.findIndex(tab => tab.id === current);
  if (index < 0) return null;
  if (key === 'Home') return SETTINGS_TABS[0].id;
  if (key === 'End') return SETTINGS_TABS[SETTINGS_TABS.length - 1].id;
  if (key === 'ArrowRight') return SETTINGS_TABS[(index + 1) % SETTINGS_TABS.length].id;
  if (key === 'ArrowLeft') return SETTINGS_TABS[(index - 1 + SETTINGS_TABS.length) % SETTINGS_TABS.length].id;
  return null;
}

/** 额度窗口名的展示词。 */
const WINDOW_KIND_LABELS = { '5h': '5 小时', week: '每周', month: '每月', day: '每日' };

/** AFP 额度线的分组标签：不同分组不是同一条账本，必须分开显示。 */
const WINDOW_GROUP_LABELS = {
  text: '文本 / 向量模型额度',
  all: '全能力月度额度',
  'daily-capabilities': '每日能力限额'
};

/**
 * 额度中间层：Host 定期采集，Client 只读快照。
 * 这里只负责按固定间隔拉一次轻量视图（内存读取，不触发上游查询），
 * 并据此刷新页面；采集节奏、失败退避和「保留上次成功值」都在 Host 侧完成。
 */
const QUOTA_POLL_MS = 30000;

/** 处于这三个状态时登录流程仍在进行，页面按秒轮询进度。 */
const LOGIN_ACTIVE_STATES = ['launching', 'waiting', 'verifying'];
// UI-only sentinel: never sent as an account ID to the host.
const NEW_LOGIN_ACCOUNT = '__new__';

const LOGIN_STATE_LABELS = {
  idle: '尚未开始登录。',
  launching: '正在生成官方登录链接…',
  waiting: '等待官方页面的授权码。',
  verifying: '正在验证登录结果…',
  success: '登录成功，凭据已保存。',
  cancelled: '登录已取消。',
  error: '登录失败。'
};

/**
 * 官方授权链接的放行规则：主机 → 允许的路径前缀。
 * 无浏览器两段式由官方 CLI 生成链接，Host 校验后下发给 Client 渲染；
 * 用 Map 而不是普通对象，避免原型链上的键被误当成白名单。
 */
const SAFE_LOGIN_PATHS = new Map([
  ['ark.volcengine.com', /^(?:\/region:cn-beijing)?\/arkcli\/login\/?$/],
  ['signin.volcengine.com', /^\/authorize\//]
]);

/** 登录方式说明；未知取值直接显示后端给的原文。 */
const AUTH_MODE_LABELS = {
  oauth: 'OAuth 登录（官方 ArkCli）',
  sso: 'OAuth 登录（官方 ArkCli）',
  'arkcli-oauth': 'OAuth 登录（官方 ArkCli）',
  'arkcli-sso': 'OAuth 登录（官方 ArkCli）',
  references: '凭据引用名'
};

/** 模型目录来源标签；未知取值直接显示后端给的原文。 */
const CATALOG_SOURCE_LABELS = {
  'local-snapshot': '本地快照',
  snapshot: '本地快照',
  remote: '官方接口'
};

/**
 * Core 已有的思考档位候选。档位映射字典只接受这些键，其余一律按非法处理。
 * 与 dsh-provider-config 规范里的标准档位保持一致。
 */
const KNOWN_EFFORTS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

/** 模型参数字段标签：保留技术字段名，方便和后端负载逐项对照。 */
const MODEL_FIELD_LABELS = {
  contextWindow: '上下文长度 contextWindow',
  maxTokens: '最大输出 token maxTokens',
  temperature: '温度 temperature'
};

/**
 * 思考模式文案。必须区分两种上游行为：
 *   原生 effort——按模型接口传递档位，由上游决定思考量；
 *   固定预算（budget_tokens）——档位先映射成固定 token 预算。
 */
const ADAPTIVE_MODE_OPTIONS = [
  { value: 'inherit', label: '继承目录默认' },
  { value: 'true', label: '模型原生档位：由模型决定思考量' },
  { value: 'false', label: '预算兼容模式：使用固定 token 预算' }
];

/**
 * 思考档位映射的说明。
 *
 * 语义边界必须讲清楚：reasoningEfforts=false 只是「不提供可选思考档位、按模型默认」，
 * 底层可能根本不发 thinking 字段，不能说成强制关闭思考；
 * 真正关闭思考是默认档位选 off、且映射里声明 off:null。
 */
const EFFORTS_HINT = '键是界面档位，值是发往上游的档位字符串；只有 off 可写 null（模型支持关闭时，默认档位选 off 且映射声明 off:null）；reasoningEfforts=false 只表示不提供可选思考档位，底层可能不发 thinking 字段，不等于强制关闭思考。';

/**
 * 固定预算模式上游真正消费的档位。
 * pi-ai 的预算模式只认 off/minimal/low/medium/high，xhigh 与 max 会被折叠成 high，
 * 且不消费映射值本身，所以预算模式下必须由界面拦住这两类写法。
 */
const BUDGET_EFFORTS = ['off', 'minimal', 'low', 'medium', 'high'];

/** 两种思考模式对档位映射的不同要求，切换模式时要说清楚差别。 */
const ADAPTIVE_MODE_HINTS = {
  true: '原生 effort 模式：按模型接口传递 JSON 中声明的档位，自动匹配 enabled 或 adaptive 请求方式。',
  false: `预算兼容模式：SDK 将 ${BUDGET_EFFORTS.join('/')} 转成预算，xhigh/max 会被折叠成 high，非 off 映射值须与档位同名；方舟官方档位使用原生模式。已有映射可手工调整 JSON。`
};

/**
 * 思考预设：一键写入常用的档位组合，避免手写 JSON。
 * 预设只组装已有的草稿字段（effortsMode/effortsText/defaultReasoning/adaptive），不引入新存储，
 * 因此旧版 Host 与已有保存逻辑无需改动即可消费。
 */
const THINKING_PRESETS = [
  { value: 'inherit', label: '继承目录默认' },
  { value: 'server', label: '服务端默认（不强制档位）' },
  { value: 'saver', label: '省 token（低档位）' },
  { value: 'max', label: '最强思考（高档位）' },
  { value: 'off', label: '关闭思考（如模型支持）' }
];

/** 省 token / 最强思考在目录档位里的候选顺序：按顺序取目录实际声明的第一个。 */
const SAVER_TIER_ORDER = ['low', 'minimal', 'medium'];
const MAX_TIER_ORDER = ['max', 'xhigh', 'high'];

/**
 * 计算各思考预设在当前模型上是否可用。
 * 不可用时返回 null/false，界面据此禁用对应预设按钮并给出原因。
 *
 * @param {object} model 目录里的模型对象
 * @returns {{saver: string|null, max: string|null, off: boolean}} 可用的档位（不可用为 null/false）
 */
function thinkingPresetAvailability(model) {
  const inherited = inheritedEfforts(model);
  const tiers = inherited && typeof inherited === 'object' ? Object.keys(inherited) : [];
  const pick = (order) => order.find((tier) => tiers.includes(tier)) ?? null;
  return {
    saver: pick(SAVER_TIER_ORDER),
    max: pick(MAX_TIER_ORDER),
    off: tiers.includes('off') && model?.canDisableThinking !== false
  };
}

/**
 * 把思考预设展开成参数草稿补丁（只含已有草稿字段）。
 * 省 token / 最强思考只改默认档位、不动档位映射，保留目录的全部可选档位；
 * 关闭思考在目录已声明 off:null 时同样只改默认档位，否则才写入最小映射 {off:null}。
 *
 * @param {string} preset 预设标识
 * @param {object} model 目录里的模型对象
 * @returns {object|null} 草稿补丁，不可用时返回 null
 */
function applyThinkingPreset(preset, model) {
  const availability = thinkingPresetAvailability(model);
  if (preset === 'inherit') return { effortsMode: 'inherit', effortsText: '', defaultReasoning: 'inherit', adaptive: 'inherit' };
  if (preset === 'server') return { effortsMode: 'inherit', effortsText: '', defaultReasoning: 'none', adaptive: 'inherit' };
  if (preset === 'saver' && availability.saver) return { effortsMode: 'inherit', effortsText: '', defaultReasoning: availability.saver, adaptive: 'inherit' };
  if (preset === 'max' && availability.max) return { effortsMode: 'inherit', effortsText: '', defaultReasoning: availability.max, adaptive: 'inherit' };
  if (preset === 'off' && availability.off) {
    const inherited = inheritedEfforts(model);
    const declaredOff = inherited && typeof inherited === 'object' ? inherited.off : undefined;
    if (declaredOff === null) return { effortsMode: 'inherit', effortsText: '', defaultReasoning: 'off', adaptive: 'inherit' };
    return { effortsMode: 'map', effortsText: JSON.stringify({ off: null }), defaultReasoning: 'off', adaptive: 'inherit' };
  }
  return null;
}

/** 温度与输出 token 的已知约束：思考开启时上游可能忽略温度。 */
const TEMPERATURE_HINT = '开启思考时上游可能忽略温度；输出 token 还受思考预算与上下文长度约束。';

const TRUSTED_CONNECTION_HINT = '请使用本机回环地址或 HTTPS（页面与基地址须同源），也可使用受信任的 DSH 桌面桥。不支持自定义 fetch 或 rpc 传输。';
const LOGIN_CONNECTION_HINT = `${TRUSTED_CONNECTION_HINT}当前连接不能发起网页登录、查看链接或提交授权码。`;
const KEY_CONNECTION_HINT = `${TRUSTED_CONNECTION_HINT}当前连接不能直接填写密钥。`;

// 只有本地发送前检查能确认请求未发出，不能凭远端返回的错误文案判断。
class LoginConnectionError extends Error {}

/**
 * 启动网页登录前必须让用户看到的影响说明。
 * 这几条是登录的真实副作用，缺一条就可能让人以为会覆盖本机 CLI 身份或删掉凭据。
 */
const LOGIN_CONFIRM_NOTES = [
  '可在任意设备上打开官方登录链接，确认身份后完成 SSO，再回到此设置页提交授权码。插件不会自动打开浏览器或读取官方网页。',
  '提交时，宿主校验授权码格式并交给官方 CLI 交换凭据。插件不保存授权码，也不将它写入日志。',
  '登录得到的凭据保存在本插件为该账号准备的隔离目录里，不会改变你原有 CLI 的默认身份。',
  '开始保存身份后不能取消。取消登录或删除账号都不会删除已经保存的凭据。',
  'OAuth 登录会绑定该账号可用的个人套餐，模型调用与额度查询使用对应套餐的登录身份，无需另外填写 AK/SK。',
  '官方 SSO 登录态有效期 48 小时：有效期内官方 CLI 自动续期凭据，到期后需要重新网页登录。',
  '授权码 10 分钟内有效；过期请取消本次登录并重新生成登录链接。'
];

/** 账号 ID、凭据引用名、Profile 名的取值规则（与 Host 端 state.mjs 保持一致）。 */
const ID_PATTERN = /^[a-z][a-z0-9-]{0,63}$/;
const REF_PATTERN = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const PROFILE_PATTERN = /^[\w.-]{1,80}$/;

/** 等待远端服务就绪的上限；超过即报错，不做无限轮询。 */
const SERVICE_DEADLINE_MS = 20000;
/** 登录进度轮询间隔。 */
const LOGIN_POLL_MS = 1000;

// ── 主题样式（只用设计令牌与继承，兼容深浅色） ───────────────────────────────

const style = {
  root: { display: 'flex', flexDirection: 'column', gap: 10 },
  title: { margin: 0, fontSize: 15, fontWeight: 650, lineHeight: 1.35, letterSpacing: '-.015em' },
  card: {
    minWidth: 0,
    border: '1px solid var(--dsw-alias-border-l3, var(--dsw-alias-border-l2, rgba(128,128,128,.24)))',
    borderRadius: 12,
    background: 'var(--dsw-alias-bg-layer-1, rgba(128,128,128,.025))'
  },
  cardTitle: { margin: 0, fontSize: 13, lineHeight: 1.4, fontWeight: 650 },
  row: { display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', minWidth: 0 },
  field: { display: 'flex', flexDirection: 'column', gap: 4, flex: '1 1 180px', minWidth: 0 },
  label: { fontSize: 12, lineHeight: 1.5, color: 'var(--dsw-alias-label-secondary, inherit)' },
  input: {
    width: '100%', minWidth: 0, minHeight: 26, boxSizing: 'border-box', padding: '4px 8px',
    borderRadius: 6, fontSize: 12,
    border: '1px solid var(--dsw-alias-border-l3, var(--dsw-alias-border-l2, rgba(128,128,128,.35)))',
    background: 'var(--dsw-alias-bg-layer-2, Canvas)', color: 'inherit', font: 'inherit'
  },
  btn: {
    display: 'inline-flex', alignItems: 'center', justifyContent: 'center', minHeight: 26,
    padding: '4px 9px', borderRadius: 6, fontSize: 12,
    border: '1px solid var(--dsw-alias-border-l3, var(--dsw-alias-border-l2, rgba(128,128,128,.3)))',
    background: 'var(--dsw-alias-bg-layer-2, rgba(128,128,128,.06))', color: 'inherit', cursor: 'pointer', font: 'inherit'
  },
  primary: {
    display: 'inline-flex', alignItems: 'center', justifyContent: 'center', minHeight: 26,
    padding: '4px 9px', borderRadius: 6, fontSize: 12, fontWeight: 600,
    border: '1px solid var(--dsw-alias-brand-primary, #2563eb)',
    background: 'var(--dsw-alias-button-primary-fill, var(--dsw-alias-brand-primary, #2563eb))',
    color: 'var(--dsw-alias-label-primary-foreground, #fff)',
    cursor: 'pointer', font: 'inherit'
  },
  danger: {
    display: 'inline-flex', alignItems: 'center', justifyContent: 'center', minHeight: 26,
    padding: '4px 9px', borderRadius: 6, fontSize: 12,
    border: '1px solid var(--dsw-alias-state-error-primary, rgba(220,38,38,.55))',
    background: 'transparent', color: 'var(--dsw-alias-label-primary, inherit)',
    cursor: 'pointer', font: 'inherit'
  },
  muted: { margin: 0, lineHeight: 1.55, fontSize: 12, color: 'var(--dsw-alias-label-secondary, inherit)', overflowWrap: 'anywhere' },
  error: { margin: 0, fontSize: 12, lineHeight: 1.6, fontWeight: 600, color: 'var(--dsw-alias-label-primary, inherit)', overflowWrap: 'anywhere' },
  warn: { margin: 0, fontSize: 12, lineHeight: 1.6, fontWeight: 600, color: 'var(--dsw-alias-label-primary, inherit)', overflowWrap: 'anywhere' },
  success: { margin: 0, fontSize: 12, lineHeight: 1.6, fontWeight: 600, color: 'var(--dsw-alias-label-primary, inherit)', overflowWrap: 'anywhere' },
  chip: {
    display: 'inline-flex', alignItems: 'center', maxWidth: '100%', fontSize: 11, lineHeight: 1.6,
    padding: '1px 8px', borderRadius: 999, whiteSpace: 'nowrap', overflowWrap: 'anywhere',
    color: 'var(--dsw-alias-label-secondary, inherit)',
    background: 'var(--dsw-alias-interactive-bg-hover, rgba(128,128,128,.08))'
  },
  subcard: {
    display: 'flex', flexDirection: 'column', gap: 8, minWidth: 0, padding: '10px',
    borderRadius: 8, background: 'var(--dsw-alias-bg-layer-2, rgba(128,128,128,.04))'
  },
  summary: { cursor: 'pointer', minHeight: 26, padding: '4px 0', fontSize: 12, color: 'var(--dsw-alias-label-secondary, inherit)' }
};

// Scoped CSS supplies interaction states and responsive grids which inline styles cannot express.
const CLIENT_STYLES = `
.vcp-settings{color:var(--dsw-alias-label-primary,inherit);color-scheme:light;max-width:960px;padding:4px 2px 16px;font-size:12px;line-height:1.5;container-type:inline-size;container-name:vcp}
body[data-ds-dark-theme] .vcp-settings{color-scheme:dark}
.vcp-settings *{box-sizing:border-box}.vcp-settings :focus-visible{outline:2px solid var(--dsw-alias-brand-primary,Highlight);outline-offset:2px}.vcp-settings input::placeholder,.vcp-settings textarea::placeholder{color:var(--dsw-alias-label-secondary,GrayText);opacity:1}.vcp-card{padding:10px 12px}
.vcp-content{display:flex;flex-direction:column;gap:10px}.vcp-content[data-empty=true] .vcp-account-panel{order:-1}.vcp-plan{display:flex;flex-direction:column;gap:10px;min-width:0;padding:12px;background:var(--dsw-alias-bg-layer-1,Canvas)}.vcp-plan-setup{display:flex;align-items:end;gap:8px;flex-wrap:wrap}.vcp-plan-toggle{display:flex;align-items:center;gap:6px;min-height:24px;white-space:nowrap;font-size:12px;font-weight:600}.vcp-plan-account{flex:1 1 170px}.vcp-plan-note{flex-basis:100%}
.vcp-account-body{display:flex;flex-direction:column;gap:8px;padding:8px 0 0}.vcp-accounts-disclosure>summary{display:flex;align-items:center;gap:8px;min-height:26px;cursor:pointer;list-style:none}.vcp-accounts-disclosure>summary::-webkit-details-marker{display:none}.vcp-accounts-disclosure>summary::after{content:'›';margin-left:auto;font-size:14px;line-height:1;transform:rotate(90deg)}.vcp-accounts-disclosure[open]>summary::after{transform:rotate(-90deg)}.vcp-accounts-disclosure[open]>summary{border-bottom:1px solid var(--dsw-alias-border-l4,rgba(128,128,128,.14));padding-bottom:8px}
.vcp-header{display:flex;align-items:center;gap:8px;padding:0 2px 2px}.vcp-header-copy{flex:1;min-width:0}.vcp-heading{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap}.vcp-heading-copy{flex:1 1 180px;min-width:0}.vcp-heading-copy p{margin-top:3px}.vcp-actions{display:flex;align-items:center;gap:6px;flex-wrap:wrap;min-width:0}
.vcp-select{width:100%;min-width:0;max-width:100%;flex:none}.vcp-settings select option{color:var(--dsw-alias-label-primary,CanvasText);background:var(--dsw-alias-bg-layer-1,Canvas)}.vcp-settings select option:disabled{color:var(--dsw-alias-label-secondary,GrayText)}.vcp-chip-row{display:flex;gap:6px;flex-wrap:wrap;min-width:0}.vcp-section{border-top:1px solid var(--dsw-alias-border-l4,rgba(128,128,128,.14));padding-top:10px;display:flex;flex-direction:column;gap:6px;min-width:0}
.vcp-notice{display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding:8px 10px;border-radius:8px;border:1px solid var(--dsw-alias-border-l4,rgba(128,128,128,.18));border-left:3px solid var(--dsw-alias-border-l3,rgba(128,128,128,.4));background:var(--dsw-alias-bg-layer-2,Canvas);overflow-wrap:anywhere}.vcp-notice>p{flex:1 1 180px;min-width:0}.vcp-notice-icon{display:inline-flex;align-items:center;justify-content:center;flex:none;width:18px;height:18px;border-radius:50%;background:var(--dsw-alias-label-secondary,#94a3b8);color:var(--dsw-alias-bg-layer-1,#fff);font-size:11px;font-weight:750;line-height:1}.vcp-notice[data-tone=error]{border-left-color:var(--dsw-alias-state-error-primary,#dc2626)}.vcp-notice[data-tone=warn]{border-left-color:var(--dsw-alias-state-warn-primary,#b45309)}.vcp-notice[data-tone=success]{border-left-color:var(--dsw-alias-state-success-primary,#16a34a)}.vcp-notice[data-tone=error] .vcp-notice-icon{background:var(--dsw-alias-state-error-primary,#dc2626)}.vcp-notice[data-tone=warn] .vcp-notice-icon{background:var(--dsw-alias-state-warn-primary,#b45309)}.vcp-notice[data-tone=success] .vcp-notice-icon{background:var(--dsw-alias-state-success-primary,#16a34a)}
.vcp-account{display:flex;flex-direction:column;gap:6px;min-width:0;padding:10px 0;border-top:1px solid var(--dsw-alias-border-l4,rgba(128,128,128,.14))}.vcp-account:first-child{padding-top:0;border-top:0}.vcp-account-title{font-size:12.5px;font-weight:650;overflow-wrap:anywhere}.vcp-model-list{display:flex;flex-direction:column;margin-top:4px}.vcp-model{display:flex;flex-direction:column;gap:6px;min-width:0;padding:9px 0;border-top:1px solid var(--dsw-alias-border-l4,rgba(128,128,128,.14))}.vcp-model:first-child{border-top:0}.vcp-model-name{font-weight:600;min-width:0;overflow-wrap:anywhere}.vcp-model-id{font-family:ui-monospace,'Cascadia Mono',Consolas,monospace;font-size:11px}
.vcp-fields{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px}.vcp-fields-three{grid-template-columns:repeat(3,minmax(0,1fr))}.vcp-quota-section{display:flex;flex-direction:column;gap:8px;min-width:0}.vcp-quota{display:grid;gap:10px}.vcp-quota-group{display:grid;gap:7px}.vcp-quota-group+.vcp-quota-group{margin-top:3px}.vcp-quota-group-title{font-size:12px;font-weight:600;color:var(--dsw-alias-label-secondary,inherit)}.vcp-quota-window{display:grid;gap:7px;min-width:0;padding:10px 11px;border-radius:9px;background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.07))}.vcp-quota-window[data-tone=error]{background:var(--dsw-alias-state-error-bg,rgba(220,38,38,.08))}.vcp-quota-window[data-tone=warn]{background:var(--dsw-alias-state-warn-bg,rgba(180,83,9,.08))}.vcp-quota-line{display:flex;align-items:center;gap:7px;min-width:0}.vcp-quota-name{font-size:12px;font-weight:600}.vcp-quota-value{display:flex;align-items:baseline;gap:4px;margin-left:auto;text-align:right;white-space:nowrap;font-variant-numeric:tabular-nums}.vcp-quota-percent{font-size:20px;line-height:1.05;font-weight:700;letter-spacing:-.025em;color:var(--dsw-alias-label-primary,inherit)}.vcp-quota-percent small{font-size:12px;font-weight:600}.vcp-quota-remaining{font-size:12px;color:var(--dsw-alias-label-secondary,inherit)}.vcp-quota-track{width:100%;height:8px;border-radius:99px;overflow:hidden;background:var(--dsw-alias-interactive-bg-active,rgba(128,128,128,.2))}.vcp-quota-fill{height:100%;border-radius:99px;background:var(--dsw-alias-brand-primary,#3b82f6)}.vcp-quota-window[data-tone=error] .vcp-quota-fill{background:var(--dsw-alias-state-error-primary,#dc2626)}.vcp-quota-window[data-tone=warn] .vcp-quota-fill{background:var(--dsw-alias-state-warn-primary,#b45309)}.vcp-quota-meta{display:grid;gap:2px;font-size:12px;line-height:1.5;color:var(--dsw-alias-label-secondary,inherit);overflow-wrap:anywhere}.vcp-quota-reset{display:flex;justify-content:space-between;gap:2px 10px;flex-wrap:wrap;font-size:11px;line-height:1.5;font-variant-numeric:tabular-nums;color:var(--dsw-alias-label-secondary,inherit)}.vcp-status-chip{display:inline-flex;align-items:center;gap:5px;padding:1px 7px;border-radius:99px;font-size:10.5px;line-height:1.5;white-space:nowrap;background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.09))}.vcp-status-chip::before{content:'';width:6px;height:6px;border-radius:50%;background:var(--dsw-alias-label-secondary,#94a3b8)}.vcp-status-chip[data-tone=warn]{background:var(--dsw-alias-state-warn-bg,rgba(180,83,9,.1))}.vcp-status-chip[data-tone=warn]::before{background:var(--dsw-alias-state-warn-primary,#b45309)}.vcp-status-chip[data-tone=error]{background:var(--dsw-alias-state-error-bg,rgba(220,38,38,.1))}.vcp-status-chip[data-tone=error]::before{background:var(--dsw-alias-state-error-primary,#dc2626)}.vcp-status-chip[data-tone=success]::before{background:var(--dsw-alias-state-success-primary,#16a34a)}
.vcp-details>summary{cursor:pointer}.vcp-details-body{display:flex;flex-direction:column;gap:6px;margin-top:4px;padding-top:8px;border-top:1px solid var(--dsw-alias-border-l4,rgba(128,128,128,.14))}.vcp-model-meta{display:flex;flex-direction:column;gap:4px}.vcp-editor,.vcp-confirm,.vcp-login-status{display:flex;flex-direction:column;gap:6px;padding:8px 0;border-top:1px solid var(--dsw-alias-border-l4,rgba(128,128,128,.16))}.vcp-confirm,.vcp-login-status{padding:8px 10px;border:1px solid var(--dsw-alias-border-l4,rgba(128,128,128,.18));border-left:3px solid var(--dsw-alias-state-warn-primary,#b45309);border-radius:8px;background:var(--dsw-alias-bg-layer-2,rgba(128,128,128,.04))}.vcp-empty{display:flex;flex-direction:column;gap:8px}
.vcp-button:hover:not(:disabled){box-shadow:0 0 0 1px var(--dsw-alias-brand-primary,Highlight)}.vcp-button:disabled{opacity:.55;cursor:not-allowed}.vcp-settings summary:hover{color:var(--dsw-alias-label-primary,inherit)}
@media(max-width:680px){.vcp-fields,.vcp-fields-three{grid-template-columns:1fr}.vcp-select{width:100%;min-width:0}}
@media(max-width:420px){.vcp-settings{padding:2px 0 16px}.vcp-card{padding:10px}.vcp-plan{padding:10px}.vcp-header{flex-wrap:wrap}.vcp-header>.vcp-actions{width:100%;justify-content:space-between}.vcp-heading{gap:8px}.vcp-heading>.vcp-actions{width:100%}.vcp-actions .vcp-button{flex:1 1 auto}.vcp-account-body{padding:8px 0 0}.vcp-section{padding-top:8px}.vcp-quota-reset{flex-direction:column}.vcp-plan-account{flex-basis:100%}}
@container vcp (max-width:680px){.vcp-fields,.vcp-fields-three{grid-template-columns:1fr}}
@container vcp (max-width:420px){.vcp-settings{padding:2px 0 16px}.vcp-plan{padding:10px}.vcp-header{flex-wrap:wrap}.vcp-header>.vcp-actions{width:100%;justify-content:space-between}.vcp-heading>.vcp-actions{width:100%}.vcp-actions .vcp-button{flex:1 1 auto}.vcp-account-body{padding:8px 0 0}.vcp-quota-reset{flex-direction:column}.vcp-plan-account{flex-basis:100%}}

/* Provider workspace: independent plan cards, compact quotas and model badges. */
.vcp-settings{max-width:1080px;padding:2px 0 16px;gap:10px;-webkit-font-smoothing:antialiased}
.vcp-content{gap:10px}.vcp-hero{position:relative;overflow:hidden;padding:12px 14px;border:1px solid var(--dsw-alias-border-l3,rgba(128,128,128,.2));border-radius:12px;background:linear-gradient(145deg,color-mix(in srgb,var(--dsw-alias-brand-primary,#2563eb) 8%,var(--dsw-alias-bg-layer-1,#fff)),var(--dsw-alias-bg-layer-1,#fff) 58%);box-shadow:0 4px 14px rgba(15,23,42,.04)}
.vcp-brand-mark{display:flex;align-items:center;justify-content:center;flex:none;width:32px;height:32px;border-radius:10px;background:var(--dsw-alias-brand-primary,#2563eb);color:var(--dsw-alias-label-primary-foreground,#fff);font-size:16px;font-weight:750;box-shadow:0 3px 8px color-mix(in srgb,var(--dsw-alias-brand-primary,#2563eb) 24%,transparent)}
.vcp-hero-subtitle{margin:3px 0 0;max-width:64ch;font-size:11px;line-height:1.55;color:var(--dsw-alias-label-secondary,inherit)}.vcp-eyebrow{margin-bottom:2px;font-size:10px;font-weight:700;letter-spacing:.09em;color:var(--dsw-alias-label-secondary,inherit)}
.vcp-plan{gap:10px;padding:12px;border:1px solid var(--dsw-alias-border-l3,rgba(128,128,128,.2));border-radius:12px;background:var(--dsw-alias-bg-layer-1,Canvas);box-shadow:0 2px 8px rgba(15,23,42,.03)}.vcp-plan-setup{align-items:stretch}.vcp-plan-account{flex-basis:100%}.vcp-plan-toggle{display:inline-flex;align-items:center;gap:6px;min-height:24px;font-size:11px;font-weight:600;white-space:nowrap;cursor:pointer}
.vcp-switch-input{appearance:none;-webkit-appearance:none;position:relative;flex:none;width:30px;height:18px;margin:0;border:1px solid var(--dsw-alias-border-l3,rgba(128,128,128,.35));border-radius:999px;background:var(--dsw-alias-bg-layer-2,rgba(128,128,128,.12));color:var(--dsw-alias-label-primary,#1f2937);cursor:pointer}.vcp-switch-input::after{content:'';position:absolute;top:2px;left:2px;width:12px;height:12px;border-radius:50%;background:currentColor;box-shadow:0 1px 3px rgba(0,0,0,.2)}.vcp-switch-input:checked{border-color:var(--dsw-alias-brand-primary,#2563eb);background:var(--dsw-alias-brand-primary,#2563eb);color:var(--dsw-alias-label-primary-foreground,#fff)}.vcp-switch-input:checked::after{transform:translateX(12px)}body[data-ds-dark-theme] .vcp-switch-input:checked{color:#11161e}.vcp-switch-input:disabled{opacity:.55;cursor:not-allowed}
.vcp-status-chip{display:inline-flex;align-items:center;gap:5px;padding:2px 8px;border:1px solid var(--dsw-alias-border-l4,rgba(128,128,128,.18));border-radius:999px;font-size:10.5px;line-height:1.6;white-space:nowrap;color:var(--dsw-alias-label-secondary,inherit);background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.06))}.vcp-status-chip::before{content:'';width:6px;height:6px;border-radius:50%;background:currentColor}.vcp-status-chip[data-tone=success]{color:var(--dsw-alias-state-success-primary,#15803d);border-color:color-mix(in srgb,currentColor 30%,transparent);background:color-mix(in srgb,currentColor 8%,transparent)}.vcp-status-chip[data-tone=warn]{color:var(--dsw-alias-state-warn-primary,#b45309);border-color:color-mix(in srgb,currentColor 30%,transparent);background:color-mix(in srgb,currentColor 8%,transparent)}
.vcp-quota{grid-template-columns:1fr;gap:8px}.vcp-quota-group{grid-template-columns:repeat(auto-fit,minmax(min(100%,200px),1fr));gap:8px}.vcp-quota-group-title{grid-column:1/-1}.vcp-quota-window{padding:8px;border:1px solid var(--dsw-alias-border-l4,rgba(128,128,128,.12));background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.045))}.vcp-quota-track{height:6px}.vcp-quota-percent{font-size:18px}.vcp-quota-meta{font-size:11px}.vcp-section{gap:6px;padding-top:8px}
.vcp-model-list{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,280px),1fr));gap:8px;margin-top:8px}.vcp-model{position:relative;display:flex;flex-direction:column;gap:8px;min-width:0;padding:10px;border:1px solid var(--dsw-alias-border-l3,rgba(128,128,128,.18));border-radius:10px;background:var(--dsw-alias-bg-layer-2,rgba(128,128,128,.035));box-shadow:inset 0 1px 0 rgba(255,255,255,.035)}.vcp-model:first-child{border-top:1px solid var(--dsw-alias-border-l3,rgba(128,128,128,.18))}.vcp-model[data-disabled=true]{opacity:.66}.vcp-model-head{display:flex;align-items:flex-start;justify-content:space-between;gap:8px;min-width:0}.vcp-model-toggle{display:flex;align-items:flex-start;gap:9px;flex:1 1 auto;min-width:0;cursor:pointer}.vcp-model-toggle .vcp-switch-input{margin-top:1px}.vcp-model-heading{display:flex;align-items:center;gap:6px;flex-wrap:wrap;min-width:0;font-size:13px;line-height:1.45}.vcp-model-name{font-size:13.5px;font-weight:650;overflow-wrap:anywhere}.vcp-model-tags{display:flex;gap:5px;flex-wrap:wrap}.vcp-model-tag{display:inline-flex;align-items:center;padding:2px 7px;border:1px solid var(--dsw-alias-border-l4,rgba(128,128,128,.16));border-radius:999px;font-size:10px;line-height:1.55;white-space:nowrap;color:var(--dsw-alias-label-secondary,inherit);background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.04))}.vcp-model-tag[data-tone=accent]{color:var(--dsw-alias-brand-primary,#2563eb);border-color:color-mix(in srgb,currentColor 25%,transparent);background:color-mix(in srgb,currentColor 6%,transparent)}.vcp-model-tag[data-tone=warn]{color:var(--dsw-alias-state-warn-primary,#b45309)}
.vcp-rate-badge{display:inline-flex;align-items:center;gap:4px;padding:1px 7px;border:1px solid color-mix(in srgb,var(--dsw-alias-brand-primary,#2563eb) 35%,transparent);border-radius:999px;background:color-mix(in srgb,var(--dsw-alias-brand-primary,#2563eb) 8%,transparent);color:var(--dsw-alias-brand-primary,#2563eb);font-size:10.5px;font-weight:750;line-height:1.6;white-space:nowrap;font-variant-numeric:tabular-nums}.vcp-rate-badge small{font-size:8.5px;font-weight:650;opacity:1}.vcp-rate-badge[data-discount=true]{color:var(--dsw-alias-state-success-primary,#15803d);border-color:color-mix(in srgb,currentColor 35%,transparent);background:color-mix(in srgb,currentColor 9%,transparent)}
.vcp-model-actions{display:flex;justify-content:flex-end;gap:6px;flex-wrap:wrap;margin-top:auto}.vcp-model-actions .vcp-button{min-height:24px;padding:3px 8px;font-size:11px}.vcp-model .vcp-details{padding-top:2px;border-top:1px solid var(--dsw-alias-border-l4,rgba(128,128,128,.12))}.vcp-model .vcp-details>summary{min-height:22px;padding:3px 0;font-size:11px}.vcp-account-panel{border-radius:12px;padding:12px 14px}.vcp-button{transition:border-color .15s ease,box-shadow .15s ease}.vcp-button-primary{border-color:var(--dsw-alias-brand-primary,#2563eb)}
@media(max-width:680px){.vcp-hero{padding:12px}.vcp-plan{padding:12px}.vcp-model-list{grid-template-columns:1fr}}
@media(max-width:420px){.vcp-plan{padding:10px}.vcp-brand-mark{width:30px;height:30px;border-radius:9px;font-size:15px}.vcp-hero .vcp-header-copy{flex:1 1 calc(100% - 42px)}.vcp-hero-subtitle{font-size:11px}.vcp-model-head{flex-direction:column}.vcp-model-head>.vcp-chip-row{padding-left:39px}.vcp-quota{grid-template-columns:1fr}}
@media(prefers-reduced-motion:reduce){.vcp-settings *{scroll-behavior:auto!important;transition:none!important}}
.vcp-media-billing{margin:0;padding:8px 10px;border-radius:8px;border:1px solid var(--dsw-alias-border-l4,rgba(128,128,128,.18));background:var(--dsw-alias-bg-layer-2,rgba(128,128,128,.04));font-size:12px;line-height:1.5}
.vcp-media-tool{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;padding:6px 10px;border-radius:8px;border:1px solid var(--dsw-alias-border-l4,rgba(128,128,128,.14))}
.vcp-media-tool-copy{flex:1 1 200px;min-width:0}
.vcp-media-tool-name{font-size:13px;font-weight:650}
.vcp-media-tool-name code{font-size:11px;font-weight:400;color:var(--dsw-alias-label-secondary,inherit)}
.vcp-media-tool p{margin:2px 0 0;font-size:12px}
.vcp-media-model{display:grid;gap:4px;flex:1 1 240px;min-width:0}
.vcp-media-model>span{font-size:12px;color:var(--dsw-alias-label-secondary,inherit)}
.vcp-tabs{display:flex;gap:2px;overflow-x:auto;overflow-y:hidden;border-bottom:1px solid var(--dsw-alias-border-l4,rgba(128,128,128,.16));scrollbar-width:thin;padding:2px 2px 0}
.vcp-tab{flex:none;min-height:34px;padding:6px 11px;margin-bottom:-1px;border:0;border-bottom:2px solid transparent;border-radius:7px 7px 0 0;background:transparent;color:var(--dsw-alias-label-secondary,inherit);cursor:pointer;font:inherit;font-size:12px;white-space:nowrap}
.vcp-tab:focus-visible{outline-offset:-2px}
.vcp-tab:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.07));color:var(--dsw-alias-label-primary,inherit)}
.vcp-tab[aria-selected=true]{border-bottom-color:var(--dsw-alias-brand-primary,Highlight);color:var(--dsw-alias-label-primary,inherit);font-weight:650}
.vcp-tabpanel,.vcp-tab-section{display:flex;flex-direction:column;gap:10px;min-width:0}
.vcp-plan-panel{border:1px solid var(--dsw-alias-separator-primary,color-mix(in srgb,currentColor 16%,transparent));border-radius:10px;background:color-mix(in srgb,currentColor 2%,transparent);min-width:0}
.vcp-plan-panel>summary{cursor:pointer;padding:8px 10px;font-size:12.5px;font-weight:700;display:flex;align-items:center;justify-content:space-between;gap:8px;list-style:none}
.vcp-plan-panel>summary::-webkit-details-marker{display:none}
.vcp-plan-panel>summary::after{content:"▾";font-size:10px;opacity:.7;transition:transform .12s ease}
.vcp-plan-panel[open]>summary::after{transform:rotate(180deg)}
.vcp-plan-panel-meta{font-size:11px;font-weight:600;color:var(--dsw-alias-label-secondary,GrayText);font-variant-numeric:tabular-nums;text-align:right}
.vcp-plan-panel-body{display:flex;flex-direction:column;gap:10px;padding:0 10px 10px;min-width:0}
.vcp-plan-access{display:flex;flex-direction:column;gap:10px;min-width:0}
.vcp-tab-section[hidden],.vcp-plan-section[hidden]{display:none!important}
`;

function installStyles() {
  if (typeof document === 'undefined' || !document.head || !document.createElement) return () => {};
  // Each plugin instance owns its element: an older instance can dispose without
  // removing styles still needed by a newer overlapping instance.
  const element = document.createElement('style');
  element.dataset.volcengineProvider = '';
  element.textContent = CLIENT_STYLES;
  document.head.append(element);
  let active = true;
  return () => {
    if (!active) return;
    active = false;
    element.remove();
  };
}

function SectionHeading({ eyebrow, title, description, action }) {
  return h('div', { className: 'vcp-heading' },
    h('div', { className: 'vcp-heading-copy' },
      eyebrow ? h('div', { className: 'vcp-eyebrow' }, eyebrow) : null,
      h('h3', { style: style.cardTitle }, title),
      description ? h('p', { style: style.muted }, description) : null),
    action ?? null);
}

function Notice({ tone = 'muted', role, children, action }) {
  return h('div', { className: 'vcp-notice', 'data-tone': tone },
    h('span', { className: 'vcp-notice-icon', 'aria-hidden': 'true' }, ({ error: '×', warn: '!', success: '✓', muted: '…' })[tone] || 'i'),
    h('p', { role, style: style[tone] || style.muted }, children),
    action ?? null);
}

function StatusChip({ tone = 'muted', children }) {
  return h('span', { className: 'vcp-status-chip', 'data-tone': tone }, children);
}

function ModelTag({ tone = 'muted', title, children }) {
  return h('span', { className: 'vcp-model-tag', 'data-tone': tone, title }, children);
}

function ConsumptionBadge({ plan, consumption }) {
  // 倍率文案与选择器徽标共用同一份契约（rate-badge.mjs），避免两个渲染面各写一套规则。
  const badge = rateBadge(consumption);
  if (!badge) return null;
  const note = rateBadgeNote(consumption);
  const regular = formatRate(consumption.regularMultiplier);
  const active = consumption.discounted
    ? (consumption.discountEndsAt
      ? `限时活动价，至 ${formatTime(consumption.discountEndsAt)} 结束，之后恢复常规倍率 ${regular ?? '—'}。`
      : `长期活动价，官方未公布截止时间；活动结束后恢复常规倍率 ${regular ?? '—'}。`)
    : '当前按常规倍率展示。';
  const title = plan === 'agent-plan'
    ? `Agent Plan AFP 输入/输出抵扣系数均为 ${badge.label}。${active}`
    : `以官方 Agent Plan AFP 系数作相对消耗参考 ${badge.label}；Coding Plan 不以此换算固定调用次数或 AFP 绝对量。${active}`;
  return h('span', {
    className: 'vcp-rate-badge', 'data-discount': consumption.discounted ? 'true' : 'false',
    title, 'aria-label': `消耗倍率 ${badge.label}${consumption.discounted ? '，限时活动' : ''}`
  }, badge.label, note ? h('small', null, note) : null);
}

// ── 纯函数小工具 ─────────────────────────────────────────────────────────────

/**
 * 把后端消息里的授权码 / token 片段抹掉。
 * 协议本身不传这些值，这里只是前端侧的最后一道保险。
 *
 * @param {unknown} value 任意文本
 * @returns {string} 脱敏后的文本
 */
function redactSecrets(value) {
  if (typeof value !== 'string' || !value) return '';
  return value
    // 形如 code=… / access_token=… / authorization_code=… 的键值对一律抹掉值。
    .replace(/\b(code|access_token|id_token|refresh_token|authorization_code|token)\s*=\s*[^\s&"',;]+/gi, '$1=[REDACTED]')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi, 'Bearer [REDACTED]');
}

/**
 * 统一取出可读的错误文本。
 *
 * @param {unknown} error 抛出的值
 * @returns {string} 脱敏后的错误描述
 */
function describeError(error) {
  if (!error) return '未知错误。';
  const raw = error instanceof Error
    ? error.message
    : typeof error === 'string'
      ? error
      : typeof error.message === 'string'
        ? error.message
        : String(error);
  return redactSecrets(raw) || '未知错误。';
}

/**
 * 判断是否属于「设置已被别人改动」的保存冲突。
 *
 * @param {unknown} error 抛出的值
 * @returns {boolean} 是否为 revision 冲突
 */
function isRevisionConflict(error) {
  const raw = error instanceof Error
    ? error.message
    : typeof error === 'string'
      ? error
      : typeof error?.message === 'string'
        ? error.message
        : String(error ?? '');
  return /设置已改变|请刷新后重试|revision|冲突/i.test(raw);
}

/**
 * 只放行官方授权链接，并且原样转交。
 *
 * 授权 URL 里的查询参数是 OAuth 流程的一部分，改写（哪怕只是删参数）都可能让授权失效，
 * 所以这里只做校验、不做任何重写：通过时直接返回原文。
 *
 * 放行规则：https、无用户名密码、无自定义端口、主机在白名单内，
 * 且 ark.volcengine.com 只允许 /arkcli/login 路径、signin.volcengine.com 只允许 /authorize/ 路径。
 *
 * @param {unknown} value 后端给出的链接
 * @returns {string|null} 可安全渲染的链接，不可信则返回 null
 */
function safeLoginUrl(value) {
  if (typeof value !== 'string' || !value) return null;
  let url;
  try { url = new URL(value); } catch { return null; }
  if (url.protocol !== 'https:') return null;
  if (url.username || url.password || url.port) return null;
  const allowedPath = SAFE_LOGIN_PATHS.get(url.hostname.toLowerCase());
  if (allowedPath === undefined) return null;
  if (!allowedPath.test(url.pathname)) return null;
  return value;
}

/**
 * 格式化时间戳。
 *
 * @param {unknown} value ISO 时间串
 * @returns {string} 本地时间
 */
function formatTime(value) {
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date.toLocaleString() : String(value ?? '');
}

/** 只使用接口返回的有效时间，不根据窗口类型猜测重置周期。 */
function resetEpoch(value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function resetCountdown(value, now, autoRefresh) {
  const target = resetEpoch(value);
  if (target === null) return value ? '重置时间不可用' : '重置时间未提供';
  const seconds = Math.ceil((target - now) / 1000);
  // 轮询会自动更新窗口；到期本身不推断额度已恢复，只提示等待下一次刷新。
  if (seconds <= 0) return autoRefresh ? '已到重置时间，等待自动刷新' : '已到重置时间，请手动刷新';
  const days = Math.floor(seconds / 86400);
  const hours = Math.floor(seconds % 86400 / 3600);
  const minutes = Math.floor(seconds % 3600 / 60);
  const remainder = seconds % 60;
  if (days) return `距重置 ${days}天${hours ? ` ${hours}小时` : ''}`;
  if (hours) return `距重置 ${hours}小时${minutes ? ` ${minutes}分钟` : ''}`;
  return `距重置 ${minutes ? `${minutes}分 ` : ''}${remainder}秒`;
}

/** 登录态临期提醒阈值：剩余不超过 2 小时升级为警告。 */
const LOGIN_EXPIRY_WARN_MS = 2 * 60 * 60 * 1000;

/**
 * OAuth 登录态到期展示：只使用 Host 下发的到期元数据（refresh_token 的 exp），未知时不显示。
 * 到期与临期给出重新登录指引，其余展示绝对时间与剩余时长；剩余时间随页面轮询重算。
 *
 * @param {object} account 账号快照
 * @param {number} [now] 当前毫秒时间戳
 * @returns {{tone: string, text: string}|null} 提示色调与文本；不适用时 null
 */
function loginExpiryView(account, now = Date.now()) {
  if (!isOAuth(account) || typeof account.oauthExpiresAt !== 'string') return null;
  const at = Date.parse(account.oauthExpiresAt);
  if (!Number.isFinite(at)) return null;
  const remaining = at - now;
  if (remaining <= 0) return { tone: 'error', text: '登录态已到期，请重新网页登录；到期后额度查询与凭据续期不可用。' };
  const minutes = Math.ceil(remaining / 60000);
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor(minutes % 1440 / 60);
  const mins = minutes % 60;
  const label = days ? `${days}天${hours ? ` ${hours}小时` : ''}` : hours ? `${hours}小时${mins ? ` ${mins}分钟` : ''}` : `${mins}分钟`;
  if (remaining <= LOGIN_EXPIRY_WARN_MS) return { tone: 'warn', text: `登录态将在 ${label}后到期（${formatTime(account.oauthExpiresAt)}），请及时重新网页登录。` };
  return { tone: 'muted', text: `登录态有效至 ${formatTime(account.oauthExpiresAt)}（剩余 ${label}），有效期内官方 CLI 自动续期。` };
}

/** 账号卡片上的登录态到期提示。 */
function LoginExpiryNote({ account }) {
  const view = loginExpiryView(account);
  if (!view) return null;
  return h('p', { style: style[view.tone] || style.muted, role: view.tone === 'error' ? 'alert' : undefined }, view.text);
}

/**
 * 百分比保留一位小数。
 *
 * @param {number} value 数值
 * @returns {string} 文本
 */
function formatPercent(value) {
  const rounded = Math.round(Number(value) * 10) / 10;
  return Number.isFinite(rounded) ? String(rounded) : '0';
}

function formatTokenCount(value) {
  if (!Number.isFinite(value) || value <= 0) return '未知';
  if (value >= 1024 * 1024) {
    const amount = value / (1024 * 1024);
    return `${Number.isInteger(amount) ? amount : amount.toFixed(1)}M`;
  }
  if (value >= 1024) {
    const amount = value / 1024;
    return `${Number.isInteger(amount) ? amount : amount.toFixed(1)}K`;
  }
  return String(value);
}

/**
 * 归一化登录状态。
 *
 * @param {unknown} value 后端返回的登录对象
 * @returns {{jobId: string|null, accountId: string|null, state: string, message: string, url: string|null, authMode: string|null}} 登录状态
 */
function normalizeLogin(value) {
  // 空回包不等于 Host 明确返回 idle；否则会误停轮询并提前解锁账号。
  if (typeof value?.state !== 'string' || !Object.hasOwn(LOGIN_STATE_LABELS, value.state)
    || (value.state === 'idle' ? value.jobId != null : typeof value.jobId !== 'string' || !value.jobId.trim())) {
    throw new Error('登录状态不完整，请刷新状态。');
  }
  const source = value;
  return {
    jobId: typeof source.jobId === 'string' ? source.jobId : null,
    accountId: typeof source.accountId === 'string' ? source.accountId : null,
    state: source.state,
    message: typeof source.message === 'string' ? redactSecrets(source.message) : '',
    url: typeof source.url === 'string' ? source.url : null,
    authMode: typeof source.authMode === 'string' ? source.authMode : null,
    committing: source.committing === true,
    ...(['arkcli-update-required', 'binding-save-unconfirmed'].includes(source.errorKind) ? { errorKind: source.errorKind } : {})
  };
}

function isNewLogin(login, attempt) {
  return Boolean(login.jobId && login.jobId !== attempt.previousJobId && login.accountId === attempt.accountId);
}

function normalizeLoginAction(value, target, action) {
  const next = normalizeLogin(value);
  // cancel() 返回 Host 的当前任务，即使请求已无法取消原任务。
  const matches = next.jobId === target.jobId && next.accountId === target.accountId;
  if (matches && action === 'cancel' && (next.committing ? next.state === 'verifying'
    : ['cancelled', 'success', 'error'].includes(next.state))) return next;
  if (matches && action === 'submit' && next.state === 'verifying' && !next.committing) {
    // submitCode() 同步进入核验阶段。这个回包无需携带任何文案、链接或额外数据。
    return { jobId: target.jobId, accountId: target.accountId, state: 'verifying', message: '', url: null };
  }
  throw new Error('登录操作结果未确认');
}

function advanceLogin(previous, next) {
  // 同一登录任务只能向前推进。较早发出的读取或提交回包可能晚于下一次轮询。
  const sameJob = previous.jobId === next.jobId
    && (!previous.accountId || !next.accountId || previous.accountId === next.accountId);
  if (sameJob && next.jobId && LOGIN_ACTIVE_STATES.includes(next.state)) {
    const stage = LOGIN_ACTIVE_STATES.indexOf(previous.state);
    if (stage < 0 || stage > LOGIN_ACTIVE_STATES.indexOf(next.state) || (previous.committing && !next.committing)) return previous;
  }
  // Host 保留上次终态。补读到旧记录或其他账号时，注明它不是本次目标；
  // 此后提示只跟随该记录，不能带到下一项任务。
  const attempt = previous.lostStart;
  if (attempt && (sameJob || (!previous.jobId && previous.state === 'launching')) && !isNewLogin(next, attempt)) {
    next = { ...next, lostStart: attempt };
  }
  const action = previous.pendingAction ?? previous.inFlightAction;
  if (!sameJob && action) return { ...next, replacedAction: action };
  if (sameJob && previous.replacedAction) return { ...next, replacedAction: previous.replacedAction };
  // RPC 尚未返回时，等待或仍可取消的进度只能说明查询当时的状态。
  if (sameJob && previous.inFlightAction && !next.committing && LOGIN_ACTIVE_STATES.includes(next.state)
    && (action === 'cancel' || next.state === 'waiting')) return { ...next, inFlightAction: action };
  return next;
}

function replacedLoginActionText(login) {
  const action = login.replacedAction === 'cancel' ? '取消结果' : '授权码提交结果';
  const current = login.jobId ? '当前显示的是另一登录任务。' : '当前未检测到登录任务。';
  return `原任务已不在当前记录中，${action}无法确认。${current}`;
}

function loginRecoveryText(login, accounts) {
  const { accountId, previousJobId } = login.lostStart;
  if (login.jobId) {
    const found = login.jobId === previousJobId ? '上次登录' : login.accountId ? '其他账号的登录' : '未标明账号的登录';
    return `只查到${found}记录，无法确认本次登录（${accountId}）的结果。请核对账号绑定后再决定是否重试。`;
  }
  const help = accounts.some(account => account.id === accountId)
    ? `请在本地账号（${accountId}）上重试。` : '请重新选择账号或发起网页登录。';
  return `连接已恢复，未检测到进行中的登录。${help}`;
}

function loginProgressText(login) {
  if (login.committing) return '正在保存登录身份，不能取消。请等待结果。';
  if (!login.jobId) return '启动结果暂无法确认，正在同步。请勿重复登录或修改账号与套餐。';
  if (login.pendingAction === 'cancel') return '取消结果未确认，正在同步登录进度，请等待结果。';
  if (login.pendingAction === 'submit') return '授权码提交结果未确认，正在同步登录进度，请勿重复提交。';
  return '登录期间暂不能修改账号与套餐，请完成登录或取消后继续。';
}

function loginResultText(login) {
  if (login.errorKind === 'binding-save-unconfirmed') return login.message || '保存结果未确认，请刷新状态核对账号绑定。';
  if (login.state === 'cancelled' && login.message.startsWith('登录已取消')) return login.message;
  return [LOGIN_STATE_LABELS[login.state], login.message].filter(Boolean).join(' ');
}

/**
 * 账号 ID 冲突检查（新增时）。
 *
 * @param {string} id 账号 ID
 * @param {Array<{id: string}>} accounts 现有账号
 * @param {string|null} editingId 正在编辑的账号 ID
 * @returns {boolean} 是否重复
 */
function isDuplicateId(id, accounts, editingId) {
  if (editingId) return false;
  return accounts.some((item) => item && item.id === id);
}

/**
 * 表单校验：只校验引用名与展示字段，不涉及任何密钥本体。
 *
 * @param {object} draft 表单草稿
 * @param {Array<{id: string}>} accounts 现有账号
 * @param {string|null} editingId 正在编辑的账号 ID
 * @returns {string|null} 错误文案，通过校验时返回 null
 */
function validateAccountDraft(draft, accounts, editingId) {
  const id = String(draft?.id ?? '').trim();
  const label = String(draft?.label ?? '').trim();
  if (!ID_PATTERN.test(id)) return '账号 ID 须以小写字母开头，只能包含小写字母、数字与连字符。';
  if (isDuplicateId(id, accounts, editingId)) return '该账号 ID 已存在。';
  if (!label) return '请填写账号名称。';
  if (label.length > 80) return '账号名称过长（最多 80 个字符）。';
  for (const plan of PLANS) {
    const ref = String(draft?.apiKeyRefs?.[plan] ?? '').trim();
    if (ref && !REF_PATTERN.test(ref)) return `${PLAN_TITLES[plan]} 的推理凭据引用名不合法（只允许字母、数字与下划线，且以字母或下划线开头）。`;
  }
  // AK/SK 引用名是可选的：走 OAuth 登录的账号不需要它们；有值时才校验格式。
  const accessKeyRef = String(draft?.accessKeyRef ?? '').trim();
  if (accessKeyRef && !REF_PATTERN.test(accessKeyRef)) return 'AccessKey 引用名不合法。';
  const secretKeyRef = String(draft?.secretKeyRef ?? '').trim();
  if (secretKeyRef && !REF_PATTERN.test(secretKeyRef)) return 'SecretKey 引用名不合法。';
  const profile = String(draft?.cliProfile ?? '').trim();
  if (profile && !PROFILE_PATTERN.test(profile)) return 'ArkCli Profile 名称不合法。';
  return null;
}

/**
 * 把表单草稿整理成后端要的账号对象（只含引用名）。
 *
 * @param {object} draft 表单草稿
 * @returns {object} 账号负载
 */
function accountPayload(draft) {
  const apiKeyRefs = {};
  for (const plan of PLANS) {
    const ref = String(draft?.apiKeyRefs?.[plan] ?? '').trim();
    if (ref) apiKeyRefs[plan] = ref;
  }
  const payload = {
    id: String(draft?.id ?? '').trim(),
    label: String(draft?.label ?? '').trim(),
    apiKeyRefs,
    accessKeyRef: String(draft?.accessKeyRef ?? '').trim(),
    secretKeyRef: String(draft?.secretKeyRef ?? '').trim()
  };
  const profile = String(draft?.cliProfile ?? '').trim();
  if (profile) payload.cliProfile = profile;
  return payload;
}

/**
 * 空表单草稿。
 *
 * @returns {object} 草稿
 */
function emptyDraft() {
  return { id: '', label: '', apiKeyRefs: { 'agent-plan': '', 'coding-plan': '' }, accessKeyRef: '', secretKeyRef: '', cliProfile: '' };
}

/**
 * 由已有账号生成表单草稿。
 *
 * @param {object} account 后端账号对象
 * @returns {object} 草稿
 */
function draftFromAccount(account) {
  return {
    id: String(account?.id ?? ''),
    label: String(account?.label ?? ''),
    apiKeyRefs: {
      'agent-plan': String(account?.apiKeyRefs?.['agent-plan'] ?? ''),
      'coding-plan': String(account?.apiKeyRefs?.['coding-plan'] ?? '')
    },
    accessKeyRef: String(account?.accessKeyRef ?? ''),
    secretKeyRef: String(account?.secretKeyRef ?? ''),
    cliProfile: String(account?.cliProfile ?? '')
  };
}

function accountEditBaseline(account) {
  return JSON.stringify([accountPayload(draftFromAccount(account)), account?.authMode, account?.loggedAt]);
}

// 身份只消费后端给出的安全摘要，不枚举或回显未知字段。
function accountName(account) {
  return account?.displayName || account?.label || account?.id || '未知账号';
}

function isOAuth(account) {
  return ['oauth', 'sso', 'arkcli-oauth', 'arkcli-sso'].includes(account?.authMode);
}

function planAuth(account, plan) {
  const oauth = isOAuth(account);
  const bound = Boolean(account?.oauthProfiles?.[plan]);
  const inference = oauth ? bound : Boolean(account?.hasApiKeys?.[plan]);
  const quota = typeof account?.hasQuotaAccess?.[plan] === 'boolean'
    ? account.hasQuotaAccess[plan]
    : oauth ? bound : Boolean(account?.hasQuotaKeys);
  return { oauth, bound, inference, quota };
}

function finiteQuotaNumber(value) {
  if (value === null || value === undefined || value === '' || typeof value === 'boolean') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function busyMessage(key) {
  if (!key) return '';
  const [operation, plan, model] = key.split(':');
  const target = PLAN_TITLES[plan] || '';
  const messages = {
    use: `正在为${target}启用所选账号…`, select: `正在切换${target}的账号…`, models: `正在拉取${target}的模型目录…`,
    quota: `正在查询${target}的额度…`, provider: `正在更新${target}的启用状态…`,
    model: `正在更新模型 ${model} 的启用状态…`, settings: `正在保存模型 ${model} 的参数…`,
    reset: `正在恢复模型 ${model} 的默认参数…`, login: '正在启动官方网页登录…',
    'cancel-login': '正在取消登录…', save: '正在保存账号…', delete: '正在删除账号…',
    'submit-login-code': '正在提交授权码并验证登录…', media: '正在更新图片生成设置…'
  };
  return messages[operation] || '正在处理…';
}

// ── 模型管理（客户端侧校验与载荷组装） ────────────────────────────────────────

/**
 * 读取套餐启用状态。旧快照没有 enabled 字段时按启用处理，避免升级后功能被静默关掉。
 *
 * @param {object} snapshot 整份快照
 * @param {string} plan 套餐标识
 * @returns {boolean} 是否启用
 */
function providerEnabledOf(snapshot, plan) {
  const value = snapshot?.enabled?.[plan];
  if (value === undefined || value === null) return true;
  return Boolean(value);
}

/**
 * 把思考档位映射整理成一句可读说明。
 *
 * @param {unknown} efforts 档位映射、false 或 undefined
 * @returns {string} 说明文本
 */
function effortSummary(efforts) {
  if (efforts === false) return '不提供可选思考档位';
  if (!efforts || typeof efforts !== 'object') return '继承目录默认';
  const entries = Object.entries(efforts);
  if (!entries.length) return '继承目录默认';
  return entries.map(([tier, value]) => (tier === 'off' && value === null ? 'off=关闭思考' : `${tier}=${String(value)}`)).join('、');
}

/**
 * 描述某个模型当前的参数覆盖。
 *
 * @param {object} model 目录里的模型对象
 * @returns {string} 说明文本
 */
function describeModelSettings(model) {
  const settings = model?.settings && typeof model.settings === 'object' ? model.settings : {};
  const parts = [];
  if (Number.isFinite(settings.contextWindow)) parts.push(`上下文长度 ${settings.contextWindow}`);
  if (Number.isFinite(settings.maxTokens)) parts.push(`最大输出 ${settings.maxTokens}`);
  if (Number.isFinite(settings.temperature)) parts.push(`温度 ${settings.temperature}`);
  if (Object.hasOwn(settings, 'imageInput')) parts.push(`图片输入 ${settings.imageInput ? '启用' : '禁用'}`);
  if (Object.hasOwn(settings, 'toolsEnabled')) parts.push(`工具调用 ${settings.toolsEnabled ? '启用' : '禁用'}`);
  if (Object.hasOwn(settings, 'reasoningEfforts')) parts.push(`思考档位 ${effortSummary(settings.reasoningEfforts)}`);
  if (Object.hasOwn(settings, 'defaultReasoning')) parts.push(`默认档位 ${settings.defaultReasoning === null ? '不强制' : String(settings.defaultReasoning)}`);
  if (Object.hasOwn(settings, 'forceAdaptiveThinking')) parts.push(settings.forceAdaptiveThinking ? '原生 effort 模式' : '固定预算模式');
  return parts.length ? parts.join('，') : '继承目录默认';
}

/**
 * 描述某个模型最终生效的参数。
 *
 * @param {object} model 目录里的模型对象
 * @returns {string} 说明文本，空串表示后端没有给出生效值
 */
function describeEffective(model) {
  const effective = model?.effective && typeof model.effective === 'object' ? model.effective : null;
  if (!effective) return '';
  const parts = [];
  if (Number.isFinite(effective.contextWindow)) parts.push(`上下文长度 ${effective.contextWindow}`);
  if (Number.isFinite(effective.maxTokens)) parts.push(`最大输出 ${effective.maxTokens}`);
  if (Number.isFinite(effective.temperature)) parts.push(`温度 ${effective.temperature}`);
  if (typeof effective.imageInput === 'boolean') parts.push(`图片输入 ${effective.imageInput ? '启用' : '禁用'}`);
  if (typeof effective.toolsEnabled === 'boolean') parts.push(`工具调用 ${effective.toolsEnabled ? '启用' : '禁用'}`);
  if (Object.hasOwn(effective, 'reasoningEfforts')) parts.push(`思考档位 ${effortSummary(effective.reasoningEfforts)}`);
  if (Object.hasOwn(effective, 'defaultReasoning')) parts.push(`默认档位 ${effective.defaultReasoning === null ? '不强制' : String(effective.defaultReasoning)}`);
  if (effective.reasoningEfforts === false) parts.push('思考控制按模型默认');
  else if (Object.hasOwn(effective, 'forceAdaptiveThinking')) parts.push(effective.forceAdaptiveThinking ? '原生 effort 模式' : '固定预算模式');
  return parts.join('，');
}

/**
 * 由模型对象生成参数草稿。草稿只保存原始覆盖值：留空即表示继承目录默认。
 *
 * @param {object} model 目录里的模型对象
 * @returns {object} 草稿
 */
function modelDraftFrom(model) {
  const settings = model?.settings && typeof model.settings === 'object' ? model.settings : {};
  const efforts = settings.reasoningEfforts;
  let effortsMode = 'inherit';
  let effortsText = '';
  if (efforts === false) effortsMode = 'none';
  else if (efforts && typeof efforts === 'object') {
    effortsMode = 'map';
    effortsText = JSON.stringify(efforts);
  }
  const defaultReasoning = settings.defaultReasoning === undefined
    ? 'inherit'
    : settings.defaultReasoning === null
      ? 'none'
      : String(settings.defaultReasoning);
  const adaptive = settings.forceAdaptiveThinking === undefined
    ? 'inherit'
    : settings.forceAdaptiveThinking === true
      ? 'true'
      : 'false';
  return {
    contextWindow: settings.contextWindow === undefined ? '' : String(settings.contextWindow),
    maxTokens: settings.maxTokens === undefined ? '' : String(settings.maxTokens),
    temperature: settings.temperature === undefined ? '' : String(settings.temperature),
    imageInput: settings.imageInput === undefined ? 'inherit' : settings.imageInput ? 'true' : 'false',
    toolsEnabled: settings.toolsEnabled === undefined ? 'inherit' : settings.toolsEnabled ? 'true' : 'false',
    effortsMode,
    effortsText,
    defaultReasoning,
    adaptive
  };
}

/**
 * 取目录里生效的档位映射（草稿未覆盖时使用）。
 *
 * @param {object} model 目录里的模型对象
 * @returns {unknown} 档位映射、false 或 undefined
 */
function inheritedEfforts(model) {
  // Inheriting removes saved overrides: the effective object still contains those overrides.
  return model?.defaults?.reasoningEfforts;
}

/**
 * 列出当前草稿下可用的思考档位。
 *
 * 自定义映射优先；映射非法时回退到目录里的有效档位，保证界面仍可操作。
 *
 * @param {object} draft 参数草稿
 * @param {object} model 目录里的模型对象
 * @returns {Array<string>} 档位列表
 */
function draftTiers(draft, model) {
  const mode = draft?.effortsMode ?? 'inherit';
  if (mode === 'none') return [];
  if (mode === 'map') {
    try {
      const parsed = JSON.parse(String(draft?.effortsText ?? '').trim() || 'null');
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return Object.keys(parsed).filter(tier => tier !== 'off' || model?.canDisableThinking !== false || typeof parsed.off === 'string');
    } catch {
      // 非法 JSON：交由校验环节报错，这里回退到目录里的有效档位。
    }
  }
  const inherited = inheritedEfforts(model);
  if (inherited && typeof inherited === 'object') return Object.keys(inherited).filter(tier => tier !== 'off' || model?.canDisableThinking !== false || typeof inherited.off === 'string');
  return [];
}

/**
 * 把参数草稿整理成后端负载，并做基础格式校验。
 *
 * 这里只做格式层面的兜底：后端仍会独立校验同一份负载，
 * 前端校验的目的是不让明显非法的值发出去、并在界面上直接说明原因。
 *
 * @param {object} draft 参数草稿
 * @param {object} model 目录里的模型对象
 * @returns {{settings: object|null, error: string|null}} 负载或错误说明
 */
function parseModelSettings(draft, model) {
  const problems = [];
  const fieldErrors = {};
  const fail = (field, message) => {
    problems.push(message);
    if (!fieldErrors[field]) fieldErrors[field] = message;
  };
  const settings = {};
  const text = (key) => String(draft?.[key] ?? '').trim();

  for (const key of ['contextWindow', 'maxTokens']) {
    const raw = text(key);
    if (!raw) continue; // 空值＝继承目录默认，不写进负载。
    const value = Number(raw);
    if (!/^\d+$/.test(raw) || !Number.isSafeInteger(value) || value <= 0) {
      fail(key, `${MODEL_FIELD_LABELS[key]} 须为正整数。`);
      continue;
    }
    settings[key] = value;
  }

  const temperature = text('temperature');
  if (temperature) {
    const value = Number(temperature);
    if (!Number.isFinite(value) || value < 0 || value > 1) fail('temperature', '温度 temperature 须为 0 到 1 之间的数值。');
    else settings.temperature = value;
  }

  for (const key of ['imageInput', 'toolsEnabled']) {
    const value = draft?.[key] ?? 'inherit';
    if (value === 'true') settings[key] = true;
    else if (value === 'false') settings[key] = false;
  }

  const effortsMode = draft?.effortsMode ?? 'inherit';
  // 生效中的档位映射：自定义映射用草稿里的值，继承时用目录里的有效值。
  let effortsMap = null;
  if (effortsMode === 'none') {
    settings.reasoningEfforts = false;
  } else if (effortsMode === 'map') {
    const effortProblems = [];
    let parsed = null;
    try {
      parsed = JSON.parse(text('effortsText') || 'null');
    } catch {
      effortProblems.push('思考档位映射必须是合法 JSON。');
    }
    if (!effortProblems.length) {
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) effortProblems.push('思考档位映射必须是 JSON 对象。');
    }
    if (!effortProblems.length) {
      const entries = Object.entries(parsed);
      if (entries.some(([tier]) => !KNOWN_EFFORTS.includes(tier))) effortProblems.push(`思考档位只接受 Core 已有档位：${KNOWN_EFFORTS.join(' / ')}。`);
      if (entries.some(([tier, value]) => value === null && tier !== 'off')) effortProblems.push('只有 off 档位允许为 null。');
      if (entries.some(([tier, value]) => tier !== 'off' && (typeof value !== 'string' || !value.trim()))) effortProblems.push('除 off 外的档位必须映射到非空字符串。');
      if (!entries.some(([tier]) => tier !== 'off')) effortProblems.push('至少要声明一个非 off 档位。');
    }
    if (effortProblems.length) effortProblems.forEach((message) => fail('effortsText', message));
    else {
      settings.reasoningEfforts = parsed;
      effortsMap = parsed;
    }
  } else {
    const inherited = inheritedEfforts(model);
    if (inherited && typeof inherited === 'object') effortsMap = inherited;
  }

  // 固定预算模式的上游只消费 off/minimal/low/medium/high，且不消费映射值本身：
  // xhigh/max 会被折叠成 high，非同名的映射值也不会生效。
  if ((draft?.adaptive ?? 'inherit') === 'false' && effortsMap) {
    const badTiers = Object.keys(effortsMap).filter((tier) => !BUDGET_EFFORTS.includes(tier));
    const badValues = Object.entries(effortsMap)
      .filter(([tier, value]) => tier !== 'off' && value !== tier)
      .map(([tier]) => tier);
    const badOff = Object.entries(effortsMap)
      .filter(([tier, value]) => tier === 'off' && value !== null)
      .map(([tier]) => tier);
    const suffix = effortsMode === 'map'
      ? '；请手工调整 JSON 映射（不会自动删除已有映射）'
      : '；当前档位映射来自目录默认，请改为自定义 JSON 映射';
    if (badTiers.length || badValues.length) {
      fail('adaptive', `预算模式仅支持 ${BUDGET_EFFORTS.join('/')}，非 off 映射值与档位同名${suffix}`);
    }
    if (badOff.length) fail('adaptive', `预算模式下 off 档位只能为空值（null）${suffix}`);
  }

  if (model?.canDisableThinking === false && effortsMap?.off === null) fail('effortsText', '该模型为常驻思考，请移除 off 映射或改用思考预设。');
  const defaultReasoning = draft?.defaultReasoning ?? 'inherit';
  if (defaultReasoning === 'none') {
    settings.defaultReasoning = null;
  } else if (defaultReasoning !== 'inherit') {
    if (!draftTiers(draft, model).includes(defaultReasoning)) fail('defaultReasoning', '默认思考档位必须是有效档位建议改用思考预设一键写入。');
    else settings.defaultReasoning = defaultReasoning;
  }

  const adaptive = draft?.adaptive ?? 'inherit';
  if (adaptive === 'true') settings.forceAdaptiveThinking = true;
  else if (adaptive === 'false') settings.forceAdaptiveThinking = false;

  if (problems.length) return { settings: null, error: problems.join(' '), fieldErrors };
  return { settings, error: null, fieldErrors: null };
}

// ── 展示组件 ─────────────────────────────────────────────────────────────────

/**
 * 一条额度窗口的摘要：剩余百分比、绝对额度、重置时间、范围。
 *
 * @param {object} window 窗口对象
 * @returns {object} 渲染用的 {text, tone}
 */
function windowSummary(window) {
  const parts = [];
  let tone = 'muted';
  const used = finiteQuotaNumber(window?.percent);
  if (used !== null) {
    const remaining = Math.max(0, Math.min(100, 100 - used));
    parts.push(`剩余 ${formatPercent(remaining)}%`);
    if (remaining <= 0) tone = 'error';
    else if (remaining <= 10) tone = 'warn';
  }
  const detail = window?.detail;
  if (detail && finiteQuotaNumber(detail.used) !== null && finiteQuotaNumber(detail.limit) !== null) {
    parts.push(`已用 ${detail.used} / ${detail.limit} ${detail.unit ?? ''}`.trim());
  }
  if (detail?.scope) parts.push(`范围 ${detail.scope}`);
  return { text: parts.join(' · ') || '额度数据暂不可用', tone };
}

/**
 * 额度窗口列表：按分组（group）分块展示，不同额度线不混在一起。
 *
 * @param {object} props 组件属性
 * @returns {object} 元素树
 */
function QuotaWindows({ quota, autoRefresh }) {
  const [now, setNow] = react.useState(() => Date.now());
  // 每个套餐共享一个时钟；仅更新额度组件，不反复重绘模型列表。
  const resetSignature = JSON.stringify((Array.isArray(quota?.windows) ? quota.windows : [])
    .map(window => window?.resetsAt ?? null));
  react.useEffect(() => {
    const targets = JSON.parse(resetSignature).map(resetEpoch).filter(value => value !== null);
    const current = Date.now();
    setNow(current);
    const future = targets.filter(value => value > current);
    if (!future.length) return undefined;
    const latest = Math.max(...future);
    const timer = setInterval(() => {
      const currentTime = Date.now();
      setNow(currentTime);
      if (currentTime >= latest) clearInterval(timer);
    }, 1000);
    return () => clearInterval(timer);
  }, [resetSignature]);
  if (!quota) return autoRefresh ? h('p', { style: style.muted }, '后台正在采集额度，采集完成后会自动显示；也可点击「刷新额度」立即采集。') : null;
  if (quota.state === 'no-key') {
    // no-key 有两种成因：OAuth 账号没绑定该套餐，或引用名账号缺 AK/SK。
    // 先显示后端给的原因，再补一条网页登录的出路。
    const detail = quota.error ? describeError(quota.error) : '该账号暂无可用的额度鉴权凭据。';
    const hint = /登录/.test(detail) ? '' : ' 可用该账号的「网页登录」完成 OAuth 绑定后重试。';
    return h(Notice, { tone: 'warn' }, `额度查询不可用：${detail}${hint}`);
  }
  if (quota.state === 'error') {
    return h(Notice, { tone: 'error', role: 'alert' }, `额度查询失败：${describeError(quota.error)}`);
  }
  const windows = Array.isArray(quota.windows) ? quota.windows : [];
  if (!windows.length) return h('p', { style: style.muted }, '该账号没有可展示的额度窗口（可能未订阅此套餐）。');
  const groups = [];
  for (const item of windows) {
    const key = typeof item?.group === 'string' ? item.group : '';
    let group = groups.find((entry) => entry.key === key);
    if (!group) {
      group = { key, label: key ? (WINDOW_GROUP_LABELS[key] ?? key) : '', windows: [] };
      groups.push(group);
    }
    group.windows.push(item);
  }
  return h('div', { className: 'vcp-quota' },
    groups.map((group, index) => h('section', { key: group.key || `g${index}`, className: 'vcp-quota-group', 'aria-label': group.label || '额度窗口' },
      group.label ? h('div', { className: 'vcp-quota-group-title' }, group.label) : null,
      group.windows.map((item, position) => {
        const summary = windowSummary(item);
        const percent = finiteQuotaNumber(item?.percent);
        const remaining = percent === null ? null : Math.max(0, Math.min(100, 100 - percent));
        const resetTime = resetEpoch(item?.resetsAt);
        const resetPassed = resetTime !== null && resetTime <= now;
        const label = WINDOW_KIND_LABELS[item?.kind] ?? item?.kind ?? '窗口';
        const detail = item?.detail;
        const usageParts = [
          detail && finiteQuotaNumber(detail.used) !== null && finiteQuotaNumber(detail.limit) !== null
            ? `已用 ${detail.used} / ${detail.limit} ${detail.unit ?? ''}`.trim() : null,
          detail?.scope ? `范围 ${detail.scope}` : null,
          typeof detail?.note === 'string' && detail.note ? detail.note : null
        ].filter(Boolean);
        return h('div', { key: `${item?.kind ?? 'w'}-${position}`, className: 'vcp-quota-window', 'data-tone': summary.tone },
          h('div', { className: 'vcp-quota-line' },
            h('span', { className: 'vcp-quota-name' }, label),
            summary.tone !== 'muted' ? h(StatusChip, { tone: summary.tone }, resetPassed && remaining === 0 ? '已用尽 · 待刷新' : resetPassed ? '待刷新' : summary.tone === 'error' ? '已用尽' : '余量不足') : null,
            h('span', { className: 'vcp-quota-value' }, remaining === null
              ? h('span', { style: style.muted }, '百分比未提供')
              : [
                h('strong', { key: 'value', className: 'vcp-quota-percent' }, formatPercent(remaining), h('small', null, '%')),
                h('span', { key: 'label', className: 'vcp-quota-remaining' }, '剩余')
              ])),
          remaining !== null ? h('div', {
            className: 'vcp-quota-track', role: 'progressbar',
            'aria-valuemin': 0, 'aria-valuemax': 100, 'aria-valuenow': remaining,
            'aria-label': `${label}剩余额度`, 'aria-valuetext': `剩余 ${formatPercent(remaining)}%`
          }, h('div', { className: 'vcp-quota-fill', style: { width: `${remaining}%`, minWidth: remaining > 0 ? 4 : 0 } })) : null,
          usageParts.length ? h('div', { className: 'vcp-quota-meta' }, usageParts.join(' · ')) : null,
          h('div', { className: 'vcp-quota-reset', 'aria-live': 'off' },
            h('span', null, resetCountdown(item?.resetsAt, now, autoRefresh)),
            resetEpoch(item?.resetsAt) !== null
              ? h('time', { dateTime: item.resetsAt, title: '仅在接口返回有效时间时显示倒计时' }, `重置于 ${formatTime(item.resetsAt)}`) : null));
      })
    ))
  );
}

/**
 * 按模型的目录理论上限给稀疏档位（codex 式 standard/extended/maximum 思路）：
 * 上下文固定档 128K/256K/512K/1M，输出固定档 32K/64K/128K/256K，
 * 只保留不超过该模型上限的部分；理论上限本身总是顶档（"最大"），
 * 已有自定义值保留为独立凹点，不因改成滑块而吞掉任意整数。
 * ceiling 为字段的真实上限：上下文取目录 contextWindow，输出取目录 maxTokensCeiling
 * （未声明时退回默认 maxTokens）——部分模型可协商输出上限高于目录默认值。
 */
const CAPACITY_LEVELS = {
  contextWindow: [131072, 262144, 524288, 1048576],
  maxTokens: [32768, 65536, 131072, 262144]
};
function capacityStops(key, ceilingValue, currentValue) {
  const ceiling = Number.isSafeInteger(ceilingValue) && ceilingValue > 0 ? ceilingValue : undefined;
  const stops = new Set((CAPACITY_LEVELS[key] ?? []).filter(level => ceiling === undefined || level <= ceiling));
  if (ceiling !== undefined) stops.add(ceiling);
  if (Number.isSafeInteger(currentValue) && currentValue > 0) stops.add(currentValue);
  return [...stops].sort((a, b) => a - b);
}

/**
 * codex-connect 式离散凹点滑块：键盘方向键/Home/End 与 pointer 拖拽均可到达档位。
 * choices 为升序整数刻度；value 必须等于某个刻度（调用方负责把自定义值并进 choices）。
 */
function CapacitySlider({ choices, value, label, disabled, onChange }) {
  const selected = Math.max(0, choices.indexOf(value));
  const [preview, setPreview] = react.useState();
  const drag = react.useRef();
  react.useEffect(() => { if (drag.current === undefined) setPreview(undefined); }, [value]);
  const locked = disabled || choices.length === 1;
  const current = preview === undefined ? selected : preview;
  const active = choices[Math.max(0, Math.min(choices.length - 1, Math.round(current)))];
  const color = 'var(--dsw-alias-brand-primary, #2563eb)';
  const position = (index) => `${(index + 0.5) * 100 / choices.length}%`;
  const rawPosition = (event) => {
    const rect = event.currentTarget.getBoundingClientRect();
    return rect.width > 0 ? Math.max(0, Math.min(choices.length - 1, (event.clientX - rect.left) / rect.width * choices.length - 0.5)) : selected;
  };
  const cancel = () => { drag.current = undefined; setPreview(undefined); };
  const choose = (index) => {
    const choice = choices[index];
    if (!locked && choice !== undefined && choice !== value) onChange(choice);
  };
  return h('div', {
    role: 'slider', tabIndex: locked ? -1 : 0,
    'aria-label': label, 'aria-disabled': locked,
    'aria-valuemin': 0, 'aria-valuemax': choices.length - 1,
    'aria-valuenow': Math.round(current), 'aria-valuetext': formatTokenCount(active),
    'data-stops': choices.join(','),
    style: { position: 'relative', width: '100%', maxWidth: 560, height: 30, flexShrink: 0, touchAction: 'pan-y', userSelect: 'none', cursor: locked ? 'default' : 'ew-resize', opacity: disabled ? 0.5 : 1 },
    onKeyDown: (event) => {
      if (event.key === 'Escape') { cancel(); return; }
      if (locked) return;
      const index = event.key === 'Home' ? 0 : event.key === 'End' ? choices.length - 1
        : event.key === 'ArrowLeft' || event.key === 'ArrowDown' ? Math.max(0, selected - 1)
          : event.key === 'ArrowRight' || event.key === 'ArrowUp' ? Math.min(choices.length - 1, selected + 1) : undefined;
      if (index !== undefined) { event.preventDefault(); choose(index); }
    },
    onPointerDown: (event) => {
      if (locked || event.button !== 0) return;
      event.preventDefault(); event.currentTarget.focus(); event.currentTarget.setPointerCapture(event.pointerId);
      const index = Math.round(rawPosition(event));
      drag.current = { pointer: event.pointerId, index }; setPreview(index);
    },
    onPointerMove: (event) => {
      const state = drag.current;
      if (locked || state === undefined || state.pointer !== event.pointerId) return;
      const raw = rawPosition(event);
      // 边界滞回：指针越过凹点边界一段距离才切换，避免悬停抖动。
      if (raw > state.index + 0.62 || raw < state.index - 0.62) state.index = Math.round(raw);
      setPreview(state.index + Math.tanh((raw - state.index) * 3) * 0.09);
    },
    onPointerUp: (event) => {
      const state = drag.current;
      if (state === undefined || state.pointer !== event.pointerId) return;
      const index = state.index;
      drag.current = undefined;
      if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
      setPreview(index);
      choose(index);
    },
    onPointerCancel: cancel,
    onLostPointerCapture: cancel
  },
    h('span', {
      'aria-hidden': 'true',
      style: { display: 'grid', gridTemplateColumns: `repeat(${choices.length}, 1fr)`, fontSize: 10, lineHeight: '16px', textAlign: 'center' }
    }, choices.map((choice, index) => h('span', {
      key: choice,
      style: { color: index === Math.round(current) ? color : 'var(--dsw-alias-label-secondary, #64748b)', whiteSpace: 'nowrap', overflow: 'hidden' }
    }, formatTokenCount(choice)))),
    h('span', { 'aria-hidden': 'true', style: { position: 'absolute', left: position(0), right: position(0), bottom: 5, height: 2, borderRadius: 999, background: 'var(--dsw-alias-border-l2, rgba(128,128,128,.35))' } }),
    choices.map((choice, index) => h('span', {
      key: choice, 'aria-hidden': 'true',
      style: { position: 'absolute', left: position(index), transform: 'translateX(-50%)', bottom: 3, width: 6, height: 6, borderRadius: '50%', background: 'var(--dsw-alias-border-l2, rgba(128,128,128,.35))' }
    })),
    h('span', {
      'aria-hidden': 'true', 'data-capacity-thumb': '',
      style: { position: 'absolute', left: position(current), transform: 'translateX(-50%)', bottom: 0, width: 12, height: 12, borderRadius: '50%', border: 0, boxSizing: 'border-box', background: color, transition: drag.current === undefined ? 'left 100ms ease-out' : 'none' }
    })
  );
}

/**
 * 模型参数编辑面板。
 *
 * 空数字＝继承目录默认；档位映射可整段关闭（false）或自定义 JSON；
 * 默认档位分「继承 / 不强制 / 有效档位」三态；思考模式分「继承 / 原生 effort / 固定预算」。
 * 上下文长度与最大输出用档位滑块选择（刻度含目录默认与已有自定义值），勾选「继承」时不写覆盖。
 *
 * @param {object} props 组件属性
 * @returns {object} 元素树
 */
function ModelSettingsEditor({ model, draft, error, fieldErrors, disabled, onChange, onSave, onCancel }) {
  const stackedField = { ...style.field, flex: '0 0 auto', minWidth: 0 };
  const effortsMode = draft?.effortsMode ?? 'inherit';
  const tiers = draftTiers(draft, model);
  const selectedDefault = draft?.defaultReasoning ?? 'inherit';
  const staleDefault = !['inherit', 'none'].includes(selectedDefault) && !tiers.includes(selectedDefault);
  const presetAvailability = thinkingPresetAvailability(model);
  const presetUsable = (value) => {
    if (value === 'inherit' || value === 'server') return { usable: true, reason: '' };
    if (value === 'saver') return presetAvailability.saver
      ? { usable: true, reason: `将默认档位设为 ${presetAvailability.saver}，保留目录的全部可选档位。` }
      : { usable: false, reason: '该模型目录未声明低档位（low/minimal/medium），无法使用省 token 预设。' };
    if (value === 'max') return presetAvailability.max
      ? { usable: true, reason: `将默认档位设为 ${presetAvailability.max}，保留目录的全部可选档位。` }
      : { usable: false, reason: '该模型目录未声明高档位（max/xhigh/high），无法使用最强思考预设。' };
    return presetAvailability.off
      ? { usable: true, reason: '将默认档位设为关闭思考。' }
      : { usable: false, reason: model?.canDisableThinking === false ? '该模型为常驻思考，不支持关闭。' : '该模型目录未声明 off 档位，无法使用关闭预设。' };
  };
  const fieldError = (key) => fieldErrors?.[key]
    ? h('p', { role: 'alert', style: style.error }, fieldErrors[key])
    : null;
  const numberField = (key, label) => h('label', { style: style.field },
    h('span', { style: style.label }, label),
    h('input', {
      type: 'text', inputMode: 'numeric', style: style.input, value: draft?.[key] ?? '', disabled,
      'aria-label': label, placeholder: '留空表示继承目录默认', autoComplete: 'off', spellCheck: false,
      onChange: (event) => onChange({ [key]: event.target.value })
    }),
    fieldError(key));
  /**
   * 容量档位滑块行：勾选「继承目录默认」不写覆盖（草稿为空），取消勾选落到目录默认值上再拖档。
   * 刻度 = 固定档位 ∪ 目录默认 ∪ 当前自定义值（旧设置里的任意整数保留为独立凹点，不被滑块吞掉）。
   */
  const capacityRow = (key, label) => {
    const inherited = (draft?.[key] ?? '') === '';
    const inheritedValue = model?.defaults?.[key];
    // 滑块顶档是字段真实上限：输出取目录声明的可协商上限（未声明时即默认值）。
    // 上游注册目录另有 maxReasoningTokenLength：思考开启时输出上限更低（如 DeepSeek V4 系
    // 非思考 384K / 思考 128K）。思考映射整体停用（effortsMode 'none'）时才放开到非思考上限。
    let ceiling = key === 'maxTokens' ? (model?.defaults?.maxTokensCeiling ?? inheritedValue) : inheritedValue;
    let reasoningCapped = false;
    let inheritedSelection = inheritedValue;
    if (key === 'maxTokens') {
      // A user can shrink the context draft below its catalog default. Only an existing
      // custom value is retained as an exceptional (recoverable) stop, never ordinary stops.
      const context = draft?.contextWindow === '' || draft?.contextWindow === undefined
        ? model?.defaults?.contextWindow : Number(draft.contextWindow);
      if (Number.isSafeInteger(context) && context > 0) {
        ceiling = Math.min(ceiling ?? context, context);
        if (Number.isSafeInteger(inheritedValue)) inheritedSelection = Math.min(inheritedValue, context);
      }
      const mr = model?.defaults?.maxReasoningTokenLength;
      const thinkingOn = (draft?.effortsMode ?? 'inherit') !== 'none';
      if (thinkingOn && Number.isSafeInteger(mr) && mr > 0 && mr < ceiling) {
        ceiling = mr;
        reasoningCapped = true;
      }
    }
    const draftValue = Number.parseInt(draft?.[key], 10);
    const sliderValue = inherited ? inheritedSelection : draftValue;
    const stops = capacityStops(key, ceiling, Number.isFinite(sliderValue) ? sliderValue : undefined);
    return h('div', { style: { display: 'grid', gap: 6 } },
      h('div', { style: { display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' } },
        h('span', { style: style.label }, label),
        h('label', { className: 'vcp-plan-toggle', style: { display: 'inline-flex', alignItems: 'center', gap: 6 } },
          h('input', {
            type: 'checkbox', checked: inherited, disabled,
            'aria-label': `继承 ${label}`,
            style: { width: 18, height: 18, margin: 0, flex: '0 0 auto', accentColor: 'var(--dsw-alias-brand-primary, Highlight)' },
            // 取消继承先落到目录默认值，再由用户向顶档拖；不直接跳到理论上限。
            onChange: (event) => onChange({ [key]: event.target.checked ? '' : String(sliderValue ?? stops[stops.length - 1] ?? '') })
          }),
          h('span', { style: { fontSize: 12 } }, '继承目录默认')),
        h('span', { style: { fontSize: 12, color: 'var(--dsw-alias-label-secondary, #64748b)', fontVariantNumeric: 'tabular-nums' } },
          inherited
            ? `目录默认 ${formatTokenCount(inheritedValue)}${inheritedSelection !== inheritedValue ? ` · 有效 ${formatTokenCount(inheritedSelection)}` : ''}${ceiling && ceiling !== inheritedValue ? ` · 上限 ${formatTokenCount(ceiling)}${reasoningCapped ? '（思考）' : ''}` : ''}`
            : `当前 ${formatTokenCount(sliderValue)}（${Number.isFinite(sliderValue) ? sliderValue : '—'} token）${reasoningCapped ? ` · 思考上限 ${formatTokenCount(ceiling)}` : ''}`)),
      h(CapacitySlider, {
        choices: stops,
        value: stops.includes(sliderValue) ? sliderValue : stops[0],
        label, disabled: disabled || inherited,
        onChange: (choice) => onChange({ [key]: String(choice) })
      }),
      fieldError(key));
  };
  const capabilityCheckbox = (key, label) => {
    const mode = draft?.[key] ?? 'inherit';
    const inherited = model?.defaults?.[key];
    const unknown = mode === 'inherit' && typeof inherited !== 'boolean';
    return h('input', {
      type: 'checkbox', checked: mode === 'inherit' ? inherited === true : mode === 'true', disabled,
      'aria-label': label, 'aria-checked': unknown ? 'mixed' : undefined,
      ref: (element) => { if (element) element.indeterminate = unknown; },
      style: { width: 18, height: 18, margin: 0, flex: '0 0 auto', accentColor: 'var(--dsw-alias-brand-primary, Highlight)' },
      onChange: (event) => onChange({ [key]: event.target.checked ? 'true' : 'false' })
    });
  };
  const capabilityStatus = (key) => {
    const mode = draft?.[key] ?? 'inherit';
    if (mode !== 'inherit') return `已覆盖 · ${mode === 'true' ? '启用' : '禁用'}`;
    const inherited = model?.defaults?.[key];
    return `继承 · 目录默认：${typeof inherited === 'boolean' ? (inherited ? '启用' : '禁用') : '未知'}`;
  };
  const restoreCapability = (key, label) => (draft?.[key] ?? 'inherit') === 'inherit' ? null : h('button', {
    type: 'button', style: { ...style.btn, flex: '0 0 auto' }, disabled,
    'aria-label': label, onClick: () => onChange({ [key]: 'inherit' })
  }, '恢复继承');
  const checkboxLabel = (key, label, text) => h('label', { className: 'vcp-plan-toggle' },
    capabilityCheckbox(key, label), h('span', null, text));
  return h('div', { className: 'vcp-editor' },
    h('div', { style: { fontWeight: 650, fontSize: 13 } }, `模型参数：${model?.name || model?.id}`),
    h('div', { className: 'vcp-fields' },
      numberField('temperature', MODEL_FIELD_LABELS.temperature)),
    capacityRow('contextWindow', MODEL_FIELD_LABELS.contextWindow),
    capacityRow('maxTokens', MODEL_FIELD_LABELS.maxTokens),
    h('p', { style: style.muted }, TEMPERATURE_HINT),
    h('section', { className: 'vcp-section', 'aria-label': '模型输入与工具调用' },
      h('div', { className: 'vcp-actions' },
        h('strong', { style: { fontSize: 13 } }, '输入类型'),
        h('label', { className: 'vcp-plan-toggle' },
          h('input', {
            type: 'checkbox', checked: true, disabled: true, 'aria-label': '文本输入（固定开启）',
            style: { width: 18, height: 18, margin: 0, flex: '0 0 auto', accentColor: 'var(--dsw-alias-brand-primary, Highlight)' }
          }),
          h('span', null, '文本')),
        checkboxLabel('imageInput', '图片输入', '图片')),
      h('div', { className: 'vcp-actions' },
        h('span', { style: style.chip }, capabilityStatus('imageInput')),
        restoreCapability('imageInput', '恢复图片输入默认')),
      h('div', { className: 'vcp-actions' },
        checkboxLabel('toolsEnabled', '工具调用', '工具调用'),
        h('span', { style: style.chip }, capabilityStatus('toolsEnabled')),
        restoreCapability('toolsEnabled', '恢复工具调用默认')),
      draft?.imageInput === 'true'
        ? h('p', { style: style.warn }, '强制启用图片输入仅是本地能力声明，服务端可能仍不支持图片。') : null,
      draft?.toolsEnabled === 'false'
        ? h('p', { style: style.muted }, '禁用后模型不能发起新工具调用；历史消息中的工具调用回放保留。') : null,
      h('p', { style: style.muted }, '音频 / 视频：本 DSH 通道不可用，不提供能力覆盖开关。'),
      h('p', { style: style.muted }, '独立 JSON Schema 结构化输出：本 DSH 通道暂不可用，不提供配置开关。')),
    h('section', { className: 'vcp-section', 'aria-label': '思考配置（高级）' },
      h('strong', { style: { fontSize: 13 } }, '思考配置（高级）'),
      h('p', { style: style.muted }, '多数情况用预设一键写入即可；只有需要自定义档位组合时才手工改 JSON。'),
      h('div', { className: 'vcp-actions', role: 'group', 'aria-label': '思考预设' },
        THINKING_PRESETS.map((preset) => {
          const state = presetUsable(preset.value);
          return h('button', {
            key: preset.value, type: 'button', style: style.btn,
            disabled: disabled || !state.usable, title: state.reason || preset.label,
            'aria-label': `思考预设：${preset.label}`,
            onClick: () => {
              const patch = applyThinkingPreset(preset.value, model);
              if (patch) onChange(patch);
            }
          }, preset.label);
        })),
      h('label', { style: stackedField },
        h('span', { style: style.label }, '思考档位映射 reasoningEfforts'),
        h('select', {
          style: style.input, value: effortsMode, disabled, 'aria-label': '思考档位映射 reasoningEfforts',
          onChange: (event) => onChange({ effortsMode: event.target.value })
        },
          h('option', { value: 'inherit' }, '继承目录默认'),
          h('option', { value: 'none' }, '不提供可选思考档位（false）'),
          h('option', { value: 'map' }, '自定义 JSON 映射'))),
      effortsMode === 'none'
        ? h('p', { style: style.muted }, 'reasoningEfforts=false 表示不提供可选思考档位（按模型默认）；底层可能不发 thinking 字段，不等于强制关闭思考。真正关闭思考需要把默认档位设为 off 且映射声明 off:null。')
        : null,
      effortsMode === 'map'
        ? h('label', { style: stackedField },
          h('span', { style: style.label }, 'JSON 映射'),
          h('textarea', {
            style: { ...style.input, minHeight: 64 }, value: draft?.effortsText ?? '', disabled,
            'aria-label': 'JSON 映射', spellCheck: false, autoComplete: 'off',
            onChange: (event) => onChange({ effortsText: event.target.value })
          }),
          fieldError('effortsText'))
        : null,
      effortsMode === 'map' ? h('p', { style: style.muted }, EFFORTS_HINT) : null,
      h('label', { style: stackedField },
        h('span', { style: style.label }, '默认思考档位 defaultReasoning'),
        h('select', {
          style: style.input, value: draft?.defaultReasoning ?? 'inherit', disabled,
          'aria-label': '默认思考档位 defaultReasoning',
          onChange: (event) => onChange({ defaultReasoning: event.target.value })
        },
          h('option', { value: 'inherit' }, '继承目录默认'),
          h('option', { value: 'none' }, '不强制档位（使用服务端默认）'),
          staleDefault ? h('option', { value: selectedDefault, disabled: true }, `${selectedDefault}（已失效，请重选）`) : null,
          tiers.map((tier) => h('option', { key: tier, value: tier }, tier)))),
        fieldError('defaultReasoning'),
      h('label', { style: stackedField },
        h('span', { style: style.label }, '思考模式 forceAdaptiveThinking'),
        h('select', {
          style: style.input, value: draft?.adaptive ?? 'inherit', disabled,
          'aria-label': '思考模式 forceAdaptiveThinking',
          onChange: (event) => onChange({ adaptive: event.target.value })
        },
          ADAPTIVE_MODE_OPTIONS.map((option) => h('option', { key: option.value, value: option.value }, option.label)))),
        ADAPTIVE_MODE_HINTS[draft?.adaptive] ? h('p', { style: style.muted }, ADAPTIVE_MODE_HINTS[draft.adaptive]) : null,
        fieldError('adaptive')),
    error ? h('p', { role: 'alert', style: style.error }, error) : null,
    h('div', { style: style.row },
      h('button', { type: 'button', style: style.primary, disabled, onClick: onSave }, '保存参数'),
      h('button', { type: 'button', style: style.btn, disabled, onClick: onCancel }, '取消'))
  );
}

/**
 * 目录里的单个模型：启用开关 + 参数入口。
 *
 * 停用的模型同样可以编辑参数；重新启用时后端会保留已保存的参数。
 *
 * @param {object} props 组件属性
 * @returns {object} 元素树
 */
function ModelRow({ plan, model, disabled, routingError, editor, draftError, fieldErrors, onToggle, onOpenEditor, onCloseEditor, onChangeDraft, onSave, onReset }) {
  const enabled = model?.enabled !== false;
  const editing = editor?.modelId === model?.id;
  const effectiveSummary = describeEffective(model);
  const values = model?.effective ?? model?.defaults ?? {};
  const capabilityLabel = ({ dynamic: '动态路由', partial: '部分参数未公开', unknown: '参数待确认' })[model?.capabilityStatus]
    || (model?.capabilityUnverified ? '参数待确认' : '');
  const thinkingLabel = model?.canDisableThinking === false ? '常驻思考' : values.reasoningEfforts ? '可调思考' : '思考按默认';
  return h('article', { className: 'vcp-model', 'data-disabled': enabled ? 'false' : 'true' },
    h('div', { className: 'vcp-model-head' },
      h('label', { className: 'vcp-model-toggle' },
        h('input', {
          className: 'vcp-switch-input', type: 'checkbox', checked: enabled, disabled,
          'aria-label': `启用模型 ${model?.id ?? ''}`,
          onChange: (event) => onToggle(model, Boolean(event.target.checked))
        }),
        h('span', { className: 'vcp-model-heading' },
          h('span', { className: 'vcp-model-name', title: model?.id }, model?.name || model?.id))),
      h(ConsumptionBadge, { plan, consumption: model?.consumption }),
      h('span', { className: 'vcp-chip-row' },
        capabilityLabel ? h('span', { style: style.chip }, capabilityLabel) : null,
        enabled ? null : h('span', { style: style.chip }, '已停用'))),
    model?.positioning ? h('p', { style: { ...style.muted, margin: 0, fontSize: 12, lineHeight: 1.6 } }, model.positioning) : null,
    h('div', { className: 'vcp-model-tags' },
      h(ModelTag, { tone: values.imageInput ? 'accent' : 'muted' }, values.imageInput ? '视觉' : '纯文本'),
      h(ModelTag, { tone: values.reasoningEfforts ? 'accent' : 'muted' }, thinkingLabel),
      h(ModelTag, { title: `上下文长度 ${values.contextWindow ?? '未知'} token` }, `上下文 ${formatTokenCount(values.contextWindow)}`),
      h(ModelTag, { title: `最大输出 ${values.maxTokens ?? '未知'} token` }, `输出 ${formatTokenCount(values.maxTokens)}`),
      values.toolsEnabled === false ? h(ModelTag, { tone: 'warn' }, '工具已停用') : null),
    h('div', { className: 'vcp-model-actions' },
      h('button', { type: 'button', style: style.btn, disabled, 'aria-label': `模型参数 ${model?.id ?? ''}`, onClick: () => (editing ? onCloseEditor() : onOpenEditor(model)) }, editing ? '收起参数' : '参数'),
      h('button', { type: 'button', style: style.btn, disabled, 'aria-label': `恢复默认 ${model?.id ?? ''}`, title: '清除全部参数覆盖并恢复模型启用状态', onClick: () => onReset(model) }, enabled ? '恢复默认' : '恢复默认并启用')),
    h('details', { className: 'vcp-details' },
      h('summary', { style: style.summary }, '模型技术标识与参数详情'),
      h('div', { className: 'vcp-model-meta' },
        h('p', { className: 'vcp-model-id', style: style.muted }, `调用 ID：${model?.id ?? ''}`),
        h('p', { style: style.muted }, `当前参数：${describeModelSettings(model)}`),
        effectiveSummary ? h('p', { style: routingError ? style.warn : style.muted }, `${routingError ? '已保存配置（路由尚未生效）' : '生效值'}：${effectiveSummary}`) : null,
        model?.capabilityNote ? h('p', { style: style.muted }, model.capabilityNote) : null)),
    model?.settingsWarning ? h('p', { role: 'alert', style: style.warn }, model.settingsWarning) : null,
    editing
      ? h(ModelSettingsEditor, {
        model, draft: editor.draft, error: draftError, fieldErrors, disabled,
        onChange: onChangeDraft, onSave: () => onSave(model), onCancel: onCloseEditor
      })
      : null
  );
}

/**
 * 一张套餐卡片。
 *
 * 套餐启用状态、账号选择、模型开关与模型参数彼此独立：
 * 停用套餐只影响路由注册，不会清掉账号选择，也不会删掉已保存的模型参数。
 *
 * @param {object} props 组件属性
 * @returns {object} 元素树
 */
// ── 图片生成：Seedream 默认模型与单开关（启用即确认计费） ────────────────────

function MediaCard({ snapshot, busy, onToggleImage, onSelectModel, onNavigate }) {
  const media = snapshot?.media ?? { riskAcknowledged: false, imageTool: false, imageModel: DEFAULT_IMAGE_MODEL };
  const acknowledged = media.riskAcknowledged === true;
  const enabled = acknowledged && media.imageTool === true;
  const activeId = snapshot?.active?.['agent-plan'] ?? null;
  const account = (Array.isArray(snapshot?.accounts) ? snapshot.accounts : []).find((item) => item?.id === activeId) ?? null;
  const providerOn = providerEnabledOf(snapshot, 'agent-plan');
  const disabled = busy !== null;
  const tone = enabled ? 'success' : 'muted';
  const state = enabled ? '图片工具已开启' : '图片工具未开启';

  return h('section', { className: 'vcp-plan vcp-card', 'data-section': '04', 'aria-label': '图片生成' },
    h(SectionHeading, {
      eyebrow: 'IMAGE GENERATION',
      title: '图片生成',
      description: '调用 Agent Plan 内的 Seedream 模型；原图与聊天预览分开保存，下载保留请求的输出格式。',
      action: h('div', { className: 'vcp-actions' }, h(StatusChip, { tone }, state))
    }),
    h('p', { className: 'vcp-media-billing' },
      h('strong', null, '图片生成按用量计费'),
      '，图片调用消耗 Agent 套餐 AFP 额度；关闭后已生成的附件保留。'),
    h('div', { className: 'vcp-media-tool' },
      h('div', { className: 'vcp-media-tool-copy' },
        h('span', { className: 'vcp-media-tool-name' }, '生图（Seedream） ', h('code', null, 'volc_imagine')),
        h('p', { style: style.muted }, '文生图与参考图编辑；原始 PNG/JPEG 文件和会话预览分别入库。')),
      h('label', { className: 'vcp-plan-toggle', title: '启用即确认图片生成的计费规则' },
        h('input', {
          className: 'vcp-switch-input', type: 'checkbox',
          checked: enabled, disabled,
          'aria-label': '启用图片生成',
          onChange: (event) => onToggleImage(Boolean(event.target.checked))
        }),
        h('span', null, '启用'))),
    h('div', { className: 'vcp-media-tool' },
      h('label', { className: 'vcp-media-model' },
        h('span', null, '默认图片模型（启用后可改；单次调用可覆盖）'),
        h('select', {
          className: 'vcp-select', style: style.input, value: media.imageModel ?? DEFAULT_IMAGE_MODEL,
          disabled: disabled || !acknowledged, 'aria-label': '默认图片模型',
          onChange: event => onSelectModel(event.target.value)
        }, IMAGE_MODEL_OPTIONS.map(option => h('option', { key: option.id, value: option.id }, option.label))))),
    enabled && (!providerOn || !account)
      // 套餐启用与账号选择都在「账号与登录」分区；跳到那个标签而不是已废弃的套餐标签。
      ? h(Notice, { tone: 'warn', role: 'alert', action: h('button', { type: 'button', style: style.btn, onClick: () => onNavigate('accounts') }, '前往账号与登录') }, !providerOn
          ? 'Agent 套餐当前已停用：媒体工具需要启用 Agent 套餐并选择账号后才能调用。'
          : 'Agent 套餐尚未选择账号：请先在「账号与登录」里选择账号，图片工具才能调用。')
      : null);
}

/**
 * 套餐级只读上下文：额度、模型、接入三个面板共用同一份推导。
 * 分散计算容易让「可用/不可用」在不同标签里给出不同结论，因此集中在这里。
 *
 * @param {string} plan 套餐 ID
 * @param {object} snapshot 设置快照
 * @param {object} rawQuota 该套餐的额度快照
 * @returns {object} 面板共用字段
 */
function planContext(plan, snapshot, rawQuota) {
  const accounts = Array.isArray(snapshot?.accounts) ? snapshot.accounts : [];
  const activeId = snapshot?.active?.[plan] ?? null;
  const account = accounts.find((item) => item?.id === activeId) ?? null;
  const catalog = (Array.isArray(snapshot?.catalogs) ? snapshot.catalogs : [])
    .find((item) => item?.plan === plan && item?.accountId === activeId) ?? null;
  const route = snapshot?.routes?.[plan] ?? null;
  const appliedAccount = snapshot?.appliedAccounts?.[plan];
  // 额度是按账号查的：账号换了就不要再展示上一个账号的窗口。
  const quota = rawQuota && rawQuota.accountId === activeId ? rawQuota : null;
  const auth = planAuth(account, plan);
  const canPullModels = Boolean(account && (auth.oauth ? auth.bound : account.cliProfile));
  // 旧快照没有 enabled 字段时按启用处理。
  const providerEnabled = providerEnabledOf(snapshot, plan);
  // 旧快照的目录没有 models 明细：安全地当作「没有列表」展示。
  const models = Array.isArray(catalog?.models) ? catalog.models : [];
  const enabledCount = Number.isFinite(catalog?.enabledCount)
    ? catalog.enabledCount
    : models.filter((item) => item?.enabled !== false).length;
  // 已启用的模型排在前面，同组内保持目录原有顺序（列表太长时先看到正在用的）。
  const orderedModels = models.every((item) => item?.enabled !== false)
    ? models
    : [...models].sort((a, b) => Number(b?.enabled !== false) - Number(a?.enabled !== false));
  const planState = providerEnabled
    ? (!account ? '待选择账号' : !auth.inference ? '待完成鉴权' : '套餐已启用')
    : '套餐已停用';
  const planTone = providerEnabled && account && auth.inference ? 'success' : providerEnabled ? 'warn' : 'muted';
  return {
    accounts, activeId, account, catalog, route, appliedAccount, quota, auth,
    canPullModels, providerEnabled, models, enabledCount, orderedModels, planState, planTone,
    routingError: snapshot?.routingError
  };
}

/**
 * 额度面板摘要：优先显示最长周期的可用窗口剩余量，取不到时回落到套餐状态。
 * 折叠状态下也能看出这个套餐还剩多少可用额度。
 *
 * @param {object} context planContext 结果
 * @returns {string} 摘要文案
 */
function quotaSummary(context) {
  if (context?.providerEnabled === false) return '已停用 · 手动刷新';
  const windows = Array.isArray(context?.quota?.windows) ? context.quota.windows : [];
  for (const kind of ['month', 'week', '5h', 'day']) {
    const item = windows.find((window) => window?.kind === kind);
    const percent = finiteQuotaNumber(item?.percent);
    if (percent === null) continue;
    const remaining = Math.max(0, Math.min(100, 100 - percent));
    return `${WINDOW_KIND_LABELS[kind] ?? kind} 剩余 ${formatPercent(remaining)}%`;
  }
  // 折叠摘要不得与展开后的内容矛盾：失败态直接说失败，无窗口时也不必声称「已采集」。
  if (context?.quota?.state === 'error') return '额度查询失败';
  if (context?.quota?.state === 'no-key') return '额度鉴权未就绪';
  return context?.quota ? '额度已采集' : context?.planState ?? '';
}

/**
 * 单个套餐在某个标签内的可折叠面板。
 * 默认展开；收起只是隐藏 DOM，不卸载内容（模型草稿与滚动位置都保留）。
 *
 * @param {object} props 组件属性
 * @returns {object} 元素树
 */
function PlanPanel({ plan, summary, children }) {
  return h('details', { className: 'vcp-plan-panel', open: true, 'data-plan': plan },
    h('summary', { className: 'vcp-plan-panel-summary' },
      h('span', { className: 'vcp-plan-panel-title' }, plan === 'agent-plan' ? 'Agent 套餐' : '编程套餐'),
      summary ? h('span', { className: 'vcp-plan-panel-meta' }, summary) : null),
    h('div', { className: 'vcp-plan-panel-body' }, children));
}

/** 额度面板：只承载额度窗口与刷新入口；套餐开关与账号选择在「账号与登录」标签。 */
function PlanQuotaPanel({ plan, context, busy, quotaBusy, onQuota, onGoLogin, onScrollAccounts }) {
  const { account, quota, auth, providerEnabled } = context;
  // 全局 busy（含登录进行中）必须锁住刷新与跳转入口：登录期间不允许再起第二个登录任务。
  const disabled = busy !== null;
  return h('section', { className: 'vcp-quota-section', 'aria-busy': Boolean(quotaBusy), 'aria-label': `${PLAN_TITLES[plan]}额度` },
    h('div', { className: 'vcp-heading' },
      h('h4', { style: { margin: 0, fontSize: 13, fontWeight: 650 } }, '套餐额度'),
      h('button', { type: 'button', style: style.btn, disabled: disabled || quotaBusy || !auth.quota, 'aria-busy': quotaBusy || undefined, onClick: () => onQuota(plan) },
        quotaBusy && !quota ? '正在查询额度…' : quota?.state === 'error' ? '重试额度查询' : '刷新额度')),
    account && !auth.quota && (!auth.oauth || auth.bound)
      ? h(Notice, { tone: 'warn', action: auth.oauth
        ? h('button', { type: 'button', style: style.btn, disabled, onClick: () => onGoLogin(account.id) }, '去账号区重新登录')
        : h('button', { type: 'button', style: style.btn, disabled, onClick: onScrollAccounts }, '去账号区编辑') },
      auth.oauth ? '该套餐的登录身份暂不可查询额度，请重新登录后重试。' : '该账号缺少 AK/SK 凭据引用，额度窗口无法查询。')
      : null,
    // 已有数据时轮询静默进行（按钮带 aria-busy），避免每轮都闪一次状态文字。
    quotaBusy && !quota ? h('p', { role: 'status', style: style.muted }, `正在查询${PLAN_TITLES[plan]}的额度…`) : null,
    !account ? h('p', { style: style.muted }, '请先在「账号与登录」里为此套餐选择账号。')
      : !quota && !auth.quota ? h('p', { style: style.muted }, '完成此套餐的登录绑定或额度鉴权配置后，即可查询额度。')
      : h(QuotaWindows, { quota, autoRefresh: providerEnabled }),
    // 自动刷新失败不覆盖已有窗口，只在这里说明数据还是上一次的。
    quota?.refreshError
      ? h('div', { role: 'status', style: style.warn },
        h('span', null, `额度更新失败：${describeError(quota.refreshError)}；当前显示 ${formatTime(quota.updatedAt)} 的数据${providerEnabled ? '，稍后自动重试' : ''}。`),
        // 登录/协议失效是唯一能直接修好的类别：给出到账号区重新登录的入口。
        quota.errorKind === 'auth' && account
          ? h('button', { type: 'button', style: style.btn, disabled, onClick: () => onGoLogin(account.id) }, '去重新登录')
          : null)
      : null,
    account && !providerEnabled ? h('p', { style: style.muted }, `套餐已停用，额度不再自动刷新。${quota?.updatedAt ? `上次采集于 ${formatTime(quota.updatedAt)}。` : ''}`)
      : quota?.updatedAt ? h('p', { style: style.muted }, `额度采集于 ${formatTime(quota.updatedAt)} · 后台会定期刷新`) : null);
}

/** 模型面板：模型目录、拉取入口、逐模型开关与参数编辑。 */
function PlanModelsPanel({ plan, context, busy, onModels, onToggleModel, onSaveModelSettings, onResetModelSettings }) {
  const { activeId, account, catalog, auth, models, enabledCount, orderedModels, canPullModels, routingError } = context;
  const disabled = busy !== null;
  // 参数编辑状态：同一时刻只展开一个模型，避免把卡片撑得过长。
  const [storedEditor, setEditor] = react.useState(null);
  const [modelsOpen, setModelsOpen] = react.useState(false);
  const [draftError, setDraftError] = react.useState(null);
  const [draftFieldErrors, setDraftFieldErrors] = react.useState(null);
  // 渲染与提交时立即隔离旧账号草稿，effect 再清掉本地状态。
  const editor = storedEditor?.accountId === activeId ? storedEditor : null;
  react.useEffect(() => {
    setEditor(null);
    setDraftError(null);
    setDraftFieldErrors(null);
    setModelsOpen(false);
  }, [activeId]);

  const editedModel = editor ? models.find((item) => item?.id === editor.modelId) ?? null : null;
  const editedSignature = JSON.stringify(editedModel?.settings ?? null);

  // 保存或恢复默认后，后端会给出新的覆盖值；此时把草稿对齐到最新状态。
  react.useEffect(() => {
    if (!editor || !editedModel) return;
    setEditor((previous) => {
      if (!previous || previous.modelId !== editedModel.id) return previous;
      if (previous.synced === editedSignature) return previous;
      return { ...previous, draft: modelDraftFrom(editedModel), synced: editedSignature };
    });
  }, [editor?.modelId, editedModel, editedSignature]);

  const openEditor = (model) => {
    setEditor({ accountId: activeId, modelId: model.id, draft: modelDraftFrom(model), synced: JSON.stringify(model?.settings ?? null) });
    setDraftError(null);
    setDraftFieldErrors(null);
  };
  const closeEditor = () => {
    setEditor(null);
    setDraftError(null);
    setDraftFieldErrors(null);
  };
  // 每个控件只发自己那个字段的 patch，必须合并进现有草稿；整体替换会把之前的修改冲掉。
  const changeDraft = (patch) => {
    setEditor((previous) => {
      if (!previous) return previous;
      const draft = { ...previous.draft, ...patch };
      // 切到自定义映射时，失效的默认档位回落到继承，避免保存一个服务端不认识的档位。
      if (patch.effortsMode !== undefined && !['inherit', 'none'].includes(draft.defaultReasoning)
        && !draftTiers(draft, editedModel).includes(draft.defaultReasoning)) draft.defaultReasoning = 'inherit';
      return { ...previous, draft };
    });
    setDraftError(null);
    setDraftFieldErrors(null);
  };
  // 校验不通过时不发 RPC：只在界面上说明原因。
  const saveEditor = (model) => {
    if (!editor || !activeId) return;
    const parsed = parseModelSettings(editor.draft, model);
    if (parsed.error) {
      setDraftError(parsed.error);
      setDraftFieldErrors(parsed.fieldErrors);
      return;
    }
    setDraftError(null);
    setDraftFieldErrors(null);
    onSaveModelSettings(plan, activeId, model.id, parsed.settings);
  };
  const resetModel = (model) => {
    if (!activeId) return;
    onResetModelSettings(plan, activeId, model.id);
  };

  return h('section', { className: 'vcp-section', 'aria-label': `${PLAN_TITLES[plan]}模型目录` },
    h('div', { className: 'vcp-heading' },
      h('div', { className: 'vcp-heading-copy' },
        h('h4', { style: { margin: 0, fontSize: 13, fontWeight: 650 } }, '模型目录'),
        !models.length ? h('p', { style: style.muted }, '拉取官方目录，或查看可用的本地快照。') : null),
      h('button', { type: 'button', style: style.btn, disabled: disabled || !canPullModels, 'aria-busy': busy === `models:${plan}` || undefined, onClick: () => onModels(plan) }, busy === `models:${plan}` ? '正在拉取模型…' : '拉取模型')),
    account && !auth.oauth && !canPullModels
      ? h('p', { style: style.muted }, '当前可使用本地模型快照；远端目录需要官方网页登录或该账号隔离目录内的 CLI Profile，配置前无法拉取。') : null,
    catalog?.error ? h('p', { role: 'alert', style: style.error }, describeError(catalog.error)) : null,
    models.some(model => model?.settingsWarning) ? h(Notice, { tone: 'warn', role: 'alert' }, '部分模型设置需要确认，展开模型列表可查看原因并调整。') : null,
    models.length
      ? h('details', { className: 'vcp-details', open: modelsOpen },
        h('summary', {
          style: style.summary,
          onClick: (event) => {
            // 自己接管开合，避免浏览器原生开合与受控状态打架。
            if (event?.preventDefault) event.preventDefault();
            setModelsOpen((previous) => !previous);
          }
        }, `模型列表（已启用 ${enabledCount} / 共 ${models.length}）`),
        h('div', { className: 'vcp-model-list' },
          orderedModels.map((model, index) => h(ModelRow, {
            key: model?.id ?? `model-${index}`,
            plan, model, disabled, routingError: routingError, editor, draftError, fieldErrors: draftFieldErrors,
            onToggle: (item, enabled) => onToggleModel(plan, activeId, item.id, enabled),
            onOpenEditor: openEditor,
            onCloseEditor: closeEditor,
            onChangeDraft: changeDraft,
            onSave: saveEditor,
            onReset: resetModel
          }))))
      : h('p', { style: style.muted }, catalog
        ? '该目录暂无模型明细（旧缓存可能没有模型列表，重新拉取模型后可用）。'
        : !account ? '选择账号后显示该套餐的模型目录。' : '模型目录：尚未拉取。'));
}

/**
 * 套餐接入面板（「账号与登录」标签内）：启用开关、账号选择、鉴权状态与技术标识。
 * 额度和模型列表各自有标签，这里只保留「这个套餐接没接上」需要的东西。
 */
function PlanAccessPanel({ plan, context, busy, onSelect, onToggleProvider, onGoLogin, onScrollAccounts }) {
  const { accounts, activeId, account, catalog, route, appliedAccount, auth, providerEnabled, planState, planTone, routingError } = context;
  const disabled = busy !== null;
  // 这里已经套在 PlanPanel 的描边容器内，不再自带卡片外框（否则双重描边、圆角不一致）。
  return h('section', { className: 'vcp-plan-access', 'aria-label': `${PLAN_TITLES[plan]}接入` },
    h(SectionHeading, {
      eyebrow: plan === 'agent-plan' ? 'AGENT PLAN' : 'CODING PLAN',
      title: plan === 'agent-plan' ? 'Agent 套餐' : '编程套餐',
      action: h('div', { className: 'vcp-actions' },
        h(StatusChip, { tone: planTone }, planState),
        h('label', { className: 'vcp-plan-toggle', title: '停用后保留账号选择与模型参数' },
          h('input', {
            className: 'vcp-switch-input', type: 'checkbox', checked: providerEnabled, disabled,
            'aria-label': `启用${PLAN_TITLES[plan]}`,
            onChange: (event) => onToggleProvider(plan, Boolean(event.target.checked))
          }),
          h('span', null, '启用')))
    }),
    routingError ? h('p', { style: style.muted }, `所选账号：${account ? accountName(account) : '未选择'}`) : null,
    routingError ? h(Notice, { tone: 'warn', role: 'alert' }, appliedAccount === undefined
      ? '实际生效账号暂不可确认，请排除路由错误后重试。'
      : appliedAccount ? `实际生效账号：${accountName(appliedAccount)}（${appliedAccount.id}），路由更新尚未完成。` : '该套餐当前没有已生效的模型路由。') : null,
    h('div', { className: 'vcp-plan-setup' },
      h('label', { className: 'vcp-plan-account', style: style.field },
        h('span', { style: style.label }, '使用账号'),
        h('select', {
          className: 'vcp-select', style: style.input,
          value: activeId ?? '',
          'aria-label': `${PLAN_TITLES[plan]}使用账号`,
          disabled,
          onChange: (event) => onSelect(plan, event.target.value || null)
        },
          h('option', { value: '' }, '未选择'),
          accounts.map((item) => h('option', { key: item.id, value: item.id, title: `${accountName(item)}（${item.id}）${item.label && item.label !== accountName(item) ? ` · 本地备注：${item.label}` : ''}` }, `${accountName(item)}（${item.id}）`)))),
      !providerEnabled ? h('p', { className: 'vcp-plan-note', style: style.muted }, '路由已停用；账号选择与模型参数保留。') : null),
    !account ? h('p', { style: style.muted }, '该套餐尚未选择账号，请选择已登录的账号。') : null,
    account && auth.oauth && !auth.bound
      ? h(Notice, { tone: 'warn', action: h('button', { type: 'button', style: style.btn, disabled, onClick: () => onGoLogin(account.id) }, '去账号区重新登录') }, '此账号尚未绑定该套餐，暂不能拉取模型或查询额度。请先确认已订阅此个人套餐，再到账号管理区重新网页登录更新绑定。')
      : null,
    account && !auth.oauth && !auth.inference
      ? h(Notice, { tone: 'warn', action: h('button', { type: 'button', style: style.btn, disabled, onClick: onScrollAccounts }, '去账号区编辑') }, '该账号尚未配置此套餐的推理凭据，请在账号高级配置中填写引用名，或使用网页登录。')
      : null,
    h('details', { className: 'vcp-details' },
      h('summary', { style: style.summary }, '套餐高级信息与技术标识'),
      h('div', { className: 'vcp-details-body' },
        h('p', { style: style.muted }, PLAN_HINTS[plan]),
        account ? h('p', { style: style.muted }, `鉴权来源：${auth.oauth ? '官方网页登录（OAuth）' : '凭据引用'} · ${auth.oauth ? `套餐绑定：${auth.bound ? '已绑定' : '未绑定'}` : `推理凭据：${auth.inference ? '已配置' : '未配置'}`} · 额度鉴权：${auth.oauth ? (auth.quota ? 'OAuth 已就绪' : 'OAuth 未就绪') : auth.quota ? 'AK/SK 已配置' : '未配置'}`) : null,
        account ? h('p', { style: style.muted }, `本地账号 ID：${account.id}${auth.oauth && auth.bound ? ` · 套餐 Profile：${account.oauthProfiles[plan]}` : ''}`) : null,
        route ? h('p', { style: style.muted }, `模型路由：${route}`) : null,
        catalog ? h('p', { style: style.muted }, `模型目录：${catalog.count} 个模型（来源 ${CATALOG_SOURCE_LABELS[catalog.source] ?? catalog.source}${catalog.updatedAt ? `，更新于 ${formatTime(catalog.updatedAt)}` : ''}）。`) : null,
        h('p', { style: style.muted }, '能力参数采用插件固化快照；拉取只更新可用模型清单，手动覆盖优先。'))));
}

// 授权码只留在当前任务的输入框，组件状态只记录是否可提交。
function LoginCodeForm({ disabled, onSubmit }) {
  const input = react.useRef(null);
  const [hasCode, setHasCode] = react.useState(false);
  const submit = () => {
    if (disabled) return;
    const code = input.current?.value.trim();
    if (code) onSubmit(code);
  };
  return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 6 } },
    h('label', { style: style.field },
      h('span', { style: style.label }, '粘贴官方页面显示的授权码（不是账号密码）'),
      h('input', {
        type: 'password', ref: input, style: style.input, disabled,
        placeholder: '授权码', autoComplete: 'one-time-code', spellCheck: false, maxLength: 4096,
        enterKeyHint: 'send', onChange: event => setHasCode(Boolean(event.target.value.trim())),
        onKeyDown: event => {
          if (event.key !== 'Enter' || event.nativeEvent?.isComposing) return;
          event.preventDefault();
          submit();
        }
      })),
    h('div', { style: style.row },
      h('button', { type: 'button', style: style.primary, disabled: disabled || !hasCode, onClick: submit }, '提交授权码')));
}

/**
 * 账号区：账号列表、新增 / 编辑表单、删除二次确认、网页登录状态。
 *
 * @param {object} props 组件属性
 * @returns {object} 元素树
 */
function AccountPanel({ snapshot, editor, confirmDelete, loginConfirm, login, busy, arkCliSetup, canSendCredentials, onNew, onEdit, onCancelEdit, onChangeDraft, onSave, onRequestDelete, onConfirmDelete, onCancelDelete, onRequestLogin, onConfirmLogin, onCancelLoginConfirm, onCancelLogin, onSubmitLoginCode, onUsePlan, onUseBoth }) {
  const accounts = Array.isArray(snapshot?.accounts) ? snapshot.accounts : [];
  const disabled = busy !== null;
  const loginActive = LOGIN_ACTIVE_STATES.includes(login.state);
  const loginUnavailable = disabled || loginActive || arkCliSetup.blocked || !canSendCredentials;
  const loginUrl = safeLoginUrl(login.url);
  const blockedInput = login.state === 'waiting' && !canSendCredentials;
  const invalidLink = Boolean(login.url && !loginUrl);
  const syncing = loginActive && !login.jobId;
  const previousResult = !loginActive && login.jobId && login.jobId === login.lostStart?.previousJobId;
  const [accountsOpen, setAccountsOpen] = react.useState(false);
  const mustShowAccounts = !accounts.length || loginActive || Boolean(editor || confirmDelete || loginConfirm || loginUrl);
  react.useEffect(() => {
    if (loginActive || editor || confirmDelete || loginConfirm) setAccountsOpen(true);
  }, [loginActive, editor, confirmDelete, loginConfirm]);
  // 登录方式挂在账号上（OAuth 绑定 / 凭据引用名），不是整个设置的属性。
  const loginAccount = accounts.find((item) => item?.id === login.accountId) ?? null;
  const authMode = loginAccount?.authMode ?? login.authMode ?? null;

  return h('section', { id: 'vcp-account-panel', className: 'vcp-card vcp-account-panel', style: style.card, 'data-section': '01', 'aria-label': '账号管理' },
    h(SectionHeading, {
      title: '账号与登录',
      action: h('span', { style: style.chip }, `${accounts.length} 个账号`)
    }),
    h(ArkCliSetup, { setup: arkCliSetup, disabled: disabled || loginActive, canLogin: !loginUnavailable }),
    !canSendCredentials ? h(Notice, { tone: 'warn', role: 'status' }, LOGIN_CONNECTION_HINT) : null,
    h('details', { className: 'vcp-accounts-disclosure', open: mustShowAccounts || accountsOpen,
      onToggle: (event) => {
        const nextOpen = event?.target?.open ?? false;
        // 强制展开期间（登录/编辑/确认）不允许折叠：原生切换已发生，直接回写保持可见。
        if (mustShowAccounts && !nextOpen && event?.target) event.target.open = true;
        if (!mustShowAccounts) setAccountsOpen(nextOpen);
      } },
      h('summary', { className: 'vcp-account-summary' }, accounts.length ? `管理账号 · ${accounts.slice(0, 2).map(accountName).join('、')}${accounts.length > 2 ? ' 等' : ''}` : '添加账号'),
      h('div', { className: 'vcp-account-body' },
    accounts.length
      ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: 10 } },
        accounts.map((account) => h('article', { key: account.id, className: 'vcp-account', 'aria-label': accountName(account) },
          h('div', { className: 'vcp-heading' },
            h('strong', { className: 'vcp-account-title' }, accountName(account)),
            account.authMode ? h('span', { style: style.chip }, `凭据来源：${AUTH_MODE_LABELS[account.authMode] ?? account.authMode}`) : null),
          account.label ? h('p', { style: style.muted }, `本地备注：${account.label}`) : null,
          isOAuth(account) && !account.identity ? h('p', { style: style.muted }, '官方身份摘要暂不可用，完成网页登录后更新。') : null,
          account.credentialError ? h('p', { role: 'alert', style: style.error }, `凭据状态：${describeError(account.credentialError)}`) : null,
          h('div', { className: 'vcp-chip-row' }, PLANS.map((plan) => h('span', { key: plan, style: style.chip },
            `${plan === 'agent-plan' ? 'Agent' : '编程'}套餐：${snapshot?.active?.[plan] === account.id ? (providerEnabledOf(snapshot, plan) ? '当前使用' : '已选择 · 已停用') : '未选用'}${isOAuth(account) ? ` · ${account.oauthProfiles?.[plan] ? '已绑定' : '未绑定'}` : ''}`))),
          h(LoginExpiryNote, { account }),
          h('div', { className: 'vcp-actions' }, PLANS.map(plan => {
            const selected = snapshot?.active?.[plan] === account.id;
            if (!planAuth(account, plan).inference || (selected && providerEnabledOf(snapshot, plan))) return null;
            return h('button', { key: plan, type: 'button', style: style.primary, disabled: disabled || loginActive,
              onClick: () => onUsePlan(plan, account.id) }, `${selected ? '启用' : '用于'} ${plan === 'agent-plan' ? 'Agent' : '编程'}套餐`);
          }).concat(
            PLANS.every((plan) => planAuth(account, plan).inference)
            && !PLANS.every((plan) => snapshot?.active?.[plan] === account.id)
              ? [h('button', {
                key: '__both__', type: 'button', style: style.btn, disabled: disabled || loginActive,
                title: '两个套餐同时选择此账号；启用状态不动，可在套餐卡片分别启停。',
                onClick: () => onUseBoth(account.id)
              }, '两套餐都用此账号')]
              : [])),
          h('details', { className: 'vcp-details' },
            h('summary', { style: style.summary }, '账号高级配置与标识'),
            h('div', { className: 'vcp-details-body' },
              account.identity?.accountId ? h('p', { style: style.muted }, `官方账号 ID：${account.identity.accountId}`) : null,
              account.identity?.userId ? h('p', { style: style.muted }, `官方用户 ID：${account.identity.userId}`) : null,
              account.loggedAt ? h('p', { style: style.muted }, `最近登录：${formatTime(account.loggedAt)}`) : null,
              h('p', { style: style.muted }, `本地账号 ID：${account.id}`),
            isOAuth(account)
              ? PLANS.map((plan) => account.oauthProfiles?.[plan] ? h('p', { key: plan, style: style.muted }, `${plan === 'agent-plan' ? 'Agent' : '编程'}套餐 Profile：${account.oauthProfiles[plan]}`) : null)
              : h('div', null,
                h('p', { style: style.muted }, `Agent 套餐推理引用：${account.apiKeyRefs?.['agent-plan'] || '未配置'}`),
                h('p', { style: style.muted }, `编程套餐推理引用：${account.apiKeyRefs?.['coding-plan'] || '未配置'}`),
                h('p', { style: style.muted }, `AK 引用：${account.accessKeyRef || '未配置'} · SK 引用：${account.secretKeyRef || '未配置'}`)),
            account.cliProfile ? h('p', { style: style.muted }, `ArkCli Profile：${account.cliProfile}`) : null)),
          h('div', { className: 'vcp-actions' },
            h('button', { type: 'button', style: style.btn, disabled: loginUnavailable, onClick: () => onRequestLogin(account.id) },
              loginActive && login.accountId === account.id ? (syncing ? '正在同步登录状态…' : '登录进行中…') : '网页登录'),
            h('button', { type: 'button', style: style.btn, disabled: disabled || loginActive, onClick: () => onEdit(account) }, '编辑'),
            confirmDelete === account.id
              ? h('button', { type: 'button', style: style.danger, disabled: disabled || loginActive, onClick: () => onConfirmDelete(account.id) }, '确认删除')
              : h('button', { type: 'button', style: style.btn, disabled: disabled || loginActive, onClick: () => onRequestDelete(account.id) }, '删除'),
            confirmDelete === account.id
              ? h('button', { type: 'button', style: style.btn, disabled: disabled, onClick: onCancelDelete }, '取消')
              : null),
          loginConfirm === account.id
            ? h('div', { className: 'vcp-confirm' },
              h('div', { style: { fontWeight: 650, fontSize: 13 } }, `开始网页登录：${accountName(account)}`),
              h('ul', { style: { margin: 0, paddingLeft: 18, display: 'flex', flexDirection: 'column', gap: 6 } },
                LOGIN_CONFIRM_NOTES.map((note, index) => h('li', { key: index, style: style.muted }, note))),
              h('div', { className: 'vcp-actions' },
                h('button', { type: 'button', style: style.primary, disabled: loginUnavailable, onClick: () => onConfirmLogin(account.id) }, '确认并生成登录链接'),
                h('button', { type: 'button', style: style.btn, disabled: disabled, onClick: onCancelLoginConfirm }, '取消')))
            : null)))
      : h('div', { className: 'vcp-empty' },
        h('p', { style: style.muted }, '还没有账号。网页登录后可绑定本地账号，也可以手动新增凭据引用账号。'),
        h('div', { className: 'vcp-actions' },
          h('button', { type: 'button', style: style.primary, disabled: loginUnavailable, onClick: () => onRequestLogin(NEW_LOGIN_ACCOUNT) }, '网页登录')),
        loginConfirm === NEW_LOGIN_ACCOUNT ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: 8 } },
          h('strong', null, '创建账号并开始网页登录'),
          h('ul', { style: { margin: 0, paddingLeft: 18 } },
            LOGIN_CONFIRM_NOTES.map((note, index) => h('li', { key: index, style: style.muted }, note))),
          h('div', { style: style.row },
            h('button', { type: 'button', style: style.primary, disabled: loginUnavailable, onClick: () => onConfirmLogin(NEW_LOGIN_ACCOUNT) }, '确认并生成登录链接'),
            h('button', { type: 'button', style: style.btn, disabled, onClick: onCancelLoginConfirm }, '取消'))) : null),
    h('div', { className: 'vcp-actions' },
      accounts.length ? h('button', { type: 'button', style: style.primary, disabled: loginUnavailable, onClick: () => onRequestLogin(NEW_LOGIN_ACCOUNT) }, '登录其他账号') : null,
      h('button', { type: 'button', style: style.btn, disabled: disabled || loginActive || editor !== null, onClick: onNew }, '新增账号')),
    accounts.length > 0 && loginConfirm === NEW_LOGIN_ACCOUNT ? h('div', { className: 'vcp-confirm' },
      h('strong', null, '创建独立账号并网页登录'),
      h('p', { style: style.muted }, '使用新的本地账号保存登录结果，不覆盖已有账号或更改当前套餐选择。'),
      h('ul', { style: { margin: 0, paddingLeft: 18 } }, LOGIN_CONFIRM_NOTES.map((note, index) => h('li', { key: index, style: style.muted }, note))),
      h('div', { style: style.row },
        h('button', { type: 'button', style: style.primary, disabled: loginUnavailable, onClick: () => onConfirmLogin(NEW_LOGIN_ACCOUNT) }, '确认并生成登录链接'),
        h('button', { type: 'button', style: style.btn, disabled, onClick: onCancelLoginConfirm }, '取消'))) : null,
    editor ? h(AccountForm, { editor, busy: busy ?? (loginActive ? 'login-active' : null), canSendCredentials, canStoreCredentials: snapshot?.canStoreCredentials === true, onChangeDraft, onSave, onCancel: onCancelEdit }) : null,
    (login.state === 'idle' && !login.message && !loginUrl) || previousResult ? null
      : ['success', 'cancelled', 'error'].includes(login.state)
        ? h(Notice, {
          tone: login.state === 'success' ? 'success' : login.state === 'cancelled' ? 'muted' : 'error',
          role: login.state === 'success' ? 'status' : 'alert'
        }, `${login.replacedAction ? '另一登录任务 · ' : ''}${loginAccount ? `账号 ${accountName(loginAccount)}：` : ''}${loginResultText(login)}`)
        : h('div', { className: 'vcp-login-status', role: loginActive ? 'status' : undefined },
      h('div', { style: { fontWeight: 650, fontSize: 13 } }, '登录状态'),
      login.accountId ? h('p', { style: style.muted }, `当前登录账号：${loginAccount ? `${accountName(loginAccount)}（${loginAccount.id}）` : login.accountId}`) : null,
      authMode ? h('p', { style: style.muted }, `凭据来源：${AUTH_MODE_LABELS[authMode] ?? authMode}`) : null,
      h('p', { style: style.muted }, login.pendingAction ? loginProgressText(login)
        : syncing ? '正在同步登录任务，请勿重复发起。'
        : login.committing ? '正在保存已核验的身份，不能取消。'
          : blockedInput ? '请通过可信连接回到同一个 DSH Host 继续登录，或在此请求取消。'
            : LOGIN_STATE_LABELS[login.state] ?? login.state),
      login.message && !blockedInput && !invalidLink && !login.committing && !login.pendingAction ? h('p', { style: style.muted }, login.message) : null,
      invalidLink ? h(Notice, { tone: 'error', role: 'alert' }, '登录链接未通过安全校验，已隐藏。请先取消当前登录，再重新生成链接。') : null,
      loginUrl && canSendCredentials ? h('a', { href: loginUrl, target: '_blank', rel: 'noopener noreferrer', style: { fontSize: 12, color: 'var(--dsw-alias-link, inherit)' } }, '打开官方登录链接') : null,
      login.state === 'waiting' ? h('p', { style: style.muted }, '授权码 10 分钟内有效；登录完成后官方 SSO 登录态有效期 48 小时，有效期内由官方 CLI 自动续期。') : null,
      canSendCredentials && loginUrl && login.state === 'waiting'
        ? h(LoginCodeForm, { key: login.jobId, disabled: disabled || syncing || Boolean(login.pendingAction), onSubmit: onSubmitLoginCode }) : null,
      loginActive && !login.committing
        ? h('button', { type: 'button', style: style.btn, disabled: disabled || syncing || login.pendingAction === 'cancel', onClick: onCancelLogin }, login.jobId ? '取消登录' : '同步状态后可取消登录')
        : null)))
  );
}

/**
 * 账号表单：默认输入 Key，高级设置保留已有引用。
 *
 * @param {object} props 组件属性
 * @returns {object} 元素树
 */
function AccountForm({ editor, busy, canSendCredentials, canStoreCredentials, onChangeDraft, onSave, onCancel }) {
  const draft = editor.draft;
  const disabled = busy !== null;
  const field = (label, key, placeholder) => h('label', { style: style.field },
    h('span', { style: style.label }, label),
    h('input', {
      type: 'text', style: style.input, value: draft[key] ?? '',
      // 编辑态下账号 ID 是主键，改名会造成指向漂移，所以锁定。
      disabled: disabled || (key === 'id' && editor.mode === 'edit'),
      placeholder: placeholder ?? '', autoComplete: 'off', spellCheck: false,
      onChange: (event) => onChangeDraft({ [key]: event.target.value })
    }));
  const apiKeyField = (plan, label, placeholder) => h('label', { style: style.field },
    h('span', { style: style.label }, label),
    h('input', {
      type: 'text', style: style.input, value: draft.apiKeyRefs?.[plan] ?? '', disabled,
      placeholder, autoComplete: 'off', spellCheck: false,
      onChange: (event) => onChangeDraft({ apiKeyRefs: { [plan]: event.target.value } })
    }));
  const secretField = (key, label, ref) => h('label', { style: style.field },
    h('span', { style: style.label }, label),
    h('input', { type: 'password', style: style.input, disabled: disabled || !canStoreCredentials || !canSendCredentials,
      value: draft.secrets?.[key] ?? '', placeholder: ref ? '留空保留当前配置' : '', autoComplete: 'new-password', spellCheck: false,
      maxLength: 4096, onChange: event => onChangeDraft({ secrets: { [key]: event.target.value } }) }));
  return h('div', { className: 'vcp-editor' },
    h('div', { style: { fontWeight: 650, fontSize: 13 } }, editor.mode === 'edit' ? `编辑账号：${editor.id}` : '新增账号'),
    h('div', { className: 'vcp-fields' },
      field('账号 ID（小写字母开头）', 'id', 'default'),
      field('本地备注', 'label', '例如：个人账号')),
    isOAuth(editor) ? h('p', { style: style.muted }, '这个账号已绑定网页登录。如要改用 API Key，请新增一个独立账号。') : h('div', null,
      h('div', { className: 'vcp-fields' },
        secretField('agent-plan', 'Agent Plan API Key', draft.apiKeyRefs?.['agent-plan']),
        secretField('coding-plan', 'Coding Plan API Key', draft.apiKeyRefs?.['coding-plan'])),
      h('div', { className: 'vcp-fields' },
        secretField('access-key', 'IAM AccessKey（额度，可选）', draft.accessKeyRef),
        secretField('secret-key', 'IAM SecretKey（额度，可选）', draft.secretKeyRef)),
      h('p', { style: style.muted }, !canSendCredentials ? '当前连接不能直接填写密钥，可在高级配置使用已有引用。'
        : canStoreCredentials ? '填写所用套餐的 API Key 即可推理；查额度还需 IAM AK/SK。密钥由 DSH 凭据服务保存。' : '当前宿主未提供可写凭据服务；可在高级配置填写已有引用。')),
    h('details', { className: 'vcp-details' },
      h('summary', { style: style.summary }, '高级配置：凭据引用与 CLI Profile'),
      isOAuth(editor) ? h('p', { style: style.warn }, '此账号当前使用 OAuth，编辑引用不会切换鉴权方式。模型调用与额度查询仍使用已绑定的套餐身份。') : null,
      h('div', { className: 'vcp-fields' },
      apiKeyField('agent-plan', 'Agent 套餐推理凭据引用名', '例如：ARKCLI_AGENT_PLAN_API_KEY'),
      apiKeyField('coding-plan', '编程套餐推理凭据引用名', '例如：ARKCLI_CODING_PLAN_API_KEY')),
    h('div', { className: 'vcp-fields' },
      field('AccessKey 引用名（可选）', 'accessKeyRef', '例如：VOLC_ACCESSKEY'),
      field('SecretKey 引用名（可选）', 'secretKeyRef', '例如：VOLC_SECRETKEY')),
    h('p', { style: style.muted }, 'AK/SK 引用名只用于查询管控面额度；用「网页登录」完成 OAuth 的账号不需要填写这两项。'),
    h('div', { className: 'vcp-fields' },
      field('ArkCli Profile（可选）', 'cliProfile', '留空表示不使用'))),
    h('div', { className: 'vcp-actions' },
      h('button', { type: 'button', style: style.primary, disabled: disabled, onClick: onSave }, busy === 'save' ? '保存中…' : '保存'),
      h('button', { type: 'button', style: style.btn, disabled: disabled, onClick: onCancel }, '取消'))
  );
}

/**
 * 设置页主体。
 *
 * @param {object} props 组件属性（client 由 apply 注入）
 * @returns {object} 元素树
 */
function VolcengineProviderSection({ client }) {
  const [snapshot, setSnapshot] = react.useState(null);
  const [loadError, setLoadError] = react.useState(null);
  const [loading, setLoading] = react.useState(true);
  const [busy, setBusy] = react.useState(null);
  const [notice, setNotice] = react.useState(null);
  // 额度快照由 Host 中间层随 read / snapshots 下发，首屏不再是空的。
  const [quotas, setQuotas] = react.useState({});
  const [quotaBusy, setQuotaBusy] = react.useState({});
  const quotaPendingRef = react.useRef(new Map());
  const [editor, setEditor] = react.useState(null);
  const [confirmDelete, setConfirmDelete] = react.useState(null);
  const [loginConfirm, setLoginConfirm] = react.useState(null);
  const [login, setLogin] = react.useState({ jobId: null, state: 'idle', message: '', url: null, authMode: null });
  // 默认落在额度分区：它是打开设置时最先要看的结论，模型与账号按需切换。
  const [settingsTab, setSettingsTab] = react.useState('quota');
  const arkCliSetup = useArkCliSetup(client, Boolean(snapshot) && settingsTab === 'accounts');
  const settingsTabPrefix = react.useRef(`vcp-tabs-${Math.random().toString(36).slice(2, 9)}`).current;
  const tabInitializedRef = react.useRef(false);
  const pendingNavigationRef = react.useRef(null);

  const aliveRef = react.useRef(true);
  const busyRef = react.useRef(null);
  const handledLoginRef = react.useRef(null);
  const readSequenceRef = react.useRef(0);
  const loginActionSequenceRef = react.useRef(0);
  const quotaEpochRef = react.useRef(0);
  const revisionRef = react.useRef(null);
  const fingerprintRef = react.useRef(null);

  react.useEffect(() => {
    aliveRef.current = true;
    return () => { aliveRef.current = false; };
  }, []);

  // 仅首屏定位到空账号或待续办的登录；后续刷新不打断用户已选择的分区。
  react.useLayoutEffect(() => {
    if (tabInitializedRef.current || !snapshot) return;
    tabInitializedRef.current = true;
    if (!snapshot.accounts?.length || LOGIN_ACTIVE_STATES.includes(snapshot.login?.state)) setSettingsTab('accounts');
  }, [snapshot]);

  react.useEffect(() => {
    const pending = pendingNavigationRef.current;
    if (!pending || pending.tab !== settingsTab) return undefined;
    pendingNavigationRef.current = null;
    const timer = setTimeout(() => {
      try {
        const target = document.getElementById(pending.target) ?? document.getElementById(`${settingsTabPrefix}-panel`);
        if (!target) return;
        target.scrollIntoView({ behavior: 'smooth', block: 'start' });
        target.setAttribute('tabindex', '-1');
        target.focus({ preventScroll: true });
      } catch { /* 非浏览器测试环境 */ }
    }, 0);
    return () => clearTimeout(timer);
  }, [settingsTab, settingsTabPrefix]);

  /** 把一次 read 返回的整份快照落到状态里。 */
  const applySnapshot = react.useCallback((value, syncLogin = true) => {
    if (!aliveRef.current) return;
    const incoming = normalizeLogin(value?.login);
    if (!Array.isArray(value.accounts) || typeof value.revision !== 'string' || !value.revision) {
      throw new Error('账号状态不完整，请刷新状态。');
    }
    const fingerprint = JSON.stringify({ active: value.active, accounts: value.accounts.map(account => ({
      id: account.id, authMode: account.authMode, loggedAt: account.loggedAt, identity: account.identity,
      profiles: account.oauthProfiles, apiKeyRefs: account.apiKeyRefs, accessKeyRef: account.accessKeyRef,
      secretKeyRef: account.secretKeyRef, hasApiKeys: account.hasApiKeys, hasQuotaAccess: account.hasQuotaAccess
    })) });
    // 只有可用的新快照才能作废旧读取；提前递增会让本次解析失败连同重试入口一起被忽略。
    readSequenceRef.current += 1;
    if (fingerprintRef.current !== fingerprint) {
      fingerprintRef.current = fingerprint;
      quotaEpochRef.current += 1;
      setQuotaBusy({});
    }
    // 额度快照由 Host 中间层下发：打开设置就有数据，不再依赖页面自己发查询。
    setQuotas(value.quotas ?? {});
    setSnapshot(value);
    revisionRef.current = value.revision ?? null;
    setEditor(previous => previous?.mode === 'edit' && !(value.accounts ?? []).some(account => account.id === previous.id) ? null : previous);
    // 外部实例删除了当前账号时，清掉悬挂的删除/登录确认态，避免 mustShowAccounts 恒真把账号区锁在展开态。
    // NEW_LOGIN_ACCOUNT 是「登录其他账号」哨兵，不对应真实账号，保留。
    const accountStillExists = id => id === NEW_LOGIN_ACCOUNT || (value.accounts ?? []).some(account => account.id === id);
    setConfirmDelete(previous => previous !== null && accountStillExists(previous) ? previous : null);
    setLoginConfirm(previous => previous !== null && accountStillExists(previous) && !LOGIN_ACTIVE_STATES.includes(value.login?.state) ? previous : null);
    setLoadError(null);
    setLoading(false);
    if (syncLogin) setLogin(previous => advanceLogin(previous, incoming));
  }, []);


  /** 重新读取全部状态。 */
  const refresh = react.useCallback(async () => {
    const sequence = ++readSequenceRef.current;
    const actionSequence = loginActionSequenceRef.current;
    setLoading(true);
    setLoadError(null);
    try {
      const value = await client.invoke({ op: 'read' });
      if (!aliveRef.current || sequence !== readSequenceRef.current) return;
      applySnapshot(value, actionSequence === loginActionSequenceRef.current);
      setLoading(false);
      return value;
    } catch (error) {
      if (!aliveRef.current || sequence !== readSequenceRef.current) return;
      setLoadError(describeError(error));
      setLoading(false);
    }
  }, [client, applySnapshot]);

  react.useEffect(() => { void refresh(); }, [refresh]);

  // 统一的忙态闸门：同一时刻只跑一个写操作，避免 revision 互相打架。
  // 忙时重复点击直接忽略会让人以为按钮失灵，这里抛一个可读错误由调用方提示。
  const run = async (key, task) => {
    if (busyRef.current) {
      // 同一登录动作的连击已有忙态反馈，不要留下覆盖实际结果的错误提示。
      if (busyRef.current === key && ['login', 'submit-login-code', 'cancel-login'].includes(key)) return;
      setNotice({ ok: false, text: '已有操作正在进行，请等待完成后再试。' });
      return;
    }
    busyRef.current = key;
    setBusy(key);
    try {
      await task();
    } finally {
      busyRef.current = null;
      if (aliveRef.current) setBusy(null);
    }
  };

  /** 保存类操作出错时的统一提示：冲突时额外给出刷新入口。 */
  const reportSaveError = async (error, prefix) => {
    if (isRevisionConflict(error)) {
      setNotice({ ok: false, text: '设置已在别处被改动，本次操作没有生效；请刷新后重试。', refresh: true });
      await refresh();
      return;
    }
    setNotice({ ok: false, text: `${prefix}：${describeError(error)}。正在重新读取已保存状态，请核对实际生效账号。`, refresh: true });
    await refresh();
  };

  const selectAccount = (plan, accountId) => run(`select:${plan}`, async () => {
    if (!snapshot?.revision) return;
    try {
      const value = await client.invoke({ op: 'select', revision: snapshot.revision, plan, accountId });
      applySnapshot(value);
      setNotice({ ok: true, text: `已切换${PLAN_TITLES[plan]}的账号。` });
    } catch (error) {
      await reportSaveError(error, '切换账号失败');
    }
  });

  // Explicit onboarding action: use the verified account and enable only the requested plan.
  const usePlan = (plan, accountId) => run(`use:${plan}`, async () => {
    let current = snapshot;
    if (!current?.revision) return;
    try {
      if (current.active?.[plan] !== accountId) {
        current = await client.invoke({ op: 'select', revision: current.revision, plan, accountId });
        applySnapshot(current);
      }
      if (!providerEnabledOf(current, plan)) {
        current = await client.invoke({ op: 'setProviderEnabled', revision: current.revision, plan, enabled: true });
        applySnapshot(current);
      }
      setNotice({ ok: true, text: `已为${PLAN_TITLES[plan]}启用此账号，可在套餐卡片查看模型与额度。` });
    } catch (error) { await reportSaveError(error, '启用套餐失败'); }
  });

  // Explicit onboarding action: use the verified account for both plans without touching
  // provider enablement; the user toggles each plan card separately afterwards.
  const useBothAccounts = (accountId) => run('select:both', async () => {
    let current = snapshot;
    if (!current?.revision) return;
    try {
      for (const plan of PLANS) {
        if (current.active?.[plan] === accountId) continue;
        current = await client.invoke({ op: 'select', revision: current.revision, plan, accountId });
        applySnapshot(current);
      }
      setNotice({ ok: true, text: '已为两个套餐选择此账号（启用状态未动）可在套餐卡片分别启停。' });
    } catch (error) { await reportSaveError(error, '为两个套餐选择账号失败'); }
  });

  const pullModels = (plan) => run(`models:${plan}`, async () => {
    const accountId = snapshot?.active?.[plan] ?? null;
    if (!snapshot?.revision || !accountId) return;
    try {
      const value = await client.invoke({ op: 'models', revision: snapshot.revision, plan, accountId });
      applySnapshot(value);
      setNotice({ ok: true, text: `已拉取${PLAN_TITLES[plan]}的模型目录。` });
    } catch (error) {
      await reportSaveError(error, '拉取模型失败');
    }
  });

  /** 手动刷新：Host 立即重采一次并返回结果；自动刷新只读中间层，不经过这里。 */
  const refreshQuota = async (plan) => {
    const accountId = snapshot?.active?.[plan] ?? null;
    const epoch = quotaEpochRef.current;
    if (!accountId || quotaPendingRef.current.get(plan) === epoch) return;
    quotaPendingRef.current.set(plan, epoch);
    setQuotaBusy(previous => ({ ...previous, [plan]: true }));
    try {
      const value = await client.invoke({ op: 'quota', plan, accountId, force: true });
      if (!aliveRef.current || epoch !== quotaEpochRef.current) return;
      setQuotas(previous => ({ ...previous, [`${accountId}:${plan}`]: { at: Date.now(), value } }));
    } catch (error) {
      if (!aliveRef.current || epoch !== quotaEpochRef.current) return;
      setNotice({ ok: false, text: `刷新额度失败：${describeError(error)}` });
    } finally {
      if (quotaPendingRef.current.get(plan) === epoch) {
        quotaPendingRef.current.delete(plan);
        if (aliveRef.current) setQuotaBusy(previous => ({ ...previous, [plan]: false }));
      }
    }
  };

  // 页面只读中间层：Host 负责定时采集，这里按固定间隔拉一次内存快照。
  const quotaTargets = JSON.stringify(PLANS.map(plan => [plan, snapshot?.active?.[plan] ?? null, providerEnabledOf(snapshot, plan)]));
  react.useEffect(() => {
    const active = JSON.parse(quotaTargets).filter(([, accountId]) => Boolean(accountId));
    if (!active.length) return undefined;
    let stopped = false;
    let polling = false;
    let timer = null;
    const schedule = () => {
      if (stopped) return;
      if (timer) clearTimeout(timer);
      timer = setTimeout(poll, QUOTA_POLL_MS);
      if (timer && typeof timer.unref === 'function') timer.unref();
    };
    const poll = async () => {
      if (stopped || polling) return;
      // 页面隐藏时只跳过本轮读取，回前台由 visibilitychange 立即补读。
      if (typeof document !== 'undefined' && document.hidden === true) { schedule(); return; }
      polling = true;
      const epoch = quotaEpochRef.current;
      const stale = () => stopped || !aliveRef.current || epoch !== quotaEpochRef.current;
      try {
        const view = await client.invoke({ op: 'snapshots' });
        if (stale()) return;
        // 设置变了时先重读，不能拿旧目标补采新账号或已停用套餐。
        if (view?.revision && revisionRef.current && view.revision !== revisionRef.current) {
          await refresh();
          return;
        }
        if (!view?.quotas) return;
        setQuotas(view.quotas);
        for (const [plan, accountId, enabled] of active) {
          if (stale() || (typeof document !== 'undefined' && document.hidden)) return;
          if (!enabled || view.quotas[`${accountId}:${plan}`]) continue;
          try {
            const value = await client.invoke({ op: 'quota', plan, accountId });
            if (stale()) return;
            if (value) setQuotas(previous => ({ ...previous, [`${accountId}:${plan}`]: { at: Date.now(), value } }));
          } catch { /* 采集失败等下一轮或 Host 退避后再试 */ }
        }
      } catch { /* 传输失败不代表中间层为空，不额外发起查询。 */ }
      finally {
        polling = false;
        schedule();
      }
    };
    void poll();
    const onVisible = () => {
      if (typeof document !== 'undefined' && document.hidden === true) return;
      if (timer) clearTimeout(timer);
      void poll();
    };
    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      document.addEventListener('visibilitychange', onVisible);
    }
    return () => {
      stopped = true;
      if (timer) clearTimeout(timer);
      if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
        document.removeEventListener('visibilitychange', onVisible);
      }
    };
  }, [quotaTargets, client, refresh]);

  // 套餐启停：只改启用状态，不动账号选择，也不动模型参数。
  const toggleProvider = (plan, enabled) => run(`provider:${plan}`, async () => {
    if (!snapshot?.revision) return;
    try {
      const value = await client.invoke({ op: 'setProviderEnabled', plan, enabled, revision: snapshot.revision });
      applySnapshot(value);
      setNotice({ ok: true, text: `${PLAN_TITLES[plan]}已${enabled ? '启用' : '停用'}（账号选择与模型参数保留）。` });
    } catch (error) {
      await reportSaveError(error, `${enabled ? '启用' : '停用'}${PLAN_TITLES[plan]}失败`);
    }
  });

  // 逐模型启停：停用只影响模型是否进入目录，参数照旧保留。
  const toggleModel = (plan, accountId, modelId, enabled) => run(`model:${plan}:${modelId}`, async () => {
    if (!snapshot?.revision || !accountId) return;
    try {
      const value = await client.invoke({ op: 'setModelEnabled', accountId, plan, modelId, enabled, revision: snapshot.revision });
      applySnapshot(value);
      setNotice({ ok: true, text: `模型 ${modelId} 已${enabled ? '启用' : '停用'}。` });
    } catch (error) {
      await reportSaveError(error, `切换模型 ${modelId} 失败`);
    }
  });

  // 保存模型参数：整份覆盖，空值表示继承目录默认。
  const saveModelSettings = (plan, accountId, modelId, settings) => run(`settings:${plan}:${modelId}`, async () => {
    if (!snapshot?.revision || !accountId) return;
    try {
      const value = await client.invoke({ op: 'saveModelSettings', accountId, plan, modelId, settings, revision: snapshot.revision });
      applySnapshot(value);
      setNotice({ ok: true, text: `模型 ${modelId} 的参数已保存。` });
    } catch (error) {
      await reportSaveError(error, `保存模型 ${modelId} 的参数失败`);
    }
  });

  // 恢复默认：清掉该模型的覆盖值，回到目录默认（含启用状态）。
  const resetModelSettings = (plan, accountId, modelId) => run(`reset:${plan}:${modelId}`, async () => {
    if (!snapshot?.revision || !accountId) return;
    try {
      const value = await client.invoke({ op: 'resetModelSettings', accountId, plan, modelId, revision: snapshot.revision });
      applySnapshot(value);
      setNotice({ ok: true, text: `模型 ${modelId} 的参数与启用状态已恢复目录默认。` });
    } catch (error) {
      await reportSaveError(error, `恢复模型 ${modelId} 的默认参数失败`);
    }
  });

  // 图片工具单开关：开启即确认按用量计费，一次写入确认位与开关位；关闭后服务端会顺带关闭工具。
  const toggleMediaImage = (enabled) => run('media:image', async () => {
    if (!snapshot?.revision) return;
    try {
      const value = await client.invoke({ op: 'setMedia', riskAcknowledged: enabled, imageTool: enabled, revision: snapshot.revision });
      applySnapshot(value);
      setNotice({ ok: true, text: enabled ? '图片工具已开启，按用量消耗 Agent 套餐 AFP 额度。' : '图片工具已关闭，已生成的附件保留。' });
    } catch (error) {
      await reportSaveError(error, '更新图片工具失败');
    }
  });

  const selectMediaModel = (imageModel) => run('media:model', async () => {
    if (!snapshot?.revision) return;
    try {
      const value = await client.invoke({ op: 'setMedia', imageModel, revision: snapshot.revision });
      applySnapshot(value);
      const label = IMAGE_MODEL_OPTIONS.find(option => option.id === imageModel)?.label ?? imageModel;
      setNotice({ ok: true, text: `默认图片模型已切换为 ${label}。` });
    } catch (error) {
      await reportSaveError(error, '更新默认图片模型失败');
    }
  });

  // 只丢弃登录动作之前已发出的整页刷新。迟到的失败回包不得作废成功后的身份刷新。
  const invalidateLoginReads = react.useCallback(() => {
    readSequenceRef.current += 1;
    setLoading(false);
  }, []);

  // 已有明确启动诊断或用户已重新操作时，不再提示「连接已恢复」。
  // 只清空闲提示，不能抹掉区分上次终态或其他账号所需的任务信息。
  const clearIdleRecovery = () => setLogin(current => current.state === 'idle' && current.lostStart
    ? { ...current, lostStart: null } : current);

  const startLogin = (accountId) => run('login', async () => {
    if (arkCliSetup.blocked || !client.canSendCredentials()) return;
    if (!snapshot?.revision) return;
    invalidateLoginReads();
    const creating = accountId === NEW_LOGIN_ACCOUNT;
    let previousJobId = login.jobId;
    try {
      let revision = snapshot.revision;
      if (creating) {
        const accounts = snapshot.accounts ?? [];
        let index = 1;
        while (accounts.some(account => account.id === `account-${index}`)) index++;
        accountId = `account-${index}`;
        const saved = await client.invoke({ op: 'saveAccount', revision, account: { id: accountId, label: '方舟账号', apiKeyRefs: {}, accessKeyRef: '', secretKeyRef: '' } });
        if (!aliveRef.current) return;
        applySnapshot(saved);
        // 创建账号期间其他页面可能已发起登录。保留新账号，继续展示 Host 的实际任务。
        if (LOGIN_ACTIVE_STATES.includes(saved.login.state)) {
          if (saved.login.accountId !== accountId) {
            const lostStart = { accountId, previousJobId };
            setLogin(current => current.jobId === saved.login.jobId ? { ...current, lostStart } : current);
          }
          return;
        }
        revision = saved.revision;
        previousJobId = saved.login.jobId;
        // 编辑草稿由 requestLogin / confirmLogin 两道门保护；此处不再清空，避免任何竞态下丢弃用户输入。
      }
      const value = await client.invoke({ op: 'startLogin', revision, accountId });
      if (!aliveRef.current) return;
      const started = normalizeLogin(value);
      if (!isNewLogin(started, { accountId, previousJobId })) {
        throw new Error('启动响应与本次登录不匹配，请刷新状态。');
      }
      setLogin(previous => advanceLogin(previous, started));
    } catch (error) {
      if (!aliveRef.current) return;
      const message = describeError(error);
      const cliUnavailable = /未找到官方 ArkCli|arkCliPath|原生可执行文件/.test(message);
      if (cliUnavailable) void arkCliSetup.refresh();
      // 首次补读、手动刷新和自动重试都从同一份启动上下文判定任务归属。
      const lostStart = { accountId, previousJobId };
      setLogin({ jobId: null, accountId, state: 'launching', message: '', lostStart });
      setNotice(null);
      const latest = await refresh();
      if (!aliveRef.current || !latest) return;
      if (isNewLogin(latest.login, lostStart)) {
        if (LOGIN_ACTIVE_STATES.includes(latest.login.state)) {
          setNotice({ ok: true, activeJobId: latest.login.jobId, text: '检测到登录仍在进行，已恢复进度。' });
        }
      } else if (!LOGIN_ACTIVE_STATES.includes(latest.login.state)) {
        const failedStartJob = latest.login.jobId ?? null;
        clearIdleRecovery();
        if (isRevisionConflict(error)) {
          setNotice({ ok: false, failedStartJob, text: '设置已在别处被改动，已刷新；请重新确认登录。', refresh: true });
          return;
        }
        const accountExists = latest.accounts?.some(account => account.id === accountId);
        const help = !accountExists ? (creating ? '未创建本地账号，请重新发起网页登录。' : '未找到原账号，请重新选择账号。')
          : cliUnavailable ? '设置好 ArkCli 后可在原账号上重试。'
            : creating ? '已创建的本地账号会保留，可在该账号上重试。' : '可在原账号上重试。';
        setNotice({
          ok: false,
          failedStartJob,
          text: `启动登录失败：${message}。${help}`,
          refresh: true,
          copyText: `火山方舟 Provider 登录诊断\n时间：${new Date().toISOString()}\n错误：${describeError(error)}`,
        });
      }
    }
  });

  // 登录前先把副作用讲清楚，确认后才让后端生成官方登录链接。
  // 表单编辑中不允许另起登录，避免 setEditor(null) 丢弃草稿。
  const requestLogin = (accountId) => {
    if (!client.canSendCredentials()) return;
    if (editor) {
      setNotice({ ok: false, text: '请先保存或取消账号表单，再开始网页登录，避免草稿丢失。' });
      return;
    }
    setConfirmDelete(null);
    clearIdleRecovery();
    setLoginConfirm(accountId);
    setNotice(null);
  };

  const navigateSettings = (tab, target) => {
    // 只接受已注册的分区 id。传错 id 会让四个分区同时 hidden、整页空白，
    // 所以这里回落到账号与登录（所有跳转入口都指向需要用户操作的地方）。
    const next = SETTINGS_TABS.some((item) => item.id === tab) ? tab : 'accounts';
    pendingNavigationRef.current = { tab: next, target };
    setSettingsTab(next);
  };

  // 从套餐卡片一键回到账号区：等目标面板显示后再滚动并聚焦。
  const scrollToAccounts = () => {
    navigateSettings('accounts', 'vcp-account-panel');
  };
  const goAccountLogin = (accountId) => { scrollToAccounts(); requestLogin(accountId); };

  // 复制脱敏诊断信息：只含文案不含密钥，失败时给明确提示。
  const copyText = async (value) => {
    try {
      if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(value);
        return true;
      }
    } catch {
      // 回退到 textarea 方案。
    }
    try {
      const area = document.createElement('textarea');
      area.value = value;
      area.setAttribute('readonly', '');
      area.style.position = 'fixed';
      area.style.opacity = '0';
      document.body.append(area);
      area.select();
      const ok = document.execCommand('copy');
      area.remove();
      return ok;
    } catch { return false; }
  };
  const copyDiagnostics = (value) => {
    void copyText(value).then((ok) => {
      if (!aliveRef.current) return;
      setNotice(ok
        ? { ok: true, text: '诊断信息已复制，粘贴到 Issue 时请确认不含密钥与授权码。' }
        : { ok: false, text: '复制失败，请手动记录错误文案。' });
    });
  };
  // 路由错误的诊断包：所选与实际生效账号对照，方便一次定位。
  const routingDiagnostics = () => [
    '火山方舟 Provider 路由诊断',
    `时间：${new Date().toISOString()}`,
    `错误：${describeError(snapshot?.routingError)}`,
    ...PLANS.map((option) => {
      const applied = snapshot?.appliedAccounts?.[option];
      return `${PLAN_TITLES[option]}：所选 ${snapshot?.active?.[option] ?? '未选择'} / 生效 ${applied ? applied.id : '无'}`;
    }),
  ].join('\n');

  const confirmLogin = (accountId) => {
    // 确认框弹出后用户仍可能打开账号表单，此处再拦一次，避免 startLogin 丢弃草稿。
    if (editor) {
      setNotice({ ok: false, text: '请先保存或取消账号表单，再确认网页登录，避免草稿丢失。' });
      return;
    }
    setLoginConfirm(null);
    void startLogin(accountId);
  };

  // 不保存请求内容。仅等待新一轮状态查询确认，旧请求的迟到回包不能解除保护。
  const awaitLoginStatus = (jobId, action) => {
    if (!aliveRef.current) return;
    // 已发出的查询在 RPC 返回前可能只看到旧阶段。身份等整页数据仍可更新。
    loginActionSequenceRef.current += 1;
    setLogin(previous => {
      if (previous.jobId !== jobId || previous.committing || !LOGIN_ACTIVE_STATES.includes(previous.state)) return previous;
      if (action === 'submit' && previous.state !== 'waiting') return previous;
      return { ...previous, inFlightAction: null, pendingAction: action };
    });
  };

  const beginLoginAction = (jobId, action) => {
    invalidateLoginReads();
    setLogin(previous => previous.jobId === jobId
      ? { ...previous, inFlightAction: action, pendingAction: null, replacedAction: null }
      : previous);
  };

  const clearLoginAction = jobId => {
    setLogin(previous => previous.jobId === jobId ? { ...previous, inFlightAction: null } : previous);
  };

  const cancelLogin = () => run('cancel-login', async () => {
    const jobId = login.jobId;
    if (!jobId || login.committing || login.pendingAction === 'cancel') return;
    beginLoginAction(jobId, 'cancel');
    try {
      const next = normalizeLoginAction(await client.invoke({ op: 'cancelLogin', jobId }), login, 'cancel');
      if (aliveRef.current) setLogin(previous => previous.jobId === jobId ? advanceLogin(previous, next) : previous);
    } catch { awaitLoginStatus(jobId, 'cancel'); }
  });

  // 两段式 Phase 2：授权码只在本次 RPC 里传给 Host，不写入本地状态。
  const submitLoginCode = (code) => run('submit-login-code', async () => {
    const jobId = login.jobId;
    if (!jobId || login.state !== 'waiting' || login.pendingAction) return;
    beginLoginAction(jobId, 'submit');
    setNotice(null);
    try {
      const next = normalizeLoginAction(await client.invoke({ op: 'submitLoginCode', jobId, code }), login, 'submit');
      if (aliveRef.current) setLogin(previous => previous.jobId === jobId ? advanceLogin(previous, next) : previous);
    } catch (error) {
      // 不把可能带有请求内容的传输错误原文带回界面。
      if (!aliveRef.current) return;
      if (error instanceof LoginConnectionError) {
        clearLoginAction(jobId);
        setNotice({ ok: false, codeJobId: jobId, text: '提交前连接检查未通过，授权码未发送。' });
      } else if (error?.message === '授权码格式不正确') {
        clearLoginAction(jobId);
        setNotice({ ok: false, codeJobId: jobId, text: '授权码格式不正确，请重新复制官方页面显示的完整授权码。' });
      } else awaitLoginStatus(jobId, 'submit');
    }
  });

  const saveAccount = () => run('save', async () => {
    if (!editor) return;
    if (editor.mode === 'edit' && accountEditBaseline(snapshot?.accounts?.find(account => account.id === editor.id)) !== editor.baseline) {
      setNotice({ ok: false, text: '这个账号已在别处修改；请取消当前编辑，重新打开后再保存。' });
      return;
    }
    const problem = validateAccountDraft(editor.draft, snapshot?.accounts ?? [], editor.mode === 'edit' ? editor.id : null);
    if (problem) {
      setNotice({ ok: false, text: problem });
      return;
    }
    const secrets = Object.fromEntries(Object.entries(editor.draft.secrets ?? {}).map(([key, value]) => [key, value.trim()]).filter(([, value]) => value));
    const hasSecrets = Object.keys(secrets).length > 0;
    if (hasSecrets && !client.canSendCredentials()) {
      setNotice({ ok: false, text: KEY_CONNECTION_HINT });
      return;
    }
    if (Boolean(secrets['access-key']) !== Boolean(secrets['secret-key'])) {
      setNotice({ ok: false, text: '请同时填写 IAM AccessKey 和 SecretKey。' });
      return;
    }
    if (Object.values(secrets).some(value => /[\s\x00-\x1f\x7f]/u.test(value))) {
      setNotice({ ok: false, text: '密钥不能包含空格或换行。' });
      return;
    }
    try {
      const value = await client.invoke({ op: 'saveAccount', revision: snapshot.revision, account: accountPayload(editor.draft), ...(hasSecrets ? { secrets } : {}) });
      applySnapshot(value);
      quotaEpochRef.current += 1;
      setQuotaBusy({});
      setQuotas({});
      setEditor(null);
      setNotice({ ok: true, text: '账号已保存。' });
    } catch (error) {
      if (hasSecrets) {
        setNotice({ ok: false, text: '账号保存结果未确认。请检查凭据服务及刷新后的账号状态，再决定是否重试。', refresh: true });
        await refresh();
      } else await reportSaveError(error, '保存账号失败');
    }
  });

  const removeAccount = (accountId) => run('delete', async () => {
    try {
      const value = await client.invoke({ op: 'removeAccount', revision: snapshot.revision, accountId });
      applySnapshot(value);
      setEditor(previous => previous?.id === accountId ? null : previous);
      setLoginConfirm(previous => previous === accountId ? null : previous);
      setConfirmDelete(null);
      setNotice({ ok: true, text: '账号已删除；官方 CLI 凭据目录仍保留。' });
    } catch (error) {
      await reportSaveError(error, '删除账号失败');
    }
  });

  // 未取得任务 ID 时，自动补读与手动刷新都是整页读取，手动刷新优先。
  const manualRecovery = !login.jobId && loading;
  react.useEffect(() => {
    if (manualRecovery || !LOGIN_ACTIVE_STATES.includes(login.state)) return undefined;
    let alive = true;
    let timer = null;
    let failures = 0;
    const poll = async () => {
      const sequence = readSequenceRef.current;
      const actionSequence = loginActionSequenceRef.current;
      const superseded = () => {
        if (!alive) return true;
        if (sequence === readSequenceRef.current && actionSequence === loginActionSequenceRef.current) return false;
        // 同任务刷新不一定会重新建立轮询，跳过过期响应后仍需安排下一轮。
        timer = setTimeout(poll, LOGIN_POLL_MS);
        return true;
      };
      try {
        const value = await client.invoke({ op: login.jobId ? 'loginStatus' : 'read' });
        if (superseded()) return;
        if (!login.jobId) {
          applySnapshot(value);
          return;
        }
        const next = normalizeLogin(value);
        failures = 0;
        // 另一页面可能已经更换任务。阻止切换前的旧整页回包恢复原链接或取消按钮。
        const replaced = next.jobId !== login.jobId;
        if (replaced) invalidateLoginReads();
        setLogin(previous => previous.jobId === login.jobId ? advanceLogin(previous, next) : previous);
        // 轻量状态只带账号 ID。若新任务跨账号，补读账号卡片和绑定。
        if (replaced && next.state !== 'success' && next.accountId && next.accountId !== login.accountId) void refresh();
        if (LOGIN_ACTIVE_STATES.includes(next.state)) timer = setTimeout(poll, LOGIN_POLL_MS);
      } catch {
        if (superseded()) return;
        // 进度查询失败不代表任务结束。保留原有阶段、操作保护及取消条件。
        setLogin(previous => previous.jobId === login.jobId && LOGIN_ACTIVE_STATES.includes(previous.state)
          ? { ...previous, disconnected: true } : previous);
        timer = setTimeout(poll, Math.min(10000, ++failures * 2000));
      }
    };
    timer = setTimeout(poll, LOGIN_POLL_MS);
    return () => { alive = false; if (timer) clearTimeout(timer); };
  }, [client, login.jobId, login.accountId, login.state, login.pendingAction, manualRecovery, applySnapshot, invalidateLoginReads, refresh]);

  const refreshArkCliStatus = arkCliSetup.refresh;
  react.useEffect(() => {
    if (login.errorKind === 'arkcli-update-required') void refreshArkCliStatus();
  }, [login.jobId, login.errorKind, refreshArkCliStatus]);

  // 登录成功后刷新一次整页状态。
  react.useEffect(() => {
    if (login.state !== 'success') return;
    const identity = `${login.accountId ?? ''}:${login.jobId ?? ''}`;
    if (handledLoginRef.current === identity) return;
    handledLoginRef.current = identity;
    // 同一账号重新登录也可能换了官方身份；失效所有额度及在途旧响应。
    quotaEpochRef.current += 1;
    setQuotaBusy({});
    setQuotas({});
    void refresh();
  }, [login.state, login.accountId, login.jobId, refresh]);

  const openNew = () => {
    setEditor({ mode: 'new', id: null, draft: emptyDraft() });
    setNotice(null);
  };

  const openEdit = (account) => {
    setEditor({ mode: 'edit', id: account.id, authMode: account.authMode, baseline: accountEditBaseline(account), draft: draftFromAccount(account) });
    setNotice(null);
  };

  const changeDraft = (patch) => {
    setEditor((previous) => {
      if (!previous) return previous;
      const draft = { ...previous.draft, ...patch };
      if (patch.apiKeyRefs) draft.apiKeyRefs = { ...previous.draft.apiKeyRefs, ...patch.apiKeyRefs };
      if (patch.secrets) draft.secrets = { ...previous.draft.secrets, ...patch.secrets };
      return { ...previous, draft };
    });
  };

  const busyAccount = busy !== null;
  // 额度快照按「账号:套餐」存于 Host 中间层，这里只按当前选中账号取值。
  const quotaOf = (plan) => quotas[`${snapshot?.active?.[plan] ?? ''}:${plan}`]?.value;
  const loginActive = LOGIN_ACTIVE_STATES.includes(login.state);
  const startFailed = notice?.failedStartJob === login.jobId;
  const planBusy = busy ?? (loginActive ? 'login-active' : null);

  const headerStatus = snapshot?.routingError ? '路由需要检查'
    : loginActive ? (login.jobId ? '登录进行中' : '正在同步登录状态')
      : loading && !snapshot ? '正在读取设置'
        : snapshot ? `${snapshot.accounts?.length ?? 0} 个账号 · 2 个套餐` : '等待连接';
  const onSettingsTabKey = (event) => {
    const next = settingsTabAfter(event.key, settingsTab);
    if (!next) return;
    event.preventDefault();
    setSettingsTab(next);
    try { document.getElementById(`${settingsTabPrefix}-tab-${next}`)?.focus(); } catch { /* 非浏览器测试环境 */ }
  };

  return h('div', { className: 'vcp-settings', style: style.root },
    h('header', { className: 'vcp-header vcp-hero' },
      h('div', { className: 'vcp-brand-mark', 'aria-hidden': 'true' }, '火'),
      h('div', { className: 'vcp-header-copy' },
        h('h2', { style: style.title }, '火山方舟 Provider'),
        h('p', { className: 'vcp-hero-subtitle' }, '国内个人版 Agent Plan 与 Coding Plan，集中管理账号、模型与套餐额度。')),
      h('div', { className: 'vcp-actions' },
        h('span', { role: 'status', style: style.chip }, headerStatus),
        h('button', { type: 'button', style: style.btn, disabled: busyAccount || loading, onClick: () => { void refresh(); } }, loading ? '正在刷新状态…' : '刷新状态'))),
    loading && snapshot ? h(Notice, { role: 'status' }, '正在更新账号与套餐状态…') : null,
    busy ? h(Notice, { role: 'status' }, h('span', { 'aria-live': 'polite' }, busyMessage(busy))) : null,
    login.replacedAction ? h(Notice, { tone: 'warn', role: 'status' }, replacedLoginActionText(login)) : null,
    loginActive ? h(Notice, { tone: 'warn', role: 'status' },
      login.jobId && login.lostStart ? (login.accountId
        ? `当前任务属于本地账号（${login.accountId}），不是本次选择的账号（${login.lostStart.accountId}）。`
        : '当前任务未标明账号，请先核对登录身份。') : null,
      loginProgressText(login),
      login.disconnected ? '暂时无法查询登录进度，将自动重试。' : null)
      : login.lostStart && !startFailed ? h(Notice, { tone: 'warn', role: 'status' }, loginRecoveryText(login, snapshot.accounts)) : null,
    loadError ? h(Notice, { tone: 'error', role: 'alert', action: h('button', { type: 'button', style: style.btn, disabled: busyAccount || loading, onClick: () => { void refresh(); } }, '重试读取状态') }, `读取状态失败：${loadError}`) : null,
    snapshot?.routingError ? h(Notice, {
      tone: 'error', role: 'alert',
      action: h('button', { type: 'button', style: style.btn, disabled: busyAccount, onClick: () => { void copyDiagnostics(routingDiagnostics()); } }, '复制诊断')
    }, describeError(snapshot.routingError)) : null,
    notice && (notice.failedStartJob === undefined || startFailed)
      && (!notice.activeJobId || (notice.activeJobId === login.jobId && loginActive))
      && (!notice.codeJobId || (notice.codeJobId === login.jobId && login.state === 'waiting' && !login.pendingAction))
      ? h(Notice, {
        tone: notice.ok ? 'success' : 'error', role: notice.ok ? 'status' : 'alert',
        action: (notice.refresh || notice.copyText)
          ? h('div', { style: style.row },
            notice.refresh ? h('button', { type: 'button', style: style.btn, disabled: busyAccount, onClick: () => { setNotice(null); void refresh(); } }, '刷新') : null,
            notice.copyText ? h('button', { type: 'button', style: style.btn, disabled: busyAccount, onClick: () => { void copyDiagnostics(notice.copyText); } }, '复制诊断') : null)
          : null
      }, notice.text)
      : null,
    !snapshot
      ? (loading ? h('p', { role: 'status', style: style.muted }, '正在读取方舟账号状态…') : null)
      : h('div', { className: 'vcp-content', 'data-empty': !(snapshot.accounts?.length) },
        h('div', { className: 'vcp-tabs', role: 'tablist', 'aria-label': '火山方舟设置分区', onKeyDown: onSettingsTabKey },
          SETTINGS_TABS.map(tab => h('button', {
            key: tab.id, type: 'button', role: 'tab', id: `${settingsTabPrefix}-tab-${tab.id}`,
            className: 'vcp-tab', 'aria-selected': settingsTab === tab.id, 'aria-controls': `${settingsTabPrefix}-panel`,
            tabIndex: settingsTab === tab.id ? 0 : -1, onClick: () => setSettingsTab(tab.id)
          }, tab.id === 'accounts' ? `${tab.label} (${snapshot.accounts?.length ?? 0})` : tab.label))),
        h('div', { className: 'vcp-tabpanel', role: 'tabpanel', id: `${settingsTabPrefix}-panel`, 'aria-labelledby': `${settingsTabPrefix}-tab-${settingsTab}` },
        // 每个标签内按套餐分面板：额度与模型各自独立，账号与登录承载套餐接入。
        h('div', { className: 'vcp-tab-section', hidden: settingsTab !== 'quota' },
        PLANS.map(plan => {
          const context = planContext(plan, snapshot, quotaOf(plan));
          return h(PlanPanel, { key: plan, plan, summary: quotaSummary(context) },
            h(PlanQuotaPanel, {
              plan, context, busy: planBusy, quotaBusy: Boolean(quotaBusy[plan]),
              onQuota: refreshQuota, onGoLogin: goAccountLogin, onScrollAccounts: scrollToAccounts
            }));
        })),
        h('div', { className: 'vcp-tab-section', hidden: settingsTab !== 'models' },
        PLANS.map(plan => {
          const context = planContext(plan, snapshot, quotaOf(plan));
          return h(PlanPanel, { key: plan, plan, summary: `已启用 ${context.enabledCount} / 共 ${context.models.length}` },
            h(PlanModelsPanel, {
              plan, context, busy: planBusy,
              onModels: pullModels, onToggleModel: toggleModel,
              onSaveModelSettings: saveModelSettings, onResetModelSettings: resetModelSettings
            }));
        })),
        h('div', { className: 'vcp-tab-section', hidden: settingsTab !== 'media' },
        h(MediaCard, {
          snapshot, busy: planBusy,
          onToggleImage: toggleMediaImage, onSelectModel: selectMediaModel,
          onNavigate: tab => navigateSettings(tab, `${settingsTabPrefix}-panel`)
        })),
        h('div', { className: 'vcp-tab-section', hidden: settingsTab !== 'accounts' },
        h(AccountPanel, {
          snapshot, editor, confirmDelete, loginConfirm, login, busy, arkCliSetup,
          onNew: openNew, onEdit: openEdit, onCancelEdit: () => setEditor(null),
           canSendCredentials: client.canSendCredentials(), onChangeDraft: changeDraft, onSave: saveAccount,
          onRequestDelete: (accountId) => { setLoginConfirm(null); setConfirmDelete(accountId); },
          onConfirmDelete: (accountId) => { void removeAccount(accountId); },
          onCancelDelete: () => setConfirmDelete(null),
          onRequestLogin: requestLogin,
          onUsePlan: usePlan,
          onUseBoth: useBothAccounts,
          onConfirmLogin: confirmLogin,
          onCancelLoginConfirm: () => setLoginConfirm(null),
          onCancelLogin: () => { void cancelLogin(); },
          onSubmitLoginCode: (code) => { void submitLoginCode(code); }
        }),
        // 套餐启用与账号选择属于接入配置，跟账号放在一起，避免在额度/模型标签里重复。
        PLANS.map(plan => {
          const context = planContext(plan, snapshot, quotaOf(plan));
          return h(PlanPanel, { key: plan, plan, summary: context.planState },
            h(PlanAccessPanel, {
              plan, context, busy: planBusy,
              onSelect: selectAccount, onToggleProvider: toggleProvider,
              onGoLogin: goAccountLogin, onScrollAccounts: scrollToAccounts
            }));
        })))));
}

// ── 插件装配 ─────────────────────────────────────────────────────────────────

/**
 * 注册设置页并挂载远端。
 *
 * @param {object} ctx Client 上下文
 * @returns {void}
 */
function canSendAccountCredentials() {
  try {
    const page = new URL(globalThis.location.href);
    const base = new URL(globalThis.document.baseURI);
    const transport = globalThis.__DSH_TRANSPORT__;
    if (transport?.fetch !== undefined || transport?.rpc !== undefined) return false;
    if (page.protocol === 'dsh-app:' && base.protocol === 'dsh-app:') {
      return page.host === 'app' && base.host === 'app' && globalThis.dshDesktop?.protocolVersion === 1 && transport?.ownsHost === true;
    }
    return page.origin === base.origin && (page.protocol === 'https:' || (page.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(page.hostname)));
  } catch { return false; }
}

export function apply(ctx) {
  const runtime = { disposed: false, service: null, unmount: null, timers: new Set(), waiters: new Set() };
  ctx.effect(installStyles, 'dsh-volcengine-provider: 设置页样式');

  /** 读取已挂载的远端服务；未就绪返回 null。 */
  const lookupService = () => {
    try {
      const candidate = ctx.get('remote.volcengineProvider');
      return candidate && typeof candidate.invoke === 'function' ? candidate : null;
    } catch {
      return null;
    }
  };

  // 1) 挂载远端定义。挂载失败不拖垮设置页，具体错误在调用时给出。
  try {
    Promise.resolve(ctx.remote.$mount(arkRemote)).then((unmount) => {
      if (runtime.disposed) {
        if (typeof unmount === 'function') unmount();
      } else runtime.unmount = unmount;
    }, () => {});
  } catch {
    // 忽略：invoke 时会报「远端服务未就绪」。
  }

  // 2) 等待远端服务就绪：优先依赖注入（服务一到即回调），不可用时退到有上限的短轮询。
  try {
    ctx.inject(['remote.volcengineProvider'], (scope) => {
      const candidate = scope?.remote?.volcengineProvider ?? scope?.['remote.volcengineProvider'] ?? null;
      if (candidate && typeof candidate.invoke === 'function') runtime.service = candidate;
    });
  } catch {
    // 没有 inject 时走下面的兜底轮询。
  }

  /** 带上限地等到远端服务可用。 */
  const resolveService = async () => {
    if (runtime.disposed) throw new Error('设置页已卸载。');
    if (runtime.service) return runtime.service;
    const direct = lookupService();
    if (direct) {
      runtime.service = direct;
      return direct;
    }
    const deadline = Date.now() + SERVICE_DEADLINE_MS;
    while (Date.now() < deadline) {
      if (runtime.disposed) throw new Error('设置页已卸载。');
      await new Promise((resolve) => {
        const timer = setTimeout(() => {
          runtime.timers.delete(timer);
          runtime.waiters.delete(waiter);
          resolve();
        }, 200);
        // 卸载时把等待放行，让挂起的调用自己收尾，而不是永远挂着。
        const waiter = { timer, resolve };
        runtime.timers.add(timer);
        runtime.waiters.add(waiter);
      });
      const candidate = lookupService();
      if (candidate) {
        runtime.service = candidate;
        return candidate;
      }
    }
    throw new Error('火山方舟远端服务未就绪，请稍后重试。');
  };

  const checkConnection = request => {
    if ((request.op === 'startLogin' || request.op === 'submitLoginCode') && !canSendAccountCredentials()) throw new LoginConnectionError(LOGIN_CONNECTION_HINT);
    if (request.op === 'saveAccount' && request.secrets && !canSendAccountCredentials()) throw new Error(KEY_CONNECTION_HINT);
  };

  /** 唯一的数据出口：调用远端并把 {ok,value|error} 规整成值或异常。 */
  const invoke = async (request) => {
    checkConnection(request);
    const service = await resolveService();
    // 等待远端就绪时传输可能已改变；发送前复核，不影响读取或取消。
    checkConnection(request);
    const result = await service.invoke(request);
    if (!result || typeof result !== 'object') throw new Error('远端返回了无法识别的响应。');
    if (result.ok) return result.value;
    const error = result.error;
    if (error instanceof Error) throw error;
    if (error && typeof error === 'object' && typeof error.message === 'string') throw new Error(error.message);
    throw new Error(typeof error === 'string' && error ? error : '远端调用失败。');
  };

  const client = { invoke, canSendCredentials: canSendAccountCredentials };

  // 3) 注册设置页分区。
  try {
    ctx.slots.inject('settings.section', () => ctx.slots.register({
      name: 'settings.section',
      id: 'volcengine-provider',
      order: 24,
      label: () => '火山方舟 Provider',
      inject: () => ({ client })
    }, VolcengineProviderSection));
  } catch (error) {
    console.error('[dsh-volcengine-provider] 设置页注册失败:', error);
  }

  applyVolcMediaViews(ctx);

  // 4) 生命周期清理：定时器、远端挂载。
  ctx.effect(() => () => {
    runtime.disposed = true;
    for (const waiter of runtime.waiters) {
      clearTimeout(waiter.timer);
      waiter.resolve();
    }
    runtime.waiters.clear();
    for (const timer of runtime.timers) clearTimeout(timer);
    runtime.timers.clear();
    if (typeof runtime.unmount === 'function') {
      try { runtime.unmount(); } catch { /* 卸载失败不影响其它插件 */ }
    }
    runtime.unmount = null;
  }, 'dsh-volcengine-provider: 清理客户端资源');
}

export const name = 'dsh-volcengine-provider';
export const inject = ['slots', 'remote'];
