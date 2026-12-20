---
"compass": minor
---

Export `readMailAttachmentBlob` from `./ingestion`: an offline read that takes a Mail attachment Source locator and the archive root and returns the `verifiedBlobPath`, its Content fingerprint as SHA-256 hex, size, name and content type, or a refusal with a repair when the locator, Archive snapshot or blob cannot be trusted. The path was verified at read time only, so a caller that uploads the blob should check its SHA-256 again while streaming the upload.
