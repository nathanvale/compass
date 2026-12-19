# Portal Session Exchange and Batch Ingestion Verification Guide

> [!NOTE]
> **Cloudflare-challenged Portals:** This guide applies to non-challenged Compass Education Portals. If your school Portal returns `cf-mitigated: challenge`, `compass` refuses live Portal requests with `DOMAIN_COMPASS_PORTAL_CHALLENGED` and will not bypass anti-bot challenges; use read-only Mail ingestion with offline Capture fallback instead (see [ADR 0001](adr/0001-mail-ingestion.md)).

Use this checklist on a real macOS APFS machine to verify the end-to-end Version 2 flow that CI cannot exercise: root-owned custody, APFS read-only ACLs, `/usr/bin/security -i` macOS Keychain writes, `credentials exec`, live Compass Portal DOM/MFA/CAPTCHA behavior, and `wiki-personal` ingestion.

Replace every placeholder (`<owner>`, `<namespace>`, `<school-portal>`, `<portal-username>`, `<credential-rule>`, `<record-id>`, `<party-key>`, `<archive-dir>`, `<batch-json-path>`, `<cookie-file-path>`) with local values. Set `<namespace>` to a vendor domain you own (for example, `example.com`), or omit the `<namespace>/` segment to use the default `/usr/local/etc/compass/login.json` path. Never commit real school origins, personal names, or 1Password vault/item IDs to this repository.

## Prerequisites

- macOS on an APFS volume (Linux and non-APFS environments are out of scope for Version 2).
- `compass` installed with Bun `1.4.5` (matching `mise.toml` and `package.json`).
- All `bun run start -- ...` commands below run from the `nathanvale/compass` repository root.
- `portal.json` configured for `https://<school-portal>.compass.education` before running `compass session status`.
- `compass-login-helper` built from `nathanvale/compass-login-helper` (`bun build --target=bun --external=playwright-core`).
- `credentials` CLI configured with a rule named `<credential-rule>` that provides the Portal login password without leaking it into shell history or ambient environment files.
- `wiki-personal` CLI available for `ingestion-batch push`.

## 1. Install Root-Owned Helper, Pinned Chromium, and `login.json`

All helper binaries, the pinned Chromium executable, and `/usr/local/etc/<namespace>/compass/login.json` must sit under `root:wheel` directories that `<owner>` cannot write, rename, or replace.

By default, `compass-login-helper` reads `/usr/local/etc/compass/login.json`. For namespaced installs such as `/usr/local/etc/<namespace>/compass/login.json`, pin `export COMPASS_LOGIN_CONFIG_DIR="/usr/local/etc/<namespace>/compass"` directly inside the root-owned `0555 root:wheel` launcher script at `/usr/local/libexec/<namespace>/compass/compass-login-helper`. Pinning it in the launcher guarantees that both `--login` (under `credentials exec`) and `--reset-circuit` (run directly) use the exact same config path and prevents callers from overriding it. `compass-login-helper` still enforces full root custody (`0400 root:wheel`, `root:wheel` ancestor chain, single `user:<owner> allow read` APFS ACL) on any configured path and fails closed on empty or relative values.

1. Create the root-owned directories and install the bundled helper (`./dist/compass-login-helper.js`), `bunfig.toml`, launcher script, and pinned Chromium binary under `/usr/local/libexec/<namespace>/compass/`:

```sh
sudo install -d -o root -g wheel -m 0755 /usr/local/libexec/<namespace> /usr/local/libexec/<namespace>/compass /usr/local/etc/<namespace> /usr/local/etc/<namespace>/compass
sudo install -o root -g wheel -m 0444 ./dist/compass-login-helper.js /usr/local/libexec/<namespace>/compass/compass-login-helper.js
sudo install -o root -g wheel -m 0444 ./bunfig.toml /usr/local/libexec/<namespace>/compass/bunfig.toml
```

Create `/usr/local/libexec/<namespace>/compass/compass-login-helper` as a root-owned `0555 root:wheel` launcher script:

```sh
#!/bin/sh
set -eu
export COMPASS_LOGIN_CONFIG_DIR="/usr/local/etc/<namespace>/compass"
exec /usr/local/bin/bun --no-env-file --config="/usr/local/libexec/<namespace>/compass/bunfig.toml" "/usr/local/libexec/<namespace>/compass/compass-login-helper.js" "$@"
```

