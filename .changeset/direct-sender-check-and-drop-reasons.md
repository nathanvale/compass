---
"compass": minor
---

Require topmost Authentication-Results DKIM verification for direct-domain senders before accepting Mail items (quarantining failures as `DIRECT_SENDER_UNAUTHENTICATED` Dead letters), classify every mail drop with a structured Drop reason code counted in `droppedByCode`, and report Look-alike sender warnings with Repair instructions in `compass mail export` without leaking body, subject, or unrelated personal senders.
