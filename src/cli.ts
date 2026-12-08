import { runProcess } from "agent-cli-kernel";
import { attachmentAdapter } from "./attachment-adapter.ts";
import { buildCli } from "./commands.ts";
import { portalAdapter } from "./portal-adapter.ts";
import { configFolderPath, portalFolderPath } from "./portal-config.ts";
import { portalSessionProbe } from "./session-adapter.ts";

async function readStdinText(): Promise<string> {
  return await Bun.stdin.text();
}

if (import.meta.main) {
  const { contract, setup } = buildCli({
    configFolder: configFolderPath(process.env),
    stateFolder: portalFolderPath(process.env),
    probeSession: portalSessionProbe(fetch),
    portal: portalAdapter({ fetchFn: fetch }),
    attachments: attachmentAdapter({ fetchFn: fetch }),
    readStdin: readStdinText,
  });
  await runProcess(contract, setup)(process.argv.slice(2));
}
