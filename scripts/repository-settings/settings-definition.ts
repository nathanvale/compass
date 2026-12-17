import { join } from "node:path";
import { readBoundedFileText } from "./github-seam.ts";
import {
  type BypassActor,
  compareText,
  definitionError,
  isPlainRecord,
  ownField,
  parseAllowedText,
  parseBypassActor,
  parseRequiredReviewer,
  readText,
  type RequiredReviewer,
  SETTINGS_DEFINITION_FILE,
  unknownList,
} from "./ruleset-record.ts";

export {
  type BypassActor,
  compareText,
  isPlainRecord,
  ownField,
  readText,
  type RequiredReviewer,
  SETTINGS_DEFINITION_FILE,
  unknownList,
};

const maxSettingsDefinitionBytes = 256 * 1024;

export type FeatureState = "enabled" | "disabled";

export type RepositoryFields = {
  readonly allow_merge_commit: boolean;
  readonly allow_squash_merge: boolean;
  readonly allow_rebase_merge: boolean;
  readonly allow_auto_merge: boolean;
  readonly delete_branch_on_merge: boolean;
  readonly allow_update_branch: boolean;
  readonly squash_merge_commit_title: string;
  readonly squash_merge_commit_message: string;
  readonly has_wiki: boolean;
  readonly has_projects: boolean;
  readonly secret_scanning: FeatureState;
  readonly secret_scanning_push_protection: FeatureState;
};

export type AdvisoryFields = {
  readonly vulnerability_alerts: boolean;
  readonly automated_security_fixes: boolean;
  readonly private_vulnerability_reporting: boolean;
};

export type WorkflowPermission = "read" | "write";

const contributorApprovalPolicies = [
  "first_time_contributors_new_to_github",
  "first_time_contributors",
  "all_external_contributors",
] as const;
export type ContributorApprovalPolicy =
  (typeof contributorApprovalPolicies)[number];

export function isContributorApprovalPolicy(
  value: unknown,
): value is ContributorApprovalPolicy {
  return (
    value === "first_time_contributors_new_to_github" ||
    value === "first_time_contributors" ||
    value === "all_external_contributors"
  );
}

export type ActionsFields = {
  readonly default_workflow_permissions: WorkflowPermission;
  readonly can_approve_pull_request_reviews: boolean;
  readonly fork_pr_contributor_approval: ContributorApprovalPolicy;
  readonly artifact_and_log_retention_days: number;
};

export type PullRequestParameters = {
  readonly allowed_merge_methods: readonly string[];
  readonly dismiss_stale_reviews_on_push: boolean;
  readonly require_code_owner_review: boolean;
  readonly require_last_push_approval: boolean;
  readonly required_approving_review_count: number;
  readonly required_review_thread_resolution: boolean;
  readonly required_reviewers: readonly RequiredReviewer[];
};

export type ReviewParameters = {
  readonly review_draft_pull_requests: boolean;
  readonly review_on_push: boolean;
};

export type RulesetDefinition = {
  readonly name: string;
  readonly target: string;
  readonly enforcement: string;
  readonly bypass_actors: readonly BypassActor[];
  readonly conditions: {
    readonly ref_name: {
      readonly include: readonly string[];
      readonly exclude: readonly string[];
    };
  };
  readonly required_status_checks_integration_id: number;
  readonly strict_required_status_checks_policy: boolean;
  readonly do_not_enforce_on_create: boolean;
  readonly pull_request: PullRequestParameters;
  readonly copilot_code_review: ReviewParameters;
};

export type SettingsDefinition = {
  readonly repository: RepositoryFields;
  readonly security: AdvisoryFields;
  readonly actions: ActionsFields;
  readonly ruleset: RulesetDefinition;
  readonly manual_checklist: readonly string[];
};

export type RequiredCheck = {
  readonly context: string;
  readonly integration_id: number;
};

export type RulesetRule =
  | { readonly type: "deletion" }
  | { readonly type: "non_fast_forward" }
  | {
      readonly type: "pull_request";
      readonly parameters: PullRequestParameters;
    }
  | {
      readonly type: "required_status_checks";
      readonly parameters: {
        readonly do_not_enforce_on_create: boolean;
        readonly strict_required_status_checks_policy: boolean;
        readonly required_status_checks: readonly RequiredCheck[];
      };
    }
  | {
      readonly type: "copilot_code_review";
      readonly parameters: ReviewParameters;
    };

export type RulesetRecord = {
  readonly name: string;
  readonly target: string;
  readonly enforcement: string;
  readonly bypass_actors: readonly BypassActor[];
  readonly conditions: RulesetDefinition["conditions"];
  readonly rules: readonly RulesetRule[];
};

function isNonNegativeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function recordObject(value: unknown, label: string): Record<string, unknown> {
  if (!isPlainRecord(value))
    throw definitionError(
      `${label} must be a JSON object`,
      `restore ${SETTINGS_DEFINITION_FILE} from the template`,
    );
  return Object.fromEntries(Object.entries(value));
}

