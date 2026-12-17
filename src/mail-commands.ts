import type { ParsedPath, commonCauses } from "agent-cli-kernel";
import { command, station } from "agent-cli-kernel";
import type { CliHelpGroup } from "./cli-help.ts";
import type { MailConfig, SchoolDomain, SchoolId } from "./mail-config.ts";
import { readMailConfig } from "./mail-config.ts";
import type { MailSource } from "./mail-source.ts";
import { buildMailSource } from "./mail-source.ts";
import { readConfigJson } from "./portal-config.ts";
import {
  formatPortalRefusalText,
  noActionRecord,
  noActionRequest,
  portalRefusalMap,
  portalRefusalRecord,
  portalRuleWords,
} from "./portal-refusal.ts";
import type { RuleCheck } from "./rules.ts";

type MailCommandsSetup = {
  readonly configFolder: RuleCheck<string>;
  readonly environment: Readonly<Record<string, string | undefined>>;
  readonly clock: () => number;
  readonly gogExecutable: () => ParsedPath | null;
  readonly mailSource?: (config: MailConfig) => MailSource;
};

const succeeded = "SUCCESS_UNCHANGED" satisfies keyof typeof commonCauses;
const mailConfigRepairText =
  "Create mail.json with mode 0600 inside a 0700 config folder using a valid gog or eml-folder provider and at least one School ID.";
const mailProviderRepairText =
  "Install gog v0.48.1 on PATH and verify its client configuration, or verify the configured eml-folder path is a readable directory.";
const mailCredentialRepairText =
  "Authenticate the configured gog account or supply the required keyring password, then retry compass mail status.";
const mailUnavailableRepairText =
  "Retry compass mail status once the Mail source is reachable.";

const mailRetryBounds = {
  kind: "bounded",
  minimumMilliseconds: 1_000,
  maximumMilliseconds: 30_000,
} as const;

function readMailConfigFolder(
  configFolder: RuleCheck<string>,
): RuleCheck<MailConfig> {
  if (!configFolder.ok) return configFolder;
  const raw = readConfigJson(configFolder.value, "mail.json");
  if (!raw.ok) return raw;
  return readMailConfig(raw.value);
}

function summarizeMailScopes(
  schools: readonly [SchoolId, ...SchoolId[]],
  domains: readonly SchoolDomain[],
): { readonly schoolCount: number; readonly directDomainCount: number } {
  return {
    schoolCount: schools.length,
    directDomainCount: domains.length,
  };
}

export function buildMailCommands(setup: MailCommandsSetup) {
  const identity = "compass.mail.status";
  const mailStatus = command({
    identity,
    route: ["mail", "status"],
    group: "Mail" satisfies CliHelpGroup,
    summary:
      "Check local Mail config and read-only Mail source readiness without mutating the mailbox.",
    input: noActionRequest,
    capabilities: { programs: true },
    stations: [
      station(portalRefusalMap, {
        ...portalRuleWords,
        commandIdentity: identity,
        causeCode: succeeded,
        trigger:
          "Local mail.json is valid and the configured Mail source passed read-only health checks.",
        repairAction: null,
        guidance: { next: { kind: "done" } },
        independentObservable: "compass.mail.status:ready",
      }),
      station(portalRefusalMap, {
        ...portalRuleWords,
        commandIdentity: identity,
        causeCode: "DOMAIN_COMPASS_MAIL_CONFIG_MISSING",
        trigger:
          "Local mail.json is missing, unreadable, has unsafe permissions, or failed schema validation.",
        repairAction: mailConfigRepairText,
        guidance: {
          next: { kind: "instruction", text: mailConfigRepairText },
        },
        independentObservable: "compass.mail.status:config-missing",
      }),
      station(portalRefusalMap, {
        ...portalRuleWords,
        commandIdentity: identity,
        causeCode: "DOMAIN_COMPASS_MAIL_PROVIDER_UNAVAILABLE",
        trigger:
          "The configured gog executable or eml-folder Mail source is missing, misconfigured, or unreadable.",
        repairAction: mailProviderRepairText,
        guidance: {
          next: { kind: "instruction", text: mailProviderRepairText },
        },
        independentObservable: "compass.mail.status:provider-unavailable",
      }),
      station(portalRefusalMap, {
        ...portalRuleWords,
        commandIdentity: identity,
        causeCode: "DOMAIN_COMPASS_MAIL_CREDENTIAL_FAILED",
        trigger:
          "The configured Mail source rejected credentials, keyring access, or account permissions.",
        repairAction: mailCredentialRepairText,
        guidance: {
          next: { kind: "instruction", text: mailCredentialRepairText },
        },
        independentObservable: "compass.mail.status:credential-failed",
      }),
      station(portalRefusalMap, {
        commandIdentity: identity,
        causeCode: "TRANSIENT_COMPASS_MAIL_UNAVAILABLE",
        trigger:
          "The Mail source was temporarily unreachable, rate-limited, truncated, or aborted.",
        repairAction: mailUnavailableRepairText,
        guidance: { next: { kind: "retry" } },
        retryDelayPolicy: mailRetryBounds,
        reachability: "required",
        unreachableRationale: null,
        independentObservable: "compass.mail.status:transient-unavailable",
      }),
    ],
    run: async (_input, context) => {
      const loaded = readMailConfigFolder(setup.configFolder);
      if (!loaded.ok) {
        return context.result(
          {
            commandIdentity: identity,
            causeCode: "DOMAIN_COMPASS_MAIL_CONFIG_MISSING",
          },
          portalRefusalRecord(loaded.reason, mailConfigRepairText),
        );
      }
      const source =
        setup.mailSource?.(loaded.value) ??
        buildMailSource({
          config: loaded.value,
          environment: setup.environment,
          clock: setup.clock,
          programs: context.programs,
          gogExecutable: setup.gogExecutable(),
        });
      const health = await source.checkHealth({ signal: context.signal });
      if (!health.ok) {
        switch (health.causeCode) {
          case "DOMAIN_COMPASS_MAIL_PROVIDER_UNAVAILABLE":
            return context.result(
              {
                commandIdentity: identity,
                causeCode: health.causeCode,
              },
              portalRefusalRecord(health.reason, mailProviderRepairText),
            );
          case "DOMAIN_COMPASS_MAIL_CREDENTIAL_FAILED":
            return context.result(
              {
                commandIdentity: identity,
                causeCode: health.causeCode,
              },
              portalRefusalRecord(health.reason, mailCredentialRepairText),
            );
          case "TRANSIENT_COMPASS_MAIL_UNAVAILABLE":
            return context.result(
              {
                commandIdentity: identity,
                causeCode: health.causeCode,
              },
              {
                message: formatPortalRefusalText(
                  health.reason,
                  mailUnavailableRepairText,
                ),
                data: null,
                effects: noActionRecord,
                retryDelayMilliseconds: 2_000,
              },
            );
          default: {
            const unhandled: never = health.causeCode;
            return unhandled;
          }
        }
      }
      const scopes = summarizeMailScopes(
        loaded.value.compassSchoolIds,
        loaded.value.directSchoolDomains,
      );
      return context.result(
        {
          commandIdentity: identity,
          causeCode: succeeded,
        },
        {
          message: health.detail,
          data: {
            ready: true,
            providerKind: health.providerKind,
            detail: health.detail,
            schoolCount: scopes.schoolCount,
            directDomainCount: scopes.directDomainCount,
          },
          effects: noActionRecord,
        },
      );
    },
  });
  return [mailStatus] as const;
}
