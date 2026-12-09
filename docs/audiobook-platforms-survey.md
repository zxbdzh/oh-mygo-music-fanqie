# 听书源横向调研（番茄之外）

- 日期：2026 年 12 月 8 日
- 目的：番茄插件完成后，评估下一个可接入的音源
- 结论先行：**喜马拉雅最值得做，菠萝包次之，七猫可做但要啃加密，起点基本不可行**

## 一、判断标准

一个平台能不能做成 mygo 插件，取决于四件事，缺一件就要降级：

| 维度 | 说明 |
|---|---|
| **音频是否预制** | 官方已录好的音频文件（可直接取 URL）＞ 实时 TTS 合成（需要自己调语音接口） |
| **音频是否加密** | 明文 mp3/m4a（可直接播）＞ CENC/DRM（要解密器）＞ 无解 |
| **签名是否可复现** | 纯 JS/Go 可算（cookie、md5、hmac）＞ so 层加固（要 unidbg）＞ 数字加固（基本放弃） |
| **是否有公开参考** | 有能跑的开源实现 ＞ 只有接口文档 ＞ 只有零散讨论 |

## 二、平台横向对比

| 平台 | 音频形态 | 加密 | 签名 | 公开参考 | 结论 |
|---|---|---|---|---|---|
| **喜马拉雅** | 真人录制 mp3/m4a，明文 | 无（流是明文） | `xm-sign`（md5 + 时间戳，可算） | 多个下载器 | **P0，最优先** |
| **菠萝包（SFACG）** | 有「有声」，但 App API 的 album 无 URL 字段 | 未验证 | `sfsecurity`（md5 拼接，纯算） | sfacg_tools、SFNovel-ReaderProject | **P1，需解析 Web 页** |
| **七猫** | 有听书（书源提到） | 正文 AES，音频未验证 | `paramSign`（md5 排序拼接） | 书源公开，但接口路径要试 | **P2，需实测** |
| **起点** | **实时 TTS 朗读**，不是预制音频 | — | `ibex`（全 API 校验）+ 数字加固 | 只有 Xposed 内置方案 | **不做** |
| **蜻蜓FM** | 直播流 + 点播 | 无 | 简单 | 已有 mygo 插件 | 已被覆盖 |
| **懒人听书** | 预制音频 | 无 | 简单 | 已有 mygo 插件 | 已被覆盖 |
| **猫耳FM** | 广播剧 m4a | 部分 HLS 加密 | 中等 | 已有 mygo 插件 | 已被覆盖 |
| **天方听书** | 预制音频 | 无 | 简单 | 已有 mygo 插件 | 已被覆盖 |
| **番茄** | 智能朗读 + 真人讲书 | **CENC-AES-CTR** | 七个签名头 | 本项目 | 已完成 |

## 三、逐个说明

### 喜马拉雅（最推荐）

**为什么最值得做**：音频是官方录好的明文文件，没有内容加密，只要拿到 URL 就能播。签名 `xm-sign` 是「服务器时间戳 + 参数 md5」，纯 JS 可算，不需要解密器、不需要 Go 二进制——插件单文件就能跑完。

**结构天然对齐 mygo**：专辑 = Show、声音（track）= episode，跟番茄的「书 = Show、章 = episode」完全同构，番茄插件的映射层可以直接搬。

