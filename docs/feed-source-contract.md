# `gog` Read-Only Gmail and Attachment Adapter Contract

- **Issue:** #22 (`Verify gog read-only Gmail and attachment adapter contract`)
- **Date:** 2026-12-16
- **Primary sources:**
  - `gog` CLI `v0.48.1 (44364d31 2026-11-16T05:55:59Z)`: `--help`, `GOG_HELP=agent gog --help`, `gog schema --json`, and live read-only probes (`--readonly --gmail-no-send --no-input`)
  - Installed `agent-cli-kernel` (`354bd5a5f17012d2c4b634548092c5e8b8a9887c`): `node_modules/agent-cli-kernel/kernel/src/kernel/capabilities.ts`, `node_modules/agent-cli-kernel/kernel/src/addons/programs/index.ts`, and `node_modules/agent-cli-kernel/kernel/src/addons/programs/GLOSSARY.md`
  - Repo code: `src/session-adapter.ts`, `src/commands.ts`, `src/attachment-adapter.ts`, `package.json`

All examples use synthetic identifiers (`user@example.com`, `msg_01`, `thr_01`, `att_01`) and placeholder paths (`<HOME>`, `<staging-dir>`).

## 1. Version, Safety Flags, and Read-Only Gmail Surface

`gog --version` prints `v0.48.1 (44364d31 2026-11-16T05:55:59Z)`. `gog schema --json` (`schema_version: 1`) and `GOG_HELP=agent gog --help` expose the machine contract: `--json` (`-j`), `--plain` (`-p`), `--no-input`, `--results-only`, `--select`/`--fields`, `--wrap-untrusted`, `--home` (`GOG_HOME`), `--account` (`-a`), and `--client`.

### Safety flags and enforcement layers (experimentally verified)

| Flag | Env var | Verified behavior | Layer (exit) |
| --- | --- | --- | --- |
| `--enable-commands=<list>` | `GOG_ENABLE_COMMANDS` | Dot-path prefixes (`gmail.messages` also permits `gmail.messages.modify`) | Pre-auth dispatch (`2`) |
| `--enable-commands-exact=<list>` | `GOG_ENABLE_COMMANDS_EXACT` | Exact leaf dot paths; parent does not unlock children (verified: `gmail` blocks `gmail search`) | Pre-auth dispatch (`2`) |
| `--disable-commands=<list>` | `GOG_DISABLE_COMMANDS` | Comma-separated disabled command dot paths | Pre-auth dispatch (`2`) |
| `--gmail-no-send` | `GOG_GMAIL_NO_SEND=1` | Blocks `gmail send` before OAuth lookup | Pre-auth dispatch (`2`) |
| `--readonly` | `GOG_READONLY=1` | Blocks mutating HTTP requests (`request blocked by --readonly: POST /gmail/v1/users/me/...`) | Post-auth HTTP transport (`2`) |
| `--no-input` | None (`GOG_NO_INPUT=1` leaves `safety.no_input: false`) | Disables interactive prompts; must be passed as a CLI flag | Runtime |

Combine `--readonly --gmail-no-send --no-input --enable-commands-exact <single.leaf>` for defense in depth across command dispatch and HTTP transport. Allowlists also gate `gog schema`, so include `schema` when inspecting schema under `--enable-commands*`.

### Read-only Gmail subcommands

