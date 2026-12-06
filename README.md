# 番茄小说听书 · Oh MyGo Music 插件

把番茄小说的「听书」接成 mygo-music 的音源：书是 Show、章是 episode，音频由本地解密器落盘后播放，字幕用官方逐句时间轴。

## 状态

**v0.1 骨架**：插件清单、导出接口、解密器 CLI 契约已就位；接口签名与解密尚未实现（调用会返回 `NOT_READY` / `NOT_IMPLEMENTED`）。

## 目录

```
plugin.json                     插件清单（id fanqie-novel，四页签）
index.js                        插件主体（单文件，按 设备/请求/映射/导出 分段）
scripts/install-decryptor.ps1   从 GitHub Release 下载并校验解密器
scripts/decryptor-sha256.txt    解密器二进制校验和
docs/REQUIREMENTS-v1.md         需求共识（24 条决策）
docs/adr/                       架构决策记录
docs/agents/                    Agent 技能配置
GLOSSARY.md                     领域术语
```

## 安装解密器

解密器是专有二进制，源码不在本仓库（ADR-0001）。从 GitHub Release 下载并校验 sha256：

```powershell
pwsh -File scripts/install-decryptor.ps1 -Version 0.1.0
```

产物落在 `bin/fanqie-audio.exe`（Windows）或 `bin/fanqie-audio`。校验和见 `scripts/decryptor-sha256.txt`，每次发布同步更新。

## 安装

把整个仓库文件夹放进 mygo 的插件目录（侧栏 Plugins → + → Show Plugins Folder），或在插件列表里从 GitHub 安装。

## 解密器契约

```
fanqie-audio --book <bookId> --item <itemId> [--tone <toneId>] --out <file.m4a> [--lrc <file.lrc>]
fanqie-audio --probe --book <bookId> --item <itemId>
```

成功 `exit 0` + `{"ok":true,"path":"...","duration":951.0,"bytes":5953516}`；失败非 0 + `{"ok":false,"code":"...","message":"..."}`。

## 路线图

| 里程碑 | 内容 |
|---|---|
| M1 | 设备注册 + 七个签名头，`search` / `show` / `catalog` 打通 |
| M2 | 解密器：playinfo → spade → CENC → m4a，`stream` 可播 |
| M3 | 字幕（`speech/text` → LRC）、音色抽屉、本地进度 |
| M4 | 定时关闭、下载当前章、设置页诊断 |
| v0.2 | 登录（`host.webSignIn`）+ 书架/喜欢/进度同步 |
