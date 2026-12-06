# 番茄听书插件 · v1 需求共识

日期：2026-12-06 · 状态：**待确认**（grilling 24 问已答完，等一次「共识达成」确认）

## 一句话

在 Oh MyGo Music 里听番茄的官方听书：书是 Show、章是 episode，播放走本地解密器落盘的 m4a，字幕用官方逐句时间轴。

## 范围

**做**：搜索（书籍 + 听书）、书架、书详情、章节列表、播放、音色、字幕、本地进度、定时关闭、下载当前章、设置页诊断。

**不做**：正文阅读器（列为后续）、短剧 / 漫剧 / 漫画 / 社区 / 金币 / 商城 / 创作中心。

## 决策

### 产品与仓库

| # | 决策 |
|---|---|
| 1 | 只做听书；正文阅读器记为后续版本 |
| 2 | 单插件仓库，按 mygo 插件协议安装（topic `mygo-music-plugin`） |
| 14 | 插件 id `fanqie-novel`，显示名「番茄小说」；导航四页签：首页 / 我的书架 / 收藏 / 播客 |
| 17 | 搜索接「书籍」+「听书」两个频道，不接短剧/漫剧/社区 |
| 18 | 详情页显示评分、点评数、热门书评（多打一次 `ugc/novel_comment/book`） |

### 播放链路

| # | 决策 |
|---|---|
| 3 | 解密器是 **Go 单文件二进制**，插件 `host.spawn` 调用 |
| 6 | 默认音色跟随 `recommend_tone`（当前 103），失败回退 `4`（成熟大叔音） |
| 11 | 调用契约：参数传参，stdout **一行 JSON**（path / duration / bytes），成功 `exit 0`，失败非 0 + stderr |
| 12 | 预取当前 +1 章；缓存上限 2GB 或 50 章，LRU 清理，已听标记保留 |
| 16 | 音色：播放页左下抽屉 + 设置页默认音色 |
| 21 | 离线只做「下载当前章」，整本下载不进 v1 |
| 24 | 定时关闭进 v1：15 / 30 / 60 分钟 + 播完本章 |

### 账号与状态

| # | 决策 |
|---|---|
| 5 | 接 `host.webSignIn` 登录，喜欢与进度都同步 |
| 8 | 「喜欢」= 书级，写入番茄书架；不做章级喜欢 |
| 9 | 进度本地记到秒，远端只报章级 |
| 22 | 本地/远端进度冲突：比时间戳取较新，差异大时提示 |
| 23 | 「从书架导入为歌单」做，放在设置页 |

### 工程与分发

| # | 决策 |
|---|---|
| 4 | 插件公开（MIT），解密器专有、**只发二进制** |
| 7 | 加书架 / 喜欢 / 进度上报三个写接口**先验证再写代码**；2026-12-06 已找到公开参考实现（fanqie-web-reader），改为「用真实登录态打四发验证」，不再反编译 APK |
| 10 | 二进制走 GitHub Release 附件，插件首次运行下载到 dataDir，校验 sha256 |
| 13 | 验证手段：直接调 Web 端写接口（cookie + `passport_csrf_token`，无需 x-argus）；反编译仅作兜底 |
| 15 | 错误呈现：inline 提示 + 设置页「诊断」区（设备状态、最近错误） |
| 19 | **先发只读 v0.1**，写接口验证完再发 v0.2 |
| 20 | 解密器许可：专有 + 仅二进制，插件 NOTICE 说明 |

## 版本划分

**v0.1（只读）**：搜索、书架（本地）、详情、章节、播放、音色、字幕、本地进度、定时、下载当前章、诊断。

**v0.2（账号同步）**：登录、喜欢写入书架、进度上报、书架导入歌单 —— 全部以「写接口验证通过」为前提。

**后续**：正文阅读器（原 Q1-2）。

## 前置任务（阻塞 v0.2）

已找到公开参考实现（[fanqie-web-reader](https://github.com/momijineko/fanqie-web-reader)，AGPL-3.0，只借接口事实不抄代码），写接口全在 Web 端 `fanqienovel.com`，鉴权只需 cookie + csrf：

| 能力 | 接口 |
|---|---|
| 读书架 | `GET /reading/bookapi/bookshelf/info/v:version/`（`aid=1967&iid=0&version_code=57700`） |
| 加书架 | `POST /reading/bookapi/bookshelf/add/v:version/`（`identify_data[]` + `add_book_source`） |
| 移出书架 | `POST /reading/bookapi/bookshelf/delete/v:version/` |
| 读书进度 | `GET /api/reader/book/progress` |
| 报进度 | `POST /api/reader/book/update_progress`（`book_id`/`item_id`/`read_progress`/`index`/`read_timestamp`/`genre_type=1`） |

鉴权头：`Cookie`（含 `sessionid`、`passport_csrf_token`）+ `x-secsdk-csrf-token`（取 `passport_csrf_token` 的值）+ `Origin: https://fanqienovel.com`。

剩余验证（一次性）：加书架 → 读进度 → 报进度 → 移出书架，四发请求跑通即可；失败再回退到 APK 反编译。
### 写接口验证结果（2026-12-06 实测，真实账号）

| 接口 | 结果 |
|---|---|
| `GET /reading/bookapi/bookshelf/info/v:version/` | ✅ `code=0`，19 本；字段 `book_id/add_type/last_operate_time/book_type/add_shelf_time/asterisked` |
| `POST /reading/bookapi/bookshelf/add/v:version/` | ✅ `code=0`，书架 19→20 |
| `POST /reading/bookapi/bookshelf/delete/v:version/` | ✅ `code=0`；必须 `book_type=1`、`remove_type=1`，body 是 `identify_data[]`（传 `book_ids` 会 `100103`） |
| `GET /api/reader/book/progress` | ✅ `code=0`，20 条；字段 `book_id/item_id/read_timestamp/read_progress/index/genre_type` |
| `POST /api/reader/book/update_progress` | ✅ `code=0`，“上传阅读进度成功” |

**新发现（影响插件设计）**：同一本书存在「正文版」与「听书版」两个 id。搜索得到 `7281515966981655614`（393 章，每章约 15:50）；加书架后书架项是 `7056128829516942366`（1104 章，每章约 4:47）。两个 id 都能 `catalog`、都能取 `playinfo`，但目录与时长不同。插件不能假设 shelf id == search id。

**鉴权实测**：只需 `Cookie`（含 `sessionid`、`passport_csrf_token`）+ `x-secsdk-csrf-token` + `Origin`；UA 用桌面 Chrome。无需 `x-argus`、无需抓包。

## 已知风险

- 匿名设备被限流（`200` 空 body）→ 必须自动换设备重试。
- 播放模型里的 CDN 地址带签名、有有效期，不能缓存复用。
- 解密器只发二进制，用户侧无法自查问题，诊断区要给出足够信息（版本、退出码、stderr 末行）。
