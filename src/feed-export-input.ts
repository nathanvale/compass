import { isAbsolute, relative, sep } from "node:path";
import type { commonCauses } from "agent-cli-kernel";
import { checkAttachmentFolder } from "./attachment-path.ts";
import { checkBatchOutputPath } from "./feed-batch.ts";
import type { ExportSubject } from "./feed-export.ts";
import { ExportWindow, StoreEpoch, parseExportSubject } from "./feed-export.ts";
import { portalRefusalRecord } from "./portal-refusal.ts";
import type { RuleCheck } from "./rules.ts";

const preconditionUnmet =
  "DOMAIN_PRECONDITION_UNMET" satisfies keyof typeof commonCauses;

type RawExportInput = {
  readonly "--since": string;
  readonly "--until": string;
  readonly "--record"?: string | undefined;
  readonly "--party"?: string | undefined;
  readonly "--lookback-days"?: number | undefined;
  readonly "--out-dir": string;
  readonly "--batch-out": string;
  readonly "--store-epoch"?: number | undefined;
};

type ParsedExportInput =
  | {
      readonly ok: true;
      readonly outDir: string;
      readonly batchOut: string;
      readonly window: ExportWindow;
      readonly subject: ExportSubject;
      readonly storeEpoch: StoreEpoch | undefined;
    }
  | {
      readonly ok: false;
      readonly causeCode:
        | "DOMAIN_COMPASS_PATH_REFUSED"
        | "DOMAIN_COMPASS_STATE_UNAVAILABLE"
        | "DOMAIN_COMPASS_WINDOW_INVALID"
        | "DOMAIN_PRECONDITION_UNMET";
      readonly record: ReturnType<typeof portalRefusalRecord>;
    };

type ExportInputRepairTexts = {
  readonly pathRefused: string;
  readonly batchInsideOutDir: string;
  readonly stateUnavailable: string;
  readonly windowInvalid: string;
  readonly subjectInvalid: string;
};

export function parseExportInputs(
  input: RawExportInput,
  stateFolder: RuleCheck<string>,
  repairs: ExportInputRepairTexts,
): ParsedExportInput {
  const folderCheck = checkAttachmentFolder(input["--out-dir"]);
  if (!folderCheck.ok) {
    return {
      ok: false,
      causeCode: "DOMAIN_COMPASS_PATH_REFUSED",
      record: portalRefusalRecord(folderCheck.reason, repairs.pathRefused),
    };
  }
  const batchPathCheck = checkBatchOutputPath(input["--batch-out"]);
  if (!batchPathCheck.ok) {
    return {
      ok: false,
      causeCode: "DOMAIN_COMPASS_PATH_REFUSED",
      record: portalRefusalRecord(batchPathCheck.reason, repairs.pathRefused),
    };
  }
  const rel = relative(folderCheck.value, batchPathCheck.value);
  if (
    rel === "" ||
    (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
  ) {
    return {
      ok: false,
      causeCode: "DOMAIN_COMPASS_PATH_REFUSED",
      record: portalRefusalRecord(
        "Batch output path must not be inside --out-dir.",
        repairs.batchInsideOutDir,
      ),
    };
  }
  if (!stateFolder.ok) {
    return {
      ok: false,
      causeCode: "DOMAIN_COMPASS_STATE_UNAVAILABLE",
      record: portalRefusalRecord(stateFolder.reason, repairs.stateUnavailable),
    };
  }
  const windowCheck = ExportWindow.parse({
    since: input["--since"],
    until: input["--until"],
    lookbackDays: input["--lookback-days"],
  });
  if (!windowCheck.ok) {
    return {
      ok: false,
      causeCode: "DOMAIN_COMPASS_WINDOW_INVALID",
      record: portalRefusalRecord(windowCheck.reason, repairs.windowInvalid),
    };
  }
  const subjectCheck = parseExportSubject({
    record: input["--record"],
    party: input["--party"],
  });
  if (!subjectCheck.ok) {
    return {
      ok: false,
      causeCode: preconditionUnmet,
      record: portalRefusalRecord(subjectCheck.reason, repairs.subjectInvalid),
    };
  }
  const storeEpochCheck =
    input["--store-epoch"] === undefined
      ? ({ ok: true, value: undefined } as const)
      : StoreEpoch.parse(input["--store-epoch"]);
  if (!storeEpochCheck.ok) {
    return {
      ok: false,
      causeCode: "DOMAIN_COMPASS_WINDOW_INVALID",
      record: portalRefusalRecord(
        storeEpochCheck.reason,
        repairs.windowInvalid,
      ),
    };
  }
  return {
    ok: true,
    outDir: folderCheck.value,
    batchOut: batchPathCheck.value,
    window: windowCheck.value,
    subject: subjectCheck.value,
    storeEpoch: storeEpochCheck.value,
  };
}
