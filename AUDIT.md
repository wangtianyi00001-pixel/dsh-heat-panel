# 审核报告 · dsh-heat-panel

审核对象：`dsh-heat-panel` 全部源码 + 清单 + 测试。
结论：**可以用**。官方 checker 已在本机跑通（0 错误，仅 1 条暗色对比度自动校正提示），24/24 单测通过；剩真机点按待补。本轮共修掉 19 处问题。

---

## 一、本轮修掉的 Bug

### 阻断级

| # | 问题 | 处理 |
| --- | --- | --- |
| 1 | `options` 组件的动作字段写成了 `action`。《组件目录》里 `options` 的属性是 `id` / `options` / `multi` / `selected`，`action` 是无效属性，选项可能**完全不可点** | 视图里 `id` + `action` **双写**（协议 §4.4 把它叫「action 名」，两处措辞冲突）；宿主侧保留 `platform` / `metric` / `select` 三个 handler 别名 + `on('heat')` 兜底。跑官方 check 会看到一条 `unknown-field` 提示，删掉 `action` 即可消除 |

### 正确性

| # | 问题 | 处理 |
| --- | --- | --- |
| 2 | `npm.js` 注释写「一次请求喂三个 Tab」，实际每切一个指标都把 watchlist 22 个包重查一遍，一轮 66 次请求，容易 429 | 加按 `pkg\|start\|end` 的 10 分钟短时缓存（上限 200 条），三个指标共享同一份日序列；新增单测断言 3 次 `npmRank` 只发 1 次请求 |
| 3 | GitHub `gained` 的 `stargazers/history` 若全部失败，会显示一列「—」，把「累计 star Top N」伪装成涨速榜 | 整列 `value` 为 null 时抛错，让上层标 stale 并保留旧快照 |
| 4 | `x-github-api-version: 2022-11-28`，但 `stargazers/history` 在官方标星文档里是随 `2026-03-10` 一起给出的 | 改为 `2026-03-10`；已实测 Search API 的 stars / forks 正常。GHE 若报 400，退回 `2022-11-28` 即可 |
| 5 | 榜首 `codecrafters-io/build-your-own-x` 这类长 id 会撑爆 `metric` 的数值区 | 加 `shortId()`，超过 20 字符保留尾部并加 `…` |
| 6 | `list` 行在 `url` 被白名单置空时仍挂 `action`，点了只弹「链接不可用」 | 仅当有合法 https url 时才挂 `action` |
| 7 | `scopeKey` 直接拼 `key=value`，sessionId 含 `&` / `=` 时会碰撞 | 值做 `encodeURIComponent`，并加单测 |
| 8 | 审核中途删掉了根节点 `title`，导致 `host.test.mjs` 的平台断言失败 | 恢复（`title` 是 `stack` 根节点的合法属性，面板里顺带标出当前平台） |

### 健壮性

| # | 问题 | 处理 |
| --- | --- | --- |
| 9 | `subscribe()` 首次 `emit` 没包 try/catch，桥接 emit 抛错会冒泡成「数据函数抛错」违规 | 包上，与 `notify()` 一致 |
| 10 | 订阅离开时 `abort()` 在途请求，`refreshKey` 直接 return，`statusByKey` 永远停在 `loading`/`refreshing` | 加 `restoreStatus(k)`，还原为 `ok` 或 `loading` |
| 11 | `views` Map 按 scopeKey 累积，每开一个新会话就多一份，**无清理** | dispose 时若该 scope 无其他 listener 则 `views.delete(sk)`。代价：面板重开回到默认平台/指标 |
| 12 | `config` 还没 load 完时点「刷新」，toast 说「后台刷新中」但其实什么都没做 | 改成「配置载入中，稍后再试」 |
| 13 | 底部说明是静态文字，刷新中 / 报错只能靠重取视图才更新 | 改成绑定 `data.footnote`，随数据推送即时更新 |

### 文档与一致性

