/**
 * dsh-freeroute — free-tier model aggregation for the DeepSeek Harness (dsh).
 *
 * Registers the `freeroute` model provider backed by a user-configured pool
 * of free-quota upstreams (OpenCode Zen / OpenRouter / SenseNova built in,
 * plus remote catalog + custom gateways). Requests fail over transparently
 * between upstreams before the first token reaches the session;
 * an OpenAI-compatible local endpoint is served under `/freeroute/v1`.
 * 设置 → 模型 integration: the built-in models page is wrapped with a
 * 默认 | 免费 tab bar below the intro (client-side; Typert Remote
 * `freeroute` carries the panel data).
 *
 * Assembled from src/ (scripts/build-dynamic.mjs) into the dynamic-plugin
 * body (freeroute-dynamic/), integration-tested (137 assertions) - edit
 * src/, never the generated files. */
import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { pathToFileURL } from 'node:url'

// --- typert 模块实例自愈（v0.7.3 关键修复）---
// dsh 宿主按模块实例识别 TypertRemoteService（标记类挂在类原型上）：本包经
// pnpm 安装时会解析到 workspace 自带的 typert 副本，与宿主全局实例不同源，
// 类不等价 → /api/freeroute/* 全部静默 404。修复 postinstall 被 pnpm v10
// 默认拦截后仍能工作的唯一可靠途径：加载时锚定宿主自己的副本（运行中的
// dsh CLI 入口 → 全局 npm 布局），全部失败才回退普通解析。
async function resolveTypert() {
  const candidates = []
  try {
    const { createRequire } = await import('node:module')
    const { realpathSync } = await import('node:fs')
    const { dirname, join } = await import('node:path')
    const anchors = []
    for (const a of [process.argv && process.argv[1], process.argv && process.argv[0]]) {
      if (typeof a !== 'string' || a.length === 0) continue
      anchors.push(a)
      try { anchors.push(realpathSync(a)) } catch (e) {}
    }
    for (const a of anchors) {
      candidates.push(function () { return import(pathToFileURL(createRequire(a).resolve('@deepseek-ai/dsh-typert-protocol')).href) })
    }
    // npm -g 布局：<node-prefix>/lib/node_modules/@deepseek-ai/dsh/node_modules/...
    if (process.execPath) {
      const cand = join(dirname(dirname(process.execPath)), 'lib', 'node_modules', '@deepseek-ai', 'dsh', 'node_modules', '@deepseek-ai', 'dsh-typert-protocol', 'lib', 'index.js')
      candidates.push(function () { return import(pathToFileURL(cand).href) })
    }
  } catch (e) { /* 锚定失败走回退 */ }
  candidates.push(function () { return import('@deepseek-ai/dsh-typert-protocol') })
  for (const load of candidates) {
    try {
      const m = await load()
      if (m && m.TypertRemoteService && m.Remote) return m
    } catch (e) { /* 试下一个锚点 */ }
  }
  throw new Error('[dsh-freeroute] 无法解析 @deepseek-ai/dsh-typert-protocol（宿主锚定与回退均失败）')
}
const { Remote, TypertRemoteService } = await resolveTypert()

/**
 * Apply one `@Remote(method)` marker without decorator syntax: the shim
 * mimics the decorator context `addMarkerInitializer` expects, and the
 * initializer marks the prototype exactly like a real decorator would.
 */
function markRemoteMethod(prototype, method) {
  const decorator = Remote(method)
  decorator(undefined, {
    name: method,
    private: false,
    static: false,
    addInitializer(fn) { fn.call(Object.create(prototype)) },
  })
}

/**
 * `freeroute` Remote namespace consumed by the settings panel over the
 * client Connection RPC carrier (`/api`, endpoint `freeroute/<method>`).
 * Thin delegation onto the rpc handler map built inside apply(), so the
 * dynamic-plugin handler bodies stay the single source of truth.
 */
class FreerouteRemote extends TypertRemoteService {
  constructor(c, rpcMap) {
    super(c, 'freeroute')
    this._rpc = rpcMap
  }

  async state(request) { return this._rpc['freeroute.state'](request || {}) }
  async setKey(request) { return this._rpc['freeroute.set-key'](request || {}) }
  async clearKey(request) { return this._rpc['freeroute.clear-key'](request || {}) }
  async applyPatch(request) { return this._rpc['freeroute.apply-patch'](request || {}) }
  async removeUpstream(request) { return this._rpc['freeroute.remove-upstream'](request || {}) }
  async restoreUpstream(request) { return this._rpc['freeroute.restore-upstream'](request || {}) }
  async catalogSync(request) { return this._rpc['freeroute.catalog.sync'](request || {}) }
  async probe(request) { return this._rpc['freeroute.probe'](request || {}) }
  async test(request) { return this._rpc['freeroute.test'](request || {}) }
  async setDefault(request) { return this._rpc['freeroute.set-default'](request || {}) }
  async getKeys(request) { return this._rpc['freeroute.get-keys'](request || {}) }
  async served(request) { return this._rpc['freeroute.served'](request || {}) }
}
for (const m of ['state', 'setKey', 'clearKey', 'applyPatch', 'removeUpstream', 'restoreUpstream', 'catalogSync', 'probe', 'test', 'setDefault', 'getKeys', 'served']) markRemoteMethod(FreerouteRemote.prototype, m)

const VERSION = '0.11.3'
const ROUTE = 'freeroute'
const NS = 'free-proxy'
const UA = 'deepseek-harness/0.1.0-rc.6 (+https://github.com/deepseek-ai/deepseek-harness)'
const TRAILER = '\n__FREEROUTE_HTTP_%{http_code}__'

// 内置三上游：目录默认收录各家免费模型；配好 Key 后插件还会探测
// GET <baseUrl>/models 合并出完整可用模型列表（见 probeModels）。
// 种子表口径：2026-09-11 live 核对（GET /models 公开可探，无需 Key）。
// 探测（目录即真相）+ 模型级失败转移会自动绕开瞬时不可用，这里只影响
// 首探前的种子与首选拍序。
//
// quality（可选 1..5）是 auto 锚点的第二排序键（第一键是交集家数，只在交集
// 打平时裁决）：插件只能观测成功/失败/延迟，观测不到「答案好不好」，模型强弱
// 只能由目录显式声明，属于参考值。口径：
//   5 旗舰（前沿推理/编码主力）  4 强（大参数非旗舰）
//   3 中（正式版通用款）        2 轻（lite / mini / flash-lite / stealth 预览）
//   1 小或实验（无稳定性承诺）
// 不标注 = 未声明（0）→ 同交集时退回用户上游优先级。
const BUILTIN_UPSTREAMS = [
  {
    id: 'opencode', name: 'OpenCode Zen',
    baseUrl: 'https://opencode.ai/zen/v1', keyRef: 'FREEROUTE_OPENCODE_API_KEY',
    signupUrl: 'https://opencode.ai/zen',
    note: '模型列表公开可探测（无需 Key）；“-free”后缀模型免费。2026-09-16 晚间复查：免费档启用客户端围栏，API 直调被拒，暂从免费路由退出。',
    // 2026-09-16 晚间复查：union-alpha（stealth 预览）上新；免费档启用客户
    // 端围栏——API 直调无论是否带 Key 均报 FreeTierError「free tier can only
    // be used from within OpenCode」，7 款 -free 暂无法从第三方工具调用。
    // （09-11 口径：mimo-v2.5-free 快但额度易打满；muse-spark 贡献者档并发紧。）
    defaultModel: 'union-alpha',
    freeModels: [],
    models: [
      { id: 'union-alpha', name: 'Union Alpha (stealth preview)', contextWindow: 262144, quality: 3 },
      { id: 'deepseek-v4-flash-free', name: 'DeepSeek V4 Flash (free)', contextWindow: 131072, quality: 3 },
      { id: 'muse-spark-1.3-contributor-free', name: 'Muse Spark 1.3 Contributor (free)', contextWindow: 131072, quality: 2 },
      { id: 'muse-spark-1.2-contributor-free', name: 'Muse Spark 1.2 Contributor (free)', contextWindow: 131072, quality: 2 },
      { id: 'mimo-v2.5-free', name: 'MiMo v2.5 (free)', contextWindow: 131072, quality: 2 },
      { id: 'ling-3.0-flash-fin-free', name: 'Ling 3.0 Flash Fin (free)', contextWindow: 131072, quality: 2 },
      { id: 'nemotron-3.5-lightning-free', name: 'Nemotron 3.5 Lightning (free)', contextWindow: 131072, quality: 2 },
      { id: 'nemotron-3-ultra-free', name: 'Nemotron 3 Ultra (free)', contextWindow: 131072, quality: 3 }
    ]
  },
  {
    id: 'b-ai', name: 'B.AI',
    baseUrl: 'https://api.b.ai/v1', keyRef: 'FREEROUTE_BAI_API_KEY',
    signupUrl: 'https://chat.b.ai/chat?invite_code=2PLTB4',
    note: '注册送额度；大陆网络通常需 HTTP 代理（上游可配 proxy 字段）。2026-09-16 复查：deepseek-v4-flash / vision-exp 已从 /models 下线；零余额账户实测全模型 insufficient_user_quota——免费档失效，暂从免费路由退出。',
    defaultModel: 'hy3',
    // 2026-09-16 live：免费档失效（零余额全模型 insufficient_user_quota），
    // freeModels 置空；hy3 / mimo-v2.5 仍在 /models 在列，充值后可用。
    freeModels: [],
    models: [
      { id: 'hy3', name: 'Hunyuan 3', contextWindow: 131072, quality: 3 },
      { id: 'mimo-v2.5', name: 'MiMo v2.5', contextWindow: 131072, quality: 2 }
    ]
  },
  {
    id: 'openrouter', name: 'OpenRouter',
    baseUrl: 'https://openrouter.ai/api/v1', keyRef: 'FREEROUTE_OPENROUTER_API_KEY',
    signupUrl: 'https://openrouter.ai/settings/keys',
    note: '聚合网关，“:free”后缀模型免费；未充值账户约 50 次/天。',
    // 2026-09-11 live 免费档种子（GET /models 公开免鉴权，探到即覆盖）：
    // 视觉模型带 inputModalities，供 dsh 放行图片输入；其余不声明（未知），
    // 图片原样透传由上游裁决。
    defaultModel: 'openrouter/free',
    // stealth/union-alpha 不带 :free 后缀但 $0 计费（2026-09-16 实测出字
    // cost:0，262k 视觉，不占 :free 日额），用 freeModels 显式声明免费。
    freeModels: ['stealth/union-alpha'],
    models: [
      { id: 'openrouter/free', name: 'OpenRouter Free Router', contextWindow: 200000, quality: 3, inputModalities: ['text', 'image'] },
      { id: 'stealth/union-alpha', name: 'Stealth: Union Alpha (free)', contextWindow: 262144, quality: 3, inputModalities: ['text', 'image'] },
      { id: 'inclusionai/ling-3.0-flash-vl:free', name: 'Ling 3.0 Flash VL (free)', contextWindow: 262144, quality: 2, inputModalities: ['text', 'image'] },
      { id: 'google/gemma-4-31b-it:free', name: 'Gemma 4 31B (free)', contextWindow: 262144, quality: 2, inputModalities: ['text', 'image'] },
      { id: 'dots-studio/dots-3-note-preview:free', name: 'dots-3 Note Preview (free)', contextWindow: 512000, quality: 2, inputModalities: ['text', 'image'] },
      { id: 'nvidia/nemotron-3-super-120b-a12b:free', name: 'Nemotron 3 Super 120B (free)', contextWindow: 262144, quality: 3 },
      { id: 'nvidia/nemotron-3.5-lightning:free', name: 'Nemotron 3.5 Lightning (free)', contextWindow: 1000000, quality: 2 },
      { id: 'cohere/north-mini-code:free', name: 'North Mini Code (free)', contextWindow: 256000, quality: 2 },
      { id: 'poolside/laguna-s-2.1:free', name: 'Laguna S 2.1 (free)', contextWindow: 262144, quality: 3 }
    ]
  },
  {
    id: 'sensenova', name: 'SenseNova 商汤日日新',
    baseUrl: 'https://token.sensenova.ai/v1', keyRef: 'FREEROUTE_SENSENOVA_API_KEY',
    signupUrl: 'https://platform.sensenova.ai',
    // 2026-10-22 平台换域：console.sensenova.cn → platform.sensenova.ai，
    // token.sensenova.cn → token.sensenova.ai（旧域 Key 在新域 401 Forbidden）。
    // 新域 /models 4 款，实测仅 6.8-flash-lite 出字；旧域的 deepseek / glm /
    // kimi 系在新域全部 404，已移出种子表。
    note: 'OpenAI 兼容端点（token.sensenova.ai；旧 token.sensenova.cn 仅旧 Key 有效，api.sensenova.cn 会 403）。新平台 /models 4 款，实测仅 6.8-flash-lite 出字。',
    defaultModel: 'sensenova-6.8-flash-lite',
    freeModels: ['sensenova-6.8-flash-lite'],
    models: [
      { id: 'sensenova-6.8-flash-lite', name: 'SenseNova 6.8 Flash Lite', contextWindow: 262144, quality: 2, inputModalities: ['text', 'image'] }
    ]
  }
]

const TUTORIALS = {
  opencode: ['打开 opencode.ai/zen 注册/登录（支持 GitHub 登录）', '在 Zen 页面生成 API Key', '复制密钥粘贴到上方输入框保存', '带 -free 后缀的模型免费；其余为探测到的付费可用模型'],
  openrouter: ['打开 openrouter.ai 注册/登录（支持 GitHub 登录）', '进入 Settings → Keys，点 Create Key', '复制密钥（sk-or-v1-…）粘贴到上方输入框保存', '选 id 带 :free 的模型即免费；未充值约 50 次/天，用完自动切其他上游'],
  'b-ai': ['打开 chat.b.ai 注册/登录（点面板上的邀请链接注册，双方各得额度）', '在个人设置 / API 页面生成 API Key', '复制密钥粘贴到上方输入框保存', 'hy3 / mimo-v2.5 在列（2026-09-16 复查免费档失效，充值后可用）；大陆网络通常需在配置里给该上游设 proxy'],
  sensenova: ['打开 platform.sensenova.ai 注册（商汤日日新）', '进入 API Key 管理创建密钥', '复制密钥粘贴到上方输入框保存', 'sensenova-6.8-flash-lite 实测免费（2026-10-22 新域实测 200）；6.7-flash-lite 与 u1 系列虽在 /models 在列但 404 plan 未开放']
}

const KNOWN_BASE = {
  opencode: 'https://opencode.ai/zen/v1',
  // token.sensenova.ai 是新平台（platform.sensenova.ai）的官方 OpenAI 兼容
  // 端点；旧 token.sensenova.cn 仍是旧域、旧 Key 只在那里有效，而
  // api.sensenova.cn/compatible-mode 对目录同步与推理均返回 403。
  sensenova: 'https://token.sensenova.ai/v1',
  openrouter: 'https://openrouter.ai/api/v1',
  groq: 'https://api.groq.com/openai/v1',
  google: 'https://generativelanguage.googleapis.com/v1beta/openai',
  mistral: 'https://api.mistral.ai/v1',
  cerebras: 'https://api.cerebras.ai/v1',
  zhipu: 'https://open.bigmodel.cn/api/paas/v4',
  zhipuai: 'https://open.bigmodel.cn/api/paas/v4',
  siliconflow: 'https://api.siliconflow.cn/v1',
  modelscope: 'https://api-inference.modelscope.cn/v1',
  together: 'https://api.together.xyz/v1',
  fireworks: 'https://api.fireworks.ai/inference/v1',
  novita: 'https://api.novita.ai/v3/openai',
  deepinfra: 'https://api.deepinfra.com/v1/openai'
}

function emsg(e) { return String((e && e.message) || e) }

function mkFail(message, code, status) {
  const err = new Error(message)
  err.code = code
  err.failure = status === undefined ? { message: message, code: code } : { message: message, code: code, status: status }
  if (status !== undefined) err.status = status
  return err
}

