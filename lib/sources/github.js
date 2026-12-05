import { fetchJson, makeRow, fmtNum, mapLimit } from '../util.js'

const API = 'https://api.github.com'
// stargazers/history 在官方「标星 REST API」文档里随 2026-03-10 版本一起给出。
// 若你的 GHE 不认这个版本头，把它退回 2022-11-28 即可（Search API 不受影响）。
const GH_API_VERSION = '2026-03-10'

/** 纯函数：Search API 响应 -> 行数组，方便单测 */
export function normalizeGithub(data, metric = 'stars') {
  const items = Array.isArray(data?.items) ? data.items : []
  return items.map((r) => {
    const stars = Number(r?.stargazers_count) || 0
    const forks = Number(r?.forks_count) || 0
    const base = {
      id: r?.full_name ?? 'unknown',
      url: r?.html_url ?? `https://github.com/${r?.full_name ?? ''}`,
      subtitle: [r?.language, (r?.description || '').slice(0, 60)].filter(Boolean).join(' · '),
    }
    if (metric === 'forks') return makeRow({ ...base, value: forks, display: fmtNum(forks) })
    if (metric === 'gained') {
      const g = Number(r?.__gained)
      return makeRow({ ...base, value: Number.isFinite(g) ? g : null, display: Number.isFinite(g) ? '+' + fmtNum(g) : '—' })
    }
    return makeRow({ ...base, value: stars, display: fmtNum(stars) })
  })
}

export async function githubRank({ metric = 'stars', topN = 8, query = 'stars:>1000', token = '', signal } = {}) {
  const headers = { 'x-github-api-version': GH_API_VERSION }
  // PAT 只留在引擎侧，绝不写进视图或下发给 App
  if (token) headers.authorization = `Bearer ${token}`

  const sort = metric === 'forks' ? 'forks' : 'stars'
  const q = query || 'stars:>1000'
  const url = `${API}/search/repositories?q=${encodeURIComponent(q)}&sort=${sort}&order=desc&per_page=${Math.min(topN, 20)}`
  const data = await fetchJson(url, { headers, signal })

  let rows = normalizeGithub(data, metric)

  if (metric === 'gained') {
    // 「近一周」= GitHub 周粒度 history 的最近一个统计桶（非自然 7 日）。
    // 该端点可能 422（被限流 / 2026-07 起的 stargazer 访问收紧），单项降级成「—」。
    // 并发限 4，避免一次切榜就打满匿名 60 次/小时额度。
    rows = await mapLimit(rows, 4, async (row) => {
      try {
        const h = await fetchJson(`${API}/repos/${row.id}/stargazers/history?per_page=1`, { headers, signal })
        const weeks = Array.isArray(h) ? h : []
        if (!weeks.length) return { ...row, value: null, display: '—' }
        const gained = Number(weeks[0]?.total) || 0
        return { ...row, value: gained, display: '+' + fmtNum(gained) }
      } catch {
        return { ...row, value: null, display: '—' }
      }
    })
    // 整列都是「—」时别把「累计 star Top N」伪装成涨速榜，直接让上层标 stale
    if (rows.length && rows.every((r) => r.value === null)) {
      throw new Error('star history 全部不可用（限流 / 端点收紧）')
    }
  }

  return rows.sort((a, b) => (b.value ?? -1) - (a.value ?? -1)).slice(0, topN)
}
