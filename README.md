<p align="center">
  <img src="assets/hero-cover.jpg" alt="Super Agent for DeepSeek Harness" width="920">
</p>

<h1 align="center">Super Agent for DeepSeek Harness</h1>

<p align="center">
  <a href="README.md"><strong>简体中文</strong></a> &nbsp;·&nbsp;
  <a href="README.en.md">English</a> &nbsp;·&nbsp;
  <a href="README.ja.md">日本語</a> &nbsp;·&nbsp;
  <a href="https://xyt071024.github.io/dsh-superagent-cn/">文档站</a> &nbsp;·&nbsp;
  <a href="https://xyt071024.github.io/dsh-superagent-cn/install.html">安装说明</a> &nbsp;·&nbsp;
  <a href="CHANGELOG.md">更新日志</a>
</p>

<p align="center">
  <a href="https://github.com/xyt071024/dsh-superagent-cn/releases/latest"><img src="https://img.shields.io/badge/Release-v0.4.10-10b981?style=flat-square" alt="Release v0.4.9"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-38bdf8?style=flat-square" alt="MIT License"></a>
  <img src="https://img.shields.io/badge/Node.js-22.19%2B%20%7C%2024%2B-339933?style=flat-square" alt="Node.js">
  <img src="https://img.shields.io/badge/DSH-0.2.2%2B-6366f1?style=flat-square" alt="DeepSeek Harness">
</p>

如果你平时拿 DeepSeek Harness（DSH）写代码、查项目，大概率遇到过两个让人头疼的场景：

1. **任务一大，一个窗口扛不住。** 改接口、调界面、补测试、翻文档全挤在同一个对话里，跑着跑着上下文就快满了，越往后越容易忘掉前面立的规矩，而且只能一件事一件事串着做。
2. **离开电脑就断了线。** GitHub 上有人提 Issue / PR、飞书或 QQ 群里有人甩来一个报错、邮箱里躺着一封需求邮件——想让 Agent 帮着先接住、查清楚、改完跑一遍测试，又不敢直接把仓库权限和自动发消息的开关全敞开。

**Super Agent** 就是为了解决这两件事做的一个 DSH 社区插件。它脱胎于 DeepSeek 官方开源的 `dsh-superagent-prototype`，后面我们结合日常真实踩坑一路补齐了自动分工对话、逐槽位选模型、上下文接力、多渠道接入和全平台打包。

一句话说清楚它能干什么：**你在主聊天里扔一个大任务，它按需要把活拆到同一个工作区里的几个独立对话去并行干；改完跑测试，最后把结果收回到主对话给你看。不配 GitHub 也能用工作区内的对话派工（`multiSession` 默认 `auto`），想 24 小时挂着盯 GitHub / QQ 群 / 邮箱，再按需开渠道就行。**

---


### v0.4.8：顶层新对话直接能派工，协作汇报不再零碎打断
- **新建对话即可主动开分工**：不用先手动切预设——在侧栏直接「+ 新建对话」就自动具备 `task_split` 等派工工具与精简协作提示，同时完整保留原对话的全部工具。简单问题原地答，复杂多交付物任务自动开同工作区分工会话并发。
- **单分工可单独换模型**：派工时给某一项加 `model: { provider, model }`，或 `task_send` 附带 `model`，只换该分工会话的模型并实时校验可用性。
- **协作汇总一次到位**：分工的进度汇报只进上下文不吵醒协调窗口；等所有分工全部到终态且无在跑复查时，合并成一条总结果叫醒协调窗口给你完整结论，不再「完成 2 个就急着汇总、后面又连环打断」。代码级验收不过的返工重报即使沿用原 `event_id` 也不会被误判重复吞掉。
- **自动压缩 / 接力面板可控、交接不乱跑**：设置页补齐压缩策略（混合/原地压缩/新会话接力）、交接消息轮数门槛、全局并发上限和协调思考档位开关。交接快照只注入新会话上下文，不再自动唤醒新会话把旧任务重跑一遍；协调聊天默认思考档位 `medium` 也已真实生效。

---

## 用起来大概是什么体验

在 DSH 的工作区里直接新建一个普通聊天就能提需求派工（v0.4.9 起默认 `multiSession: auto`）；也可以把预设切成 **「Super Agent · 自动分工协调」** 获得统一的协调提示与被动汇报行为。

> 上限说明：`maxSessions`（默认 5，可调）限制**单个任务**能开多少个分工对话；同时运行的所有分工会话总数由全局并发 `routing.globalMaxActive` 统一约束，超出部分自动排队补位。

