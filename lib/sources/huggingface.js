import { fetchJson, makeRow, fmtNum } from '../util.js'

const API = 'https://huggingface.co/api/models'
const SORT = { trending: 'trendingScore', downloads: 'downloads', likes: 'likes' }
// 只请求榜单真正用到的字段；不猜服务端未文档化的 expand 项
const FIELDS = ['downloads', 'likes', 'trendingScore', 'pipeline_tag', 'tags', 'createdAt']

/** 纯函数：Hub /api/models 响应 -> 行数组 */
export function normalizeHf(data, metric = 'trending') {
  const items = Array.isArray(data) ? data : []
  return items.map((m) => {
    const id = m?.id ?? m?.modelId ?? 'unknown'
    const raw = Number(m?.[SORT[metric] ?? 'trendingScore']) || 0
    const tags = Array.isArray(m?.tags) ? m.tags : []
    const pipeline = m?.pipeline_tag || tags.find((t) => typeof t === 'string' && !t.includes(':')) || ''
    return makeRow({
      id,
      url: `https://huggingface.co/${id}`,
      subtitle: String(pipeline).slice(0, 60),
      value: raw,
      display: metric === 'trending' ? String(Math.round(raw)) : fmtNum(raw),
    })
  })
}

export async function hfRank({ metric = 'trending', topN = 8, filter = '', token = '', signal } = {}) {
  const sort = SORT[metric] ?? 'trendingScore'
  const params = new URLSearchParams()
  params.set('sort', sort)
  params.set('direction', '-1')
  params.set('limit', String(Math.min(Math.max(topN, 1), 100)))
  for (const f of FIELDS) params.append('expand[]', f)
  if (filter) params.append('filter', filter)

  const headers = token ? { authorization: `Bearer ${token}` } : {}
  const data = await fetchJson(`${API}?${params}`, { headers, signal })
  return normalizeHf(data, metric).slice(0, topN)
}
