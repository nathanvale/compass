import { readFileSync, writeFileSync } from "node:fs";
import { createFixtureSeam, type FixtureState } from "./github-fixture-seam.ts";
import type { SettingsSeam } from "./github-seam.ts";

function recordOf(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value))
    : undefined;
}

function recordArrayOf(value: unknown): Record<string, unknown>[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.flatMap((entry) => {
    const record = recordOf(entry);
    return record === undefined ? [] : [record];
  });
}

function enabledFlagOf(value: unknown): { enabled: boolean } | undefined {
  const record = recordOf(value);
  return record !== undefined && typeof record.enabled === "boolean"
    ? { enabled: record.enabled }
    : undefined;
}

function checkRunsOf(
  value: unknown,
): { check_runs: { name: string }[] } | undefined {
  const record = recordOf(value);
  if (record === undefined || !Array.isArray(record.check_runs))
    return undefined;
  const check_runs = record.check_runs.flatMap((entry) => {
    const item = recordOf(entry);
    return item !== undefined && typeof item.name === "string"
      ? [{ name: item.name }]
      : [];
  });
  return { check_runs };
}

function workflowPermissionsOf(
  value: unknown,
): FixtureState["workflow_permissions"] {
  const workflow = recordOf(value);
  if (
    workflow === undefined ||
    typeof workflow.default_workflow_permissions !== "string" ||
    typeof workflow.can_approve_pull_request_reviews !== "boolean"
  )
    return undefined;
  return {
    default_workflow_permissions: workflow.default_workflow_permissions,
    can_approve_pull_request_reviews: workflow.can_approve_pull_request_reviews,
  };
}

function forkApprovalOf(
  value: unknown,
): FixtureState["fork_pr_contributor_approval"] {
  const record = recordOf(value);
  return record !== undefined && typeof record.approval_policy === "string"
    ? { approval_policy: record.approval_policy }
    : undefined;
}

function retentionOf(
  value: unknown,
): FixtureState["artifact_and_log_retention"] {
  const record = recordOf(value);
  return record !== undefined && typeof record.days === "number"
    ? { days: record.days }
    : undefined;
}

function pullsOf(value: unknown): FixtureState["pulls"] {
  if (!Array.isArray(value)) return undefined;
  return value.flatMap((entry) => {
    const pull = recordOf(entry);
    const head = pull === undefined ? undefined : recordOf(pull.head);
    return head !== undefined && typeof head.sha === "string"
      ? [{ head: { sha: head.sha } }]
      : [];
  });
}

function mapRecordValues<T>(
  value: unknown,
  parse: (entry: unknown) => T | undefined,
): Record<string, T> | undefined {
  const record = recordOf(value);
  if (record === undefined) return undefined;
  const entries = Object.entries(record).flatMap(([key, entry]) => {
    const parsed = parse(entry);
    return parsed === undefined ? [] : [[key, parsed] as const];
  });
  return Object.fromEntries(entries);
}

function endpointErrorOf(
  value: unknown,
): { status: number; message?: string | undefined } | undefined {
  const item = recordOf(value);
  if (item === undefined || typeof item.status !== "number") return undefined;
  return typeof item.message === "string"
    ? { status: item.status, message: item.message }
    : { status: item.status };
}

function numberOrUndefined(value: unknown): number | undefined {
  return typeof value === "number" ? value : undefined;
}

function stringOrUndefined(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function booleanOrUndefined(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

function optionalField<K extends keyof FixtureState>(
  key: K,
  value: FixtureState[K] | undefined,
): Partial<FixtureState> {
  return value === undefined ? {} : { [key]: value };
}

function parseFixtureState(raw: unknown, filePath: string): FixtureState {
  const root = recordOf(raw);
  const repository = root === undefined ? undefined : recordOf(root.repository);
  if (root === undefined || repository === undefined)
    throw new Error(
      `Fixture file ${filePath} must be a JSON object with a "repository" object. Repair: write a valid FixtureState JSON object to ${filePath}.`,
    );
  return {
    repository,
    ...optionalField("rulesets", recordArrayOf(root.rulesets)),
    ...optionalField(
      "rulesets_status",
      numberOrUndefined(root.rulesets_status),
    ),
    ...optionalField(
      "rulesets_message",
      stringOrUndefined(root.rulesets_message),
    ),
    ...optionalField(
      "vulnerability_alerts",
      enabledFlagOf(root.vulnerability_alerts),
    ),
    ...optionalField(
      "automated_security_fixes",
      enabledFlagOf(root.automated_security_fixes),
    ),
    ...optionalField(
      "private_vulnerability_reporting",
      enabledFlagOf(root.private_vulnerability_reporting),
    ),
    ...optionalField(
      "workflow_permissions",
      workflowPermissionsOf(root.workflow_permissions),
    ),
    ...optionalField(
      "fork_pr_contributor_approval",
      forkApprovalOf(root.fork_pr_contributor_approval),
    ),
    ...optionalField(
      "artifact_and_log_retention",
      retentionOf(root.artifact_and_log_retention),
    ),
    ...optionalField("check_runs", checkRunsOf(root.check_runs)),
    ...optionalField("pulls", pullsOf(root.pulls)),
    ...optionalField(
      "commit_check_runs",
      mapRecordValues(root.commit_check_runs, checkRunsOf),
    ),
    ...optionalField(
      "endpoint_errors",
      mapRecordValues(root.endpoint_errors, endpointErrorOf),
    ),
    ...optionalField("rule_suites", recordArrayOf(root.rule_suites)),
    ...optionalField(
      "rule_suite_details",
      mapRecordValues(root.rule_suite_details, recordOf),
    ),
    ...optionalField(
      "rule_suites_status",
      numberOrUndefined(root.rule_suites_status),
    ),
    ...optionalField(
      "rule_suites_message",
      stringOrUndefined(root.rule_suites_message),
    ),
    ...optionalField("ignore_writes", booleanOrUndefined(root.ignore_writes)),
  };
}

export function fileFixtureSeam(filePath: string): SettingsSeam {
  const state = parseFixtureState(
    JSON.parse(readFileSync(filePath, "utf8")),
    filePath,
  );
  return createFixtureSeam(state, () => {
    writeFileSync(filePath, `${JSON.stringify(state, null, 2)}\n`);
  });
}
