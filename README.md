# magpie-gemini-relay

把「Claude 拼车站」（`https://aa.claudechn.com/gemini`）的 Gemini 车队接进 [Magpie](https://usemagpie.ai/) 的插件。
用拼车站账号登录、自动挑一个剩余额度最多的车位（car）进入，把反代出来的 Gemini 网页版当 OpenAI 兼容模型用。

参考结构来自 [`501NoClue/magpie-gemini-web`](https://github.com/501NoClue/magpie-gemini-web)（MIT），但后端不是 `gemini-web2api-go`，
而是插件自带的一个本地 Node 后端（`lib/server.mjs`，默认 `http://127.0.0.1:8085/v1`），通过 CDP 驱动本机 Chrome/Edge 打开的
`https://aa.claudechn.com/gemini.google.com/app` 页面完成对话——因为拼车站的 `/gemini.google.com/*` 与 `/_/BardChatUi/*`
请求都带一个由页面混淆脚本实时签名的 `x-gs-proof` 头，直接 HTTP 复刻会被 403，交给真实页面自己签最稳。

## 工作原理

```
Magpie ──► index.mjs（插件壳：登录卡片 / 额度卡片 / forward）
             └─► 本地后端 127.0.0.1:8085  (lib/server.mjs)
                   ├─ portal-api 客户端 (lib/relay.mjs)
                   │    POST /portal-api/auth/login        → Cookie ws_session
                   │    GET  /portal-api/gemini/cars       → 337 个车位 + 5小时/每周用量
                   │    POST /portal-api/gemini/cars/{id}/enter → Cookie ws_gemini_chat + "/gemini.google.com/app"
                   └─ 浏览器驱动 (lib/browser.mjs, lib/engine.mjs)
                        专用 Chrome/Edge（独立 profile，CDP 调试端口 9334，默认 --headless=new 后台无窗口运行）
                        打开 /gemini.google.com/app，点「发起新对话」→ 输入 → 点发送 → 读 <model-response>
```

- 登录态只存在本机 `~/.local/share/magpie-gemini-relay/`（`config.json`、`session.json`、`chrome-profile/`、`backend.log`）。
- **只选有 VIP 的车位**：`FREE` 档车位是没开 Google AI Pro/Ultra 的账号（页面会提示「你的 Google AI Pro 订阅已到期」，
  部分模型/模式用不了），默认直接跳过；`ULTRA` 未解锁（`accessible=false`）也不选。排序：
  VIP 等级（ULTRA/EXCLUSIVE > PRO）→ 5 小时剩余额度 → 每周剩余额度 → carId。
- **页面横幅兜底**：车位后台档位可能滞后（PRO 标签但 Google 那边订阅已过期）。进入车位或发消息前会读页面文字，
  出现「订阅已到期 / 订阅已过期 / subscription expired」就把该车位记进 `session.json` 的 `badCars`（默认 12 小时，
  `badCarTtlHours` 可调）并自动换下一个车位，一次操作最多试 4 个车位。
- **模型不静默降级**：请求 `gemini-4-hydrogen` / `gemini-4-neon` / `gemini-4-carbon` 时会打开模式选择器切到
  「氦 / Neon / Carbon」并确认切换生效；如果当前车位的页面根本没有选择器、选项被禁用或切换没生效，
  返回明确错误并自动换 VIP 车位重试（最多换 3 个），不会用默认模式冒充。`gemini-auto` 总是切回「自动」。
- 对话时若发现页面跳回 `/gemini`（车位会话失效/额度用尽），同样自动换车位重试。
- 模型（对应 Gemini 页面的模式选择器）：

| 模型 ID | 页面模式 | 说明 |
| --- | --- | --- |
| `gemini-auto` | 自动（默认） | 所有 VIP 车位可用 |
| `gemini-4-hydrogen` | 日常帮助（氦） | 需要页面带模式选择器 |
| `gemini-4-neon` | 更深入的分析（Neon） | 需要页面带模式选择器 |
| `gemini-4-carbon` | 代码和复杂工作（Carbon）；别名 `gemini-4-argon` | 需要页面带模式选择器 |

> 如果某个车位的页面是新版 UI（没有「自动 / 氦 / Neon / Carbon」选择器），指定具体模型时会自动换别的 VIP 车位试；
> 都找不到带选择器的车位会直接报错说明原因。

> 相关配置（`~/.local/share/magpie-gemini-relay/config.json`）：`allowFreeCars`（默认 `false`，设 `true` 才允许无 VIP 的 Free 车位）、
> `badCarTtlHours`（默认 `12`）、`preferredCar`（指定优先进入的车位 ID，仍需通过 VIP/额度检查）、
> `browser.headless`（默认 `true`：专用浏览器后台无窗口运行；设 `false` 会显示窗口，方便看页面/手动排障）。
> 只有「浏览器登录」那一步会临时弹出可见窗口，登录态导入后窗口会自动关闭并回到后台模式。

> 仅文本对话。工具调用、图片输入、原生 Gemini API、Deep Research 等未支持；每条请求会新开一个 Gemini 对话，历史消息由插件拼成一段 prompt。

## 安装

要求：Node.js ≥ 22（运行本地后端）、本机装有 Chrome 或 Edge。

```bash
# 在 Magpie 里注册本地插件目录（也可以直接 magpie plugin add <github 仓库地址>）
magpie plugin add ./magpie-gemini-relay
```

然后登录（任选其一）：

1. **浏览器登录（推荐）**：`magpie plugin login gemini-relay` 或 Magpie 界面里点登录 → 选第 1 项。
   插件会弹出专用 Chromium 窗口打开拼车站登录页，你在窗口里登录，回到 Magpie 提交（随便填 `ok`），
   插件从浏览器里读 `ws_session` 并自动 `enter` 一个车位；读完后那个登录窗口会自动关掉，之后都在后台运行。
2. **粘贴 Cookie**：选第 2 项，把已登录浏览器里 `ws_session`（UUID）粘进去。
3. **连接已有后端**：选第 3 项，填 `http://127.0.0.1:8085/v1` 和 `~/.local/share/magpie-gemini-relay/config.json` 里的 `apiKey`。

之后 `magpie provider models gemini-relay` 应能看到 4 个模型。

## 命令行（不经过 Magpie 也能用本地后端）

```bash
node scripts/backend.mjs start            # 启动本地后端（默认 8085）
node scripts/backend.mjs login <账号> <密码>
node scripts/backend.mjs import <ws_session>
node scripts/backend.mjs enter [carId]    # 不填 carId 则自动挑车位
node scripts/backend.mjs usage            # 当前车位的 5 小时 / 每周用量
node scripts/backend.mjs chat "你好"       # 流式测试一次对话
node scripts/backend.mjs status | stop
```

本地后端接口（需 `Authorization: Bearer <apiKey>`）：`GET /v1/models`、`POST /v1/chat/completions`（支持 `stream`）、
`GET /v1/usage`；管理接口 `POST /admin/login|import|import-from-browser|open-browser|enter|logout|shutdown`，`GET /admin/status`。

## 目录

```
index.mjs               Magpie 插件入口（config / auth / provider / usage 卡片）
lib/relay.mjs           portal-api 客户端、车位挑选与用量
lib/browser.mjs         CDP 驱动：启动/附着 Chromium，操作 Gemini 页面并读取流式回复
lib/engine.mjs          登录、选车位、对话（串行 + 换车位重试）
lib/server.mjs          本地 OpenAI 兼容 HTTP 服务
lib/state.mjs           数据目录 / config.json / session.json
lib/native.mjs          插件侧：探测、拉起、停止本地后端
lib/backend.mjs 等      复用自 magpie-gemini-web 的 forward/settings/i18n/proc 工具
scripts/backend.mjs     本地后端 CLI
```

## 已知限制

- 本地后端由插件（Bun 宿主）以子进程方式拉起；Magpie 完全退出后后端也会退出，下次请求/打开 Magpie 会再拉起。
- 首次请求要等浏览器启动 + Gemini 页面加载（约 10–30 秒）；每条回复 10–60 秒不等。浏览器默认无窗口后台运行（`--headless=new`）。
- Gemini 有两种页面 UI 变体（经典版带「自动/氦/Neon/Carbon」选择器；新版 `section[data-test-id="model-response"]`），
  两者都已适配；如页面改版可能需要调整 `lib/browser.mjs` 里的选择器（`SEL`）。
- 拼车站若调整 `x-gs-proof` / 反代路径，本插件靠真实页面签名，通常不受影响；但页面被跳回 `/gemini` 时需要重新 `enter`。
- 仅限本机个人使用；请遵守拼车站的服务条款与车位额度规则。

## 许可

MIT（`lib/backend.mjs`、`lib/cite.mjs`、`lib/i18n.mjs`、`lib/proc.mjs`、`lib/setup.mjs` 源自 `magpie-gemini-web`，MIT）。
