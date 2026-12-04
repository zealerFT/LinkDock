# Privacy and local data

LinkDock does not operate an account, analytics or connection-library upload
service. Network traffic is necessary for the connections and AI endpoints you
choose. This document describes the shipped implementation, not a guarantee
about third-party servers or models.

## Stored on your Mac

By default, application data lives in `~/.linkdock`, or the directory specified by
`LINKDOCK_DATA_DIR`. It is outside the app bundle and is not deleted when you
replace LinkDock.app.

- `profiles.json`: names, groups, hosts, usernames, key paths, connection options
  and encrypted connection secrets.
- `settings.json`: AI profiles and encrypted API keys, preferences, themes,
  assistant position, SSH policy and transfer settings.
- `master.key`: the local AES-256-GCM key, created with mode `0600`.
- `audit.jsonl`: bounded local operation history. It may contain command text,
  hostnames and paths, even after recognized secrets are redacted.

The data directory is created with mode `0700`; JSON files are written with
user-only permissions. The key is stored alongside the encrypted data, not in
macOS Keychain. Encryption at rest does not prevent access by software capable
of reading both files as your user. Keep the key and encrypted data together when
making a private backup; do not publish either.

Audit retention is bounded to 30 days, 10,000 entries and 16 MiB. History can be
filtered, paginated and cleared. Recent-command suggestions use those records,
not a copy of the system shell history. Clearing command history affects those
suggestions. Authentication input and ambiguous terminal editing are excluded
from command capture where recognized; the result is not a complete server audit.
Raw terminal output is kept in bounded session memory rather than recorded as a
full persistent transcript. Electron also maintains ordinary local web preferences
and caches in its user-data directory.

## AI requests

AI requests go to the endpoint and optional proxy in the selected AI configuration.
They can include your question, conversation history, selected text, and recent
terminal output when context attachment is enabled. Selection-based questions
use the selection instead of automatically adding the entire terminal context.
The built-in conversation is held in application memory rather than a persistent
chat archive.

Review selected logs and paths before sending. Arbitrary business secrets cannot
be reliably detected or removed. Model retention and processing policies depend
on your configured service. API keys authenticate that service; they are not sent
to a LinkDock cloud. The assistant does not automatically execute suggested commands.

## Agent sharing

Sharing is explicit and per terminal. The generated MCP configuration contains a
temporary bearer credential. It grants read access or read access plus individually
confirmed write requests. Tokens are kept in memory, expire, and can be revoked;
do not paste working configurations into a public repository or issue.

Agent tools can read the shared terminal's screen, output since sharing, existing
metrics and session audit. The gateway redacts recognized secrets and withholds
output during authentication, but is not a general business-data anonymizer.
The local MCP client determines whether what it reads is sent to a cloud model.
LinkDock cannot control that client's own data-retention policy.

## SSH, files and import

SSH and SFTP contact the selected host. The remote file panel reuses the active
authenticated SSH transport. FTP uses a separate compatibility upload path and
does not provide SSH's encryption. Machine metrics execute sampling commands;
some restricted servers may disallow them.

The optional import script reads local shell definitions, supported Xterminal
records and kubeconfig context metadata only when you explicitly run it. The
application and release workflow do not run the importer automatically. See
[importing](docs/importing.md) before using it.

## Public releases

The repository and app packages exclude personal connection libraries, encryption
keys, audit logs, terminal transcripts, local development notes and signing
material. Published examples use reserved addresses and synthetic credentials.
`npm run check:public` checks the tracked publication set for common leak patterns
and private/generated files. This is a useful check, not proof that every possible
secret has been identified. Review screenshots and exported diagnostics manually.

## 简体中文摘要

连接、配置和审计默认保存在 `~/.linkdock`，不随替换 App 删除；当前使用 JSON/JSONL，
不是 SQLite。密码、私钥口令和 API Key 加密保存，但密钥也在本机，不能抵御具有同用户
文件访问权限的软件。连接名称、主机、路径和操作记录仍可能是隐私。

AI 会把主动发送的问题、对话历史、选区或启用的终端上下文提交到你配置的服务。Agent
接入只分享指定会话，但 Agent 客户端可能把读到的内容交给它使用的模型。分享前请检查
输出，不要公开有效的 MCP 配置、一次性登录链接或数据目录。

开源仓库和安装包不包含个人连接库、凭据文件、审计或内部开发记录。测试使用虚构数据；
本机配置迁移脚本不会在启动、安装或发布时自动运行。