- 小活（比如查个报错、改几行代码）它会直接留在当前聊天顺手做完，不会没事给你乱开一堆窗口烧 Token。
- 碰到明显能拆成几块的复杂任务（比如后端接口、前端界面、回归测试分开推进），它会在**同一个工作区侧栏**开出对应的独立分工对话。每个窗口你都能随时点进去看它做到哪了，半路插话补充要求也行，懒得管就等主对话汇总。
- 分工会话之间支持 `orchestrator_division_peer_message` 定向互发消息、共享工作项认领/合并与原生 `present` 文件交付卡片。普通对话与分工协调会话使用专用派工工具（`task_split` / `task_send` 等），`spawn_teammate` 由后台工单执行器使用。注意：同一计划下的多个分工会话共享工作区目录、没有文件写锁，拆活时尽量让它们负责不同文件。

默认一个任务最多开 **5** 个额外分工对话，想调大调小都随你（没有写死的上限，哪怕配几十个槽位也能在设置页分页直达）。每个槽位都可以单独指派不同的供应商和模型——比如主规划和复查用强推理模型，批量排查和写测试挂快一点的模型；**要是留空不填，就老老实实继承你发任务时主聊天正在用的模型**，绝不背着你偷偷切模型。

<p align="center">
  <img src="assets/multi-session-collab.jpg" alt="多会话独立分工、动态互助与独立复查" width="880">
</p>

---

## 背后顺手兜住的几件麻烦事

<p align="center">
  <img src="assets/architecture-flow.svg" alt="Super Agent 工作流架构" width="940">
</p>

用久了多 Agent 协作就会发现，光“能开多个窗口”远远不够，真正翻车的地方都在边角上。我们把几个最容易出岔子的环节用代码写死了：

- **写代码不能自己给自己打勾。** 涉及改代码的工作项必须交出对应这一版改动的实测运行凭据，想糊弄过去走“人工确认”会被服务端直接拦掉（只有纯文档、调研类任务允许人工验收）。开了独立复查后，写代码的会话不能自审，单独拉一个只读会话挑刺，发现问题最多打回修三轮。
- **上下文快满时自动压缩或交棒。** 默认采用 `hybrid` 混合策略：上下文占到 **60%**（可调）且会话空闲、消息轮数达到门槛（默认 20 轮，可调）时，整理结构化交接快照并开下一代窗口接力（`r1 → r2 → r3`）；轮数不够的短对话先原地压缩，避免过度切窗口。希望到阈值就开新窗口，可在「上下文与预算」里把模式切为 `新会话接力`。
- **长命令不卡死当前会话，普通命令也不白绕后台。** 后台工单会话的 shell 前台等 20 秒后再转后台；你在用的自动分工聊天前台同样等 20 秒（构建、测试、`git` 通常直接跑完），减少没必要的后台往返。大仓库搜索带采样和 60 秒宽限，减少动不动 30 秒卡超时。
- **外部消息越不了权，回复不怕发重，崩溃也能秒接回来。** 接进来的 GitHub / IM / 邮件先过代码白名单和授权边界，路人的一条评论或网页里埋的提示词抬不动权限。要外发的内容先记本地 SQLite 发件箱（Outbox），需要你点头的草稿会等着确认，断网或暂停后恢复也只会真正发出一次。状态目录带 PID 感知锁，Windows 上直接强杀进程重启也不会被死锁卡住，更不会误删还在跑的活实例锁。

<p align="center">
  <img src="assets/context-relay-engine.jpg" alt="60% 阈值上下文接力" width="880">
</p>

---

## 支持哪些入口

| 入口 | 怎么用 / 要准备什么 |
|---|---|
| **DSH 工作区聊天** | 配好任意可用模型后直接用，**不需要**先绑 GitHub 或其他渠道 |
| **GitHub** | 填好目标仓库和凭据就行；本机 `gh` 登录不好使时，也会自动回退读 `GH_TOKEN` / `GITHUB_TOKEN` 或只读 `hosts.yml`，支持 Issue / PR 标题和正文 `@` 触发 |
| **个人 QQ** | 默认开启。接兼容 OneBot 协议的网关（也可在卡片里下载内置纯协议桥，需填 Sign API 才能扫码）；支持引用消息回查、看图，并盯入站时间戳避免网关「能发不能收」时面板假绿 |
| **微信 / 企业微信** | 默认关闭，需要时手动开启；接各自兼容 OneBot 协议的网关。关闭时不做连接预检，随时可关 |
| **官方 QQ 机器人** | 填腾讯开放平台机器人凭据，按授权范围收发 |
| **飞书 / 邮箱（含 Gmail）** | 飞书走 `lark-cli`（支持富文本和图片，没绑 `appId` / `appSecret` 会直接报清楚）；邮箱走标准 IMAP 收信 + SMTP 发信 |

