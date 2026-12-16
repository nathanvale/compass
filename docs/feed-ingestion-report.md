# Compass and School Email Corpus Profile

Empirical profile of one year of Compass Education and direct school email traffic (2025-12 through 2026-12), gathered via read-only Gmail API inspection (`gog gmail search` and `gog gmail get`) to resolve research ticket #21 and inform Tickets #23, #24, and #26. All school names, domains, personal names, email addresses, message/thread IDs, and live tokens are replaced with structural placeholders (`<school-name>`, `<school-domain>`, `<school>.compass.education`, `<user-email>`, `<staff>@<school-domain>`).

## Corpus Scope

Collected on 2026-12-16 over a rolling 1-year window (`newer_than:1y`) with `--readonly --enable-commands gmail.search,gmail.get --gmail-no-send --json --no-input`:

| Query scope | Threads | Messages | `has:attachment` | Full MIME inspected |
| --- | ---: | ---: | ---: | ---: |
| `from:compass@compass.email newer_than:1y` | 94 | 100 | 13 | 94 / 94 (100%) |
| `from:<school-domain> newer_than:1y` | 67 | 97 | 43 | 65 / 67 (97.0%) |
| `<school-keyword> -from:compass@compass.email -from:<school-domain>` | 41 | n/a | n/a | Domain/header scan |
| `compass.education -from:compass@compass.email -from:<school-domain>` | 5 | n/a | n/a | Domain/header scan |

Thread overlap between `compass@compass.email` and `<school-domain>` is **0**. Two `<school-domain>` threads returned `404 notFound` on `gmail get <threadId>` because the original starter message ID is no longer addressable under the thread ID.

## 1. Sender Patterns, Multi-School Scoping, and Authentication

### 1.1 Compass (`from:compass@compass.email`, 94/94)

A single parent mailbox received Compass email from **three distinct Compass schools**, cleanly separated by the custom `X-CompassSchoolId` header (present on **94/94, 100%**):

| `From` display-name pattern | `<school-a>` | `<school-b>` | `<school-c>` | Threads | Messages | Role |
| --- | ---: | ---: | ---: | ---: | ---: | --- |
| `<staff-name> <compass@compass.email>` | 9 | 49 | 6 | 64 | 64 | Staff full-body HTML notices |
| `<school-name> <compass@compass.email>` | 16 | 0 | 0 | 16 | 16 | Portal `News: <topic>` stubs |
| `Compass <compass@compass.email>` | 13 | 1 | 0 | 14 | 20 | Platform auth/security/onboarding alerts |
| **Total** | **38** | **50** | **6** | **94** | **100** | |

- **`X-CompassSchoolId` (94/94):** Lowercase dot-delimited school FQDN (`<slug>.<state>.edu.au`, 3 dots across all 3 schools). Portal hostnames use hyphenated subdomains (`<slug>-<state>.compass.education`), so `X-CompassSchoolId` does not equal the Portal subdomain; it equals the school domain and matches the `schoolId` query parameter in `AccessNewsItem.aspx` verbatim (16/16).
- **Two outbound Compass MTAs in 2026:**
  - **Compass direct Australian relays (81/94):** `Message-ID` on `me1-mail01..07.in.jdlf.com.au` (75) or `d1-mail01..02.me1.cenw.net.au` (6); single DKIM `d=compass.email s=d1-mail01`.
  - **Mailgun EU relay (13/94, 2026-07 through 2026-10 on `<school-a>` and `<school-b>` staff notices):** `Message-ID` on `compass.email`; dual DKIM `d=compass.email s=pdk1` and `d=eu.mailgun.org s=krs2`; headers `X-Mailgun-Sid` (13), `X-Mailgun-Sending-Ip` (13), `X-Feedback-Id` (13), `X-Mailgun-Batch-Id` (8).
