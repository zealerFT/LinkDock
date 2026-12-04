# Third-party software

LinkDock's own source is distributed under the MIT license. Dependencies retain
their respective licenses; LinkDock's license does not replace those terms.

| Component | Use | License |
| --- | --- | --- |
| Electron | macOS desktop runtime | MIT; Chromium, Node.js and other bundled components have additional notices |
| xterm.js and its addons | Interactive terminal, search, fitting and serialization | MIT |
| node-pty | Pseudoterminal process integration | MIT |
| Model Context Protocol TypeScript SDK | Local stdio MCP bridge | MIT |
| @electron/packager | Development and packaging | BSD-2-Clause |
| ssh2 | Isolated SSH/SFTP test fixtures | MIT |

The exact dependency versions and integrity hashes are in `package-lock.json`.
Installed packages include their upstream license files. The macOS distribution
also includes Electron's `Electron-LICENSE.txt` and `LICENSES.chromium.html` under
`LinkDock.app/Contents/Resources/licenses/`, plus production dependency notices
inside the app's resources. OpenSSH, curl and the local shell
are supplied by the operating system or the user; they are not vendored here.

The LinkDock icon is included in `assets/`. No user configuration, server
inventory, credentials or terminal transcripts are distributed with the app.
