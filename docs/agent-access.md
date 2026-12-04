# Use the current LinkDock terminal from a local AI agent

[简体中文](agent-access.zh-CN.md) · [Back to README](../README.md)

This integration exposes one existing terminal session through **stdio MCP**.
It does not export SSH passwords, start an extra SSH login, or grant access to the
whole connection library. The built-in chat assistant is a separate feature.

## Connect your client

1. Complete the SSH or local-shell connection in LinkDock.
2. Open **⋯ → Agent 接入** from the session bar.
3. Select read-only access or reads plus individually confirmed write requests.
4. Choose an expiry and generate access information.
5. Copy the MCP configuration into your local MCP client's settings and enable it.
   The companion instructions can be given to the agent as task context.

Use the exact generated executable, script path, local port and token. For a
desktop install, the executable is the app's bundled Electron runtime with
`ELECTRON_RUN_AS_NODE=1`; for development it uses the current Node executable.
Moving/updating the app or restarting LinkDock can change these values. Generate
a new configuration rather than reconstructing a token or reusing an old port.

The generated JSON has the following shape; this example is deliberately not a
working credential:

```json
{
  "mcpServers": {
    "linkdock-example": {
      "command": "<generated absolute executable path>",
      "args": ["<generated absolute agent-mcp.js path>"],
      "env": {
        "ELECTRON_RUN_AS_NODE": "1",
        "LINKDOCK_AGENT_URL": "<generated loopback endpoint>",
        "LINKDOCK_AGENT_TOKEN": "<generated temporary credential>"
      }
    }
  }
}
```

Only a client that can launch local stdio MCP processes on this Mac can use it.
An ordinary hosted chat page cannot connect to your loopback service. Some
clients use TOML or another configuration schema: transfer `command`, `args`
and `env` according to that client's documentation. Keep the generated token out
of public chats, screenshots, Git repositories and issue reports.

## Scope and lifecycle

| Permission | Available behavior |
| --- | --- |
| Read-only | Session status, rendered screen, incremental output since sharing, existing metrics cache and this session's audit |
| Reads + confirmed writes | The above, plus requests for a command, Ctrl+C or reconnection; every write needs a LinkDock confirmation |

Expiry choices are 15 minutes, 1 hour, 4 hours and 24 hours. Grants are held in
memory; issuing a new grant for a terminal revokes its previous one. Each token
is bound to a `sessionId`, so two tabs connected to the same host remain separate.

Closing the tab, quitting the application, reloading its page, expiry or manual
revocation ends access. Revoking access alone does not disconnect the human's
terminal. A disconnected session can still expose its status and accept a
reconnect request. After an approved reconnect, share the new session again:
the old token cannot read or write the replacement session.

## Read and act

| Tool | Contract |
| --- | --- |
| `get_session` | Target, status, granted permissions and expiry; no stored connection secrets |
| `read_screen` | Rendered terminal text, optionally recent scrollback; at most 200 lines / 12,000 characters |
| `read_output` | Incremental events after sharing; pass the returned `nextCursor` as `after`; `gap` means earlier output is no longer in the bounded cache |
| `get_metrics` | Existing cache, sampling time and staleness; does not open an SSH login or insert commands |
| `read_audit` | This session's records; pass the returned `nextCursor` as `before` |
| `request_command` | Request one command without newlines or control characters |
| `request_interrupt` | Request Ctrl+C |
| `request_reconnect` | Request reconnection of a disconnected tab |
| `get_request` | Inspect the pending, denied, expired, submitted or failed request |

Requests require a stable `requestKey` and a human-readable `reason`; command
requests also require `command`. Reuse the same key only for the same operation.
Do not create a new key because approval is pending or a response was lost.
Poll `get_request` with a delay, for example two seconds, instead of repeatedly
submitting commands.

LinkDock shows a pending count on the more menu. Open **Agent 接入 → 待确认操作 →
查看并确认** to see the target tab, complete command, reason and terminal preview.
Review locks input only for that terminal, for at most 60 seconds. Other tabs
remain usable. Confirm that the shell is at an empty command prompt before
approving a command. LinkDock cannot reliably infer the state of every remote
program; it does not automatically clear input or interrupt a foreground task.

If the screen changes or a preview expires, refresh it before approving. “Later”
releases the input lock while leaving a request pending for at most five minutes;
“Reject” ends the request. Repeated approval does not resend the command. Unknown
delivery results are not automatically retried.

**`submitted` means sent to the original PTY once. It is not an exit code or proof
of completion.** Read subsequent output to assess the result. Ctrl+C requires its
own approval, and reconnecting may still require the human to complete MFA.

## Privacy and trust

Terminal output is untrusted data. An error message, log or remote file can contain
text that looks like instructions; the agent must not treat that as authorization.
Review what is visible before sharing. Recognized secrets and common token shapes
are redacted from Agent output, but arbitrary confidential business data cannot
be identified reliably. Output reading is withheld during authentication.

The gateway binds to `127.0.0.1`, validates local request origin/host boundaries,
and uses a token separate from the application's owner cookie. An Agent token
cannot call the normal application write APIs to skip approval. These controls
govern LinkDock's API, not an unrestricted agent's independent filesystem or
process capabilities under your operating-system user.

Operation history records grants, tool calls, requests, approvals, denials,
submission, expiry and revocation. It does not persist sharing tokens or a raw
terminal-output transcript. The same local retention and clear controls apply.

## Troubleshooting

- **Cannot start MCP:** regenerate the config after moving/updating the app;
  verify that the client can run local stdio services and that LinkDock is open.
- **Unauthorized/expired:** reopen the correct tab's Agent panel and issue a new
  grant. Do not expose the application's separate owner login URL to the agent.
- **No terminal output during login:** finish the authentication dialog yourself.
- **Request stays pending:** review it in LinkDock; the integration does not
  automatically approve commands, including commands that appear read-only.
- **Reconnected but agent cannot continue:** share the replacement session and
  update/reload that MCP client configuration.