- **Authentication and forwarding:** **94/94** passed `spf=pass dkim=pass dmarc=pass` (`p=QUARANTINE`). Mailbox forwarding (`X-Forwarded-For`, `X-Forwarded-To`, `Return-Path: <forwarded-mailbox>@gmail.com`) occurred on 82/94 messages (12/94 direct with `Return-Path: compass@compass.email`); DKIM (`d=compass.email`) and ARC (`arc=pass`) survived forwarding intact on all 82 messages.
- **Other Compass headers:** `List-Unsubscribe` absent (94/94); `Feedback-ID` present (94/94, 2 segments ending in `:Compass`); `Reply-To` always present (`<staff>@<gov-education-domain>`: 53, `compass@compass.education`: 20, `noreply@compass.education`: 8, `<staff>@<school-domain>`: 8, `noreply@jdlf.com.au`: 3, `compass@jdlf.com.au`: 2).

### 1.2 Direct School Domain (`from:<school-domain>`, 65/67) and Third-Party Mailers

| Pipeline | Threads | `From` roles | DKIM | `Return-Path` | Gmail `Authentication-Results` | `List-Unsubscribe` |
| --- | ---: | --- | --- | --- | --- | --- |
| **M365 + Barracuda ESS** (`X-BESS-*`, `X-MS-Exchange-*`) | 54 | `<staff>@` (34), `<reception>@` (12), `<finance>@` (5), `<office>@` (3) | `d=<school-domain> s=selector1` | `<school-domain>` (27), `gmail.com` (27 fwd) | `spf=pass dkim=permerror dmarc=pass` (`p=NONE`) on **54/54** | Absent (54) |
| **Mailchimp** (`X-MC-User`, `X-Campaign`, `X-Mailer: MailChimp`) | 8 | `<principal>@` (7), `<marketing>@` (1) | `d=mailchimpapp.net s=k3` | `*.mcsv/rsgsv/mcdlv.net` | `spf=pass dkim=pass dmarc=fail` (`p=NONE`) on **8/8** | Present (8) |
| **User-initiated starter** | 3 | `<user-email>` (school replied later) | None | None (2), `<user-domain>` (1) | None (3/3) | Absent (3) |

- **Critical auth gotcha:** M365+Barracuda fails DKIM with `dkim=permerror (no key for signature)` on 54/54 messages (passing SPF/ARC/DMARC), while Mailchimp newsletters keep `From: <role>@<school-domain>` and fail DMARC (`dmarc=fail`) on 8/8 messages because `d=mailchimpapp.net` and `*.rsgsv.net` are unaligned. Requiring `dkim=pass && dmarc=pass` would drop **100%** of direct school mail.
- **No external newsletter senders outside `<school-domain>`:** The out-of-band scans found zero Sway, Canva, Campaign Monitor, Schoolzine, iNewsletter, Smore, Constant Contact, or Operoo emails (only an OSHC/childcare provider, 3 threads, and event ticketing, 2 threads).

## 2. MIME Multipart Structures and `Content-Disposition`

### 2.1 Compass Emails (`94/94`)

Compass emails are **100% HTML-only** (`text/plain` present on **0/94**):

- `text/html` (bare non-multipart): **81/94 (86.2%)**
- `multipart/related[text/html, image/png(disp=none, cid, attId)]`: **8/94 (8.5%)** (JDLF direct)
- `multipart/alternative[multipart/related[text/html(cid), image/png(disp=none, cid, attId)]]`: **5/94 (5.3%)** (Mailgun EU)

Attachment findings on `compass@compass.email`:

- **Real MIME document attachments:** **0 / 94 (0%)**.
- **Gmail `has:attachment` false positives:** **13 / 13 (100%)** matched only a single unnamed `image/png` (`Content-Disposition` absent, `Content-ID` present, `12,952` or `13,366` bytes).
- **Portal attachment links (`EmailAttachmentHandler`):** **12 / 94 messages** embedded **19 file links** (`5` on `<school-a>`, `14` on `<school-b>`) matching `https://<school>.compass.education/Services/FileDownload/EmailAttachmentHandler?file=<uuid>&fileName=<name>` (`.pdf`: 14, `<no-ext>`: 2, `.docx`: 1, `.doc`: 1, `.png`: 1; all 19 `file` params are UUIDs). **18 of 19** links were in messages where Gmail reported `has:attachment = false`.

