import type { ParsedPath, ProgramsCapability } from "agent-cli-kernel";
import type { MailSource } from "./attachment.ts";
import type { MailConfig } from "./rules.ts";
import { buildFolderMailSource } from "./folder-source.ts";
import { buildProgramMailSource } from "./program-source.ts";

export type { MailSource };

export function buildMailSource(options: {
  readonly config: MailConfig;
  readonly environment: Readonly<Record<string, string | undefined>>;
  readonly clock: () => number;
  readonly programs: ProgramsCapability;
  readonly gogExecutable: ParsedPath | null;
  readonly maxSearchPages?: number;
}): MailSource {
  const { provider } = options.config;
  switch (provider.kind) {
    case "gog":
      return buildProgramMailSource({
        provider,
        directSchoolDomains: options.config.directSchoolDomains,
        environment: options.environment,
        programs: options.programs,
        gogExecutable: options.gogExecutable,
        ...(options.maxSearchPages === undefined
          ? {}
          : { maxSearchPages: options.maxSearchPages }),
      });
    case "eml-folder":
      return buildFolderMailSource({
        provider,
      });
    default: {
      const unhandled: never = provider;
      return unhandled;
    }
  }
}
