import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  downloadTo,
  fmtBytes,
  githubTarget,
  npmTarget,
  safeName,
} from '../lib/download.js'

test('safeName：路径分隔与怪字符都被洗掉，空串有兜底', () => {
  assert.equal(safeName('a/b'), 'a-b')
  assert.equal(safeName('../../etc/passwd'), 'etc-passwd')
  assert.equal(safeName('..'), 'download')
  assert.equal(safeName(''), 'download')
  assert.equal(safeName('x'.repeat(200)).length, 80)
})

test('GitHub：owner/repo 才能拼下载计划，token 只进请求头', () => {
  const t = githubTarget('octocat/Hello-World', 'ghs_x')
  assert.equal(t.filename, 'octocat-Hello-World.tar.gz')
  assert.equal(t.url, 'https://api.github.com/repos/octocat/Hello-World/tarball')
  assert.equal(t.headers.authorization, 'Bearer ghs_x')
  assert.equal(githubTarget('a/b/c'), null)
  assert.equal(githubTarget(''), null)
  assert.equal('authorization' in githubTarget('octocat/Hello-World').headers, false)
})

test('npm：从 registry 的 latest 清单取版本与 tarball，scoped 包要编码', async () => {
  const original = globalThis.fetch
  const seen = []
  globalThis.fetch = async (url) => {
    seen.push(String(url))
    const name = String(url).includes('%2F') ? '@types/node' : 'react'
    const version = name === 'react' ? '19.3.1' : '26.6.11'
    return {
      ok: true,
      json: async () => ({ version, dist: { tarball: `https://registry.npmjs.org/${name}/-/${version}.tgz` } }),
    }
  }
  try {
    const r = await npmTarget('react')
    assert.equal(r.filename, 'react-19.3.1.tgz')
    assert.ok(r.url.endsWith('19.3.1.tgz'))
    const s = await npmTarget('@types/node')
    assert.equal(s.filename, '@types-node-26.6.11.tgz')
    assert.ok(seen.some((u) => u.includes('@types%2Fnode/latest')))
  } finally {
    globalThis.fetch = original
  }
})

test('下载：流式写盘、大小上限、HTTP 错误都不留半截文件', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'heat-dl-'))
  const original = globalThis.fetch
  try {
    globalThis.fetch = async () => new Response('hello', { status: 200, headers: { 'content-length': '5' } })
    const out = await downloadTo(dir, { url: 'https://example.invalid/a.tgz', filename: 'a.tgz' })
    assert.equal(out.bytes, 5)
    assert.equal(await readFile(out.path, 'utf8'), 'hello')

    globalThis.fetch = async () => new Response('x'.repeat(50), { status: 200 })
    await assert.rejects(
      () => downloadTo(dir, { url: 'https://example.invalid/big.tgz', filename: 'big.tgz' }, { maxBytes: 10 }),
      /上限/,
    )
    assert.deepEqual((await readdir(dir)).sort(), ['a.tgz'], '超限时删掉半截文件')

    globalThis.fetch = async () => new Response('no', { status: 500 })
    await assert.rejects(
      () => downloadTo(dir, { url: 'https://example.invalid/bad.tgz', filename: 'bad.tgz' }),
      /HTTP 500/,
    )
    assert.deepEqual((await readdir(dir)).sort(), ['a.tgz'])
  } finally {
    globalThis.fetch = original
    await rm(dir, { recursive: true, force: true })
  }
})

test('字节格式化：B / KB / MB', () => {
  assert.equal(fmtBytes(512), '512 B')
  assert.equal(fmtBytes(2048), '2 KB')
  assert.equal(fmtBytes(5 * 1048576), '5.0 MB')
  assert.equal(fmtBytes(0), '—')
})
