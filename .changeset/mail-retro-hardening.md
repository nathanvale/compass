---
"compass": patch
---

Preserve raw binary bytes in `eml-folder` MIME parsing with charset-aware text decoding, support small inline Gmail attachments returned in `part.body.data`, write folder and inline attachments atomically via sibling temp files, and decode RFC 2047 subjects while keeping raw headers intact.
