import os from 'node:os'
import path from 'node:path'
import { loadConfig, loadSnapshots, saveSnapshots } from './store.js'
import { buildView, stripText, copyText } from './view.js'
import { downloadTo, fmtBytes, planDownload } from './download.js'
import {
  DEFAULT_METRIC,
  PLATFORMS,
  probePlatform,
  tsLabel,
  scopeKey,
  scopeObject,
} from './util.js'
import { githubRank } from './sources/github.js'
import { hfRank } from './sources/huggingface.js'
import { npmRank } from './sources/npm.js'

export const name = 'dsh-heat-panel'

const FALLBACK_CONFIG = {
  refreshMinutes: 30,
  topN: 8,
  githubQuery: 'stars:>1000',
  githubToken: '',
  hfFilter: '',
  npmWatchlist: [],
  downloadDir: '',
  maxDownloadMB: 200,
}

export function apply(ctx) {
  // 必须写 ['dshGo']，不能写 ['dshGo?']，也不能放进顶层 inject
  ctx.inject(['dshGo'], (host) => {
    let config = null
    let snapshots = {}
    const statusByKey = new Map()
    const errorByKey = new Map()
    const views = new Map()        // scopeKey -> { platform, metrics }，按面板实例隔离
    const inflight = new Map()     // cacheKey -> Promise，按榜单键隔离
    const controllers = new Map()  // cacheKey -> AbortController
    const listeners = new Set()
    let timer = null

    // 拉取（下载）同时最多跑两个，避免手机网络被打满
    let running = 0
    const MAX_RUNNING = 2

    function downloadDir() {
      const cfg = config || FALLBACK_CONFIG
      return cfg.downloadDir || path.join(os.homedir(), 'workspace', 'downloads')
    }

    // 上游可达性：探一次管 5 分钟，只有结论变化时才让面板重取视图
    const AVAIL_TTL = 5 * 60_000
    const avail = new Map()        // platform -> { ok, at }
    const probing = new Map()      // platform -> Promise，重复探测去重
    let probePromise = null
    let lastProbeAt = 0
    let availSig = ''

    /* ---------- 状态装配 ---------- */

    function vsFor(scopeOrKey) {
      const k = typeof scopeOrKey === 'string' ? scopeOrKey : scopeKey(scopeOrKey)
      let vs = views.get(k)
      if (!vs) {
        vs = { platform: 'github', metrics: { ...DEFAULT_METRIC } }
        views.set(k, vs)
      }
      return vs
    }

    function cacheKeyOf(vs) {
      return `${vs.platform}:${vs.metrics[vs.platform]}`
    }

    function splitKey(k) {
      const i = k.indexOf(':')
      const platform = k.slice(0, i)
      const metric = k.slice(i + 1)
      if (!PLATFORMS[platform] || !PLATFORMS[platform].metrics[metric]) {
        throw new Error(`invalid cache key: ${k}`)
      }
      return [platform, metric]
    }

    /** 视图/状态数据只认这一种只读上下文，不含全局可变引用 */
    function cvFor(vs) {
      const k = cacheKeyOf(vs)
      return {
        platform: vs.platform,
        metric: vs.metrics[vs.platform],
        snapshot: snapshots[k] || null,
        status: statusByKey.get(k) || (snapshots[k] ? 'ok' : 'loading'),
        error: errorByKey.get(k) || null,
        available: availKeys(),
        dir: downloadDir(),
        pending: vs.pending || null,
        download: vs.download || null,
      }
    }

    /* ---------- 上游可达性 ---------- */

    /** 可用平台；一个都探不通时退回全部（离线也要能看到上次快照） */
    function availKeys() {
      const all = Object.keys(PLATFORMS)
      const ok = all.filter((p) => avail.get(p)?.ok !== false)
      return ok.length ? ok : all
    }

    function availSignature() {
      return availKeys().join(',')
    }

    /** 当前面板选中的平台不可达时切到第一个可用平台；返回被切换的榜单键 */
    function applyAvailability() {
      const keys = availKeys()
      const switched = new Set()
      for (const vs of views.values()) {
        if (keys.includes(vs.platform)) continue
        vs.platform = keys[0]
        vs.pending = null
        switched.add(cacheKeyOf(vs))
      }
      for (const k of switched) maybeRefresh(k).catch(() => {})
      return switched
    }

    function publishAvailability() {
      lastProbeAt = Date.now()
      const sig = availSignature()
      if (sig === availSig) return
      availSig = sig
      applyAvailability()
      notify('all')   // 选项变了，让打开着的面板重取一次视图
    }

    function probeOnce(platform) {
      if (probing.has(platform)) return probing.get(platform)
      const p = (async () => {
        // 冷 DNS / 网络抖动会让第一次探测超时：再试一次，别一次就打上「不可达」
        let ok = false
        try {
          await probePlatform(platform, { timeoutMs: 6000 })
          ok = true
        } catch {
          try {
            await probePlatform(platform, { timeoutMs: 4000 })
            ok = true
          } catch {
            ok = false
          }
        }
        avail.set(platform, { ok, at: Date.now() })
        probing.delete(platform)
      })()
      probing.set(platform, p)
      return p
    }

    function probeAll() {
      if (probePromise) return probePromise
      probePromise = Promise.all(Object.keys(PLATFORMS).map(probeOnce))
        .then(publishAvailability)
        .finally(() => { probePromise = null })
      return probePromise
    }

    /** 某个平台刚拉取失败时只补探它；失败了不一定不可达（限流 / 5xx） */
    async function probeAfterFailure(platform) {
      await probeOnce(platform)
      publishAvailability()
    }

    function footnoteOf(cv) {
      const p = PLATFORMS[cv.platform]
      const parts = [p.note]
      if (cv.status === 'loading') parts.push('· 正在拉取…')
      if (cv.status === 'refreshing') parts.push('· 正在刷新…')
      if (cv.error) parts.push(`· ${cv.error}`)
      parts.push(`· 快照 ${tsLabel(cv.snapshot?.at)}`)
      return parts.filter(Boolean).join(' ')
    }

    function dataOf(cv) {
      return {
        updatedAt: tsLabel(cv.snapshot?.at),
        footnote: footnoteOf(cv),
        status: cv.status,
        platform: cv.platform,
        metric: cv.metric,
        error: cv.error,
      }
    }

    function stripData(cv) {
      return {
        text: stripText(cv),
        icon: 'chart',
        tone: cv.status === 'error' || cv.status === 'stale' ? 'warn' : 'muted',
      }
    }

    function globalRefresh() {
      try { host.dshGo.refresh('heat') } catch { /* 老桥接没有 refresh：忽略 */ }
    }

    /** 只让某一个面板实例重取视图（下载完成 / 失败后更新那一行状态） */
    function refreshScope(sk) {
      for (const l of listeners) {
        if (l.scopeKey !== sk) continue
        try { host.dshGo.refresh('heat', scopeObject(l.scope)) } catch { /* 老桥接忽略 */ }
        return
      }
    }

    /** changedKeys: null=只推数据；Set=这些榜单变了要重取视图；'all'=全局重取 */
    function notify(changedKeys = null) {
      for (const l of [...listeners]) {
        const cv = cvFor(vsFor(l.scopeKey))
        try {
          l.emit(l.kind === 'strip' ? stripData(cv) : dataOf(cv))
        } catch {
          // 单个订阅者出错不影响其他订阅，更不能让插件被判违规
        }
      }
      if (!changedKeys) return
      if (changedKeys === 'all') {
        // 可见平台变了：每个打开着的面板都要重取视图，同样按 scope 逐个发
        const seen = new Set()
        for (const l of listeners) {
          if (seen.has(l.scopeKey)) continue
          seen.add(l.scopeKey)
          try { host.dshGo.refresh('heat', scopeObject(l.scope)) } catch { globalRefresh() }
        }
        if (!seen.size) globalRefresh()
        return
      }

      // refresh(id, scope?) 按 scope 匹配订阅，必须对每种 scope 各发一次，
      // 否则带 sessionId 的 chat.panel / session.tab 收不到 stale。
      const seen = new Set()
      for (const l of listeners) {
        if (!changedKeys.has(cacheKeyOf(vsFor(l.scopeKey)))) continue
        const s = scopeObject(l.scope)
        const sk = scopeKey(s)
        if (seen.has(sk)) continue
        seen.add(sk)
        try { host.dshGo.refresh('heat', s) } catch { globalRefresh() }
      }
      if (!seen.size) globalRefresh()
    }

    /* ---------- 刷新 ---------- */

    function fetchRows(platform, metric, cfg, signal) {
      const common = { topN: cfg.topN, signal }
      if (platform === 'github') {
        return githubRank({ ...common, metric, query: cfg.githubQuery, token: cfg.githubToken })
      }
      if (platform === 'huggingface') {
        return hfRank({ ...common, metric, filter: cfg.hfFilter })
      }
      return npmRank({ ...common, metric, watchlist: cfg.npmWatchlist })
    }

    /** 请求被取消时把状态还原，别让面板永远卡在 loading/refreshing */
    function restoreStatus(k) {
      statusByKey.set(k, snapshots[k] ? 'ok' : 'loading')
    }

    async function refreshKey(k, signal) {
      const [platform, metric] = splitKey(k)
      statusByKey.set(k, snapshots[k] ? 'refreshing' : 'loading')
      notify()
      try {
        const rows = await fetchRows(platform, metric, config || FALLBACK_CONFIG, signal)
        if (!rows.length) throw new Error('上游返回空榜单')
        if (signal.aborted) {
          restoreStatus(k)
          return
        }
        snapshots[k] = { rows, at: new Date().toISOString() }
        statusByKey.set(k, 'ok')
        errorByKey.delete(k)
        saveSnapshots(snapshots).catch(() => {})
      } catch (e) {
        if (signal.aborted) {
          restoreStatus(k)
          return
        }
        // 失败保留上次快照，不抛给桥接（连续 5 次违规会降级成网页版）
        statusByKey.set(k, snapshots[k] ? 'stale' : 'error')
        errorByKey.set(k, String(e?.message || e).slice(0, 120))
        // 拉不动可能是限流 / 5xx，也可能真没网：单独补探一次这个平台
        probeAfterFailure(platform).catch(() => {})
      }
      notify(new Set([k]))
    }

    function maybeRefresh(k, force = false) {
      if (inflight.has(k)) return inflight.get(k)
      if (!config) return Promise.resolve()
      const age = snapshots[k]?.at ? Date.now() - Date.parse(snapshots[k].at) : Infinity
      if (!force && Number.isFinite(age) && age < config.refreshMinutes * 60_000) {
        return Promise.resolve()
      }
      const ac = new AbortController()
      controllers.set(k, ac)
      const p = refreshKey(k, ac.signal).finally(() => {
        inflight.delete(k)
        controllers.delete(k)
      })
      inflight.set(k, p)
      return p
    }

    function tick() {
      if (listeners.size && Date.now() - lastProbeAt > AVAIL_TTL) probeAll().catch(() => {})
      const keys = new Set([...listeners].map((l) => cacheKeyOf(vsFor(l.scopeKey))))
      for (const k of keys) maybeRefresh(k).catch(() => {})
    }

    /** 有人看时才做过期检查；最后一个订阅离开后停表并取消在途请求 */
    function subscribe(kind, scope, emit) {
      const sk = scopeKey(scope)
      const entry = { kind, scope, scopeKey: sk, emit }
      listeners.add(entry)
      const cv = cvFor(vsFor(sk))
      try {
        emit(kind === 'strip' ? stripData(cv) : dataOf(cv))
      } catch {
        // 首次 emit 也不该冒泡成「数据函数抛错」违规
      }
      if (!timer) {
        timer = setInterval(tick, 60_000)
        // 别让轮询计时器挂住 Node 进程（测试、热重载、引擎退出时）
        timer.unref?.()
      }
      // 有人打开面板才探上游，平时不替用户打无谓的请求
      if (Date.now() - lastProbeAt > AVAIL_TTL) probeAll().catch(() => {})
      maybeRefresh(cacheKeyOf(vsFor(sk))).catch(() => {})
      return () => {
        const k = cacheKeyOf(vsFor(sk))
        listeners.delete(entry)
        // 每个新会话都会生成一份 vs，不清理会随 sessionId 无限累积
        if (![...listeners].some((l) => l.scopeKey === sk)) views.delete(sk)
        if (![...listeners].some((l) => cacheKeyOf(vsFor(l.scopeKey)) === k)) {
          controllers.get(k)?.abort()
        }
        if (listeners.size === 0 && timer) {
          clearInterval(timer)
          timer = null
        }
      }
    }

    async function boot() {
      try {
        config = await loadConfig()
        snapshots = await loadSnapshots()
      } catch (e) {
        config = FALLBACK_CONFIG
        errorByKey.set('github:stars', String(e?.message || e).slice(0, 120))
      }
      notify('all')
      tick()
    }
    void boot()

    /* ---------- 点按 ---------- */

    /** options 的回传形状在不同 App 上可能是 {value} / {values:[...]} / 裸字符串 */
    function extractValue(raw) {
      if (typeof raw === 'string') return raw
      if (Array.isArray(raw)) return typeof raw[0] === 'string' ? raw[0] : null
      if (raw && typeof raw === 'object') {
        if (typeof raw.value === 'string') return raw.value
        if (Array.isArray(raw.values) && typeof raw.values[0] === 'string') return raw.values[0]
        if (typeof raw.selected === 'string') return raw.selected
        if (raw.args && typeof raw.args.value === 'string') return raw.args.value
      }
      return null
    }

    /**
     * 不依赖具体的 action 名：按值落在「平台集合」还是「指标集合」自动分发。
     * options 的动作字段在不同桥接版本里可能是 id 也可能是 action，所以
     * platform / metric / select 三个名字都指向它，另外用 on('heat') 兜底。
     */
    function applySelect(scope, event) {
      const vs = vsFor(scope)
      const v = extractValue(event?.value) ?? extractValue(event)
      let changed = false
      if (typeof v === 'string' && PLATFORMS[v]) {
        if (!availKeys().includes(v)) return { toast: '该平台当前不可达' }
        if (v !== vs.platform) {
          vs.pending = null
          vs.download = null
        }
        vs.platform = v
        changed = true
      } else if (typeof v === 'string' && PLATFORMS[vs.platform].metrics[v]) {
        vs.metrics[vs.platform] = v
        changed = true
      }
      if (!changed) return { toast: '未知选项' }

      const k = cacheKeyOf(vs)
      errorByKey.delete(k)
      notify(new Set([k]))
      maybeRefresh(k).catch(() => {})
      // 让发起这次点按的面板立刻重取视图（按 scope 隔离，不影响别的面板）
      return { refresh: true }
    }

    function openHandler(scope, event) {
      const vs = vsFor(scope)
      const url = event?.value?.url ?? event?.value?.args?.url ?? vs.pending?.url
      return typeof url === 'string' && url.startsWith('https://')
        ? { link: url }
        : { toast: '链接不可用' }
    }

    /* ---------- 拉取（下载） ---------- */

    /** 点击榜单行：先记下选中项，面板重取视图后显示「是否拉取」 */
    function pickHandler(scope, event) {
      const a = event?.value?.args ?? event?.value ?? {}
      const id = typeof a.id === 'string' ? a.id.trim().slice(0, 120) : ''
      if (!id) return { toast: '这一项没有可拉取的条目' }
      const vs = vsFor(scope)
      vs.pending = {
        id,
        url: typeof a.url === 'string' && a.url.startsWith('https://') ? a.url : '',
        platform: vs.platform,
      }
      vs.download = null
      return { refresh: true }
    }

    function cancelHandler(scope) {
      vsFor(scope).pending = null
      return { refresh: true }
    }

    function downloadHandler(scope) {
      const vs = vsFor(scope)
      const pick = vs.pending
      if (!pick) return { toast: '先点一个条目' }
      if (vs.download?.state === 'downloading') return { toast: '正在下载，稍等' }
      if (running >= MAX_RUNNING) return { toast: '同时最多下载两个' }
      if (!config) return { toast: '配置载入中，稍后再试' }
      // 每次下载带一个令牌：中途又选了别的条目，旧任务的结果不要盖掉新状态
      const token = Symbol('dl')
      vs.dlToken = token
      vs.download = { state: 'downloading', text: `正在下载 ${pick.id}…`, path: '' }
      void runDownload(scope, vs, pick, token)
      return { refresh: true, toast: '开始下载，完成后自动更新' }
    }

    async function runDownload(scope, vs, pick, token) {
      running++
      try {
        const cfg = config || FALLBACK_CONFIG
        const plan = await planDownload(pick.platform, pick.id, { token: cfg.githubToken })
        if (!plan) throw new Error('这个平台暂不支持拉取')
        const out = await downloadTo(downloadDir(), plan, {
          maxBytes: cfg.maxDownloadMB * 1024 * 1024,
        })
        if (vs.dlToken !== token) return
        vs.download = { state: 'done', text: `已保存 ${out.filename}（${fmtBytes(out.bytes)}）`, path: out.path }
        vs.pending = null
      } catch (e) {
        if (vs.dlToken !== token) return
        vs.download = { state: 'error', text: `下载失败：${String(e?.message || e).slice(0, 80)}`, path: '' }
      } finally {
        running--
        refreshScope(scopeKey(scope))
      }
    }

    function copyPathHandler(scope) {
      const d = vsFor(scope).download
      return d?.path ? { copy: d.path, toast: '路径已复制' } : { toast: '还没有下载文件' }
    }

    function refreshHandler(scope) {
      if (!config) return { toast: '配置载入中，稍后再试' }
      maybeRefresh(cacheKeyOf(vsFor(scope)), true).catch(() => {})
      return { toast: '后台刷新中，完成后自动更新' }
    }

    function copyHandler(scope) {
      return { copy: copyText(cvFor(vsFor(scope))), toast: '榜单已复制' }
    }

    function fallbackHandler(scope, event) {
      switch (event?.action) {
        case 'open': return openHandler(scope, event)
        case 'refresh': return refreshHandler(scope)
        case 'copy': return copyHandler(scope)
        case 'pick': return pickHandler(scope, event)
        case 'download': return downloadHandler(scope)
        case 'cancel': return cancelHandler(scope)
        case 'copyPath': return copyPathHandler(scope)
        default: return applySelect(scope, event)
      }
    }

    const selectHandler = (scope, event) => applySelect(scope, event)
    const actions = {
      platform: selectHandler,
      metric: selectHandler,
      select: selectHandler,   // 兼容另一种 options 动作名
      open: openHandler,
      refresh: refreshHandler,
      copy: copyHandler,
      pick: pickHandler,
      download: downloadHandler,
      cancel: cancelHandler,
      copyPath: copyPathHandler,
    }

    host.dshGo.strip('heat-strip', (scope, emit) => subscribe('strip', scope, emit))

    host.dshGo.panel('heat', {
      view: (scope, caps) => buildView(cvFor(vsFor(scope)), caps),
      data: (scope, emit) => subscribe('panel', scope, emit),
      actions,
    })

    // 面板动作名与 App 不一致时的兜底；给了 actions 表的桥接通常不会走到这里
    host.dshGo.on('heat', fallbackHandler)
  })
}
