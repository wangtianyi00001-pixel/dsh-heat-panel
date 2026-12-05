import { readFile, writeFile, mkdir, rename } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import os from 'node:os'
import { fileURLToPath } from 'node:url'

// 与官方示例一致，用 $DSH_HOME；未设置时退回 ~/.dsh。
// 若你的引擎用了别的 home，显式导出 DSH_HOME，否则快照和配置会写到另一个目录。
const HOME = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
const CACHE_DIR = path.join(HOME, 'cache', 'dsh-heat-panel')
const CACHE_FILE = path.join(CACHE_DIR, 'snapshot.json')
const USER_CONFIG = path.join(HOME, 'config', 'dsh-heat-panel.json')
const DEFAULT_CONFIG = fileURLToPath(new URL('../config.default.json', import.meta.url))

export const CACHE_PATH = CACHE_FILE
export const CONFIG_PATH = USER_CONFIG

/** 默认配置 <- 用户覆盖 <- 环境变量（PAT 只在引擎进程里，绝不落盘） */
export async function loadConfig() {
  let base = {}
  try {
    base = JSON.parse(await readFile(DEFAULT_CONFIG, 'utf8'))
  } catch {
    base = { refreshMinutes: 30, topN: 8, githubQuery: 'stars:>1000', npmWatchlist: [] }
  }
  let user = {}
  try {
    user = JSON.parse(await readFile(USER_CONFIG, 'utf8'))
  } catch {
    // 没写用户配置是正常情况
  }
  const token = process.env.DSH_HEAT_GITHUB_TOKEN || process.env.GITHUB_TOKEN || ''
  return {
    ...base,
    ...user,
    // 刻意忽略 user.githubToken：不要鼓励把凭据明文写进 $DSH_HOME 配置文件
    githubToken: token,
    refreshMinutes: clamp(Number(user.refreshMinutes ?? base.refreshMinutes) || 30, 5, 1440),
    topN: clamp(Number(user.topN ?? base.topN) || 8, 3, 20),
    npmWatchlist: Array.isArray(user.npmWatchlist) ? user.npmWatchlist : base.npmWatchlist,
    // 空 = 落到 <home>/workspace/downloads；只存压缩包，不解压
    downloadDir: String(user.downloadDir ?? base.downloadDir ?? '').trim(),
    maxDownloadMB: clamp(Number(user.maxDownloadMB ?? base.maxDownloadMB) || 200, 10, 2000),
  }
}

function clamp(n, lo, hi) {
  return Math.max(lo, Math.min(hi, n))
}

export async function loadSnapshots() {
  let d
  try {
    d = JSON.parse(await readFile(CACHE_FILE, 'utf8'))
  } catch {
    return {}
  }
  if (!d || typeof d !== 'object' || !d.snapshots || typeof d.snapshots !== 'object') return {}
  const out = {}
  for (const [k, v] of Object.entries(d.snapshots)) {
    // 只收结构完整的快照；损坏的缓存不该让视图函数抛错
    if (v && typeof v === 'object' && Array.isArray(v.rows)) out[k] = v
  }
  return out
}

/** 原子写：随机 tmp 名，避免并发刷新或崩溃残留互相踩 */
export async function saveSnapshots(snapshots) {
  await mkdir(CACHE_DIR, { recursive: true })
  const tmp = `${CACHE_FILE}.${process.pid}.${randomUUID()}.tmp`
  await writeFile(tmp, JSON.stringify({ v: 1, snapshots }), 'utf8')
  await rename(tmp, CACHE_FILE)
}
