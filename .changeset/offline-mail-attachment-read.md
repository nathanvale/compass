---
"compass": minor
---

Export `readMailAttachmentBlob` from `./ingestion`: an offline read that takes a Mail attachment Source locator and the archive root and returns the verified blob path, Content fingerprint, size, name and content type, or a refusal with a repair when the locator, Archive snapshot or blob cannot be trusted.
