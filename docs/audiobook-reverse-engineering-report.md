# 听书源逆向实测报告（菠萝包 / 七猫 / 起点）

- 日期：2026 年 12 月 8 日
- 目的：验证上一轮「听书源横向调研」里三个平台的可行性判断
- 方法：**实际发请求**，不只看文档

## 结论速览

| 平台 | 上一轮判断 | 实测结果 | 修正 |
|---|---|---|---|
| 菠萝包 SFACG | 「走 Web 端解析页面」 | ❌ `/ai/` 全部 404，Web 有声频道已下线；✅ App API 三级目录可用，但 `fileName` 需登录 | **改为「登录后可做」** |
| 七猫 | 「签名规则对但路径不对」 | ✅ 签名算法**完全正确**；✅ `/api/v1/chapter/content` 在 `api-ks.wtzw.com` 返回 200；❌ 搜索路径未找到 | **修正为「正文可做，听书未验证」** |
| 起点 | 「TTS + 加固，不做」 | ✅ 确认无公开预制音频客户端 | **维持不做** |

## 一、菠萝包 / SFACG

### 1.1 签名：先踩了自己的坑

上一轮我照着 [strata 的接口档案](https://github.com/interset-wq/strata/blob/main/docs/sfacg-app-api.md) 手抄常量，结果全部 401：

```
status: 401, errorCode: 507, msg: 没有访问接口的权限
```

原因是我抄错了 Basic 凭据。**改成从文档里用正则提取常量后，立刻 200**：

| 端点 | 结果 |
|---|---|
| `GET /novels/730611` | ✅ 200，返回 `novelName`/`authorName`/`viewTimes` 等 14 字段 |
| `GET /albums/2` | ✅ 200，返回 `albumId`/`novelId`/`coverBig`/`coverSmall` |
| `GET /novels/730611/dirs` | ✅ 200，277 KB 完整目录 |

签名规则确认可用：

```
sfsecurity: nonce={UUID大写}&timestamp={毫秒}&devicetoken={UUID大写}&sign={md5大写}
sign = md5(nonce + timestamp + devicetoken + SALT).upper()
authorization: Basic <App 内置固定常量>
```

**这个教训值得记住**：手抄长 base64 常量必错，程序里应该从配置读，不该硬编码在脚本里。

### 1.2 有声：三级目录能拿到，但音频地址要登录

从 [SFNovel-ReaderProject](https://github.com/Mios-dream/SFNovel-ReaderProject) 的实现里找到了完整路径：

```
GET /albums/{albumId}/volumes                        → 分卷列表
GET /albumvolumes/{volumeId}/chaps?expand=...        → 分卷下章节
GET /albumchaps/{chapterId}?expand=...&autoOrder=false → 单章详情
expand = fileName,audioUrl,needFireMoney,originNeedFireMoney,fileSize,duration
```

实测三级全部 **200**：

```
[volumes] 200 → [{"volumeId":12,"volumeTitle":"第一卷 ..."},...]
[volumes/12/chaps] 200 → [{"chapterId":221,"fileSize":16641538,"duration":1040,"fileName":"",...}]
[albumchaps/221] 200 → {"chapterId":221,"fileName":"","expand":{"needFireMoney":0,...}}
```

**但 `fileName` 是空字符串**，`audioUrl` 字段根本没返回。

原因在 SFNovel 的源码注释里写得很清楚：

> 登录目录只对当前账户可访问的章节返回 fileName。价格为零不能单独证明已购，未购的限免章节也可能返回零价。

也就是说：**必须带用户 cookie 登录，服务端才会下发 `fileName`**。匿名能拿到目录和时长，拿不到音频地址。

### 1.3 Web 端有声频道已下线

上一轮我说「走 `m.sfacg.com/ai/{albumId}` 解析页面」，实测全部 404：

| 路径 | 结果 |
|---|---|
| `m.sfacg.com/ai/2/` | 404（1119 字节的「页面找不到」） |
| `m.sfacg.com/ai/149/` | 404 |
| `book.sfacg.com/ai/149` | 404 |
| `www.lolobun.com/ai/2/` | 404 |

`rss.sfacg.com/web/audio/images/albumCover/...` 封面还能下（200，151 KB），说明 CDN 还在，只是 Web 页面入口没了。

### 1.4 修正结论

**菠萝包能做，但必须登录。** 登录后：
- 目录：`volumes → chaps` 两级，匿名可用
- 音频：`albumchaps/{id}` 的 `fileName` 字段，**必须带 cookie**

这跟番茄的模型不一样——番茄匿名能拿全部音频（只是要解密），菠萝包是**登录门禁**。

## 二、七猫

### 2.1 签名算法确认正确

上一轮我写的规则 `md5(排序后 k=v 用 & 拼接 + SIGNKEY)` 是**错的**。正确写法（来自 [greasyfork 脚本](https://greasyfork.org/zh-CN/scripts/541249-qimao/code) 原文）：

```javascript
const paramSign = md5(
  Object.keys(params).sort().reduce((pre, n) => pre + n + '=' + params[n], '') + sign_key
);
```

**没有 `&` 分隔符**，直接拼接。签名同时作用于 query 和 headers 两处：

```javascript
// query 签名
params['sign'] = md5(sorted(k+v 拼接) + sign_key)
// header 签名
headers['sign'] = md5(sorted(k+v 拼接) + sign_key)
```

`sign_key` 是公开常量。

### 2.2 正文接口可用

```
GET https://api-ks.wtzw.com/api/v1/chapter/content?id={bookId}&chapterId={chapterId}&sign={...}
```

实测返回 **200**：

```json
{"errors":{"id":"0","code":"12010101","level":"1","status":"200",
 "title":"书籍信息获取失败","details":"书籍信息获取失败"}}
```

这是**业务错误**（book id 我瞎填的），不是签名错误——**说明签名通过了**。上一轮我误判成「路径不对」，其实是我把 `&` 拼进去了。

### 2.3 搜索路径未找到

试了 7 个路径，全部 404：

```
/api/v1/book/search   /api/v2/book/search   /api/v3/book/search
/api/v1/search/book   /search/book
/api/v1/book/detail   /api/v1/book/chapter/list
```

只找到 `/api/v1/chapter/content` 一个可用端点。用户脚本里 `application-id` 被打码成 `com.****.reader`，可能应用 id 不对导致其他端点被拒。

### 2.4 听书音频未验证

七猫有听书功能（App 内有），但：
- 没找到音频相关端点（`/api/v1/audio/*` 全 404）
- 公开资料里只提「七猫聚合书源支持听书」，没有具体接口

### 2.5 修正结论

**七猫能做正文，听书未验证。** 签名已经攻破，但只找到一个端点，搜索/详情/目录都要继续摸。**如果目标是听书，七猫目前没有证据支持。**

## 三、起点

### 3.1 确认无公开预制音频客户端

搜索 `起点 听书 下载 github` 的结果里，没有一个能下载起点听书音频的项目。最接近的 [VipVideo](https://github.com/iodefog/VipVideo)（6382★）只是聚合了网页播放，不涉及音频提取。

### 3.2 三个障碍依然成立

| 障碍 | 证据 |
|---|---|
| 实时 TTS | 官方说明：「受版权限制，部分出版物、独家签约作品可能关闭此功能」，且有音色选择 |
| `ibex` 全 API 校验 | 2025 年起加，社区逆向基本停在「能跑但很快失效」 |
| 数字加固 | [QDReadHook](https://modules.lsposed.org/module/cn.xihan.qdds/) 明说「后续因为起点有数字加固无法内置」 |

### 3.3 维持不做

## 四、修正后的推荐顺序

| 顺序 | 平台 | 门槛 | 工作量 |
|---|---|---|---|
| 1 | **喜马拉雅** | 无（匿名可拿明文音频） | 中 |
| 2 | **菠萝包** | **需登录**（cookie 才能拿 `fileName`） | 中 |
| 3 | 七猫 | 签名已破，但只找到正文端点；听书无证据 | 大（要摸接口） |
| — | 起点 | TTS + 加固 | 不做 |

**关键差异**：喜马拉雅是唯一「匿名就能拿到明文音频」的平台，跟番茄的体验最接近。菠萝包要登录，七猫要摸接口。

## 五、给插件设计的三个修正

1. **登录不再可选**：如果做菠萝包，`host.webSignIn` 是硬需求，不是 v0.2 的增强。
2. **`fileName` 空值要当正常态**：菠萝包匿名时返回 `fileName: ""`，不是错误，是「没登录」。插件要能区分「空字段」和「请求失败」。
3. **签名常量不要手抄**：这次 SFACG 401 就是手抄 base64 抄错一位导致的。常量应该从配置读，或者在代码里用多个来源交叉校验。

## 六、参考来源

- SFACG：[strata 接口事实档案](https://github.com/interset-wq/strata/blob/main/docs/sfacg-app-api.md)、[SFNovel-ReaderProject](https://github.com/Mios-dream/SFNovel-ReaderProject)（`app/audio.rs`、`app/parse_audio.rs`）、[sfacg_tools](https://github.com/light-nook-labs/sfacg_tools)（`sfacglib/audio.py`、`selectors.toml`）
- 七猫：[Qimao 用户脚本](https://greasyfork.org/zh-CN/scripts/541249-qimao/code)、[七猫官方 API 书源](https://www.yckceo.com/yuedu/shuyuan/content/id/7895.html)
- 起点：[起点读书朗读说明](https://sj.qq.com/blog/1774607882177)、[ibex 逆向讨论](https://www.52pojie.cn/thread-2050384-1-1.html)、[QDReadHook](https://modules.lsposed.org/module/cn.xihan.qdds/)
