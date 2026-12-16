import { describe, expect, it } from "vitest";
import { SHELL_SHORTCUTS, shortcutFor } from "../src/shared/shortcuts";

describe("shell shortcut catalog", () => {
  it("has unique ids and accelerators", () => {
    expect(new Set(SHELL_SHORTCUTS.map((s) => s.id)).size).toBe(SHELL_SHORTCUTS.length);
    expect(new Set(SHELL_SHORTCUTS.map((s) => s.accelerator)).size).toBe(
      SHELL_SHORTCUTS.length,
    );
  });

  it("covers navigation, zoom and standard window actions", () => {
    expect(SHELL_SHORTCUTS.map((s) => s.action).sort()).toEqual([
      "back",
      "close-window",
      "force-reload",
      "forward",
      "minimize",
      "quit",
      "reload",
      "toggle-full-screen",
      "zoom-in",
      "zoom-out",
      "zoom-reset",
    ]);
    expect(shortcutFor("reload").accelerator).toBe("CmdOrCtrl+R");
    expect(shortcutFor("quit").label).toBe("Quit TuGPT");
  });

  it("contains no global, developer-tools or execution shortcuts", () => {
    const serialized = JSON.stringify(SHELL_SHORTCUTS).toLowerCase();
    expect(serialized).not.toContain("global");
    expect(serialized).not.toContain("devtools");
    expect(serialized).not.toContain("f12");
    expect(serialized).not.toContain("shift+i");
    expect(serialized).not.toContain("shift+j");
    expect(serialized).not.toContain("exec");
    expect(serialized).not.toContain("shell");
  });
});
