// 平台与指标定义：三个平台口径不同，不强行对齐成 3x3 九宫格
export const PLATFORMS = {
  github: {
    label: 'GitHub',
    note: 'GitHub Search API · 匿名 60 次/小时，建议配置只读 PAT',
    metrics: {
      stars: { label: 'Stars', unit: '星标', note: '仓库累计 star 数' },
      forks: { label: 'Forks', unit: '复刻', note: '仓库累计 fork 数' },
      gained: { label: '近一周新增', unit: '新增 star', note: '在累计 star Top N 内按最近一个周粒度桶重排，非全站新增榜、非自然 7 日；限流较敏感' },
    },
  },
  huggingface: {
    label: 'Hugging Face',
    // 口径存在资料分歧，未经本环境实测（出口 403）：见 AUDIT.md「待实机核对」
    note: 'Hub /api/models · downloads 字段口径请实机核对（官方近 30 天 / 第三方有歧义）',
    metrics: {
      trending: { label: 'Trending', unit: '热度分', note: '官方 trendingScore，日更，最能反映当下动量' },
      downloads: { label: 'Downloads', unit: '下载量', note: 'Hub downloads 字段；口径请实机核对' },
      likes: { label: 'Likes', unit: '收藏', note: 'Hub 累计点赞（≈收藏）' },
    },
  },
  npm: {
    label: 'npm',
    note: 'npm downloads API · 无全站 Top 榜，按 watchlist 采样',
    metrics: {
      weekly: { label: '周下载', unit: '近 7 天', note: '近 7 天下载量' },
      growth: { label: '周环比', unit: '环比', note: '近 7 天 vs 前 7 天变化率' },
      monthly: { label: '月下载', unit: '近 30 天', note: '近 30 天下载量' },
    },
  },
}

export const PLATFORM_OPTIONS = Object.entries(PLATFORMS).map(([value, p]) => ({
  label: p.label,
  value,
}))

export const DEFAULT_METRIC = {
  github: 'stars',
  huggingface: 'trending',
  npm: 'weekly',
}

export function metricOptions(platform) {
  return Object.entries(PLATFORMS[platform].metrics).map(([value, m]) => ({
    label: m.label,
    value,
  }))
}

export function metricLabel(platform, metric) {
  return PLATFORMS[platform].metrics[metric]?.unit ?? metric
}

/** 中文计数：1.2万 / 3.4亿，无效值统一画「—」 */
export function fmtNum(n) {
  if (!Number.isFinite(n)) return '—'
  if (Math.abs(n) >= 1e8) return trimZero((n / 1e8).toFixed(1)) + '亿'
  if (Math.abs(n) >= 1e4) return trimZero((n / 1e4).toFixed(1)) + '万'
  return new Intl.NumberFormat('zh-CN').format(Math.round(n))
}

export function fmtPercent(r) {
  if (!Number.isFinite(r)) return '—'
  const s = (r * 100).toFixed(1).replace(/\.0$/, '')
  return (r > 0 ? '+' : '') + s + '%'
}

function trimZero(s) {
  return s.replace(/\.0$/, '')
}

/** UTC 日期串，offset 为相对今天的天数（负数表示过去） */
export function utcDay(offset = 0) {
  const d = new Date()
  d.setUTCDate(d.getUTCDate() + offset)
  return d.toISOString().slice(0, 10)
}

export function tsLabel(iso) {
  if (!iso) return '暂无'
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return '暂无'
  const p = (n) => String(n).padStart(2, '0')
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
}

export function sum(arr) {
  return arr.reduce((a, b) => a + (Number.isFinite(b) ? b : 0), 0)
}

/**
 * 协议 §3.1 的 scope 规范化：去掉空值、按键名排序。
 * 同一面板在「全部功能」(空 scope) 和「对话详情」(带 sessionId) 打开时，
 * 必须是两份独立的视图状态，否则一处切平台会串到另一处。
 * 值做 encodeURIComponent，避免 sessionId 里的 & / = 造成 key 碰撞。
 */
export function scopeKey(scope) {
  const s = scope && typeof scope === 'object' ? scope : {}
  const keys = ['callId', 'messageId', 'sessionId', 'turnId']
    .filter((k) => typeof s[k] === 'string' && s[k].length > 0)
    .sort()
  return keys.length
    ? keys.map((k) => `${k}=${encodeURIComponent(s[k])}`).join('&')
    : '(global)'
}

/** 重建规范化后的 scope 对象，供 refresh(id, scope) 使用 */
export function scopeObject(scope) {
  const s = scope && typeof scope === 'object' ? scope : {}
  const keys = ['callId', 'messageId', 'sessionId', 'turnId']
    .filter((k) => typeof s[k] === 'string' && s[k].length > 0)
  return Object.fromEntries(keys.map((k) => [k, s[k]]))
}

/** 带并发上限的 map，失败返回 null，交给上层降级 */
export async function mapLimit(items, limit, fn) {
  const out = new Array(items.length)
  let i = 0
  const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    while (i < items.length) {
      const at = i++
      try {
        out[at] = await fn(items[at], at)
      } catch {
        out[at] = null
      }
    }
  })
  await Promise.all(workers)
  return out
}

export async function fetchJson(url, { headers = {}, timeoutMs = 9000, signal } = {}) {
  const ac = new AbortController()
  const abort = () => ac.abort()
  if (signal) {
    if (signal.aborted) ac.abort()
    else signal.addEventListener('abort', abort, { once: true })
  }
  const timer = setTimeout(abort, timeoutMs)
  try {
    const res = await fetch(url, {
      headers: {
        accept: 'application/json',
        'user-agent': 'dsh-heat-panel/0.1 (+dsh-go native plugin)',
        ...headers,
      },
      signal: ac.signal,
    })
    if (!res.ok) {
      let host = ''
      try { host = new URL(url).host } catch { /* 错误信息不该覆盖原异常 */ }
      throw new Error(`HTTP ${res.status}${host ? ` · ${host}` : ''}`)
    }
    return await res.json()
  } finally {
    clearTimeout(timer)
    if (signal) signal.removeEventListener('abort', abort)
  }
}

/**
 * 可达性探测：只打最小的端点，决定面板里露哪几个平台。
 * GitHub 用 rate_limit（不占 Search 额度），HF / npm 各取一条最小数据。
 */
export const PROBE = {
  github: 'https://api.github.com/rate_limit',
  huggingface: 'https://huggingface.co/api/models?limit=1',
  npm: 'https://api.npmjs.org/downloads/point/last-day/react',
}

/** 超时、DNS 失败、代理拦截、非 2xx 都算不可达；未知平台按可达处理 */
export async function probePlatform(platform, { timeoutMs = 6000, signal } = {}) {
  const url = PROBE[platform]
  if (!url) return true
  await fetchJson(url, { timeoutMs, signal })
  return true
}

/** 统一行结构，视图层只认这一种；url 只允许 https，避免 link 效果被丢 */
export function makeRow({ id, url, subtitle, value, display }) {
  const safeUrl = typeof url === 'string' && url.startsWith('https://') ? url : ''
  return {
    id: String(id ?? 'unknown'),
    url: safeUrl,
    subtitle: String(subtitle || ''),
    value: Number.isFinite(value) ? value : null,
    display: String(display ?? '—'),
  }
}