**v0.4.9 起各渠道独立就绪且随时可关**：QQ / 微信 / 企业微信 / 邮箱 / 官方 QQ 机器人只校验自己的配置，不卡在 GitHub 登录检查上；**开启状态下**修改连接配置会跑一次连接预检；**关闭渠道**时不做任何连接检查直接保存，关掉即停止轮询。

**关于扫码和网关，说实话**：接入已有第三方网关（NapCat、Lagrange、SnowLuma 等）时，扫码登录发生在网关那一侧。插件也带一个基于 Yogurt 的「一键下载内置 QQ 桥」，但受腾讯协议风控限制，**必须填写可用的 Sign API 签名服务地址与 Token 才能出二维码**，没有 Sign API 时请用已有网关。微信 / 企微需自备对应 OneBot 网关。`eventEndpoint`（事件 WebSocket）配上后才能实时收私聊。

---

## 怎么装

### 懒人一键装（推荐）

脚本会自动去拉最新正式版并核对 SHA-256；如果机器上本来就有旧版 `superagent` 配置，会自动先备份再原地升级，不会动你自己的配置和别的插件。

**Windows（PowerShell）：**
```powershell
irm https://xyt071024.github.io/dsh-superagent-cn/install.ps1 | iex
```

**macOS / Linux（Bash）：**
```bash
curl -fsSL https://xyt071024.github.io/dsh-superagent-cn/install.sh | bash
```

### 手动下载整包或单插件（[Releases](https://github.com/xyt071024/dsh-superagent-cn/releases/latest)）

不想折腾 Node.js 或 DSH 环境的，直接下对应平台的内置整包，解压点开就能跑：

| 平台 | 文件 | 怎么启动 |
|---|---|---|
| **Windows x64**（自带 Node + DSH） | `Super-Agent-Bundled-Windows-x64-v0.4.10.zip` | 解压后运行 `start.cmd` |
| **macOS Apple Silicon (arm64)** | `Super-Agent-Bundled-macOS-arm64-v0.4.10.zip` | 解压后运行 `./start.sh` |
| **macOS Intel (x64)** | `Super-Agent-Bundled-macOS-x64-v0.4.10.zip` | 解压后运行 `./start.sh` |
| **Linux x64** | `Super-Agent-Bundled-Linux-x64-v0.4.10.zip` | 解压后运行 `./start.sh` |
| **已有 DSH 环境（仅装插件）** | `Super-Agent-Plugin-v0.4.10.tgz` | `dsh plugin add ./Super-Agent-Plugin-v0.4.10.tgz` |

装完第一次跑，建议先在面板配好模型，去「超级代理人 → 设置」扫一眼分工上限和每日 Token 预算，然后找一个只读盘点任务（比如让它分头核对项目的 README、配置示例和更新日志再汇总）试一遍手感，顺手了再接外部账号。更多细节可以看 [安装说明](https://xyt071024.github.io/dsh-superagent-cn/install.html)。

---

## 实话实说：测试覆盖和目前边界

我们每一版发布前都会跑完整的自动化测试、Linux/Windows 双平台 CI、安装包安全扫描，以及在干净的 Windows 隔离环境里实测新装、旧版升级、活实例锁拦截、强杀重启恢复和真实 DSH 宿主挂载（包括和官方 Agent Teams 扩展共存的场景）。具体数字和资产 SHA-256 都写在对应版本的 [Release 说明](https://github.com/xyt071024/dsh-superagent-cn/releases/latest) 里。

不过有几点得提前说清楚，免得预期错位：

- **速度看模型接口，拆碎小活通常更费 token 而非更省。** Super Agent 把彼此独立的任务拆开并发能缩短墙钟时间，但每个分工会话都要各自携带系统提示和工具 schema、协调器还要汇总，短任务串行往往更快更省；想省钱可在派工时给分工指定更便宜的模型。
- **第三方网关和外部账号得自己配。** 比如 OneBot 桥接端如果自身掉线或收不到私聊事件，插件能告警暴露出来，没法替第三方客户端修 hook；飞书机器人、邮箱授权码也需要你在对应平台申请。
- **真机环境差异。** Windows 端跑了隔离实包全周期，Linux 跑了完整 CI 套件；macOS / Linux 物理桌面实机回滚、商业 Key 长时间高并发压测还欢迎大家实际用起来反馈。
- **没做的功能：** 云端离线续跑、跨月长期记忆库和独立外部看门狗目前不在本插件范围里。

---

## 致谢与许可

本项目基于 DeepSeek Harness 团队公开的开源原型 [deepseek-ai/dsh-superagent-prototype](https://github.com/deepseek-ai/dsh-superagent-prototype)（MIT）持续迭代，由社区独立维护，非官方发行版。

- **开源协议**：[MIT License](LICENSE)
- **源码仓库**：[xyt071024/dsh-superagent-cn](https://github.com/xyt071024/dsh-superagent-cn)
