# Repository glossary

This file owns this repository's domain words.
Follow [the glossary map](GLOSSARY-MAP.md) for context glossaries.
While designing, run `domain-modeling`: it finds the terms and records them here.

## Language

Add terms as `**Term**:` followed by their meaning.
Use `_Avoid_:` for words a name must refuse.

### Domain words

**Portal**:
A **School**'s Compass Education website, identified by its HTTPS **Portal origin** in local configuration; see also **School**, **Portal challenge**, **Session**, **Feed**, and **Alert**.
_Avoid_: Site, tenant, host

**Portal challenge**:
An anti-bot challenge returned by a **Portal**'s edge protection that blocks automated requests regardless of **Session** validity; see also **Portal**, **Session**, **Mail source**, and **Capture**.
_Avoid_: Bot wall, CAPTCHA error; expired session (when describing a Portal challenge)

**School**:
An individual educational institution configured as a tenant scope for Compass **Portal** or **Mail** ingestion; see also **Portal**, **Mail config**, and **Mail item**.
_Avoid_: Tenant, organisation, campus

**Portal origin**:
The validated HTTPS origin (`https://<hostname>`) of one **Portal** in local configuration, with no path, query, fragment, or embedded credentials.
_Avoid_: Base URL, site URL

**Session**:
An active Compass Education login cookie kept in local secret storage for one **Portal**; see also **Refresh mode** and **Redacted session**.
_Avoid_: auth, login state; Token (for a Portal session cookie)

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
_Avoid_: Newsfeed, timeline; stream (for a Portal feed)

**Feed item**:
A school or class notice published on a **Portal** **Feed**, which may carry **Attachments**; see also **Source locator**.
_Avoid_: Post, news item; notice (for a Portal feed item)

**Window**:
A half-open time span (`since` inclusive, `until` exclusive) over which **Feed items**, **Mail items**, or **Captured items** are queried or exported; see also **ISO timestamp** and **Ingestion batch**.
_Avoid_: Range, period, interval

**Alert**:
An actionable banner on a **Portal**, such as a payment reminder or an attendance note request; see also **Portal**.
_Avoid_: Warning, banner, notification

**Attachment**:
A downloadable document or image on a **Portal** linked to a **Feed item**, distinct from local files on disk and from a **Mail attachment**; identified by its attachment ID and **Download path**; see also **Source locator**, **Archived attachment**, and **Mail attachment**.
_Avoid_: asset, media; File (for a Portal attachment)

**Archived attachment**:
A local copy of a **Portal** **Attachment** saved on disk in the **Ingestion archive** and read offline without network calls; see also **Attachment**, **Ingestion archive**, and **Source locator**.
_Avoid_: Cached copy, disk file

**Download path**:
A validated relative path under `/Services/FileDownload/` on a **Portal** that addresses one **Attachment**; see also **Attachment**.
_Avoid_: File path, URL, endpoint

**Source locator**:
A versioned, lasting identifier for one **Feed item**, **Attachment**, **Mail item**, **Mail attachment**, or **Captured item**, built from its stable source identity or **Content fingerprint** rather than a list position or local path; see also **Feed item**, **Attachment**, **Mail item**, **Mail attachment**, **Captured item**, and **Content fingerprint**.
_Avoid_: URL; Link, pointer (for a Source locator)

**Ingestion batch**:
A closed batch payload exported for a **Window** and target record or party, carrying **Feed item**, **Attachment**, **Mail item**, **Mail attachment**, or **Captured item** entries with **Source locators**; see also **Window**, **Lookback days**, **Store epoch**, and **Ingestion archive**.
_Avoid_: Dump, export bundle

**Lookback days**:
The non-negative integer count of allowed-lateness days (0 to 30, default 7) subtracted from a **Window** start to derive the effective start of an **Ingestion batch** export.
_Avoid_: Grace period, lag days

**Store epoch**:
An optional non-negative integer generation counter stamped on an **Ingestion batch** to coordinate downstream ingestion stores.
_Avoid_: Sequence number, generation ID

**ISO timestamp**:
A validated ISO-8601 instant with an explicit timezone offset or `Z`, used for **Window** bounds and **Feed item**, **Mail item**, and **Captured item** occurrence times; see also **Window**.
_Avoid_: Date string, raw date

**Mail address**:
A validated email address identifying a mailbox account, sender, or recipient in **Mail config** or a **Mail item**; see also **Mail config** and **Mail item**.
_Avoid_: Email string, address string, handle

