# Contributing

Use an Apple Silicon Mac with Node.js 22.12 or later. Install with `npm ci`, then
run `npm test`. Start development with an isolated data directory:

```sh
LINKDOCK_DATA_DIR="$PWD/.linkdock" npm run desktop
```

Keep changes focused. For terminal input, authentication, file operations or Agent
access changes, add a meaningful regression check using temporary files and local
fixture servers. Tests must not depend on personal shell configuration, real hosts
or live model credentials. Use `example.test` or RFC 5737 addresses for examples.

Stage only the intended files, run `npm run check:public`, then review the diff.
Never add the application data directory, logs, credentials, generated MCP
configurations, production hostnames, private home paths or identifiable screenshots.
Use a public Git identity or GitHub no-reply email for commits.

Bug reports should include the LinkDock version, macOS version, chip, reproduction
steps and expected/observed behavior. Redact sensitive output. Security reports
follow [SECURITY.md](SECURITY.md).

Code contributions are made under the project's [MIT license](LICENSE). Keep
upstream dependency notices intact. See [publishing](docs/publishing.md) for the
release process.
