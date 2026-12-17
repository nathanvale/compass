import type { commonCauses } from "agent-cli-kernel";
import { command, station } from "agent-cli-kernel";
import type { PortalReadSetup } from "./feed-commands.ts";
import type { CliHelpGroup } from "./cli-help.ts";
import { readPortalSession } from "./portal-config.ts";
import {
  readPortalRecord,
  readPortalFeed,
  readPortalText,
} from "../portal/feed.ts";
import {
  buildPortalChallengeRule,
  noActionRecord,
  noActionRequest,
  portalReadRefusal,
  portalRefusalMap,
  portalRuleWords,
} from "../portal/refusal/rules.ts";
import { formatPortalText, readFeedText } from "../portal/window/rules.ts";
import type { RedactedSession, RuleCheck } from "../portal/rules.ts";
import { AlertId, redactedSessionText } from "../portal/rules.ts";

const succeeded = "SUCCESS_UNCHANGED" satisfies keyof typeof commonCauses;

const configRepairText =
  "Create portal.json with mode 0600 inside a 0700 config folder using a valid HTTPS portalOrigin.";
const sessionMissingRepairText =
  "Run compass session import --file <path> to store a Session cookie in Keychain.";
const sessionExpiredRefreshRepairText =
  "Run compass session refresh to renew the expired Session.";
const sessionExpiredImportRepairText =
  "Sign in to the Portal in a browser, save the active cookie to a local file, and run compass session import --file <path>.";
const alertUnavailableRepairText =
  "Retry compass alert list once the Portal is reachable.";

const retryBounds = {
  kind: "bounded",
  minimumMilliseconds: 1_000,
  maximumMilliseconds: 30_000,
} as const;

type PortalAlert = {
  readonly alertId: number;
  readonly title: string;
  readonly bodyText: string;
  readonly bodyHtml: string;
  readonly isWarning: boolean;
  readonly dismissible: boolean;
  readonly linkText: string | null;
  readonly linkUrl: string | null;
};

function readNullableAlertText(
  raw: unknown,
  keys: readonly string[],
): RuleCheck<string | null> {
  const value = readPortalRecord(raw, keys);
  if (value === undefined || value === null) return { ok: true, value: null };
  if (typeof value !== "string")
    return {
      ok: false,
      reason: `Expected text or null for ${keys[0] ?? "field"}.`,
    };
  const trimmed = value.trim();
  return { ok: true, value: trimmed.length === 0 ? null : trimmed };
}

function parseAlert(
  raw: unknown,
  session: RedactedSession,
): RuleCheck<PortalAlert> {
  const idResult = AlertId.parse(
    readPortalRecord(raw, ["alertId", "id", "Id", "AlertItemId"]),
  );
  if (!idResult.ok) return idResult;
  const titleResult = readPortalText(
    raw,
    ["title", "Title", "heading", "Heading"],
    "present",
  );
  if (!titleResult.ok) return titleResult;
  const htmlResult = readPortalText(raw, [
    "body",
    "Body",
    "content",
    "Content",
    "bodyHtml",
    "BodyHtml",
  ]);
  if (!htmlResult.ok) return htmlResult;
  const linkTextResult = readNullableAlertText(raw, ["linkText", "LinkText"]);
  if (!linkTextResult.ok) return linkTextResult;
  const linkUrlResult = readNullableAlertText(raw, ["linkUrl", "LinkUrl"]);
  if (!linkUrlResult.ok) return linkUrlResult;
  const isWarning = readPortalRecord(raw, ["isWarning", "IsWarning"]) === true;
  const dismissible =
    readPortalRecord(raw, [
      "dismissible",
      "Dismissible",
      "isDismissible",
      "IsDismissible",
    ]) === true;
  const bodyHtml = redactedSessionText(htmlResult.value, session);
  return {
    ok: true,
    value: {
      alertId: idResult.value.value,
      title: redactedSessionText(titleResult.value, session),
      bodyText: redactedSessionText(readFeedText(bodyHtml), session),
      bodyHtml,
      isWarning,
      dismissible,
      linkText:
        linkTextResult.value === null
          ? null
          : redactedSessionText(linkTextResult.value, session),
      linkUrl:
        linkUrlResult.value === null
          ? null
          : redactedSessionText(linkUrlResult.value, session),
    },
  };
}

function formatAlertLines(alerts: readonly PortalAlert[]): string {
  if (alerts.length === 0) return "No active Alerts.";
  return alerts
    .map((alert) => {
      const badge = alert.isWarning ? "[warning] " : "";
      const title = alert.title.length > 0 ? alert.title : "(untitled)";
      const excerpt = formatPortalText(alert.bodyText);
      const detail = excerpt.length > 0 ? ` — ${excerpt}` : "";
      return `${badge}${title}${detail}`;
    })
    .join("\n");
}