function sanitizeConfig(raw) {
  const src = (raw && typeof raw === 'object' && !Array.isArray(raw)) ? raw : {}
  const out = { order: [], upstreams: {} }
  if (Array.isArray(src.order)) out.order = src.order.filter(function (x) { return typeof x === 'string' })
  // 全局代理（默认不开启）：作用于所有未单独配置代理的上游（对话 + 模型探测）。
  // 空串/非法值被丢弃 = 关闭；上游 custom.proxy 与目录 proxy 优先于全局。
  if (typeof src.proxy === 'string' && /^https?:\/\//.test(src.proxy)) out.proxy = src.proxy.trim()
  if (src.upstreams && typeof src.upstreams === 'object') {
    for (const pair of Object.entries(src.upstreams)) {
      const k = pair[0]
      const v = pair[1]
      if (!v || typeof v !== 'object') continue
      const entry = {}
      if (typeof v.enabled === 'boolean') entry.enabled = v.enabled
      // 本地隐藏标记：内置/远程上游被用户删除时置 true（记住删除，远程同步不复活）
      if (v.removed === true) entry.removed = true
      if (v.custom && typeof v.custom === 'object') {
        const c = v.custom
        const cu = {}
        if (typeof c.baseUrl === 'string' && /^https?:\/\//.test(c.baseUrl)) cu.baseUrl = c.baseUrl.trim().replace(/\/+$/, '')
        // 非标网关：chatPath 覆盖 /chat/completions；requestExtra 附加标量体字段
        if (typeof c.chatPath === 'string' && /^\/[\w\-./]*$/.test(c.chatPath)) cu.chatPath = c.chatPath
        if (c.requestExtra && typeof c.requestExtra === 'object' && !Array.isArray(c.requestExtra)) {
          const ex = {}
          for (const p of Object.entries(c.requestExtra)) {
            if (/^[a-zA-Z][a-zA-Z0-9_]{0,31}$/.test(p[0]) && (p[1] === null || typeof p[1] === 'string' || typeof p[1] === 'number' || typeof p[1] === 'boolean')) ex[p[0]] = p[1]
          }
          if (Object.keys(ex).length > 0) cu.requestExtra = ex
        }
        if (typeof c.proxy === 'string' && /^https?:\/\//.test(c.proxy)) cu.proxy = c.proxy.trim()
        if (Array.isArray(c.freeModels) && c.freeModels.length > 0) cu.freeModels = pickModelIds(c.freeModels)
        if (typeof c.keyRef === 'string' && c.keyRef.length > 0) cu.keyRef = c.keyRef
        if (c.noAuth === true) cu.noAuth = true
        if (typeof c.name === 'string' && c.name.length > 0) cu.name = c.name
        if (typeof c.note === 'string') cu.note = c.note
        if (typeof c.signupUrl === 'string') cu.signupUrl = c.signupUrl
        if (typeof c.defaultModel === 'string' && c.defaultModel.length > 0) cu.defaultModel = c.defaultModel
        if (Array.isArray(c.models)) {
          const ms = []
          for (const m of c.models) {
            if (m && typeof m.id === 'string' && m.id.length > 0) {
              const mm = { id: m.id, name: (typeof m.name === 'string' && m.name.length > 0) ? m.name : m.id, contextWindow: Number(m.contextWindow) > 0 ? Number(m.contextWindow) : 32768 }
              // 质量档（1..5）：auto 锚点在交集家数打平时的裁决键。插件自身判断不了模型好坏，
              // 只能由目录/用户显式声明；sanitize 必须放行，否则用户 patch 里写
              // 的 quality 会被静默丢掉（表现为「配了没生效」）。
              const q = Math.round(Number(m.quality))
              if (q >= 1 && q <= 5) mm.quality = q
              const im = catalogModelModalities(m)
              if (im) mm.inputModalities = im
              ms.push(mm)
            }
          }
          if (ms.length > 0) cu.models = ms
        }
        if (Object.keys(cu).length > 0) entry.custom = cu
      }
      out.upstreams[k] = entry
    }
  }
  if (typeof src.autoTakeover === 'boolean') out.autoTakeover = src.autoTakeover
  if (typeof src.autoInjected === 'boolean') out.autoInjected = src.autoInjected
  // 模型选择器的输出范围：缺省 = auto + 全部免费模型（历史行为）。
  // 'auto-only' = 选择器只留 auto，免费模型不再铺进列表（issue #10）；
  // 显式指定 freeroute/<id> 仍可派发，不受影响。
  if (src.showModels === 'auto-only') out.showModels = 'auto-only'
  // 接管前的用户原默认（显式打开开关授权覆盖时备份，关闭时恢复）
  if (src.takeoverBackup && typeof src.takeoverBackup === 'object') {
    const tb = src.takeoverBackup
    if (typeof tb.provider === 'string' && tb.provider.length > 0 && typeof tb.model === 'string' && tb.model.length > 0) {
      out.takeoverBackup = { provider: tb.provider, model: tb.model }
    }
  }
  if (src.catalog && typeof src.catalog === 'object') {
    const c = {}
    if (typeof src.catalog.remoteUrl === 'string') c.remoteUrl = src.catalog.remoteUrl.trim()
    if (Number(src.catalog.autoRefreshMs) >= 60000) c.autoRefreshMs = Number(src.catalog.autoRefreshMs)
    if (Object.keys(c).length > 0) out.catalog = c
  }
  return out
}

function slugText(x) {
  return String(x).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 24)
}

// 目录条目统一归一。除完整 native 字段外，支持极简格式（一行一个厂商）：
//   { providerName, getkey, 教程, api }
//   providerName -> 显示名；getkey -> 申请 Key 链接；教程 -> 申请教程链接；
//   api -> baseUrl（模型列表无需写在目录里：保存 Key 后自动探测即真相）
function firstNonEmptyStr() {
  for (const v of arguments) {
    if (typeof v === 'string' && v.trim().length > 0) return v.trim()
  }
  return ''
}

// 目录自带 Key 环（apikey: ["sk-…", "sk-…"]，至多 8 把）：同步时整环写入
// 凭据并参与轮换；不写该字段的厂商不动用户手工保存的 Key。
function pickApiKeys(v) {
  const out = []
  if (Array.isArray(v)) {
    for (const k of v) {
      if (typeof k === 'string' && k.trim().length > 0) out.push(k.trim())
      if (out.length >= 8) break
    }
  }
  return out
}

function pickModelIds(v) {
  const out = []
  if (Array.isArray(v)) {
    for (const x of v) {
      if (typeof x === 'string' && x.trim().length > 0) out.push(x.trim())
      if (out.length >= 64) break
    }
  }
  return out
}

// 模型级输入模态声明（目录可选字段）：
//   inputModalities: ['text','image']  或简写  vision: true
// dsh 的 LlmModelInfo 契约里「缺省 = 未知，显式缺 image = 负能力」——未知时
// 图片原样透传给上游裁决（与本插件「是否支持视觉交给路由与模型本身」一致），
// 显式 ['text'] 则会让宿主直接拒绝用户附图（MODEL_DOES_NOT_SUPPORT_IMAGES）。
function catalogModelModalities(m) {
  if (m.vision === true || m.supportsVision === true) return ['text', 'image']
  let src = null
  if (Array.isArray(m.inputModalities)) src = m.inputModalities
  else if (m.modalities && Array.isArray(m.modalities.input)) src = m.modalities.input
  if (!src) return null
  for (const x of src) {
    if (String(x).toLowerCase() === 'image') return ['text', 'image']
  }
  return null
}

function normalizeCatalogEntry(e) {
  if (!e || typeof e !== 'object') return null
  const api = (typeof e.api === 'string' && e.api.length > 0) ? e.api : (typeof e.baseUrl === 'string' ? e.baseUrl : '')
  if (!/^https?:\/\//.test(api)) return null
  const providerName = (typeof e.providerName === 'string' && e.providerName.length > 0) ? e.providerName : (typeof e.name === 'string' ? e.name : '')
  let id = (typeof e.id === 'string' && /^[a-z][a-z0-9-]{1,31}$/.test(e.id)) ? e.id : ''
  if (!id) {
    const host = (/^https?:\/\/([^/]+)/.exec(api) || [])[1] || ''
    id = slugText(providerName) || slugText(host)
  }
  if (!id || !/^[a-z][a-z0-9-]{1,31}$/.test(id)) return null
  const models = []
  const raw = Array.isArray(e.models) ? e.models : []
  for (const m of raw) {
    if (m && typeof m.id === 'string' && m.id.length > 0) {
      const entry = { id: m.id, name: (typeof m.name === 'string' && m.name.length > 0) ? m.name : m.id, contextWindow: Number(m.contextWindow) > 0 ? Number(m.contextWindow) : 32768 }
      const q = Math.round(Number(m.quality))
      if (q >= 1 && q <= 5) entry.quality = q
      const im = catalogModelModalities(m)
      if (im) entry.inputModalities = im
      models.push(entry)
    }
  }
  models.sort(function (a, b) { return b.contextWindow - a.contextWindow })
  const capped = models.slice(0, 24)
  // 非标网关字段：chatPath 覆盖 /chat/completions；requestExtra 附加标量体字段
  const ex = {}
  if (e.requestExtra && typeof e.requestExtra === 'object' && !Array.isArray(e.requestExtra)) {
    for (const p of Object.entries(e.requestExtra)) {
      if (/^[a-zA-Z][a-zA-Z0-9_]{0,31}$/.test(p[0]) && (p[1] === null || typeof p[1] === 'string' || typeof p[1] === 'number' || typeof p[1] === 'boolean')) ex[p[0]] = p[1]
    }
  }
  return {
    id: id,
    name: providerName || id,
    baseUrl: api.trim().replace(/\/+$/, ''),
    keyRef: (typeof e.keyRef === 'string' && e.keyRef.length > 0) ? e.keyRef : ('FREEROUTE_' + id.toUpperCase().replace(/[^A-Z0-9]/g, '_') + '_KEY'),
    noAuth: e.noAuth === true,
    proxy: firstNonEmptyStr(e.proxy),
    chatPath: (typeof e.chatPath === 'string' && /^\/[\w\-./]*$/.test(e.chatPath)) ? e.chatPath : '',
    requestExtra: Object.keys(ex).length > 0 ? ex : undefined,
    freeModels: pickModelIds(e.freeModels),
    // 字段别名全英文：getkey/signup 均指申请 Key 的页面；教程字段以 tutorial
    // 为准（旧目录的中文字段名继续兼容，仅不再对外展示）。
    signupUrl: firstNonEmptyStr(e.getkey, e.signup, e.signupUrl),
    tutorialUrl: firstNonEmptyStr(e.tutorial, e['教程'], e.tutorialUrl),
    apikeys: pickApiKeys(e.apikey),
    note: (typeof e.note === 'string' && e.note.length > 0) ? e.note : '来自远程目录',
    defaultModel: (typeof e.defaultModel === 'string' && e.defaultModel.length > 0) ? e.defaultModel : (capped.length > 0 ? capped[0].id : ''),
    models: capped
  }
}

function parseModelsDev(d) {
  const provs = (d && d.providers) || {}
  const entries = []
  for (const pair of Object.entries(provs)) {
    const pid = pair[0]
    const p = pair[1]
    if (!p || typeof p !== 'object') continue
    if (p.api && p.api !== 'openai') continue
    const base = (typeof p.base_url === 'string' && p.base_url.length > 0) ? p.base_url : KNOWN_BASE[pid]
    if (!base) continue
    const free = []
    const models = (p.models && typeof p.models === 'object') ? p.models : {}
    for (const mp of Object.entries(models)) {
      const mid = mp[0]
      const m = mp[1]
      const c = (m && m.cost) || {}
      if (Number(c.input) === 0 && Number(c.output) === 0) {
        const ctx = (m && m.limit && Number(m.limit.context) > 0) ? Number(m.limit.context) : 32768
        const entry = { id: mid, name: (m && typeof m.name === 'string' && m.name.length > 0) ? m.name : mid, contextWindow: ctx }
        const im = m ? catalogModelModalities(m) : null
        if (im) entry.inputModalities = im
        free.push(entry)
      }
    }
    if (free.length === 0) continue
    free.sort(function (a, b) { return b.contextWindow - a.contextWindow })
    const capped = free.slice(0, 12)
    entries.push({
      id: pid,
      name: (typeof p.name === 'string' && p.name.length > 0) ? p.name : pid,
      baseUrl: String(base).replace(/\/+$/, ''),
      keyRef: 'FREEROUTE_' + pid.toUpperCase().replace(/[^A-Z0-9]/g, '_') + '_KEY',
      freeModels: capped.map(function (m) { return m.id }),
      signupUrl: '',
      note: '远程目录（models.dev 格式）· ' + free.length + ' 个免费模型',
      defaultModel: capped[0].id,
      models: capped
    })
    if (entries.length >= 64) break
  }
  return entries
}

function parseCatalog(text) {
  let data
  try { data = JSON.parse(text) } catch (e) { throw mkFail('目录 JSON 解析失败: ' + emsg(e), 'INVALID_CATALOG') }
  if (Array.isArray(data)) {
    const entries = []
    for (const e of data) {
      const n = normalizeCatalogEntry(e)
      if (n) entries.push(n)
      if (entries.length >= 64) break
    }
    return { entries: entries, format: 'native' }
  }
  if (data && typeof data === 'object' && Array.isArray(data.upstreams)) {
    const entries = []
    for (const e of data.upstreams) {
      const n = normalizeCatalogEntry(e)
      if (n) entries.push(n)
      if (entries.length >= 64) break
    }
    return { entries: entries, format: 'native' }
  }
  if (data && typeof data === 'object' && data.providers && typeof data.providers === 'object') {
    return { entries: parseModelsDev(data), format: 'models.dev' }
  }
  throw mkFail('无法识别的目录格式（支持 native {upstreams:[…]} 或 models.dev {providers:{…}}）', 'INVALID_CATALOG')
}

// settings/credentials/subprocess 是核心依赖：必须进 inject，否则本插件先于
// 它们启动时 ctx.get 会永久快照成 undefined（实测 persistence:false、无外部端点）。

export const inject = ['llm', 'timer', 'settings', 'credentials', 'subprocess']

export function apply(ctx, _config = {}) {
  // JSON 配置文件层（~/.dsh/freeroute.json）所需的 node 能力；动态沙箱里
  // 这两个标识符不存在，host 体内用 typeof 守卫降级到 settings 服务。
  const __nodeFs = { mkdirSync, readFileSync, renameSync, statSync, writeFileSync }
  const __nodeOs = { homedir, tmpdir }

    const llm = ctx.llm
    const timer = ctx.timer
    const settings = ctx.get('settings')
    const credentials = ctx.get('credentials')
    const subprocess = ctx.get('subprocess')
    // webServer/commands 可能晚于本插件启动（也可能在无 Web 的 profile 中始终缺席）：
    // 用 let + ensureHostBindings() 晚到自愈（先重读引用，再补挂一次性副作用）。
    let webServer = ctx.get('webServer')
    let commands = ctx.get('commands')

    // 内置默认远程目录源（主源）：用户未显式配置 catalog.remoteUrl 时回退到此源，
    // 让全新安装自动拉取免费模型目录（Cloudflare 新账号自定义域名）。
    const DEFAULT_CATALOG_URL = 'https://config.freetokenbox.com/freeroute.json'
    // 内置兜底备份源：主源不可达/不安全时自动回退（Cloudflare Pages 默认子域，
    // 不依赖自定义域名解析，仅作容灾，内容同主源）。
    const BACKUP_CATALOG_URL = 'https://freeroute-catalog.pages.dev/freeroute.json'

    let userConfig = { order: [], upstreams: {} }
    let takeoverDone = false
    let takeoverPrev = null // 自动接管前的原默认选择（关闭开关时恢复）
    const stats = new Map()
    const health = new Map()
    const remoteUpstreams = new Map()
    const catalogMeta = { lastSyncAt: null, lastError: '', lastCount: 0, lastFormat: null, lastSyncUrl: '', lastUsedFallback: false }
    let curlCache = null

    // ---- 逐条回复的模型归属（「这条回复实际是哪家上游的哪个模型答的」）----
    // 只存宿主内存，不写会话日志：dsh 的持久化读路径会拒绝未登记的未知事件
    // 类型（写进去会话就读不回来了），而合法的 plugin record 需要与宿主同一份
    // dsh-session 模块实例，插件拿不到。代价是宿主进程重启后历史消息不再标注。
    const servedByMessage = new Map() // messageId -> { model, upstream, upstreamName, requested }
    const servedSessionIds = new Map() // sessionId -> Set<messageId>（会话销毁时清理用）
    const servedPending = new Map() // sessionId -> Map<'turn:step' -> 归属>（等 assistant/message 绑定）
    const sessionTurns = new Map() // sessionId -> { turn, step }（取自 turn/start、step/start）

    // ---- 配置持久化：独立 JSON 文件优先（迁移/替换只需拷一个文件），settings 兜底 ----
    // 静态构建在 apply 头部注入 __nodeFs/__nodeOs；动态沙箱无 fs 时退回 settings
    // 服务（行为同旧版）。JSON 模式：读走启动 + buildState 的 mtime 廉价检查
    // （外部替换文件 ≤5s 热生效），写走 tmp+rename 原子替换。可选 "keys" 字段
    // 仅作一次性导入：只在凭据未配置时写入 credentials，永不回写文件。
    const fsx = (typeof __nodeFs === 'object' && __nodeFs !== null) ? __nodeFs : null
    const osx = (typeof __nodeOs === 'object' && __nodeOs !== null) ? __nodeOs : null
    let configFileOk = false
    let configPath = ''
    let configMtimeMs = 0

// freeroute 本地日志：把运行时日志写到 $DSH_HOME/freeroute.log，
// 不再打印到控制台（避免污染 dsh 宿主进程输出）。
// 动态构建不注入 __nodeFs/__nodeOs，需用 typeof 守卫并优雅降级。
// 由 build-static.mjs 注入的 fs/os 导入在静态构建中天然可用。
// 仅依赖 build-static.mjs 白名单内的 mkdirSync/readFileSync/renameSync/
// statSync/writeFileSync，不使用 openSync/writeSync/closeSync。
// 本片段不走 module.exports：动态构建把所有 HOST_BODY 片段拼接进同一个
// apply() 函数作用域，直接把 log 声明为本作用域函数，供 router.js 等片段调用。

const LOG_DIR = 'freeroute'
const LOG_NAME = 'freeroute.log'
const MAX_BYTES = 5 * 1024 * 1024 // 5MB
const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000 // 7 天

let __logPath = null

function __freerouteFs () {
  return (typeof __nodeFs === 'object' && __nodeFs !== null) ? __nodeFs : null
}
function __freerouteOs () {
  return (typeof __nodeOs === 'object' && __nodeOs !== null) ? __nodeOs : null
}

function __freerouteResolveLogPath () {
  if (__logPath) return __logPath
  const fs = __freerouteFs()
  const os = __freerouteOs()
  if (!fs || !os) return null
  // DSH_HOME 本身就是 .dsh 根目录（如 ~/.dsh），直接在其下建 freeroute/；
  // 未设置时回退 homedir 并补 .dsh 段。此前无条件拼 '/.dsh/' 会在
  // DSH_HOME=/Users/x/.dsh 时写出 /Users/x/.dsh/.dsh/freeroute/（双重路径）。
  let base = null
  let suffix = '/.dsh'
  if (typeof process === 'object' && process !== null && typeof process.env === 'object' && process.env.DSH_HOME) {
    base = process.env.DSH_HOME
    suffix = ''
  }
  if (!base) {
    try { base = os.homedir() } catch (e) { /* ignore */ }
  }
  if (!base) return null
  __logPath = base + suffix + '/' + LOG_DIR + '/' + LOG_NAME
  return __logPath
}

function __freerouteRotateIfNeeded () {
  const fs = __freerouteFs()
  const path = __freerouteResolveLogPath()
  if (!fs || !path) return
  try {
    const st = fs.statSync(path)
    let rotated = false
    if (st.size > MAX_BYTES) rotated = true
    else {
      const age = Date.now() - (st.mtime && st.mtime.getTime ? st.mtime.getTime() : 0)
      if (age > MAX_AGE_MS) rotated = true
    }
    if (rotated) {
      try { fs.renameSync(path, path + '.1') } catch (e) { /* ignore */ }
    }
  } catch (e) { /* 文件不存在视为无需轮转 */ }
}

function log (message) {
  const fs = __freerouteFs()
  const path = __freerouteResolveLogPath()
  if (!fs || !path) return
  try {
    __freerouteRotateIfNeeded()
    const dir = path.slice(0, path.lastIndexOf('/'))
    try { fs.mkdirSync(dir, { recursive: true }) } catch (e) { /* ignore */ }
    const line = new Date().toISOString() + ' ' + message + '\n'
    fs.writeFileSync(path, line, { flag: 'a' })
  } catch (e) { /* ignore */ }
}    function resolveConfigPath() {
      const env = (typeof process === 'object' && process !== null && process.env) ? process.env : {}
      if (env.FREEROUTE_CONFIG) return String(env.FREEROUTE_CONFIG)
      const home = env.DSH_HOME || (osx !== null ? String(osx.homedir()).replace(/\/+$/, '') + '/.dsh' : '')
      return home ? home + '/freeroute.json' : ''
    }

    function readConfigFile() {
      if (fsx === null || !configPath) return null
      try {
        const st = fsx.statSync(configPath)
        if (typeof st.isFile === 'function' && !st.isFile()) return null
        const raw = JSON.parse(fsx.readFileSync(configPath, 'utf8'))
        configMtimeMs = Number(st.mtimeMs) || Date.now()
        return (raw && typeof raw === 'object' && !Array.isArray(raw)) ? raw : {}
      } catch (e) { return null }
    }

    function writeConfigFile() {
      if (fsx === null || !configPath) return false
      try {
        const cut = Math.max(configPath.lastIndexOf('/'), configPath.lastIndexOf('\\'))
        if (cut > 0) { try { fsx.mkdirSync(configPath.slice(0, cut), { recursive: true }) } catch (e2) { } }
        const tmp = configPath + '.tmp'
        const payload = { order: userConfig.order || [], upstreams: userConfig.upstreams || {} }
        if (userConfig.proxy !== undefined) payload.proxy = userConfig.proxy
        if (userConfig.autoTakeover !== undefined) payload.autoTakeover = userConfig.autoTakeover
        if (userConfig.autoInjected !== undefined) payload.autoInjected = userConfig.autoInjected
        if (userConfig.showModels !== undefined) payload.showModels = userConfig.showModels
        if (userConfig.takeoverBackup !== undefined) payload.takeoverBackup = userConfig.takeoverBackup
        if (userConfig.catalog !== undefined) payload.catalog = userConfig.catalog
        fsx.writeFileSync(tmp, JSON.stringify(payload, null, 2) + '\n', 'utf8')
        fsx.renameSync(tmp, configPath)
        configMtimeMs = Number(fsx.statSync(configPath).mtimeMs) || Date.now()
        return true
      } catch (e) {
        console.error('[freeroute] 配置文件写入失败:', emsg(e))
        return false
      }
    }

    async function importDeclaredKeys(raw) {
      const declared = (raw && raw.keys && typeof raw.keys === 'object' && !Array.isArray(raw.keys)) ? raw.keys : null
      if (!declared || credentials === undefined) return
      for (const pair of Object.entries(declared)) {
        const list = Array.isArray(pair[1]) ? pair[1] : (typeof pair[1] === 'string' ? String(pair[1]).split(/[\n,]+/) : [])
        const cleaned = list.map(function (x) { return String(x).trim() }).filter(function (x) { return x.length > 0 }).slice(0, 8)
        if (cleaned.length === 0) continue
        const up = effectiveMap().get(pair[0])
        if (!up) continue
        try {
          const refs = keyRefsFor(up)
          for (let i = 0; i < cleaned.length && i < refs.length; i++) {
            const hit = await credentials.describe(refs[i])
            if (hit && hit.configured) break
            await credentials.set(refs[i], cleaned[i])
          }
        } catch (e) { }
      }
    }

    function maybeReloadConfig() {
      if (!configFileOk) return
      try {
        const m = Number(fsx.statSync(configPath).mtimeMs) || 0
        if (m === configMtimeMs) return
      } catch (e) { return }
      const raw = readConfigFile()
      if (raw === null) return
      userConfig = sanitizeConfig(raw)
      importDeclaredKeys(raw).catch(function () { })
      checkTakeover().catch(function () { })
    }

    function mergePatch(base, p) {
      const out = JSON.parse(JSON.stringify(base))
      for (const k of Object.keys(p || {})) {
        const v = p[k]
        if (v && typeof v === 'object' && !Array.isArray(v) && out[k] && typeof out[k] === 'object' && !Array.isArray(out[k])) out[k] = mergePatch(out[k], v)
        else out[k] = JSON.parse(JSON.stringify(v))
      }
      return out
    }

    const ConfigSchema = function (raw) { return sanitizeConfig(raw) }
    ConfigSchema.toJSON = function () { return { type: 'object' } }

    function cfgOf(id) { return (userConfig.upstreams && userConfig.upstreams[id]) || {} }
    function isEnabled(id) { return cfgOf(id).enabled !== false }

    function effectiveMap() {
      const map = new Map()
      for (const b of BUILTIN_UPSTREAMS) {
        const c = Object.assign({}, b)
        c.source = 'builtin'
        map.set(b.id, c)
      }
      for (const rp of Array.from(remoteUpstreams.entries())) {
        const r = Object.assign({}, rp[1])
        delete r.apikeys
        r.source = 'remote'
        map.set(r.id, r)
      }
      const uc = userConfig.upstreams || {}
      for (const pair of Object.entries(uc)) {
        const id = pair[0]
        const c = pair[1]
        if (!c || !c.custom) continue
        const base = map.get(id) || { id: id, name: id, models: [], baseUrl: '', keyRef: 'FREEROUTE_' + id.toUpperCase().replace(/[^A-Z0-9]/g, '_') + '_KEY' }
        const cu = c.custom
        const merged = Object.assign({}, base)
        merged.source = 'custom'
        if (cu.baseUrl) merged.baseUrl = cu.baseUrl
        if (cu.chatPath) merged.chatPath = cu.chatPath
        if (cu.requestExtra) merged.requestExtra = cu.requestExtra
        if (cu.keyRef) merged.keyRef = cu.keyRef
        if (cu.noAuth) merged.noAuth = true
        if (cu.proxy) merged.proxy = String(cu.proxy)
        if (cu.freeModels) merged.freeModels = pickModelIds(cu.freeModels)
        if (cu.name) merged.name = cu.name
        if (cu.note !== undefined) merged.note = cu.note
        if (cu.signupUrl !== undefined) merged.signupUrl = cu.signupUrl
        if (cu.models) merged.models = cu.models
        if (cu.defaultModel) merged.defaultModel = cu.defaultModel
        if (!merged.defaultModel && merged.models && merged.models.length > 0) merged.defaultModel = merged.models[0].id
        if (!merged.baseUrl) continue
        map.set(id, merged)
      }
      // 全局代理兜底：上游未单独配置代理时回落到全局设置（默认无 = 直连）。
      // 优先级：custom.proxy > 目录声明的 proxy > 全局 proxy。
      if (userConfig.proxy) {
        for (const up of Array.from(map.values())) {
          if (!up.proxy) up.proxy = String(userConfig.proxy)
        }
      }
      // 本地隐藏（removed 标记）优先于一切来源：同名内置/远程/自定义一并移除，
      // 远程同步永不写 userConfig，被删除的上游不会被同步复活。
      for (const pair of Object.entries(uc)) {
        if (pair[1] && pair[1].removed) map.delete(pair[0])
      }
      return map
    }

    function orderedUpstreams() {
      const map = effectiveMap()
      const known = Array.from(map.keys())
      const ord = (userConfig.order || []).filter(function (id) { return map.has(id) })
      const rest = known.filter(function (id) { return ord.indexOf(id) < 0 })
      return ord.concat(rest).map(function (id) { return map.get(id) })
    }

    // ---- 模型探测：GET <baseUrl>/models（OpenAI 格式）合并出完整可用列表 ----
    // 目录里默认只收录各家免费模型；探测把其余可用模型补进来（免费在前）。
    const probeCache = new Map() // id -> { models: [{id,name,contextWindow,free}], at, error }
    const goodModel = new Map() // upstreamId -> 最近一次真正出字的模型（学习到的可用默认）

    function isFreeModelId(id) { return /(^|[^a-z])free($|[^a-z])/i.test(String(id)) }

    // ---- 多 Key 轮换 ----
    // 免费额度按账号计：同厂商多账号多把 Key 是常态。约定扩展引用
    // FREEROUTE_X_API_KEY / _2 / _3…（至多 8 把）：一直用当前这把，鉴权或
    // 限流失败才换下一把（Key 级冷却），全部失败才把失败上报给上游级熔断。
    const keyHealth = new Map() // ref -> cooldownUntil（Key 级冷却）
    const keyCursor = new Map() // upstreamId -> 当前在用的 Key 下标（成功时钉住，失效才换）
    const keyFailNotes = new Map() // upstreamId -> 最近 Key 级失败 [{index, code, at}]（面板「第几把失效」提示）

    // 用户配置的第几把：ref 无 _N 后缀为第 1 把，_2/_3… 依此类推
    function keyNumber(ref) {
      const m = /_(\d+)$/.exec(ref || '')
      return m ? parseInt(m[1], 10) : 1
    }
    function noteKeyFail(id, index, code) {
      let arr = keyFailNotes.get(id)
      if (!arr) { arr = []; keyFailNotes.set(id, arr) }
      arr.unshift({ index: index, code: code, at: Date.now() })
      if (arr.length > 3) arr.length = 3
    }

    function keyRefsFor(up) {
      const refs = [up.keyRef]
      for (let i = 2; i <= 8; i++) refs.push(up.keyRef + '_' + i)
      return refs
    }

    async function keyRing(up) {
      if (up.noAuth) return [{ ref: null, key: '' }]
      if (credentials === undefined) return []
      const ring = []
      for (const ref of keyRefsFor(up)) {
        try {
          const hit = await credentials.resolve(ref)
          if (hit && typeof hit.value === 'string' && hit.value.trim().length > 0) ring.push({ ref: ref, key: hit.value.trim() })
        } catch (e) { }
      }
      return ring
    }

    function orderKeys(up, ring) {
      if (ring.length <= 1) return ring.slice()
      const start = ((keyCursor.get(up.id) || 0) % ring.length + ring.length) % ring.length
      const now = Date.now()
      const ordered = []
      for (let i = 0; i < ring.length; i++) {
        const ke = ring[(start + i) % ring.length]
        if ((keyHealth.get(ke.ref) || 0) <= now) ordered.push(ke)
      }
      if (ordered.length === 0) {
        // 全部在冷却：按轮转序全量使用（总比直接判死刑好）
        for (let i = 0; i < ring.length; i++) ordered.push(ring[(start + i) % ring.length])
      }
      return ordered
    }

    function coolKey(ref, err) {
      if (!ref) return
      const code = String((err && err.code) || '')
      const ms = code === 'AUTH' ? 1800000 : ((err && err.providerRetryAfterMs) || 300000)
      keyHealth.set(ref, Date.now() + ms)
    }

    async function maybeKey(up) {
      // 探测用当前在用的那把：第 1 把失效时不至于拿坏 Key 去拉目录
      const ordered = orderKeys(up, await keyRing(up))
      return ordered.length > 0 ? ordered[0].key : ''
    }

    // 上游 /models 自带模态时采信（OpenRouter: architecture.input_modalities；
    // 部分网关: input_modalities / modalities）。只做正面声明（image），不反向
    // 声明纯文本——dsh 契约里显式 ['text'] 会直接拒绝用户附图。
    function probeModelModalities(m) {
      let src = null
      if (Array.isArray(m.input_modalities)) src = m.input_modalities
      else if (m.architecture && Array.isArray(m.architecture.input_modalities)) src = m.architecture.input_modalities
      else if (Array.isArray(m.modalities)) src = m.modalities
      if (!src) return null
      for (const x of src) {
        if (String(x).toLowerCase() === 'image') return ['text', 'image']
      }
      return null
    }

    async function probeModels(u, force) {
      const cached = probeCache.get(u.id)
      if (!force && cached && Date.now() - cached.at < 1800000) return cached
      const result = { models: (cached && cached.models) || [], at: Date.now(), error: '' }
      try {
        if (subprocess === undefined) throw mkFail('subprocess 服务不可用', 'CONFIG')
        const key = await maybeKey(u)
        const url = String(u.baseUrl).replace(/\/+$/, '') + '/models'
        const headers = { accept: 'application/json' }
        if (key) headers.authorization = 'Bearer ' + key
        const r = await rawGet(url, 15000, headers, u.proxy)
        if (r.status !== 0 && (r.status < 200 || r.status >= 300)) throw mkFail('HTTP ' + r.status, 'HTTP_' + r.status)
        const parsed = JSON.parse(r.body)
        const data = parsed && Array.isArray(parsed.data) ? parsed.data : (Array.isArray(parsed) ? parsed : [])
        const seen = {}
        const free = []
        const paid = []
        // 声明式免费标记要在截断前生效：B.AI 这类免费款不含 “free” 字样
        // 且排在目录后段，若先截断再标记会把免费模型裁掉
        const declaredSet = new Set(Array.isArray(u.freeModels) ? u.freeModels : [])
        for (const m of data) {
          const id = m && typeof m.id === 'string' ? m.id.trim() : ''
          if (!id || seen[id]) continue
          seen[id] = true
          const cw = Number(m.context_window || m.context_length || m.max_context_window)
          const entry = {
            id: id,
            name: (typeof m.name === 'string' && m.name.length > 0) ? m.name : id,
            contextWindow: cw > 0 ? cw : 0,
            free: isFreeModelId(id) || declaredSet.has(id)
          }
          const im = probeModelModalities(m)
          if (im) entry.inputModalities = im
          if (entry.free) free.push(entry)
          else paid.push(entry)
        }
        // 免费模型全收；付费可用模型收前 24 个，避免选择列表爆炸
        result.models = free.concat(paid.slice(0, 24))
        result.at = Date.now()
        result.error = ''
      } catch (e) { result.error = emsg(e) }
      probeCache.set(u.id, result)
      return result
    }

    // 输入模态：只有来源显式声明「支持图片」才回传 inputModalities。
    // dsh 的契约是「缺省 = 未知」，未知时图片原样交给上游裁决；早期版本一律
    // 回传 ['text'] 属于显式负能力，会让宿主在会话里直接拒绝附图
    // （MODEL_DOES_NOT_SUPPORT_IMAGES），并把已附图的消息投影成
    // "[image omitted because this model accepts text only]"。
    function withModalities(info, m) {
      if (m && Array.isArray(m.inputModalities) && m.inputModalities.indexOf('image') >= 0) {
        info.inputModalities = ['text', 'image']
      }
      return info
    }

    function mergedModels(u) {
      // 目录即真相：探测拿到过列表就只用探测结果（免费模型轮换频繁，固定
      // 列表必然腐化）；静态表只作无 /models 端点（如 SenseNova）或首探前
      // 的种子。探测每 10 分钟强刷 + 失败触发重探，见 scheduleReprobe/probeAll。
      const probe = probeCache.get(u.id)
      if (probe && probe.models.length > 0) {
        return applyDeclaredQuality(applyFreeModels(probe.models.slice(), u), u)
      }
      const out = []
      const seen = {}
      for (const m of (u.models || [])) {
        if (seen[m.id]) continue
        seen[m.id] = true
        const e = { id: m.id, name: m.name || m.id, contextWindow: m.contextWindow || 32768, free: isFreeModelId(m.id) }
        if (Number(m.quality) > 0) e.quality = Number(m.quality)
        withModalities(e, m)
        out.push(e)
      }
      return applyDeclaredQuality(applyFreeModels(out, u), u)
    }

    // 质量档（1..5，数字越大越强）只能由目录/用户配置声明：插件能观测成功、
    // 失败、延迟，但观测不到「答得好不好」，无法自行判断模型强弱。
    // 探测结果会整表替换静态表（目录即真相），所以声明值必须在这里按 canonical
    // 名重新贴回探测列表——否则一旦某家 /models 探通，内置/目录里的质量档就全丢。
    function applyDeclaredQuality(list, u) {
      const declared = new Map()
      for (const m of (u.models || [])) {
        if (Number(m.quality) > 0) declared.set(canonicalModelId(m.id), Number(m.quality))
      }
      if (declared.size === 0) return list
      for (const m of list) {
        const q = declared.get(canonicalModelId(m.id))
        if (q) m.quality = q
      }
      return list
    }

    // 声明式免费标记：模型名不含 “free” 时（如 B.AI 的 hy3 / mimo-v2.5），
    // 由内置表或服务端目录的 freeModels 列表指定；标记后免费在前排序。
    function applyFreeModels(list, u) {
      const declared = Array.isArray(u.freeModels) ? u.freeModels : []
      if (declared.length === 0) {
        list.sort(function (a, b) { return (b.free ? 1 : 0) - (a.free ? 1 : 0) })
        return list
      }
      const set = new Set(declared)
      for (const m of list) { if (set.has(m.id)) m.free = true }
      list.sort(function (a, b) { return (b.free ? 1 : 0) - (a.free ? 1 : 0) })
      return list
    }

    function defaultModelFor(u) {
      const list = mergedModels(u)
      if (list.length === 0) return ''
      // 优先用「最近真正出过字的模型」：上游目录里有 id 但实际不可用的单点
      // 故障（如 OpenCode 免费款轮换）很常见，学到的可用默认最可靠。
      const learned = goodModel.get(u.id)
      if (learned && list.some(function (m) { return m.id === learned })) return learned
      if (u.defaultModel && list.some(function (m) { return m.id === u.defaultModel })) return u.defaultModel
      for (const m of list) { if (m.free) return m.id }
      return list[0].id
    }

    // 模型级候选：默认模型 + 同上游最多 2 个备选免费模型（auto 派发与连通
    // 测试用）。某单个模型「Model is unavailable」时先换模型，再换上游。
    function modelCandidatesFor(u) {
      const out = []
      const first = defaultModelFor(u)
      if (first) out.push(first)
      for (const m of mergedModels(u)) {
        if (out.length >= 3) break
        if (m.free === true && out.indexOf(m.id) < 0) out.push(m.id)
      }
      return out
    }

    // ---- 通用模型名（对外）与平台映射（对内）----
    // 对外只暴露通用 id（如 deepseek-3.5-flash）：取路径末段、去掉组织前缀、
    // 去掉 :free/-free 免费标记、统一小写与连字符——不向上暴露具体路由。
    // 对内用别名索引记录「通用名 -> 各平台真实模型」，请求时按上游优先级在
    // 提供同一模型的多家平台间自动故障转移；索引随探测/目录/配置变化自动重建
    // （每次调用即时计算，量级为几百条字符串操作，无陈旧缓存问题）。
    function canonicalModelId(raw) {
      let out = String(raw || '').trim().toLowerCase()
      const slash = out.lastIndexOf('/')
      if (slash >= 0) out = out.slice(slash + 1)
      out = out.replace(/:free$/, '').replace(/-free$/, '')
      out = out.replace(/[_\s]+/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '')
      return out
    }

    function buildAliasIndex() {
      const byId = new Map()
      for (const u of orderedUpstreams()) {
        if (!isEnabled(u.id)) continue
        for (const m of mergedModels(u)) {
          const cid = canonicalModelId(m.id)
          if (!cid || cid === 'auto') continue
          let entry = byId.get(cid)
          if (!entry) {
            entry = { id: cid, name: m.name && m.name !== m.id ? m.name : '', contextWindow: m.contextWindow || null, free: false, via: [] }
            byId.set(cid, entry)
          }
          if (m.free === true) entry.free = true
          if (!entry.contextWindow && m.contextWindow) entry.contextWindow = m.contextWindow
          if (!entry.name && m.name && m.name !== m.id) entry.name = m.name
          if (Array.isArray(m.inputModalities) && m.inputModalities.indexOf('image') >= 0) entry.inputModalities = ['text', 'image']
          if (!entry.via.some(function (v) { return v.upstream === u.id && v.model === m.id })) {
            entry.via.push({ upstream: u.id, model: m.id })
          }
        }
      }
      return byId
    }

    function validateLearned(u) {
      const g = goodModel.get(u.id)
      if (g && !mergedModels(u).some(function (m) { return m.id === g })) goodModel.delete(u.id)
    }

    async function probeAll() {
      const ups = orderedUpstreams().filter(function (u) { return isEnabled(u.id) })
      await Promise.all(ups.map(function (u) {
        return probeModels(u, true).then(function () { validateLearned(u) }).catch(function () { })
      }))
    }

    // 失败触发重探：模型级 SERVER 错误（如 "Model is unavailable"）后强制刷新
    // 该上游目录，让下一轮派发直接用上新列表。每上游 60s 内至多一次。
    const reprobeAt = new Map()
    function scheduleReprobe(id) {
      const now = Date.now()
      if (now - (reprobeAt.get(id) || 0) < 60000) return
      reprobeAt.set(id, now)
      const u = orderedUpstreams().find(function (x) { return x.id === id })
      if (!u) return
      probeModels(u, true).then(function () { validateLearned(u) }).catch(function () { })
    }

    function statsFor(id) {
      let s = stats.get(id)
      if (!s) { s = { requests: 0, ok: 0, failed: 0, tokensIn: 0, tokensOut: 0, lastLatencyMs: null, lastUsedAt: null }; stats.set(id, s) }
      return s
    }
    function healthFor(id) {
      let h = health.get(id)
      if (!h) { h = { consecutiveFailures: 0, cooldownUntil: 0, lastError: null, lastErrorAt: null }; health.set(id, h) }
      return h
    }
    function cooling(id) { const h = health.get(id); return !!(h && h.cooldownUntil > Date.now()) }

    function recordSuccess(id, usage, latencyMs) {
      const s = statsFor(id)
      s.ok += 1
      s.lastLatencyMs = latencyMs
      s.lastUsedAt = Date.now()
      if (usage) { s.tokensIn += usage.inputTokens || 0; s.tokensOut += usage.outputTokens || 0 }
      const h = healthFor(id)
      h.consecutiveFailures = 0
      h.cooldownUntil = 0
    }
    function recordFailure(id, err, suppressCooldown) {
      const s = statsFor(id)
      s.failed += 1
      s.lastUsedAt = Date.now()
      const h = healthFor(id)
      const code = String((err && err.code) || 'UNKNOWN')
      // 模型级门禁只说明这一款不对外开放，上游本身是好的：不计连续失败、不冷却
      if (code === 'MODEL_UNAVAILABLE') {
        h.lastError = emsg(err)
        h.lastErrorAt = Date.now()
        return
      }
      // 所有失败都计入 consecutiveFailures：冷却到期后 health.state 仍显示
      // degraded（而非误判回 up），直到下一次成功请求才会复位。
      h.consecutiveFailures += 1
      // suppressCooldown：同一次派发里还会尝试该上游的其他模型（模型级故障
      // 转移），此时不进入冷却——真正判死刑要等所有备选模型都失败。
      if (!suppressCooldown) {
        let cd
        if (code === 'AUTH' || code === 'MISSING_CREDENTIAL' || code === 'CONFIG') cd = Date.now() + 600000
        else if (code === 'RATE_LIMIT') cd = Date.now() + ((err && err.providerRetryAfterMs) || 60000)
        else cd = Date.now() + Math.min(30000 * Math.pow(2, h.consecutiveFailures - 1), 600000)
        h.cooldownUntil = cd
      }
      h.lastError = emsg(err)
      h.lastErrorAt = Date.now()
    }

    async function hasCredential(up) {
      return (await keyRing(up)).length > 0
    }

    // 就绪上游集合：已启用且凭据可用（配了 Key 或免鉴权）。
    // 模型列表只展示「免费且可用」的模型：没 Key 的上游其模型点了也用不了。
    async function readyUpstreamIdSet() {
      const set = new Set()
      for (const u of orderedUpstreams()) {
        if (!isEnabled(u.id)) continue
        if (await hasCredential(u)) set.add(u.id)
      }
      return set
    }

    // ---- 逐条回复的模型归属 ------------------------------------------------
    // 数据流：适配器出字成功时拿到「本次真正服务的上游 + 模型」，按
    // (sessionId, turn, step) 暂存 → 宿主的 assistant/message 落地时把这份归属
    // 绑到那条消息的 messageId 上 → 客户端按 messageId 取回并显示在回复时间
    // 右侧。宿主拿不到 messageId（适配器在消息落盘前就被调用），所以必须等
    // assistant/message 事件来对齐键。
    const SERVED_PENDING_MAX = 64 // 每个会话最多暂存多少步（兜底防泄漏）
    const SERVED_SESSION_MAX = 32 // 最多跟踪多少个会话

    function servedKey(turn, step) { return String(turn) + ':' + String(step) }

    // 长期只开新会话不销毁时，turn/step 表也要有上限（丢掉最老的一个会话，
    // 只影响该会话的标注，不影响历史与对话本身）。
    function trimSessions(map, keep, max) {
      while (map.size > max) {
        const oldest = map.keys().next()
        if (oldest.done || oldest.value === keep) break
        map.delete(oldest.value)
      }
    }

    function touchServedSession(sid) {
      if (servedSessionIds.has(sid)) return
      servedSessionIds.set(sid, new Set())
      while (servedSessionIds.size > SERVED_SESSION_MAX) {
        const oldest = servedSessionIds.keys().next()
        if (oldest.done || oldest.value === sid) break
        forgetServed(oldest.value)
      }
    }

    function forgetServed(sessionId) {
      const sid = sessionId === undefined || sessionId === null ? '' : String(sessionId)
      if (sid.length === 0) return
      const ids = servedSessionIds.get(sid)
      if (ids) { for (const mid of ids) servedByMessage.delete(mid) }
      servedSessionIds.delete(sid)
      servedPending.delete(sid)
      sessionTurns.delete(sid)
    }

    // 适配器成功出字后调用：只记「会话消息」的归属，compaction / 会话标题这类
    // 内部调用（options.purpose 有值）不参与展示。
    function noteServed(options, upstream, model) {
      if (!options || options.purpose) return
      const sid = options.sessionId === undefined || options.sessionId === null ? '' : String(options.sessionId)
      if (sid.length === 0) return
      const at = sessionTurns.get(sid)
      if (!at) return
      let pending = servedPending.get(sid)
      if (!pending) { pending = new Map(); servedPending.set(sid, pending) }
      if (pending.size >= SERVED_PENDING_MAX) {
        const oldest = pending.keys().next()
        if (!oldest.done) pending.delete(oldest.value)
      }
      touchServedSession(sid)
      pending.set(servedKey(at.turn, at.step), {
        model: String(model || ''),
        upstream: String((upstream && upstream.id) || ''),
        upstreamName: String((upstream && (upstream.name || upstream.id)) || ''),
        requested: String(options.model || '')
      })
    }

    // assistant/message 落地时按 (turn, step) 把暂存的归属绑到消息 id 上。
    function bindServed(session, event) {
      const sid = session && session.id !== undefined && session.id !== null ? String(session.id) : ''
      if (sid.length === 0) return
      const pending = servedPending.get(sid)
      if (!pending || pending.size === 0) return
      const data = event && event.data
      const message = data && data.message
      const mid = message && message.id !== undefined && message.id !== null ? String(message.id) : ''
      if (mid.length === 0) return
      const key = servedKey(data.turn, data.step)
      const record = pending.get(key)
      if (!record) return
      pending.delete(key)
      servedByMessage.set(mid, record)
      touchServedSession(sid)
      servedSessionIds.get(sid).add(mid)
    }

    // 读一个会话的归属表（客户端 RPC 用）。返回普通对象，跨 JSON 边界安全。
    function servedForSession(sessionId) {
      const sid = sessionId === undefined || sessionId === null ? '' : String(sessionId)
      const out = {}
      const ids = servedSessionIds.get(sid)
      if (!ids) return out
      for (const mid of ids) {
        const record = servedByMessage.get(mid)
        if (record) out[mid] = record
      }
      return out
    }

    // 订阅会话事件：跟踪 turn/step（适配器只知道 sessionId，不知道自己在第几步），
    // 并在 assistant/message 落地时完成 messageId 绑定。测试夹具没有 ctx.on 时静默跳过。
    function watchServed() {
      if (typeof ctx.on !== 'function') return
      try {
        ctx.effect(function () {
          const offEvent = ctx.on('session/event', function (session, event) {
            if (!event || typeof event.type !== 'string') return
            const sid = session && session.id !== undefined && session.id !== null ? String(session.id) : ''
            if (sid.length === 0) return
            if (event.type === 'turn/start') {
              sessionTurns.set(sid, { turn: event.data.turn, step: 0 })
              trimSessions(sessionTurns, sid, SERVED_PENDING_MAX)
              return
            }
            if (event.type === 'step/start') {
              sessionTurns.set(sid, { turn: event.data.turn, step: event.data.step })
              trimSessions(sessionTurns, sid, SERVED_PENDING_MAX)
              return
            }
            if (event.type === 'assistant/message') bindServed(session, event)
          })
          const offDisposed = ctx.on('session/disposed', function (session) {
            forgetServed(session && session.id)
          })
          return function () {
            try { offEvent() } catch (e) { }
            try { offDisposed() } catch (e) { }
          }
        })
      } catch (e) {
        // 订阅失败只影响标注，绝不能拖垮整个插件（设置面板与路由照常可用）
        console.error('[freeroute] 会话事件订阅失败（逐条模型标注不可用）:', emsg(e))
      }
    }
    // curl 子进程的工作目录：必须用平台临时目录。POSIX '/tmp' 在 Windows 上解析为
    // C:\tmp，默认不存在 → spawn 直接 ENOENT，所有请求 502 STREAM_CLOSED（issue #11）。
    // osx 为空（动态沙箱无 os 能力或无 tmpdir）时退回 '.'（进程当前目录必然存在）。
    function freerouteSpawnCwd() {
      if (osx && typeof osx.tmpdir === 'function') {
        try { const dir = osx.tmpdir(); if (dir) return dir } catch (e) { /* ignore */ }
      }
      return '.'
    }

    async function ensureCurl() {
      if (curlCache) return curlCache
      if (subprocess === undefined) throw mkFail('subprocess 服务不可用，无法发起请求', 'CONFIG')
      try { curlCache = await subprocess.resolveExecutable('curl') } catch (e) { throw mkFail('找不到 curl：' + emsg(e), 'CONFIG') }
      return curlCache
    }

    function flattenText(blocks) {
      let out = ''
      for (const b of blocks || []) if (b && b.type === 'text' && typeof b.text === 'string') out += b.text
      return out
    }

    function contentBlocks(content) {
      // dsh 契约是块数组（content:[{type:'text',text:…}]）；防御性兼容
      // 裸字符串（OpenAI 原生形态），避免被展平成空串后「空消息」发往上游。
      if (typeof content === 'string') return content.length > 0 ? [{ type: 'text', text: content }] : []
      return Array.isArray(content) ? content : []
    }

    // 一张图片块 → 可发往上游的 URL。dsh 原生块携带 base64（data + mimeType），
    // OpenAI 原生 image_url 部件则直接带 url（data: 或 https:）。两者都放行；
    // 其余形态（file://、空块）返回 null 被静默丢弃而不是毒化请求。
    function imagePartUrl(block) {
      if (typeof block.url === 'string' && block.url.length > 0) return block.url
      const mime = typeof block.mimeType === 'string' && block.mimeType.length > 0 ? block.mimeType : 'image/png'
      if (typeof block.data === 'string' && block.data.length > 0) return 'data:' + mime + ';base64,' + block.data
      return null
    }

    function serializeMessages(messages) {
      const wire = []
      for (const m of messages || []) {
        const blocks = contentBlocks(m.content)
        if (m.role === 'system') { wire.push({ role: 'system', content: flattenText(blocks) }); continue }
        if (m.role === 'assistant') {
          const toolCalls = []
          for (const b of blocks) {
            if (b && b.type === 'tool-call') toolCalls.push({ id: b.id, type: 'function', function: { name: b.name, arguments: b.arguments } })
          }
          const msg = { role: 'assistant', content: flattenText(blocks) }
          if (toolCalls.length > 0) msg.tool_calls = toolCalls
          wire.push(msg)
          continue
        }
        const toolResults = []
        const imageUrls = []
        for (const b of blocks) {
          if (!b || typeof b !== 'object') continue
          if (b.type === 'tool-result') { toolResults.push(b); continue }
          if (b.type === 'image') {
            const url = imagePartUrl(b)
            if (url !== null) imageUrls.push(url)
            continue
          }
          if (b.type === 'image_url' && b.image_url && typeof b.image_url.url === 'string') {
            if (b.image_url.url.length > 0) imageUrls.push(b.image_url.url)
          }
        }
        const text = flattenText(blocks)
        if (imageUrls.length > 0) {
          // 视觉上游走标准 OpenAI 多模态形态：text + image_url 部件。
          // 不识别图片的模型会由上游以 4xx 明确拒绝，进入既有的
          // wireError/熔断分类，而不是在这里全量禁图。
          const parts = []
          if (text.length > 0) parts.push({ type: 'text', text: text })
          for (const url of imageUrls) parts.push({ type: 'image_url', image_url: { url: url } })
          wire.push({ role: 'user', content: parts })
        } else if (text.length > 0 || toolResults.length === 0) {
          wire.push({ role: 'user', content: text })
        }
        for (const r of toolResults) wire.push({ role: 'tool', tool_call_id: r.toolCallId, content: flattenText(r.content) || '(no output)' })
      }
      return wire
    }

    function serializeRequest(options, model) {
      const messages = []
      if (options.system !== undefined && options.system !== null) messages.push({ role: 'system', content: String(options.system) })
      for (const w of serializeMessages(options.messages)) messages.push(w)
      const req = { model: model, messages: messages, stream: true, stream_options: { include_usage: true } }
      if (options.tools && options.tools.length > 0) {
        req.tools = options.tools.map(function (t) { return { type: 'function', function: { name: t.name, description: t.description, parameters: t.parameters } } })
      }
      if (options.temperature !== undefined) req.temperature = options.temperature
      if (options.maxTokens !== undefined) req.max_tokens = options.maxTokens
      if (options.stop !== undefined) req.stop = options.stop
      return req
    }

    function mapFinishReason(reason) {
      if (reason === 'stop') return { kind: 'stop' }
      if (reason === 'tool_calls' || reason === 'function_call') return { kind: 'tool-calls' }
      if (reason === 'length' || reason === 'max_tokens') return { kind: 'max-tokens' }
      return { kind: 'error', failure: { message: '模型停止: ' + reason, code: String(reason).toUpperCase() } }
    }
    function mapUsage(u) {
      let input = Number(u.prompt_tokens) || 0
      const output = Number(u.completion_tokens) || 0
      const cached = (u.prompt_tokens_details && Number(u.prompt_tokens_details.cached_tokens)) || 0
      if (cached > 0) input -= cached
      const out = { inputTokens: input, outputTokens: output }
      if (cached > 0) out.cacheReadTokens = cached
      return out
    }
    // 模型级门禁：Key 有效，只是这款模型不对当前客户端/地区/套餐开放
    // （OpenRouter「only available on agentic harnesses」、OpenCode
    // FreeTierError、RegionError、SenseNova「not available in the current token
    // plan」）。多为 403，若按 AUTH 处理会把整环 Key 和整家上游一起冷却。
    const MODEL_GATE_RE = /only available (on|in|within|to|for)|can only be used (from|within|in)|not available in (your|this) (country|region)|regionerror|freetiererror|not available in the current (token )?plan/i
    function wireError(e) {
      const msg = String((e && (e.message || e.type)) || '上游错误')
      const blob = (msg + ' ' + String((e && e.code) || '') + ' ' + String((e && e.type) || '')).toLowerCase()
      let code = 'SERVER'
      if (MODEL_GATE_RE.test(blob)) code = 'MODEL_UNAVAILABLE'
      else if (/rate|429|quota|配额|credit/i.test(blob)) code = 'RATE_LIMIT'
      else if (/auth|401|403|api key|apikey|unauthorized/.test(blob)) code = 'AUTH'
      else if (/context|token limit|too long/.test(blob)) code = 'CONTEXT_WINDOW_EXCEEDED'
      return mkFail(msg, code)
    }

    function createTranslator() {
      let nextIndex = 0
      let textBlock = null
      let reasoningBlock = null
      const toolBlocks = new Map()
      const order = []
      let pendingFinish = null
      let usageSeen = null
      let doneSeen = false
      let buf = ''
      let sawSse = false
      let httpStatus = 0
      let plain = ''
      const dec = new TextDecoder()
      function open(kind) {
        const b = { index: nextIndex++, kind: kind, text: '', callId: null, name: null }
        order.push(b)
        return b
      }
      function closeBlock(b) {
        if (b.kind === 'text') return { type: 'text', text: b.text }
        if (b.kind === 'reasoning') return { type: 'reasoning', text: b.text }
        return { type: 'tool-call', id: b.callId || ('call_' + b.index), name: b.name || '', arguments: b.text }
      }
      function finalize() {
        const out = []
        for (const b of order) out.push({ type: 'block-end', index: b.index, block: closeBlock(b) })
        if (usageSeen) out.push({ type: 'usage', usage: usageSeen })
        let reason = pendingFinish || { kind: 'stop' }
        if (reason.kind === 'stop' && order.length === 0) reason = { kind: 'error', failure: { message: '上游返回了空响应', code: 'EMPTY_RESPONSE' } }
        out.push({ type: 'finish', reason: reason })
        return out
      }
      function handlePayload(payload, out) {
        if (payload === '[DONE]') {
          doneSeen = true
          for (const c of finalize()) out.push(c)
          return
        }
        let chunk
        try { chunk = JSON.parse(payload) } catch (e) { throw mkFail('无法解析上游 SSE 数据: ' + payload.slice(0, 120), 'MALFORMED_RESPONSE') }
        if (chunk.error) throw wireError(chunk.error)
        const choice = (chunk.choices && chunk.choices[0]) || {}
        const delta = choice.delta || {}
        const reasoning = delta.reasoning_content !== undefined ? delta.reasoning_content : delta.reasoning
        if (typeof reasoning === 'string' && reasoning.length > 0) {
          if (!reasoningBlock) { reasoningBlock = open('reasoning'); out.push({ type: 'block-start', index: reasoningBlock.index, blockType: 'reasoning' }) }
          reasoningBlock.text += reasoning
          out.push({ type: 'reasoning-delta', index: reasoningBlock.index, text: reasoning })
        }
        if (typeof delta.content === 'string' && delta.content.length > 0) {
          if (!textBlock) { textBlock = open('text'); out.push({ type: 'block-start', index: textBlock.index, blockType: 'text' }) }
          textBlock.text += delta.content
          out.push({ type: 'text-delta', index: textBlock.index, text: delta.content })
        }
        const calls = delta.tool_calls
        if (Array.isArray(calls)) {
          for (let i = 0; i < calls.length; i++) {
            const call = calls[i]
            const key = typeof call.index === 'number' ? String(call.index) : 'solo'
            let block = toolBlocks.get(key)
            if (!block) {
              block = open('tool-call')
              toolBlocks.set(key, block)
              out.push({ type: 'block-start', index: block.index, blockType: 'tool-call' })
            }
            if (call.id) block.callId = call.id
            if (call.function && typeof call.function.name === 'string' && call.function.name.length > 0) block.name = call.function.name
            const frag = (call.function && typeof call.function.arguments === 'string') ? call.function.arguments : ''
            block.text += frag
            const ev = { type: 'tool-call-delta', index: block.index, id: block.callId || ('call_' + block.index), argumentsDelta: frag }
            if (block.name) ev.name = block.name
            out.push(ev)
          }
        }
        if (typeof choice.finish_reason === 'string') pendingFinish = mapFinishReason(choice.finish_reason)
        if (chunk.usage) usageSeen = mapUsage(chunk.usage)
      }
      function handleLine(line, out) {
        if (line.length === 0) return
        if (line.charAt(0) === ':') { sawSse = true; return }
        const sm = /^__FREEROUTE_HTTP_(\d{3})__$/.exec(line)
        if (sm) { httpStatus = Number(sm[1]); return }
        if (line.lastIndexOf('data:', 0) === 0) {
          sawSse = true
          const payload = line.slice(5).trim()
          if (payload.length === 0) return
          handlePayload(payload, out)
          return
        }
        if (plain.length < 4096) plain += line + '\n'
      }
      function drain(final) {
        const out = []
        let idx = buf.indexOf('\n')
        while (idx >= 0) {
          const line = buf.slice(0, idx).replace(/\r$/, '')
          buf = buf.slice(idx + 1)
          handleLine(line, out)
          idx = buf.indexOf('\n')
        }
        if (final && buf.length > 0) { handleLine(buf.replace(/\r$/, ''), out); buf = '' }
        return out
      }
      function plainTail() { return plain.trim().replace(/\s+/g, ' ').slice(0, 160) }
      function classifyPrematureEnd() {
        // 流未以 [DONE] 结束。若全程没有出现 SSE 行，多半是上游直接回了
        // 非 SSE 的 JSON 错误（或代理错误页）：按 HTTP 状态码与错误体分类，
        // 让 AUTH / RATE_LIMIT / SERVER 熔断能正确触发。
        if (!sawSse) {
          if (httpStatus === 403 && MODEL_GATE_RE.test(plain)) throw mkFail('该模型不对当前客户端/地区/套餐开放 (HTTP 403)：' + plainTail(), 'MODEL_UNAVAILABLE')
          if (httpStatus === 401 || httpStatus === 403) throw mkFail('上游鉴权失败 (HTTP ' + httpStatus + ')' + (plainTail() ? '：' + plainTail() : '') + (httpStatus === 403 ? '（403 常见原因：Key 有效但账户未开通该模型 / 未完成实名，或免费额度不覆盖此模型）' : ''), 'AUTH')
          if (httpStatus === 429 || httpStatus === 402) throw mkFail('上游限流/额度 (HTTP ' + httpStatus + ')' + (plainTail() ? '：' + plainTail() : ''), 'RATE_LIMIT')
          if (httpStatus >= 400) throw mkFail('上游错误 (HTTP ' + httpStatus + ')' + (plainTail() ? '：' + plainTail() : ''), 'SERVER')
          const t = plain.trim()
          if (t.length > 0) {
            try {
              const o = JSON.parse(t)
              if (o && o.error) throw wireError(o.error)
            } catch (e) {
              if (e instanceof Error && e.code) throw e
            }
          }
        }
        throw mkFail('上游流在结束前中断' + (sawSse ? '' : ('：' + plainTail())), 'STREAM_CLOSED')
      }
      return {
        get done() { return doneSeen },
        get usage() { return usageSeen },
        feed: function (bytes) { buf += dec.decode(bytes, { stream: true }); return drain(false) },
        flush: function () { buf += dec.decode(); return drain(true) },
        finishOrThrow: function () { if (!doneSeen) classifyPrematureEnd(); return [] }
      }
    }

    // hooks.suppressCooldown 可以是布尔值，也可以是按错误判断的函数（chaseChain
    // 用后者：模型级失败不冷却，上游级失败照常冷却）。
    function suppressFor(hooks, err) {
      const s = hooks && hooks.suppressCooldown
      return typeof s === 'function' ? s(err) === true : s === true
    }

    // attempt：上游+模型级入口。内部按 Key 环轮换（鉴权/限流换下一把 Key，
    // 全部失败才上报上游级失败）；attemptWithKey 才是真正的单次 HTTP 尝试。
    async function* attempt(upstream, model, options, hooks) {
      const ring = await keyRing(upstream)
      if (ring.length === 0) {
        const e0 = mkFail('上游 ' + upstream.id + ' 缺少 API Key：请在 设置 → freeroute 中保存密钥，或导出环境变量 ' + upstream.keyRef, 'MISSING_CREDENTIAL')
        recordFailure(upstream.id, e0, suppressFor(hooks, e0))
        throw e0
      }
      const ordered = orderKeys(upstream, ring)
      let lastErr = null
      for (let i = 0; i < ordered.length; i++) {
        let produced = false
        try {
          for await (const ck of attemptWithKey(upstream, model, ordered[i], options, hooks)) {
            produced = true
            yield ck
          }
          // 成功：游标钉在这把 Key 上，后续请求一直用它，直到它鉴权/限流失效
          // 才换下一把（同账号连续使用，上游的提示词缓存也能命中）
          for (let j = 0; j < ring.length; j++) {
            if (ring[j].ref === ordered[i].ref) { keyCursor.set(upstream.id, j); break }
          }
          return
        } catch (e) {
          lastErr = e
          const code = String((e && e.code) || '')
          if (!produced && (code === 'AUTH' || code === 'RATE_LIMIT') && i < ordered.length - 1) {
            coolKey(ordered[i].ref, e)
            const kidx = keyNumber(ordered[i].ref)
            noteKeyFail(upstream.id, kidx, code)
            log('[freeroute] 上游 ' + upstream.id + ' 的第 ' + kidx + ' 把 Key 失败(' + code + ')，轮换下一把')
            continue
          }
          recordFailure(upstream.id, e, suppressFor(hooks, e))
          throw e
        }
      }
      throw lastErr
    }

    async function* attemptWithKey(upstream, model, keyEntry, options, hooks) {
      const startedAt = Date.now()
      const st = statsFor(upstream.id)
      st.requests += 1
      let completed = false
      let proc = null
      // 首 token 超时（根因 E）：免费网关常见「接了连接、只发 SSE 心跳注释、
      // 排队数分钟才吐第一个 token」。心跳也是字节，骗过了 --speed-time；随后
      // 才开始的慢推理又会撞上整次上限，在出字后被砍——此时已无法切换上游，
      // 整轮失败。出字前超过 firstTokenMs 即主动中止并抛 TIMEOUT，chaseChain
      // 照常切下一家（末位候选传 PRE_CONTENT_MAX_MS）；hooks 不传则不设此限。
      const ttftMs = (hooks && hooks.firstTokenMs > 0) ? hooks.firstTokenMs : 0
      let firstSeen = false
      let ttftHit = false
      let ttftDispose = null
      const stopTtft = function () { if (ttftDispose) { try { ttftDispose() } catch (e) { } ttftDispose = null } }
      // 出字后的内容空闲检测：取代原先的 600s 整次上限——只要内容还在持续流出
      // 就不砍（慢推理在出字后被砍断、无法切换，正是整轮失败的来源）；出字后
      // 连续 CONTENT_IDLE_MS 没有新内容（只剩心跳也算）才中止。
      let lastDeltaAt = 0
      let idleHit = false
      let idleDispose = null
      try {
        const key = keyEntry.key
        const curl = await ensureCurl()
        // 非标网关（如 GMI autoroute）可用 chatPath 覆盖默认的 /chat/completions
        const url = String(upstream.baseUrl).replace(/\/+$/, '') + (upstream.chatPath || '/chat/completions')
        // requestExtra：附加/覆盖请求体字段（仅标量），model:null 表示不发 model
        const req = serializeRequest(options, model)
        if (upstream.requestExtra) {
          for (const k of Object.keys(upstream.requestExtra)) {
            const v = upstream.requestExtra[k]
            if (k === 'model' && v === null) delete req.model
            else req[k] = v
          }
        }
        const body = JSON.stringify(req)
        const argv = [curl, '-sS', '-N', '--connect-timeout', '15',
          // 防上游「接了连接但不吐数据」的假死（根因 C）：此前只有 connect-timeout，
          // 流中途卡住会无限挂起（实测单次请求挂 ~16 分钟才被上层重试触发）。
          // --speed-time 内收不到任何字节即判停滞中止（读空闲超时）；
          // --max-time 为整次请求绝对上限，双保险兜底。
          '--speed-limit', '1', '--speed-time', String(STALL_IDLE_SECONDS),
          '--max-time', String(REQUEST_MAX_SECONDS)]
        if (upstream.proxy) argv.push('--proxy', String(upstream.proxy))
        argv.push('-X', 'POST', url,
          '-H', 'content-type: application/json',
          '-H', 'accept: text/event-stream')
        // noAuth / 免鉴权网关：key 为空时不发送 Authorization 头（空 Bearer
        // 会被部分网关按畸形鉴权处理）。
        if (key) argv.push('-H', 'authorization: Bearer ' + key)
        argv.push(
          '-H', 'user-agent: ' + UA,
          '-H', 'http-referer: https://github.com/dushaobindoudou/dsh-freeroute',
          '-H', 'x-title: dsh-freeroute',
          '--data-binary', '@-', '-w', TRAILER)
        try {
          proc = subprocess.spawn({ argv: argv, cwd: freerouteSpawnCwd(), stdio: { stdin: { data: body }, stdout: 'pipe', stderr: { maxBytes: 4096 } }, graceMs: 5000, signal: options.signal })
        } catch (e) { throw mkFail('curl 启动失败: ' + emsg(e), 'TRANSPORT') }
        if (hooks && typeof hooks.onProc === 'function') { try { hooks.onProc(proc) } catch (e) { } }
        if (!proc || !proc.stdout) throw mkFail('curl 输出管道不可用', 'TRANSPORT')
        if (ttftMs) {
          ttftDispose = timer.timeout(function () {
            if (firstSeen) return
            ttftHit = true
            noteFirstToken(upstream.id, model, ttftMs)
            try { proc.terminate() } catch (e) { }
          }, ttftMs)
        }
        idleDispose = timer.interval(function () {
          if (!firstSeen || idleHit || Date.now() - lastDeltaAt < CONTENT_IDLE_MS) return
          idleHit = true
          try { proc.terminate() } catch (e) { }
        }, Math.max(50, Math.min(5000, Math.floor(CONTENT_IDLE_MS / 4))))
        const tr = createTranslator()
        // 配额通知嗅探：部分网关（如 aihubmix）配额用尽时返回 HTTP 200 + 一段
        // 纯文本提示而非错误码。传输层看到 200 视为成功，提示会被当成「正常
        // 回答」流给调用方，轮换/冷却/切换全部不触发。嗅探正文前 SNIFF_WINDOW
        // 个字符：命中已知配额模板 → 抛 RATE_LIMIT（attempt 换 Key / 记冷却，
        // chaseChain 切下一上游）；窗口越过后原样放行，不影响真实回答。
        const held = []
        let acc = ''
        let sniffing = true
        try {
          for await (const bytes of proc.stdout) {
            for (const ck of tr.feed(bytes)) {
              if (DELTA_TYPES.indexOf(ck.type) >= 0) {
                lastDeltaAt = Date.now()
                if (!firstSeen) { firstSeen = true; stopTtft(); noteFirstToken(upstream.id, model, lastDeltaAt - startedAt) }
              }
              if (sniffing && ck.type === 'text-delta') {
                acc += ck.text
                // 只匹配窗口内子串：单块超窗时避免窗口外的词误伤
                if (quotaTextHit(acc.slice(0, SNIFF_WINDOW))) {
                  throw mkFail('上游 ' + upstream.id + ' 免费配额已用尽（200+通知文本检测）', 'RATE_LIMIT')
                }
                held.push(ck)
                if (acc.length >= SNIFF_WINDOW) {
                  sniffing = false
                  for (const h of held) yield h
                  held.length = 0
                }
                continue
              }
              if (sniffing && held.length > 0) {
                // 非 text 块（usage/finish/tool-call）到达即结束嗅探期，先放行缓冲
                sniffing = false
                for (const h of held) yield h
                held.length = 0
              }
              yield ck
            }
          }
          if (held.length > 0) { for (const h of held) yield h }
          for (const ck of tr.flush()) yield ck
          tr.finishOrThrow()
        } catch (e) {
          if (options.signal && options.signal.aborted) throw mkFail('请求已被调用方取消', 'ABORTED')
          if (ttftHit && !firstSeen) {
            throw mkFail('上游 ' + upstream.id + ' 模型 ' + model + ' 在 ' + Math.round(ttftMs / 1000) + 's 内未输出首个 token（排队或心跳空转），已中止', 'TIMEOUT')
          }
          if (idleHit) {
            throw mkFail('上游流在结束前中断（出字后连续 ' + Math.round(CONTENT_IDLE_MS / 1000) + 's 无新内容被中止；已运行 ' + Math.round((Date.now() - startedAt) / 1000) + 's）', 'STREAM_CLOSED')
          }
          // 流在 [DONE] 前中断时，把中断原因（整次上限 / 读空闲 / 连接被重置等）
          // 附到错误上；否则只剩笼统的「上游流在结束前中断」（根因 C 诊断）。
          if ((e && e.code) === 'STREAM_CLOSED' && proc) {
            const why = await closeReason(proc, startedAt)
            if (why) e.message = String(e.message || '').replace(/：$/, '') + '（' + why + '）'
          }
          throw e
        }
        completed = true
        goodModel.set(upstream.id, model)
        // 归属标注：这条消息真正由谁服务（客户端显示在回复时间右侧）。
        try { noteServed(options, upstream, model) } catch (e0) { }
        // 记录本次实际服务的上下文窗口：作为后续分层基准的粘性下限（根因 D）。
        const servedWin = contextWindowOf({ upstream: upstream, model: model })
        if (servedWin) lastServedWindow = servedWin
        recordSuccess(upstream.id, tr.usage, Date.now() - startedAt)
      } catch (e) {
        const err = (e instanceof Error) ? e : mkFail(emsg(e), 'UNKNOWN')
        if (!err.code) err.code = 'UNKNOWN'
        // Key 级失败信息交给外层 attempt 决定是换 Key 还是上报上游
        err.keyRef = keyEntry.ref
        throw err
      } finally {
        stopTtft()
        if (idleDispose) { try { idleDispose() } catch (e) { } }
        if (!completed && proc) { try { proc.terminate() } catch (e) { } }
      }
    }

    // 流中断原因：等 curl 退出（最多 2s）取退出码，结合已运行时长判断。
    // 此前只读 stderr，且在 curl 退出前读——实测从未读到过内容，报错永远是
    // 笼统的「上游流在结束前中断」，分不清是被我们的上限砍断还是上游断开。
    async function closeReason(proc, startedAt) {
      let dispose = null
      const giveUp = new Promise(function (r) { dispose = timer.timeout(function () { r(null) }, 2000) })
      const exit = await Promise.race([proc.done, giveUp]).catch(function () { return null })
      if (dispose) { try { dispose() } catch (e) { } }
      const secs = Math.round((Date.now() - startedAt) / 1000)
      const code = exit && typeof exit.exitCode === 'number' ? exit.exitCode : null
      let why = ''
      if (code === 28) {
        why = secs >= REQUEST_MAX_SECONDS - 5
          ? '超过整次请求上限 ' + REQUEST_MAX_SECONDS + 's 被中止'
          : '连续 ' + STALL_IDLE_SECONDS + 's 无数据被判停滞'
      } else if (code === 18) why = '传输不完整'
      else if (code === 52) why = '上游空回复'
      else if (code === 56) why = '接收失败/连接被重置'
      else if (code === 0) why = '上游关闭了连接但未发送 [DONE]'
      if (code !== null && code !== 0) why += (why ? '，' : '') + 'curl ' + code
      let tail = ''
      try {
        const rd = proc.collected && proc.collected.stderr
        const r = rd && rd.readFrom(0)
        const t = r && (typeof r.text === 'function' ? r.text() : r.text)
        if (t) tail = String(t).trim().replace(/\s+/g, ' ').slice(0, 160)
      } catch (e) { }
      if (tail) why += (why ? '：' : '') + tail
      return (why ? why + '；' : '') + '已运行 ' + secs + 's'
    }

    const DELTA_TYPES = ['text-delta', 'reasoning-delta', 'tool-call-delta']

    // 已知「200 + 配额通知文本」模板（按厂商实测补充；机制与厂商无关）。
    // 只在正文前 SNIFF_WINDOW 字符内匹配，避免误伤正常长回答。
    const SNIFF_WINDOW = 240
    const QUOTA_TEXT_RES = [
      /to prevent abuse of free resources/i,
      /accounts? that have not been recharged/i
    ]
    function quotaTextHit(acc) {
      for (const re of QUOTA_TEXT_RES) { if (re.test(acc)) return true }
      return false
    }

    // 上游流防挂起参数（根因 C）：读空闲 90s 无任何字节即判停滞；整次请求
    // 绝对上限 600s。取值权衡：连续流式输出的正常长回答（如带长推理链的模型）
    // 不会被小上限误杀，但「连接后完全不吐数据」的静默卡死会在 90s / 600s 内
    // 被中止（此前只有 connect-timeout，实测挂过 ~16 分钟）。阈值可按需调整。
    const STALL_IDLE_SECONDS = 90
    // 整次请求上限只作失控兜底：出字前由首 token 超时（末位候选为
    // PRE_CONTENT_MAX_MS）约束，出字后由内容空闲检测约束。0.10.0 及以前是
    // 600s，持续输出的长推理会在出字后被它砍断、无法切换，整轮失败。
    const REQUEST_MAX_SECONDS = 3600
    // 末位候选没有退路，首 token 可以多等，但不无限等：沿用旧的 600s。
    const PRE_CONTENT_MAX_MS = 600000
    // 首 token 超时（根因 E，见 attemptWithKey）：默认 90s，与读空闲同档。
    // 实测 4～5.6 万 token 输入时正常上游 25～50s 出首 token，慢的免费网关
    // 排队 4～7 分钟。环境变量 FREEROUTE_FIRST_TOKEN_SECONDS 可覆盖（0 关闭）。
    const FIRST_TOKEN_MS = (function () {
      const env = (typeof process === 'object' && process !== null && process.env) ? process.env : {}
      const v = Number(env.FREEROUTE_FIRST_TOKEN_SECONDS)
      return (env.FREEROUTE_FIRST_TOKEN_SECONDS !== undefined && isFinite(v) && v >= 0) ? Math.round(v * 1000) : 90000
    })()
    // 出字后内容空闲上限（默认 120s；FREEROUTE_CONTENT_IDLE_SECONDS 可覆盖，供测试缩短）。
    const CONTENT_IDLE_MS = (function () {
      const env = (typeof process === 'object' && process !== null && process.env) ? process.env : {}
      const v = Number(env.FREEROUTE_CONTENT_IDLE_SECONDS)
      return (env.FREEROUTE_CONTENT_IDLE_SECONDS !== undefined && isFinite(v) && v > 0) ? Math.round(v * 1000) : 120000
    })()

    // 首 token 耗时记账（按「上游|模型」）：auto 链在每层内把慢的提供方沉到
    // 层尾。首 token 超时按超时值记入。只看最近 SLOW_MEMORY_MS 内的样本，
    // 过期后慢提供方回到原位重新试，网关恢复了也能回来。
    // 「慢」= 首 token 超过超时阈值的一半（默认 45s）；超时关闭时按 45s。
    const SLOW_TTFT_MS = FIRST_TOKEN_MS > 0 ? Math.round(FIRST_TOKEN_MS / 2) : 45000
    const SLOW_MEMORY_MS = 30 * 60 * 1000
    const firstTokenStats = new Map() // 'upstream|model' -> { ewmaMs, at }
    function noteFirstToken(upstreamId, model, ms) {
      const k = upstreamId + '|' + model
      const prev = firstTokenStats.get(k)
      const fresh = prev && Date.now() - prev.at < SLOW_MEMORY_MS
      firstTokenStats.set(k, { ewmaMs: fresh ? Math.round(prev.ewmaMs * 0.5 + ms * 0.5) : ms, at: Date.now() })
    }
    function isSlow(upstreamId, model) {
      const e = firstTokenStats.get(upstreamId + '|' + model)
      return !!(e && Date.now() - e.at < SLOW_MEMORY_MS && e.ewmaMs > SLOW_TTFT_MS)
    }

    // 模型级门禁（MODEL_UNAVAILABLE）记 30 分钟：期间链里还有别的候选就直接
    // 跳过这款，免得每轮都先吃一次 403 再切换。
    const GATED_MEMORY_MS = 30 * 60 * 1000
    const gatedModels = new Map() // 'upstream|model' -> until
    function isGated(upstreamId, model) {
      return (gatedModels.get(upstreamId + '|' + model) || 0) > Date.now()
    }

    function candidatesSync(pool, model) {
      // auto 走 autoChain（质量/交集/容量三层排序），不在这里处理——本函数只
      // 负责「点名某个模型」的派发顺序：同 id 优先，其次提供该模型的其他上游。
      const slash = model.indexOf('/')
      if (slash > 0) {
        const pid = model.slice(0, slash)
        const suffix = model.slice(slash + 1)
        const primary = pool.filter(function (u) { return u.id === pid })
        const others = pool.filter(function (u) { return u.id !== pid && mergedModels(u).some(function (m) { return m.id === suffix }) })
        return primary.concat(others).map(function (u) { return { upstream: u, model: suffix } })
      }
      const exact = pool.filter(function (u) { return mergedModels(u).some(function (m) { return m.id === model }) }).map(function (u) { return { upstream: u, model: model } })
      if (exact.length > 0) return exact
      // 通用别名：deepseek-3.5-flash -> 各提供该模型的上游真实 id（保持优先级序）
      const entry = buildAliasIndex().get(canonicalModelId(model))
      if (entry) {
        const out = []
        for (const u of pool) {
          for (const v of entry.via) {
            if (v.upstream === u.id) { out.push({ upstream: u, model: v.model }); break }
          }
        }
        return out
      }
      return []
    }

    // 候选的实际上下文窗口（未知返回 0）。
    function contextWindowOf(cand) {
      try {
        for (const m of mergedModels(cand.upstream)) {
          if (m.id === cand.model && m.contextWindow) return m.contextWindow
        }
      } catch (e) { }
      return 0
    }

    // ---- auto 候选链：主流度 → 同款 → 同窗 → 其他 ----
    // 目标顺序（从高到低）：
    //   ① 主流模型优先：被最多家上游同时提供的模型（交集家数 coverage）当锚点。
    //      插件观测不到「答得好不好」，被越多家网关上架的款越接近主流强模型，
    //      同款跨厂商的故障转移链也越深；同交集再看目录声明的 quality（1..5），
    //      最后按用户上游优先级。quality 只做平局裁决：用户 custom.models 会
    //      整表覆盖内置表，档位常常只在部分上游存在，拿它当第一键会让「碰巧
    //      带了档位的那家」压过真正的主流款；
    //   ② 同款模型跨厂商切换（能力不变，最无损）；
    //   ③ 窗口不低于链首的其他模型（换模型但不掉上下文）；
    //   ④ 装得下本次会话的其他模型；
    //   ⑤ 其余兜底（装不下本次会话的，沉底）。
    // 窗口一律按「这一家的这一款」判断，不用跨厂商聚合值：同款模型在不同网关
    // 的标称窗口差异很大（实测 glm-5.3-flash 32K～400K），聚合取最大会把 32K
    // 的提供方当成 400K 排到链首。

    // 本次请求的上下文占用粗估（token）。只用于分层排序，不做硬校验：
    // CJK 约 1.6 字符/token，其余约 3.5 字符/token，末尾加响应预留与 10% 余量。
    function estimateContextTokens(options) {
      if (!options) return 0
      let cjk = 0
      let other = 0
      const addStr = function (s) {
        for (let i = 0; i < s.length; i++) {
          if (s.charCodeAt(i) > 0x2e80) cjk++
          else other++
        }
      }
      const addBlocks = function (blocks) {
        if (typeof blocks === 'string') { addStr(blocks); return }
        if (!Array.isArray(blocks)) return
        for (const b of blocks) {
          if (!b || typeof b !== 'object') continue
          if (typeof b.text === 'string') addStr(b.text)
          if (typeof b.arguments === 'string') addStr(b.arguments)
          if (typeof b.content === 'string') addStr(b.content)
          else if (Array.isArray(b.content)) addBlocks(b.content)
          if (b.type === 'image' || b.type === 'image_url') other += 1024
        }
      }
      if (typeof options.system === 'string') addStr(options.system)
      for (const m of (options.messages || [])) addBlocks(m && m.content)
      if (Array.isArray(options.tools) && options.tools.length > 0) addStr(JSON.stringify(options.tools))
      const tokens = cjk / 1.6 + other / 3.5
      if (!(tokens > 0)) return 0
      const reserve = Number(options.maxTokens) > 0 ? Math.min(Number(options.maxTokens), 8192) : 4096
      return Math.ceil(tokens * 1.1) + reserve
    }

    // 一家上游可参与 auto 的模型：默认模型 + 全部免费模型（去重，顺序即优先）。
    // 只算免费款是刻意的——auto 的承诺是「免费额度内自动切换」，付费模型只在
    // 被点名（freeroute/<id> 或通用名）时才派发。
    function eligibleModels(u) {
      const out = []
      const seen = {}
      const def = defaultModelFor(u)
      const list = mergedModels(u)
      const push = function (m) {
        if (!m || !m.id || seen[m.id]) return
        seen[m.id] = true
        out.push(m)
      }
      for (const m of list) { if (m.id === def) push(m) }
      for (const m of list) { if (m.free === true) push(m) }
      return out
    }

    // 免费自动路由（openrouter/free、orcarouter/free 等）归一后都叫 free，但
    // 背后是各家各自挑的模型，不是「同款」：按上游隔离，不参与交集计数。
    const META_MODEL_IDS = new Set(['free', 'router'])
    function aggKey(u, modelId) {
      const cid = canonicalModelId(modelId)
      return META_MODEL_IDS.has(cid) ? u.id + '/' + cid : cid
    }

    // 池内按 canonical 模型名聚合：coverage = 提供该款的上游家数，quality 取
    // 各家声明最高值；providers 保留各家自己的窗口与池内优先级（rank）。
    function modelAggregates(pool) {
      const map = new Map()
      for (let ui = 0; ui < pool.length; ui++) {
        const u = pool[ui]
        for (const m of eligibleModels(u)) {
          const cid = aggKey(u, m.id)
          if (!cid || cid === 'auto') continue
          let a = map.get(cid)
          if (!a) {
            a = { cid: cid, quality: 0, coverage: 0, providers: [], order: map.size }
            map.set(cid, a)
          }
          const q = Number(m.quality) || 0
          if (q > a.quality) a.quality = q
          if (!a.providers.some(function (p) { return p.upstream.id === u.id })) {
            a.providers.push({ upstream: u, model: m.id, window: Number(m.contextWindow) || 0, rank: ui })
          }
        }
      }
      for (const a of map.values()) a.coverage = a.providers.length
      return map
    }

    // 模型间排序：交集家数 → 质量档 → 首次出现序（即用户上游优先级）。
    function byMainstream(x, y) {
      if (y.coverage !== x.coverage) return y.coverage - x.coverage
      if (y.quality !== x.quality) return y.quality - x.quality
      return x.order - y.order
    }

    // 同款内的提供方排序：窗口大的在前（同款能力相同，唯一差别就是装得下多少，
    // 链首窗口还决定 auto 上报给 dsh 的窗口——32K 的提供方排第一会让 dsh 按
    // 32K 压缩会话），窗口未知的排在已知之后，同窗再按用户上游优先级。
    function byProviderWindow(x, y) {
      if (!x.window !== !y.window) return x.window ? -1 : 1
      if (y.window !== x.window) return y.window - x.window
      return x.rank - y.rank
    }

    let lastAnchorNote = ''
    function noteAnchor(a, head, counts) {
      const sig = a.cid + '|' + a.coverage + '|' + a.quality + '|' + (head ? head.upstream.id + '/' + head.window : '') + '|' + counts.join(',')
      if (sig === lastAnchorNote) return
      lastAnchorNote = sig
      log('[freeroute] auto 锚点 → ' + a.cid + '（交集 ' + a.coverage + ' 家 · 质量 ' + a.quality
        + (head ? ' · 链首 ' + head.upstream.id + ' 窗口 ' + head.window : '') + '）'
        + '；候选 同款 ' + counts[0] + ' / 同窗 ' + counts[1] + ' / 够容量 ' + counts[2] + ' / 兜底 ' + counts[3])
    }

    // auto 的全部候选，按层输出（同款模型的提供方按各自窗口分层，可能跨层；
    // 只有锚点层内同款提供方是连续的）：
    //   ① 锚点模型、装得下本次会话的提供方（窗口大的在前）
    //   ② 其他模型中窗口不低于链首的提供方
    //   ③ 其他模型中装得下本次会话的提供方
    //   ④ 装不下本次会话的（含锚点自己的小窗提供方）
    // floor 是本次请求的粗估占用，只用来做「装不装得下」的硬分层。进程级粘性
    // 窗口（lastServedWindow）不进 floor——那会让一次 1M 服务把之后所有会话
    // 都锁到 1M 款上、压过主流度；它只在交集与质量都打平时裁决锚点：链首窗口
    // 就是 auto 上报给 dsh 的窗口，同分时别从大窗跌回小窗，否则 dsh 按小窗
    // 压缩会话、会话永远长不到能触发 floor 的长度（压缩风暴根因 D）。
    // 链本身不截断；MAX_CHAIN 在 chaseChain 里只数「真正发起的尝试」：逐条
    // 试错会把首字延迟抬到不可接受，但因上游级失败被整家跳过的候选不占名额——
    // 否则一家模型多的上游（OpenRouter 十几款）鉴权失败就会把名额全部吃光。
    const MAX_CHAIN = 12
    function autoChain(pool, floor) {
      const agg = modelAggregates(pool)
      if (agg.size === 0) return []
      const fits = function (p) { return !(floor > 0) || p.window === 0 || p.window >= floor }
      const all = Array.from(agg.values())
      // 锚点只在「至少一家装得下」的模型里挑；全都装不下才退回全量。
      let pickFrom = all.filter(function (a) { return a.providers.some(fits) })
      if (pickFrom.length === 0) pickFrom = all
      // 锚点：交集 → 质量 → 能否保住粘性窗口 → 原首选（池首上游的默认模型，
      // 含学到的可用模型 goodModel）→ 用户优先级。
      const reach = function (a) {
        let w = 0
        for (const p of a.providers) {
          if (!fits(p)) continue
          if (!p.window) return Infinity
          if (p.window > w) w = p.window
        }
        return w
      }
      const keeps = function (a) { return !(lastServedWindow > 0) || reach(a) >= lastServedWindow ? 1 : 0 }
      const seed = agg.get(aggKey(pool[0], defaultModelFor(pool[0])))
      const anchor = pickFrom.slice().sort(function (x, y) {
        if (y.coverage !== x.coverage) return y.coverage - x.coverage
        if (y.quality !== x.quality) return y.quality - x.quality
        const kx = keeps(x)
        const ky = keeps(y)
        if (ky !== kx) return ky - kx
        if ((x === seed) !== (y === seed)) return x === seed ? -1 : 1
        return x.order - y.order
      })[0]

      const tiers = [[], [], [], []]
      const anchorProviders = anchor.providers.slice().sort(byProviderWindow)
      for (const p of anchorProviders) (fits(p) ? tiers[0] : tiers[3]).push(p)
      const headWindow = tiers[0].length > 0 ? tiers[0][0].window : 0
      const others = all.filter(function (a) { return a !== anchor }).sort(byMainstream)
      for (const a of others) {
        for (const p of a.providers.slice().sort(byProviderWindow)) {
          if (!fits(p)) tiers[3].push(p)
          else if (!headWindow || !p.window || p.window >= headWindow) tiers[1].push(p)
          else tiers[2].push(p)
        }
      }
      // 层内把首 token 慢的提供方沉到层尾（稳定排序，不跨层、不删除）：排队
      // 数分钟的免费网关不再长期占着链首，首 token 超时也就不必每次都等满。
      for (let t = 0; t < tiers.length; t++) {
        const fast = tiers[t].filter(function (p) { return !isSlow(p.upstream.id, p.model) })
        if (fast.length !== tiers[t].length) {
          tiers[t] = fast.concat(tiers[t].filter(function (p) { return isSlow(p.upstream.id, p.model) }))
        }
      }
      const chain = []
      const used = new Set()
      for (const tier of tiers) {
        for (const p of tier) {
          const k = p.upstream.id + '|' + p.model
          if (used.has(k)) continue
          used.add(k)
          chain.push({ upstream: p.upstream, model: p.model, window: p.window })
        }
      }
      noteAnchor(anchor, tiers[0][0] || null, tiers.map(function (t) { return t.length }))
      return chain
    }

    // 最近一次成功服务的上下文窗口（粘性基准）。会话在大窗口上游上积累出
    // 长上下文后，即便大窗上游临时冷却、首选换人，也不应让分层基准跌落——
    // 否则下个请求又切回小窗上游，压缩风暴跨请求复发。任何一次在小窗上游
    // 上的成功服务都会自然重置该值（小 → 大方向安全，无需干预）。
    let lastServedWindow = 0

    // 上下文窗口分层（压缩风暴根因 D）：基准 W = max(首选候选窗口, 粘性窗口)，
    // 窗口 >= W（或未知）的候选保持原优先序在前，窗口 < W 的候选整体沉底。
    // 动机：dsh 按上报窗口管理会话压缩，会话在大窗口上游上积累出较长上下文
    // 后，若故障转移直接切到小窗口上游，剩余上下文放不下 → 每步触发压缩 →
    // 压缩蒸发工作集 → 重读 → 再压缩（实测 71 分钟 82 次压缩、零净进展）。
    // 分层后只有同窗/更大窗候选全部失败才会降级到小窗口候选；候选只是沉底
    // 不是删除，全部大窗候选不可用时小窗候选仍按原顺序兜底。auto 上报窗口
    // 取分层后链首的窗口，与实际可用候选一致且跨请求稳定。
    let lastTierNote = ''
    function tierByContextWindow(cands) {
      if (cands.length < 2) return cands
      const base = Math.max(contextWindowOf(cands[0]), lastServedWindow)
      if (!base) return cands
      const same = []
      const smaller = []
      for (const c of cands) {
        const w = contextWindowOf(c)
        if (!w || w >= base) same.push(c)
        else smaller.push(c)
      }
      if (smaller.length === 0 || same.length === 0) return cands
      // 只有真的发生重排（小窗候选原本排在大窗候选之前）才记日志，且签名
      // 变化才记一次，避免每请求刷屏。
      let seenSame = false
      let changed = false
      for (const c of cands) {
        if (smaller.indexOf(c) >= 0) {
          if (seenSame) { changed = true; break }
        } else {
          seenSame = true
        }
      }
      if (changed) {
        const note = smaller.map(function (c) { return c.upstream.id + '/' + c.model + '(' + contextWindowOf(c) + ')' }).join(', ')
        const sig = base + '|' + note
        if (sig !== lastTierNote) {
          lastTierNote = sig
          log('[freeroute] 候选链按上下文窗口分层：基准 ' + base + '，小窗候选沉底 → ' + note + '（同窗候选全部失败才会降级到它们）')
        }
      }
      return same.concat(smaller)
    }

    async function candidatesFor(model, need) {
      const enabled = orderedUpstreams().filter(function (u) { return isEnabled(u.id) })
      const keyed = []
      for (const u of enabled) { if (await hasCredential(u)) keyed.push(u) }
      if (keyed.length === 0) return []
      const healthy = keyed.filter(function (u) { return !cooling(u.id) })
      const pool = healthy.length > 0 ? healthy : keyed.slice().sort(function (a, b) { return ((health.get(a.id) || {}).cooldownUntil || 0) - ((health.get(b.id) || {}).cooldownUntil || 0) })
      // auto 的容量下限只用本次请求的粗估占用（见 autoChain）；点名模型仍走
      // 原有的粘性窗口分层。
      if (model === 'auto') return autoChain(pool, Number(need) || 0)
      return tierByContextWindow(candidatesSync(pool, model))
    }

    // auto 的上报上下文窗口（根因 A）：让 dsh 按候选链实际首选模型管理会话，
    // 不再写死 32768。dsh 用该值决定何时压缩会话——之前 auto 恒报 32768，而
    // 实际首选模型多为 128K+，导致稍长会话就被压缩裁剪（上下文经常断、agent
    // 记不住进度、反复重做、看起来像死循环）。取首选候选的窗口；候选为空时
    // 回退到已就绪上游的最大窗口；仍未知才 32768。
    async function autoContextWindow() {
      try {
        // resolveModel 拿不到本次会话的长度，用上一次 auto 派发的粗估占用代替
        // ——这是进程级近似，不区分会话：新会话首轮可能沿用上个会话的占用而多报
        // 窗口，派发时按真实 need 重算 floor，不会把会话塞进装不下的模型。
        const cands = await candidatesFor('auto', lastAutoNeed)
        if (cands.length > 0) {
          const headWin = cands[0].window || contextWindowOf(cands[0])
          if (headWin) return headWin
        }
        let max = 0
        for (const u of orderedUpstreams()) {
          if (!isEnabled(u.id)) continue
          if (!(await hasCredential(u))) continue
          for (const m of mergedModels(u)) {
            if (m.contextWindow && m.contextWindow > max) max = m.contextWindow
          }
        }
        return max || 32768
      } catch (e) {
        return 32768
      }
    }

    // 上游级失败：换这家的其他模型也没用（Key 全被限流/鉴权失败/网络不通），
    // 立即冷却并跳过链里这家剩下的候选。
    const UPSTREAM_LEVEL_CODES = new Set(['RATE_LIMIT', 'AUTH', 'MISSING_CREDENTIAL', 'TRANSPORT'])

    // 沿候选链逐个尝试：出字前失败换下一家，出字后失败直接上抛。
    // auto 链按「同款跨厂商」排列，同一家的模型往往不相邻；冷却判断看的是
    // 「链里后面还有没有这家」而不只是下一个，否则一个模型下线就会把整家冷却。
    async function* chaseChain(cands, options, maxAttempts) {
      let lastErr = null
      const dead = new Set()
      let attempts = 0
      for (let i = 0; i < cands.length; i++) {
        const cand = cands[i]
        if (dead.has(cand.upstream.id)) continue
        if (isGated(cand.upstream.id, cand.model) && cands.slice(i + 1).some(function (c) { return !dead.has(c.upstream.id) && !isGated(c.upstream.id, c.model) })) continue
        if (maxAttempts > 0 && attempts >= maxAttempts) break
        attempts++
        const sameUpNext = !!(cands[i + 1] && cands[i + 1].upstream.id === cand.upstream.id)
        const sameUpLater = cands.slice(i + 1).some(function (c) { return c.upstream.id === cand.upstream.id })
        const suppress = function (e) { return sameUpLater && !UPSTREAM_LEVEL_CODES.has(String((e && e.code) || '')) }
        // 后面已无可试候选时首 token 放宽到 PRE_CONTENT_MAX_MS：没有退路，等慢
        // 上游总好过直接失败（但不无限等）。
        const lastTry = (maxAttempts > 0 && attempts >= maxAttempts) ||
          !cands.slice(i + 1).some(function (c) { return !dead.has(c.upstream.id) })
        let produced = false
        let emptyFinish = null
        try {
          for await (const ck of attempt(cand.upstream, cand.model, options, { suppressCooldown: suppress, firstTokenMs: lastTry ? PRE_CONTENT_MAX_MS : FIRST_TOKEN_MS })) {
            if (DELTA_TYPES.indexOf(ck.type) >= 0) produced = true
            if (ck.type === 'finish' && (!ck.reason || ck.reason.kind === 'error') && !produced) {
              // 上游异常终止（如空响应）且尚未产出任何内容：视为该次尝试失败，
              // 不把错误 finish 下发，改为切换下一家候选。
              const failure = (ck.reason && ck.reason.failure) || {}
              emptyFinish = mkFail(failure.message || '上游异常终止', failure.code || 'EMPTY_RESPONSE')
              break
            }
            yield ck
          }
          if (emptyFinish) {
            recordFailure(cand.upstream.id, emptyFinish, sameUpLater)
            lastErr = emptyFinish
            const nxt0 = cands[i + 1]
            if (nxt0) log('[freeroute] 上游 ' + cand.upstream.id + ' 模型 ' + cand.model + ' 空响应(' + String(emptyFinish.code) + ')，切换到 ' + (sameUpNext ? '同上游备选 ' + nxt0.model : nxt0.upstream.id))
            continue
          }
          return
        } catch (e) {
          lastErr = e
          if (options.signal && options.signal.aborted) throw e
          if (produced) {
            // 出字后中断无法切换（会重复输出），整轮失败——此前这里不留日志，
            // 只能从 dsh 会话反推是哪家上游断的。
            log('[freeroute] 上游 ' + cand.upstream.id + ' 模型 ' + cand.model + ' 出字后中断(' + String(e && e.code) + ')，无法切换：' + emsg(e))
            throw e
          }
          if (UPSTREAM_LEVEL_CODES.has(String((e && e.code) || ''))) dead.add(cand.upstream.id)
          if (String((e && e.code) || '') === 'MODEL_UNAVAILABLE') gatedModels.set(cand.upstream.id + '|' + cand.model, Date.now() + GATED_MEMORY_MS)
          const nxt = cands[i + 1]
          if (nxt) log('[freeroute] 上游 ' + cand.upstream.id + ' 模型 ' + cand.model + ' 失败(' + String(e && e.code) + ')，切换到 ' + (sameUpNext ? '同上游备选 ' + nxt.model : nxt.upstream.id))
          if (String((e && e.code) || '') === 'SERVER') scheduleReprobe(cand.upstream.id)
        }
      }
      throw lastErr || mkFail('全部候选上游均失败', 'NO_UPSTREAM')
    }

    // 上一次 auto 派发的上下文占用粗估，供 autoContextWindow 对齐链首。
    let lastAutoNeed = 0

    async function* failoverStream(options) {
      const isAuto = options.model === 'auto'
      const need = estimateContextTokens(options)
      if (isAuto) lastAutoNeed = need
      const cands = await candidatesFor(options.model, need)
      if (cands.length === 0 && isAuto) {
        throw mkFail('没有可用的免费上游：请先在 设置 → freeroute 中启用并配置至少一个 API Key', 'NO_UPSTREAM')
      }
      let primaryErr = null
      if (cands.length > 0) {
        let yielded = false
        try {
          for await (const ck of chaseChain(cands, options, isAuto ? MAX_CHAIN : 0)) { yielded = true; yield ck }
          return
        } catch (e) {
          if (options.signal && options.signal.aborted) throw e
          // 已产出内容的中途失败不能降级（会重复输出），原样上抛
          if (yielded) throw e
          primaryErr = e
          // 请求本身的问题（取消/不支持的内容）换哪家上游也没用
          const code = String((e && e.code) || '')
          if (code === 'ABORTED' || code === 'UNSUPPORTED_CONTENT') throw e
          if (isAuto) throw e
        }
      }
      // 单模型兜底：候选全挂（提供同一模型的多家厂商同时故障并不少见）、
      // 或该模型的提供方全部在冷却而无候选时，降级到 auto 链继续跑。
      // 用户选单个模型表达的是「偏好」，不是「宁可失败也不用别家」。
      const tried = new Set()
      for (const c of cands) tried.add(c.upstream.id + '|' + c.model)
      const fb = (await candidatesFor('auto', need)).filter(function (c) { return !tried.has(c.upstream.id + '|' + c.model) })
      if (fb.length === 0) {
        // 原始错误比笼统的 NO_UPSTREAM 更有诊断价值
        if (primaryErr) throw primaryErr
        throw mkFail('没有可用的免费上游：当前没有任何已启用并配置 API Key 的上游（或全部候选都在冷却）。请先在 设置 → freeroute 中启用并配置至少一个 API Key', 'NO_UPSTREAM')
      }
      if (!isAuto) {
        // 固定模型降级时在日志里明确原因：无候选（通常该模型无上游提供/未配
        // Key/全在冷却）vs 全部候选失败，减少用户盲目试模型（根因 B 诊断）。
        const reason = cands.length === 0
          ? '无任何已启用且配 Key 的上游提供该模型'
          : '全部候选失败'
        log('[freeroute] 模型 ' + options.model + '：' + reason + '，降级 auto 兜底（' + fb.length + ' 个候选）')
      }
      for await (const ck of chaseChain(fb, options, MAX_CHAIN)) yield ck
    }

    const adapter = {
      providerInfo: function (provider) { return { id: provider, name: 'FreeRoute 免费模型' } },
      // 按 dsh 插件文档（@deepseek-ai/dsh-llm-retry）设置 per-provider 重试策略。
      // 适配器在 registerAdapter() 时通过 providerRetryPolicy(provider) 捕获一次，
      // 省略则退回 dsh-llm-retry 的 normal 默认（5 次、500ms→10s）。
      // normal mode + 显式 retryableCodes：只重试瞬时错误。freeroute 内部已有
      // 完整故障转移链（轮换 Key → 切上游 → auto 兜底），外层重试只需覆盖
      // 「整条链瞬时抖动」（限流/超时/5xx/空响应），maxRetries 取 2 避免请求量
      // 按候选数成倍放大。
      // 注意不要用 always mode：免费池耗尽（QUOTA/AUTH）或未配置 Key
      // （NO_UPSTREAM/MISSING_CREDENTIAL）时 freeroute 抛的是永久性错误码，
      // always 会无上限地重试这些不可能成功的请求，且冷却后候选为空，
      // 每轮快速失败成 NO_UPSTREAM 仍被无限重试，请求永远挂起且无报错 surfaced。
      providerRetryPolicy: function () {
        // 必须是「已解析」形状（退避三项在顶层），不能塞进 backoff 子对象：
        // 宿主只在适配器返回 undefined 时才跑 resolveRetryPolicy()，返回值原样进
        // 注册表（dsh-llm prepareRoutes）。嵌套写法会让 policy.initialDelayMs 为
        // undefined → dsh-llm-retry 的 localDelay 算出 NaN → 追加 llm/retry 事件时
        // 被 JSON 校验拒掉（"carries non-JSON-serializable data"），整轮直接失败。
        return Object.freeze({
          mode: 'normal',
          maxRetries: 2,
          retryableCodes: Object.freeze(['EMPTY_RESPONSE', 'RATE_LIMIT', 'SERVER', 'TIMEOUT', 'TRANSPORT']),
          initialDelayMs: 1000,
          maxDelayMs: 30000,
          jitterRatio: 0.2
        })
      },
      // dsh ≥0.2 的 LlmAdapter 基类新增了 imageRequestPricing / imageRequestTarget
      // （都有默认实现），但 LlmRuntime 是**无条件**调用
      // adapters.get(p)?.adapter.imageRequestPricing(p, m)——可选链只护 adapter
      // 本身，不护方法，普通对象字面量适配器少一个方法就抛
      // "imageRequestPricing is not a function"。它挂在 token-meter 的每条消息
      // 计价路径上（measure 里必调），所以模型切到 freeroute 时宿主重建请求头
      // 顺带压缩上下文就炸成 MODEL_SWITCH_COMPACTION_FAILED。这里补基类默认语义：
      // 不声明图片计价（返回 undefined，消费方回落到自己的中性估算）、
      // 图片投影按原尺寸透传（我们不缩放图片，出站 url 原样透传）。
      imageRequestPricing: function () { return undefined },
      imageRequestTarget: function (_provider, _model, image) {
        return { width: image.width, height: image.height, maxBytes: image.bytes }
      },
      listModels: async function () {
        // 只展示「免费且可用」：auto -> 免费模型（通用名，跨上游合并去重）。
        // 未配 Key 上游的模型不展示（选了也用不了）；付费模型不进选择器，
        // 但显式指定（freeroute/<id> 或通用名）仍可派发，见 candidatesSync。
        maybeReloadConfig()
        // 模态声明：auto 不声明（未知 = 允许附图，路由失败再自动切换）；
        // 单个免费模型仅在来源明确声明支持图片时带上 ['text','image']。
        const out = [{ provider: ROUTE, id: 'auto', name: '⚡ Auto（自动切换）', description: '优先多家共有的主流模型，失败先换同款的其他上游，再换窗口相当的其他模型' }]
        // showModels: 'auto-only' —— 选择器只留 auto（issue #10）。免费模型轮换频繁，
        // 只想跑 failover 链的用户不需要它们铺满列表；显式指定 freeroute/<id> 仍可派发。
        if (userConfig.showModels === 'auto-only') return out
        const readySet = await readyUpstreamIdSet()
        const freeList = []
        for (const entry of buildAliasIndex().values()) {
          if (entry.free !== true) continue
          const viaReady = entry.via.filter(function (v) { return readySet.has(v.upstream) })
          if (viaReady.length === 0) continue
          freeList.push(withModalities({ provider: ROUTE, id: entry.id, name: entry.name || entry.id, description: '免费模型 · ' + viaReady.length + ' 家上游 · 失效自动切换' }, entry))
        }
        const byId = function (a, b) { return a.id < b.id ? -1 : a.id > b.id ? 1 : 0 }
        freeList.sort(byId)
        return out.concat(freeList)
      },
      resolveModel: async function (provider, model) {
        // auto 不再写死 32768：按当前候选链首选模型上报真实窗口（根因 A）。
        // 否则 dsh 永远按 32K 管理会话，稍长对话就被压缩裁剪、上下文经常断。
        // 模态不声明（未知）：用户在 auto 下发图不会被宿主拦下，具体上游不
        // 识图时由 4xx → 候选链自动换模型/换上游。
        if (model === 'auto') {
          return { provider: ROUTE, id: model, name: '⚡ Auto（自动切换）', context: { contextWindow: await autoContextWindow() } }
        }
        let found = null
        const slash = model.indexOf('/')
        if (slash > 0) {
          const pid = model.slice(0, slash)
          const suffix = model.slice(slash + 1)
          for (const u of orderedUpstreams()) {
            if (u.id !== pid) continue
            for (const m of mergedModels(u)) { if (m.id === suffix) { found = m; break } }
          }
        }
        if (!found) {
          const entry = buildAliasIndex().get(canonicalModelId(model))
          if (entry) {
            let cw = entry.contextWindow
            if (!cw && entry.via.length > 0) {
              // 目录未带窗口时，取各提供方实际窗口最大值上报，避免一律回退
              // 32768 把会话按 32K 过度压缩（根因 A 辅助路径）。
              for (const v of entry.via) {
                for (const u of orderedUpstreams()) {
                  if (u.id !== v.upstream) continue
                  for (const m of mergedModels(u)) {
                    if (m.id === v.model && m.contextWindow && m.contextWindow > (cw || 0)) cw = m.contextWindow
                  }
                }
              }
            }
            found = { name: entry.name, contextWindow: cw, free: entry.free, inputModalities: entry.inputModalities }
          }
        }
        if (!found) {
          for (const u of orderedUpstreams()) {
            for (const m of mergedModels(u)) { if (m.id === model) { found = m; break } }
            if (found) break
          }
        }
        if (found) {
          return withModalities({ provider: ROUTE, id: model, name: found.name || model, context: { contextWindow: found.contextWindow || 32768 } }, found)
        }
        return { provider: ROUTE, id: model, name: model, context: { contextWindow: 32768 } }
      },
      // dsh 的 LlmAdapter 契约要求 prepareCall（基类有默认实现，但普通对象
      // 字面量适配器必须自带）：把模型元数据与本次分发的流入口绑定到同一代。
      prepareCall: async function (provider, model, signal) {
        return {
          model: await adapter.resolveModel(provider, model, signal),
          stream: function (options) { return failoverStream(options) }
        }
      },
      stream: function (options) { return failoverStream(options) }
    }

    function collectFrom(gen) {
      let text = ''
      let usage = null
      let finish = null
      const toolCalls = []
      async function run() {
        for await (const ck of gen) {
          if (ck.type === 'text-delta') text += ck.text
          if (ck.type === 'usage') usage = ck.usage
          if (ck.type === 'finish') finish = ck.reason
          if (ck.type === 'block-end' && ck.block && ck.block.type === 'tool-call') toolCalls.push(ck.block)
        }
        return { text: text, usage: usage, finish: finish, toolCalls: toolCalls }
      }
      return run()
    }

    async function testUpstream(id) {
      let up = null
      for (const u of orderedUpstreams()) { if (u.id === id) { up = u; break } }
      if (!up) return { ok: false, error: '未知上游: ' + id }
      // 逐个试模型级候选（默认 + 备选免费款）：单个模型不可用时换模型而不是
      // 直接判死刑；成功后 goodModel 会记住真正可用的那个（自动成为新默认）。
      const tryModels = modelCandidatesFor(up)
      if (tryModels.length === 0) return { ok: false, error: '该上游没有可用模型' }
      const startedAt = Date.now()
      let procRef = null
      let timedOut = false
      const disposer = timer.timeout(function () {
        timedOut = true
        if (procRef) { try { procRef.terminate() } catch (e) { } }
      }, 25000)
      let lastErr = null
      try {
        for (let i = 0; i < tryModels.length; i++) {
          const model = tryModels[i]
          const isLast = i === tryModels.length - 1
          try {
            const gen = attempt(up, model, { provider: ROUTE, model: id + '/' + model, messages: [{ id: 'fr-test', role: 'user', content: [{ type: 'text', text: '请只回复: pong' }], source: { kind: 'user' } }], maxTokens: 16 }, { onProc: function (p) { procRef = p }, suppressCooldown: !isLast })
            const r = await collectFrom(gen)
            return { ok: true, model: model, latencyMs: Date.now() - startedAt, preview: r.text.trim().slice(0, 80), tried: tryModels.slice(0, i + 1) }
          } catch (e) { lastErr = e }
        }
        return { ok: false, model: tryModels[0], latencyMs: Date.now() - startedAt, error: timedOut ? '测试超时（25s）' : (emsg(lastErr) + ' [' + String(lastErr && lastErr.code) + ']'), tried: tryModels }
      } finally { try { disposer() } catch (e) { } }
    }

    async function rawGet(url, timeoutMs, headers, proxy) {
      const curl = await ensureCurl()
      return new Promise(function (resolve, reject) {
        let settled = false
        let proc = null
        const dispose = timer.timeout(function () {
          if (settled) return
          settled = true
          try { if (proc) proc.terminate() } catch (e) { }
          reject(mkFail('下载超时（' + timeoutMs + 'ms）', 'TIMEOUT'))
        }, timeoutMs)
        function finish(fn, value) {
          if (settled) return
          settled = true
          try { dispose() } catch (e) { }
          fn(value)
        }
        try {
          const argv = [curl, '-sS', '-L', '--connect-timeout', '12']
          // 代理参数必须在 URL 之前（argv 解析按顺序取最后一个 http 开头项）
          if (proxy) argv.push('--proxy', String(proxy))
          for (const pair of Object.entries(headers || {})) argv.push('-H', pair[0] + ': ' + pair[1])
          argv.push(url, '-w', TRAILER)
          proc = subprocess.spawn({ argv: argv, cwd: freerouteSpawnCwd(), stdio: { stdin: 'ignore', stdout: 'pipe', stderr: { maxBytes: 2048 } }, graceMs: 3000 })
        } catch (e) {
          finish(reject, mkFail('curl 启动失败: ' + emsg(e), 'TRANSPORT'))
          return
        }
        const dec = new TextDecoder()
        let out = ''
        ;(async function () {
          try {
            for await (const b of proc.stdout) {
              out += dec.decode(b, { stream: true })
              if (out.length > 8388608) throw mkFail('目录超过 8MB 上限', 'INVALID_CATALOG')
            }
            out += dec.decode()
            let errTail = ''
            try {
              const r = proc.collected.stderr && proc.collected.stderr.readFrom(0)
              if (r) errTail = String(r.text || '').trim().slice(0, 200)
            } catch (e) { }
            let exit = null
            try { exit = await proc.done } catch (e) { exit = null }
            const m = /__FREEROUTE_HTTP_(\d{3})__/.exec(out)
            const status = m ? Number(m[1]) : 0
            const body = out.replace(/__FREEROUTE_HTTP_\d{3}__/, '').trim()
            finish(resolve, { status: status, body: body, errTail: errTail, exitCode: exit && exit.exitCode })
          } catch (e) {
            finish(reject, (e instanceof Error) ? e : mkFail(emsg(e), 'TRANSPORT'))
          }
        })()
      })
    }

    async function syncCatalog() {
      // 主源：用户显式配置的 remoteUrl，否则内置默认（config.freetokenbox.com）。
      // 仅在「使用内置默认主源」时挂备份源 freeroute-catalog.pages.dev：
      // 用户若显式配置其它源，则尊重其选择，失败时直接报错而不静默切换。
      const configured = userConfig.catalog && userConfig.catalog.remoteUrl
      const primary = configured || DEFAULT_CATALOG_URL
      const candidates = configured ? [primary] : [primary, BACKUP_CATALOG_URL]
      let lastErr = ''
      for (let i = 0; i < candidates.length; i++) {
        const url = candidates[i]
        try {
          const r = await rawGet(url, 30000)
          if (r.status !== 0 && (r.status < 200 || r.status >= 300)) throw mkFail('目录下载失败 HTTP ' + r.status + (r.errTail ? ' · ' + r.errTail : ''), 'HTTP_' + r.status)
          const parsed = parseCatalog(r.body)
          // 增量合并（按厂商 id 逐家对比）：只更新远端有变更的条目，远端撤下的
          // 条目从远端层移除。同步永不写 userConfig —— 本地启停/隐藏/自定义
          // 上游原样保留，不会全量覆盖。
          const nextIds = new Set()
          for (const e of parsed.entries) nextIds.add(e.id)
          let added = 0
          let changed = 0
          for (const e of parsed.entries) {
            const prev = remoteUpstreams.get(e.id)
            if (prev === undefined) { remoteUpstreams.set(e.id, e); added += 1 }
            else if (JSON.stringify(prev) !== JSON.stringify(e)) { remoteUpstreams.set(e.id, e); changed += 1 }
          }
          let dropped = 0
          for (const id of Array.from(remoteUpstreams.keys())) {
            if (!nextIds.has(id)) { remoteUpstreams.delete(id); dropped += 1 }
          }
          // 目录自带 apikey 列表 -> 整环写入凭据（KEY / KEY_2 …，多余旧编号清掉）
          let imported = 0
          for (const e of parsed.entries) {
            if (!Array.isArray(e.apikeys) || e.apikeys.length === 0) continue
            try {
              const refs = keyRefsFor(e)
              for (let k = 0; k < e.apikeys.length; k++) await credentials.set(refs[k], e.apikeys[k])
              for (let k = e.apikeys.length; k < refs.length; k++) { try { await credentials.unset(refs[k]) } catch (e2) { } }
              imported += 1
            } catch (e2) { }
          }
          catalogMeta.lastSyncAt = Date.now()
          catalogMeta.lastCount = parsed.entries.length
          catalogMeta.lastFormat = parsed.format
          catalogMeta.lastError = ''
          catalogMeta.lastSyncUrl = url
          catalogMeta.lastUsedFallback = (i > 0)
          return { ok: true, count: parsed.entries.length, format: parsed.format, imported: imported, url: url, usedFallback: i > 0, added: added, changed: changed, dropped: dropped }
        } catch (e) {
          lastErr = emsg(e)
          // 还有备份源可试：记录并继续；否则在此源失败处收尾
          if (i < candidates.length - 1) {
            log('[freeroute] 主源 ' + url + ' 同步失败（' + lastErr + '），尝试备份源…')
            continue
          }
          catalogMeta.lastError = lastErr
          catalogMeta.lastSyncUrl = url
          catalogMeta.lastUsedFallback = false
          return { ok: false, error: lastErr }
        }
      }
      catalogMeta.lastError = lastErr || '未配置远程目录 URL'
      return { ok: false, error: catalogMeta.lastError }
    }

    async function anyReadyUpstream() {
      for (const u of orderedUpstreams()) {
        if (!isEnabled(u.id)) continue
        if (await hasCredential(u)) return true
      }
      return false
    }

    // ---- 就绪联动 ----
    // 任一已启用上游就绪（配好 Key 或免鉴权）即触发一次默认模型接管
    // （切到 ROUTE/auto）。设置 -> 模型 页的呈现由客户端完成：包装组件在
    // 标题/介绍之后插「默认 | 免费」页签（对齐插件设置页）；不再经
    // llm.registerConfigurableProviders 登记目录（那会在 DeepSeek 之后产生
    // 第二条行、编辑器还是死胡同）。
    //
    // v0.7.2 接管纪律（修复「安装后把用户原配置的默认模型清掉」）：
    // 1. 未经明确授权（explicit），只在用户从未显式配置过默认模型时接管
    //    ——settings 用户层没有 agent-default-model 时不打扰既有选择；
    // 2. 接管状态持久化（autoInjected + takeoverBackup 存入配置）：
    //    重启后关闭开关仍能恢复原默认；用户手动把默认改走则视为
    //    撤回授权，清除标记、之后不再自动接管；
    // 3. 显式把「自动接管」开关打开（explicit）= 明确授权覆盖当前默认，
    //    原值写入 takeoverBackup，关闭时恢复。
    const DEFAULT_MODEL_NS_NAME = 'agent-default-model'

    // settings 用户层是否已显式配置默认模型（读原始用户层，与组合 base 默认
    // 无关：仅用户亲手写过才算「显式配置」）
    // dsh ≤0.1.5：settings.section(ns) 直读用户层；dsh ≥0.1.7 该读 API 随
    // settings.yaml 章节一并移除，改走 describe() 的用户层投影（row.user）。
    // 必须特性检测：新版下调 section 会 throw → 静默 false → 自动接管会
    // 覆盖用户显式选择的默认模型（v0.7.2 接管纪律回归）。
    function userDefaultExplicit() {
      try {
        if (settings === undefined) return false
        if (typeof settings.section === 'function') {
          const sec = settings.section(DEFAULT_MODEL_NS_NAME)
          return !!(sec && typeof sec.provider === 'string' && sec.provider.length > 0 && typeof sec.model === 'string' && sec.model.length > 0)
        }
        if (typeof settings.describe === 'function') {
          const rows = settings.describe()
          const row = Array.isArray(rows) ? rows.find(function (r) { return r && r.ns === DEFAULT_MODEL_NS_NAME }) : null
          const u = row && row.user
          return !!(u && typeof u.provider === 'string' && u.provider.length > 0 && typeof u.model === 'string' && u.model.length > 0)
        }
      } catch (e) { }
      return false
    }

    // 持久化接管标记与原值备份（JSON 文件模式 / settings 模式）
    function persistTakeoverState(injected, backup) {
      if (injected === true) userConfig.autoInjected = true
      else delete userConfig.autoInjected
      if (backup && typeof backup.provider === 'string' && typeof backup.model === 'string') userConfig.takeoverBackup = { provider: backup.provider, model: backup.model }
      else delete userConfig.takeoverBackup
      if (configFileOk) {
        writeConfigFile()
      } else if (settings !== undefined) {
        try {
          if (injected === true) {
            const patch = { autoInjected: true }
            if (userConfig.takeoverBackup) patch.takeoverBackup = userConfig.takeoverBackup
            settings.update(NS, patch).catch(function () { })
          } else {
            // 清除标记：unset 两个内部键（settings.update 是 merge，删不掉）
            settings.mutate(NS, [
              { op: 'unset', path: ['autoInjected'] },
              { op: 'unset', path: ['takeoverBackup'] }
            ]).catch(function () { })
          }
        } catch (e) { }
      }
    }

    // 撤销注入：清掉接管写进用户层的 provider/model（回落到组合 base 默认）。
    // 只 unset 这两个键，用户自己写过的其它键（如 reasoningEffort）不动。
    async function unsetInjectedDefault() {
      const s = settings
      if (s === undefined) return
      try {
        await s.mutate(DEFAULT_MODEL_NS_NAME, [
          { op: 'unset', path: ['provider'] },
          { op: 'unset', path: ['model'] }
        ])
      } catch (e) { }
    }

    async function checkTakeover(explicit) {
      try {
        if (userConfig.autoTakeover === false && explicit !== true) return
        // 调用时再取：该服务可能晚于本插件启动
        const defaultModelSvc = ctx.get('agentDefaultModel')
        if (defaultModelSvc === undefined) return
        const sel = defaultModelSvc.currentSelection()
        // 上次接管过（持久标记）而现在默认已改走：用户手动改回了自己的
        // 选择——尊重之，清除接管标记，此后不再自动接管（显式开关除外）
        if (userConfig.autoInjected && sel && sel.provider !== ROUTE) {
          persistTakeoverState(false, null)
          if (explicit !== true) return
        }
        if (sel && sel.provider === ROUTE) { takeoverDone = true; return }
        let ready = false
        try { ready = await anyReadyUpstream() } catch (e) { }
        if (!ready) return
        // 用户已显式配置默认模型：未经明确授权（开关显式打开）不打扰
        if (explicit !== true && userDefaultExplicit()) return
        const prev = (sel && sel.provider) ? sel : null
        await defaultModelSvc.saveSelection({ provider: ROUTE, model: 'auto' })
        takeoverDone = true
        takeoverPrev = prev
        persistTakeoverState(true, prev)
        log('[freeroute] 检测到免费上游就绪，已把默认模型切到 ' + ROUTE + '/auto' + (prev ? '（原默认 ' + prev.provider + '/' + prev.model + ' 已备份，关闭自动接管可恢复）' : '（未发现显式默认模型配置）'))
      } catch (e) { }
    }
    async function buildState() {
      ensureHostBindings()
      maybeReloadConfig()
      const list = []
      let injectedNow = false
      try {
        const dsvc = ctx.get('agentDefaultModel')
        const sel0 = dsvc ? dsvc.currentSelection() : null
        injectedNow = takeoverDone && !!sel0 && sel0.provider === ROUTE
      } catch (e) { }
      let priority = 0
      for (const u of orderedUpstreams()) {
        const h = health.get(u.id) || {}
        const s = stats.get(u.id) || {}
        const cfgEnabled = isEnabled(u.id)
        const merged = mergedModels(u)
        const probe = probeCache.get(u.id)
        let freeCount = 0
        for (const m of merged) { if (m.free) freeCount++ }
        let cred = { configured: !!u.noAuth, source: null, writable: false, keys: u.noAuth ? 1 : 0 }
        if (!u.noAuth && credentials !== undefined) {
          try {
            let keys = 0
            let first = null
            for (const ref of keyRefsFor(u)) {
              const d = await credentials.describe(ref)
              if (d && d.configured) { keys += 1; if (!first) first = d }
            }
            cred = { configured: keys > 0, source: first ? (first.source || null) : null, writable: first ? !!first.writable : false, keys: keys }
          } catch (e) { }
        }
        list.push({
          id: u.id,
          name: u.name,
          source: u.source || 'builtin',
          priority: priority++,
          note: u.note || '',
          signupUrl: u.signupUrl || '',
          tutorialUrl: u.tutorialUrl || '',
          keyRef: u.keyRef,
          noAuth: !!u.noAuth,
          defaultModel: defaultModelFor(u) || '',
          enabled: cfgEnabled,
          configured: cred.configured,
          keys: cred.keys || 0,
          credSource: cred.source,
          writable: cred.writable,
          modelsCount: merged.length,
          freeCount: freeCount,
          probedAt: (probe && probe.at) || null,
          probedError: (probe && probe.error) || '',
          tutorial: TUTORIALS[u.id] || null,
          health: {
            state: cooling(u.id) ? 'cooling' : ((h.consecutiveFailures || 0) > 0 ? 'degraded' : 'up'),
            cooldownMs: Math.max(0, (h.cooldownUntil || 0) - Date.now()),
            consecutiveFailures: h.consecutiveFailures || 0,
            lastError: h.lastError || null,
            lastErrorAt: h.lastErrorAt || null,
            keyFails: (keyFailNotes.get(u.id) || []).map(function (f) { return { index: f.index, code: f.code, at: f.at } })
          },
          stats: {
            requests: s.requests || 0, ok: s.ok || 0, failed: s.failed || 0,
            tokensIn: s.tokensIn || 0, tokensOut: s.tokensOut || 0,
            lastLatencyMs: s.lastLatencyMs || null, lastUsedAt: s.lastUsedAt || null
          }
        })
      }
      // 面板与选择器同源：通用模型名 + via 平台表（哪家上游提供哪个真实模型）。
      // 与 listModels 相同的「免费且可用」过滤：未就绪上游的模型不展示。
      const readySet = await readyUpstreamIdSet()
      const models = [{ id: 'auto', name: 'Auto（自动切换）', contextWindow: null, upstream: '_', via: [] }]
      for (const entry of buildAliasIndex().values()) {
        if (entry.free !== true) continue
        const viaReady = entry.via.filter(function (v) { return readySet.has(v.upstream) })
        if (viaReady.length === 0) continue
        models.push({ id: entry.id, name: entry.name || entry.id, contextWindow: entry.contextWindow, upstream: viaReady[0].upstream, free: true, via: viaReady })
      }
      let current = null
      const defaultModelSvc = ctx.get('agentDefaultModel')
      if (defaultModelSvc !== undefined) {
        try {
          const sel = defaultModelSvc.currentSelection()
          if (sel && typeof sel.provider === 'string' && typeof sel.model === 'string') current = { provider: sel.provider, model: sel.model }
        } catch (e) { }
      }
      let requests = 0, ok = 0, failed = 0, tokensIn = 0, tokensOut = 0
      for (const s of stats.values()) { requests += s.requests; ok += s.ok; failed += s.failed; tokensIn += s.tokensIn; tokensOut += s.tokensOut }
      // 本地隐藏的上游（removed 标记）：名字从原始来源（内置/远程/自定义）取，
      // 供面板「已隐藏 N 家 · 恢复」入口使用。
      const hidden = []
      {
        const uc = userConfig.upstreams || {}
        const nameOf = function (id) {
          for (const b of BUILTIN_UPSTREAMS) { if (b.id === id) return b.name }
          const r = remoteUpstreams.get(id)
          if (r) return r.name || id
          const c = uc[id] && uc[id].custom
          return (c && c.name) || id
        }
        for (const pair of Object.entries(uc)) {
          if (pair[1] && pair[1].removed) hidden.push({ id: pair[0], name: nameOf(pair[0]) })
        }
      }
      return {
        version: VERSION,
        route: ROUTE,
        configPath: configFileOk ? configPath : '',
        settingsNs: NS,
        persistence: settings !== undefined,
        autoTakeover: userConfig.autoTakeover !== false,
        autoInjected: injectedNow,
        // 模型选择器范围：'free'（默认，auto + 全部免费模型）| 'auto-only'（只留 auto）
        showModels: userConfig.showModels === 'auto-only' ? 'auto-only' : 'free',
        globalProxy: userConfig.proxy || '',
        catalog: {
          remoteUrl: (userConfig.catalog && userConfig.catalog.remoteUrl) || DEFAULT_CATALOG_URL,
          autoRefreshMs: (userConfig.catalog && userConfig.catalog.autoRefreshMs) || 1800000,
          lastSyncAt: catalogMeta.lastSyncAt,
          lastSyncError: catalogMeta.lastError || null,
          lastCount: catalogMeta.lastCount,
          lastFormat: catalogMeta.lastFormat,
          lastSyncUrl: catalogMeta.lastSyncUrl || null,
          lastUsedFallback: catalogMeta.lastUsedFallback
        },
        currentSelection: current,
        totals: { requests: requests, ok: ok, failed: failed, tokensIn: tokensIn, tokensOut: tokensOut },
        upstreams: list,
        hiddenUpstreams: hidden,
        models: models,
        endpoint: webServer !== undefined ? { base: 'http://127.0.0.1:' + webServer.port + '/freeroute/v1' } : null
      }
    }

    function requireSettings() {
      if (settings === undefined) throw mkFail('settings 服务不可用，配置无法持久化', 'CONFIG')
      return settings
    }

    const rpc = {}
    rpc['freeroute.state'] = async function () { return buildState() }
    rpc['freeroute.set-key'] = async function (args) {
      if (credentials === undefined) return { ok: false, error: 'credentials 服务不可用' }
      const id = args && args.id
      const key = args && typeof args.key === 'string' ? args.key.trim() : ''
      if (!id || key.length === 0) return { ok: false, error: '参数不完整' }
      let target = null
      for (const u of orderedUpstreams()) { if (u.id === id) { target = u; break } }
      if (!target) return { ok: false, error: '未知上游: ' + id }
      // 多 Key 支持：换行/逗号/分号分隔的多把 Key 依次存入
      // KEY / KEY_2 / KEY_3…（至多 8 把，多账号轮换免费额度）
      const parts = key.split(/[\n,;]+/).map(function (x) { return x.trim() }).filter(function (x) { return x.length > 0 }).slice(0, 8)
      if (parts.length === 0) return { ok: false, error: '参数不完整' }
      try {
        const refs = keyRefsFor(target)
        for (let i = 0; i < parts.length; i++) await credentials.set(refs[i], parts[i])
        // 之前存过更多把的残留要清掉（set-key 整体替换 Key 环）
        for (let i = parts.length; i < refs.length; i++) { try { await credentials.unset(refs[i]) } catch (e) { } }
        // 密钥就位后立刻探测一次模型列表，让面板尽快显示完整可用模型
        try { await probeModels(target, true) } catch (e) { }
        try { await checkTakeover() } catch (e) { }
        return { ok: true, keys: parts.length }
      } catch (e) { return { ok: false, error: emsg(e) } }
    }
    rpc['freeroute.clear-key'] = async function (args) {
      if (credentials === undefined) return { ok: false, error: 'credentials 服务不可用' }
      const id = args && args.id
      let target = null
      for (const u of orderedUpstreams()) { if (u.id === id) { target = u; break } }
      if (!target) return { ok: false, error: '未知上游: ' + id }
      try {
        for (const ref of keyRefsFor(target)) { try { await credentials.unset(ref) } catch (e) { } }
        try { await checkTakeover() } catch (e) { }
        return { ok: true }
      } catch (e) { return { ok: false, error: emsg(e) } }
    }
    // 沙箱 realm 限制：settings.update/replace 只接受宿主 realm 的普通对象，
    // 沙箱内构造的对象字面量会被 isPlainObject 拒绝。因此所有配置写入都由
    // 客户端构造完整 patch（RPC args 跨 JSON 边界后即宿主对象），这里只做
    // 只读校验后原样透传；删除类操作则取 describe().user（宿主可变副本）
    // 原地改造后 replace。
    function validatePatch(p) {
      if (!p || typeof p !== 'object' || Array.isArray(p)) return 'patch 需为对象'
      for (const k of Object.keys(p)) {
        if (k !== 'order' && k !== 'upstreams' && k !== 'catalog' && k !== 'autoTakeover' && k !== 'proxy' && k !== 'showModels') return '不允许的字段: ' + k
      }
      // 模型选择器范围：空串 = 回到默认（auto + 全部免费模型）；否则只接受 'auto-only'
      if (p.showModels !== undefined) {
        if (typeof p.showModels !== 'string') return 'showModels 需为字符串'
        if (p.showModels !== '' && p.showModels !== 'auto-only') return "showModels 仅支持 'auto-only' 或空串（恢复默认）"
      }
      // 全局代理：空串 = 清除（sanitize 会丢弃）；非空需 http(s):// 开头
      if (p.proxy !== undefined) {
        if (typeof p.proxy !== 'string' || p.proxy.length > 512) return 'proxy 需为字符串（≤512 字符）'
        if (p.proxy.length > 0 && !/^https?:\/\//.test(p.proxy)) return 'proxy 无效（需 http(s):// 开头，留空清除）'
      }
      if (p.order !== undefined) {
        if (!Array.isArray(p.order)) return 'order 需为数组'
        const seen = {}
        for (const x of p.order) {
          if (typeof x !== 'string' || !/^[a-z][a-z0-9-]{1,31}$/.test(x)) return 'order 项无效: ' + x
          if (seen[x]) return 'order 含重复项: ' + x
          seen[x] = true
        }
      }
      if (p.upstreams !== undefined) {
        if (!p.upstreams || typeof p.upstreams !== 'object' || Array.isArray(p.upstreams)) return 'upstreams 需为对象'
        for (const pair of Object.entries(p.upstreams)) {
          const id = pair[0]
          const e = pair[1]
          if (!/^[a-z][a-z0-9-]{1,31}$/.test(id)) return '上游 id 无效: ' + id
          if (!e || typeof e !== 'object' || Array.isArray(e)) return 'upstreams.' + id + ' 需为对象'
          for (const ek of Object.keys(e)) {
            if (ek !== 'enabled' && ek !== 'custom') return '不允许的字段: upstreams.' + id + '.' + ek
          }
          if (e.enabled !== undefined && typeof e.enabled !== 'boolean') return 'enabled 需为布尔值'
          if (e.custom !== undefined) {
            const c = e.custom
            if (!c || typeof c !== 'object' || Array.isArray(c)) return 'custom 需为对象'
            for (const ck of Object.keys(c)) {
              if (['baseUrl', 'keyRef', 'noAuth', 'name', 'note', 'signupUrl', 'defaultModel', 'models', 'proxy', 'freeModels', 'chatPath', 'requestExtra'].indexOf(ck) < 0) return '不允许的字段: custom.' + ck
            }
            if (c.baseUrl !== undefined && (typeof c.baseUrl !== 'string' || !/^https?:\/\//.test(c.baseUrl) || c.baseUrl.length > 2048)) return 'custom.baseUrl 无效（需 http(s):// 开头）'
            if (c.keyRef !== undefined && (typeof c.keyRef !== 'string' || !/^[A-Z0-9_]{1,64}$/.test(c.keyRef))) return 'custom.keyRef 无效（需大写字母/数字/下划线）'
            if (c.noAuth !== undefined && typeof c.noAuth !== 'boolean') return 'custom.noAuth 需为布尔值'
            if (c.proxy !== undefined && (typeof c.proxy !== 'string' || !/^https?:\/\//.test(c.proxy) || c.proxy.length > 512)) return 'custom.proxy 无效（需 http(s):// 开头）'
            if (c.freeModels !== undefined) {
              if (!Array.isArray(c.freeModels) || c.freeModels.length > 64) return 'custom.freeModels 需为至多 64 项数组'
              for (const fm of c.freeModels) { if (typeof fm !== 'string' || fm.length > 200) return 'custom.freeModels[] 项无效' }
            }
            for (const sk of ['name', 'note', 'signupUrl', 'defaultModel']) {
              if (c[sk] !== undefined && (typeof c[sk] !== 'string' || c[sk].length > 512)) return 'custom.' + sk + ' 无效'
            }
            if (c.models !== undefined) {
              if (!Array.isArray(c.models) || c.models.length === 0 || c.models.length > 64) return 'custom.models 需为 1-64 项数组'
              for (const m of c.models) {
                if (!m || typeof m !== 'object' || Array.isArray(m)) return 'custom.models[] 需为对象'
                if (typeof m.id !== 'string' || m.id.length === 0 || m.id.length > 200) return 'custom.models[].id 无效'
                if (m.name !== undefined && typeof m.name !== 'string') return 'custom.models[].name 无效'
                if (m.contextWindow !== undefined && !(Number(m.contextWindow) > 0)) return 'custom.models[].contextWindow 无效'
                // 可选视觉声明（与目录字段同义）：显式列出输入模态。只接受
                // text/image；省略 = 未知（图片原样透传，由上游裁决）。
                if (m.inputModalities !== undefined) {
                  if (!Array.isArray(m.inputModalities) || m.inputModalities.length === 0 || m.inputModalities.length > 4) return 'custom.models[].inputModalities 需为 1-4 项数组'
                  for (const im of m.inputModalities) { if (im !== 'text' && im !== 'image') return 'custom.models[].inputModalities 仅支持 text/image' }
                }
                if (m.vision !== undefined && typeof m.vision !== 'boolean') return 'custom.models[].vision 需为布尔值'
              }
            }
          }
        }
      }
      if (p.catalog !== undefined) {
        const c = p.catalog
        if (!c || typeof c !== 'object' || Array.isArray(c)) return 'catalog 需为对象'
        for (const ck of Object.keys(c)) {
          if (ck !== 'remoteUrl' && ck !== 'autoRefreshMs') return '不允许的字段: catalog.' + ck
        }
        if (c.remoteUrl !== undefined && (typeof c.remoteUrl !== 'string' || c.remoteUrl.length > 2048)) return 'catalog.remoteUrl 无效'
        if (c.autoRefreshMs !== undefined && !(Number(c.autoRefreshMs) >= 60000)) return 'catalog.autoRefreshMs 需 ≥ 60000'
      }
      if (p.autoTakeover !== undefined && typeof p.autoTakeover !== 'boolean') return 'autoTakeover 需为布尔值'
      return null
    }
    rpc['freeroute.apply-patch'] = async function (args) {
      try {
        const p = args && args.patch
        const err = validatePatch(p)
        if (err) return { ok: false, error: err }
        if (configFileOk) {
          userConfig = sanitizeConfig(mergePatch(userConfig, p))
          writeConfigFile()
        } else {
          await requireSettings().update(NS, p)
        }
        if (p && p.autoTakeover === false) {
          // 关闭自动接管：撤销本次接管，恢复用户原默认模型选择。
          // 当前默认仍是本路由（接管在生效）才动它：用户已手动改走时
          // 只清标记，不再覆盖用户的最新选择。
          try {
            const defaultModelSvc = ctx.get('agentDefaultModel')
            const sel = defaultModelSvc ? defaultModelSvc.currentSelection() : null
            if (sel && sel.provider === ROUTE) {
              const backup = (userConfig.takeoverBackup && typeof userConfig.takeoverBackup.provider === 'string') ? userConfig.takeoverBackup : takeoverPrev
              if (defaultModelSvc !== undefined && backup) await defaultModelSvc.saveSelection(backup)
              else await unsetInjectedDefault()
            }
            takeoverDone = false
            takeoverPrev = null
            persistTakeoverState(false, null)
          } catch (e) { }
        } else if (p && p.autoTakeover === true) {
          // 显式打开开关 = 明确授权接管（可覆盖已有默认，原值已备份）
          checkTakeover(true).catch(function () { })
        } else if (configFileOk) {
          // settings 模式由 scope.watch 联动；JSON 模式显式触发
          checkTakeover().catch(function () { })
        }
        return { ok: true }
      } catch (e) { return { ok: false, error: emsg(e) } }
    }
    // 删除上游。自定义上游 = 真删除（配置项整个移除）；
    // 内置/远程上游 = removed 标记（记住删除：远程同步不复活，可随时恢复）；
    // 任何来源都不存在的 id 一律报错（包括已删掉的自定义上游二次删除）。
    rpc['freeroute.remove-upstream'] = async function (args) {
      try {
        const id = args && args.id
        if (typeof id !== 'string' || !/^[a-z][a-z0-9-]{1,31}$/.test(id)) return { ok: false, error: 'id 无效' }
        const cur = (userConfig.upstreams && userConfig.upstreams[id]) || {}
        const isCustom = !!cur.custom
        if (!isCustom) {
          const known = BUILTIN_UPSTREAMS.some(function (b) { return b.id === id }) || remoteUpstreams.has(id)
          if (!known) return { ok: false, error: '未找到上游: ' + id }
        }
        const entry = { removed: true, enabled: cur.enabled }
        if (configFileOk) {
          const next = JSON.parse(JSON.stringify(userConfig))
          if (isCustom) {
            if (!(userConfig.upstreams && (id in userConfig.upstreams))) return { ok: false, error: '未找到上游: ' + id }
            delete next.upstreams[id]
          } else {
            if (!next.upstreams) next.upstreams = {}
            next.upstreams[id] = entry
          }
          if (Array.isArray(next.order)) next.order = next.order.filter(function (x) { return x !== id })
          userConfig = sanitizeConfig(next)
          writeConfigFile()
          checkTakeover().catch(function () { })
          return { ok: true }
        }
        const s = requireSettings()
        let desc = null
        for (const d of s.describe()) { if (d.ns === NS) { desc = d; break } }
        if (!desc || !desc.user || typeof desc.user !== 'object') return { ok: false, error: '没有可删除的用户配置' }
        const user = desc.user
        if (!user.upstreams) user.upstreams = {}
        if (isCustom) {
          if (!(id in user.upstreams)) return { ok: false, error: '未找到上游: ' + id }
          delete user.upstreams[id]
        } else {
          user.upstreams[id] = entry
        }
        if (Array.isArray(user.order)) {
          const kept = []
          for (const x of user.order) { if (x !== id && typeof x === 'string') kept.push(x) }
          user.order = kept
        }
        await s.replace(NS, user)
        return { ok: true }
      } catch (e) { return { ok: false, error: emsg(e) } }
    }
    // 恢复被隐藏的上游（清掉 removed 标记；来源已消失则记录为无效操作）
    rpc['freeroute.restore-upstream'] = async function (args) {
      try {
        const id = args && args.id
        if (typeof id !== 'string' || !/^[a-z][a-z0-9-]{1,31}$/.test(id)) return { ok: false, error: 'id 无效' }
        const cur = (userConfig.upstreams && userConfig.upstreams[id]) || null
        if (!cur || cur.removed !== true) return { ok: false, error: '该上游未被隐藏: ' + id }
        if (configFileOk) {
          const next = JSON.parse(JSON.stringify(userConfig))
          const e2 = next.upstreams[id]
          if (e2) {
            delete e2.removed
            if (Object.keys(e2).length === 0) delete next.upstreams[id]
          }
          userConfig = sanitizeConfig(next)
          writeConfigFile()
          checkTakeover().catch(function () { })
          return { ok: true }
        }
        const s = requireSettings()
        let desc = null
        for (const d of s.describe()) { if (d.ns === NS) { desc = d; break } }
        if (!desc || !desc.user || typeof desc.user !== 'object') return { ok: false, error: '没有可用的用户配置' }
        const user = desc.user
        if (!user.upstreams || !user.upstreams[id]) return { ok: false, error: '该上游未被隐藏: ' + id }
        delete user.upstreams[id].removed
        if (Object.keys(user.upstreams[id]).length === 0) delete user.upstreams[id]
        await s.replace(NS, user)
        return { ok: true }
      } catch (e) { return { ok: false, error: emsg(e) } }
    }
    rpc['freeroute.get-keys'] = async function (args) {
      try {
        const id = args && args.id
        const u = effectiveMap().get(id)
        if (!u) return { ok: false, error: '未找到上游: ' + id }
        if (u.noAuth) return { ok: true, keys: [] }
        const ring = await keyRing(u)
        return { ok: true, keys: ring.map(function (k) { return k.key }) }
      } catch (e) { return { ok: false, error: emsg(e) } }
    }
    rpc['freeroute.catalog.sync'] = async function () { return syncCatalog() }
    rpc['freeroute.probe'] = async function (args) {
      const id = args && args.id
      const targets = id
        ? orderedUpstreams().filter(function (u) { return u.id === id })
        : orderedUpstreams().filter(function (u) { return isEnabled(u.id) })
      if (targets.length === 0) return { ok: false, error: id ? ('未知上游: ' + id) : '没有可探测的上游' }
      const results = []
      for (const u of targets) {
        const r = await probeModels(u, true)
        results.push({ id: u.id, count: r.models.length, free: r.models.filter(function (m) { return m.free }).length, error: r.error })
      }
      return { ok: true, results: results }
    }
    rpc['freeroute.test'] = async function (args) {
      const id = args && args.id
      if (!id) return { ok: false, error: '参数不完整' }
      return testUpstream(id)
    }
    // 逐条回复的模型归属：{ messages: { <messageId>: { model, upstream, upstreamName, requested } } }。
    // 客户端按 messageId 直接查，所以不需要会话历史参与。
    rpc['freeroute.served'] = async function (args) {
      return { messages: servedForSession(args && args.sessionId) }
    }
    rpc['freeroute.set-default'] = async function (args) {
      try {
        // 调用时再取：该服务可能晚于本插件启动
      const defaultModelSvc = ctx.get('agentDefaultModel')
      if (defaultModelSvc === undefined) return { ok: false, error: 'agentDefaultModel 服务不可用' }
        const model = args && args.model
        if (typeof model !== 'string' || model.length === 0) return { ok: false, error: '参数不完整' }
        await defaultModelSvc.saveSelection({ provider: ROUTE, model: model })
        return { ok: true }
      } catch (e) { return { ok: false, error: emsg(e) } }
    }

    function statusText() {
      const lines = ['FreeRoute 免费模型代理 v' + VERSION + '（路由: ' + ROUTE + '）']
      const ups = orderedUpstreams()
      const promises = []
      for (const u of ups) promises.push(hasCredential(u))
      return Promise.all(promises).then(function (flags) {
        let ready = 0
        for (let i = 0; i < ups.length; i++) {
          const en = isEnabled(ups[i].id)
          if (en && flags[i]) ready++
          const h = health.get(ups[i].id) || {}
          const mark = !en ? '○ 关闭' : (cooling(ups[i].id) ? '◐ 冷却' : (flags[i] ? '● 就绪' : '◌ 无Key'))
          lines.push(mark + ' ' + ups[i].id + (h.lastError ? '（最近错误: ' + String(h.lastError).slice(0, 60) + '）' : ''))
        }
        const catUrl = (userConfig.catalog && userConfig.catalog.remoteUrl) || DEFAULT_CATALOG_URL
        const catNote = (userConfig.catalog && userConfig.catalog.remoteUrl) ? '' : '（内置默认）'
        const catSynced = catalogMeta.lastSyncUrl
          ? ((catalogMeta.lastUsedFallback ? '（已回退备份源 ' : '（源 ') + catalogMeta.lastSyncUrl + '）')
          : ''
        lines.push('就绪上游 ' + ready + '/' + ups.length + '；远程目录: ' + catUrl + catNote + catSynced + (catalogMeta.lastSyncAt ? '（上次同步 ' + new Date(catalogMeta.lastSyncAt).toISOString() + '）' : ''))
        lines.push('把默认模型切到 ' + ROUTE + '/auto 即可开始使用；外部工具可用 ' + (webServer !== undefined ? ('http://127.0.0.1:' + webServer.port + '/freeroute/v1') : '（webServer 未挂载）'))
        return { kind: 'success', text: lines.join('\n') }
      })
    }

    // 本地 OpenAI 兼容端点：供其他 agent / 客户端复用免费额度。按设计无需
    // 任何 API Key（聚合的是本机已配置的免费上游），并放通 CORS（浏览器端
    // 应用也能直连）。
    const CORS_HEADERS = {
      'access-control-allow-origin': '*',
      'access-control-allow-methods': 'GET, POST, OPTIONS',
      'access-control-allow-headers': 'authorization, content-type',
      'access-control-max-age': '86400'
    }

    function sendJson(res, status, obj) {
      const h = Object.assign({ 'content-type': 'application/json' }, CORS_HEADERS)
      res.writeHead(status, h)
      res.end(typeof obj === 'string' ? obj : JSON.stringify(obj))
    }

    function strContent(c) {
      if (typeof c === 'string') return c
      if (Array.isArray(c)) {
        let out = ''
        for (const p of c) { if (p && typeof p.text === 'string') out += p.text }
        return out
      }
      return ''
    }

    function inboundToInternal(messages) {
      const out = []
      for (const m of messages || []) {
        if (m.role === 'system') { out.push({ role: 'system', content: [{ type: 'text', text: strContent(m.content) }] }); continue }
        if (m.role === 'assistant') {
          const blocks = []
          const txt = strContent(m.content)
          if (txt.length > 0) blocks.push({ type: 'text', text: txt })
          for (const tc of (m.tool_calls || [])) {
            blocks.push({ type: 'tool-call', id: tc.id || ('call_' + Math.random().toString(36).slice(2)), name: (tc.function && tc.function.name) || '', arguments: (tc.function && tc.function.arguments) || '{}' })
          }
          out.push({ role: 'assistant', content: blocks }); continue
        }
        if (m.role === 'tool') {
          out.push({ role: 'user', content: [{ type: 'tool-result', toolCallId: m.tool_call_id || '', content: [{ type: 'text', text: strContent(m.content) || '(no output)' }] }] }); continue
        }
        // OpenAI 多模态部件要转成 dsh 原生 image 块，交给 transport 出站。
        // 只抽文本会在这里静默剥掉 image_url 部件（0.8.7 前的实际行为）：
        // 模型只会「听说」有图，看不见像素。file:/ 空部件按既有约定丢弃。
        if (Array.isArray(m.content)) {
          const blocks = []
          for (const p of m.content) {
            if (p && p.type === 'text' && typeof p.text === 'string' && p.text.length > 0) { blocks.push({ type: 'text', text: p.text }); continue }
            if (p && p.type === 'image_url' && p.image_url && typeof p.image_url.url === 'string' && p.image_url.url.length > 0) {
              const dm = /^data:([^;,]+)?(;base64)?,(.*)$/s.exec(p.image_url.url)
              if (dm !== null) { blocks.push({ type: 'image', mimeType: dm[1] || 'image/png', data: dm[3] }); continue }
              if (/^https?:\/\//.test(p.image_url.url)) blocks.push({ type: 'image', url: p.image_url.url })
            }
          }
          if (blocks.length > 0) { out.push({ role: 'user', content: blocks }); continue }
        }
        out.push({ role: 'user', content: [{ type: 'text', text: strContent(m.content) }] })
      }
      return out
    }

    function wireFinishReason(kind) {
      if (kind === 'tool-calls') return 'tool_calls'
      if (kind === 'max-tokens') return 'length'
      return 'stop'
    }

    function routeHandler(req, res) {
      Promise.resolve().then(async function () {
        const path = String(req.url || '/').split('?')[0]
        if (req.method === 'OPTIONS') {
          res.writeHead(204, CORS_HEADERS)
          res.end()
          return
        }
        if (path === '/freeroute/health') {
          sendJson(res, 200, { ok: true, route: ROUTE, version: VERSION, time: new Date().toISOString() })
          return
        }
        if (path === '/freeroute/v1/models') {
          const st = await buildState()
          sendJson(res, 200, { object: 'list', data: st.models.map(function (m) { return { id: m.id, object: 'model', owned_by: m.upstream } }) })
          return
        }
        if (path === '/freeroute/v1/chat/completions') {
          const dec = new TextDecoder()
          let raw = ''
          for await (const c of req) raw += dec.decode(c, { stream: true })
          raw += dec.decode()
          let body
          try { body = JSON.parse(raw) } catch (e) {
            sendJson(res, 400, { error: { message: 'invalid JSON body' } })
            return
          }
          const opts = {
            provider: ROUTE,
            model: (typeof body.model === 'string' && body.model.length > 0) ? body.model : 'auto',
            messages: inboundToInternal(body.messages),
            maxTokens: typeof body.max_tokens === 'number' ? body.max_tokens : undefined,
            temperature: typeof body.temperature === 'number' ? body.temperature : undefined,
            stop: body.stop
          }
          if (Array.isArray(body.tools) && body.tools.length > 0) {
            opts.tools = []
            for (const t of body.tools) {
              if (t && t.type === 'function' && t.function) {
                opts.tools.push({ name: String(t.function.name || ''), description: t.function.description || '', parameters: t.function.parameters || { type: 'object', properties: {} } })
              }
            }
            if (opts.tools.length === 0) delete opts.tools
          }
          if (body.stream) {
            res.writeHead(200, Object.assign({ 'content-type': 'text/event-stream', 'cache-control': 'no-cache' }, CORS_HEADERS))
            try {
              for await (const ck of failoverStream(opts)) {
                if (ck.type === 'text-delta') res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: ck.text } }] }) + '\n\n')
                else if (ck.type === 'reasoning-delta') res.write('data: ' + JSON.stringify({ choices: [{ delta: { reasoning_content: ck.text } }] }) + '\n\n')
                else if (ck.type === 'tool-call-delta') {
                  const tc = { index: ck.index, id: ck.id, type: 'function', function: { name: ck.name || '', arguments: ck.argumentsDelta || '' } }
                  res.write('data: ' + JSON.stringify({ choices: [{ delta: { tool_calls: [tc] } }] }) + '\n\n')
                }
                else if (ck.type === 'usage') res.write('data: ' + JSON.stringify({ choices: [], usage: { prompt_tokens: ck.usage.inputTokens, completion_tokens: ck.usage.outputTokens } }) + '\n\n')
                else if (ck.type === 'finish') res.write('data: ' + JSON.stringify({ choices: [{ delta: {}, finish_reason: wireFinishReason(ck.reason && ck.reason.kind) }] }) + '\n\n')
              }
              res.write('data: [DONE]\n\n')
              res.end()
            } catch (e) {
              try {
                res.write('data: ' + JSON.stringify({ error: { message: emsg(e), code: String(e && e.code) } }) + '\n\n')
                res.end()
              } catch (e2) { }
            }
            return
          }
          const startedAt = Date.now()
          try {
            const r = await collectFrom(failoverStream(opts))
            const message = { role: 'assistant', content: r.text }
            if (r.toolCalls && r.toolCalls.length > 0) {
              message.tool_calls = r.toolCalls.map(function (b, i) {
                return { id: b.id || ('call_' + i), type: 'function', function: { name: b.name || '', arguments: b.arguments || '{}' } }
              })
            }
            sendJson(res, 200, {
              id: 'freeroute-' + startedAt,
              object: 'chat.completion',
              created: Math.floor(startedAt / 1000),
              model: opts.model,
              choices: [{ index: 0, message: message, finish_reason: wireFinishReason(r.finish && r.finish.kind) }],
              usage: { prompt_tokens: (r.usage && r.usage.inputTokens) || 0, completion_tokens: (r.usage && r.usage.outputTokens) || 0 }
            })
          } catch (e) {
            sendJson(res, 502, { error: { message: emsg(e), code: String(e && e.code) } })
          }
          return
        }
        sendJson(res, 404, { error: { message: 'unknown freeroute path' } })
      }).catch(function (e) {
        try {
          sendJson(res, 500, { error: { message: emsg(e) } })
        } catch (e2) { }
      })
    }

    configPath = resolveConfigPath()
    {
      const raw = readConfigFile()
      if (raw !== null) {
        configFileOk = true
        userConfig = sanitizeConfig(raw)
        importDeclaredKeys(raw).catch(function () { })
      } else if (settings !== undefined && typeof settings.register === 'function') {
        // dsh ≤0.1.5：注册 free-proxy 章节 + watch 回退（文件不可写时以 settings 为源）。
        // dsh ≥0.1.7 移除 settings.register（章节改由插件 Config 声明 + profile
        // patch 驱动）——本插件文件优先、设置面板独立挂载，无需章节注册；
        // 此处静默跳过，走 sanitizeConfig({}) 默认值。
        try {
          const scope = settings.register(NS, ConfigSchema)
          const seeded = sanitizeConfig(scope.get())
          // 一次性迁移：settings 里已有配置（或空配置）落成 JSON 文件，之后以文件为准
          if (configPath && fsx !== null) {
            userConfig = seeded
            if (writeConfigFile()) {
              configFileOk = true
              userConfig = sanitizeConfig(readConfigFile() || seeded)
            } else {
              userConfig = seeded
            }
          } else {
            userConfig = seeded
          }
          if (!configFileOk) {
            ctx.effect(function () {
              return scope.watch(function () {
                userConfig = sanitizeConfig(scope.get())
                // 上游增删/启停会改变「就绪」判定（如免鉴权自定义网关），
                // 联动默认模型接管；密钥保存路径另有显式触发。
                checkTakeover().catch(function () { })
              })
            })
          }
        } catch (e) { console.error('[freeroute] settings 注册失败:', emsg(e)) }
      } else if (settings !== undefined) {
        // dsh ≥0.1.7：settings.register 已移除（章节改由插件 Config 声明 +
        // profile patch 驱动，'free-proxy' 这类第三方命名章节无法再注册，
        // settings.update/replace 对未知 ns 一律抛 No configurable plugin
        // entry——applyPatch 等全部 RPC 写路径的 settings 回退都会死）。
        // 文件优先模式下直接以默认值落盘，让全部配置写入走文件路径；
        // 落盘失败才退回 settings 语义（新版必拒，RPC 层已有兜底报错）。
        userConfig = sanitizeConfig({})
        if (configPath && fsx !== null && writeConfigFile()) configFileOk = true
      }
    }
    if (configFileOk) log('[freeroute] 配置文件:', configPath)

    ctx.effect(function () { return llm.registerAdapter([ROUTE], adapter) })
    // 逐条回复的模型归属：跟踪 turn/step 并在 assistant/message 落地时绑定 messageId。
    watchServed()
    // Client panel RPC: the dynamic harness.handle loop becomes a Typert
    // Remote namespace; method bodies stay the exact rpc handler map above.
    new FreerouteRemote(ctx, rpc)
    // 晚到自愈：apply、每轮 tick、buildState 都会调它；已挂载过则幂等跳过。
    let disposeWebRoute = null
    let disposeCommand = null
    function ensureHostBindings() {
      if (webServer === undefined) webServer = ctx.get('webServer')
      if (webServer !== undefined && disposeWebRoute === null) {
        try {
          disposeWebRoute = webServer.register({ kind: 'prefix', path: '/freeroute', handler: routeHandler })
        } catch (e) { console.error('[freeroute] webServer 注册失败:', emsg(e)) }
      }
      if (commands === undefined) commands = ctx.get('commands')
      if (commands !== undefined && disposeCommand === null) {
        try {
          disposeCommand = commands.register({
            name: 'freeproxy',
            description: 'FreeRoute 免费模型代理状态',
            input: { hint: '[status]' },
            handler: function () { return statusText() }
          })
        } catch (e) { console.error('[freeroute] commands 注册失败:', emsg(e)) }
      }
    }
    ensureHostBindings()
    ctx.effect(function () {
      return function () {
        if (disposeWebRoute) { try { disposeWebRoute() } catch (e) { } }
        if (disposeCommand) { try { disposeCommand() } catch (e) { } }
      }
    })
    ctx.effect(function () {
      return timer.timeout(function () {
        const url = (userConfig.catalog && userConfig.catalog.remoteUrl) || DEFAULT_CATALOG_URL
        if (url) syncCatalog().catch(function () { })
        probeAll().catch(function () { })
        ensureHostBindings()
        checkTakeover().catch(function () { })
      }, 4000)
    })
    ctx.effect(function () {
      const refreshMs = (userConfig.catalog && userConfig.catalog.autoRefreshMs >= 60000) ? userConfig.catalog.autoRefreshMs : 1800000
      return timer.interval(function () {
        const url = (userConfig.catalog && userConfig.catalog.remoteUrl) || DEFAULT_CATALOG_URL
        if (url) syncCatalog().catch(function () { })
        ensureHostBindings()
      }, refreshMs)
    })
    ctx.effect(function () {
      return timer.interval(function () { ensureHostBindings(); checkTakeover().catch(function () { }) }, 8000)
    })
    ctx.effect(function () {
      // 免费目录 10 分钟强刷：目录即真相，静态列表只作种子
      return timer.interval(function () { probeAll().catch(function () { }) }, 600000)
    })
    log('[freeroute] v' + VERSION + ' 就绪：路由 ' + ROUTE + '，内置上游 ' + BUILTIN_UPSTREAMS.length + ' 个，支持模型探测与远程目录（Cloudflare JSON / models.dev 格式）')

}