| Command path | Aliases | Purpose and key flags |
| --- | --- | --- |
| `gmail.search` | `find`, `query`, `ls`, `list` | Search threads (`--max`, `--page`, `--all`, `--ids-only`, `--count`, `--fail-empty`, `--oldest`, `--timezone`, `--local`, `--from-contact`) |
| `gmail.messages.search` | parent: `message`, `msg`, `msgs`; leaf: `find`, `query`, `ls`, `list` | Search messages (`--max`, `--page`, `--all`, `--ids-only`, `--count`, `--fail-empty`, `--timezone`, `--local`, `--include-body`, `--body-format`, `--full`, `--include-attachments`, `--include-recipients`, `--headers`, `--sanitize-content`, `--use-indexed-attachment-ids`) |
| `gmail.get` | `info`, `show` | Fetch one message (`--format=full\|metadata\|raw`, `--headers`, `--sanitize-content`, `--use-indexed-attachment-ids`) |
| `gmail.raw` | none | Lossless Gmail API `Users.Messages.Get` JSON (`--format=full\|metadata\|minimal\|raw`, `--pretty`) |
| `gmail.attachment` | none | Download one attachment (`--out`/`--output`, `--name`, `--inline`, `--inline-max-bytes` default `3145728`, `--use-indexed-attachment-ids`) |
| `gmail.thread.get` | parent: `threads`, `read`; leaf: `info`, `show` | Fetch thread with messages (`--full`, `--sanitize-content`, `--download`, `--out-dir`, `--use-indexed-attachment-ids`) |
| `gmail.thread.attachments` | leaf: `files` | List or `--download` all attachments in a thread (`--out-dir`) |
| `gmail.history` | none | Incremental history from `--since` (`--max` default `100`, `--page`, `--all`, `--fail-empty`) |
| `gmail.url`, `gmail.labels.list` | `label` | Print web URLs for thread IDs; list mailbox labels |

## 2. Read-Only Invocation and JSON Contracts

### Exact `--enable-commands-exact` leaf names

Verified live: `gmail.search`, `gmail.messages.search`, `gmail.get`, `gmail.raw`, `gmail.attachment`, `gmail.thread.get`, `gmail.thread.attachments`. Always allowlist one exact leaf per invocation so prefixes like `gmail.messages` or `gmail.thread` cannot unlock `modify`.

### Thread search vs. message search and pagination

- **`gmail search` (threads):** returns `{ count, has_more, nextPageToken, threads: [{ id, date, internalDateIso, from, subject, labels, messageCount }] }`. With `--ids-only --count`, items shrink to `{ id }` and envelope adds `totalMatches` or `totalMatchesAtLeast` (e.g., `500`).
- **`gmail messages search` (messages):** returns `{ count, has_more, nextPageToken, messages: [{ id, threadId, date, internalDateIso, from, subject, labels }] }`:
  - `--ids-only`: returns `{ id, threadId }` per item in one `messages.list` API call (supports up to `--max 500`).
  - Pagination: verified `--max 1` followed by `--page <nextPageToken>` advances cleanly to the next distinct message ID.
  - `--timezone UTC`: formats both `date` (`2026-12-16 08:00`) and `internalDateIso` (`2026-12-16T08:00:00Z`); omitting it uses `GOG_TIMEZONE`, config, or local offset.
  - Optional hydration: `--include-recipients` (`to`, `cc`, `bcc`), `--include-body`, `--include-attachments` (`[{ filename, size, sizeHuman, mimeType, attachmentId }]`), and `--headers "Message-ID,Date,In-Reply-To,References"` (Go canonical keys, so `Message-ID` becomes `Message-Id`; absent headers are `""`).
  - Empty results: exit `0` with `{ "count": 0, "has_more": false, "messages": [], "nextPageToken": "" }`. With `--fail-empty`, exits `3` while **still** printing that same JSON to stdout (empty stderr).

### Message fetch (`gmail get` vs. flags vs. `gmail raw`)

- **Default `gmail get <id> --format=full --json` (use for ingestion):**
  - Top-level keys: `{ attachments, body, headers, message }`.
  - `headers` always has 10 snake_case keys (`bcc`, `cc`, `date`, `from`, `in_reply_to`, `message_id`, `references`, `reply_to`, `subject`, `to`; `""` if absent).
  - `message` is the raw Gmail API `Message`: `id`, `threadId`, `historyId` (string), `internalDate` (**13-digit epoch-ms string**, e.g. `"1765872000000"`), `labelIds`, `sizeEstimate`, `snippet`, and full recursive `payload` (`mimeType`, `headers: [{ name, value }]`, `body: { data?, size?, attachmentId? }`, nested `parts[]` with `partId`, `filename`, `mimeType`, `headers`, `body`).
  - **Inline MIME finding:** Probed on a `multipart/related` message with inline `image/jpeg` and `image/png` parts (`Content-Disposition: inline`, `Content-ID`). `gog` **included both inline images** in top-level `attachments[]` without exposing `Content-Disposition`, `Content-ID`, or `partId`. Adapters must traverse `message.payload.parts` recursively to distinguish `Content-Disposition: attachment` from inline images.