**Mail source**:
A read-only mailbox provider that supplies school emails and their **Mail attachments** for a **Window** without mutating the mailbox; see also **Mail config**, **Mail item**, **Mail attachment**, and **Portal challenge**.
_Avoid_: Mail client, mail fetcher, inbox reader

**Mail config**:
Private local configuration defining the active **Mail source** and authorized **School** scopes, independent of **Portal** configuration and holding no credentials; see also **Mail source**, **School**, and **Mail address**.
_Avoid_: Mail settings, inbox config, email preferences

**Mail item**:
An ingested school email accepted for a configured **School**, which may carry **Mail attachments** or point to a **Portal stub**; see also **School**, **Mail source**, **Mail address**, **Mail attachment**, **Portal stub**, **Source locator**, and **Ingestion batch**.
_Avoid_: Email, mail notice

**Mail attachment**:
A downloadable document or image attached to a **Mail item** or linked as a portal download from a **Mail item**, distinct from a **Portal** **Attachment**; see also **Mail item**, **Attachment**, **Portal stub**, and **Source locator**.
_Avoid_: Email file, mail asset, media

**Capture**:
A human-attended offline workflow for staging a portal-only document saved from a local browser into the **Ingestion archive**; see also **Captured item**, **Portal stub**, **Portal challenge**, and **Ingestion archive**.
_Avoid_: Scrape, browser dump, manual import

**Captured item**:
A document staged through **Capture**, either resolving a **Portal stub** or standing alone with its own **Content fingerprint** and **Source locator**; see also **Capture**, **Portal stub**, **Content fingerprint**, **Source locator**, and **Ingestion batch**.
_Avoid_: Captured file, uploaded document, manual item

**Portal stub**:
A placeholder record for a **Portal**-only notice or download referenced by a **Mail item** that awaits resolution through **Capture**; see also **Mail item**, **Mail attachment**, **Capture**, **Captured item**, and **Ingestion archive**.
_Avoid_: Hollow notice, stub link, pending item

**Dead letter**:
A quarantined, redacted record of a single **Mail item** or message that failed policy or ingestion checks while healthy items continue processing; see also **Mail item** and **Ingestion archive**.
_Avoid_: Poison message, failed email, error record

**Ingestion archive**:
The durable local store holding immutable blobs, **Archive snapshots**, **Archived attachments**, **Portal stubs**, and **Dead letters** for offline resolution; see also **Archive snapshot**, **Archived attachment**, **Content fingerprint**, **Portal stub**, **Dead letter**, **Capture**, and **Ingestion batch**.
_Avoid_: Local cache, dump folder, archive dir

**Archive snapshot**:
An immutable metadata record in the **Ingestion archive** linking a **Source locator** to its stored **Content fingerprint** and occurrence metadata; see also **Ingestion archive**, **Content fingerprint**, and **Source locator**.
_Avoid_: Manifest, index entry, cache record

**Content fingerprint**:
A cryptographic digest of an immutable payload's bytes used to deduplicate blobs and derive content-addressed **Source locators** in the **Ingestion archive**; see also **Ingestion archive**, **Archive snapshot**, **Captured item**, and **Source locator**.
_Avoid_: Checksum, file hash, digest

**Direct sender check**:
Topmost `Authentication-Results` DKIM verification required before a direct-domain **Mail item** is accepted, producing a `DIRECT_SENDER_UNAUTHENTICATED` **Dead letter** on failure; see also **Mail item**, **Mail config**, and **Dead letter**.
_Avoid_: From trust, sender bypass

**Drop reason**:
A structured code explaining why a mail message was excluded from **Mail item** ingestion, counted in export summaries without listing personal senders; see also **Mail item** and **Look-alike sender**.
_Avoid_: Skip code, filter reason

**Look-alike sender**:
A dropped mail sender whose domain closely resembles a configured direct **School** domain without matching it or its subdomains; reported with the sender domain, resembled domain, and message locator or ID, never the subject or body; see also **Mail config**, **Mail item**, and **Drop reason**.
_Avoid_: Near-match alert, spoofed warning

## Words that need a qualifier

_Qualify_: Item, Pending

<!-- BEGIN:agent-repo-template-glossary -->

## Template words

Bootstrap wrote these words, and the Template upgrade rewrites them; a check refuses a hand edit inside this Marked block. Write this repository's own words above it.

**ADR**:
An architecture decision record under `docs/adr/` capturing a hard-to-reverse
design decision and its trade-offs.

<!-- END:agent-repo-template-glossary -->
