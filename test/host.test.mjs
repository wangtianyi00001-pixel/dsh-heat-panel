import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// store.js 在模块加载时固定 $DSH_HOME，所以环境变量必须在动态 import 之前设好
const tmp = await mkdtemp(join(tmpdir(), 'dsh-heat-host-'))
process.env.DSH_HOME = tmp
delete process.env.DSH_HEAT_GITHUB_TOKEN
delete process.env.GITHUB_TOKEN

const cacheDir = join(tmp, 'cache', 'dsh-heat-panel')
await mkdir(cacheDir, { recursive: true })
const now = new Date().toISOString()
const row = (id, display) => ({ id, url: `https://github.com/${id}`, subtitle: 'TS', value: 1, display })
await writeFile(join(cacheDir, 'snapshot.json'), JSON.stringify({
  v: 1,
  snapshots: {
    'github:stars': { rows: [row('a/one', '100')], at: now },
    'huggingface:trending': { rows: [row('org/model', '701')], at: now },
    'npm:weekly': { rows: [row('react', '1.2万')], at: now },
  },
}))

// 新鲜快照 + fetch 立即失败，保证集成测试绝不联网、也不会挂住
globalThis.fetch = async () => { throw new Error('offline in test') }
const { apply } = await import('../lib/index.js')

after(async () => {
  await rm(tmp, { recursive: true, force: true })
})

function createHost() {
  const calls = { strip: [], panel: [], on: [], refresh: [] }
  const dshGo = {
    strip: (id, fn) => calls.strip.push({ id, fn }),
    panel: (id, cfg) => calls.panel.push({ id, cfg }),
    on: (id, fn) => calls.on.push({ id, fn }),
    refresh: (id, scope) => calls.refresh.push({ id, scope }),
  }
  const ctx = {
    inject: (services, cb) => {
      assert.deepEqual(services, ['dshGo'], '顶层 inject 必须写死 dshGo，不能带 ? 也不能放外层')
      cb({ dshGo })
    },
  }
  return { ctx, calls }
}

function optionsNode(view, hasValue) {
  return view.children.find((c) => c.type === 'options' && c.options.some((o) => o.value === hasValue))
}

test('宿主集成：注册形状、按 scope 隔离、动作分发与效果合法性', async (t) => {
  const { ctx, calls } = createHost()
  apply(ctx)
  await new Promise((r) => setTimeout(r, 40)) // 等 boot() 读完配置和快照

  const strip = calls.strip.find((x) => x.id === 'heat-strip')
  const panel = calls.panel.find((x) => x.id === 'heat')
  const fallback = calls.on.find((x) => x.id === 'heat')
  assert.ok(strip, '状态条 heat-strip 已注册')
  assert.ok(panel, '面板 heat 已注册')
  assert.ok(fallback, 'on(heat) 兜底已注册')

  const disposers = []
  t.after(() => { for (const d of disposers) { try { d() } catch { /* 取消函数不该抛 */ } } })

  // data / strip 订阅首帧数据形状合法
  const panelEmits = []
  disposers.push(panel.cfg.data({ sessionId: 'A' }, (d) => panelEmits.push(d)))
  assert.ok(panelEmits.length >= 1)
  for (const d of panelEmits) {
    assert.equal(typeof d.updatedAt, 'string')
    assert.equal(typeof d.platform, 'string')
    assert.equal(typeof d.metric, 'string')
  }
  const stripEmits = []
  disposers.push(strip.fn({ sessionId: 'A' }, (d) => stripEmits.push(d)))
  assert.equal(typeof stripEmits.at(-1).text, 'string')
  assert.equal(stripEmits.at(-1).icon, 'chart')

  // 默认平台
  assert.match(panel.cfg.view({ sessionId: 'A' }, { locale: 'zh-CN' }).title, /GitHub/)

  // 在 A 切平台：返回 refresh，A 变 HF，B（另一个 scope）不受影响
  assert.deepEqual(
    panel.cfg.actions.platform({ sessionId: 'A' }, { value: { value: 'huggingface' } }),
    { refresh: true },
  )
  assert.match(panel.cfg.view({ sessionId: 'A' }, { locale: 'zh-CN' }).title, /Hugging Face/)
  assert.match(panel.cfg.view({}, { locale: 'zh-CN' }).title, /GitHub/, 'scope 隔离：B 没被串台')

  // 在 B 切指标：B 变 forks，A 仍是 trending
  panel.cfg.actions.metric({}, { value: { value: 'forks' } })
  assert.equal(optionsNode(panel.cfg.view({}, { locale: 'zh-CN' }), 'forks').selected, 'forks')
  assert.equal(
    optionsNode(panel.cfg.view({ sessionId: 'A' }, { locale: 'zh-CN' }), 'trending').selected,
    'trending',
  )

  // select 别名 / 裸字符串 / 多选数组都要能识别
  assert.equal(panel.cfg.actions.select({}, { value: 'npm' }).refresh, true)
  assert.equal(optionsNode(panel.cfg.view({}, { locale: 'zh-CN' }), 'weekly').selected, 'weekly')
  assert.equal(panel.cfg.actions.platform({}, { value: { values: ['github'] } }).refresh, true)
  assert.equal(panel.cfg.actions.platform({}, { value: '不是选项' }).toast, '未知选项')

  // 点榜单行 -> 先记选中项并提示是否拉取；取消后恢复
  assert.deepEqual(
    panel.cfg.actions.pick({ sessionId: 'A' }, { value: { args: { id: 'a/one', url: 'https://github.com/a/one' } } }),
    { refresh: true },
  )
  assert.ok(JSON.stringify(panel.cfg.view({ sessionId: 'A' }, { locale: 'zh-CN' })).includes('要拉取 a/one'))
  assert.deepEqual(panel.cfg.actions.cancel({ sessionId: 'A' }), { refresh: true })
  assert.ok(!JSON.stringify(panel.cfg.view({ sessionId: 'A' }, { locale: 'zh-CN' })).includes('要拉取'))

  // 效果白名单
  assert.deepEqual(
    panel.cfg.actions.open({}, { value: { url: 'https://github.com/x/y' } }),
    { link: 'https://github.com/x/y' },
  )
  assert.equal(panel.cfg.actions.open({}, { value: { url: 'javascript:alert(1)' } }).toast, '链接不可用')
  const cp = panel.cfg.actions.copy({})
  assert.equal(typeof cp.copy, 'string')
  assert.ok(cp.copy.length <= 8000)
  assert.equal(typeof panel.cfg.actions.refresh({}).toast, 'string')

  // 兜底 handler：action 名对不上时按值自动分发
  assert.equal(fallback.fn({ sessionId: 'A' }, { action: 'whatever', value: { value: 'npm' } }).refresh, true)
  assert.match(panel.cfg.view({ sessionId: 'A' }, { locale: 'zh-CN' }).title, /npm/)
  assert.equal(fallback.fn({}, { action: 'copy' }).copy.length > 0, true)

  // 视图变化确实触发了带 scope 的 refresh
  assert.ok(calls.refresh.length > 0)
  assert.ok(calls.refresh.every((r) => r.id === 'heat'))
  assert.ok(calls.refresh.some((r) => r.scope?.sessionId === 'A'))
})
