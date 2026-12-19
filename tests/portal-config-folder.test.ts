import { afterAll, describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { join } from "node:path";
import {
  configFolderPath,
  portalFolderPath,
} from "../src/commands/portal-config.ts";
import { testFolder } from "./support/test-folder.ts";

const root = testFolder("compass-folder-");
const home = join(root, "home");
const xdgConfig = join(root, "xdg-config");
const xdgState = join(root, "xdg-state");

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("default folders sit under the nathanvale.com owner folder", () => {
  test("config folder defaults to XDG_CONFIG_HOME/nathanvale.com/compass", () => {
    expect(configFolderPath({ XDG_CONFIG_HOME: xdgConfig })).toEqual({
      ok: true,
      value: join(xdgConfig, "nathanvale.com", "compass"),
    });
  });

  test("config folder falls back to HOME/.config/nathanvale.com/compass", () => {
    expect(configFolderPath({ HOME: home })).toEqual({
      ok: true,
      value: join(home, ".config", "nathanvale.com", "compass"),
    });
  });

  test("state folder defaults to XDG_STATE_HOME/nathanvale.com/compass", () => {
    expect(portalFolderPath({ XDG_STATE_HOME: xdgState })).toEqual({
      ok: true,
      value: join(xdgState, "nathanvale.com", "compass"),
    });
  });

  test("state folder falls back to HOME/.local/state/nathanvale.com/compass", () => {
    expect(portalFolderPath({ HOME: home })).toEqual({
      ok: true,
      value: join(home, ".local", "state", "nathanvale.com", "compass"),
    });
  });

  test("COMPASS_CONFIG_DIR and COMPASS_STATE_DIR still override the defaults", () => {
    const configOverride = join(root, "override-config");
    const stateOverride = join(root, "override-state");
    const environment = {
      XDG_CONFIG_HOME: xdgConfig,
      XDG_STATE_HOME: xdgState,
      COMPASS_CONFIG_DIR: configOverride,
      COMPASS_STATE_DIR: stateOverride,
    };
    expect(configFolderPath(environment)).toEqual({
      ok: true,
      value: configOverride,
    });
    expect(portalFolderPath(environment)).toEqual({
      ok: true,
      value: stateOverride,
    });
  });
});
