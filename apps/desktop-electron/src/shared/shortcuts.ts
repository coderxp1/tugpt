/**
 * TuGPT Desktop — shell keyboard shortcuts (pure catalog, unit-tested).
 *
 * Shortcuts are ordinary application-menu accelerators for window and
 * navigation commands. They are deliberately NOT global shortcuts: the
 * shell never listens for keys while another application is in front,
 * and it does not claim content-level keys (new chat, search, composer
 * actions) that belong to the TuGPT web application.
 *
 * The catalog also excludes developer-tools, reload-bypass and any
 * shell/filesystem command. Adding a shortcut means adding a reviewed
 * row here plus a main-process menu action of the same id.
 */

export type ShellShortcutAction =
  | "back"
  | "forward"
  | "reload"
  | "force-reload"
  | "zoom-in"
  | "zoom-out"
  | "zoom-reset"
  | "toggle-full-screen"
  | "minimize"
  | "close-window"
  | "quit";

export interface ShellShortcut {
  id: ShellShortcutAction;
  label: string;
  accelerator: string;
  action: ShellShortcutAction;
}

export const SHELL_SHORTCUTS: readonly ShellShortcut[] = [
  { id: "back", label: "Back", accelerator: "Alt+Left", action: "back" },
  { id: "forward", label: "Forward", accelerator: "Alt+Right", action: "forward" },
  { id: "reload", label: "Reload", accelerator: "CmdOrCtrl+R", action: "reload" },
  {
    id: "force-reload",
    label: "Force Reload",
    accelerator: "CmdOrCtrl+Shift+R",
    action: "force-reload",
  },
  { id: "zoom-in", label: "Zoom In", accelerator: "CmdOrCtrl+Plus", action: "zoom-in" },
  { id: "zoom-out", label: "Zoom Out", accelerator: "CmdOrCtrl+-", action: "zoom-out" },
  { id: "zoom-reset", label: "Reset Zoom", accelerator: "CmdOrCtrl+0", action: "zoom-reset" },
  {
    id: "toggle-full-screen",
    label: "Toggle Full Screen",
    accelerator: "F11",
    action: "toggle-full-screen",
  },
  { id: "minimize", label: "Minimize", accelerator: "CmdOrCtrl+M", action: "minimize" },
  {
    id: "close-window",
    label: "Close Window",
    accelerator: "CmdOrCtrl+W",
    action: "close-window",
  },
  { id: "quit", label: "Quit TuGPT", accelerator: "CmdOrCtrl+Q", action: "quit" },
] as const;

export function shortcutFor(action: ShellShortcutAction): ShellShortcut {
  const found = SHELL_SHORTCUTS.find((shortcut) => shortcut.action === action);
  if (!found) throw new Error(`Unknown shell shortcut action: ${action}`);
  return found;
}
