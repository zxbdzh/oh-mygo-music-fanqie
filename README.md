# 番茄小说听书 · Oh MyGo Music 插件

把番茄小说的「听书」接成 mygo-music 的音源：书是 Show、章是 episode，音频由本地解密器落盘后播放，字幕用官方逐句时间轴。

## 状态

**v0.4.4**：接入宿主评论区与漫游电台。播放页评论抽屉按书拉完整书评，可点赞、可发评；漫游电台用书城的听书/经典/知识/推荐四类做无限书单，并加一个「同作者」电台，宿主自动续播时一本接一本往下推。评论列表匿名可读，登录后才会回显自己点过的赞；点赞与发评走 Web 写接口，字段取自官方 App，尚未用登录账号实测。

**v0.4.3**：接入宿主红心与「我喜欢的音乐」：喜欢仍是书级加书架，播放页红心能回显状态，听书版章节也会按对应的书架书写入；「我喜欢的音乐」一本一条，优先取听书版，点开从上次听到的一集继续。

**v0.4**：书详情补上评分、在读人数、字数、完结状态和热门书评，以及「猜你喜欢」（同作者作品 + 书城推荐）；首页按听书/经典/知识/推荐分栏（每栏可进单类目页），并追加网页榜单；播放音质跟随宿主设置（标准/高/无损）；音量、倍速（0.5–3×）和音色可直接在播放页抽屉里切换，音色按书记忆（需配套宿主）；侧栏拆成「我的书架」（只列普通书，书名封面走 App 详情）、「我的听书」（书架里的听书版书目，一本一行）和「历史记录」（全部收听进度）；普通书保持自己的版本，列 TTS 章节、播官方 TTS，不再换成听书版；书详情会标出上次听到的章，点那一行从上次位置继续。

**v0.3**：本地进度记到秒，首页出现「继续收听」，书架显示章内位置；自然播完后自动指向下一章。音色改为设置页下拉选择；定时关闭与插件诊断沿用宿主已有能力。

**v0.2**：在 v0.1（搜索、书详情与完整目录、播放、官方逐句字幕）之上接入番茄账号：登录、书架、书级「喜欢」（写入番茄书架）、章级进度回传，并把书架映射成一个由插件维护的「番茄书架」歌单。

**v0.1**：搜索、书详情与完整目录、播放（playinfo → 解密器 → `file://`）、官方逐句字幕已打通，并在真实 mygo 宿主里验证过。

## 目录

```
plugin.json                     插件清单（id fanqie-novel）
index.js                        构建产物，由 src/ 打包生成（勿直接改）
src/index.js                    插件主体：设备、映射、导出
src/vendor/openfanqie/          签名与设备注册（MIT）
src/shims/                      moejs 缺失的 node:crypto / node:zlib 替身
build.mjs                       esbuild 打包脚本
test/plugin.test.mjs            假 host 下的导出层测试
scripts/install-decryptor.ps1   从 GitHub Release 下载并校验解密器
scripts/decryptor-sha256.txt    解密器二进制校验和
docs/REQUIREMENTS-v1.md         需求共识（24 条决策）
docs/specs/                     v0.1 规格
docs/adr/                       架构决策记录
docs/agents/                    Agent 技能配置
GLOSSARY.md                     领域术语
```

## 进度同步

插件只走 Web 接口 `POST /api/reader/book/update_progress` 回传进度：`read_progress` 是**章内万分比**（0–9999，9999 = 读完），`index` 固定 0。

实测（2026-12-07，MuMu 模拟器、同一账号）：插件写入某章 50% 后强杀并冷启动官方 App，听书页直接显示该章约 45% 的位置（偏差来自章节时长按字数估算）。**反向不成立**：App 播放、暂停、退出听书页都不会回写 Web 进度，App 网关的 `read_progress/get/v` 也读不到它的听书记录——App 的听书进度以本机数据库（`t_chapter_listen_progress`）为主。

因此插件是**唯一进度源**：在 App 里听到的位置不会同步回来，插件下次写入会覆盖它。首页「继续收听」直接读全量阅读进度（不限书架），书名、章节标题和时长从目录补，不再只显示书架里的前几本；侧栏的「历史记录」用同一份数据列全部书，本地更新的秒级位置优先。

## 构建

宿主只加载单文件 ESM，而签名依赖 Buffer / SHA-512 / AES-CBC，因此需要打包：

```bash
npm install
npm run build     # 生成根目录 index.js
npm test          # 假 host 导出层测试
```

## 安装解密器

解密器是专有二进制，源码不在本仓库（ADR-0001）。从 GitHub Release 下载并校验 sha256：

```powershell
powershell -File scripts/install-decryptor.ps1 -Version 0.4.1
```

脚本执行策略被禁时加 `-ExecutionPolicy Bypass`；需要代理时先设 `HTTPS_PROXY` 环境变量（脚本会显式传给 `Invoke-WebRequest`）。

产物落在 `bin/fanqie-audio.exe`（Windows）或 `bin/fanqie-audio`。校验和见 `scripts/decryptor-sha256.txt`，每次发布同步更新。

播放还需要 **ffmpeg 在 PATH 中**：番茄的音频是 HE-AAC v2，mygo 的解码器只解 AAC-LC，解密器会在解密后转码（64k AAC-LC）。没有 ffmpeg 时播放会报「播放需要 ffmpeg」。

## 解密器契约

插件先请求 playinfo，再把选中的音频档位从 stdin 交给解密器：

```
fanqie-audio --out <file.m4a> [--if-exists]   < 输入 JSON
fanqie-audio --probe                          < 输入 JSON
fanqie-audio --version
```

输入 JSON：`{"url","spade_a","key_seed","kid","duration","size"}`。
成功 `exit 0` + `{"ok":true,"path":"...","duration":519.0,"bytes":3306709}`；失败非 0 + `{"ok":false,"code":"...","message":"..."}`。

## 路线图

| 里程碑 | 内容 |
|---|---|
| M1 ✅ | 设备注册 + 七个签名头，`search` / `show` / `catalog` 打通 |
| M2 ✅ | 解密器：playinfo → spade → CENC → m4a，`stream` 可播 |
| M3 ✅ | 字幕（`speech/text` → LRC） |
| M4 ✅ | 音色（设置页选择；v0.4 起播放页也可切换）、本地进度与秒级续播、定时关闭（宿主）、插件诊断（宿主插件页） |
| v0.2 ✅ | 登录（`host.webSignIn`）、书架、书级喜欢、章级进度回传、书架歌单 |
| v0.3 ✅ | 本地秒级进度、首页「继续收听」、自然播完续下一章、书架位置显示 |
| v0.4 ✅ | 书详情统计、书评与猜你喜欢、首页分栏（听书/经典/知识/推荐）、首页榜单、音质档位；宿主配套：0.5–3× 倍速、播放页音色抽屉（按书记忆） |
| v0.4.1 ✅ | 转码时不再弹出 ffmpeg 控制台窗口 |
| v0.4.2 ✅ | 继续收听以本机收听进度为准，不会被手机上读书的进度带到别的章节 |
| v0.4.3 ✅ | 红心与「我喜欢的音乐」：喜欢即书架（书级），听书版章节共享状态 |
| v0.4.4 ✅ | 评论区（书评列表、点赞、发评）与漫游电台（书城四类 + 同作者，自动续播） |

「猜你喜欢」没有对应的番茄公开接口，用同作者作品加书城推荐凑成，不伪造个性化数据。