- **`--sanitize-content` (do not use for raw ingestion):** collapses top-level to `{ message }` only, **omits `message.payload` and `message.historyId`**, changes `message.internalDate` from string to **JSON number**, omits empty headers, and strips HTML and HTTP(S) URLs from `body`.
- **`--format=metadata --headers <list>`:** omits `attachments` and `body`; `message.payload` holds only `mimeType` and requested `headers`.
- **`--format=raw`:** omits `attachments`, `body`, and `message.payload`; returns base64url RFC822 in `message.raw` and empty strings in top-level `headers`.
- **`--wrap-untrusted` (do not use for structured parsing):** adds `externalContent: { source: "google_api", untrusted: true, wrapped: true }` and wraps text fields in `<<<EXTERNAL_UNTRUSTED_CONTENT id="<hex>">>> ... <<<END_EXTERNAL_UNTRUSTED_CONTENT id="<hex>">>>`.
- **`gmail raw <id> --format=full --json`:** emits the raw Gmail API `Message` directly at top level without `gog` wrapper keys.
- **`gmail thread get <id>` / `gmail thread attachments <id>`:** return `{ downloaded, thread: { historyId, id, messages } }` and `{ threadId, attachments: [{ messageId, filename, size, sizeHuman, mimeType, attachmentId }] }`.
- **`--use-indexed-attachment-ids` / `GOG_GMAIL_USE_INDEXED_ATTACHMENT_IDS` footgun:** drops `attachmentId` from `attachments[]` and emits 0-based `attachmentIndex` instead. Scrub this env var so opaque `attachmentId` tokens remain deterministic.

### Attachment download (`gmail attachment`)

```sh
gog --readonly --gmail-no-send --no-input --enable-commands-exact gmail.attachment \
  --client <client> --account user@example.com \
  gmail attachment msg_01 att_01 --out <staging-dir>/att_01.pdf --json
```

- **Stdout JSON:** `{ "bytes": 123456, "cached": false, "path": "<staging-dir>/att_01.pdf" }`.
- **Verified in a throwaway temp dir (deleted after probe):** `--out <file>` auto-creates missing parent directories and overwrites cleanly (`cached: false`); `--out <dir> --name custom.pdf` writes `<dir>/custom.pdf`; downloaded PDF size matched metadata `size`, started with `%PDF-1.4` (`255044462d312e34`), and matched SHA-256 of base64-decoded `--inline` `contentBase64`.
- **`--inline` fallback:** when size exceeds `--inline-max-bytes` (default `3145728`), writes to `--out` only and adds `"reason": "attachment size ... exceeds inline size limit ...; content written to path only"`.
- Always use `--out <staging-path>` (never `--inline`) so binary bytes never pass through `agent-cli-kernel`'s UTF-8 `stdout` capture.

## 3. Exit Codes and Error Output Shapes

### Exit codes (`gog schema --json`)

| Code | `error.class` | Meaning |
| --- | --- | --- |
| `0` | `ok` | Success |
| `1` | `error` | Generic error (also missing file-keyring password and HTTP 400 invalid attachment token) |
| `2` | `usage` | Bad flags, missing `--account`, blocked by `--enable-commands*`, `--gmail-no-send`, or `--readonly` |
| `3` | `empty_results` | No matches when `--fail-empty` is set |
| `4` | `auth_required` | Unauthenticated account (no stored token/service account) |
| `5` | `not_found` | Google API 404 (e.g., nonexistent `messageId`) |
| `6` / `7` / `8` | `permission_denied` / `rate_limited` / `retryable` | Insufficient scope / quota rate limit / transient retryable error |
| `10` / `11` / `130` | `config` / `orphaned` / `cancelled` | Missing OAuth client credentials or config / orphaned / `SIGINT` |

