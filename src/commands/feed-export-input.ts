import { lstatSync, realpathSync } from "node:fs";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from "node:path";
import type { commonCauses } from "agent-cli-kernel";
import { checkAttachmentFolder } from "../portal/attachment-path.ts";
import { checkBatchOutputPath } from "../portal/feed-batch.ts";
import type { ExportSubject } from "../feed/rules.ts";
import { ExportWindow, StoreEpoch, parseExportSubject } from "../feed/rules.ts";
import { readCauseCode } from "../portal/rules.ts";
import { portalRefusalRecord } from "../portal/refusal/rules.ts";
import type { RuleCheck } from "../portal/rules.ts";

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

function resolveRealPathWithTail(targetPath: string): RuleCheck<string> {
  const tail: string[] = [];
  let current = resolve(targetPath);
  while (true) {
    let stat: ReturnType<typeof lstatSync>;
    try {
      stat = lstatSync(current, { throwIfNoEntry: false });
    } catch (error) {
      return {
        ok: false,
        reason: `Could not inspect path ${current} (${readCauseCode(error)}).`,
      };
    }
    if (stat !== undefined) {
      try {
        const realAncestor = realpathSync(current);
        return {
          ok: true,
          value: tail.length === 0 ? realAncestor : join(realAncestor, ...tail),
        };
      } catch (error) {
        return {
          ok: false,
          reason: `Could not resolve real path for ${current} (${readCauseCode(error)}).`,
        };
      }
    }
    const parent = dirname(current);
    if (parent === current) {
      return {
        ok: false,
        reason: `Could not resolve existing ancestor for ${targetPath}.`,
      };
    }
    tail.unshift(basename(current));
    current = parent;
  }
}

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
  const realOutDir = resolveRealPathWithTail(folderCheck.value);
  if (!realOutDir.ok) {
    return {
      ok: false,
      causeCode: "DOMAIN_COMPASS_PATH_REFUSED",
      record: portalRefusalRecord(realOutDir.reason, repairs.pathRefused),
    };
  }
  const realBatchOut = resolveRealPathWithTail(batchPathCheck.value);
  if (!realBatchOut.ok) {
    return {
      ok: false,
      causeCode: "DOMAIN_COMPASS_PATH_REFUSED",
      record: portalRefusalRecord(realBatchOut.reason, repairs.pathRefused),
    };
  }
  const rel = relative(realOutDir.value, realBatchOut.value);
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
