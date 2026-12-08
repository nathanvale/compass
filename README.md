# compass

`compass` is a Bun command-line tool built on `agent-cli-kernel` for reading Compass Education portals.

It keeps all personal school origins, 1Password item references, and active session cookies on your machine. No personal school data belongs in this public repository.

## Requirements

- Bun `1.4.5` (pinned in `package.json`)
- macOS Keychain (`/usr/bin/security`) for local Session storage
- Optional 1Password CLI (`op`) for Touch ID Session refresh

## Install and verify

Run these commands from the repository root to install dependencies, inspect available commands, and run the full check gate.

```sh
bun install --frozen-lockfile
bun run start -- --help
bun run start -- status
bun run check
```

## Configure your local Portal

Create a private configuration directory outside this repository with mode `0700` and a `portal.json` file with mode `0600`. Use `$COMPASS_CONFIG_DIR` to point to a custom absolute folder, or use `$XDG_CONFIG_HOME/compass` (default `~/.config/compass`).

```sh
mkdir -m 0700 -p ~/.config/compass
```

Write `portal.json` for browser cookie import only:

```json
{
	"kind": "browser-cookie-only",
	"portalOrigin": "https://example-vic.compass.education"
}
```

Or write `portal.json` with 1Password Touch ID refresh:

```json
{
	"kind": "one-password",
	"portalOrigin": "https://example-vic.compass.education",
	"credentialLabel": "school-parent",
	"refreshMode": "touch-id"
}
```

When you use `one-password`, add `1password.json` (mode `0600`) in the same folder to map each Credential label to a full `op://` field reference:

```json
{
	"school-parent": "op://fixture-vault/fixture-item/cookie"
}
```

Lock down both files (omit `1password.json` for `browser-cookie-only`):

```sh
chmod 0600 ~/.config/compass/portal.json ~/.config/compass/1password.json
```

## Commands

Every command supports human output by default and structured output with `--json`.

Read-only commands write zero files to disk and acquire zero state locks:

- `compass status` reports that the command-line tool runs.
- `compass pending` lists unfinished changing operations recorded in local state.
- `compass session status` checks local Portal configuration and Keychain Session validity without printing secrets.
- `compass feed list` lists recent Feed items with plain text, raw HTML, priority, read state, and versioned `compass:v1:` Source locators. Supports `--limit <n>`, `--since <iso>`, and `--until <iso>` (half-open `[since, until)` Window).
- `compass alert list` lists active Portal Alerts.

Changing commands record operations through the kernel state add-on:

- `compass session import` reads a Session cookie from standard input and stores it in macOS Keychain.
- `compass session refresh` renews a Session through 1Password Touch ID mode and stores it in macOS Keychain. (Live No-touch mode awaits `ProgramRequest.env` in `agent-cli-kernel`.)
- `compass attachment download` downloads one Attachment atomically and idempotently by `--attachment-id`, validated `--path` under `/Services/FileDownload/`, and `--out-dir`.
- `compass feed download` downloads all Attachments for matched Feed items sequentially into `<out-dir>/<feedItemId>/<attachmentId>-<safe-name>`, skipping files already present and reporting any partial failures.

## Public boundary

Keep your real Portal origin, Credential map, and Session cookies outside this repository. Use `https://example-vic.compass.education` and synthetic data for all tests, fixtures, and examples.

## Repository layout

These files define the application, its vocabulary, and its agent setup:

- `src/cli.ts` wires commands, runtime dependencies, and kernel add-ons into `contractFor` and `runProcess`.
- `src/commands.ts` registers all 9 commands.
- `GLOSSARY.md` defines the canonical domain terms enforced by `bun run check:names`.
- `CODING_STANDARDS.md` holds the repository coding standards and gate rules.
- `docs/agents/` configures the GitHub issue tracker, triage labels, and domain documentation rules.

## Kernel boundary

`package.json` pins `agent-cli-kernel` to one commit. Do not edit files under `node_modules/agent-cli-kernel`. Change kernel behaviour in the kernel repository, then update the pin here.
