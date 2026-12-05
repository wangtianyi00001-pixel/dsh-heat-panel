# dsh-heat-panel

一个**独立**的 dsh-go 原生面板插件：在输入框上方状态条 + 「开源热度榜」面板里，分平台查看 GitHub / Hugging Face / npm 的项目热度排名。

不依赖 dsh-widgets，不写 App 代码，零运行时依赖（Node 22+ 自带 `fetch`）。

> 审核结论与交接清单见 **[AUDIT.md](./AUDIT.md)**。官方 checker 已跑过（0 错误）；真机点按还没做，见交接清单。

## 它长什么样

- 状态条：`GitHub · 12.3万`，点一下用弹层打开面板
- 面板：顶部三个指标（榜首 / 榜首数值 / 更新时间），两排选项切换**平台**和**指标**，中间是 Top N 列表，底部是数据口径说明 + 「刷新 / 复制榜单」
- **只列能连上的平台**：打开面板时轻量探一次上游，连不上的平台从选项里收起，并留一行「暂不可达，已隐藏：…」；只剩一个平台时连平台切换行都省掉
- 点 GitHub / npm 的列表行 → 先问「要拉取 xxx 吗？」，确认后把仓库 tarball / npm 包下载到本地；面板里显示文件名、大小与完整路径（可复制）。Hugging Face 行仍打开项目页（模型动辄几个 G，不做整包拉取）

## 安装（本地开发）

```sh
cd dsh-heat-panel
npm test
dsh plugin --profile web add /绝对路径/dsh-heat-panel
```

手机本机引擎在 App 的「终端」里执行安装命令；远程主机在主机上执行。装好后重启 profile / 回前台刷新一次，原生面板由 App 自己拉取。

> 需要 DSH 0.2.1-rc.2 以上、带 dsh-go 桥接的主机。没桥接的主机上插件静默不显示（`ctx.inject(['dshGo'])` 不会执行）。

## 配置

默认配置在 `config.default.json`。用户覆盖写在 `$DSH_HOME/config/dsh-heat-panel.json`（不存在就用默认值）：

```json
{
  "refreshMinutes": 30,
  "topN": 8,
  "githubQuery": "stars:>1000",
  "hfFilter": "text-generation",
  "npmWatchlist": ["react", "vue", "vite", "zod"],
  "downloadDir": "",
  "maxDownloadMB": 200
}
```

GitHub 只读 PAT **只认环境变量**，配置文件里写 token 会被刻意忽略（不鼓励明文凭据）：

```sh
export DSH_HEAT_GITHUB_TOKEN=github_pat_xxx
```

也支持 `GITHUB_TOKEN`。PAT 只影响抓取额度：匿名 60 次/小时，带 token 5000 次/小时。没有 token 也能用，只是刷新别太频繁。

快照落在 `$DSH_HOME/cache/dsh-heat-panel/snapshot.json`，原子写，按 `平台:指标` 分键缓存，切 Tab 秒出。若你的引擎用了别的 home，显式导出 `DSH_HOME`。

`downloadDir` 留空时落到 `<home>/workspace/downloads`（本机即 `/root/workspace/downloads`）。

## 拉取下载

- 只存压缩包、**不解压**：仓库是 `owner-repo.tar.gz`，npm 是 `包名-版本.tgz`，避开 tar 里的路径穿越；文件名先洗掉路径分隔与怪字符。
- GitHub 走 `api.github.com/repos/{owner}/{repo}/tarball`（默认分支，自动跟随跳转），npm 走 registry `latest` 清单里的 `dist.tarball`。
- 同时最多 2 个下载；单包上限 `maxDownloadMB`（默认 200MB），180 秒超时，超限 / 失败 / 取消都会删掉半截文件。
- 下载是后台任务，不占 3 秒点按窗口；完成后面板显示「已保存 文件名（大小）」+ 路径 +「复制路径」。
- 面板关掉后下载仍会继续写盘，但进度和结果只在打开着的面板里显示；文件已经在下载目录里。

## 指标口径（重要）

三个平台的「星级 / 下载量 / 收藏量」并不对齐，所以**按平台分指标**，不硬凑 3×3 九宫格：

| 平台 | 指标 | 口径 |
| --- | --- | --- |
| GitHub | Stars / Forks / 近一周新增 | Search API 累计值；「新增」取 `stargazers/history` **最近一个周粒度桶**（非自然 7 日），且只在累计 star Top N 内重排，**不是全站涨速榜** |
| Hugging Face | Trending / Downloads / Likes | `trendingScore` 日更，最推荐；`downloads` 字段口径**请实机核对**（官方近 30 天 / 第三方资料有分歧）；Spaces 无下载数，本插件只取 models |
| npm | 周下载 / 周环比 / 月下载 | 官方 downloads API **没有全站 Top 榜**，只能按 watchlist 查包名；一次 30 天序列复用给三个指标 |

其他坑：

