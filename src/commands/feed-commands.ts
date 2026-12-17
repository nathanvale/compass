import type { ProgramsCapability, commonCauses } from "agent-cli-kernel";
import { command, station } from "agent-cli-kernel";
import type { CliHelpGroup } from "./cli-help.ts";
import type { PortalAdapter } from "../portal/adapter.ts";
import { readPortalSession } from "./portal-config.ts";
import type { FeedItem } from "../portal/rules.ts";
import { readFeedItems } from "../portal/feed.ts";
import {
  buildPortalChallengeRule,
  noActionRecord,
  noActionRequest,
  portalFeedReadRefusal,
  portalRefusalMap,
  portalRefusalRecord,
  portalRuleWords,
} from "../portal/refusal/rules.ts";
import type { FeedWindow } from "../portal/window/rules.ts";
import { formatPortalText, readFeedWindow } from "../portal/window/rules.ts";
import type {
  PortalConfig,
  RedactedSession,
  RuleCheck,
} from "../portal/rules.ts";
import type { SessionAdapter } from "../session/rules.ts";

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
  "Run compass session import --file <path> to store a Session cookie in Keychain.";
const sessionExpiredRefreshRepairText =
  "Run compass session refresh to renew the expired Session.";
const sessionExpiredImportRepairText =
  "Sign in to the Portal in a browser, save the active cookie to a local file, and run compass session import --file <path>.";
const windowInvalidRepairText =
  "Pass ISO-8601 timestamps with timezone offset or Z (for example 2026-12-01T00:00:00Z) with --since strictly earlier than --until.";
const windowTruncatedRepairText =
  "Narrow the --since/--until window so fewer pages match, then retry.";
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

export const feedWindowOptions = [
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
] as const;

export async function readFeedWindowItems(input: {
  readonly setup: PortalReadSetup;
  readonly limit: number | undefined;
  readonly since: string | undefined;
  readonly until: string | undefined;
  readonly programs: ProgramsCapability;
  readonly signal: AbortSignal;
  readonly unavailableRepair: string;
}): Promise<
  | {
      readonly ok: true;
      readonly config: PortalConfig;
      readonly session: RedactedSession;
      readonly limit: number;
      readonly window: FeedWindow;
      readonly items: readonly FeedItem[];
    }
  | {
      readonly ok: false;
      readonly causeCode:
        | "DOMAIN_COMPASS_WINDOW_INVALID"
        | "DOMAIN_COMPASS_WINDOW_TRUNCATED"
        | "DOMAIN_COMPASS_CONFIG_MISSING"
        | "DOMAIN_COMPASS_SESSION_MISSING"
        | "DOMAIN_COMPASS_SESSION_EXPIRED"
        | "DOMAIN_COMPASS_SESSION_EXPIRED_IMPORT"
        | "DOMAIN_COMPASS_PORTAL_CHALLENGED"
        | "TRANSIENT_COMPASS_PORTAL_UNAVAILABLE";
      readonly record:
        | ReturnType<typeof portalRefusalRecord>
        | {
            readonly message: string;
            readonly data: null;
            readonly effects: typeof noActionRecord;
            readonly retryDelayMilliseconds: number;
          };
    }
> {
  const limit = input.limit ?? defaultFeedLimit;
  const windowResult = readFeedWindow(input.since, input.until);
  if (!windowResult.ok) {
    return {
      ok: false,
      causeCode: "DOMAIN_COMPASS_WINDOW_INVALID",
      record: portalRefusalRecord(windowResult.reason, windowInvalidRepairText),
    };
  }
  const loaded = await readPortalSession(input.setup, input.programs);
  if (!loaded.ok) return loaded;
  const fetched = await readFeedItems({
    portal: input.setup.portal,
    origin: loaded.config.portalOrigin,
    session: loaded.session,
    limit,
    window: windowResult.value,
    signal: input.signal,
    ...(input.setup.maxFeedPages === undefined
      ? {}
      : { maxPages: input.setup.maxFeedPages }),
  });
  if (fetched.kind !== "ok") {
    const refusal = portalFeedReadRefusal(
      fetched,
      loaded.config,
      input.unavailableRepair,
    );
    return { ok: false, causeCode: refusal.causeCode, record: refusal.record };
  }
  return {
    ok: true,
    config: loaded.config,
    session: loaded.session,
    limit,
    window: windowResult.value,
    items: fetched.items,
  };
}

export function buildFeedCommands(setup: PortalReadSetup) {
  const identity = "compass.feed.list";
  return command({
    identity,
    route: ["feed", "list"],
    group: "Feed" satisfies CliHelpGroup,
    summary:
      "List recent Feed items from the configured Portal without writing files.",
    input: {
      ...noActionRequest,
      options: [...feedWindowOptions],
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
        causeCode: "DOMAIN_COMPASS_WINDOW_TRUNCATED",
        trigger:
          "Portal feed paging hit the maximum page limit before completing the requested window.",
        repairAction: windowTruncatedRepairText,
        guidance: {
          next: { kind: "instruction", text: windowTruncatedRepairText },
        },
        independentObservable: "compass.feed.list:window-truncated",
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
            kind: "instruction",
            text: sessionMissingRepairText,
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
      buildPortalChallengeRule(identity),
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
      const loaded = await readFeedWindowItems({
        setup,
        limit: input["--limit"],
        since: input["--since"],
        until: input["--until"],
        programs: context.programs,
        signal: context.signal,
        unavailableRepair: feedUnavailableRepairText,
      });
      if (!loaded.ok) {
        return context.result(
          { commandIdentity: identity, causeCode: loaded.causeCode },
          loaded.record,
        );
      }
      return context.result(
        { commandIdentity: identity, causeCode: succeeded },
        {
          message: formatFeedLines(loaded.items),
          data: {
            portalOrigin: loaded.config.portalOrigin.value,
            window: {
              since: loaded.window.since,
              until: loaded.window.until,
            },
            limit: loaded.limit,
            count: loaded.items.length,
            items: loaded.items,
          },
          effects: noActionRecord,
        },
      );
    },
  });
}