function sectionReader(object: Record<string, unknown>, section: string) {
  return {
    bool(key: string): boolean {
      const value = object[key];
      if (typeof value !== "boolean")
        throw definitionError(
          `${section}.${key} must be a boolean`,
          `set ${section}.${key} to true or false`,
        );
      return value;
    },
    str(key: string): string {
      const value = object[key];
      if (typeof value !== "string" || value.trim() === "")
        throw definitionError(
          `${section}.${key} must be a non-empty string`,
          `set ${section}.${key}`,
        );
      return value;
    },
    int(key: string): number {
      const value = object[key];
      if (!isNonNegativeInt(value))
        throw definitionError(
          `${section}.${key} must be a non-negative integer`,
          `set ${section}.${key}`,
        );
      return value;
    },
    posInt(key: string): number {
      const value = object[key];
      if (!isNonNegativeInt(value) || value === 0)
        throw definitionError(
          `${section}.${key} must be a positive integer`,
          `set ${section}.${key} to a positive integer`,
        );
      return value;
    },
    feature: (key: string): FeatureState =>
      parseAllowedText(
        object[key],
        ["enabled", "disabled"],
        `${section}.${key}`,
      ),
    permission: (key: string): WorkflowPermission =>
      parseAllowedText(object[key], ["read", "write"], `${section}.${key}`),
    forkApproval: (key: string): ContributorApprovalPolicy =>
      parseAllowedText(
        object[key],
        contributorApprovalPolicies,
        `${section}.${key}`,
      ),
  };
}

function requireStringList(value: unknown, label: string): readonly string[] {
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string"))
    throw definitionError(
      `${label} must be an array of strings`,
      `fix ${label}`,
    );
  return value.filter((item): item is string => typeof item === "string");
}

function requireTypedArray<T>(
  value: unknown,
  label: string,
  parseItem: (entry: unknown, itemLabel: string) => T,
): readonly T[] {
  if (!Array.isArray(value))
    throw definitionError(`${label} must be an array`, `fix ${label}`);
  return Array.from<unknown>(value).map((entry, index) =>
    parseItem(entry, `${label}[${String(index)}]`),
  );
}

function parseSettingsDefinition(raw: unknown): SettingsDefinition {
  const root = recordObject(raw, SETTINGS_DEFINITION_FILE);
  const rulesetObj = recordObject(root["ruleset"], "ruleset");
  const refName = recordObject(
    recordObject(rulesetObj["conditions"], "ruleset.conditions")["ref_name"],
    "ruleset.conditions.ref_name",
  );
  const prObj = recordObject(
    rulesetObj["pull_request"],
    "ruleset.pull_request",
  );
  const sec = (parent: Record<string, unknown>, key: string, label = key) =>
    sectionReader(recordObject(parent[key], label), label);
  const repo = sec(root, "repository");
  const security = sec(root, "security");
  const actions = sec(root, "actions");
  const ruleset = sectionReader(rulesetObj, "ruleset");
  const pr = sectionReader(prObj, "ruleset.pull_request");
  const copilot = sec(
    rulesetObj,
    "copilot_code_review",
    "ruleset.copilot_code_review",
  );
  return {
    repository: {
      allow_merge_commit: repo.bool("allow_merge_commit"),
      allow_squash_merge: repo.bool("allow_squash_merge"),
      allow_rebase_merge: repo.bool("allow_rebase_merge"),
      allow_auto_merge: repo.bool("allow_auto_merge"),
      delete_branch_on_merge: repo.bool("delete_branch_on_merge"),
      allow_update_branch: repo.bool("allow_update_branch"),
      squash_merge_commit_title: repo.str("squash_merge_commit_title"),
      squash_merge_commit_message: repo.str("squash_merge_commit_message"),
      has_wiki: repo.bool("has_wiki"),
      has_projects: repo.bool("has_projects"),
      secret_scanning: repo.feature("secret_scanning"),
      secret_scanning_push_protection: repo.feature(
        "secret_scanning_push_protection",
      ),
    },
    security: {
      vulnerability_alerts: security.bool("vulnerability_alerts"),
      automated_security_fixes: security.bool("automated_security_fixes"),
      private_vulnerability_reporting: security.bool(
        "private_vulnerability_reporting",
      ),
    },
    actions: {
      default_workflow_permissions: actions.permission(
        "default_workflow_permissions",
      ),
      can_approve_pull_request_reviews: actions.bool(
        "can_approve_pull_request_reviews",
      ),
      fork_pr_contributor_approval: actions.forkApproval(
        "fork_pr_contributor_approval",
      ),
      artifact_and_log_retention_days: actions.posInt(
        "artifact_and_log_retention_days",
      ),
    },
    ruleset: {
      name: ruleset.str("name"),
      target: ruleset.str("target"),
      enforcement: ruleset.str("enforcement"),
      bypass_actors: requireTypedArray(
        rulesetObj["bypass_actors"],
        "ruleset.bypass_actors",
        parseBypassActor,
      ),
      conditions: {
        ref_name: {
          include: requireStringList(
            refName["include"],
            "ruleset.conditions.ref_name.include",
          ),
          exclude: requireStringList(
            refName["exclude"],
            "ruleset.conditions.ref_name.exclude",
          ),
        },
      },
      required_status_checks_integration_id: ruleset.int(
        "required_status_checks_integration_id",
      ),
      strict_required_status_checks_policy: ruleset.bool(
        "strict_required_status_checks_policy",
      ),
      do_not_enforce_on_create: ruleset.bool("do_not_enforce_on_create"),
      pull_request: {
        allowed_merge_methods: requireStringList(
          prObj["allowed_merge_methods"],
          "ruleset.pull_request.allowed_merge_methods",
        ),
        dismiss_stale_reviews_on_push: pr.bool("dismiss_stale_reviews_on_push"),
        require_code_owner_review: pr.bool("require_code_owner_review"),
        require_last_push_approval: pr.bool("require_last_push_approval"),
        required_approving_review_count: pr.int(
          "required_approving_review_count",
        ),
        required_review_thread_resolution: pr.bool(
          "required_review_thread_resolution",
        ),
        required_reviewers: requireTypedArray(
          prObj["required_reviewers"],
          "ruleset.pull_request.required_reviewers",
          parseRequiredReviewer,
        ),
      },
      copilot_code_review: {
        review_draft_pull_requests: copilot.bool("review_draft_pull_requests"),
        review_on_push: copilot.bool("review_on_push"),
      },
    },
    manual_checklist: requireStringList(
      root["manual_checklist"],
      "manual_checklist",
    ),
  };
}