### Dual-stream `--json` errors and verified traps

In `--json` mode, errors write **both** a single-line JSON envelope to **stdout** (`{"error":{"class":"...","code":N,"message":"..."}}`, HTML-escaping `<`, `>`, `&`) and plain text to **stderr**.

Verified failure cases and traps:

- Disabled command (`--enable-commands*`), `--gmail-no-send`, `--readonly` HTTP block, missing `--account`, unknown flag -> exit `2`, `class: "usage"`.
- Unauthenticated `--account` -> exit `4`, `class: "auth_required"`.
- Unknown `--client` or missing `credentials*.json` -> exit `10`, `class: "config"`.
- Nonexistent `messageId` (`gmail get`) -> exit `5`, `class: "not_found"`; invalid `attachmentId` (`gmail attachment`) -> exit `1`, `class: "error"` (`400 invalidArgument`).
- **Trap 1 (file keyring):** `GOG_KEYRING_BACKEND=file` without `GOG_KEYRING_PASSWORD` under `--no-input` and closed stdin exits **`1` (`error`), not `4`**, with `no TTY available for keyring file backend password prompt; set GOG_KEYRING_PASSWORD`.
- **Trap 2 (`auth doctor`):** `gog auth doctor --check --json --no-input` exits **`0` even when `"status": "error"`** (observed for missing `credentials.default` and missing `keyring.password`). Always parse `.status` and `.checks[]`.

## 4. Headless Environment and `agent-cli-kernel` `programs` Capability

### Headless LaunchAgent / cron environment for `gog`

- **Path resolution:** Without `GOG_HOME` or `--home`, macOS `gog` uses `<HOME>/Library/Application Support/gogcli/`. With `GOG_HOME`/`--home`, it uses `<GOG_HOME>/config/config.json`, `<GOG_HOME>/data/credentials-<client>.json`, and `<GOG_HOME>/data/keyring/`. Verified with `env -i`: omitting `GOG_HOME` silently redirects to `Application Support` and triggers exit `10` for clients stored under `GOG_HOME`.
- **Keyring:** Default `auto` on macOS uses the macOS Keychain (`application trust enabled (developer-id signed)`), working in a user Aqua LaunchAgent with `HOME`, `PATH`, and `GOG_HOME` (or `--home`). File-keyring or non-Aqua services require `GOG_KEYRING_BACKEND=file`, `GOG_KEYRING_PASSWORD`, `HOME`, and `GOG_HOME`/`--home`.

### Installed `agent-cli-kernel` `programs` contract (`354bd5a5`)

Direct inspection of `node_modules/agent-cli-kernel/kernel/src/kernel/capabilities.ts:38-59` and `node_modules/agent-cli-kernel/kernel/src/addons/programs/index.ts:46-561`:

- **`ProgramRequest` already supports `environment`, `workingFolder`, `uid`, `gid`, `input`, `stdio`, `timeoutMilliseconds`, `outputLimitBytes`, and `shutdownMilliseconds`.**
- The refusal in `src/session-adapter.ts:162` (`"No-touch mode requires ProgramRequest.env support in agent-cli-kernel."`) is outdated; the supported property names are `environment` (not `env`) and `workingFolder` (not `cwd`).
- **Replacement semantics (`addons/programs/index.ts:502-504`):** omitting `environment` inherits `process.env`; passing `environment` **replaces** `Bun.spawn`'s `env` completely (no merge). Entries must be own enumerable string properties on a plain object, no `=` or NUL in keys, no NUL in values, max `131_071` UTF-8 bytes/entry, max `524_288` UTF-8 bytes total (including 9 bytes overhead/entry).
- **Paths and stdio:** `executable` and `workingFolder` must be absolute `ParsedPath` strings (`contract.boundary.path(...)`); default `stdio: "buffered"` closes stdin (`"ignore"`) and caps `stdout` and `stderr` independently at `outputLimitBytes`, decoded via `TextDecoder` (UTF-8 text only).
- **Process groups:** `detached: true`; timeout sends `SIGTERM` to `-pid`, waits `shutdownMilliseconds`, then `SIGKILL` (200 ms observation). Always gate on `result.terminationConfirmed && !result.outputTruncated` plus `programDetails(result)` (`!timedOut && !stdoutTruncated && !stderrTruncated`).

