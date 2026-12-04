# Publishing a LinkDock preview

The public repository is `zealerFT/LinkDock`, default branch `main`, MIT licensed.
Release packages are built from a version tag on GitHub Actions. No production
connections, model credentials or signing secrets are needed.

1. Update `package.json` and its lockfile to the intended version, update
   `CHANGELOG.md`, and write `docs/releases/v<version>.md`.
2. On an Apple Silicon Mac, install with `npm ci`, run `npm test`, build with
   `npm run package:mac`, then run `node scripts/verify-package.js`.
3. Stage the reviewed public file set. Run `npm run check:public`, an independent
   secret scanner and `git diff --cached --check`. Review screenshots separately.
4. Commit with a public identity/GitHub no-reply email and push `main`.
5. Create an annotated `v<version>` tag on that commit and push it. Do not move an
   already published tag; fix a published release in a new version.
6. The workflow checks the tag/version and arm64 runner, runs public-file checks
   and tests, packages/verifies the app, then creates a GitHub prerelease containing
   `LinkDock-<version>-AppleSilicon.zip`, `SHA256SUMS.txt` and `build-info.json`.
7. Verify the successful workflow, release assets and source revision before
   sharing a direct asset link. A GitHub source archive is not an installer.

The app is ad-hoc signed, not Developer ID signed or notarized. Do not describe a
preview as Apple-approved. The package script uses a runtime allowlist and excludes
development notes and user-data filenames. Keep all private data outside that
file set, even when Git ignores it. Never reuse an old local ZIP as a new release
without rebuilding and inspecting it.

The first public snapshot intentionally excludes the separate Relay prototype and
private development history. Future work should use this public checkout as its
publication source; copy only reviewed changes from any older local work folder.