export function readSettingsDefinition(root: string): SettingsDefinition {
  const text = readBoundedFileText(
    join(root, SETTINGS_DEFINITION_FILE),
    maxSettingsDefinitionBytes,
    SETTINGS_DEFINITION_FILE,
  );
  if (text === undefined)
    throw new Error(
      `${SETTINGS_DEFINITION_FILE} is missing from ${root}. Repair: restore ${SETTINGS_DEFINITION_FILE} from the template.`,
    );
  const parsed: unknown = JSON.parse(text);
  return parseSettingsDefinition(parsed);
}

export function mergeConflictError(
  definition: SettingsDefinition,
): string | undefined {
  const { repository: r, ruleset } = definition;
  const sortedRepo = [
    ...(r.allow_merge_commit ? ["merge"] : []),
    ...(r.allow_squash_merge ? ["squash"] : []),
    ...(r.allow_rebase_merge ? ["rebase"] : []),
  ].sort(compareText);
  const rulesetMethods = [...ruleset.pull_request.allowed_merge_methods].sort(
    compareText,
  );
  if (
    sortedRepo.length === rulesetMethods.length &&
    sortedRepo.every((method, index) => method === rulesetMethods[index])
  )
    return undefined;
  return `Repository merge methods (${sortedRepo.join(", ") || "none"}) disagree with ruleset pull_request.allowed_merge_methods (${rulesetMethods.join(", ") || "none"}). Repair: align allow_merge_commit, allow_squash_merge, allow_rebase_merge and ruleset.pull_request.allowed_merge_methods in ${SETTINGS_DEFINITION_FILE}.`;
}

export function targetRulesetRecord(
  definition: SettingsDefinition,
  checkContexts: readonly string[],
): RulesetRecord {
  const { ruleset } = definition;
  const { pull_request: pr, copilot_code_review: copilot } = ruleset;
  const checks = [...checkContexts].sort(compareText).map((context) => ({
    context,
    integration_id: ruleset.required_status_checks_integration_id,
  }));
  const rules: RulesetRule[] = [
    { type: "copilot_code_review", parameters: { ...copilot } },
    { type: "deletion" },
    { type: "non_fast_forward" },
    {
      type: "pull_request",
      parameters: {
        ...pr,
        allowed_merge_methods: [...pr.allowed_merge_methods].sort(compareText),
        required_reviewers: pr.required_reviewers.map((entry) => ({
          file_patterns: [...entry.file_patterns],
          minimum_approvals: entry.minimum_approvals,
          reviewer: { ...entry.reviewer },
        })),
      },
    },
    {
      type: "required_status_checks",
      parameters: {
        do_not_enforce_on_create: ruleset.do_not_enforce_on_create,
        strict_required_status_checks_policy:
          ruleset.strict_required_status_checks_policy,
        required_status_checks: checks,
      },
    },
  ];
  return {
    name: ruleset.name,
    target: ruleset.target,
    enforcement: ruleset.enforcement,
    bypass_actors: ruleset.bypass_actors.map((actor) => ({ ...actor })),
    conditions: {
      ref_name: {
        include: [...ruleset.conditions.ref_name.include],
        exclude: [...ruleset.conditions.ref_name.exclude],
      },
    },
    rules,
  };
}