Lock the launcher script to `0555 root:wheel`:

```sh
sudo chown root:wheel /usr/local/libexec/<namespace>/compass/compass-login-helper
sudo chmod 0555 /usr/local/libexec/<namespace>/compass/compass-login-helper
```

Confirm `bunfig.toml` sets `env = false` so a working-directory `.env` or `bunfig.toml` file cannot poison the helper. Install the pinned Chromium binary under `/usr/local/libexec/<namespace>/compass/chromium/` owned by `root:wheel` with mode `0555` (non-writable by `<owner>`).

2. Create `/usr/local/etc/<namespace>/compass/login.json` (`<= 64 KiB`, regular file, never a symlink) matching `compass-login-helper`'s `RootLoginConfig` schema (pinned `chromiumExecutablePath`, state paths, selectors, and placeholder Portal origin):

```json
{
  "portalOrigin": "https://<school-portal>.compass.education",
  "loginPath": "/login.aspx",
  "username": "<portal-username>",
  "chromiumExecutablePath": "/usr/local/libexec/<namespace>/compass/chromium/chrome",
  "lockFilePath": "/Users/<owner>/.local/state/nathanvale.com/compass/helper.lock",
  "circuitBreakerPath": "/Users/<owner>/.local/state/nathanvale.com/compass/circuit.json",
  "timeoutMilliseconds": 30000,
  "selectors": {
    "usernameInput": "#username",
    "passwordInput": "#password",
    "submitButton": "#submit",
    "postLoginMarker": "#portal-home",
    "mfaMarker": "#mfa-challenge",
    "captchaMarker": "#captcha-challenge",
    "errorMarker": "#login-error"
  }
}
```

3. Lock `/usr/local/etc/<namespace>/compass/login.json` to `0400 root:wheel` and attach a single APFS read-only ACL for `<owner>` (zero write, delete, or chown permissions):

```sh
sudo chown root:wheel /usr/local/etc/<namespace>/compass/login.json
sudo chmod 0400 /usr/local/etc/<namespace>/compass/login.json
sudo chmod -N /usr/local/etc/<namespace>/compass/login.json
sudo chmod +a "user:<owner> allow read" /usr/local/etc/<namespace>/compass/login.json
```

4. Verify custody and ACLs before running the helper:

```sh
stat -f "%Sp %Su:%Sg %z %N" /usr/local /usr/local/etc /usr/local/etc/<namespace> /usr/local/etc/<namespace>/compass /usr/local/etc/<namespace>/compass/login.json /usr/local/libexec /usr/local/libexec/<namespace> /usr/local/libexec/<namespace>/compass /usr/local/libexec/<namespace>/compass/compass-login-helper /usr/local/libexec/<namespace>/compass/compass-login-helper.js /usr/local/libexec/<namespace>/compass/bunfig.toml /usr/local/libexec/<namespace>/compass/chromium /usr/local/libexec/<namespace>/compass/chromium/chrome
ls -le /usr/local/etc/<namespace>/compass/login.json
```

Expected: every ancestor directory is owned by `root:wheel` and non-writable by non-root; `/usr/local/etc/<namespace>/compass/login.json` is `-r-------- root:wheel` with exactly one ACL entry `0: user:<owner> allow read`; `/usr/local/libexec/<namespace>/compass/compass-login-helper` and `/usr/local/libexec/<namespace>/compass/chromium/chrome` are `-r-xr-xr-x root:wheel`; `/usr/local/libexec/<namespace>/compass/compass-login-helper.js` and `/usr/local/libexec/<namespace>/compass/bunfig.toml` are `-r--r--r-- root:wheel`.

## 2. Exchange Session via `credentials exec` and Verify Keychain Round-Trip

1. Run the helper through `credentials exec`:

```sh
credentials exec <credential-rule> -- /usr/local/libexec/<namespace>/compass/compass-login-helper --login
```

Expected:

- Exit code `0`.
- Zero bytes written to stdout.
- One non-secret JSON line written to stderr with `"outcome":"minted"` and zero secret bytes.
- macOS Keychain updated via `/usr/bin/security -i` (`service`: `compass.session`, `account`: `https://<school-portal>.compass.education`, value prefix `b64:`).

2. Confirm `compass` reads the minted Keychain Session and verifies it live against the Portal:

