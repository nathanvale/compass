---
"compass": patch
---

Upgraded template 3a049f3 to 81f2524

Template-owned edit: keep kernelLint addons ["state", "programs"] in eslint.config.mjs for compass's installed kernel add-ons; filter completed status via jq in .github/workflows/ci.yml because gh run list --status completed returns empty with --commit and --event push.
