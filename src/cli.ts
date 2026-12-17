import { runProcess } from "agent-cli-kernel";
import { runEntry } from "../scripts/refusal-entry.ts";
import { attachmentAdapter } from "./portal/attachment-adapter.ts";
import { buildCli } from "./commands.ts";
import { portalAdapter } from "./portal/adapter.ts";
import {
  configFolderPath,
  portalFolderPath,
} from "./commands/portal-config.ts";
import { portalSessionProbe } from "./portal/session-probe.ts";

async function main(): Promise<number> {
  const { contract, setup } = buildCli({
    configFolder: configFolderPath(process.env),
    stateFolder: portalFolderPath(process.env),
    environment: process.env,
    clock: () => Date.now(),
    probeSession: portalSessionProbe(fetch),
    portal: portalAdapter({ fetchFn: fetch }),
    attachments: attachmentAdapter({ fetchFn: fetch }),
  });
  await runProcess(contract, setup)(process.argv.slice(2));
  return typeof process.exitCode === "number" ? process.exitCode : 0;
}

if (import.meta.main)
  await runEntry(
    {
      check: "compass",
      repair:
        "check local Compass configuration and environment variables, then run compass --help.",
    },
    main,
  );
