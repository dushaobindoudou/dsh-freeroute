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

