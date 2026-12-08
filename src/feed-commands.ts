import type { commonCauses } from "agent-cli-kernel";
import { command, station } from "agent-cli-kernel";
import type { PortalAdapter } from "./portal-adapter.ts";
import { readPortalSession } from "./portal-config.ts";
import { readFeedItems } from "./portal-feed.ts";
import {
  noActionRecord,
  noActionRequest,
  portalReadRefusal,
  portalRefusalMap,
  portalRefusalRecord,
  portalRuleWords,
} from "./portal-refusal.ts";
import { formatPortalText, readFeedWindow } from "./portal-window.ts";
import type { RuleCheck } from "./rules.ts";
import type { SessionAdapter } from "./session-adapter.ts";

export type PortalReadSetup = {
  readonly configFolder: RuleCheck<string>;
  readonly sessionAdapter: SessionAdapter;
  readonly portal: PortalAdapter;
  readonly maxFeedPages?: number;
};

const succeeded = "SUCCESS_UNCHANGED" satisfies keyof typeof commonCauses;
const defaultFeedLimit = 10;

const configRepairText =
  "Create portal.json with mode 0600 inside a 0700 config folder using a valid HTTPS portalOrigin.";
const sessionMissingRepairText =
  "Run compass session import to store a Session cookie in Keychain.";
const sessionExpiredRefreshRepairText =
  "Run compass session refresh to renew the expired Session.";
const sessionExpiredImportRepairText =
  "Sign in to the Portal in a browser and pipe the active cookie into compass session import.";
const windowInvalidRepairText =
  "Pass ISO-8601 timestamps with timezone offset or Z (for example 2026-12-01T00:00:00Z) with --since strictly earlier than --until.";
const feedUnavailableRepairText =
  "Retry compass feed list once the Portal is reachable.";

const retryBounds = {
  kind: "bounded",
  minimumMilliseconds: 1_000,
  maximumMilliseconds: 30_000,
} as const;

function formatAttachmentCount(count: number): string {
  if (count === 0) return "";
  return count === 1 ? " (1 attachment)" : ` (${String(count)} attachments)`;
}

function formatFeedLines(
  items: readonly {
    readonly occurred: string;
    readonly title: string;
    readonly bodyText: string;
    readonly attachments: readonly unknown[];
  }[],
): string {
  if (items.length === 0) return "No Feed items found.";
  return items
    .map((item) => {
      const excerpt = formatPortalText(item.bodyText);
      const title = item.title.length > 0 ? item.title : "(untitled)";
      const attachmentNote = formatAttachmentCount(item.attachments.length);
      const detail = excerpt.length > 0 ? ` — ${excerpt}` : "";
      return `${item.occurred} | ${title}${detail}${attachmentNote}`;
    })
    .join("\n");
}

export function buildFeedCommands(setup: PortalReadSetup) {
  const identity = "compass.feed.list";
  return command({
    identity,
    route: ["feed", "list"],
    summary:
      "List recent Feed items from the configured Portal without writing files.",
    input: {
      ...noActionRequest,
      options: [
        {
          name: "--limit",
          aliases: [],
          summary:
            "Maximum number of Feed items to return (positive integer, default 10).",
          required: false,
          repeatable: false,
          value: { kind: "integer", minimum: 1, maximum: 500 },
        },
        {
          name: "--since",
          aliases: [],
          summary:
            "Inclusive ISO-8601 start timestamp for the Feed Window (with offset or Z).",
          required: false,
          repeatable: false,
          value: {
            kind: "string",
            minLength: 1,
            maxLength: 64,
            choices: null,
            pattern: null,
          },
        },
        {
          name: "--until",
          aliases: [],
          summary:
            "Exclusive ISO-8601 end timestamp for the Feed Window (with offset or Z).",
          required: false,
          repeatable: false,
          value: {
            kind: "string",
            minLength: 1,
            maxLength: 64,
            choices: null,
            pattern: null,
          },
        },
      ],
    },
    capabilities: { programs: true },
    stations: [
      station(portalRefusalMap, {
        ...portalRuleWords,
        commandIdentity: identity,
        causeCode: succeeded,
        trigger: "Feed items were retrieved from the Portal.",
        repairAction: null,
        guidance: { next: { kind: "done" } },
        independentObservable: "compass.feed.list:listed",
      }),
      station(portalRefusalMap, {
        ...portalRuleWords,
        commandIdentity: identity,
        causeCode: "DOMAIN_COMPASS_WINDOW_INVALID",
        trigger:
          "The --since or --until timestamp is invalid, or --since is not strictly earlier than --until.",
        repairAction: windowInvalidRepairText,
        guidance: {
          next: { kind: "instruction", text: windowInvalidRepairText },
        },
        independentObservable: "compass.feed.list:window-invalid",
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
        independentObservable: "compass.feed.list:config-missing",
      }),
      station(portalRefusalMap, {
        ...portalRuleWords,
        commandIdentity: identity,
        causeCode: "DOMAIN_COMPASS_SESSION_MISSING",
        trigger: "No Session cookie is stored in Keychain for this Portal.",
        repairAction: sessionMissingRepairText,
        guidance: {
          next: {
            kind: "command",
            command: "compass.session.import",
            args: [],
          },
        },
        independentObservable: "compass.feed.list:session-missing",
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
        independentObservable: "compass.feed.list:session-expired",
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
        independentObservable: "compass.feed.list:session-expired-import",
      }),
      station(portalRefusalMap, {
        commandIdentity: identity,
        causeCode: "TRANSIENT_COMPASS_PORTAL_UNAVAILABLE",
        trigger:
          "The Portal could not be reached, timed out, returned an error, or exceeded the response limit.",
        repairAction: feedUnavailableRepairText,
        guidance: { next: { kind: "retry" } },
        retryDelayPolicy: retryBounds,
        reachability: "required",
        unreachableRationale: null,
        independentObservable: "compass.feed.list:portal-unavailable",
      }),
    ],
    run: async (input, context) => {
      const limit = input["--limit"] ?? defaultFeedLimit;
      const windowResult = readFeedWindow(input["--since"], input["--until"]);
      if (!windowResult.ok) {
        return context.result(
          {
            commandIdentity: identity,
            causeCode: "DOMAIN_COMPASS_WINDOW_INVALID",
          },
          portalRefusalRecord(windowResult.reason, windowInvalidRepairText),
        );
      }
      const loaded = await readPortalSession(setup, context.programs);
      if (!loaded.ok)
        return context.result(
          { commandIdentity: identity, causeCode: loaded.causeCode },
          loaded.record,
        );
      const fetched = await readFeedItems({
        portal: setup.portal,
        origin: loaded.config.portalOrigin,
        session: loaded.session,
        limit,
        window: windowResult.value,
        signal: context.signal,
        ...(setup.maxFeedPages === undefined
          ? {}
          : { maxPages: setup.maxFeedPages }),
      });
      if (fetched.kind !== "ok") {
        const refusal = portalReadRefusal(
          fetched,
          loaded.config,
          feedUnavailableRepairText,
        );
        return context.result(
          { commandIdentity: identity, causeCode: refusal.causeCode },
          refusal.record,
        );
      }
      return context.result(
        { commandIdentity: identity, causeCode: succeeded },
        {
          message: formatFeedLines(fetched.items),
          data: {
            portalOrigin: loaded.config.portalOrigin.value,
            window: {
              since: windowResult.value.since,
              until: windowResult.value.until,
            },
            limit,
            count: fetched.items.length,
            items: fetched.items,
          },
          effects: noActionRecord,
        },
      );
    },
  });
}