| # | 问题 | 处理 |
| --- | --- | --- |
| 14 | `config.default.json` 里留了 `githubToken: ""`，但 `loadConfig` 刻意忽略配置文件里的 token（只认环境变量），会误导用户去填明文凭据 | 删掉该键 |
| 15 | README 写「近 7 日新增」，代码实际取的是 GitHub **周粒度 history 的最近一个桶**，非自然 7 日 | 统一为「近一周新增（周粒度桶）」，并写明候选池偏差 |
| 16 | README / `util.js` 断言 HF `downloads` 是「近 30 天」，但本环境 403 无法实测，第三方资料又说是 all-time | 改成「口径请实机核对」的诚实表述 |
| 17 | 底部说明、目录结构、协议决定等描述与改后代码不一致 | 同步更新 README，新增「已知限制与交接」章节 |

### 追加：平台可达性（第二轮）

| # | 问题 | 处理 |
| --- | --- | --- |
| 18 | 三个平台写死在选项里，但本机连不上 Hugging Face（`UND_ERR_CONNECT_TIMEOUT`），面板会一直摆一个点开就报错的 Tab | 新增轻量探测（GitHub `rate_limit` / HF `models?limit=1` / npm `point/last-day`）：连不上的平台从选项里隐藏并留一行说明；只剩一个平台时收起平台行；当前平台被隐藏时退回第一个可用平台；全都不通时仍显示全部 + 旧快照。探测 5 分钟 TTL、失败重试一次、按 scope 逐个刷新视图 |

### 追加：拉取下载（第三轮）

| # | 问题 | 处理 |
| --- | --- | --- |
| 19 | 点榜单行只会弹「要跳转」，用户想留在 App 里把项目拉下来 | 点行改为记下选中项，面板顶部出现「要拉取 xxx 吗？」+ 下载 / 打开页面 / 取消；确认后后台流式下载：GitHub 取 `repos/{owner}/{repo}/tarball`（默认分支），npm 取 registry `latest` 的 `dist.tarball`；只存压缩包不解压、文件名清洗、200MB 上限、180 秒超时、失败删半截文件、同时最多 2 个；完成后显示「已保存 文件名（大小）」+ 路径 +「复制路径」 |

**复核确认已正确、未改动**：`ctx.inject(['dshGo'])` 写法、`refresh('heat', scope)` 按 scope 逐个发 stale、按 `平台:指标` 分键快照、上游失败不抛给桥接、定时器 `unref()` + 无人订阅即停、`makeRow` 的 https 白名单、`copy` 8000 字截断、`private: true` 与发布步骤一致。

---

## 二、已知限制（设计取舍，不是 Bug）

- **GitHub `gained` 不是全站涨速榜**：候选池是 `sort=stars` 的 Top N（默认 8，上限 20），结果是「高星仓库里最近一周涨得最多」。要做真榜得分片 + 夜间预计算。
- **npm 没有全站 Top 榜**：`npmWatchlist` 采样（默认 22 包）。下载量含 CI、镜像、重复安装，不等于用户数。
- **HF 只取 models**：Spaces 没有下载数；`expand[]` 由 `URLSearchParams` 生成（`expand%5B%5D=`），未实测 HF 是否接受，若不行改回手拼裸 `[]`。
- **scoped npm 包**：先试 `%2F` 编码，失败退回原样路径，未实测。
- `presentation: "sheet"` 较新 App 才认，老 App 忽略并推页；check 可能记一条提示。
- 未声明 `minApp`：v2 视图在老 App 上会忽略 `v` / `accent` / `style`，但仍能画 v1 组件，降级不挂。
- `on('heat')` 兜底在「给了 `actions` 表」的桥接上基本走不到，保留做版本兼容。
- `globalRefresh()` 不带 scope，只在 boot 或「无匹配订阅」时调用；后续 `notify(new Set([k]))` 会带 scope 兜住。
- 面板重开会回到默认平台/指标（清理 `views` 的代价）。
- 英文文案不完整：`PLATFORMS[].note` 是静态中文。
- 快照无版本号 / schema 迁移；格式变了手工删 `$DSH_HOME/cache/dsh-heat-panel/snapshot.json`。
- `engines.node >=22.19` 是跟官方示例对齐的保守值，代码实际只需 Node 18+。

