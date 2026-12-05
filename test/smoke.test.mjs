import test from 'node:test'
import assert from 'node:assert/strict'
import { buildView, copyText, stripText } from '../lib/view.js'
import { normalizeGithub } from '../lib/sources/github.js'
import { normalizeHf } from '../lib/sources/huggingface.js'
import { normalizeNpm, daySequence, npmRank, clearDaysCache } from '../lib/sources/npm.js'
import {
  fmtNum,
  fmtPercent,
  utcDay,
  mapLimit,
  scopeKey,
  scopeObject,
  fetchJson,
  makeRow,
  PROBE,
  PLATFORMS,
  metricOptions,
} from '../lib/util.js'

const makeCv = (over = {}) => ({
  platform: 'github',
  metric: 'stars',
  snapshot: null,
  status: 'ok',
  error: null,
  ...over,
})

const rows = [
  { id: 'acme/alpha', url: 'https://github.com/acme/alpha', subtitle: 'TypeScript', value: 123456, display: '12.3万' },
  { id: 'acme/beta', url: 'https://github.com/acme/beta', subtitle: 'Rust', value: 9800, display: '9800' },
]
const snap = { rows, at: new Date().toISOString() }

test('视图：空态可序列化、不超 32 KiB', () => {
  const v = buildView(makeCv({ status: 'loading' }), { locale: 'zh-CN' })
  assert.equal(v.v, 2)
  assert.equal(v.type, 'stack')
  const json = JSON.stringify(v)
  assert.ok(!json.includes('undefined'))
  assert.ok(Buffer.byteLength(json, 'utf8') < 32 * 1024)
  const opts = v.children.filter((c) => c.type === 'options')
  assert.equal(opts.length, 2)
  // 《组件目录》要求 id；协议措辞含糊，故 id / action 双写
  for (const o of opts) {
    assert.equal(typeof o.id, 'string')
    assert.equal(typeof o.action, 'string')
    assert.ok(o.options.length <= 8)
  }
  assert.equal(typeof v.title, 'string', '根节点 title 是 stack 的合法属性，顺带标出当前平台')
})

test('视图：只画可达平台，单平台时收起平台切换行', () => {
  const one = buildView(makeCv({ available: ['github'] }), { locale: 'zh-CN' })
  const opts = one.children.filter((c) => c.type === 'options')
  assert.equal(opts.length, 1)
  assert.equal(opts[0].id, 'metric')
  const hint = one.children.find((c) => c.type === 'text' && String(c.text).includes('Hugging Face'))
  assert.ok(hint, '隐藏的平台要留一句说明，不能悄悄消失')

  const two = buildView(makeCv({ available: ['github', 'npm'] }), { locale: 'zh-CN' })
  const pf = two.children.find((c) => c.type === 'options' && c.id === 'platform')
  assert.deepEqual(pf.options.map((o) => o.value), ['github', 'npm'])
  assert.equal(pf.selected, 'github')

  // 选中平台被隐藏时退回第一个可用平台，而不是画一张空表
  const moved = buildView(
    makeCv({ platform: 'huggingface', metric: 'trending', available: ['github'], status: 'error' }),
    {},
  )
  assert.match(moved.title, /GitHub/)
  assert.deepEqual(Object.keys(PROBE).sort(), ['github', 'huggingface', 'npm'])
})

test('视图：有快照时榜单行带打开动作，且不塞未验证的图标名', () => {
  const v = buildView(makeCv({ snapshot: snap }), {})
  const list = v.children.find((c) => c.type === 'list')
  assert.equal(list.items.length, 2)
  assert.equal(list.items[0].action.id, 'pick', 'GitHub 行先问是否拉取，不再直接跳转')
  assert.equal(list.items[0].action.args.id, 'acme/alpha')
  assert.equal(list.items[0].trailing, '12.3万')
  assert.equal('icon' in list.items[0], false)
  assert.ok(stripText(makeCv({ snapshot: snap })).includes('12.3万'))
  assert.ok(copyText(makeCv({ snapshot: snap })).includes('acme/alpha'))
})

