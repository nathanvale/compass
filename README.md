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

> [!NOTE]
> Live Portal commands and `portal.json` apply to non-challenged Compass Education Portals. If your school Portal is protected by Cloudflare anti-bot mitigation (`cf-mitigated: challenge`), `compass` refuses live requests with `DOMAIN_COMPASS_PORTAL_CHALLENGED` rather than looping on valid cookies. See [ADR 0001](docs/adr/0001-mail-ingestion.md) for the Mail-primary and offline Capture direction.

Create a private configuration directory outside this repository with mode `0700` and a `portal.json` file with mode `0600`. Use `$COMPASS_CONFIG_DIR` to point to a custom absolute folder, or use `$XDG_CONFIG_HOME/nathanvale.com/compass` (default `~/.config/nathanvale.com/compass`).

```sh
mkdir -m 0700 -p ~/.config/nathanvale.com/compass
chmod 0700 ~/.config/nathanvale.com/compass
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
chmod 0600 ~/.config/nathanvale.com/compass/portal.json ~/.config/nathanvale.com/compass/1password.json
```

## Commands

Run commands from the repository root with `bun run start -- <command>`. Every command supports human output by default and structured output with `--json`. Run `bun run start -- --help` for grouped command help, `bun run start -- <route> --help` (for example `session`, `feed`, `alert`, or `attachment`) for scoped help, and `bun run start -- --discover-command <identity>` for full input schemas and stations.

Read-only commands write zero files to disk and acquire zero state locks:

- `bun run start -- status` reports that the command-line tool runs.
- `bun run start -- mail status` checks local Mail config (`mail.json`) and read-only Mail source readiness without requiring `portal.json` or mutating the mailbox.
- `bun run start -- mail dead-letter --out-dir <dir>` lists sanitized Dead letter entries from the local Ingestion archive without mutating disk.
- `bun run start -- capture stubs --out-dir <dir>` lists open Portal stubs (or all stubs with `--all`) from the local Ingestion archive without mutating disk or requiring `portal.json` or `mail.json`.
- `bun run start -- pending` lists unfinished changing operations recorded in local state.
- `bun run start -- session status` checks local Portal configuration and Keychain Session validity without printing secrets.
- `bun run start -- feed list` lists recent Feed items (default `--limit 10`, plus optional `--since <iso>` and `--until <iso>` for a half-open `[since, until)` Window). Default human output prints titles, timestamps, text excerpts, and attachment counts; pass `--json` for raw HTML, priority, read state, and versioned `compass:v1:` Source locators.
- `bun run start -- alert list` lists active Portal Alerts.

Changing commands record operations through the kernel state add-on:

- `bun run start -- session import --file <path>` reads a Session cookie from a local file and stores it in macOS Keychain.
- `bun run start -- session refresh` reads the stored Session cookie from 1Password in Touch ID mode, verifies it against the Portal, and stores it in macOS Keychain. Update the 1Password field first if the Portal cookie has expired. (Live No-touch mode awaits `ProgramRequest.env` in `agent-cli-kernel`.)
- `bun run start -- attachment download` downloads one Attachment atomically and idempotently by `--attachment-id`, validated `--path` under `/Services/FileDownload/`, and `--out-dir`.
- `bun run start -- feed download` downloads all Attachments for matched Feed items (default `--limit 10`, plus optional `--since <iso>` and `--until <iso>`) sequentially into `<out-dir>/<feedItemId>/<attachmentId>-<safe-name>`, skipping files already present and reporting any partial failures.
- `bun run start -- feed export` pages a `[effectiveSince, until)` Window (with `--lookback-days` 0 to 30, default 7), archives linked Attachments into `--out-dir`, and atomically writes an `agent-wiki-core` `BatchV1` JSON file to `--batch-out` for either `--record <id>` or `--party <pk1_...>` (with optional `--store-epoch`), omitting `text` and using `opaqueCode` Source locators.
- `bun run start -- mail export` reads a `[effectiveSince, until)` Window from the configured Mail source, applies Mail policy, archives Mail items, Mail attachments (via Claim Check), Portal stubs, and Dead letters into `--out-dir`, merges resolved Portal stubs (`channel: "mail"`), and atomically writes an `agent-wiki-core` `BatchV1` JSON file to `--batch-out` last for either `--record <id>` or `--party <pk1_...>` (with optional `--store-epoch`).
- `bun run start -- capture add --file <path>` verifies a locally saved `.pdf`, `.docx`, `.png`, `.jpg`, `.jpeg`, `.txt`, or `.md` document (up to 50 MiB, refusing `.har`/`.html`/`.mhtml`/`.webarchive` and disguised text) and stages it into `--out-dir` in publish-last order to resolve `--stub-id <id>` or record a standalone Captured item (`--title <title> --occurred <iso>`) without writing a `BatchV1` file.
- `bun run start -- capture export` exports standalone Captured items staged under `--out-dir` in `[effectiveSince, until)` and atomically writes a `source: "compass-capture"` `agent-wiki-core` `BatchV1` JSON file to `--batch-out` for either `--record <id>` or `--party <pk1_...>` (with optional `--store-epoch`).

## Public boundary

Keep your real Portal origin, Credential map, and Session cookies outside this repository. Use `https://example-vic.compass.education` and synthetic data for all tests, fixtures, and examples.

## Repository layout

These files define the application, its vocabulary, and its agent setup:

- `src/cli.ts` wires runtime dependencies and calls `buildCli` and `runProcess`.
- `src/commands.ts` registers all 16 commands, declares `installedAddons`, and builds the contract with `contractFor`.
- `src/commands/cli-help.ts` builds grouped `--help` metadata and curated `agentStart` commands.
- `GLOSSARY.md` defines the canonical domain terms enforced by `bun run check:names`.
- `CODING_STANDARDS.md` holds the repository coding standards and gate rules.
- `docs/agents/` configures the GitHub issue tracker, triage labels, and domain documentation rules.

## Kernel boundary

`package.json` pins `agent-cli-kernel` to one commit. Do not edit files under `node_modules/agent-cli-kernel`. Change kernel behaviour in the kernel repository, then update the pin here.