```sh
bun run start -- session status --json
```

Expected: `SUCCESS_UNCHANGED` reporting an active Session for `https://<school-portal>.compass.education`.

## 3. Verify Live Portal Reads and `BatchV1` Export

1. Confirm live Feed reads against the real Portal:

```sh
bun run start -- feed list --limit 5 --json
```

2. Export a bounded Window with archived Attachments and a closed `BatchV1` JSON document (outside `<archive-dir>`):

```sh
bun run start -- feed export \
  --since 2026-12-01T00:00:00Z \
  --until 2026-12-15T00:00:00Z \
  --record <record-id> \
  --lookback-days 7 \
  --out-dir <archive-dir> \
  --batch-out <batch-json-path> \
  --json
```

Use `--party <party-key>` (`pk1_<64-lowercase-hex-chars>`) instead of `--record <record-id>` when targeting a party key, and pass `--store-epoch <N>` if coordinating a downstream store epoch.

3. Confirm the output and idempotency:

- `<batch-json-path>` contains `version: 1`, `source: "compass"`, `window.from` shifted back by 7 days, `text` omitted on every item, and `opaqueCode` Source locators (`compass:feed/v1.b...` and `compass:attachment/v1.b...`).
- Attachments are archived under `<archive-dir>/<feedItemId>/<attachmentId>-<safe-name>`.
- Re-running the identical `feed export` command reports `already-present` for all archived Attachments and atomically replaces `<batch-json-path>` with no duplicate downloads.

## 4. Ingest the Exported `BatchV1` into `wiki-personal`

1. Push the exported batch into `wiki-personal`:

```sh
wiki-personal ingestion-batch push --batch <batch-json-path>
```

2. Re-run the same push command once to verify idempotent ingestion (zero duplicate entries created on replay).

## 5. Circuit-Breaker Recovery and Human Handoff Fallback

`compass-login-helper --login` uses distinct exit codes and stderr JSON `code` fields:

| Exit code | Helper outcomes | Meaning |
| --- | --- | --- |
| `0` | `minted` | Session cookie minted and written to macOS Keychain. |
| `2` | usage | Unsupported flag or argument passed. |
| `3` | `config-refused`, `credentials-unavailable`, `lock-held`, `circuit-open` | Local custody, credentials, lock, or 1-failure circuit breaker refused the run (`DOMAIN_COMPASS_LOGIN_CIRCUIT_OPEN` when open). |
| `4` | `mfa-wall`, `captcha-wall`, `selector-drift`, `unexpected-origin`, `credentials-rejected` | Portal login requires human action or selector update (`DOMAIN_COMPASS_LOGIN_HANDOFF`). |
| `75` | `tls-error`, `timeout` | Transient network, TLS, or timeout failure. |

### Resetting an Open Circuit Breaker

A failed login trips the helper-owned 1-failure circuit breaker (`circuit-open`, exit `3`, `DOMAIN_COMPASS_LOGIN_CIRCUIT_OPEN`). Corrupt or unreadable breaker JSON also fails closed as open.

1. Inspect the stderr JSON line from the earlier failure and resolve the root cause (expired password, Portal outage, MFA/CAPTCHA prompt, or selector drift).
2. Reset the circuit breaker manually as a human operator:

```sh
/usr/local/libexec/<namespace>/compass/compass-login-helper --reset-circuit
```

3. Retry step 2 (`credentials exec <credential-rule> -- /usr/local/libexec/<namespace>/compass/compass-login-helper --login`).

### Human Handoff Fallback (MFA or CAPTCHA)

Automated MFA and CAPTCHA solving is out of scope. When the helper exits `4` with `mfa-wall` or `captcha-wall` (`DOMAIN_COMPASS_LOGIN_HANDOFF`):

1. Sign in to `https://<school-portal>.compass.education` in a local browser and complete the MFA or CAPTCHA challenge.
2. Write the session cookie string to a `0600` temporary file `<cookie-file-path>`.
3. Import the Session cookie into macOS Keychain and delete the temporary file immediately:

```sh
chmod 0600 <cookie-file-path>
bun run start -- session import --file <cookie-file-path> --json
rm -f <cookie-file-path>
bun run start -- session status --json
```

4. Resume `compass feed export` and `wiki-personal ingestion-batch push`.