### 2.2 Direct School Emails (`65/67`)

All 65/65 include `text/plain` (64 also include `text/html`). Top-level MIME types: `multipart/related` (25), `multipart/alternative` (20, including all 8 Mailchimp newsletters), `multipart/mixed` (19), `text/plain` (1).

| Sender role | Real `attachment` | Inline image only | No non-text parts | Total |
| --- | ---: | ---: | ---: | ---: |
| `<staff>@<school-domain>` | 8 | 22 | 4 | 34 |
| `<reception>@<school-domain>` | 4 | 1 | 7 | 12 |
| `<principal>@<school-domain>` (Mailchimp) | 0 | 0 | 7 | 7 |
| `<finance>@<school-domain>` | 4 | 1 | 0 | 5 |
| `<office>@<school-domain>` | 2 | 1 | 0 | 3 |
| `<user-initiated>` starter | 1 | 0 | 2 | 3 |
| `<marketing>@<school-domain>` (Mailchimp) | 0 | 0 | 1 | 1 |
| **Total** | **19** | **25** | **21** | **65** |

- **Real attachments (`Content-Disposition: attachment`, no `Content-ID`):** **55 parts across 19 messages** (`16 .pdf` in 13 msgs, `3 .docx` in 2 msgs, `31 .heic` in 3 msgs, `5 .jpeg` in 2 msgs); size **75.9 KiB to 6.15 MiB** (median **2.17 MiB**).
- **Inline decorative images (`Content-Disposition: inline` + `Content-ID`):** **62 parts across 38 messages** (`56 .png`, `6 .jpg`; 3 carried `image/jpeg` with `.png` filename); size **1.3 KiB to 182.9 KiB** (median **38.8 KiB**).
- **Gmail `has:attachment` false-positive rate:** On `<school-domain>`, **25 / 43 (58.1%)** `has:attachment` matches carried only inline signature images; only **18 / 43 (41.9%)** carried real attachments (13 alongside inline images, 5 alone).

## 3. Stable Identifiers and Compass Portal Linkage

| Field | Compass (`94/94`) | `<school-domain>` (`65/65`) | Design note |
| --- | --- | --- | --- |
| Gmail `id` / `threadId` | 16-char hex; 4/94 multi-msg threads (all 4 are subject-grouped system alerts) | 16-char hex; 22/67 multi-msg threads (16x 2, 4x 3, 2x 4 msgs) | Mailbox-local; thread IDs cannot address individual messages in replies |
| RFC 5322 `Message-ID` | Present 94/94 (`in.jdlf.com.au`: 75, `compass.email`: 13, `me1.cenw.net.au`: 6) | Present 65/65 (`ausp282.prod.outlook.com`: 54, Mailchimp: 8, Gmail/other: 3) | Globally unique and portable across mailboxes and `.eml` exports |
| `internalDate` / `Date` | `Date` uses local AEST/AEDT (`+1100`: 56, `+1000`: 38) | M365 + Mailchimp `Date` uses `+0000` (62/62) | Normalize to validated **ISO timestamps**; prefer `Date`, fallback to `internalDate` |
| `In-Reply-To` / `References` | Absent 94/94 (one-way notices) | Absent on 65/65 starters; replies live in the 22 multi-message threads | Fetch per-message inside threads rather than thread starters only |

**Compass Portal linkage embedded in email:**

