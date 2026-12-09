# 菠萝包参考项目提供了什么（SF Novel Flow）

- 日期：2026 年 12 月 8 日
- 对象：[Mios-dream/SFNovel-ReaderProject](https://github.com/Mios-dream/SFNovel-ReaderProject)
- 定位：**一个已经跑通的完整菠萝包客户端，不是接口文档**

## 一、它是什么

| 项 | 值 |
|---|---|
| 名称 | SF Novel Flow |
| 形态 | Tauri 2 + Vue 3 + Rust 的桌面应用（Windows / Android） |
| 规模 | 仓库 41 MB，Rust 后端 6 个 adapter 包 |
| 许可 | **GPL-3.0** |
| 活跃度 | 22★，最后推送 2026-11-22 |
| 状态 | 已发布，功能完整（不是半成品） |

## 二、它提供的六类能力

### 1. 两代签名算法（最有价值）

这是它最硬的部分。菠萝包有两套 `SFSecurity` 签名，按 App 版本区分：

| 版本 | App 版本 | 算法 | 我在实测中的结果 |
|---|---|---|---|
| v1 | 5.0.36 | `md5(nonce + timestamp + devicetoken + SALT)` | ✅ 200 |
| v2 | 5.2.84 | **101 字符变换**：nonce 重复四次做掩码 → 逐字节取平均 → 重排 → 字节修正 → md5 | ✅ 200 |

v2 的伪代码（从 `signing.rs` 抄的逻辑，不是我猜的）：

```
mask  = nonce 重复 4 次，按 [13,16,36,36] 四段切片
source = timestamp(13位) + SALT_V2 + device_id + nonce
mixed = zip(source, mask).map((l+r)/2)
mixed = mixed[65:] + mixed[:13] + mixed[29:65] + mixed[13:29]
每个字节：<0x30 加 12（超过 0x39 再加 7）；0x39~0x41 或 0x5A~0x61 加 19
sign = md5(mixed).hex().upper()
```

**两套我都实测通过**。这意味着插件可以用新版 5.2.84，不用迁就旧版。

### 2. 有声三级目录 + 播放链路

```
GET /albums/{albumId}/volumes                         分卷
GET /albumvolumes/{volumeId}/chaps?expand=...         分卷下章节
GET /albumchaps/{chapterId}?expand=...&autoOrder=false 单章（含音频地址）
```

`expand` 常量：`fileName,audioUrl,needFireMoney,originNeedFireMoney,fileSize,duration`

**关键约束（它源码注释里写的）**：`fileName` 只对**登录后**可访问的章节返回。匿名能拿到目录、时长、文件大小，拿不到音频地址。

### 3. 设备档案构造

它把「怎么伪装成一台真实 Android 设备」写全了：

```
App 版本 5.2.84 / 包名 com.sfacg
Android 16 (SDK 36) / arm64-v8a
机型 vivo V2238A / Build ID BP2A.250605.031.A3
WebView 138.0.7204.179
```

外加 `/user/androiddeviceinfos` 的设备注册与 OAID 获取流程。

### 4. 登录与会话

```
POST /sessions   body = { username, credential, device-id-field: empty }
→ 返回 Set-Cookie: .SFCommunity + session_APP
```

它明确区分两种凭证：

> App 凭证可以使用完整功能（小说，有声，漫画），网站凭证仅适用于小说、书架等基础功能。

**有声必须用 App 凭证**，这是硬门槛。

### 5. 内容下载（三类）

| 类型 | 模块 | 输出 |
|---|---|---|
| 文字 | `downloads/engine/text.rs` | Markdown + 本地章节数据 |
| 有声 | `downloads/engine/audio.rs` | MP3 + `#EXTM3U` 播放列表 |
| 漫画 | `downloads/engine/comic.rs` | 图片序列 |

### 6. 导出格式

`storage/export/` 下五个：`epub` / `txt` / `markdown` / `audio`（ZIP）/ `comic`（ZIP）。

## 三、它没提供什么

| 缺口 | 说明 |
|---|---|
| **没有 HTTP API** | 它是桌面应用，接口只在自己进程内用；我们要自己实现插件层 |
| **没有免登录音频** | `audio_source()` 里第一句就是 `if !has_app_session() { return Err(unauthenticated) }` |
| **GPL-3.0** | 代码不能直接抄进 MIT 插件；只能学「事实」（端点、字段、算法），不能复制实现 |
| **没覆盖 Web 端有声** | 它的 Web adapter 只做小说目录与正文，有声全走 App API |
| **依赖 OCR 模型** | VIP 图片章节要 PP-OCRv6 ONNX 模型，约几十 MB |

## 四、对番茄插件的实际价值

| 能直接用的 | 怎么用 |
|---|---|
| v2 签名算法 | 按伪代码用 JS 重写（`md5` 走 `host.crypto.md5`） |
| 三级有声端点 | 直接照抄 URL 与 `expand` 参数 |
| 设备档案常量 | 作为默认值，允许用户覆盖 |
| 错误码语义 | `status.httpCode=417` 是签名错、`507` 是无权限，要分开提示 |

| 不能用的 | 原因 |
|---|---|
| Rust 代码 | GPL-3.0 传染性 |
| 它的 UI/交互 | 是 Tauri 桌面，跟 mygo 插件模型不同 |

## 五、一句话结论

**它把「菠萝包能不能接」这个问题从「要研究」变成了「已知可行、只差登录」。** 签名、端点、字段、设备档案全齐，唯一的硬门槛是**必须用 App 账号登录**才能拿到音频地址。
