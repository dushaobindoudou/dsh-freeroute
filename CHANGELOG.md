# Changelog

All notable changes to this project are documented in this file. The format
is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the
project adheres to [Semantic Versioning](https://semver.org/).

## [0.11.3]

### Fixed

- **切换到 freeroute/auto 报「context compaction failed」**：dsh ≥0.2 给
  `LlmAdapter` 基类加了 `imageRequestPricing` / `imageRequestTarget` 两个带默认
  实现的方法，但 `LlmRuntime` 是**无条件**调用
  `adapters.get(p)?.adapter.imageRequestPricing(p, m)` ——可选链只护 `adapter`
  本身、不护方法，本插件用普通对象字面量实现适配器，缺这两个方法就抛
  `... imageRequestPricing is not a function`。它挂在 token-meter 的每条消息
  计价路径上（`measure()` 里必调），所以从别的模型切到 freeroute 时宿主重建
  请求头顺带压缩上下文，整轮直接失败成
  `Cannot switch to freeroute/auto: context compaction failed: ...`
  （`MODEL_SWITCH_COMPACTION_FAILED`，且上一模型被保留）。
  现补齐基类默认语义：不声明图片计价（返回 `undefined`，消费方回落到自己的
  中性估算）；图片请求投影按原尺寸/原字节透传（本插件不缩放图片）。
- smoke 新增契约断言：适配器必须实现 `LlmAdapter` 的全部方法，并经 llm 服务
  的同形调用（同样的可选链写法）走一遍 `imageRequestPricing` / `imageRequestTarget`。

## [0.11.2]

### Fixed

- **重试时整轮直接失败：`session event "llm/retry" carries non-JSON-serializable data`**。
  `providerRetryPolicy()` 把退避参数塞在 `backoff` 子对象里，而宿主只在适配器返回
  `undefined` 时才跑 `resolveRetryPolicy()`（`dsh-llm` 的 `prepareRoutes` 原样收下返回值、
  不再解析）。于是 `policy.initialDelayMs` 为 `undefined` → `dsh-llm-retry` 的
  `localDelay()` 算出 `NaN` → 追加 `llm/retry` 事件时被会话日志的 JSON 校验拒掉，
  异常冒到轮次上，整轮失败且报错与本轮真实原因无关。
  现改为「已解析」扁平形状（`initialDelayMs` / `maxDelayMs` / `jitterRatio` 在顶层，
  整体 `Object.freeze`）。任何真正触发重试的请求（限流 / 超时 / 5xx / 空响应）此前都会
  撞上，免费池高频重试只是让它更容易暴露。
- smoke 新增回归断言：策略必须是扁平形状、各项有限且在合法区间，并按宿主
  `localDelay()` 公式断言 1–5 次重试的 `delayMs` 均为有限数（即能写进会话事件）。

## [0.11.1]

### Fixed

- **`showModels` 配置未持久化落盘**：`writeConfigFile()` 组装 `freeroute.json` 时
  漏掉了 `showModels` 字段，导致开关「只显示 Auto」后重启即失效，且手写进
  `freeroute.json` 的 `showModels` 会在其他配置写盘时被静默擦除
  （[#10](https://github.com/dushaobindoudou/dsh-freeroute/issues/10) 补丁）。
- **`listModels()` 热加载与早返回**：开头补调 `maybeReloadConfig()`，手改
  `freeroute.json` 后打开模型选择器即可生效无需先开设置页；`auto-only` 模式下
  直接返回 `auto`，不再无谓遍历上游凭据。
- `writeConfigFile()` 截取父目录兼容 Windows 反斜杠路径；smoke 与集成测试补充
  `showModels` 磁盘落盘与热加载回归断言。

## [0.11.0]

### Added

- **模型选择器范围可配（`showModels`）**：只想跑 `auto` 自动切换链的用户，
  可在设置 → 高级设置打开「只显示 Auto」，或在配置文件里写
  `{"showModels": "auto-only"}`。开启后 `listModels` 只返回
  `freeroute/auto`，免费模型不再铺满选择器（自动补全也不再被干扰）；
  免费模型轮换频繁时这个列表本来只是噪音
  （[#10](https://github.com/dushaobindoudou/dsh-freeroute/issues/10)）。
  缺省（不写 / 空串）= 历史行为 `auto + 全部免费模型`，老配置不受影响；
  显式指定 `freeroute/<模型 id>` 仍可派发——开关只改列表输出，不动路由。
  面板里的「免费」模型清单不受影响（那是排查用的诊断视图）。

### Fixed

- **Windows 下所有请求 502 `STREAM_CLOSED`**：curl 子进程的工作目录硬编码
  POSIX `/tmp`，在 Windows 上解析为 `C:\tmp`（默认不存在）→ spawn 直接
  ENOENT，故障转移链与模型探测全部秒挂
  （[#11](https://github.com/dushaobindoudou/dsh-freeroute/issues/11)）。
  现改用平台临时目录 `os.tmpdir()`；动态沙箱无 os 能力时退回进程当前目录。
- smoke 测试在 Windows 上无法加载 `lib/index.js`（ESM 不接受 `C:\` 开头的
  specifier），改用 `pathToFileURL` 包一层；并新增回归断言：所有 curl
  spawn 的 cwd 必须等于 `os.tmpdir()`。

## [0.10.3]

### Changed

- **多 Key 改为「粘性」**：当前这把 Key 不失效就一直用（此前每次成功都把
  游标推到下一把、逐请求轮转）。鉴权/限流失效才换下一把，换到的新 Key
  同样一直用下去。并发请求不再因游标未推进而挤在同一把上又互相限流，
  同账号连续请求也让上游的提示词缓存能命中。
- 模型目录探测改用当前在用的 Key（此前固定用第 1 把，第 1 把失效时探测
  失败、模型列表变空）。
- OpenRouter 目录移除 `thinkingmachines/inkling` / `inkling-small`（403
  「only available on agentic harnesses」，仅对 openrouter.ai/apps 登记的
  应用开放）。
- **SenseNova 平台换域（商汤日日新）**：注册入口 `console.sensenova.cn` →
  `platform.sensenova.ai`，OpenAI 兼容端点 `token.sensenova.cn/v1` →
  `token.sensenova.ai/v1`（`api.sensenova.cn` 仍 403 不可用，旧域 Key 在新域
  一律 401 Forbidden）。
- **sensenova 免费档只剩 `sensenova-6.8-flash-lite`**：新域带 Key `GET /models`
  4 款（6.8-flash-lite / 6.7-flash-lite / u1-fast / u1.5-lite），实测仅
  6.8-flash-lite 200 出字，其余三款 404 `model is not found`（plan 未开放，
  不收录）；旧域的 `deepseek-v4-flash`（原默认）/ `deepseek-flash` /
  `glm-5.2` / `kimi-k3` / `deepseek-v4.1-flash` 在新域全部 404，已从种子表与
  远程目录移除，默认模型改为 `sensenova-6.8-flash-lite`。

### Fixed

- **模型级 403 不再连坐整环 Key 与整家上游**：「only available on…」「can
  only be used from within…」「not available in your country」「not available
  in the current token plan」这类只针对单款模型的 403，此前一律按 AUTH 处理：
  逐把换 Key（每把冷却 30 分钟）、整家上游冷却 10 分钟——一款不对第三方开放
  的模型就能把 OpenRouter 其余十几款可用模型一起拖下线。现归为
  `MODEL_UNAVAILABLE`：不换 Key、不冷却上游，直接切下一个候选，并记住该款
  30 分钟、期间链里有别的候选就直接跳过。

## [0.10.2]

### Fixed

- **模型标注常驻不消失**：`⚡ <模型>` 之前靠宿主的动作行显隐，但宿主只对
  「非最后一条回复」启用 hover 显隐 —— 最后一条回复的整行是
  `[data-actions-reveal=always]`（时间/复制本来就常驻），标注跟着常驻，看起来
  像是「鼠标移开也不消失」。现在标注自己按 hover 语义收口：默认隐去，悬停
  动作行（或键盘聚焦行内按钮）才露出；触摸设备（`@media (hover: none)`）
  没有悬停，保持常显。

## [0.10.1]

### Fixed

- **持续输出的长推理不再被 600s 整次上限砍断**：0.10.0 只解决了「出字前排队」，
  出字快但推理很长（实测首 token 25s、整段超过 600s）仍会在已出字后被 curl
  `--max-time 600` 砍断、无法切换，整轮失败。现在按阶段约束：
  - 出字前：首 token 超时（默认 90s）；链上最后一个候选放宽到 600s（此前
    不设限）。
  - 出字后：**内容空闲**检测，连续 120s 没有新内容（只剩心跳也算）才中止，
    `FREEROUTE_CONTENT_IDLE_SECONDS` 可调；内容还在流就不砍。
  - curl `--max-time` 提到 3600s，只作失控兜底。

### Changed

- **auto 链层内按首 token 耗时沉底慢提供方**：按「上游|模型」记录首 token
  耗时（指数平均，首 token 超时按超时值记入），超过首 token 超时阈值一半
  （默认 45s）的提供方沉到所在层的末尾——稳定排序，不跨层、不删除；样本
  30 分钟后过期，网关恢复了会回到原位。此前 `glm-5.3-flash @ amd-radeon`
  这类排队数分钟的网关会长期占着链首，每次都要等满首 token 超时才切走。
  注意：链首换成同层另一家时，auto 上报窗口取新链首的窗口（仍装得下本次会话）。

### Tests

- `integration.mjs` 第 22b 段：持续出字超过空闲上限不被砍、出字后只剩心跳被
  中止且报错/日志说明原因、首 token 慢的提供方第二次请求被同款快提供方超过。

## [0.10.0]

### Added

- **每条回复的模型标注（自动模式）**：回复的时间（如 `13:17`）右侧多一个小标签
  `⚡ <实际服务模型>`，悬浮显示上游与请求模型（`auto`）。此前 auto 模式下用户
  只能看到「⚡ Auto」，无从知道这一条到底是哪家上游的哪个模型答的；故障转移
  之后尤其需要。实现要点：
  - 适配器成功出字时记录「真正服务的上游 + 模型」，按 `(sessionId, turn, step)`
    暂存；宿主 `assistant/message` 落地时绑到该消息的 `messageId`（适配器在消息
    落盘前就被调用，拿不到 `messageId`，只能靠这个事件对齐键）。
  - 客户端挂到宿主的 `conversation.chat.assistant-actions` 动作行，CSS
    `order: 1` 把它排到 `endInfo`（时间）之后 —— 视觉上就在时间右边，并沿用
    动作行原有的 hover 显隐，不新增交互。
  - 数据经新 RPC `freeroute.served` 按 `messageId` 取回，按会话缓存 1 秒（同批
    新消息共用一次请求）。归属只存宿主内存，**不写会话日志**：dsh 的持久化读
    路径会拒绝未登记的未知事件类型（写进去会话就读不回来了），合法的 plugin
    record 又要求与宿主同一份 dsh-session 模块实例，插件拿不到。代价是宿主进程
    重启后历史消息不再标注。
  - 只标注会话消息：`purpose: 'compaction'` / 会话标题这类内部调用、以及没有
    `sessionId` 的调用（本地 `/freeroute/v1` 入口、面板连通测试）不产生归属。

### Fixed

- **「本轮运行失败：上游流在结束前中断」高发**：0.9.x 的 auto 锚点常落到
  `glm-5.3-flash @ amd-radeon`、`nemotron-3-super` 这类免费网关，4～5.6 万 token
  输入时首 token 要排队 4～7 分钟，期间只发 SSE 心跳——心跳也是字节，绕过了
  90s 读空闲检测；之后的慢推理再撞上 600s 整次上限，在**已出字后**被 curl
  砍断，无法切换上游，整轮失败（实测 4 次失败全部在请求发出后 600.0～600.4s）。
  - 新增**首 token 超时**（默认 90s，`FREEROUTE_FIRST_TOKEN_SECONDS` 可调，`0`
    关闭）：出字前超时即中止并抛 `TIMEOUT`，按普通失败冷却并切下一家候选。
    链上最后一个候选不设此限——后面没有退路时，等慢上游好过直接失败。
- **中断原因终于可见**：此前在 curl 退出前读 stderr，实测从未读到内容，报错
  永远是笼统的「上游流在结束前中断」。现在等 curl 退出（最多 2s）取退出码，
  区分「超过整次上限 600s」「连续 90s 无数据」「连接被重置」「关闭但无
  [DONE]」，并附已运行时长。
- **出字后中断写入 freeroute.log**（含上游、模型、原因）：此前这类整轮失败在
  日志里一行都没有，只能从 dsh 会话反推。
- 测试的运行日志改写到临时 `DSH_HOME`，不再把 `mock-*` 噪音混进真实
  `~/.dsh/freeroute/freeroute.log`。

### Tests

- `integration.mjs` 第 22 段：只发心跳的慢上游被首 token 超时中止并切到下一
  家、末位候选不设限照常等到出字、出字后中断上抛 `STREAM_CLOSED` 且报错带原
  因与时长、日志留痕。
- `integration.mjs` 第 20 段：turn/step 跟踪 → `assistant/message` 绑定 →
  `freeroute.served` 读回，覆盖多步独立成条、compaction 不占用归属、无
  `sessionId` 不写归属、会话销毁后清理。
- `client-integration.mjs` 第 8 段：动作行条目注册（id/order）、有归属时渲染
  `frp-served` + 悬浮说明、无归属 / 缺 `sessionId` 时不渲染。

## [0.9.1]

### Fixed

- **auto 锚点改为「交集家数 → 质量档」**：quality 降为平局裁决。用户
  `custom.models` 会整表覆盖内置表，档位往往只在部分上游存在，作为第一键会让
  「碰巧带了档位的那家」压过真正的主流款。
- **同款模型按「这一家」的窗口排提供方**：0.9.0 用跨厂商聚合窗口（取最大值）
  判断容量，同款在不同网关标称 32K～400K 时，会把 32K 的提供方当成 400K 排到
  链首，auto 上报窗口也随之跌到 32K（压缩风暴根因 D 回归）。现在同款内窗口大
  的在前、同窗按用户优先级；「同窗」层与「装得下」层都按每个提供方自己的窗口
  判断。
- **容量下限只用本次请求的粗估占用**：0.9.0 把进程级粘性窗口并进下限，一次
  1M 服务后，所有会话（包括新开的短会话）都被锁到 1M 款，压过主流度。粘性窗口
  现在只在交集与质量都打平时裁决锚点；auto 上报窗口按上一次派发的占用对齐
  链首。
- **免费自动路由（`*/free`）不再凑交集**：openrouter/free、orcarouter/free
  等归一后都叫 `free`，但背后是各家自己挑的模型，现在按上游隔离计数。
- **模型级失败不再冷却整家上游**：auto 链按「同款跨厂商」排列，同一家的模型
  通常不相邻。冷却判断改为「链里后面还有没有这家」；上游级失败（限流 / 鉴权
  / 缺 Key / 网络）照常冷却，并跳过链里这家剩下的候选。
- **链长上限只数真正发起的尝试**：被整家跳过的候选不占名额，一家模型多的上游
  （OpenRouter 十几款）鉴权失败不再吃光 12 个名额。
- **锚点平局时「原首选」裁决恢复生效**：池首默认模型是 `*/free` 时，原先按
  未隔离的通用名查不到聚合项，这一级裁决会静默失效。
- 文档与面板描述同步为「交集家数优先、quality 平局裁决、四层链」。

### Tests

- `integration.mjs` 接入 `npm test`（此前 CI 只跑 smoke 与 client 两套，auto
  路由的回归断言从未在 CI 执行）。
- 修两处随时序飘的断言：3c 的请求体捕获只记 POST（`GET /models` 探测的空
  body 会混入）；启动时的首轮目录同步改指向立即失败的本地源，不再拉线上主源
  ——网络慢时它会在第 9 段之后落地，把 mock 目录整层覆盖。

## [0.9.0]

### Added

- **模型质量档 `quality`（可选，1..5）**：auto 路由的第一排序键。插件能观测
  成功/失败/延迟，但观测不到「答得好不好」，所以模型强弱必须由目录显式声明；
  未声明（0）时完全退回原有优先级序，既有配置行为不变。声明位置：内置种子表、
  远程目录的 `models[].quality`、或 `~/.dsh/freeroute.json` 的
  `upstreams.<id>.custom.models[].quality`（sanitize 已放行，不会被静默丢弃）。
  探测结果整表替换静态表时，声明值按 canonical 名重新贴回，不会因某家
  `/models` 探通而丢失。
- **交集家数（coverage）作为第二排序键**：同一款模型被多少家上游同时提供。
  交集越大，「同款模型跨厂商」这条零损耗故障转移链越深——免费池天天限流，
  一个 5 家都在的模型比只有 1 家的小众预览款可靠得多。
- **auto 候选链显式分层**（此前只有「同模型跨厂商 + 按上游优先级」两段）：
  ① 锚点模型的首选提供方 → ② 同款模型的其他厂商（能力与窗口不变，最无损）
  → ③ 同质量档且窗口不低于锚点的其他模型（换模型但不掉容量）→ ④ 窗口不低于
  容量下限的其他模型 → ⑤ 其余兜底（沉底不删除）。
- **按本次请求估算上下文占用**：用 `messages` + `tools` 的字符量粗估 token
  （CJK 1.6 字符/token、其余 3.5，另加响应预留与 10% 余量），与粘性窗口取较大
  值作为容量下限。此前容量下限只看进程级粘性窗口，新会话会继承上一个会话的
  大窗口基准。

### Changed

- **锚点不再以「窗口最大」为准**：窗口大 ≠ 能力强——1M 窗口的 lite 款在工具
  调用密集的编码场景里远不如 128K 的正式款。窗口只在「本次会话装不下」时才
  参与决策（容量可行性优先于质量），未知窗口（网关未报 `context_length`）
  不当作装不下，与旧行为一致。
- **层内排序为「质量档 → 用户优先级 → 交集家数 → 窗口」**：用户优先级排在
  交集之前是刻意的，让同一家上游的多个模型保持相邻，某个模型下线时能立刻换到
  同家备选，而不是把整家上游错误地冷却掉。
- 链长上限 12（`MAX_CHAIN`）：免费池里「每个模型的全家提供方」可能有几十条，
  逐条试错会把首字延迟抬到不可接受。

### Fixed

- 集成测试里三段「模型级故障转移 / Key 轮换 / 失败触发重探」依赖前面各段
  遗留的已启用上游来兜底，池子一旦被清干净就整条链失败；现在每段先用
  `isolatePool()` 清空上游池，再布置本段 mock，断言不再随执行顺序漂移。

## [0.8.25]（未单独发布，内容并入 0.9.0）

### Added

- **两家免 Key 免费网关实测可用（示例配置，未入默认目录）**：按目录 schema
  惯例，免鉴权自建/第三方网关不入默认目录，示例见 `schema.md`；两者均已
  实测 200 出字，可直接复制进 `~/.dsh/freeroute.json` 的 `upstreams`：
  - **Kilo Code**（`https://api.kilo.ai/api/gateway`，`noAuth: true`）：免费池
    18 款，约 200 次/小时（远宽于 OpenRouter `:free` 的 50 次/天），
    `kilo-auto/free` 为自动路由；`kilo-auto/free` / `xing4.0-29b-a4b` /
    `minimax-m3.1-flash` 实测 200 出字；国内可直连。
  - **LLM7.io**（`https://api.llm7.io/v1`，`noAuth: true`）：匿名 turbo 档
    7 款（DeepSeek-V4-Flash-0731 / GLM-5.3-Flash / gpt-oss:20b / minimax-m2.7
    / nemotron-3-nano:30b / codestral-latest / mistral-Nemo），实测 200 出字；
    pro 档需付费 token；国内可直连。

### Changed

- **目录 2026-10-20 全上游 live 复查**（12 上游逐一 `/models` + chat 实测；
  远程双源部署后旧版插件免升级热拉取，本版同步仓库备份副本）：
  - **openrouter**：`:free` 15→18——minimax/minimax-m3.1-flash:free（1M，
    text+image+video）、nvidia/nemotron-3.5-super-vl:free（1M 多模态，18s
    偏慢）、xingchen-agi/xing4.0-29b-a4b:free（262k，中文推理）实测 200
    收入；lyria 系 $0 但为音乐生成，不收录。
  - **nvidia**：免费面 8→10——nemotron-3.5-super-vl-120b-a12b（825ms）、
    step-5-preview（21s）、muse-glimmer-30b（7.5s）收入；kimi-k3 已从
    `/models` 下架移除；kimi-k2.6 在列但 404 未开通、deepseek-v4.1-flash
    与 gemma-4-31b 两轮超时不收录。
  - **opencode**：`-free` 收敛为 9 款（space-bunny-free 已废弃并被上游引导
    改用 minimax-m3.1-flash-free，默认模型随切）；**本机两把 Key 均已过期**
    （`401 api_key_expired`，重新登录不会续期，需到 Console 重新生成）；
    免费档客户端围栏（FreeTierError）仍未解，第三方直调不可用。
  - **orcarouter**：`deepseek/deepseek-v4.1-flash-free`（1M、text+image）上新
    收录，实测仍撞 GitHub 账号年龄围栏 429；`orcarouter/fusion/auto` 系为
    付费款不收录；`orcarouter/free` 实测 402 allowance used up。
  - **aihubmix**：`-free` 命名 44→47——qwen3.8-flash-free / qwen3.8-max-free
    收录（撞账号 10 次试用门，计费未验）；ling-3.0-flash-free 仍 400
    cannot be served，维持观察。
  - **b-ai**：`/models` 2→62 款（hy4-preview、glm-5.3-flash、kimi-k3 等），
    零余额实测全 400 credit insufficient balance，免费档仍未恢复。
  - **amd-radeon**：11 款对话模型无下架；新增 5 款非对话（SystemOne / OCR /
    TTS 端点）不收录。
  - **sensenova / zenmux / askdiandian**：现役款复测 200，名单无增删
    （u1.5-lite 404、deepseek-v4.1-flash 403 plan 未开放）。

## [0.8.24]

### Changed

- **目录 2026-10-10 全上游 live 复查**（10 上游逐一 `/models` + chat 实测；
  远程双源已部署生效，旧版插件免升级热拉取，本版同步仓库备份副本）：
  - **openrouter**：ling-3.0-flash-fin/-sante、nex-n2.5-mini/pro、
    qwen3.8-27b、z-ai/glm-5.2、stealth/union-alpha delisted 移除；
    apodex-1.1-mini:free 上新收录；inkling 系启用 agentic harness 围栏
    （带 referer/title 头仍 403）暂保留观察；gemma-4 系 / laguna-xs 为
    上游共享池 429（暂时性）；8 款按 /models 元数据补视觉声明。
  - **opencode**：围栏依旧（space-bunny-free 仍唯一实测 200）；
    deepseek-v4-flash-free / ling-3.0-flash-fin-free / mimo-v2.5-free /
    nemotron-3-ultra-free / union-alpha 下架移除；ling-3.1-flash-free /
    step-5-preview-free / longcat-2.5-preview-free 上新（围栏未解 403）；
    默认模型切至 space-bunny-free。
  - **nvidia**：glm-5.3 / glm-5.3-flash / gpt-oss-20b / laguna-xs-2.1 /
    nemotron-3-ultra-550b / nemotron-3.5-lightning-30b 实测 200 收入
    （2→8 款）；默认模型切至 nemotron-3-super-120b-a12b（kimi-k3 当日
    3 连超时观察，90s 无首字）；deepseek-v4.1-flash / gemma-4-31b 两轮
    超时、nano-3 系 404、nano-omni 503 暂不收录。
  - **orcarouter**：tencent/hy4-preview-free 上新收录；orcarouter/free
    实测 free_quota_exhausted（日额度耗尽，非下架）；其余 -free 系撞
    新围栏 free_rate_limited——要求绑定有一定注册时长的 GitHub 账号。
  - **aihubmix**：免费面 44 款；ling-3.0-flash-free 连续三轮
    no_available_channel 移出 models；glm-4.7-flash-free / kimi-for-coding-free /
    k2.6-code-preview-free / qwen3.6-plus-preview-free / coding-minimax-m3-free /
    xiaomi-mimo-v2.5(-pro)-free 收入 models；本账号 10 次试用已耗尽
    （HTTP 200 但回试用提示、0 token），充值后恢复。
  - **amd-radeon**：DeepSeek-V4.1-Flash 重新上架实测 200 收回；
    DeepSeek-V4-Flash-Vision-Exp 实测 200 收回（均 1M 窗、视觉）；
    MinerU2.5-Pro 为 OCR 输出模型不收录。
  - **sensenova**：deepseek-v4-pro 下架移除；sensenova-6.8-flash-lite
    恢复 200 并补视觉声明；u1.5-lite(404) / deepseek-v4.1-flash(403) 不收录。
  - **b-ai**：全模型仍 insufficient_user_quota（付费对照 gpt-5.4 亦 403），
    免费档未恢复，维持免费路由退出。
  - **zenmux / askdiandian**：现役无变化（glm-4.6v-flash-free 补视觉声明）。
- **插件图标与 i18n locale 声明**：package.json 增 `icon` 与
  `./locale/*.json` 导出并把 `locale`、`icon.svg` 纳入 files（icon.svg +
  locale/en|zh.json），对齐 dsh 插件清单约定。

## [0.8.23]

### Changed

- **适配 dsh 0.1.7-rc.1**（对照 0.1.5-rc.3 逐包排查；tarball 解包比对，未安装）：
  - **settings 服务重写适配**（0.1.7 移除 settings.yaml 章节，改由插件 Config
    声明 + profile patch 驱动，`settings.update/replace/mutate` 对未知 ns 一律
    抛 `No configurable plugin entry`）：
    - `boot.js`：`settings.register` 特性检测——≤0.1.5 走注册+watch 回退；
      ≥0.1.7 静默跳过并**以默认值落盘配置文件**，使 applyPatch/setKey 等
      全部 RPC 写路径继续走文件模式（否则新装环境配置写入全断）。
    - `takeover.js`：`userDefaultExplicit()` 特性检测——新版 `settings.section`
      读 API 已移除，改走 `describe()` 用户层投影（row.user）；否则会静默
      失真导致自动接管覆盖用户显式默认模型（v0.7.2 接管纪律回归）。
  - **其余契约逐一核实兼容**：llm 适配器接口（providerInfo/providerRetryPolicy/
    listModels/resolveModel/prepareCall/stream 逐方法一致，新增
    imageRequestPricing 带默认实现）、harness.handle、webServer.register/port、
    credentials set/unset/describe/resolve、subprocess spawn/resolveExecutable、
    agentDefaultModel saveSelection/currentSelection（provider/model 仍为
    Volatile 可 mutate）、客户端 `settings.section` 插槽契约、typert-protocol
    API（超集兼容）。
  - **安装门核实**：0.1.7 插件管理器按 `semver.satisfies(runtime, peer,
    {includePrerelease: true})` 校验 `@deepseek-ai/dsh-*` peer——现有
    `^0.1.5-rc.2` 满足 0.1.7-rc.1；peer 放宽为 `>=0.1.5-rc.2` 表达前向兼容。
  - deps：devDependencies `@deepseek-ai/dsh-typert-protocol` 0.1.5-rc.2 →
    0.1.7-rc.1、`@deepseek-ai/cordis` ^4.0.2 → ^4.0.4（随宿主对齐）。
  - 验证：smoke 全过、client-integration 51 项全过；另以新式 settings mock
    （无 register/section）双案例实证——默认值落盘后接管正常触发、用户显式
    默认不被打扰。

## [0.8.22]

### Changed

- **免费模型目录 2026-09-24 复查**（live `/models` 全上游探测 + 带 Key 差分计费实测）：
  - **amd-radeon 换血**：`DeepSeek-V4.1-Flash` 上架仅一日即从 `/models` 下架移除；
    `MiMo-V2.6-Flash` 上新，实测 200 过计费门（1048k 窗、text+image 视觉），
    纳入每日 $1 免费额度——mimo v2.6 免费使用面从 aihubmix 扩到 amd-radeon。
  - **opencode 围栏按款放行**：`space-bunny-free` 实测 200 出字，收入免费档
    （围栏不再是上游级一刀切）；其余 -free 款实测仍 403 FreeTierError。
  - **openrouter**：`inclusionai/ling-3.0-flash-vl:free` 已从 `/models` 下架移除。
  - **b.ai**：`mimo-v2.6-flash` / `mimo-v2.6-pro` 上新仍为付费款（零余额 400
    insufficient balance：562/1748 credits）；`jev-latest` / `jev-1.13.0` 为
    `/v1/decisions` 专用端点非 chat，不收录。
  - **aihubmix**：44 款免费列表无变化；`ling-3.0-flash-free` 连续两日报
    no_available_channel（仍在 `/models`，持续观察）。
  - 远程双源已部署生效（双域实测与种子逐字节一致）；本地 runtime custom
    四字段已按目录同步。
  - 其余上游 live 复核无变化：orcarouter（新上均为付费款，orcaverify 系
    检测器仍不收录）、sensenova、nvidia、zenmux、askdiandian。

## [0.8.21]

### Changed

- **免费模型目录 2026-09-22 复查——mimo v2.6 系转免费**（live `/models` 全上游探测 + 带 Key 差分计费实测）：
  - **aihubmix 42→44**：`xiaomi-mimo-v2.6-flash-free` / `xiaomi-mimo-v2.6-pro-free`
    上新收录（`/models` 在列 + `-free` 命名契约；实测命中「未充值仅 10 次试用」
    的账号级试用门——既有免费款 coding-glm-5.3-free 同样命中，证明非模型级拒绝）。
    `ling-3.0-flash-free` 暂报 cannot be served（仍在 `/models`，观察项保留）。
  - **sensenova 3→6**：`sensenova-6.7-flash-lite` 已从 `/models` 下架，先于计费
    验证移除；`glm-5.2` / `kimi-k3` / `deepseek-v4-pro` / `deepseek-flash` 四款
    pricing=0 且实测 200 出字，新收入免费档；`u1-fast` / `u1.5-lite` 虽
    pricing=0 但当前账号 plan 未开放（404）、`deepseek-v4.1-flash` 被 plan 门
    403 拒绝，均暂不收录。
  - **openrouter 22→23**：`qwen/qwen3.8-27b:free` 上新（$0 定价、262k、
    text+image+video；实测连续 429 拥挤，交由插件冷却切换）。
  - **amd-radeon 5→6**：`DeepSeek-V4.1-Flash` 上新，实测 200 出字（含视觉，
    1048k 窗），纳入每日 $1 免费额度；MinerU2.5-Pro 仍为 OCR 专用未收录。
  - **b.ai 免费档未恢复**：`mimo-v2.5` / `mimo-v2.5-pro` 实测为付费款（零余额
    报 credit insufficient balance：单次 58/1748 credits），维持免费路由退出。
  - **opencode 客户端围栏依旧**：`mimo-v2.5-free` / `mimo-v2.6-flash-free`
    实测 403 FreeTierError；`mimo-v2.6-flash-free` / `jev-1.13-free` 上新先录
    models 待围栏解除。
  - **远程双源已部署生效**（config.freetokenbox.com 与 freeroute-catalog.pages.dev
    双域实测与种子逐字节一致），并补上了 0.8.20 欠下的部署；本地 runtime
    `~/.dsh/freeroute.json` 的 custom 四字段（freeModels/models/defaultModel/note）
    已按目录同步（gmi 手工上游不属目录管辖，未触碰）。
  - 其余上游 live 复核无变化：orcarouter（orcaverify 系文本检测器不收录）、
    nvidia、zenmux、askdiandian 全部在列。

## [0.8.20]

### Changed

- **免费模型目录 2026-09-18 复查**（live `/models` 全上游探测）：
  - **aihubmix 免费列表 53→42**：`gemini-3-flash-preview-free`、
    `gemini-3.5/3.6/3.7/3.8-flash-free`、`gemma-4-26b/31b-it-free`、
    `gpt-4.1(-mini/-nano)-free`、`gpt-4o-free`、`gpt-5.5-free`、
    `gpt-image-2-free`、`gpt-oss-20b-free` 共 14 款已从上游 `/models`
    下架（delisted 即无法路由，先于计费验证移除）；新上
    `agents-a1-free` / `intern-s2-free` / `union-alpha-free`（按上游
    `-free` 命名收录，计费未实测，models 元数据沿用 131072 约定）。
  - **仓库种子目录与远程同源对齐**：`freeroute-dynamic/catalog/
    freeroute-catalog.json` 此前停留在 2026-09-11 状态（b.ai 免费档
    未置空、openrouter 缺 09-16 新款、orcarouter 已下线的
    qwen3.8-27b-free 未移除、字段仍用旧名 `baseUrl`），现与主源
    config.freetokenbox.com 完全同步（`api` 字段名，解析器两者兼容），
    并叠加本次 aihubmix 复查；解析器实测通过（10 上游全部正常归一化）。
  - 其余上游 live 复核无变化：orcarouter 4 款、nvidia 2 款、zenmux 2 款、
    opencode（围栏维持置空）、askdiandian 1 款全部在列；
    openrouter `stealth/union-alpha` 不进 `/models` 属 stealth 预期，
    维持收录；b.ai / sensenova / amd-radeon 需鉴权，维持 09-16 结论。
  - **注意**：远程源（config.freetokenbox.com 与
    freeroute-catalog.pages.dev）需重新部署后本次 aihubmix 修订才对
    运行时生效；仓库内种子先行落盘。

### Dependencies

- eslint 10.9.0 → 10.11.0、@deepseek-ai/cordis 4.0.1 → 4.0.2（lint/test 全绿）。

## [0.8.18]

### Changed

- **Union Alpha stealth 预览接入**（2026-09-16 发布当日复核）：
  - **openrouter 新增 `stealth/union-alpha`**：$0 计费实测出字（cost:0）、
    262k 上下文、支持视觉、不占 `:free` 日额——freeModels 显式声明免费。
  - **opencode 上新 `union-alpha` 但免费档启用客户端围栏**：API 直调无论
    是否带 Key 均报 FreeTierError（「free tier can only be used from within
    OpenCode」），7 款 -free 暂无法从第三方工具调用——freeModels 置空、
    defaultModel 改 union-alpha，opencode 暂从免费路由退出（目录同步）。

## [0.8.17]

### Changed

- **免费模型目录 2026-09-16 全量复查**（live 探测 + 带 Key 实测）：
  - **B.AI 免费档失效**：deepseek-v4-flash / deepseek-v4-flash-vision-exp 已
    从 /models 下线；零余额账户实测全模型返回 insufficient_user_quota（含
    旧免费款 hy3 / mimo-v2.5）。种子表 freeModels 置空、models 收敛为在列
    2 款、defaultModel 改 hy3——B.AI 暂从免费路由退出（充值后可用性未验证）。
  - 远程目录同步更新并部署（config.freetokenbox.com 与
    freeroute-catalog.pages.dev 双源一致）：openrouter 新增
    z-ai/glm-5.2:free 与 inclusionai/ling-3.0-flash-vl:free、移除两款
    下线 minimax；amd-radeon 换血（Vision-Exp 下线，GLM-5.3-Flash /
    Qwen3.8-27B 上新且实测出字，MinerU2.5-Pro 为 OCR 专用未收录）；
    aihubmix minimax-m3-free 下线（54→53）；orcarouter 清理 qwen3.8-27b-free
    （orcaverify-text1.0-free 为检测专用模型不收录）；nvidia 清理 minimax-m3。
  - 高级设置 freeModels 示例与 test/e2e-bai.mjs 断言同步新现实。

## [0.8.16]

### Changed

- 行头内边距收紧 `8px 10px` → `8px`；卡片圆角 16px → 10px（与模型条目
  一致，紧凑行观感更协调）；卡身水平内边距同步对齐 8px。

## [0.8.15]

### Fixed

- **根治「旧样式层叠泄漏」**——这是 0.8.13/0.8.14 三项症状（行头
  `width: 100%`、text 堆叠换行、卡片双内边距偏高）的真正来源：`dsh web`
  进程重启/插件热更后，长开的浏览器页签里旧版本 `<style>` 成为孤儿（其
  disposer 已随旧进程消亡），旧规则顶掉新表未显式声明的属性。
  - CSS 头部加**版本标记**（`/* dsh-freeroute-client-css v<version> */`，
    构建时由 package.json 单源注入，动态/静态两条构建链同步）。
  - 挂载时执行 `sweepStaleStyles()`：按标记清扫所有非当前版本的
    freeroute 样式元素（以 `.frp-tab`/`.frp-cards` 独有选择器识别，
    不触碰宿主与第三方样式）。动态（styles.insert）与静态（web 模块）
    两条挂载路径都已接入。
  - 无头 Chrome 端到端实测：清扫后旧表（0.8.10/0.8.11 模拟）全部移除、
    当前版本表保留、宿主样式不动、`width:100%`/旧 padding/column 泄漏消失。

### Tests

- client-integration 51 项全绿（清扫函数在无 document 环境下守卫直返）。

## [0.8.14]

### Changed

- **上游/模型卡片几何修复**（无头 Chrome 实测驱动，修正三项反馈）：
  - 按反馈**删除 `.frp-ucard` 的 `padding: 12px 14px`**（连同 `gap`），内边距改由
    行头（`8px 10px`）与卡身（`10px 10px 12px`）各自承担；卡片高度 46→38px，
    不再撑宽撑高。
  - **chevron 改固定 16px 方形盒**：原先裸 '›' 旋转后字形戳出行头右缘
    （实测任意宽度恒定溢出 7px，即「head 超出外部区域」），方形盒旋转后
    溢出归零。
  - 行头/文本区显式 `flex-direction: row` + `flex-wrap: nowrap`（防御性：
    任何环境下名称/标签/圆点都不堆叠换行，超长一律省略号）。
  - ↑/↓ 图标按钮微缩（11px / padding 2px 5px），缓解行头拥挤。

### Tests

- 无头 Chrome 几何回归：200–720px 全宽度卡片高 38px、head 溢出 0、
  text 单行 20px、name 正常省略。client-integration 51 项不变全绿。

## [0.8.13]

### Changed

- **「免费」列表行几何对齐默认 provider 行**（修正 0.8.11 引入的布局偏差）：
  - 模型条目放弃比例网格列（第二列文字从行中 58% 处起排，视觉居中悬浮），
    改为单行 flex 左贴：等宽 id 定宽 + 名称·上下文弹性左对齐（超长省略）+
    chevron 靠右；条目内边距 6px → 4px 8px（≈原生 candidate 行 26px）。
  - 供应商映射行同步收紧（padding 4px 8px），与模型行同高。
  - 上游行头对齐原生 rowIdentity/rowActions 结构：名称 → Key 标签 → 状态圆点
    顺序（credentialDot 同位），控件区（↑/↓/开关）改 `margin-left:auto` 右移，
    文本区不再 `flex:1`；圆点 9px → 8px 对齐原生 credentialDot。

### Tests

- client-integration 第 7 节断言同步（行头 rowIdentity 三件套、chevron 索引、
  模型行条左贴结构），51 项全绿。

## [0.8.12]

### Changed

- **「免费」面板字号整体收一档**：行头名称 14→13px、模型 id 与供应商映射模型
  13→12px、字段值 13→12px、高级设置分组标题 15→13px、面板头标题 16→14px。
  卡片/网格/字段结构不变，仅回到紧凑排版。

## [0.8.11]

### Changed

- **「免费」面板列表形态对齐「设置 → 模型」页（默认模型列表）**：
  - 上游卡片改为宿主 rowCard 形态——透明底、`.5px` 边框、圆角 16px、内边距
    12px 14px；行头内联一行：状态圆点 + 名称（14px/500）+ Key 状态小标签
    （rowTag 同款）+ ↑/↓ + 启停开关 + 旋转 chevron；完整状态摘要（免费模型
    占比 / 冷却 / 上次探测）挪进卡身「运行状态」字段行，行头不再换行拥挤。
  - 「模型」卡条目改为宿主 modelEntry 形态——小边框盒 + 网格行
    （等宽字体模型 id | 名称 · 上下文 | chevron），点击展开「供应商」字段行，
    逐行列出上游名 + 实际映射模型（等宽字体），替代原先名称/上下文/供应商
    三行混排的紧凑行列表。
  - 卡片栈间距对齐模型页 rows（8px）；`.frp-tag` 对齐 rowTag token。

### Tests

- client-integration 第 7 节更新并新增断言（总计 51 项）：行头 Key 标签、
  运行状态字段行、modelEntry 网格行（role=button + aria-expanded）、
  供应商 vialist/viarow（上游名 + 映射模型）。

## [0.8.10]

### Changed

- **「免费」面板重排为「设置 → 插件」页同款的可展开卡片**：每家上游一张卡——
  卡片头（名称 15px/600 + 状态摘要 13px 上下两行 + ↑/↓ 优先级 + 启停开关 +
  旋转 chevron）点击就地展开卡身（密钥/测试连通/探测模型/申请链接），「模型」
  与「高级设置」（全局代理 + 远程目录）也是同款卡片；高级设置展开后是字段
  分组而非嵌套卡。样式逐 token 对齐宿主 PluginCard（`.5px` 边框、圆角 16px、
  bg-layer-3、hover 描边、开卡 bg-layer-2、chevron 旋转 180°），卡片间距 10px
  与插件页一致。旧的单外框紧凑行列表（`frp-plist`/`frp-prow`）移除。
- 可达性：卡片头 `role="button"` + `tabIndex` + `aria-expanded`，Enter/Space
  就地展开；↑/↓/启停开关 `stopPropagation` 不触发展开。
- 0.8.9 的「默认 | 免费」页签骨架保持（同样对齐插件页顶部结构：下划线页签、
  aria 角色、方向键导航、访问过的面板保持挂载）。

### Tests

- client-integration 新增第 7 节（19 断言，总计 48 项）：带状态的 React 替身 +
  完整 state 全量渲染面板——卡片栈/卡片头结构、点击与键盘展开、chevron 旋转、
  卡身字段分组、隐藏恢复行；state 未到时形状守卫降级卡不炸设置槽。

## [0.8.9]

### Changed

- **恢复「设置 → 模型」页的页签切换形态**：0.8.8 把面板迁到官方
  `settings.models.footer` 子插槽、渲染为页面底部的可折叠区块；用户反馈
  「默认 | 免费」页签切换更自然，本版回到 0.8.7 的交互——标题与介绍保持原位，
  页签条插在介绍之后（结构对齐「设置 → 插件」页：下划线页签、aria 角色、
  方向键导航），「免费」页签隐藏内置内容并承载完整面板，访问过的面板保持
  挂载；插件停止时换回原组件、移除页签条并还原可见性，完全可逆。
- 官方 footer 子插槽渲染在提供方行与添加区之后（页面底部），给不出「同一
  内容区切换默认/免费」的语义，页签形态仍需换血内置 models 条目的
  component + 在内置页 DOM 插自绘页签条。该做法在 dsh 0.1.5-rc.2 上实测可用
  （renderer/settings 客户端与 0.1.2-rc.1 字节一致），并保持防御性实现：
  只动自建节点、条目缺失退独立设置页、停止完全还原。
- 0.8.8 的其余内容不变（视觉模态契约修复、免费模型配置刷新、宿主侧测试）。

### Tests

- `client-integration` 测试随页签架构重写：换血条目（component 替换/还原、
  幂等、options 保留）、无 models 条目兜底、条目晚出现接管、停止可逆（含
  停止后不复活）、渲染形态（frp-tabpage + 默认 tabpanel 承载原组件 + 懒挂载）
  与源码契约（tablist/页签文案/MutationObserver 守护/无反引号）。

## [0.8.8]

兼容目标：dsh 0.1.5-rc.2（同时保持对 0.1.2-rc.1 起的行为兼容）。

### Fixed

- **会话内图片输入此前被宿主拦下/丢弃（0.8.6/0.8.7 的透传从未真正生效）**：
  适配器对所有模型硬编码回传 `inputModalities: ['text']`。按 dsh-llm 的
  `LlmModelInfo` 契约，**缺省 = 未知**，而**显式 `['text']` = 负能力**：
  `resolveModelInfo` 会在入站时直接拒绝附图
  （`MODEL_DOES_NOT_SUPPORT_IMAGES`），已附图的历史消息还会在派发前被投影成
  `[image omitted because this model accepts text only; …]`——模型只会「听说」
  有图。现在只有来源明确声明支持视觉的模型才回传 `['text','image']`，其余
  一律不写该字段（未知 = 图片原样透传给上游，由 4xx → 候选链自愈）。
- 视觉能力的三条来源全部接通：内置种子表（`deepseek-v4-flash-vision-exp` /
  `openrouter/free` / `ling-3.0-flash-vl` / `gemma-4` / `glm-4.6v` 等）、
  远程与 native 目录（`inputModalities: ['text','image']`、简写 `vision: true`、
  models.dev 的 `modalities.input`）、上游 `GET /models` 探测
  （OpenRouter 的 `architecture.input_modalities`、部分网关的 `input_modalities`
  / `modalities`）。自定义上游 patch 与 `apply-patch` 校验同步支持该字段。

### Changed

- **「设置 → 模型」页集成改用宿主官方子插槽 `settings.models.footer`**
  （dsh 0.1.x 起提供，0.1.5-rc.2 实测可用）：完整 FreeRoute 面板作为提供方行
  与「添加」区之后的独立区块渲染，标题行可折叠、默认展开（收起即卸载面板，
  5s 状态轮询随之停止）。删除了自 0.4 起的 DOM 换血实现——包裹内置 models
  条目的 `component`、`MutationObserver` 往宿主 DOM 插自绘页签条、隐藏/还原
  兄弟节点——那套做法依赖 `h2`/`intro` 的 DOM 形状与 React reconciliation 的
  巧合，宿主一改版就会错位或闪烁。
- 兜底路径保留：宿主未声明该子槽时（旧 dsh / 未加载模型页插件）宽限 2.5s 后
  回落到独立 freeroute 设置页；声明晚到时兜底页自动撤销，不会出现两个入口。
  插件停止时所有注册随 fiber 撤销，完全可逆。
- devDependency `@deepseek-ai/dsh-typert-protocol` `0.1.2-rc.1` → `0.1.5-rc.2`
  （对齐宿主；运行时仍优先锚定宿主自带副本）。peer 范围保持
  `>=0.1.0-rc.6 <0.2.0` 不变。

### 免费模型配置

- OpenCode Zen 种子表按 2026-09-11 live 核对重写：`x-preview-f-free` /
  `hy3-free` / `laguna-s-2.1-free` 均已下线；现役 7 款 `-free`
  （`deepseek-v4-flash-free` 为首选，含 `muse-spark-1.3/1.2-contributor-free`、
  `ling-3.0-flash-fin-free`、`nemotron-3.5-lightning-free`、`nemotron-3-ultra-free`、
  `mimo-v2.5-free`）。
- OpenRouter 种子表换成现役免费档（`openrouter/free` 等 8 款，其中 4 款带视觉
  声明）；旧表里的 `deepseek-chat-v3-0324:free` / `qwen-2.5-72b:free` 等已不再免费。
- SenseNova 首选模型对齐 `deepseek-v4-flash`；`KNOWN_BASE` 修正为
  `https://token.sensenova.cn/v1`（`api.sensenova.cn/compatible-mode/v1` 对目录
  同步与推理均返回 403）。
- 仓库内备份目录 `freeroute-dynamic/catalog/freeroute-catalog.json` 同步到线上
  10 家上游的现状（此前停在 6 家 / 2026-08-26），并补上视觉声明。

### Tests

- 新增 `freeroute-dynamic/test/client-integration.mjs`（23 断言，纯 node，无需
  浏览器）：官方 footer 注册、宽限期兜底、晚到声明接管、停止可逆、DOM 换血
  已移除的源码契约。已纳入 `npm test`。
- 宿主集成测试新增第 21 节（16 断言）锁死模态语义：声明视觉 → `['text','image']`，
  未声明/auto/未知模型 → 不带 `inputModalities`；覆盖内置 patch、native 目录、
  `vision: true` 简写与 `/models` 探测四条路径。
- smoke 与集成测试全绿（宿主 199 项 + 客户端 23 项 + smoke 全通过）。

### 发布链

- `package.json` 的 `repository` / `homepage` / `bugs` 由 `0xrushmoon/dsh-freeroute`
  修正为 `dushaobindoudou/dsh-freeroute`（npm 账号与 tag 触发的发布工作流所在
  仓库）。此前 provenance 校验按 `repository.url` 比对运行工作流的仓库，二者
  不一致导致 `npm publish` 以 E422 失败；README 徽章、CONTRIBUTING 克隆地址、
  discussions 链接、目录 `$schema` 与 OpenRouter 的 `http-referer` 同步对齐。

## [0.8.7]

### Fixed

- **入站 OpenAI wire 多模态丢图**（0.8.6 修的是出站腿，本次补上入站腿）：
  `inboundToInternal` 的 user 分支此前用 `strContent` 只抽文本——客户端以
  OpenAI 多模态形态（`content:[{type:'text'},{type:'image_url',…}]`）发来的
  图片部件在入站归一化时被**静默剥掉**，模型只会「听说」有图（实测三种
  视觉模型全部回复「没有看到图片」）。现在 `image_url` 部件转成 dsh 原生
  image 块（data URL → `data`+`mimeType`；http(s) → `url`），交由 0.8.6
  已修好的 transport 出站腿透传；file:/ 空部件按既有约定静默丢弃；纯文本
  入站（字符串 content）路径不回归。
- smoke：升级伪 `webServer` 为捕获式，挂载真实 `routeHandler` 到本地端口，
  新增「■ 4d 入站多模态」用例——OpenAI wire 带图请求必须以
  `image_url` 部件到达 mock 上游（text+image 次序与内容逐字段断言），
  并断言纯文本入站不回归。

## [0.8.6]

### Added

- **图片（视觉）内容透传**：`transport.js` 不再对 `type:'image'` 块抛
  `UNSUPPORTED_CONTENT` 硬错误。dsh 原生图片块（`data`+`mimeType` 或 `url`）
  与 OpenAI 原生 `image_url` 部件统一归一化后，以标准多模态部件数组
  （`[{type:'text',…},{type:'image_url',image_url:{url}}]`）发往上游；
  纯图片消息不虚构 text 部件；无法解析的图片块（file://、空块）静默丢弃
  而不是毒化整个请求。不识图的模型会由上游以 4xx 明确拒绝并进入既有的
  wireError/熔断分类——把「是否支持视觉」交还给路由与模型本身。
- smoke：新增出站请求体捕获，断言图片以 `image_url` 部件到达 mock 上游
  （取代旧的「本地拒绝图片」断言）。

## [0.8.5]

### Changed

- 兼容 dsh 0.1.2-rc.1：移除 4 个已废弃的 client peerDependencies
  （`@deepseek-ai/dsh-client-web-react` / `dsh-client-ui-primitives` /
  `dsh-client-ui-slots` / `dsh-client-runtime`——旧版 client 栈包名，新版
  dsh 运行时已由 `dsh-client-modules` / `dsh-cordis-client-runner` /
  `dsh-client-ui-renderer` 取代，且本插件构建产物从未 import 它们，仅产生
  安装告警并可能误导解析）。保留 `react`（optional，运行时基线模块）与
  `@deepseek-ai/dsh-typert-protocol`（强制，Typert Remote RPC 契约）。
- devDependency `@deepseek-ai/dsh-typert-protocol` 对齐宿主版本
  `0.1.0-rc.6` → `0.1.2-rc.1`（运行时本就锚定宿主副本，此举让 smoke 测试
  与线上 wire 协议同源）。

## [0.8.4]

### Fixed

- 本地日志路径：`DSH_HOME` 已指向 `.dsh` 根目录（如 `~/.dsh`）时不再重复拼接，
  修复日志写到 `~/.dsh/.dsh/freeroute/`（双重路径）的问题；现在写
  `$DSH_HOME/freeroute/freeroute.log`，未设置 `DSH_HOME` 时仍回退
  `~/.dsh/freeroute/freeroute.log`。

### Added

- 候选链按上下文窗口分层：基准 W = max(首选候选窗口, 最近一次成功服务的
  窗口（粘性）)，窗口 >= W（或未知）的候选保持原优先序在前，窗口 < W 的
  候选整体沉底，只有同窗/更大窗候选全部失败才降级到小窗口模型；候选只是
  沉底不是删除，全部大窗候选不可用时小窗候选仍按原顺序兜底。粘性基准保证
  大窗上游临时冷却、首选换人时基准不跌落（否则压缩风暴跨请求复发）；任何
  在小窗上游上的成功服务都会自然重置粘性（小 → 大方向天然安全）。auto
  上报窗口取分层后链首窗口，与实际可用候选一致且跨请求稳定。重排发生时记
  一条日志（签名变化去重）。动机：会话在大窗口上游积累出长上下文后，故障
  转移若直接切到小窗口上游，会触发「每步压缩 → 蒸发工作集 → 重读 → 再压缩」
  的压缩风暴（实测某会话 71 分钟压缩 82 次、零净进展）。

## [0.8.3]

### Fixed

- 重试策略从 `mode: 'always'` 改为 `mode: 'normal'`（`maxRetries: 2`，显式
  `retryableCodes: [EMPTY_RESPONSE, RATE_LIMIT, SERVER, TIMEOUT, TRANSPORT]`，
  backoff 不变 1s→30s / jitter 0.2）。`always` 会无上限重试永久性失败：免费池
  配额耗尽（QUOTA/AUTH）或未配置 Key（NO_UPSTREAM/MISSING_CREDENTIAL）时
  freeroute 抛出的是不可能通过重试成功的错误码，`always` 模式令请求无限挂起
  且错误永不 surfaced（冷却后每轮快速失败成 NO_UPSTREAM 仍被重试）。
  `normal` 只重试瞬时错误，永久性错误立即上抛；freeroute 内部故障转移链
  （换 Key → 换上游 → auto 兜底）继续承担跨候选恢复职责。

## [0.8.2]

### Added

- 按 dsh 插件文档（`@deepseek-ai/dsh-llm-retry`）为 freeroute 适配器配置 per-provider
  重试策略：`providerRetryPolicy` 现返回 `mode: 'always'` + 嵌套 `backoff`
  （`initialDelayMs: 1000 / maxDelayMs: 30000 / jitterRatio: 0.2`），在
  `llm.registerAdapter()` 时一次性捕获。此前省略该方法会退回 dsh-llm-retry 的
  `normal` 默认（5 次上限），现在单个模型请求失败不再受次数限制，
  由故障转移链（换 Key → 换上游 → auto 兜底）承担恢复职责。

### Changed

- 轮换/故障转移/启动日志不再打印到控制台，改写 `$DSH_HOME/.dsh/freeroute/freeroute.log`
  （ISO 时间戳行，追加写）。日志文件按 5 MB 大小或 7 天时效滚动（重命名为
  `.1`），宿主无 `fs`/`os` 注入时静默降级为 no-op。`src/host/` 与
  `src/client/` 下已无任何 `console.log`（仅 `scripts/`、`test/` 的构建与测试工具保留）。

## [0.8.19] - 2026-09-18

dsh 0.1.5-rc.2 compatibility release.

### Fixed

- **Dynamic client polling (P1)**: the dynamic client used
  `ctxRef.interval(...)`, but the restricted dynamic client context exposes
  only `get/on/provide/effect` — no timer mixin — so the panel crashed at
  mount in the dynamic form (the static artifact already used
  `setInterval`). The source now uses native `setInterval` directly with a
  disposer, in every form (static, dynamic, and future rebuilds); the static
  build script asserts the invariant instead of rewriting it.

### Changed

- `@deepseek-ai/dsh-typert-protocol` peer moved to `^0.1.5-rc.2` (the dsh
  core convention; the old `>=0.1.0-rc.6 <0.2.0` range could never resolve to
  0.1.5-rc.x under npm prerelease semantics).

## [Unreleased]

### Fixed

- 「200 + 配额通知文本」自动切换：部分网关（aihubmix 实测）配额用尽时返回
  HTTP 200 + 一段纯文本提示而非错误码，传输层视为成功，提示被当成正常回答
  流给调用方，轮换/冷却/切换全部不触发。现对正文前 240 字符做配额模板嗅探
  （命中即按 RATE_LIMIT 处理：换 Key → 上游冷却 → 链式切换下一上游），窗口
  外或非 text 块不受影响，不误伤正常长回答（集成测试含误伤对照用例）。

### Added

- 全局代理支持（默认关闭）：`设置 → 模型 → 免费 → 高级设置` 新增代理卡片，
  填一条 `http://127.0.0.1:7890` 型地址即让所有未单独配置代理的上游（对话
  请求与模型探测）共用它；优先级：上游 `custom.proxy` > 目录声明的 proxy >
  全局代理；远程目录同步始终直连。留空保存或「清除」按钮即回到直连。大陆
  网络用户无需再逐个上游改 JSON 配代理。

### Fixed

- 移除失效的 `postinstall` 软链脚本：npm 发布包的 `files` 白名单从未包含
  `scripts/`（脚本从未随包发布），该钩子在 pnpm 下被默认拦截、在 npm/yarn
  下会因找不到脚本而安装失败。v0.7.3 的加载时宿主锚定已完全取代其作用，
  删除后同时消除 pnpm 的 "Ignored build scripts" 提示噪音。
- 其他电脑安装后切到「免费」面板报 `transport failure for /api/freeroute/state: http 404`
  的根因修复：宿主按模块实例识别 Typert Remote 服务，pnpm v10 默认拦截
  postinstall（typert 软链脚本无法执行）且旧版 dsh 无 profiles 模块自愈时，
  插件解析到自己的 `@deepseek-ai/dsh-typert-protocol` 副本，类与宿主不同源，
  `/api/freeroute/*` 全部静默 404。现在 `lib/index.js` 加载时按
  「运行中的 dsh CLI 入口 → 全局 npm 布局 → 普通解析」顺序锚定宿主自己的副本，
  不再依赖 postinstall 与宿主版本（同环境 A/B 验证：0.7.2 404 → 0.7.3 200）。
- 自动接管不再覆盖用户已显式配置的默认模型（此前每次启动都会把
  `agent-default-model` 持久改写为 `freeroute/auto`，用户手动改回后重启又被清掉）。
  接管状态（`autoInjected` / `takeoverBackup`）持久化到配置文件，重启后关闭
  自动接管仍可恢复原默认；用户手动把默认改走即视为撤回授权。

### Changed

- 远程目录同步不再打印 `[freeroute] 远程目录已同步: …` 到 CLI（失败回退仍保留日志）。
- 远程目录改为按厂商增量合并：只更新远端有变更的条目、移除远端撤下的条目，
  永不写用户配置 —— 本地启停/自定义上游全量保留，不再整体覆盖。
- 「删除上游」拆分语义：自定义上游真删除；内置/远程上游改为隐藏标记
  （`removed`），远程同步不复活，面板底部提供「已隐藏 N 家 · 恢复」入口，
  新增 `freeroute.restore-upstream` RPC。

### Removed

- 远程默认目录裁剪：移除 Mistral、Google AI Studio、Groq、魔搭 ModelScope、
  SiliconFlow 硅基流动、智谱 BigModel（`freeroute-catalog.json` 仅保留实测
  可用的 OpenCode / SenseNova / OpenRouter；自建示例条目移入 schema 文档）。

### Changed（客户端）

- 密钥显示/隐藏重做：隐藏态用 `span` 星号掩码（`**************`）替代只读
  password 输入框；显示态为两行 textarea；切换按钮改为睁眼/闭眼 SVG 图标
  （`aria-label` 本地化，点击掩码亦可显示）。
- 面板与「默认 / 免费」页签文案中英文双语，跟随 dsh 的语言设置即时切换
  （`locale` 服务 + `useSyncExternalStore`；无服务时回落中文）。
- 主题令牌修正：`--dsw-alias-state-warn-primary`（原 `warning-primary` 不存在）、
  开关旋钮 `--dsw-alias-bg-base`，暗黑/浅色模式全面适配（边框/文字/掩码底色
  均随主题变化，已实测）。

## [0.7.1] - 2026-08-25

### Fixed

- 内置默认主源 `config.freetokenbox.com` 偶发不可达/访问不安全时，自动回退到
  备份源 `freeroute-catalog.pages.dev`（仅当使用内置默认主源时挂载备份；用户显式
  配置其它 `catalog.remoteUrl` 时尊重其选择，不静默切换）。
- `syncCatalog` 主源失败（非 2xx 或传输异常）自动重试备份源，并记录实际同步源
  `lastSyncUrl` 与是否回退 `lastUsedFallback`，状态层与 `status` 命令可见。

## [0.7.0] - 2026-08-25

### Changed

- 内置默认远程目录源切换到 `config.freetokenbox.com`（自有 Cloudflare 自定义域名）。

## [0.6.0] - 2026-08-25

### Added

- SenseNova re-pointed to the new `token.sensenova.cn/v1` endpoint with a
  real key: live-probed 6 models, verified free tier = `sensenova-6.8-flash-lite`,
  `sensenova-6.7-flash-lite`, `deepseek-v4-flash` (declared via `freeModels`;
  u1 series 404s, `glm-5.2` needs workspace quota). `deepseek-v4-flash` now
  has three free providers (opencode / b-ai / sensenova) for cross-provider
  failover under the generic name.
- Panel: the per-provider 删除 button is gone (upstreams are managed via
  `freeroute.json` / remote catalog). The key field is masked by default — a
  read-only `••••••` password box when configured (not editable until 显示),
  an editable box when not yet configured. Clicking 显示 toggles the editor
  open and prefills the FULL configured key ring, one key per line, straight
  into the editable textarea (empty ring for no-auth upstreams; only prefills
  when the editor is empty, so in-progress typing is never overwritten). The
  key ring is fetched via the `freeroute.get-keys` RPC and cached until
  re-saved. Header info line (端点/默认/请求统计) wraps naturally instead of
  one long clipped line.
- Advanced settings: the 远程目录（JSON）card is reordered — config-file
  path and its one-line note are split into two separate lines, and the JSON
  example block now sits directly under the URL form, with the sync status
  (尚未同步…) and the field explanation (apikey / freeModels / proxy) moved
  below it as individual wrapped lines instead of one long paragraph.
- Key field: saving a new key now returns the row straight to the masked
  hidden state (previously it stayed in the revealed editor).
- Multi-key rotation now surfaces per-key failures in the panel: when a key
  dies with AUTH / rate-limit mid-rotation, the upstream card warns
  「第 N 把 Key 失效(CODE)，已自动轮换」 (absolute key number, not the
  rotation cursor), via the new `health.keyFails` list in `freeroute.state`.


- OpenRouter onboarded with a real key: 21 zero-cost models discovered
  (19 `:free` + `openrouter/free` + `stealth/ox-alpha` via the
  `freeModels` declaration in `freeroute.json`); verified streaming
  through the plugin (`nvidia/nemotron-3.5-lightning:free`,
  `stealth/ox-alpha`, auto with failover). Free-tier daily quota is
  ~50 requests without a deposit.
- Renamed the picker entry `Auto（自动故障转移）` → `Auto（自动切换）`.

### Fixed

- Message content passthrough: the adapter only accepted the dsh
  block-array shape (`content: [{type:'text',…}]`) — any plain-string
  content (OpenAI-native shape) was silently flattened to an empty
  string, so upstreams answered an *empty message* with HTTP 200 and
  every test stayed green. Content is now normalized defensively and
  integration section 3c asserts the captured wire body carries the
  actual text (130 checks total).

- Panel polish: model rows keep a single line (id + platform count only);
  a new 详情 toggle on each row reveals name, context window, and the
  provider list (which upstream serves which real model id). The API-key
  field is masked by default with a 显示/隐藏 toggle (masked = password
  input, shown = multi-line editable box). Collapsed 模型/高级设置 cards
  no longer render a stray bottom border.
- Configuration now persists to a standalone JSON file
  (`~/.dsh/freeroute.json`, override with `FREEROUTE_CONFIG`): existing
  settings.yaml `free-proxy` state is migrated automatically on first
  boot, the file can be copied/edited/replaced for migration (changes are
  hot-reloaded within ~5s via mtime check in `state`), writes are atomic
  (tmp+rename), and secrets never land in it. An optional `keys` object
  (`{"upstream-id": ["sk-a","sk-b"]}`) imports credentials once — only
  into empty slots, never overwriting saved keys. The path is surfaced in
  高级设置.
- Removed the per-provider 清除 (clear-key) button from the panel.

### Fixed

- `sanitizeConfig` silently stripped the per-upstream `proxy` and
  `freeModels` fields from user settings — the B.AI proxy configured in
  `free-proxy.upstreams['b-ai'].custom` never actually reached curl, and
  earlier green E2E runs were carried by `NODE_USE_ENV_PROXY` alone. Both
  fields now survive the settings schema, verified end to end.

- Model lists now show **free AND usable models only**: the picker and the
  panel exclude paid models and models from upstreams without a usable
  credential (nothing you could not actually run). Explicit dispatch by
  generic name or `upstream/model` still reaches every indexed model, so
  nothing becomes unroutable — it just stops cluttering the selector.
- Integration coverage for per-upstream `proxy` argv passthrough and
  `freeModels` declaration marking (new section 3b, 117 checks total).
- b.ai E2E now asserts every b-ai curl invocation carries `--proxy` after
  the config layer, catching regressions the env-proxy harness used to mask.

### Fixed

- `sanitizeConfig` silently stripped the per-upstream `proxy` and
  `freeModels` fields from user settings — the B.AI proxy configured in
  `free-proxy.upstreams['b-ai'].custom` never actually reached curl, and
  earlier green E2E runs were carried by `NODE_USE_ENV_PROXY` alone. Both
  fields now survive the settings schema, verified end to end.

- Built-in `B.AI` provider (`api.b.ai/v1`, signup link carries the invite code
  `chat.b.ai/chat?invite_code=…`): 4 free models verified live with a real key
  (`deepseek-v4-flash`, `deepseek-v4-flash-vision-exp`, `hy3`, `mimo-v2.5`).
  Generic free-model discovery: on B.AI the free tier does not carry a `-free`
  name suffix, and paid models on a zero-balance account answer
  `access_denied: Deposit required` — so free lists are now declared
  explicitly via a `freeModels` array on the builtin entry, a remote-catalog
  entry, or per-upstream custom config, and the probe applies the declared
  marks BEFORE truncating the paid tail (the B.AI free models sit at positions
  31+ of 42 and were previously cut). Paid-vs-free exploration for such
  providers belongs on the catalog server, which the plugin re-syncs every
  30 minutes.
- Per-upstream `proxy` support (builtin/catalog/custom): appended to every
  curl invocation for that upstream (models probe + chat). B.AI is not
  directly reachable from mainland networks; this machine is configured with
  `http://127.0.0.1:7890` via user settings.

- Catalog-is-truth model refresh (free tiers rotate constantly): once a probe
  has returned a model list it becomes the ONLY source for that upstream (the
  static builtin table demotes to a seed for endpoints without `/models`, like
  SenseNova). Refresh triggers: every 10 minutes (forced re-probe of all
  enabled upstreams), on any model-level SERVER dispatch failure (e.g.
  "Model is unavailable", debounced to once per upstream per minute), and on
  key save. Learned default models that vanish from a fresh catalog are
  dropped automatically, so the next request picks from the new list.
- Multi-key rotation per upstream: paste several keys separated by newlines or
  commas - they are stored as `KEY` / `KEY_2` / … / `KEY_8` (multiple accounts
  per vendor is the norm for free quotas). AUTH or RATE_LIMIT failures rotate
  to the next key with a key-level cooldown (30 min for auth, 5 min for rate
  limit) without touching upstream health; the cursor advances on success to
  spread quota evenly. The panel shows a `Key ×N` badge; `set-key` replaces
  the whole ring, `clear-key` unsets all of it.
- `auto` now prefers same-model cross-vendor rotation: if vendors A and B both
  provide `deepseek-3.5-flash`, A's copy failing fails over to B's copy of the
  SAME model first; other models are only tried after every vendor of the
  current model is unavailable.
- Model-level failover: when a specific model on an upstream fails (e.g.
  OpenCode's catalog listing a `-free` model the provider then refuses with
  "Model is unavailable"), `auto` and the connectivity test now try up to 2
  backup free models on the SAME upstream before declaring it dead. The last
  model that actually streamed is learned per upstream and becomes the new
  default (in-memory, re-learned each session); cooldown only engages once
  every model of that upstream has failed. The test button reports which model
  worked and how many were tried.

### Fixed

- Web panel crashed with `Cannot read properties of undefined (reading
  'requests')`: the static client's Connection carrier did not unwrap the
  Typert `{ ok: true, value }` envelope, so the raw envelope was stored as
  state. The carrier now returns `envelope.value` (same pattern as
  dsh-refine), and the panel guards the state shape - any unexpected shape
  degrades to a friendly error card instead of taking down the settings slot.
  Latent since the Typert carrier was introduced; surfaced only after the
  `/api/freeroute/*` 404 fix made the endpoint reachable.
- Host half started before `settings`/`credentials`/`subprocess` were active
  and snapshotted them as `undefined` forever (`persistence: false`, no
  `/freeroute/v1` endpoint, no `/freeproxy` command, key saves could not
  persist). These are now hard `inject` dependencies (apply waits for them);
  `webServer`/`commands` late-bind self-healing (re-read + one-time
  registration retried on every tick and state read); `agentDefaultModel` is
  read at call time.
- HTTP 403 from an upstream now carries an actionable hint (key recognized but
  no permission for that model: enable it in the provider console / complete
  real-name verification). Verified against SenseNova: their compatible-mode
  endpoint has no `/models` (404, probe failure is normal there) and returns
  401 without a key, so a 403 with a configured key is an account-side
  authorization issue, not a transport bug.

### Changed

- OpenCode Zen builtin catalog re-ordered by a live 2026-08-25 probe of all 8
  free models with a real key: `x-preview-f-free` and `hy3-free` proved the
  most stable (new default `x-preview-f-free`); `mimo-v2.5-free` works but
  its free usage limit fills quickly; the nemotron models flap between OK and
  5xx; `deepseek-v4-flash-free` and `laguna-s-2.1-free` were dead upstream;
  `muse-spark-1.2-contributor-free` is region-locked (403). The Go
  subscription endpoint (`zen/go/v1`) is a separate paid tier and is not used.
- Settings panel follow-up round: the 已接管 badge is now live-derived from the
  actual default-model selection, and switching 自动接管 off restores the
  pre-takeover default (re-enabling re-takes-over). Provider rows carry the
  enable switch and icon-only ↑/↓ reorder controls inline; the detail editor
  slimmed down to a full-width multi-key textarea + one bottom action row
  (删除 · 测试连通 · 探测模型 · 保存 · 清除, with the 申请 Key / 申请教程
  links appended at the row's far right in small text), dropping the stats/note
  prose. The model list is now foldable and read-only (no per-row default
  selection, `auto` hidden). 高级设置 keeps only the remote catalog JSON
  config - the custom-upstream form was removed in favor of the catalog, which
  now also accepts a minimal entry shape (bare array or `{upstreams:[…]}`)
  with all-English field names:

  ```json
  [{ "providerName": "OpenCode Zen",
     "getkey": "https://opencode.ai/zen",
     "tutorial": "https://your.site/opencode-tutorial",
     "api": "https://opencode.ai/zen/v1",
     "apikey": ["sk-xxx", "sk-yyy"] }]
  ```

  `tutorial` becomes a real link on the panel (the old Chinese field name
  still parses for compatibility); an optional `apikey` array is imported
  wholesale into the provider's key ring on every sync (multi-key rotation),
  while entries without it leave panel-saved keys untouched; entries without
  a model list simply probe their `/models` after sync.
- Settings panel (设置 -> 模型 -> 免费) rebuilt around the native dsh
  "list core info, click for detail" pattern: a compact header (`freeroute`
  + version tag, endpoint / default / request stats in one muted line, and
  the former 一键集成 card collapsed into an 自动接管 switch beside the
  title); the 原理 intro card is gone. Providers render as an accordion
  list - each row shows only status dot, name, and key meta (free count,
  key ring size, cooldown, probe time); clicking expands the detail editor:
  enable switch, 申请 Key / 申请教程 as plain links (tutorial steps move to
  the link tooltip), multi-key textarea, 测试连通 / 探测模型, stats, and
  reorder controls. Built-in/remote/custom badges and `#N` priority labels
  were dropped - list order is the dispatch order. The model list now sets
  the default by clicking the row itself (radio-style marker instead of a
  per-row button), and low-frequency config (remote catalog, custom
  upstreams) folds into a collapsed 高级设置 row.
- Settings -> 模型 in-page interaction redesigned to mirror Settings -> 插件:
  the title and intro stay in place and a **默认 | 免费** tab bar is inserted
  right below the intro (underline tabs, ARIA roles, arrow-key navigation,
  visited panels stay mounted to preserve polling and form state - all
  matched to the host plugins-page implementation). 默认 keeps the stock
  model settings component; 免费 hides the stock content below the bar and
  shows the freeroute panel in its place. Replaces the previous title-adjacent
  免费 button + self-drawn provider row + modal design.
- Composer model picker (host `listModels` order is the display order): models
  are exposed under GENERIC ids - `deepseek-chat-v3-0324`, not
  `openrouter/deepseek/deepseek-chat-v3-0324:free` - so what you pick never
  shows internal routing. The freeroute group is one deduplicated block:
  `auto` first, then free models, then paid/probed ones. There is no emoji
  prefix anywhere (picker rows have no style slot; the description line is the
  highlight channel): free rows read 「免费模型 · N 家上游 · 失效自动切换」 and
  the group title is `FreeRoute 免费模型`. Internally an alias table records,
  per generic id, every platform offering it (upstream + raw model id);
  dispatch walks that table in upstream-priority order and fails over
  automatically, so picking e.g. `deepseek-v3.2` tries every platform that
  provides it. Legacy composite selections (`opencode/x-free`) still resolve.

- `LlmAdapter.prepareCall` implemented (mirrors the official base-class
  default): binds same-generation model metadata to the dispatch entry
  point. Without it, real sessions failed with
  `registration.adapter.prepareCall is not a function` - the integration
  rig's mock `llm` never called it, so the gap was invisible to the suite
  (now covered by three assertions).

## [0.5.0] - 2026-08-24

FreeRoute now lives inside dsh's built-in 模型 (models) settings page -
the standalone freeroute settings tab is gone.

### Added

- 设置 -> 模型 页内嵌：一个「免费」按钮紧跟页标题「模型」之后（类名从页
  面既有按钮抓取，风格与设置弹窗交互一致），一条 FreeRoute 免费模型配置行
  插在 DeepSeek 等既有提供方行的上方（provider: freeroute · 默认模型 auto
  自动路由 · 状态点显示就绪上游数；只有「编辑」没有「删除」）。两者都会弹
  出模态弹窗承载完整 freeroute 面板（ESC / 遮罩点击关闭）。实现上仍是对内
  置 models 条目的可逆换血（单属性替换 `entry.component`），叠加 DOM 装饰：
  按钮与行的结构类名均从页面活 DOM 克隆，导航始终只有一行「模型」；插件停
  止时还原组件并移除全部装饰节点。宿主没有可包装的 models 条目时退回独立
  freeroute 设置页，面板永远可达。
- Readiness re-checks immediately on settings changes and key save/clear (the
  8s poll stays as the safety net), so auto-takeover of the default model
  (`freeroute/auto`) lands without waiting for the next tick.

### Changed

- The host no longer declares itself through `llm.registerConfigurableProviders`:
  the directory row rendered below DeepSeek with a dead-end editor, and would
  have duplicated the client-drawn row. Provider presence on the models page is
  now entirely client-rendered by the wrapper (position, edit action, and
  readiness dot all under plugin control).
- The previous standalone freeroute settings section (nav sibling of 模型) is
  removed; its panel is the one the 免费 button / row edit opens.

## [0.3.0] - 2026-08-24

Provider renamed and rebuilt around the three requested upstreams (engine
version 0.4.0).

### Changed

- Provider id is now `freeroute` (was `free-router`): the composer model
  picker groups everything under a single **freeroute** provider.
- Builtin upstreams reduced to the three requested: **OpenCode Zen**
  (`opencode.ai/zen/v1`, public model list, `-free` suffix models),
  **OpenRouter**, and **SenseNova** (`api.sensenova.cn/compatible-mode/v1`).
  All previous upstreams remain available through the remote catalog.
- Settings tab relabeled to **freeroute** with order 11 — it sits directly
  below the built-in 模型 (models) settings page in the navigation (dsh
  settings pages are flat `settings.section` entries; there is no sub-tab
  slot inside the models page itself).

### Added

- Model probing: `GET <baseUrl>/models` (OpenAI format) merges each
  upstream's full usable model list on top of the free-only static catalog;
  free models (opencode `-free`, openrouter `:free`) sort first and carry a
  免费 badge. Probes run at startup, on every catalog refresh, after each
  key save, and manually via the 探测模型 button (`freeroute.probe` RPC).
- `defaultModel` now falls back to the first free model when the configured
  default disappears from the merged list.

## [0.2.0] - 2026-08-21

Complete rewrite as a multi-upstream aggregation proxy (engine version 0.3.1,
ported from the battle-tested dynamic-plugin body with a 65-assertion
integration suite).

### Added

- `free-router` model provider with transparent failover **before the first
  token** (empty-response detection included; post-output failures surface).
- Eight builtin free-tier upstreams (OpenRouter / Groq / Google AI Studio /
  SiliconFlow / Zhipu / ModelScope / Cerebras / Mistral) with per-upstream
  signup tutorials, key storage via the credentials service, enable/priority
  controls, connectivity tests, and health/stats.
- Class-based cooldowns: auth/config 10 min, rate-limit 60 s, others
  exponential backoff capped at 10 min.
- Remote catalog: JSON on Cloudflare Pages/R2 (native format or models.dev
  `api.json`, zero-cost models auto-filtered), auto-refresh, user-configurable
  URL — ship new upstream lists without releasing the plugin.
- Custom upstreams (self-hosted uni-api / new-api / LiteLLM gateways,
  optional no-auth) via a validated patch RPC.
- Settings panel 设置 → 模型 · FreeRoute 免费代理 over a Typert `freeroute`
  Remote namespace + Connection RPC carrier.
- Local OpenAI-compatible endpoint `/freeroute/v1/*` for external tools.
- Auto-takeover: saves `free-router/auto` as default once any upstream is
  ready (once per process, opt-out).
- `/freeproxy` text status command.

### Removed

- v0.1 `/free` command and OpenRouter-only rotation logic (superseded by the
  provider adapter; rotation now happens per-request inside the adapter).

## [0.1.0] - 2026-08-21

### Added

- `/free` command: `status` / `list` / `use <id>` / `rotate` / `reset`.
- Live OpenRouter free-model discovery (public `/api/v1/models` endpoint,
  `:free` ids only, 1h cache, sorted by context length).
- Free-first default: `use`/`rotate` rewrite the `agent-default-model`
  settings user layer.
- Rate-limit watcher on `agent/request-error`: marks the active free model
  exhausted on 429-class failures and rotates the default.
- Zero runtime dependencies; missing host services degrade to guidance.

[0.5.0]: https://github.com/dushaobindoudou/dsh-freeroute/releases/tag/v0.5.0
[0.3.0]: https://github.com/dushaobindoudou/dsh-freeroute/releases/tag/v0.3.0
[0.2.0]: https://github.com/dushaobindoudou/dsh-freeroute/releases/tag/v0.2.0
[0.1.0]: https://github.com/dushaobindoudou/dsh-freeroute/releases/tag/v0.1.0
