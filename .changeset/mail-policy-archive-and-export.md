---
"compass": patch
---

Add pure Mail policy (`applyMailPolicy`), canonical Mail Source locators (`src/mail-locator.ts`) and exported `buildFeedLocator`/`buildAttachmentLocator`, durable local `IngestionArchive` (0700/0600 WORM CAS blobs, snapshots, Portal stubs, and UTF-8-safe redacted Dead letters), `DOMAIN_COMPASS_MAIL_PARTIAL_EXPORT` (`partially-completed`), and the `compass mail export` and `compass mail dead-letter` CLI commands.
