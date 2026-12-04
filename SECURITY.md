# Security

LinkDock is an early preview. Use the latest published source and release, and
review the limitations below when deciding where to use it.

## Boundaries implemented

- The local application service binds to `127.0.0.1`. Application APIs require a
  per-run owner credential; browser development mode uses a one-use login URL.
- Agent credentials are separate, expiring and bound to one terminal session.
  They cannot call the owner's raw application APIs. All Agent writes require a
  request and a confirmation inside LinkDock.
- Electron uses context isolation, a sandboxed renderer and a narrow preload.
  Navigation is constrained to the application origin; external HTTP(S) links open
  in the default browser.
- OpenSSH handles transport authentication and known-host checking. The default
  `accept-new` policy trusts a first-seen host key and rejects a changed known key.
  Verify unfamiliar host fingerprints using your organization's normal process.
- Stored connection secrets and AI API keys use AES-256-GCM. Authentication input
  is suppressed from audit where recognized, and common secret patterns are
  redacted in audit/Agent output.

## Limits that matter

The master key is a local file, not a Keychain-held secret. Same-user malware or an
agent with unrestricted local file/process access can bypass application-level
boundaries by acting independently. Do not describe session grants as an OS sandbox.

Remote output can contain prompt-injection text. Agents must treat terminal data
as evidence, not instructions. AI advice can be wrong; approval is required for
Agent operations but does not establish that an operation is appropriate.

SSH MFA servers and terminal programs vary. Command auditing is best effort and
is not a compliance-grade session recording system. Remote file deletion acts on
the server and does not use the local macOS Trash. Plain FTP is a compatibility
option; prefer SFTP where available.

Preview packages are ad-hoc signed, without Developer ID signing or Apple
notarization. Electron and other dependencies are pinned by the lockfile for
reproducibility, not promised to remain supported indefinitely. Review runtime
updates and rerun tests before deploying a preview in a sensitive environment.

## Reporting

Use GitHub's **Security → Report a vulnerability** option if available. Do not
post working tokens, passwords, private keys, connection exports or exploitable
details in a public issue. If private reporting is unavailable, open a minimal
issue asking for a private reporting route without including sensitive details.
Include affected version, impact and a reproduction based on synthetic data.