## 5. Implications for Ticket #24

1. **Canonical invocations:** Always pass `--readonly --gmail-no-send --no-input --json --account <acct>` (plus optional `--client` and `--home`) and a single leaf `--enable-commands-exact`:
   - Search: `gmail.messages.search` with `--ids-only --max <N> [--page <token>]` (or `--timezone UTC` if hydrating metadata).
   - Fetch: `gmail.get` with `--format=full` (no `--sanitize-content`, no `--wrap-untrusted`), traversing `message.payload.parts` recursively for `Content-Disposition` and `Content-ID`.
   - Attachment: `gmail.attachment` with `--out <stagingPath>`, then fsync and atomically `linkSync`/`unlinkSync` into the archive folder (matching `src/attachment-adapter.ts`), cleaning up `<stagingPath>` in `finally`.
2. **Curated `ProgramRequest.environment`:** Forward only defined allowlisted keys (`HOME`, `PATH`, `GOG_HOME`, `XDG_CONFIG_HOME`, `XDG_DATA_HOME`, `XDG_STATE_HOME`, `XDG_CACHE_HOME`, `GOG_KEYRING_BACKEND`, `GOG_KEYRING_PASSWORD`, `SSL_CERT_FILE`, `HTTPS_PROXY`, `HTTP_PROXY`, `NO_PROXY`, `TZ`), set `GOG_READONLY: "1"` and `GOG_GMAIL_NO_SEND: "1"`, and omit `GOG_GMAIL_USE_INDEXED_ATTACHMENT_IDS`, `GOG_ACCESS_TOKEN`, and `GOG_ACCOUNT`.
3. **Budgets:** `gmail messages search --ids-only`: 30 s / 1 MiB; `gmail get --format=full`: 30 s / 16 MiB (probed raw HTML messages easily exceed 64 KiB); `gmail attachment --out`: 60 s / 64 KiB stdout (plus a 50 MiB file-size cap before commit); `shutdownMilliseconds: 1_000`.
4. **Error mapping:** Parse stdout JSON `error` first (fallback to stderr): exit `4` or exit `1` matching `GOG_KEYRING_PASSWORD`/`keyring` -> auth/keyring unavailable; exit `10` -> config/credentials missing; exit `5` -> not found; exit `7`/`8` -> retryable; exit `2` -> adapter/guard refusal (do not retry); `auth doctor` -> check `.status === "ok"`, never exit code alone.
5. **Recommended Contract Test fixtures (stubbed `ProgramsCapability`, synthetic data only):**
   - Paginated `gmail messages search --ids-only` (2 pages + empty page `{ count: 0, has_more: false, messages: [], nextPageToken: "" }`).
   - Recursive `gmail get --format=full` (`multipart/mixed` -> `multipart/related` -> `multipart/alternative` + inline `image/png` with `Content-ID` + `application/pdf` attachment `att_01` + string `internalDate`).
   - `gmail attachment --out` writing `%PDF-1.4` to staging path (success, idempotent `already-present` replay, oversize refusal, staging cleanup on failure).
   - Dual-stream error envelopes for exit `2` (`usage`/`--readonly`), `4` (`auth_required`), `5` (`not_found`), `7` (`rate_limited`), `8` (`retryable`), `10` (`config`), and `1` (missing `GOG_KEYRING_PASSWORD` and `400 invalidArgument`).
   - `ProgramRequest` invariants: single-leaf `--enable-commands-exact`, `--readonly`, `--gmail-no-send`, `--no-input`, `--json`, `GOG_HOME` forwarding, `GOG_GMAIL_USE_INDEXED_ATTACHMENT_IDS` omitted, and fail-closed on `outputTruncated`, `timedOut`, or `!terminationConfirmed`.
