---
"compass": minor
---

Require topmost Authentication-Results DKIM verification for direct-domain senders under every `dkimPolicy` before accepting Mail items (quarantining missing or failing headers as `DIRECT_SENDER_UNAUTHENTICATED` Dead letters, including third-party mail without the domain's own DKIM), classify every mail drop with a structured Drop reason code counted in `droppedByCode`, and report Look-alike sender warnings with Repair instructions and non-reversible `messageRef` identifiers in `compass mail export` without leaking body, subject, file names, or unrelated personal senders.
