# Optional local configuration migration

The normal way to add a connection is the connection editor. The legacy helper
`scripts/import-local-config.js` is an opt-in migration aid, not a background scanner
or a stable Xterminal export-format implementation.

It can extract SSH entries from supported local zsh definitions, recover supported
structured Xterminal IndexedDB records, and import kubeconfig context metadata.
Xterminal versions and encrypted formats vary; unsupported records may be skipped.
The current application hides Kubernetes profiles even if the importer creates them.

The helper can read recoverable credentials and re-encrypt them in LinkDock. It
does not copy kubeconfig token/certificate bodies into profiles. It may update
previously imported profiles and remove stale generated records when a more complete
matching identity is found. Back up your private data before using it.

For a first trial, use a separate data directory. The following commands are for
**zsh**; the password is read without echoing or placing it in shell history:

```zsh
read -rs 'LINKDOCK_IMPORT_PASSWORD?Fallback password for imported SSH entries: '
print
export LINKDOCK_IMPORT_PASSWORD
LINKDOCK_DATA_DIR="$PWD/.linkdock/import-preview" npm run import:local
unset LINKDOCK_IMPORT_PASSWORD
LINKDOCK_DATA_DIR="$PWD/.linkdock/import-preview" npm run desktop
```

The environment variable is required by this helper. It supplies a fallback for
supported shell-defined entries; recovered per-entry credentials take precedence.
An environment variable is not a secret store: processes running as your user may
be able to inspect it while the command runs. Do not put a real value in a command
example, `.env` file committed to Git, issue, screenshot or CI configuration.

Inspect the resulting connections before choosing to import into your everyday
data directory. Import is never run automatically by `npm ci`, startup, tests,
packaging or GitHub Actions.