**已有公开参考**：[Ximalaya-Downloader-Next](https://github.com/sld272/Ximalaya-Downloader-Next)（218★）、[ximalaya-API](https://github.com/qilishidai/ximalaya-API)、[xmly-spider](https://github.com/ycrao/xmly-spider)。另外 mygo 生态里已有 3 个喜马拉雅插件（[LANMIN-X](https://github.com/LANMIN-X/mygo-plugin-ximalaya)、[specialhua](https://github.com/specialhua/mygo-ximalaya)、[andy8401](https://github.com/andy8401/mygo-ximalaya-web-plugin)），说明这条路已经被人走通，可以对照。

**注意**：付费专辑的音频 URL 需要会员 cookie；免费专辑不需要登录。

### 菠萝包 / SFACG

**能做但绕一道**：App API（`api.sfacg.com`）的 `GET /albums/{id}` 返回有声详情，但**没有任何 URL 或 folderName 字段**——拿不到音频地址。要走 Web 端 `m.sfacg.com/ai/{albumId}` 解析页面。

**签名反而最简单**：`sfsecurity` 头由 `nonce`（UUID）、`timestamp`（毫秒）、`devicetoken`（UUID）和一个固定 SALT 做 md5 得到，全是纯计算；常量与格式见 [strata 的接口档案](https://github.com/interset-wq/strata/blob/main/docs/sfacg-app-api.md)。那份档案已经把 77 个推送位、18 个字段、失败码（HTTP 200 但 JSON 里 `status.httpCode=417`）全记下来了。

**规模小**：有声改编只有约 150 本，属于「有就用、没有也无所谓」的量级。

**公开参考**：[sfacg_tools](https://github.com/light-nook-labs/sfacg_tools)（支持小说/漫画/有声下载）、[SFNovel-ReaderProject](https://github.com/Mios-dream/SFNovel-ReaderProject)（明确支持有声播放）。

### 七猫

**能做但要实测**：签名是 `paramSign = md5(排序后的 key=value 串 + SIGNKEY)`，`SIGNKEY`、`APPID` 都能从公开书源里读到。我按这个规则试了 `/novel/search` 和 `/novel/classify`，都是 404——**路径不对，参数规则可能也不完整**。

正文是 AES 加密的，听书音频侧是否有加密**尚未验证**。

**结论**：可做，但要先花时间摸接口路径，收益不如喜马拉雅直接。

### 起点（不建议）

三个硬障碍：

1. **听书是实时 TTS，不是预制音频**。官方说明里写「受版权限制，部分出版物、独家签约作品可能关闭此功能」，还有「音色选择」——这是智能朗读，服务端边合成边推流，没有可以缓存的完整音频文件。
2. **`ibex` 全 API 校验**。2025 年起起点给几乎所有 API 加了 ibex 验证，社区逆向基本停在「能跑但很快失效」。
3. **数字加固**。公开的 [QDReadHook](https://modules.lsposed.org/module/cn.xihan.qdds/) 明确说「后续因为起点有数字加固无法内置」，只能靠 Xposed 注入已安装的 App。

**结论**：技术上不是不可能，但成本远高于收益，且维护窗口极短。**不做**。

## 四、推荐顺序

| 顺序 | 平台 | 理由 | 预估工作量 |
|---|---|---|---|
| 1 | **喜马拉雅** | 明文音频 + 纯 JS 签名，不需要解密器；结构同构，番茄的映射层直接复用 | 中（主要是分类/排行榜的 UI） |
| 2 | 菠萝包 | 签名简单，但音频要从 Web 页解析；规模小 | 中 |
| 3 | 七猫 | 接口路径要试，音频加密未知 | 中偏大 |
| — | 起点 | TTS + 加固 | 不做 |

## 五、能复用的部分

番茄插件里这几块和平台无关，可以直接抽成公共层：

| 模块 | 复用度 | 说明 |
|---|---|---|
| Show / episode 映射 | 高 | 番茄「书→章」、喜马拉雅「专辑→声音」、菠萝包「小说→有声章」都是两层结构 |
| 解密器调用协议 | 低 | 只有番茄需要（CENC）；喜马拉雅直接播 URL |
| 本地进度（秒级）+ 远端章级 | 高 | 任何听书源都需要 |
| 音色选择 | 中 | 番茄是 `tone_id`；喜马拉雅是「主播」；菠萝包是「CV」——概念同构但字段不同 |
| 字幕 / 歌词 | 中 | 番茄有官方逐句时间轴；喜马拉雅部分专辑有字幕，多数没有 |
| 诊断区 | 高 | 设备状态、最近错误、版本信息，通用 |
| LRU 缓存 | 高 | 下载的音频文件管理，通用 |

**建议**：下一个插件不要复制番茄的代码，而是先把「映射 / 进度 / 缓存 / 诊断」抽成一个共享的 JS 模块（mygo 插件不能 import，所以是「复制同一份文件」而不是 npm 包），两个插件各自维护副本。

## 六、参考来源

- 喜马拉雅：[Ximalaya-Downloader-Next](https://github.com/sld272/Ximalaya-Downloader-Next)、[ximalaya-API](https://github.com/qilishidai/ximalaya-API)、[Golang 实现喜马拉雅音频下载](https://leileiluoluo.com/posts/ximalaya-audio-downloader.html)、[xm 文件解密逆向](https://r4p0.github.io/blog/2025/11/17/ximalaya_xm_format_analysis_and_decryption/)
- 菠萝包：[strata 接口事实档案](https://github.com/interset-wq/strata/blob/main/docs/sfacg-app-api.md)、[sfacg_tools](https://github.com/light-nook-labs/sfacg_tools)、[SFNovel-ReaderProject](https://github.com/Mios-dream/SFNovel-ReaderProject)
- 七猫：[七猫官方 API 书源](https://www.yckceo.com/yuedu/shuyuan/content/id/7895.html)、[tvbox 七猫实现](https://gittea.dev/yeyin/tvbox_collect)
- 起点：[起点读书朗读功能说明](https://sj.qq.com/blog/1774607882177)、[起点 app ibex 算法逆向](https://www.52pojie.cn/thread-2050384-1-1.html)、[QDReadHook](https://modules.lsposed.org/module/cn.xihan.qdds/)
- mygo 插件生态：[topic:mygo-music-plugin](https://github.com/topics/mygo-music-plugin)（101 个仓库）
