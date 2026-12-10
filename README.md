# Shima Quota Sync

[English](README.en.md) | **简体中文**

面向 [Shima](https://github.com/Miruku-H/Shima) 的独立、零 UI、只读 Antigravity 额度同步伴侣插件与后台守护进程。

- **零依赖**：纯 Node.js >= 22 ESM，无任何 `npm` 第三方依赖。
- **零 UI 侵入**：后台纯 sidecar（`has_web_ui: false`），不添加侧栏面板、不注入 DOM/全局变量、不接管界面文案。
- **完全独立 & 和平共存**：**无需安装 `agy-powertools`** 即可为 Shima 提供实时多账号额度；如果本机已安装 `agy-powertools`，二者目录与运行机制完全隔离，互不冲突，也不受插件升级影响。

---

## 为什么需要它？

1. **摆脱对第三方 UI 插件的依赖与更新破坏**：不再需要为了同步额度去安装整套带 UI 的插件或反复打补丁。
2. **修复 100% 满额池丢失问题**：完整持久化所有模型池，包括从未消耗的 100% 满额窗口（`fraction: 1.0`，未触发计时时 `resetTimeMs: null`），避免满额池在卡片中消失。
3. **修复周额度耗尽时的“假 100%”问题**：当 7 天周额度归零且上游把 5 小时窗口标记为 `{ remainingFraction: 1, disabled: true }` 时，自动记录有效值 `0` 并关联周重置时间，防止 Shima 误报 `100% Ready`。
4. **隐私优先**：账号标识在写入磁盘前立即做 64 位截断 SHA-256（16 位十六进制），**磁盘上永不出现明文邮箱**。

---

## 架构概览

### 双通道只读探测

1. **通道 1 — Sidecar 直连本地 Language Server RPC（首选，零 CDP）**
   - 作为官方 Antigravity 插件 sidecar 运行时，Antigravity 会自动注入 `ANTIGRAVITY_LS_ADDRESS` 与 `ANTIGRAVITY_CSRF_TOKEN`。
   - 严格校验回环地址（仅允许 `127.0.0.1` / `localhost` / `::1`），直接向本地 Language Server 发送只读 `RetrieveUserQuotaSummary`（以及尽力获取 `GetUserStatus` 用于账号哈希）。
   - 无需开启远程调试端口，也无需修改任何快捷方式。
2. **通道 2 — 临时只读 CDP 回退（自动降级 / 独立进程模式）**
   - 当直连 RPC 不可用（例如独立后台运行或被服务端拒绝）时，自动读取 `DevToolsActivePort`，向本地 Antigravity 页面发起一次临时只读 `Runtime.evaluate` 查询额度并**立即关闭 WebSocket**。
   - 零常驻脚本注入、零自动重启弹窗，与 `agy-powertools` 完全兼容。

### 输出目录与文件格式

默认原子写入（临时文件 + `fsync` + `rename`）到：

```text
%USERPROFILE%\.gemini\antigravity\plugin_data\shima-quota-sync\
├── quota-samples.json      # 多账号各模型池快照（含顶层 fraction 与 checkpoints）
├── account-timeline.json   # 账号切换时间线（仅含 16 位哈希键，兼容 Shima AgyQuotaParser）
└── sync-status.json        # 最近同步状态与通道诊断（不含任何个人身份信息）
```

> 默认每 **20 秒**轮询一次（可通过 `SHIMA_QUOTA_POLL_MS` 或 `--interval` 调整）；当 Antigravity 未运行时自动指数退避至 120 秒待机，几乎零 CPU 占用。

---

## 快速安装（Windows）

### 方式 A：作为 Antigravity 官方后台插件安装（推荐）

前置要求：已安装 **Node.js >= 22.0.0**。

```powershell
git clone https://github.com/Miruku-H/shima-quota-sync.git
cd shima-quota-sync
.\install.ps1
```

安装脚本仅将插件复制到 `%USERPROFILE%\.gemini\config\plugins\shima-quota-sync`，**绝不修改** `agy-powertools` 或 `config.json`。完成后重启 Antigravity 即可自动启动后台同步。

### 方式 B：无 `agy-powertools` 环境下启用 CDP 回退（可选）

如果本机未安装 `agy-powertools`（或已卸载），且需要确保 CDP 回退通道可用，可显式运行 opt-in 快捷方式助手：

```powershell
# 查看当前 Antigravity 快捷方式状态（只读）
.\setup-shortcut.ps1 -Check

# 为 Antigravity .lnk 快捷方式安全添加 --remote-debugging-port=0（自动备份原始参数）
.\setup-shortcut.ps1

# 如需撤销本脚本所做的修改
.\setup-shortcut.ps1 -Restore
```

也可以在安装时一步完成：`.\install.ps1 -WithShortcut`。

### 方式 C：独立 CLI / 后台进程运行

无需安装插件也可直接运行：

```bash
# 单次探测并写入快照
node bin/shima-quota-sync.mjs --once

# 持续后台轮询（默认 20s）
node bin/shima-quota-sync.mjs --daemon

# 查看当前本地快照与同步状态（零 PII 输出）
node bin/shima-quota-sync.mjs --status

# 自定义目录与轮询间隔
node bin/shima-quota-sync.mjs --daemon --dir /path/to/data --interval 30000
```

---

## 卸载

```powershell
.\uninstall.ps1
```

- 仅移除 `shima-quota-sync` 插件目录（默认保留本地历史快照，传 `-RemoveData` 可一并删除）。
- **绝不触碰** `agy-powertools`、`config.json` 或任何 Antigravity 快捷方式的启动参数。

---

## 隐私与安全承诺

- **磁盘零明文邮箱**：采集到的账号邮箱在内存中立刻转换为 `sha256(email.trim().toLowerCase()).slice(0, 16)`，与 Shima `v1.0.1+` 的本机随机盐 HMAC-SHA256 账号键完全兼容。
- **仅限本地回环通信**：所有 HTTP/HTTPS/WebSocket 目标均严格限定为 `127.0.0.1`、`localhost` 或 `::1`，拒绝任何外部主机以防 CSRF 令牌泄露。
- **零遥测 / 零云端上传**：只读本地 Antigravity 接口，只写本地 JSON 文件。

---

## 环境变量

| 变量名 | 说明 | 默认值 |
| --- | --- | --- |
| `SHIMA_QUOTA_SYNC_DIR` | 快照输出目录 | `~/.gemini/antigravity/plugin_data/shima-quota-sync` |
| `SHIMA_QUOTA_POLL_MS` | 后台轮询间隔（毫秒，最小 5000） | `20000` |
| `SHIMA_QUOTA_FORCE_REFRESH` | 设为 `0` 时只读语言服务器缓存（Antigravity 2.39 起缓存只在强制刷新时更新，默认强制） | `1` |
| `SHIMA_DEVTOOLS_PORT_FILE` | 自定义 `DevToolsActivePort` 路径 | 自动按系统解析 |
| `SHIMA_APP_STORAGE_FILE` | 自定义 `app_storage.json` 路径 | 自动按系统解析 |

---

## 故障排查

1. **`--status` 显示 `devtools-port-file-missing`**：
   - 若通过插件运行，请先重启 Antigravity 让 sidecar 加载；
   - 若独立运行或未安装 `agy-powertools`，请运行 `.\setup-shortcut.ps1` 并通过快捷方式重新启动 Antigravity。
2. **提示 Node.js 版本不足**：请升级至 Node.js 22 或更高版本（内置 `WebSocket` 与现代 ESM）。
3. **验证离线单元测试**：
   ```bash
   node --test test/quota-sync.test.mjs
   ```
4. **额度只在打开 Antigravity 额度面板后才变化**：Antigravity 2.39 起语言服务器会缓存 `RetrieveUserQuotaSummary`，只有带 `forceRefresh` 的请求才会回源。请升级到 v1.0.1 及以上（默认强制刷新），并确认 `SHIMA_QUOTA_FORCE_REFRESH` 没有被设为 `0`。
5. **Antigravity 运行中重装插件**：v1.0.1 起 `install.ps1` 原地覆盖文件，不再删除被 sidecar 占用的 `sidecars/quota-sync` 目录；旧版安装脚本可能删到一半失败，导致 `main.mjs` 丢失，重新运行新版 `install.ps1` 即可恢复。

---

## 旧版 `agy-powertools` 补丁脚本（可选 / 已弃用）

早期用于原地修补 `agy-powertools` 的脚本已移至 [`legacy/patch-agy-powertools-quota.mjs`](legacy/patch-agy-powertools-quota.mjs)（已升级哈希绑定安全备份与 `fraction <= 1` 持久化修复）。新用户建议直接使用上述独立 `shima-quota-sync` 插件，无需修改第三方插件源码。

## License

[MIT](LICENSE)