export function buildAlertCommands(setup: PortalReadSetup) {
  const identity = "compass.alert.list";
  return command({
    identity,
    route: ["alert", "list"],
    group: "Alerts" satisfies CliHelpGroup,
    summary:
      "List active Alerts from the configured Portal without writing files.",
    input: noActionRequest,
    capabilities: { programs: true },
    stations: [
      station(portalRefusalMap, {
        ...portalRuleWords,
        commandIdentity: identity,
        causeCode: succeeded,
        trigger: "Active Alerts were retrieved from the Portal.",
        repairAction: null,
        guidance: { next: { kind: "done" } },
        independentObservable: "compass.alert.list:listed",
      }),
      station(portalRefusalMap, {
        ...portalRuleWords,
        commandIdentity: identity,
        causeCode: "DOMAIN_COMPASS_CONFIG_MISSING",
        trigger:
          "Local portal.json is missing, unreadable, has unsafe permissions, or has an invalid Portal origin.",
        repairAction: configRepairText,
        guidance: {
          next: { kind: "instruction", text: configRepairText },
        },
        independentObservable: "compass.alert.list:config-missing",
      }),
      station(portalRefusalMap, {
        ...portalRuleWords,
        commandIdentity: identity,
        causeCode: "DOMAIN_COMPASS_SESSION_MISSING",
        trigger: "No Session cookie is stored in Keychain for this Portal.",
        repairAction: sessionMissingRepairText,
        guidance: {
          next: {
            kind: "instruction",
            text: sessionMissingRepairText,
          },
        },
        independentObservable: "compass.alert.list:session-missing",
      }),
      station(portalRefusalMap, {
        ...portalRuleWords,
        commandIdentity: identity,
        causeCode: "DOMAIN_COMPASS_SESSION_EXPIRED",
        trigger:
          "The stored Session cookie for a 1Password-backed Portal was rejected by the Portal.",
        repairAction: sessionExpiredRefreshRepairText,
        guidance: {
          next: {
            kind: "command",
            command: "compass.session.refresh",
            args: [],
          },
        },
        independentObservable: "compass.alert.list:session-expired",
      }),
      station(portalRefusalMap, {
        ...portalRuleWords,
        commandIdentity: identity,
        causeCode: "DOMAIN_COMPASS_SESSION_EXPIRED_IMPORT",
        trigger:
          "The stored Session cookie for a browser-cookie-only Portal was rejected by the Portal.",
        repairAction: sessionExpiredImportRepairText,
        guidance: {
          next: { kind: "instruction", text: sessionExpiredImportRepairText },
        },
        independentObservable: "compass.alert.list:session-expired-import",
      }),
      buildPortalChallengeRule(identity),
      station(portalRefusalMap, {
        commandIdentity: identity,
        causeCode: "TRANSIENT_COMPASS_PORTAL_UNAVAILABLE",
        trigger:
          "The Portal could not be reached, timed out, returned an error, or exceeded the response limit.",
        repairAction: alertUnavailableRepairText,
        guidance: { next: { kind: "retry" } },
        retryDelayPolicy: retryBounds,
        reachability: "required",
        unreachableRationale: null,
        independentObservable: "compass.alert.list:portal-unavailable",
      }),
    ],
    run: async (_input, context) => {
      const loaded = await readPortalSession(setup, context.programs);
      if (!loaded.ok)
        return context.result(
          { commandIdentity: identity, causeCode: loaded.causeCode },
          loaded.record,
        );
      const listed = await readPortalFeed({
        portal: setup.portal,
        origin: loaded.config.portalOrigin,
        path: "/Services/Newsfeed.svc/GetMyAlerts",
        session: loaded.session,
        body: {},
        signal: context.signal,
      });
      if (listed.kind !== "list") {
        const refusal = portalReadRefusal(
          listed,
          loaded.config,
          alertUnavailableRepairText,
        );
        return context.result(
          { commandIdentity: identity, causeCode: refusal.causeCode },
          refusal.record,
        );
      }
      const alerts: PortalAlert[] = [];
      for (const rawAlert of listed.items) {
        const parsed = parseAlert(rawAlert, loaded.session);
        if (!parsed.ok) {
          const refusal = portalReadRefusal(
            {
              kind: "unavailable",
              reason: redactedSessionText(parsed.reason, loaded.session),
            },
            loaded.config,
            alertUnavailableRepairText,
          );
          return context.result(
            { commandIdentity: identity, causeCode: refusal.causeCode },
            refusal.record,
          );
        }
        alerts.push(parsed.value);
      }
      return context.result(
        { commandIdentity: identity, causeCode: succeeded },
        {
          message: formatAlertLines(alerts),
          data: {
            portalOrigin: loaded.config.portalOrigin.value,
            count: alerts.length,
            alerts,
          },
          effects: noActionRecord,
        },
      );
    },
  });
}
