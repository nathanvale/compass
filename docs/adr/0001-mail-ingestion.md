# ADR 0001: Mail-Primary School Ingestion and Portal Challenge Boundary

- **Status:** Accepted
- **Date:** 2026-12-17

## Context

Compass Education portals protected by Cloudflare anti-bot mitigation return `cf-mitigated: challenge` to automated HTTP requests (`fetch()` and headless Chromium) even when a freshly imported **Session** cookie is valid. Previously, `compass` classified every HTTP `403` as an expired **Session**, sending operators into a futile cookie-reimport loop with no unattended alternative.

Compass Education owns the Cloudflare zone. Circumventing anti-bot controls is fragile, adversarial, and outside the ethical and operational boundary of `compass`.

## Decision

Adopt a tiered ingestion architecture with a permanent non-bypass boundary:

1. **Lifecycle tiers:**
   - **Cloudflare-challenged Portals:** Use read-only **Mail** ingestion as the primary unattended pipeline, paired with a human-attended offline **Capture** fallback for occasional portal-only notices and downloads.
   - **Non-challenged Portals:** Keep the existing live **Portal** commands (`session`, `feed`, `alert`, `attachment`), live `./ingestion` **Feed item** resolution, and `nathanvale/compass-login-helper` supported and unchanged in behavior.
2. **Authoritative Portal challenge detection:** Classify `cf-mitigated: challenge` (trimmed, case-insensitive, on any HTTP status code) before `2xx` and `expired` checks, cancel the unread response body immediately, and refuse with `DOMAIN_COMPASS_PORTAL_CHALLENGED` (`handoff` to a human operator) rather than claiming the **Session** expired.
3. **Permanent non-bypass boundary:** `compass` will never solve CAPTCHAs or Turnstile challenges, apply stealth browser evasion, spoof TLS or JA3 fingerprints, or rotate residential proxies to defeat Cloudflare or any other anti-bot control.

## Considered Options

- **Keep live Portal scraping and add anti-bot evasion:** Rejected permanently. It violates the non-bypass boundary and creates an unsustainable arms race against Cloudflare.
- **Deprecate live Portal support for all schools:** Rejected. Schools without Cloudflare challenges continue to work cleanly with live Portal reads and `compass-login-helper`.
- **Tiered Mail-primary + Capture fallback while preserving live Portal support:** Accepted. Unattended ingestion works reliably on challenged portals without breaking non-challenged portals.

## Consequences

- Operators on challenged **Portals** receive an immediate, explicit `DOMAIN_COMPASS_PORTAL_CHALLENGED` refusal instead of a misleading expired-session loop.
- Non-challenged Cloudflare-proxied **Portals** (such as origin `403` HTML responses without `cf-mitigated: challenge`) continue to classify as `expired` and work with existing workflows.
- Mail ingestion and offline **Capture** share one unified local **Ingestion archive** and emit coverage-safe **Ingestion batches**.

## Reversal Trigger

Revisit this decision only if Compass Education publishes an official, supported parent API or authenticated `.ics` / syndication feed that permits unattended programmatic access without anti-bot challenges.
