<p align="center"><img src="assets/linkdock.svg" width="96" alt="LinkDock 图标"></p>

# LinkDock

**把 SSH 终端、文件操作和 AI 排障放在一起，也让 Agent 有边界地使用你已经登录的终端。**

[English](README.md) · [下载 Apple Silicon 版](https://github.com/zealerFT/LinkDock/releases) · [Agent 接入指南](docs/agent-access.zh-CN.md) · [隐私说明](PRIVACY.md)

[![CI](https://github.com/zealerFT/LinkDock/actions/workflows/ci.yml/badge.svg)](https://github.com/zealerFT/LinkDock/actions/workflows/ci.yml)
[![MIT License](https://img.shields.io/badge/license-MIT-green.svg)](LICENSE)

LinkDock 是免费开源的 macOS 连接工作台。你可以同时打开多个 SSH 或本机终端，在右侧浏览服务器目录并上传文件，选中报错直接询问自己的 AI。需要 Agent 进一步排查时，可以通过本地 MCP 接口把**已经登录的某一个终端会话**分享给它，复用当前目录和 Shell 状态，无需让 Agent 再登录一次，也不需要把 SSH 密码交给 Agent。

当前为 **Apple Silicon Mac 预览版**，包括 M3，应用界面为简体中文。技术栈为 Electron、Node.js、OpenSSH 和 xterm.js。软件免费；使用的模型 API 可能由供应商单独收费，不附带模型订阅或 API Key。

![LinkDock 淡绿色工作台：树形连接分组、两个本机终端标签与悬浮 AI 助手](docs/images/workspace-ai.png)

*多个终端和 AI 对话放在同一个工作台。以下均为真实软件截图，个人标识已脱敏。[截图说明](docs/images/README.md)。*

## AI 的两种使用方式

### 1. 内置助手：看到问题，选中就问

1. 在 **设置 → AI** 中创建配置，填写供应商、模型 ID、API Key、服务地址和可选代理，为不同配置命名。
2. 在终端、操作记录或其他可选中文本的区域选中内容，会出现横向工具条。点击 **发送给 AI** 即可开始分析，无需手动复制粘贴再回车。
3. 在悬浮对话框查看流式回复、继续追问；模型尚未返回时，对话内容区会显示等待状态。
4. 在助手内切换多个已保存的 AI 配置。暂时不用时收起为小图标，可以拖动位置；下次启动会记住位置和收起状态。

选区提问使用选中的内容；普通对话可以附带当前终端的最近输出，也可以用上下文开关关闭。问题、对话历史和附带内容会发送到**你配置的服务**。发送前请检查是否包含敏感信息。内置助手用于解释和建议，**不会自动执行它生成的命令**。

| 供应商预设 | 对应接口 |
| --- | --- |
| ChatGPT / OpenAI | OpenAI Chat Completions |
| Claude | Anthropic Messages |
| DeepSeek、GLM、Kimi | OpenAI 兼容 Chat Completions |
| Gemini | Google Gemini GenerateContent |
| 自定义 | 兼容服务，可选择接口协议 |

模型 ID 以你的供应商账号实际支持为准，预设名称可能随供应商调整而失效。每个 AI 配置可单独填写代理，支持 curl 可用的 HTTP、HTTPS、SOCKS 等代理，例如 `http://127.0.0.1:7890`。这是 **AI 请求代理**，与 SSH 代理设置不同。ChatGPT 网页订阅也不等于 OpenAI API 额度。

### 2. 外部 Agent：接着操作你已经打开的终端

很多排障场景已经完成了 VPN、SSH、短信验证码等登录步骤，也进入了指定目录。此时再让 Agent 从头连接很繁琐。LinkDock 可以把**当前这一个真实 PTY 会话**交给支持本机 MCP 的 Agent 使用。

1. 先在 LinkDock 中完成连接和认证。
2. 点击顶部会话栏的 **更多（⋯）→ Agent 接入**。
3. 选择“只读”或“允许读取，写入逐次确认”，设置 15 分钟、1 小时、4 小时或 24 小时有效期。
4. 生成并复制 MCP 配置，加入**这台 Mac 上支持 stdio MCP 的客户端**。也可以复制附带工具说明的接入文字给 Agent。
5. Agent 可以读取当前终端；需要执行命令、发送 Ctrl+C 或重连时，必须先提交申请，由你在 LinkDock 里查看并确认。

![Agent 接入窗口：为当前终端选择权限和有效期，并查看待确认操作](docs/images/agent-access.png)

*为单个终端选择权限和有效期，Agent 提交的申请会出现在待确认操作中。截图不展示接入凭据。*

桌面安装包提供 MCP 所需运行时，不需要另装 Node.js。普通 ChatGPT、Claude 网页聊天无法直接访问本机回环地址；需要能够在本机启动 MCP 服务的客户端。不同客户端的配置格式不同，可按其要求使用生成内容里的 `command`、`args` 和 `env`。

```mermaid
flowchart LR
    Agent[本机 MCP Agent] --> Bridge[stdio 桥接]
    Bridge --> Gateway[本地网关\n单会话授权 · 到期失效]
    Gateway -->|读取屏幕和输出| PTY[已登录的终端 PTY]
    Gateway -->|申请写入| Review[在 LinkDock 核对]
    Review -->|批准具体操作| PTY
```

| 能力 | 工具 |
| --- | --- |
| 查看会话、屏幕、增量输出 | `get_session`、`read_screen`、`read_output` |
| 读取已有机器指标和本会话审计 | `get_metrics`、`read_audit` |
| 申请命令、中断、断线重连 | `request_command`、`request_interrupt`、`request_reconnect` |
| 查询申请状态 | `get_request` |

可以这样告诉 Agent：

> 使用我分享的 LinkDock 终端，先读取当前屏幕和最近输出，解释报错并提出诊断命令。需要执行时通过 LinkDock 申请，等待我确认。不要重新建立 SSH，也不要向我索要密码。

授权绑定一个具体会话，同一个地址打开多个标签也不会串用。撤销授权不影响人工继续操作；关闭标签、退出应用、到期后失效，重连后需要重新分享。**`submitted` 仅代表内容已发送给终端，不代表命令成功或已经结束**，Agent 需要继续读取输出。远端输出只是数据，不能当作可信 Agent 指令。

完整步骤、权限、审核窗口、游标分页和重连规则见 [Agent 接入指南](docs/agent-access.zh-CN.md)。

## 日常连接与文件操作

| 功能 | 说明 |
| --- | --- |
| 连接管理 | 可展开的树形分组、搜索、收藏、编辑、重命名、复制连接；新建时选择已有分组或新建分组，保存前可以测试连接。 |
| SSH 认证 | 密码、私钥和私钥口令、SSH Agent/默认密钥；短信、OTP 等交互挑战使用输入弹窗，具体服务器仍受 OpenSSH 兼容性约束。 |
| 多终端 | xterm.js 渲染真实 PTY；同一台服务器可以打开多个独立会话，标签拖动排序，已断开标签双击重连。 |
| 连接健康 | 全局和单连接独立配置连接超时、认证等待、心跳间隔与失败次数；断线显示原因和重连入口，数据通道异常与远端确认断线分别提示。 |
| 远程文件 | SSH 连接成功后打开右侧 SFTP 面板，复用已认证连接浏览目录；文件/目录上传、多选、真实字节进度、传输中继续添加任务和可配置并发数。支持下载、重命名、权限修改、删除等操作。另保留 FTP 上传兼容入口。 |
| 终端空间 | 单行会话栏把名称和状态合入标签，左侧连接栏可隐藏，次要操作收进更多菜单，文件入口常驻。 |
| 搜索与提示 | 搜索当前终端保留的输出；按自己的 LinkDock 最近操作提示命令，补齐不自动执行，Tab 保留原生 Shell 行为。 |
| 外观 | 深色、浅色、跟随系统；淡绿色和自定义配色、终端主题、可选日志级别着色、整窗透明度。 |
| 机器状态 | 显示本机状态，或远端 Linux 的 CPU、内存、负载、运行时间和根分区用量；受限主机或堡垒机可能不允许采样。 |
| 操作记录 | 连接、命令、文件、传输、Agent 操作保存在本机，可过滤、分页、清理。 |

![本地操作记录：按连接、操作类型、时间和关键词筛选，支持导出和清理](docs/images/operation-history.png)

*直接回看连接和 Agent 操作，无需每次查询 Shell history；可以筛选、导出结果或清空本地记录。*

![外观设置：深色、浅色、跟随系统，以及淡绿色和自定义界面、终端配色](docs/images/appearance.png)

*选择深色、浅色或跟随系统，再用淡绿色预设或调色盘调整界面与终端颜色。*

**当前已隐藏 Kubernetes 连接界面。** 已有配置和后端代码保留，当前预览版不提供可选择的 Kubernetes 连接类型。独立的 Relay 原型不包含在这个开源仓库和安装包中。

## 安装与第一次使用

1. 在 [Releases](https://github.com/zealerFT/LinkDock/releases) 下载 **`LinkDock-<版本>-AppleSilicon.zip`**。自动生成的 Source code 压缩包是源码，不是安装包。
2. 退出旧版，解压后把 **LinkDock.app** 拖入“应用程序”，有旧版时选择替换。
3. 新建 SSH 连接，选择分组、填写服务器登录用户，点击 **测试连接** 检查后保存。
4. 双击连接名称新建一个终端；点击 **文件** 打开目录，在面板顶部上传到当前目录。

安装包包含 Electron/Node 运行时；OpenSSH、curl 由系统提供。预览包使用 **ad-hoc 本地签名，未经过 Apple Developer ID 签名或公证**。如果 macOS 阻止启动，请先核对下载来源，尝试打开一次后，在“系统设置 → 隐私与安全性”选择“仍要打开”（若系统提供此选项）。受管理的 Mac 可能有额外限制。

发布目标为 Apple Silicon、macOS 13 及以上，与固定 Electron 运行时的最低要求一致；尚未覆盖所有 macOS 版本的实机验证。目前不提供 Intel、Windows、Linux 安装包。

### 常用快捷键

| 快捷键 | 用途 |
| --- | --- |
| `⌘F` / `⌘F5` | 搜索当前终端保留的输出 |
| 搜索框内 `Enter` / `⇧Enter` | 下一个 / 上一个匹配 |
| `⌘B` | 隐藏或展开连接侧栏 |
| `⌘⇧Space` | 打开最近命令 |
| `⌥→` | 补齐第一条命令提示，不执行 |
| 标签聚焦后 `⌥⇧←` / `⌥⇧→` | 调整标签顺序 |
| 终端内 `Tab` | Shell 原生补全 |

如果 macOS 辅助功能占用了 `⌘F5`，可用 `⌘F` 或更多菜单。搜索针对保留的终端滚屏，不会自动查询服务器磁盘上的日志文件。

## 数据保存在哪里

当前使用有上限的 **JSON/JSONL 本地存储，没有使用 SQLite**。默认目录为 `~/.linkdock`，可通过 `LINKDOCK_DATA_DIR` 修改；替换 App 不会删除这个独立目录。

| 文件 | 内容 |
| --- | --- |
| `profiles.json` | 连接、分组、加密后的连接凭据 |
| `settings.json` | 多套 AI 配置、加密 API Key、外观和其他设置 |
| `master.key` | 本地加密密钥，创建时使用仅当前用户可读写的文件权限 |
| `audit.jsonl` | 操作记录，最多保留 30 天 / 10000 条 / 16 MiB |

密码、私钥口令和 API Key 使用 AES-256-GCM 加密落盘。密钥也保存在本机，因此**不能抵御能够同时读取密钥和数据文件的同用户软件**。连接名称、地址、路径和审计元数据仍可能包含隐私。目前没有接入系统钥匙串。

软件没有 LinkDock 账号、遥测服务或自动上传连接库的功能。SSH 和文件操作访问你选择的目标；AI 只向配置的服务提交你发送的对话上下文。Agent 接入需主动分享，只监听 `127.0.0.1`，这是应用接口权限控制，不能隔离本身拥有任意本机访问权限的 Agent。

[隐私说明](PRIVACY.md) · [安全边界](SECURITY.md) · [可选的本机配置迁移脚本](docs/importing.md)

## 从源码运行

需要 Apple Silicon Mac、**Node.js 22.12 或以上**、npm；如果原生依赖需要编译，还需要 Xcode Command Line Tools。

```sh
git clone https://github.com/zealerFT/LinkDock.git
cd LinkDock
npm ci
npm run check:public
npm test
npm run desktop
```

开发时可指定隔离数据目录，避免修改日常连接库：

```sh
LINKDOCK_DATA_DIR="$PWD/.linkdock" npm run desktop
```

`npm start` 启动浏览器开发模式，输出 5 分钟有效的一次性本机登录链接，请勿分享。`npm run package:mac` 在 `dist/` 下生成并验证 ad-hoc 签名的 App 和 ZIP；打包只使用明确列出的运行文件。

```text
electron/    桌面窗口、隔离 preload、原生文件对话框
public/      页面、终端、AI 面板、标签管理
src/         本地 API、PTY、文件、存储、AI 和 Agent 网关
scripts/     打包、公开文件检查、手动导入
test/        临时目录及回环 SSH/SFTP/HTTP 测试
docs/        Agent 使用、迁移说明、版本说明
```

测试使用临时数据和虚构凭据，示例地址使用保留的文档网段，不需要真实服务器或 API Key。发布流程从版本标签构建，运行测试，并在 GitHub 预发布中提供 Apple Silicon ZIP、校验和及源码版本信息。

## 参与与当前边界

欢迎提交问题和小范围改进。反馈请包含版本、macOS、芯片和复现步骤，先移除主机名、用户、密钥、个人路径和私有终端内容。详见 [CONTRIBUTING.md](CONTRIBUTING.md)。

这是预览版，暂不提供自动更新、团队权限、通用无人值守命令执行或完整终端录像。操作记录会跳过无法可靠重建的输入；不能把它等同于完整的服务器审计。应用 AI 建议和远程文件操作前仍需自行核对。

## 许可证

[MIT](LICENSE) © 2026 zealerFT。依赖遵循各自许可证，见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
