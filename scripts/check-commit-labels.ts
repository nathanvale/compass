import {
  formatLabelRefusal,
  type LabelRefusal,
  labelRefusals,
  labelRepair,
  pullRequestTitleRefusals,
  type RangeCommit,
  rangeCommits,
  stagedLabelRefusals,
  stagedRepairs,
} from "./commit-labels/labels.ts";
import { entryRefusalOf, runEntry } from "./refusal-entry.ts";

type MessageFileArg =
  | { readonly kind: "none" }
  | { readonly kind: "missing-value" }
  | { readonly kind: "file"; readonly path: string };

function messageFileArgument(argv: readonly string[]): MessageFileArg {
  const at = argv.indexOf("--message-file");
  if (at === -1) return { kind: "none" };
  const path = argv[at + 1];
  if (path === undefined || path === "") return { kind: "missing-value" };
  return { kind: "file", path };
}

function checkStagedCommitLabel(root: string, messageFile: string): number {
  const staged = stagedLabelRefusals(root, messageFile, process.env);
  if (!staged.ok) {
    process.stderr.write(`commit-msg: ${staged.reason}\n`);
    return 1;
  }
  if (staged.refusals.length === 0) return 0;
  process.stderr.write(
    `commit-msg: ${staged.refusals.map(formatLabelRefusal).join("\n")}\nRepair: ${stagedRepairs.label}.\n`,
  );
  return 1;
}

function checkCommitLabels(): number {
  const root = process.cwd();
  const messageArg = messageFileArgument(process.argv.slice(2));
  if (messageArg.kind === "missing-value") {
    process.stderr.write(
      "check:commit-labels: --message-file requires a path argument. Repair: pass the commit message file path after --message-file (for example --message-file .git/COMMIT_EDITMSG), then run bun run check:commit-labels again.\n",
    );
    return 2;
  }
  if (messageArg.kind === "file")
    return checkStagedCommitLabel(root, messageArg.path);
  const base = process.env.BASE ?? "origin/main";
  const commits: readonly RangeCommit[] = rangeCommits(root, base, "HEAD");
  const refusals: readonly LabelRefusal[] = [
    ...labelRefusals(commits),
    ...pullRequestTitleRefusals({
      root,
      base,
      head: "HEAD",
      title: process.env.PR_TITLE,
    }),
  ];
  if (refusals.length === 0) return 0;
  process.stderr.write(
    `${refusals.map(formatLabelRefusal).join("\n")}\nRepair: ${labelRepair} (bun run check:commit-labels, or BASE=<commit> bun run check:commit-labels).\n`,
  );
  return 1;
}

if (import.meta.main)
  await runEntry(entryRefusalOf("check:commit-labels"), checkCommitLabels);