test('视图：点行先问是否拉取，下载完成显示路径与复制动作', () => {
  const pending = buildView(
    makeCv({ snapshot: snap, pending: { id: 'acme/alpha', url: 'https://github.com/acme/alpha' }, dir: '/tmp/dl' }),
    { locale: 'zh-CN' },
  )
  const flat = JSON.stringify(pending)
  assert.ok(flat.includes('要拉取 acme/alpha'), '确认块要写清拉的是哪一项')
  assert.ok(flat.includes('"action":"download"') && flat.includes('"action":"cancel"'))
  assert.ok(flat.includes('/tmp/dl'))

  const done = buildView(
    makeCv({ download: { state: 'done', text: '已保存 a.tgz（1 KB）', path: '/tmp/dl/a.tgz' } }),
    { locale: 'zh-CN' },
  )
  const flatDone = JSON.stringify(done)
  assert.ok(flatDone.includes('/tmp/dl/a.tgz'))
  assert.ok(flatDone.includes('"action":"copyPath"'))
  assert.ok(flatDone.includes('"tone":"good"'))
})

test('视图：长项目名截断，底部说明用数据绑定', () => {
  const long = { rows: [{ ...rows[0], id: 'codecrafters-io/build-your-own-x' }], at: snap.at }
  const v = buildView(makeCv({ snapshot: long }), {})
  const topMetric = v.children[0].children[0]
  assert.ok(topMetric.value.length <= 20)
  const footnote = v.children.find((c) => c.type === 'text' && c.text?.$)
  assert.equal(footnote.text.$, 'data.footnote')
})

test('视图：错误态把上游原因带进空态文案，方便定位 403', () => {
  const v = buildView(makeCv({ status: 'error', error: 'HTTP 403' }), {})
  const empty = v.children.find((c) => c.type === 'text' && typeof c.text === 'string' && c.text.includes('403'))
  assert.ok(empty)
})

test('GitHub：stars / forks / gained 三种口径', () => {
  const data = {
    items: [
      { full_name: 'a/one', html_url: 'https://github.com/a/one', stargazers_count: 4200, forks_count: 310, language: 'TS' },
      { full_name: 'b/two', html_url: 'https://github.com/b/two', stargazers_count: 99, forks_count: 900, language: 'Go' },
    ],
  }
  assert.equal(normalizeGithub(data, 'stars')[0].display, '4,200')
  assert.equal(normalizeGithub(data, 'forks')[1].value, 900)
  assert.equal(normalizeGithub({ items: [{ full_name: 'x', __gained: 77 }] }, 'gained')[0].display, '+77')
  assert.equal(normalizeGithub({}, 'stars').length, 0)
})

test('Hugging Face：trendingScore / downloads / likes', () => {
  const data = [
    { id: 'org/model', trendingScore: 701, downloads: 758489, likes: 1643, pipeline_tag: 'text-generation' },
  ]
  assert.equal(normalizeHf(data, 'trending')[0].display, '701')
  assert.equal(normalizeHf(data, 'downloads')[0].display, '75.8万')
  assert.equal(normalizeHf(data, 'likes')[0].value, 1643)
  assert.ok(normalizeHf(data, 'trending')[0].url.startsWith('https://huggingface.co/'))
  assert.equal(normalizeHf('not-an-array', 'trending').length, 0)
})

test('npm：按日历日对齐，一次日序列同时喂三种指标', () => {
  const days = Array.from({ length: 30 }, (_, i) => ({
    day: `2026-01-${String(i + 1).padStart(2, '0')}`,
    downloads: i < 23 ? 10 : 20,
  }))
  const end = '2026-01-30'
  const weekly = normalizeNpm('react', days, 'weekly', end)
  const monthly = normalizeNpm('react', days, 'monthly', end)
  const growth = normalizeNpm('react', days, 'growth', end)
  assert.equal(weekly.value, 140)
  assert.equal(monthly.value, 370)
  assert.equal(growth.value, 1)
  assert.equal(fmtPercent(growth.value), '+100%')
})