1. **`X-CompassSchoolId` header (94/94):** Exact school identifier (`<school-domain>`).
2. **`News:` Portal permalink (16/16 `News:` emails):** Anchor `"View news item"` points to:

   ```text
   https://<school>.compass.education/Communicate/News/AccessNewsItem.aspx?accessToken=<alnum-26-or-27>&newsItemId=<int>&schoolId=<school-domain>&userId=<int>
   ```

   - `newsItemId` is a positive integer (2 to 3 digits, Portal Feed item ID space); `schoolId` equals `X-CompassSchoolId` (16/16); `userId` is a 4-digit integer; `accessToken` is a 26 to 27 char capability secret that **must be stripped** before persistence, logging, or building **Source locators**.
3. **Compass staff notices (64/94):** Carry **0** `newsItemId`/`feedItemId` references. They carry only RFC 5322/Gmail IDs, `X-CompassSchoolId`, optional `EmailAttachmentHandler` UUID links (12/94), and generic Portal links (`/Organise/Activities/Events/`: 6; `/Organise/ParentStudentTeacher/Booking.aspx?cycleId=<int>`: 1).

## 4. Automated Noise Classes (Message Filter)

| Class | Stream | Threads | Msgs | Structural fingerprint | Disposition |
| --- | --- | ---: | ---: | --- | --- |
| **Other Compass schools** (`<school-b>`, `<school-c>`) | `compass@compass.email` | 56 | 56 | `X-CompassSchoolId` not in configured target allowlist | **Drop (out of scope)**; fail closed if header missing |
| **New Login Alert** | `compass@compass.email` | 8 | 13 | Display `Compass`, `Subject: New Login Alert`, `Reply-To: noreply@compass.education` | **Drop (security noise)** |
| **Compass Password Recovery** | `compass@compass.email` | 2 | 2 | Display `Compass`, `Subject: Compass Password Recovery`, `Reply-To: noreply@jdlf.com.au` | **Drop (auth noise)** |
| **Compass Authentication** | `compass@compass.email` | 1 | 2 | Display `Compass`, `Subject: Compass Authentication`, `Reply-To: compass@jdlf.com.au`, `/Portal/Lock.aspx?token=` | **Drop (auth noise)** |
| **Welcome to Compass Platform** | `compass@compass.email` | 3 | 3 | Display `Compass`, `^Welcome to .+ Compass Platform$`, `Reply-To: compass@compass.education` | **Drop (onboarding noise)** |
| **Unknown `Compass` display alerts** | `compass@compass.email` | 0 | 0 | Display `Compass` with unseen subject (for example, attendance or payment alerts) | **Dead Letter (fail closed)** |
| **User outbound replies** | `<school-domain>` | 3+ | ~26 | `From` matches `<user-email>` or `SENT` label | **Exclude from notices** |
| **Finance invoices/statements** | `<finance>@<school-domain>` | 5 | 5+ | `From` `<finance>@<school-domain>`, PDF invoices (4/5) | **Configurable role class** |

**100% (14/14 threads, 20/20 messages)** of Compass platform noise used the exact display name `Compass <compass@compass.email>`, and **0** real school notices used it.

## 5. Content Delivery Modes: Inline vs Attached PDF vs External Links

1. **Portal stub (`News:` emails, 16/16 on `<school-a>`):** **Zero body prose, zero attachments.** Every `News:` email uses the identical 10-table template (11 non-style text nodes, constant 559 or 679 chars of boilerplate + title + `"View news item"` button pointing behind Portal login/Cloudflare).
2. **Full inline HTML + Portal file links (Compass staff notices, 64/64):** Full HTML prose (36 to 550 words, median 166 words, 0 `text/plain`), with optional `EmailAttachmentHandler` PDF/DOCX links (12/64) and occasional Google Docs/Forms, Teams, or `aus01.safelinks.protection.outlook.com` wrapped links.
3. **Full inline newsletter via Mailchimp (`<principal>@` and `<marketing>@`, 8/8):** Full `text/html` + `text/plain` inline content (7/8 carry 217 to 1,148 words; 1/8 is a 75-word graphic flyer with 6 images), remote images on `mcusercontent.com`/`digitalasset.intuit.com`, and `*.list-manage.com`/`mailchi.mp` links. Zero Sway or Canva stubs.
4. **Direct M365 email + real MIME attachments (`<school-domain>`, 54/54):** Full `text/plain` + `text/html` prose, real `Content-Disposition: attachment` documents on 18/54 threads (`.pdf`, `.docx`, `.heic`, `.jpeg`), and occasional Barracuda-wrapped URLs (`linkprotect.cudasvc.com`, 6 hits).

