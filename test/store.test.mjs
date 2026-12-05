import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const tmp = await mkdtemp(join(tmpdir(), 'dsh-heat-store-'))
process.env.DSH_HOME = tmp
delete process.env.DSH_HEAT_GITHUB_TOKEN
delete process.env.GITHUB_TOKEN

const { loadConfig, loadSnapshots, saveSnapshots, CACHE_PATH, CONFIG_PATH } =
  await import('../lib/store.js')

after(async () => {
  delete process.env.DSH_HEAT_GITHUB_TOKEN
  await rm(tmp, { recursive: true, force: true })
})

test('配置：默认值合法，用户覆盖与 clamp 生效', async () => {
  const c = await loadConfig()
  assert.equal(c.refreshMinutes, 30)
  assert.equal(c.topN, 8)
  assert.ok(Array.isArray(c.npmWatchlist) && c.npmWatchlist.length > 0)
  assert.equal(c.githubToken, '')

  await mkdir(join(tmp, 'config'), { recursive: true })
  await writeFile(CONFIG_PATH, JSON.stringify({
    refreshMinutes: 1,      // 会被夹到下限 5
    topN: 999,              // 会被夹到上限 20
    npmWatchlist: ['only-me'],
  }))
  const c2 = await loadConfig()
  assert.equal(c2.refreshMinutes, 5)
  assert.equal(c2.topN, 20)
  assert.deepEqual(c2.npmWatchlist, ['only-me'])
})

test('配置：PAT 只认环境变量，绝不从明文配置文件里读', async () => {
  await mkdir(join(tmp, 'config'), { recursive: true })
  await writeFile(CONFIG_PATH, JSON.stringify({ githubToken: 'LEAKED-IN-FILE' }))
  const a = await loadConfig()
  assert.equal(a.githubToken, '', '配置文件里的 githubToken 必须被忽略')
  process.env.DSH_HEAT_GITHUB_TOKEN = 'from-env'
  const b = await loadConfig()
  assert.equal(b.githubToken, 'from-env')
})

test('快照：原子写 + 损坏项过滤', async () => {
  const good = { rows: [{ id: 'x', url: 'https://a.b', subtitle: '', value: 1, display: '1' }], at: '2026-01-01T00:00:00Z' }
  await saveSnapshots({ 'github:stars': good, broken: { rows: 'not-an-array' }, nope: null })
  const disk = JSON.parse(await readFile(CACHE_PATH, 'utf8'))
  assert.equal(disk.v, 1)
  const loaded = await loadSnapshots()
  assert.deepEqual(Object.keys(loaded), ['github:stars'])
  assert.equal(loaded['github:stars'].rows[0].id, 'x')
})

test('快照：文件不存在或 JSON 损坏时返回空对象', async () => {
  await writeFile(CACHE_PATH, '{ this is not json')
  assert.deepEqual(await loadSnapshots(), {})
  await rm(CACHE_PATH, { force: true })
  assert.deepEqual(await loadSnapshots(), {})
})