test('npm：上游少给几天，近 7 天口径不漂移', () => {
  const days = Array.from({ length: 7 }, (_, i) => ({
    day: `2026-01-${String(24 + i).padStart(2, '0')}`,
    downloads: 20,
  }))
  const r = normalizeNpm('react', days, 'weekly', '2026-01-30')
  assert.equal(r.value, 140, '缺失的日子按 0 补齐，而不是把数组末尾当下标切')
  const g = normalizeNpm('react', days, 'growth', '2026-01-30')
  assert.equal(g.value, null, '上一个窗口无数据时不编造增长率')
  assert.equal(g.display, '—')
  assert.equal(daySequence('2026-01-03', 3).join(','), '2026-01-01,2026-01-02,2026-01-03')
})

test('npm：三个指标共享一次 range 请求，切 Tab 不重复打上游', async () => {
  const original = globalThis.fetch
  let calls = 0
  const days = Array.from({ length: 30 }, (_, i) => ({
    day: new Date(Date.now() - (30 - i) * 86_400_000).toISOString().slice(0, 10),
    downloads: 10 + i,
  }))
  globalThis.fetch = async () => {
    calls++
    return { ok: true, json: async () => ({ downloads: days }) }
  }
  try {
    clearDaysCache()
    await npmRank({ metric: 'weekly', watchlist: ['react'], topN: 3 })
    await npmRank({ metric: 'monthly', watchlist: ['react'], topN: 3 })
    await npmRank({ metric: 'growth', watchlist: ['react'], topN: 3 })
    assert.equal(calls, 1)
  } finally {
    globalThis.fetch = original
    clearDaysCache()
  }
})

test('scope 规范化：去空值 + 排序 + 值编码，两份面板不串台', () => {
  assert.equal(scopeKey({}), '(global)')
  assert.equal(scopeKey({ sessionId: 'A', turnId: 'T' }), 'sessionId=A&turnId=T')
  assert.equal(scopeKey({ turnId: 'T', sessionId: 'A' }), 'sessionId=A&turnId=T')
  assert.equal(scopeKey({ sessionId: '', callId: 'C' }), 'callId=C')
  assert.notEqual(scopeKey({ sessionId: 'a&b=c' }), scopeKey({ sessionId: 'a', callId: 'b=c' }))
  assert.deepEqual(scopeObject({ sessionId: 'A', bogus: 'x' }), { sessionId: 'A' })
})

test('工具函数：数字格式 / 并行池 / 指标表 / 行 URL 白名单', async () => {
  assert.equal(fmtNum(123456), '12.3万')
  assert.equal(fmtNum(240000000), '2.4亿')
  assert.equal(fmtNum(null), '—')
  assert.match(utcDay(-1), /^\d{4}-\d{2}-\d{2}$/)
  assert.equal(Object.keys(PLATFORMS).length, 3)
  assert.equal(metricOptions('npm').length, 3)
  assert.equal(makeRow({ id: 'x', url: 'javascript:alert(1)' }).url, '')
  assert.equal(makeRow({ id: 'x', url: 'https://a.b' }).url, 'https://a.b')
  assert.deepEqual(await mapLimit([1, 2, 3, 4, 5], 2, async (n) => n * 2), [2, 4, 6, 8, 10])
  assert.deepEqual(await mapLimit([1, 2], 2, async (n) => { if (n === 1) throw new Error('x'); return n }), [null, 2])
})

test('fetchJson：超时会 abort 请求，不把 URL 解析异常盖住原错误', async () => {
  const original = globalThis.fetch
  let aborted = false
  globalThis.fetch = (_url, opts) => new Promise((_resolve, reject) => {
    opts.signal.addEventListener('abort', () => { aborted = true; reject(new Error('aborted')) })
  })
  try {
    await assert.rejects(() => fetchJson('https://example.invalid/x', { timeoutMs: 30 }))
    assert.equal(aborted, true)
  } finally {
    globalThis.fetch = original
  }
})
