const LOCK_COMMAND =
  "mise lock bun --platform linux-x64,linux-arm64,macos-arm64" as const;

export type ToolchainDiagnosticId =
  | "D1"
  | "D2"
  | "D3"
  | "D4"
  | "D5"
  | "D6"
  | "D7"
  | "D8"
  | "D9"
  | "D10"
  | "D11"
  | "D12"
  | "D15"
  | "D21"
  | "D22"
  | "D23"
  | "D24"
  | "D25"
  | "D26"
  | "D27";

export type ToolchainSeverity = "FAIL" | "WARN";

export type ToolchainDiagnostic = {
  readonly id: ToolchainDiagnosticId;
  readonly severity: ToolchainSeverity;
  readonly check: string;
  readonly summary: string;
  readonly repair: string;
};

export const TOOLCHAIN_DIAGNOSTICS = {
  D1: {
    id: "D1",
    severity: "WARN",
    check: "mise",
    summary: "mise is not installed",
    repair: "install mise, then run mise install --locked.",
  },
  D2: {
    id: "D2",
    severity: "WARN",
    check: "mise",
    summary: "mise is older than min_version",
    repair: "run mise self-update or upgrade mise with your package manager.",
  },
  D3: {
    id: "D3",
    severity: "WARN",
    check: "bun",
    summary: "active Bun is outside mise",
    repair:
      "run commands as mise exec -- <command>, or put mise shims ahead of other Bun installs on PATH.",
  },
  D4: {
    id: "D4",
    severity: "FAIL",
    check: "bun",
    summary: "active Bun is outside the Support floor range",
    repair: "run mise install --locked.",
  },
  D5: {
    id: "D5",
    severity: "WARN",
    check: "bun",
    summary: "active Bun differs from the mise.toml Toolchain pin",
    repair:
      "run commands as mise exec -- <command> to use the pinned Bun, or keep testing above the pin.",
  },
  D6: {
    id: "D6",
    severity: "FAIL",
    check: "bun",
    summary:
      "devEngines.packageManager.version Support floor is missing, malformed, or incompatible with the mise.toml pin",
    repair:
      'set devEngines.packageManager in package.json to { "name": "bun", "version": ">=<floor>", "onFail": "error" } so it includes the mise.toml bun pin.',
  },
  D7: {
    id: "D7",
    severity: "FAIL",
    check: "mise-lock",
    summary: "mise.lock is missing",
    repair: `run ${LOCK_COMMAND}.`,
  },
  D8: {
    id: "D8",
    severity: "FAIL",
    check: "mise-lock",
    summary: "mise.lock Bun version differs from mise.toml",
    repair: `run ${LOCK_COMMAND}.`,
  },
  D9: {
    id: "D9",
    severity: "FAIL",
    check: "mise-lock",
    summary: "mise.lock lacks a required platform or checksum",
    repair: `run ${LOCK_COMMAND}.`,
  },
  D10: {
    id: "D10",
    severity: "FAIL",
    check: "mise-config",
    summary: "mise config holds a key or template that needs trust",
    repair: "move it to mise.local.toml or run mise trust.",
  },
  D11: {
    id: "D11",
    severity: "FAIL",
    check: "toolchain-drift",
    summary:
      "a Bun version appears outside mise.toml, mise.lock, the Support floor, and the fixture list",
    repair:
      "remove the hardcoded Bun version or read it from mise.toml instead.",
  },
  D12: {
    id: "D12",
    severity: "FAIL",
    check: "workflow",
    summary:
      "workflow uses setup-bun, names a Bun version, or misconfigures jdx/mise-action",
    repair:
      "use jdx/mise-action@v5 with version equal to min_version and cache: false.",
  },
  D15: {
    id: "D15",
    severity: "FAIL",
    check: "workflow",
    summary: "jdx/mise-action step lacks its D15 failure reporting step",
    repair: `add an id on jdx/mise-action@v5 and a failure step printing D15 and ${LOCK_COMMAND}.`,
  },
  D21: {
    id: "D21",
    severity: "FAIL",
    check: "mise-config",
    summary:
      "mise.toml holds unexpected keys or tools, or .config/mise.toml declares bun",
    repair: "move the tool to .config/mise.toml, or move bun to mise.toml.",
  },
  D22: {
    id: "D22",
    severity: "FAIL",
    check: "mise-config",
    summary: "mise.toml bun pin is not an exact x.y.z version",
    repair: 'write an exact version such as "1.4.5" in mise.toml.',
  },
  D23: {
    id: "D23",
    severity: "FAIL",
    check: "mise-config",
    summary: "mise config is not valid TOML",
    repair: "fix the TOML syntax in the named file.",
  },
  D24: {
    id: "D24",
    severity: "FAIL",
    check: "mise",
    summary: "mise --version output cannot be read as a version",
    repair: "reinstall mise.",
  },
  D25: {
    id: "D25",
    severity: "FAIL",
    check: "mise",
    summary: "a mise command timed out",
    repair: "rerun; check the network for install and lock.",
  },
  D26: {
    id: "D26",
    severity: "FAIL",
    check: "bunfig",
    summary: "a bunfig.toml lets Bun read an env file from the working folder",
    repair:
      "write env = false as the first line of the named bunfig.toml, above every [section]; a command that needs an env file passes --env-file.",
  },
  D27: {
    id: "D27",
    severity: "FAIL",
    check: "workflow",
    summary:
      "workflow or action file is not valid YAML or is not a YAML mapping",
    repair:
      "fix the YAML syntax in the named workflow or action file so its root value is a mapping.",
  },
} as const satisfies Record<ToolchainDiagnosticId, ToolchainDiagnostic>;
