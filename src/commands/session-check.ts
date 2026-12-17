import type { commonCauses } from "agent-cli-kernel";
import { command, station } from "agent-cli-kernel";
import type { stateAddon } from "agent-cli-kernel/addons/state";
import type { CliHelpGroup } from "./cli-help.ts";
import {
  noActionRecord,
  noActionRequest,
  portalRefusalMap,
  portalRefusalRecord,
  portalRuleWords,
} from "../portal/refusal/rules.ts";
import type { RuleCheck } from "../portal/rules.ts";

const succeeded = "SUCCESS_UNCHANGED" satisfies keyof typeof commonCauses;
const preconditionUnmet =
  "DOMAIN_PRECONDITION_UNMET" satisfies keyof typeof commonCauses;
const pendingRepairText =
  "Inspect the local state folder permissions and contents, then run compass pending again.";

export function buildSessionCheckCommand(
  state: ReturnType<typeof stateAddon>,
  stateFolder: RuleCheck<string>,
) {
  const identity = "compass.pending";
  return command({
    identity,
    route: ["pending"],
    group: "State" satisfies CliHelpGroup,
    summary: "List unfinished changing operations recorded in local state.",
    input: noActionRequest,
    capabilities: {},
    stations: [
      station(portalRefusalMap, {
        ...portalRuleWords,
        commandIdentity: identity,
        causeCode: succeeded,
        trigger: "The local state journal was read.",
        repairAction: null,
        guidance: {
          next: {
            kind: "instruction",
            text: "Inspect any unfinished operation before running a changing command for that Portal again.",
          },
        },
        independentObservable: "compass.pending:read",
      }),
      station(portalRefusalMap, {
        ...portalRuleWords,
        commandIdentity: identity,
        causeCode: preconditionUnmet,
        trigger: "The local state journal is unreadable or corrupt.",
        repairAction: pendingRepairText,
        guidance: {
          next: {
            kind: "instruction",
            text: "Repair the local state folder, then run compass pending again.",
          },
        },
        independentObservable: "compass.pending:unreadable",
      }),
    ],
    run: async (_input, context) => {
      if (!stateFolder.ok) {
        return context.result(
          { commandIdentity: identity, causeCode: preconditionUnmet },
          portalRefusalRecord(stateFolder.reason, pendingRepairText),
        );
      }
      const report = state.report();
      if (!report.ok && report.reason !== "missing") {
        return context.result(
          { commandIdentity: identity, causeCode: preconditionUnmet },
          portalRefusalRecord(
            `Local state journal is ${report.reason}.`,
            pendingRepairText,
          ),
        );
      }
      const unfinished: Array<{
        readonly operationId: string;
        readonly commandIdentity: string;
        readonly portalOrigin: string | null;
        readonly effects: readonly string[];
      }> = [];
      for (const entry of report.ok ? report.unfinished : []) {
        const record = await state.history(entry.operationId);
        if (!record.ok) {
          return context.result(
            { commandIdentity: identity, causeCode: preconditionUnmet },
            portalRefusalRecord(
              `Local state history for ${entry.operationId} is ${record.reason}.`,
              pendingRepairText,
            ),
          );
        }
        const key = record.history.scope.resources.find(
          (item) => item.resource === "portal",
        )?.keys[0];
        unfinished.push({
          operationId: entry.operationId,
          commandIdentity: entry.commandIdentity,
          portalOrigin: key?.startsWith("key:") ? key.slice(4) : null,
          effects: entry.effects,
        });
      }
      return context.result(
        { commandIdentity: identity, causeCode: succeeded },
        {
          message: `${String(unfinished.length)} unfinished operations.`,
          data: { unfinished },
          effects: noActionRecord,
        },
      );
    },
  });
}
