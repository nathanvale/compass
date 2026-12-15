# Repository glossary

This file owns this repository's domain words.
Follow [the glossary map](GLOSSARY-MAP.md) for context glossaries.
While designing, run `domain-modeling`: it finds the terms and records them here.

## Language

Add terms as `**Term**:` followed by their meaning.
Use `_Avoid_:` for words a name must refuse.

### Domain words

**Portal**:
A school's Compass Education website, identified by its HTTPS **Portal origin** in local configuration; see also **Session**, **Feed**, and **Alert**.
_Avoid_: Site, tenant, host

**Portal origin**:
The validated HTTPS origin (`https://<hostname>`) of one **Portal** in local configuration, with no path, query, fragment, or embedded credentials.
_Avoid_: Base URL, site URL

**Session**:
An active Compass Education login cookie kept in local secret storage for one **Portal**; see also **Refresh mode** and **Redacted session**.
_Avoid_: Token, auth, login state

**Redacted session**:
A safe wrapper around a **Session** cookie whose public representation always hides the underlying secret; see also **Session**.
_Avoid_: Raw cookie, secret string

**Credential label**:
A plain local name that stands in for a 1Password item reference so vault and item IDs never enter the repository; see also **Credential map**.
_Avoid_: Vault name, 1Password item ID, secret ref

**Credential map**:
A private local mapping outside the repository that resolves each **Credential label** to its 1Password item ID; see also **Credential label**.
_Avoid_: Secrets file, vault config

**Refresh mode**:
How `compass` renews a **Session** through 1Password: either **Touch ID mode** or **No-touch mode**.
_Avoid_: Auth mode, login method

**Touch ID mode**:
A kind of **Refresh mode** that renews a **Session** through the local 1Password desktop app with user-present approval.
_Avoid_: Interactive mode, desktop mode

**No-touch mode**:
A kind of **Refresh mode** that renews a **Session** unattended through a scoped 1Password service account without a Touch ID prompt.
_Avoid_: Headless mode, auto-login

**Feed**:
The chronological stream of notices on a **Portal**, made up of **Feed items**.
_Avoid_: Newsfeed, timeline, stream

**Feed item**:
A school or class notice published on a **Portal** **Feed**, which may carry **Attachments**; see also **Source locator**.
_Avoid_: Post, news item, notice

**Window**:
A half-open time span (`since` inclusive, `until` exclusive) over which **Feed items** are queried.
_Avoid_: Range, period, interval

**Alert**:
An actionable banner on a **Portal**, such as a payment reminder or an attendance note request; see also **Portal**.
_Avoid_: Warning, banner, notification

**Attachment**:
A downloadable document or image on a **Portal** linked to a **Feed item**, distinct from local files on disk; identified by its attachment ID and **Download path**; see also **Source locator** and **Archived attachment**.
_Avoid_: File, asset, media

**Archived attachment**:
A local copy of a **Portal** **Attachment** saved on disk under `<out-dir>/<feedItemId>/<attachmentId>-<safe-name>` by `compass feed download` or `compass feed export`, read offline without network calls; see also **Attachment** and **Source locator**.
_Avoid_: Cached copy, disk file

**Download path**:
A validated relative path under `/Services/FileDownload/` on a **Portal** that addresses one **Attachment**; see also **Attachment**.
_Avoid_: File path, URL, endpoint

**Source locator**:
A versioned, lasting identifier for one **Feed item** or **Attachment** built from the **Portal** item's own ID, never from a list position or local path, matching the `agent-wiki-core` source locator contract; see also **Feed item** and **Attachment**.
_Avoid_: Link, URL, pointer

**Ingestion batch**:
A closed `agent-wiki-core` `BatchV1` payload exported by `compass feed export` for a **Window** and target record or party, carrying **Feed item** and **Attachment** entries with `text` omitted and **Source locators**; see also **Lookback days** and **Store epoch**.
_Avoid_: Dump, export bundle

**Lookback days**:
The non-negative integer count of allowed-lateness days (0 to 30, default 7) subtracted from a **Window** start to derive the effective start of an **Ingestion batch** export.
_Avoid_: Grace period, lag days

**Store epoch**:
An optional non-negative integer generation counter stamped on an **Ingestion batch** to coordinate downstream ingestion stores.
_Avoid_: Sequence number, generation ID

**ISO timestamp**:
A validated ISO-8601 instant with an explicit timezone offset or `Z`, used for **Window** bounds and **Feed item** occurrence times.
_Avoid_: Date string, raw date

## Words that need a qualifier
