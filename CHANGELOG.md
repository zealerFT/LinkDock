# Changelog

## 0.1.1 — Runtime license packaging

- Include Electron and Chromium license notices inside the installed app and as
  release attachments; verify their bytes against the pinned runtime before release.
- Add the missing companion notices to the 0.1.0 release and link to this corrected
  package. Existing source tags remain unchanged.

## 0.1.0 — First public preview

- SSH and local PTY terminals with independent, draggable session tabs, grouped
  connections, connection tests, MFA prompts and configurable keepalives.
- Single-row session bar, terminal search, recent-command suggestions and
  customizable appearance, including mint colors and transparency.
- Remote SFTP browsing and file operations, queued uploads with percentage
  progress, and local operation history.
- Streaming AI assistant with multiple provider configurations, selection-to-AI
  actions and per-profile local proxies.
- Per-terminal stdio MCP sharing with read-only or individually confirmed writes,
  expiring/revocable grants and session-scoped audit.
- Kubernetes UI temporarily hidden; stored configuration and backend retained.
- Sanitized public source, MIT license, English/Chinese documentation, public-file
  checks and reproducible Apple Silicon preview packaging.

This is the first open-source snapshot. It does not import earlier private
development history or include the separate Relay prototype.
