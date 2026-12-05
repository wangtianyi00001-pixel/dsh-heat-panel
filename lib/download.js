import { createWriteStream } from 'node:fs'
import { mkdir, rm } from 'node:fs/promises'
import path from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { fetchJson } from './util.js'

const UA = 'dsh-heat-panel/0.1 (+dsh-go native plugin)'
const API = 'https://api.github.com'
const REGISTRY = 'https://registry.npmjs.org'

export function fmtBytes(n) {
  if (!Number.isFinite(n) || n <= 0) return '—'
  if (n >= 1024 * 1024) return `${(n / 1048576).toFixed(1)} MB`
  if (n >= 1024) return `${(n / 1024).toFixed(0)} KB`
  return `${n} B`
}

/** 落盘文件名由上游 id 决定，必须先洗掉路径分隔符与怪字符 */
export function safeName(s, max = 80) {
  const t = String(s ?? '')
    .replace(/[\\/:*?"<>|\s]+/g, '-')
    .replace(/^[.-]+/, '')
    .replace(/[.-]+$/, '')
    .slice(0, max)
  return t || 'download'
}

/** GitHub：id 形如 owner/repo，走 API 的 tarball（默认分支，自动跟随跳转） */
export function githubTarget(id, token = '') {
  const parts = String(id || '').split('/').filter(Boolean)
  if (parts.length !== 2) return null
  return {
    kind: 'GitHub 仓库',
    url: `${API}/repos/${encodeURIComponent(parts[0])}/${encodeURIComponent(parts[1])}/tarball`,
    filename: `${safeName(parts[0], 40)}-${safeName(parts[1], 60)}.tar.gz`,
    headers: {
      accept: 'application/vnd.github+json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
  }
}

/** npm：scoped 包名整体编码；版本与 tarball 取自 registry 的 latest 清单 */
export async function npmTarget(id, { signal } = {}) {
  const name = String(id || '').trim()
  if (!name) return null
  const meta = await fetchJson(`${REGISTRY}/${name.replace('/', '%2F')}/latest`, { timeoutMs: 8000, signal })
  const version = String(meta?.version || '')
  const url = meta?.dist?.tarball
  if (typeof url !== 'string' || !url.startsWith('https://')) return null
  return {
    kind: 'npm 包',
    url,
    filename: `${safeName(name, 60)}-${safeName(version || 'latest', 20)}.tgz`,
  }
}

/** 平台 + 条目 id -> 下载计划；不支持拉取的平台返回 null（HF 模型动辄几个 G） */
export async function planDownload(platform, id, { token = '', signal } = {}) {
  if (platform === 'github') return githubTarget(id, token)
  if (platform === 'npm') return npmTarget(id, { signal })
  return null
}

/**
 * 流式写盘，超限 / 超时 / 失败都删掉半截文件。
 * 只存压缩包、不解压：不给上游 tar 里的路径穿越任何机会。
 */
export async function downloadTo(dir, plan, { maxBytes = 200 * 1024 * 1024, timeoutMs = 180_000, signal } = {}) {
  await mkdir(dir, { recursive: true })
  const dest = path.join(dir, plan.filename)
  const ac = new AbortController()
  const abort = () => ac.abort()
  if (signal) {
    if (signal.aborted) ac.abort()
    else signal.addEventListener('abort', abort, { once: true })
  }
  const timer = setTimeout(abort, timeoutMs)
  try {
    const res = await fetch(plan.url, {
      headers: { 'user-agent': UA, ...plan.headers },
      signal: ac.signal,
      redirect: 'follow',
    })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    const len = Number(res.headers.get('content-length') || 0)
    if (maxBytes > 0 && len > maxBytes) throw new Error(`压缩包太大（${fmtBytes(len)}）`)
    if (!res.body) throw new Error('响应没有内容')
    let size = 0
    const body = Readable.fromWeb(res.body)
    body.on('data', (chunk) => {
      size += chunk.length
      if (maxBytes > 0 && size > maxBytes) body.destroy(new Error(`超过 ${fmtBytes(maxBytes)} 上限`))
    })
    await pipeline(body, createWriteStream(dest))
    return { path: dest, bytes: size, filename: plan.filename }
  } catch (e) {
    await rm(dest, { force: true }).catch(() => {})
    throw e
  } finally {
    clearTimeout(timer)
    if (signal) signal.removeEventListener('abort', abort)
  }
}