- GitHub 响应里 `watchers_count` 和 `stargazers_count` 其实是同一个数，别当成「收藏」；`subscribers_count` 才是订阅。
- npm `range` 端点有 18 个月上限，本插件只取 30 天，按日历日对齐（上游少给几天按 0 补齐，不把数组末尾当「近 7 天」）；并发限制 4 + 10 分钟短时缓存，躲 429。
- npm 下载量含 CI、镜像、重复安装，**不等于用户数**。
- `stargazers/history` 可能 403 / 422（限流、2026-07 起的 stargazer 访问收紧），单项降级为「—」；整列不可用时标 stale，不伪装成涨速榜。
- 若主机网络连不上 `huggingface.co` / `api.npmjs.org`，该平台会被探测判为不可达并从选项里隐藏（不是把错误甩在面板上）；已选中的平台被隐藏时自动退回第一个可用平台，一个都连不上时仍显示全部平台 + 上次快照。探测每 5 分钟一次，失败会先重试一次，避免冷 DNS 误判。
- 所有上游失败都降级成「保留上次快照 + 标 stale」，**不抛给桥接**——连续 5 次违规插件会被降级成网页版。
- 面板没有「实时」概念，一律标数据截至时间，这是快照不是行情。

## 目录结构

```
package.json          dsh.bundle.patch + dshGo 清单（状态条 + 面板）
cordis.patch.yml      把入口插进 Cordis 插件树
config.default.json   默认配置
AUDIT.md              审核报告、已知限制、交接清单
lib/index.js          apply(ctx)：面板/状态条注册、按 scope 隔离、刷新、点按效果
lib/view.js           视图 v2（结构固定，榜单行由快照生成）
lib/store.js          配置读取 + 快照原子读写
lib/util.js           指标定义、格式化、scope 规范化、fetchJson、并发池
lib/sources/*.js      三个平台适配器（各导出可单测的纯归一化函数）
test/smoke.test.mjs   纯函数 + 视图冒烟
test/host.test.mjs    用 mock host 跑 apply：注册形状、scope 隔离、动作分发
```

几个协议上的关键决定：

- `ctx.inject(['dshGo'], ...)`，不写 `['dshGo?']`，也不放进顶层 `inject`。
- 视图用 `v: 2` + `accent: 'app'` 跟随 App 主题色；更新时间和底部说明用 `{ "$": "data.xxx" }` 绑定，刷新中 / 报错随数据推送即时更新。
- 榜单**不依赖列表绑定**：视图函数直接读内存快照生成行，快照变化后按每种 scope 调 `ctx.dshGo.refresh('heat', scope)` 让 App 重取视图。切换平台/指标则返回 `{ refresh: true }`。
- `options` 的 `id` / `action` **双写**（组件目录与协议措辞不一致），宿主侧另有三个 handler 别名 + `on('heat')` 兜底。
- 每个面板实例按 scope 独立（`session.tab` 带 sessionId，`features` 为空），不会一处切平台串到另一处；无订阅时清理实例状态。
- 定时器只在有人订阅时启动（`unref()`），最后一个订阅离开即停表并取消在途请求。
- 平台可见性也按只读上下文下发（`cv.available`）：宿主只改判定，视图函数只按它裁选项，互不越界；可见性变化时按 scope 逐个 `refresh('heat', scope)` 让面板重取视图。
- `refresh` 按钮走后台刷新 + toast，不占用 3 秒 handler 窗口。

## 自查与发布

```sh
npm test                                        # 24 个单测
node sdk/plugin-kit/bin/check.mjs . --load --budget panel --lang zh --app 0.2.2-rc.1
node sdk/plugin-kit/bin/check.mjs . --load --budget panel --lang en --app 0.2.2-rc.1
npm pack                                        # 确认 tarball 含 package.json / cordis.patch.yml / lib/
```

> `check.mjs` 需要在 dsh-go 源码树里跑，且 `--lang` / `--budget` / `--app` 三个参数必须给全。看到 options 的 `unknown-field` 提示时，删掉视图里的 `action` 只留 `id` 即可。

发布四步（彼此独立，缺一不可）：

1. 去掉 `private`，改成自己拥有的唯一包名，`npm publish --access public`
2. 公开仓库加 `dsh-plugin` topic，等发现索引刷新
3. `dsh plugin --profile <名字> add dsh-heat-panel` 装一次
4. 在 App 里打开面板、切一次平台、点一次项目链接，确认三处都正常

## 已知限制与交接

完整清单见 **[AUDIT.md](./AUDIT.md)**。最要紧的三条：

1. **真机 App 还没点过**：状态条、弹层、两排选项、外链确认、深浅色（官方 checker 已跑，0 错误）
2. **Hugging Face 在本机连不上**：探测超时后被自动隐藏；npm 已实测可用（榜首 react 一类的 watchlist 包）；HF 的 `downloads` 口径仍未核对
3. **自动隐藏只有 5 分钟 TTL**：网络恢复后最多等一个 tick（60 秒）+ TTL 才会重新出现

其余设计取舍：GitHub「新增」不是全站涨速榜、npm 是 watchlist 采样、面板重开会回到默认平台/指标、英文文案不完整、`presentation: "sheet"` 要较新 App。

## 下一步可以做

- GitHub `gained` 改成分片 + 夜间预计算，做真正的全站涨速榜
- npm watchlist 换成用户可编辑（视图 v2 的 `chips` / `textField` + `form` 提交）
- Hugging Face 也支持拉取（按文件清单挑，或只下 README / 配置）
- 加「近 7 日趋势」小图（`metric.trend` 或 `chart` 组件）
- 补全英文文案，声明 `minApp`
- 给快照加版本号 / schema 迁移
