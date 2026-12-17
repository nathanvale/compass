export const SETTINGS_DEFINITION_FILE = "repository-settings.json";

const bypassActorTypes = [
  "Integration",
  "OrganizationAdmin",
  "RepositoryRole",
  "Team",
  "DeployKey",
] as const;
export type BypassActorType = (typeof bypassActorTypes)[number];

const bypassModes = ["always", "pull_request", "exempt"] as const;
export type BypassMode = (typeof bypassModes)[number];

export type BypassActor = {
  readonly actor_id?: number | null;
  readonly actor_type: BypassActorType;
  readonly bypass_mode?: BypassMode;
};

export type RequiredReviewer = {
  readonly file_patterns: readonly string[];
  readonly minimum_approvals: number;
  readonly reviewer: { readonly id: number; readonly type: "Team" };
};

export function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

export function isPlainRecord(
  value: unknown,
): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function ownField(value: unknown, key: string): unknown {
  return isPlainRecord(value)
    ? Object.getOwnPropertyDescriptor(value, key)?.value
    : undefined;
}

export function readText(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

export function unknownList(value: unknown): readonly unknown[] {
  return Array.isArray(value) ? Array.from<unknown>(value) : [];
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isStringArray(value: unknown): boolean {
  return (
    Array.isArray(value) && value.every((item) => typeof item === "string")
  );
}

function isNonEmptyStringList(value: unknown): value is readonly string[] {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.every((item) => typeof item === "string" && item.trim() !== "")
  );
}

export function definitionError(detail: string, repair: string): Error {
  return new Error(
    `${SETTINGS_DEFINITION_FILE}: ${detail}. Repair: ${repair} in ${SETTINGS_DEFINITION_FILE}.`,
  );
}

export function parseAllowedText<T extends string>(
  value: unknown,
  allowed: readonly T[],
  label: string,
): T {
  const matched = allowed.find((item) => item === value);
  if (matched !== undefined) return matched;
  throw definitionError(
    `${label} must be one of ${allowed.join(", ")}`,
    `set ${label}`,
  );
}

function rejectUnknownKeys(
  value: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  label: string,
): void {
  const badKey = Object.keys(value).find((key) => !allowed.has(key));
  if (badKey !== undefined)
    throw definitionError(
      `${label} has unknown field ${JSON.stringify(badKey)}`,
      `remove ${badKey} from ${label}`,
    );
}

const bypassActorKeys = new Set(["actor_id", "actor_type", "bypass_mode"]);
const bypassActorsRequiringId = new Set<BypassActorType>([
  "Integration",
  "RepositoryRole",
  "Team",
]);

function parseOptionalActorId(
  value: unknown,
  actorType: BypassActorType,
  label: string,
): number | null | undefined {
  if (isNonNegativeInteger(value)) return value;
  const required = bypassActorsRequiringId.has(actorType);
  if ((value === undefined || value === null) && !required) return value;
  throw definitionError(
    `${label}.actor_id must be a non-negative integer${required ? ` for ${actorType}` : " or null"}`,
    `fix ${label}.actor_id`,
  );
}

export function parseBypassActor(
  value: unknown,
  label: string,
  strictKeys = true,
): BypassActor {
  if (!isPlainRecord(value))
    throw definitionError(`${label} must be a JSON object`, `fix ${label}`);
  if (strictKeys) rejectUnknownKeys(value, bypassActorKeys, label);
  const actorType = parseAllowedText(
    ownField(value, "actor_type"),
    bypassActorTypes,
    `${label}.actor_type`,
  );
  const actorId = parseOptionalActorId(
    ownField(value, "actor_id"),
    actorType,
    label,
  );
  const rawMode = ownField(value, "bypass_mode");
  const mode =
    rawMode === undefined
      ? undefined
      : parseAllowedText(rawMode, bypassModes, `${label}.bypass_mode`);
  return {
    actor_type: actorType,
    ...(actorId !== undefined ? { actor_id: actorId } : {}),
    ...(mode !== undefined ? { bypass_mode: mode } : {}),
  };
}

const requiredReviewerKeys = new Set([
  "file_patterns",
  "minimum_approvals",
  "reviewer",
]);
const reviewerRefKeys = new Set(["id", "type"]);

export function parseRequiredReviewer(
  value: unknown,
  label: string,
  strictKeys = true,
): RequiredReviewer {
  if (!isPlainRecord(value))
    throw definitionError(`${label} must be a JSON object`, `fix ${label}`);
  if (strictKeys) rejectUnknownKeys(value, requiredReviewerKeys, label);
  const patterns = ownField(value, "file_patterns");
  if (!isNonEmptyStringList(patterns))
    throw definitionError(
      `${label}.file_patterns must be a non-empty array of non-empty strings`,
      `fix ${label}.file_patterns`,
    );
  const minApprovals = ownField(value, "minimum_approvals");
  if (!isNonNegativeInteger(minApprovals))
    throw definitionError(
      `${label}.minimum_approvals must be a non-negative integer`,
      `fix ${label}.minimum_approvals`,
    );
  const reviewer = ownField(value, "reviewer");
  if (!isPlainRecord(reviewer))
    throw definitionError(
      `${label}.reviewer must be a JSON object`,
      `fix ${label}.reviewer`,
    );
  if (strictKeys)
    rejectUnknownKeys(reviewer, reviewerRefKeys, `${label}.reviewer`);
  const reviewerId = ownField(reviewer, "id");
  if (!isNonNegativeInteger(reviewerId))
    throw definitionError(
      `${label}.reviewer.id must be a non-negative integer`,
      `fix ${label}.reviewer.id`,
    );
  const reviewerType = parseAllowedText(
    ownField(reviewer, "type"),
    ["Team"],
    `${label}.reviewer.type`,
  );
  return {
    file_patterns: [...patterns],
    minimum_approvals: minApprovals,
    reviewer: { id: reviewerId, type: reviewerType },
  };
}

function isValidEntry(
  value: unknown,
  parse: (entry: unknown, label: string, strictKeys?: boolean) => unknown,
): boolean {
  try {
    parse(value, "ruleset", false);
    return true;
  } catch {
    return false;
  }
}

function pushUnique(list: string[], field: string): void {
  if (!list.includes(field)) list.push(field);
}

const pullRequestBooleanKeys = [
  "dismiss_stale_reviews_on_push",
  "require_code_owner_review",
  "require_last_push_approval",
  "required_review_thread_resolution",
] as const;

function validatePullRequestLists(
  parameters: Record<string, unknown>,
  unreadable: string[],
): void {
  const methods = ownField(parameters, "allowed_merge_methods");
  if (methods !== undefined && !isStringArray(methods)) {
    unreadable.push(
      "ruleset.rules.pull_request.parameters.allowed_merge_methods",
    );
  }
  const reviewers = ownField(parameters, "required_reviewers");
  if (
    reviewers !== undefined &&
    (!Array.isArray(reviewers) ||
      reviewers.some((entry) => !isValidEntry(entry, parseRequiredReviewer)))
  ) {
    unreadable.push("ruleset.rules.pull_request.parameters.required_reviewers");
  }
}

function validatePullRequestRule(
  parameters: unknown,
  unreadable: string[],
): void {
  const prefix = "ruleset.rules.pull_request.parameters";
  if (!isPlainRecord(parameters)) {
    unreadable.push(prefix);
    return;
  }
  for (const key of pullRequestBooleanKeys) {
    if (typeof ownField(parameters, key) !== "boolean")
      unreadable.push(`${prefix}.${key}`);
  }
  if (
    !isNonNegativeInteger(
      ownField(parameters, "required_approving_review_count"),
    )
  )
    unreadable.push(`${prefix}.required_approving_review_count`);
  validatePullRequestLists(parameters, unreadable);
}

function validateRequiredStatusCheckEntries(
  checks: readonly unknown[],
  unreadable: string[],
): void {
  const prefix =
    "ruleset.rules.required_status_checks.parameters.required_status_checks";
  for (const entry of checks) {
    if (!isPlainRecord(entry)) {
      pushUnique(unreadable, prefix);
      continue;
    }
    const context = ownField(entry, "context");
    if (typeof context !== "string" || context.trim() === "")
      pushUnique(unreadable, `${prefix}.context`);
    const integrationId = ownField(entry, "integration_id");
    if (
      integrationId !== undefined &&
      integrationId !== null &&
      !isNonNegativeInteger(integrationId)
    )
      pushUnique(unreadable, `${prefix}.integration_id`);
  }
}

function validateRequiredChecksRule(
  parameters: unknown,
  unreadable: string[],
): void {
  const prefix = "ruleset.rules.required_status_checks.parameters";
  if (!isPlainRecord(parameters)) {
    unreadable.push(prefix);
    return;
  }
  if (
    typeof ownField(parameters, "strict_required_status_checks_policy") !==
    "boolean"
  )
    unreadable.push(`${prefix}.strict_required_status_checks_policy`);
  const enforceOnCreate = ownField(parameters, "do_not_enforce_on_create");
  if (enforceOnCreate !== undefined && typeof enforceOnCreate !== "boolean")
    unreadable.push(`${prefix}.do_not_enforce_on_create`);
  const checks = ownField(parameters, "required_status_checks");
  if (!Array.isArray(checks)) {
    unreadable.push(`${prefix}.required_status_checks`);
    return;
  }
  validateRequiredStatusCheckEntries(checks, unreadable);
}

function validateCopilotRule(parameters: unknown, unreadable: string[]): void {
  const prefix = "ruleset.rules.copilot_code_review.parameters";
  if (!isPlainRecord(parameters)) {
    unreadable.push(prefix);
    return;
  }
  for (const key of ["review_draft_pull_requests", "review_on_push"]) {
    if (typeof ownField(parameters, key) !== "boolean")
      unreadable.push(`${prefix}.${key}`);
  }
}

function validateConditions(
  raw: Record<string, unknown>,
  unreadable: string[],
): void {
  const conditions = ownField(raw, "conditions");
  if (!isPlainRecord(conditions)) {
    unreadable.push("ruleset.conditions");
    return;
  }
  const refName = ownField(conditions, "ref_name");
  if (!isPlainRecord(refName)) {
    unreadable.push("ruleset.conditions.ref_name");
    return;
  }
  for (const key of ["include", "exclude"]) {
    if (!isStringArray(ownField(refName, key)))
      unreadable.push(`ruleset.conditions.ref_name.${key}`);
  }
}

export function checkLiveRuleset(raw: unknown): readonly string[] {
  const unreadable: string[] = [];
  if (!isPlainRecord(raw)) return ["ruleset"];
  const bypassActors = ownField(raw, "bypass_actors");
  if (
    !Array.isArray(bypassActors) ||
    bypassActors.some((entry) => !isValidEntry(entry, parseBypassActor))
  )
    unreadable.push("ruleset.bypass_actors");
  validateConditions(raw, unreadable);
  const rules = ownField(raw, "rules");
  if (!Array.isArray(rules)) {
    unreadable.push("ruleset.rules");
    return unreadable;
  }
  for (const rule of rules) {
    if (!isPlainRecord(rule)) {
      unreadable.push("ruleset.rules");
      continue;
    }
    const type = ownField(rule, "type");
    if (typeof type !== "string" || type.trim() === "") {
      pushUnique(unreadable, "ruleset.rules.type");
      continue;
    }
    const parameters = ownField(rule, "parameters");
    if (type === "pull_request")
      validatePullRequestRule(parameters, unreadable);
    else if (type === "required_status_checks")
      validateRequiredChecksRule(parameters, unreadable);
    else if (type === "copilot_code_review")
      validateCopilotRule(parameters, unreadable);
  }
  return unreadable;
}

function sortedStrings(value: unknown): string[] {
  return Array.isArray(value)
    ? value
        .filter((item): item is string => typeof item === "string")
        .sort(compareText)
    : [];
}

const boolField = (value: unknown, key: string): boolean =>
  Boolean(ownField(value, key));

function normalisePullRequestParameters(
  parameters: unknown,
): Record<string, unknown> {
  return {
    allowed_merge_methods: sortedStrings(
      ownField(parameters, "allowed_merge_methods"),
    ),
    dismiss_stale_reviews_on_push: boolField(
      parameters,
      "dismiss_stale_reviews_on_push",
    ),
    require_code_owner_review: boolField(
      parameters,
      "require_code_owner_review",
    ),
    require_last_push_approval: boolField(
      parameters,
      "require_last_push_approval",
    ),
    required_approving_review_count: Number(
      ownField(parameters, "required_approving_review_count") ?? 0,
    ),
    required_review_thread_resolution: boolField(
      parameters,
      "required_review_thread_resolution",
    ),
    required_reviewers: unknownList(ownField(parameters, "required_reviewers")),
  };
}

function normaliseRequiredStatusChecks(
  parameters: unknown,
): Record<string, unknown> {
  const rawChecks = unknownList(ownField(parameters, "required_status_checks"));
  const checks = rawChecks
    .map((entry) => {
      const integrationId = ownField(entry, "integration_id");
      return {
        context: readText(ownField(entry, "context")),
        integration_id:
          integrationId === undefined || integrationId === null
            ? null
            : Number(integrationId),
      };
    })
    .sort((left, right) => compareText(left.context, right.context));
  return {
    do_not_enforce_on_create: boolField(parameters, "do_not_enforce_on_create"),
    strict_required_status_checks_policy: boolField(
      parameters,
      "strict_required_status_checks_policy",
    ),
    required_status_checks: checks,
  };
}

function normaliseCopilotParameters(
  parameters: unknown,
): Record<string, unknown> {
  return {
    review_draft_pull_requests: boolField(
      parameters,
      "review_draft_pull_requests",
    ),
    review_on_push: boolField(parameters, "review_on_push"),
  };
}

function normaliseRule(rule: unknown): Record<string, unknown> {
  const type = readText(ownField(rule, "type"));
  const parameters = ownField(rule, "parameters");
  if (type === "pull_request")
    return { type, parameters: normalisePullRequestParameters(parameters) };
  if (type === "required_status_checks")
    return { type, parameters: normaliseRequiredStatusChecks(parameters) };
  if (type === "copilot_code_review")
    return { type, parameters: normaliseCopilotParameters(parameters) };
  return parameters === undefined ? { type } : { type, parameters };
}

export function rulesetRecord(raw: unknown): Record<string, unknown> {
  const refName = ownField(ownField(raw, "conditions"), "ref_name");
  const rules = unknownList(ownField(raw, "rules"))
    .map(normaliseRule)
    .sort((left, right) =>
      compareText(readText(left["type"]), readText(right["type"])),
    );
  return {
    name: readText(ownField(raw, "name")),
    target: readText(ownField(raw, "target")),
    enforcement: readText(ownField(raw, "enforcement")),
    bypass_actors: unknownList(ownField(raw, "bypass_actors")),
    conditions: {
      ref_name: {
        include: sortedStrings(ownField(refName, "include")),
        exclude: sortedStrings(ownField(refName, "exclude")),
      },
    },
    rules,
  };
}
