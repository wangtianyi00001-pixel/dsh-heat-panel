import {
  PLATFORMS,
  PLATFORM_OPTIONS,
  metricOptions,
  metricLabel,
  tsLabel,
} from './util.js'

/**
 * 视图结构固定，榜单行直接由当前快照生成。
 * 不依赖列表绑定语法；快照变化后由宿主调 ctx.dshGo.refresh('heat', scope) 重取视图。
 *
 * cv（context view）是按 scope 隔离后的一份只读快照：
 * { platform, metric, snapshot, status, error }
 * 由 lib/index.js 组装，这里不碰全局状态，便于单测。
 */

/** metric 的数值区很窄，长 repo / model id 先截断，别把三列撑爆 */
function shortId(s, max = 20) {
  const t = String(s ?? '—')
  return t.length > max ? '…' + t.slice(-(max - 1)) : t
}

export function buildView(cv, caps) {
  const zh = !caps?.locale || caps.locale.startsWith('zh')
  // 只画可达平台：探测没给结论或全都不通时退回全部，别让面板变空
  const avail = Array.isArray(cv.available) && cv.available.length
    ? cv.available.filter((k) => PLATFORMS[k])
    : []
  const shown = avail.length ? avail : Object.keys(PLATFORMS)
  const platform = shown.includes(cv.platform) ? cv.platform : shown[0]
  const p = PLATFORMS[platform]
  const hidden = Object.keys(PLATFORMS).filter((k) => !shown.includes(k))
  const snap = cv.snapshot || null
  const rows = Array.isArray(snap?.rows) ? snap.rows : []
  const top = rows[0]
  const stale = cv.status === 'stale' || cv.status === 'error'

  const list = rows.length
    ? {
        type: 'list',
        items: rows.map((r, i) => ({
          title: r.id,
          subtitle: `#${i + 1} · ${r.subtitle || metricLabel(platform, cv.metric)}`,
          trailing: r.display,
          ...(i === 0 ? { tone: 'good' } : {}),
          // GitHub / npm 点一下先问「要不要拉取」；HF 模型太大，仍打开项目页
          ...(r.url
            ? { action: platform === 'huggingface'
                ? { id: 'open', args: { url: r.url } }
                : { id: 'pick', args: { id: r.id, url: r.url } } }
            : {}),
        })),
      }
    : {
        type: 'text',
        text: cv.status === 'loading' || cv.status === 'refreshing'
          ? (zh ? '正在拉取榜单…' : 'Loading rankings…')
          : (zh ? `暂无数据${cv.error ? `（${cv.error}）` : ''}，点「刷新」重试。` : 'No data yet. Tap Refresh.'),
        tone: 'muted',
      }

  const dir = typeof cv.dir === 'string' ? cv.dir : ''
  const pending = cv.pending && typeof cv.pending === 'object' ? cv.pending : null
  const dl = cv.download && typeof cv.download === 'object' ? cv.download : null

  const pendingBlock = pending
    ? {
        type: 'stack',
        children: [
          { type: 'callout', tone: 'info', text: zh ? `要拉取 ${pending.id} 吗？` : `Download ${pending.id}?` },
          ...(dir ? [{ type: 'text', tone: 'muted', text: zh ? `存到 ${dir}` : `Saved to ${dir}` }] : []),
          {
            type: 'actions',
            items: [
              { label: zh ? '下载' : 'Download', action: 'download', style: 'primary' },
              { label: zh ? '打开页面' : 'Open page', action: 'open' },
              { label: zh ? '取消' : 'Cancel', action: 'cancel' },
            ],
          },
        ],
      }
    : null

  const dlBlock = dl
    ? {
        type: 'stack',
        children: [
          {
            type: 'callout',
            tone: dl.state === 'error' ? 'bad' : dl.state === 'done' ? 'good' : 'info',
            text: String(dl.text || ''),
          },
          ...(dl.state === 'done' && dl.path
            ? [{ type: 'text', tone: 'muted', text: String(dl.path) }]
            : []),
          ...(dl.state === 'done' && dl.path
            ? [{ type: 'actions', items: [{ label: zh ? '复制路径' : 'Copy path', action: 'copyPath' }] }]
            : []),
        ],
      }
    : null

  return {
    v: 2,
    accent: 'app',
    type: 'stack',
    // 根节点 title 是 stack 的合法属性（工具卡折叠摘要）；面板里顺带标出当前平台
    title: zh ? `开源热度榜 · ${p.label}` : `OSS Heat · ${p.label}`,
    style: { card: 'surface', padding: 'M', gap: 'M' },
    children: [
      {
        type: 'row',
        children: [
          {
            type: 'metric',
            label: zh ? '榜首' : 'Top 1',
            value: shortId(top?.id),
            caption: p.label,
          },
          {
            type: 'metric',
            label: metricLabel(platform, cv.metric),
            value: top?.display ?? '—',
            caption: zh ? '第一名数值' : 'leading value',
          },
          {
            type: 'metric',
            label: zh ? '更新时间' : 'Updated',
            value: { $: 'data.updatedAt' },
            caption: stale
              ? (zh ? '源异常 · 显示上次快照' : 'stale snapshot')
              : (zh ? '本地快照' : 'local snapshot'),
          },
        ],
      },
      ...(pendingBlock ? [pendingBlock] : []),
      ...(dlBlock ? [dlBlock] : []),
      // 《组件目录》里 options 的动作字段是 id；协议 §4.4 又把它叫 "action 名"，
      // 两处措辞不一致，故 id / action 双写，宿主侧另有 on('heat') 兜底。
      // 跑官方 check 时 action 会记一条 unknown-field 提示，删掉即可消除。
      // 只剩一个平台时平台行没有意义，连选项一起收起来。
      ...(shown.length > 1
        ? [{
            type: 'options',
            id: 'platform',
            action: 'platform',
            options: PLATFORM_OPTIONS.filter((o) => shown.includes(o.value)),
            selected: platform,
          }]
        : []),
      {
        type: 'options',
        id: 'metric',
        action: 'metric',
        options: metricOptions(platform),
        selected: cv.metric,
      },
      ...(hidden.length
        ? [{
            type: 'text',
            tone: 'muted',
            text: zh
              ? `暂不可达，已隐藏：${hidden.map((k) => PLATFORMS[k].label).join('、')}`
              : `Unreachable, hidden: ${hidden.map((k) => PLATFORMS[k].label).join(', ')}`,
          }]
        : []),
      list,
      // 绑定而不是静态文字：刷新中 / 上游报错能随数据推送即时更新，不必重取视图
      { type: 'text', text: { $: 'data.footnote' }, tone: 'muted' },
      {
        type: 'actions',
        items: [
          { label: zh ? '刷新' : 'Refresh', icon: 'refresh', action: 'refresh' },
          { label: zh ? '复制榜单' : 'Copy', icon: 'copy', action: 'copy' },
        ],
      },
    ],
  }
}

export function stripText(cv) {
  const p = PLATFORMS[cv.platform]
  const top = cv.snapshot?.rows?.[0]
  return top ? `${p.label} · ${top.display}` : '开源热度榜 · 载入中'
}

export function copyText(cv) {
  const p = PLATFORMS[cv.platform]
  const rows = cv.snapshot?.rows || []
  const lines = [
    `${p.label} · ${metricLabel(cv.platform, cv.metric)} · ${tsLabel(cv.snapshot?.at)}`,
    ...rows.map((r, i) => `${i + 1}. ${r.id}  ${r.display}${r.subtitle ? `  (${r.subtitle})` : ''}`),
  ]
  return lines.join('\n').slice(0, 8000)
}