---

## 三、验证结果

| 项 | 结果 |
| --- | --- |
| `node --test` | **24/24 通过**（含新增：平台可见性隐藏、拉取计划与文件名清洗、流式写盘 / 超限 / HTTP 错误清理、确认块与完成态视图） |
| 全文件 `node --check` | 通过 |
| `package.json` / `cordis.patch.yml` 解析 | 通过；`dshGo.v=1`、两个 surface、`private:true` |
| GitHub `stars` 真实联网 | 通过，榜首 `codecrafters-io/build-your-own-x` 56.7万 |
| GitHub `forks` 真实联网 | 通过，榜首 `jtleek/datasharing` 24.1万 |
| GitHub `gained` 真实联网 | 通过，榜首 `sindresorhus/awesome` +3,028 |
| `stargazers/history` 单点 | `octocat/Hello-World` 返回 **403**，印证端点收紧风险；代码已单项降级为「—」 |
| npm 真实联网 | **通过**：`point/last-day/react` 200，切到 npm Tab 后 8 行真实下载量 |
| 拉取真实下载 | **通过**：`octocat/Hello-World` → `octocat-Hello-World.tar.gz` 265 B（可 `tar tzf`）；`react` → `react-19.3.1.tgz` 26 KB；`copyPath` 返回真实路径 |
| Hugging Face 真实联网 | **不可达**：`fetch` 连接超时（本机网络），已被可达性探测隐藏；`downloads` 口径仍待别的网络核对 |
| 官方 `check.mjs --load --budget panel --lang zh/en --app 0.2.2` | **通过**：状态条 1 + 面板 1 加载成功，三个入口 × 中英 6 个视图「能显示」，仅 1 条提示（暗色强调色自动校正对比度） |
| 真机 App 渲染 / 点按 | **未跑**：需要在你的引擎上装一次 |

---

## 四、交接清单（按优先级）

1. **真机点一遍**（checker 已跑过，剩下的是 App 渲染）：
   ```sh
   dsh plugin --profile web add /绝对路径/dsh-heat-panel
   ```
   确认：状态条出现、点开是弹层、平台行只剩能连上的平台（本机应为 GitHub + npm）、指标能切、点行出现「要拉取」、下载后显示大小与路径、深浅色都可读、「刷新 / 复制路径」有反应。改过 `lib/` 后要在「设置 → 引擎」重启一次引擎才生效。
2. **在能访问 HF 的网络下**切一次 Hugging Face Tab，核对 `downloads` 字段口径与 `expand[]` 是否被接受（npm 已实测通过）。
3. 按需要改 `config.default.json`（尤其 `npmWatchlist`、`githubQuery`、`topN`）；PAT 用 `DSH_HEAT_GITHUB_TOKEN` 环境变量，不要写配置文件。
4. 要发布：去掉 `private`、改成自己拥有的唯一包名、`npm publish --access public`、公开仓库加 `dsh-plugin` topic。
5. 进阶项见 README「下一步可以做」。

---

## 五、协议依据（备查）

- `options` 组件属性与点按形状出自《组件目录》「选项与确认」；动作名措辞见原生插件协议 §4.4。
- `refresh(id, scope?)`：「桥接给订阅了该面板（且 scope 匹配）的连接发 stale」——必须按 scope 各发一次，否则带 `sessionId` 的 `chat.panel` / `session.tab` 收不到更新。
- 视图预算：面板 32 KiB / 120 节点 / 8 层；`list` ≤ 50 行、`options` ≤ 8 项、`actions` ≤ 4 个；数据 32 KiB、4 Hz。
- 连续 5 次违规（视图函数抛错、数据函数抛错、handler 超时等）会把插件本次运行**降级成网页版**，所以所有上游失败都在插件内部消化，不往桥接抛。
- `link` 效果只收 `https://`，且每次点按都会由 App 弹域名确认。
