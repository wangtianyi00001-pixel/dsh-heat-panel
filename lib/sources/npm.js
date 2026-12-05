import { fetchJson, makeRow, fmtNum, fmtPercent, utcDay, sum, mapLimit } from '../util.js'

const API = 'https://api.npmjs.org/downloads/range'
const WINDOW_DAYS = 30
const DAYS_TTL = 10 * 60_000
const CACHE_MAX = 200

// 三个指标用的是同一份 30 天日序列。切 Tab 不该把 22 个包重查一遍，
// 否则一轮下来 66 次请求，很容易吃 429。按 pkg|start|end 短时复用。
const daysCache = new Map()

/** 仅供单测清理；正式运行靠 TTL + 上限自洽 */
export function clearDaysCache() {
  daysCache.clear()
}

/** 按日历日生成 [endDay-(n-1) .. endDay] 的日期串，UTC */
export function daySequence(endDay, n) {
  const end = new Date(`${endDay}T00:00:00Z`)
  const out = []
  for (let i = n - 1; i >= 0; i--) {
    out.push(new Date(end.getTime() - i * 86_400_000).toISOString().slice(0, 10))
  }
  return out
}

/**
 * 纯函数：把 30 天日序列折算成三种指标，一次请求喂三个 Tab。
 * 按 `day` 字段对齐日历，而不是按数组下标切片——上游对某些包可能少给几天，
 * 按下标切会把「近 7 天」悄悄算成「最后 7 个有数据的日子」。
 */
export function normalizeNpm(name, days, metric = 'weekly', endDay = utcDay(-1)) {
  const byDay = new Map()
  for (const d of Array.isArray(days) ? days : []) {
    if (typeof d?.day === 'string') byDay.set(d.day, Number(d?.downloads) || 0)
  }
  const seq = daySequence(endDay, WINDOW_DAYS).map((day) => byDay.get(day) ?? 0)
  const last7 = sum(seq.slice(-7))
  const prev7 = sum(seq.slice(-14, -7))
  const last30 = sum(seq)
  const growth = prev7 > 0 ? (last7 - prev7) / prev7 : null
  const base = {
    id: name,
    url: `https://www.npmjs.com/package/${name}`,
    subtitle: `近 30 天 ${fmtNum(last30)} · 上一个 7 天 ${fmtNum(prev7)}`,
  }
  if (metric === 'growth') {
    return makeRow({ ...base, value: growth, display: fmtPercent(growth) })
  }
  if (metric === 'monthly') {
    return makeRow({ ...base, value: last30, display: fmtNum(last30) })
  }
  return makeRow({ ...base, value: last7, display: fmtNum(last7) })
}

/** scoped 包先试 %2F 编码，部分网关不认时退回原样路径 */
async function fetchRange(pkg, start, end, signal) {
  const encoded = encodeURIComponent(pkg)
  const candidates = pkg.startsWith('@') ? [encoded, pkg] : [encoded]
  let lastErr
  for (const p of candidates) {
    try {
      return await fetchJson(`${API}/${start}:${end}/${p}`, { timeoutMs: 9000, signal })
    } catch (e) {
      lastErr = e
    }
  }
  throw lastErr ?? new Error('npm downloads API 无响应')
}

async function getDays(pkg, start, end, signal) {
  const ck = `${pkg}|${start}|${end}`
  const hit = daysCache.get(ck)
  if (hit && Date.now() - hit.at < DAYS_TTL) return hit.days
  const data = await fetchRange(pkg, start, end, signal)
  const days = Array.isArray(data?.downloads) ? data.downloads : []
  daysCache.set(ck, { at: Date.now(), days })
  if (daysCache.size > CACHE_MAX) daysCache.delete(daysCache.keys().next().value)
  return days
}

export async function npmRank({ metric = 'weekly', topN = 8, watchlist = [], signal } = {}) {
  const start = utcDay(-WINDOW_DAYS)
  const end = utcDay(-1)
  // npm 没有「全站 Top N 下载榜」，只能按已知包名查；并发 4 避免 429
  const rows = await mapLimit(watchlist.slice(0, 40), 4, async (name) => {
    const pkg = String(name).trim()
    if (!pkg) return null
    const days = await getDays(pkg, start, end, signal)
    return normalizeNpm(pkg, days, metric, end)
  })
  const ok = rows.filter(Boolean)
  // 全失败时明确报错，别让上层把「被网络策略拦 / 429」误判成「真的没有热门包」
  if (!ok.length && watchlist.length) {
    throw new Error('npm downloads API 全部请求失败（网络策略 / 429）')
  }
  return ok
    .sort((a, b) => (b.value ?? -Infinity) - (a.value ?? -Infinity))
    .slice(0, topN)
}