## 6. Implications for `compass` Design

### Ticket #23 (Canonical Data Model and Source Locators)

- **Separate Portal and Mail identity schemes:** Keep `compass:feed/v1.<feedItemId>` and `compass:attachment/v1.<attachmentId>` for Portal records. Give Compass staff notices and direct `<school-domain>` emails a mail-channel **Source locator** derived from normalized RFC 5322 `Message-ID` (plus MIME part/content hash for attachments), never mailbox-local Gmail `id` or mutable `threadId`.
- **Link `News:` stubs to Portal Feed items:** Extract `newsItemId` and `schoolId` (`== X-CompassSchoolId`) from `AccessNewsItem.aspx` to cross-reference against `compass:feed/v1.<newsItemId>` instead of ingesting hollow stubs as duplicate notices.
- **Normalize HTML, strip secrets, unwrap link proxies, and filter inline images:** Convert HTML-only Compass bodies cleanly; strip `accessToken` and `/Portal/Lock.aspx?token=` before storage or logging; unwrap `safelinks.protection.outlook.com` and `linkprotect.cudasvc.com`; keep only `Content-Disposition: attachment` MIME parts (and track `EmailAttachmentHandler` URLs separately) while discarding `Content-ID`/`inline` signature images; fetch all messages in multi-message school threads.

### Ticket #24 (Mail Config, Message Filter, and Dead Letter)

- **Require explicit `X-CompassSchoolId` allowlist in config:** Without it, 56/94 Compass threads in this mailbox would cross-contaminate from two other schools. Fail closed when `X-CompassSchoolId` is absent or unrecognized.
- **Auth verification tuned to observed DNS and forwarding:** On `compass@compass.email`, verify `DKIM-Signature` (`d=compass.email`, `dkim=pass`) without pinning a single selector (`d1-mail01` and `pdk1` are both active) or `Return-Path` (rewritten to `gmail.com` on 82/94 forwarded messages). On `<school-domain>`, never require `dkim=pass && dmarc=pass`: M365+Barracuda always records `dkim=permerror` (54/54) and Mailchimp newsletters always record `dmarc=fail` (8/8). Rely on configured mailbox provenance + `From` domain allowlist + role/header classification (`X-MC-User`, `List-Unsubscribe`, `X-BESS-ID`).
- **Fail-closed routing:** Drop out-of-scope `X-CompassSchoolId` and known `Compass <compass@compass.email>` system subjects; route unknown `Compass <compass@compass.email>` subjects to **Dead Letter**; classify `<school-name> <compass@compass.email>` + `News:` as Portal stubs; ingest `<staff-name>` and `<school-domain>` messages (excluding user `SENT` replies); never filter by Gmail `has:attachment`.

### Ticket #26 (Portable Capture Fallback)

- **`News:` emails act as an automated missing-content radar:** Even when Cloudflare or MFA blocks headless Portal fetches, `News:` emails still deliver every `newsItemId`, title, and timestamp, letting fallback capture enumerate exact unresolved Feed items for browser capture.
- **Record pending `EmailAttachmentHandler` URLs:** Staff Compass attachments live behind `/Services/FileDownload/EmailAttachmentHandler?file=<uuid>&fileName=<name>` rather than MIME parts, so fallback capture should queue unreachable Portal attachment links alongside unresolved `News:` items.
- **Direct school mail and Mailchimp newsletters need no browser fallback:** 100% of M365 prose, MIME PDF/DOCX attachments, and Mailchimp newsletter text arrive inline in Gmail and are already offline-portable.
