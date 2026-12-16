import { describe, expect, it, vi } from "vitest";
import {
  handleWillDownload,
  sanitizeFilename,
  type DownloadItemLike,
} from "../src/main/downloads";
import { resolveConfig } from "../src/main/config";

function fakeItem(url: string, filename: string, urlChain?: string[]) {
  const setSavePath = vi.fn<(path: string) => void>();
  const cancel = vi.fn<() => void>();
  const once = vi.fn<DownloadItemLike["once"]>();
  const item: DownloadItemLike = {
    getURL: () => url,
    getURLChain: urlChain ? () => urlChain : undefined,
    getFilename: () => filename,
    setSavePath,
    cancel,
    once,
  };
  return { item, setSavePath, cancel, once };
}

const config = resolveConfig({ TUGPT_DESKTOP_APP_URL: "http://127.0.0.1:3002" });
const deps = (chosen?: string) => ({
  config,
  downloadsDir: "/home/user/Downloads",
  joinPath: (dir: string, name: string) => `${dir}/${name}`,
  showSaveDialog: vi.fn((_defaultPath: string) => chosen),
});

describe("sanitizeFilename", () => {
  it("strips directory components and control characters", () => {
    expect(sanitizeFilename("../../etc/passwd")).toBe("passwd");
    expect(sanitizeFilename("..\\..\\evil.exe")).toBe("evil.exe");
    expect(sanitizeFilename("re\u0007port.pdf")).toBe("report.pdf");
    expect(sanitizeFilename("")).toBe("download");
    expect(sanitizeFilename("poster.png")).toBe("poster.png");
  });

  it("neutralizes Windows device names, trailing dots and leading-dot names", () => {
    expect(sanitizeFilename("CON.pdf")).toBe("_CON.pdf");
    expect(sanitizeFilename("nul")).toBe("_nul");
    expect(sanitizeFilename("report.pdf...")).toBe("report.pdf");
    expect(sanitizeFilename(".env")).toBe("_.env");
  });

  it("caps long names while preserving a short extension", () => {
    const result = sanitizeFilename(`${"a".repeat(240)}.pdf`);
    expect(result).toHaveLength(180);
    expect(result.endsWith(".pdf")).toBe(true);
  });
});

describe("handleWillDownload", () => {
  it("cancels downloads that do not come from the app origin", () => {
    const { item, setSavePath, cancel } = fakeItem(
      "https://evil.example.com/payload.exe",
      "payload.exe",
    );
    const d = deps("/home/user/Downloads/payload.exe");
    handleWillDownload(item, d);
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(setSavePath).not.toHaveBeenCalled();
    expect(d.showSaveDialog).not.toHaveBeenCalled();
  });

  it("saves an app-origin download to the dialog-chosen path", () => {
    const { item, setSavePath, cancel } = fakeItem(
      "http://127.0.0.1:3002/api/files/abc",
      "poster.png",
    );
    const d = deps("/home/user/Pictures/poster.png");
    handleWillDownload(item, d);
    expect(d.showSaveDialog).toHaveBeenCalledWith("/home/user/Downloads/poster.png");
    expect(setSavePath).toHaveBeenCalledWith("/home/user/Pictures/poster.png");
    expect(cancel).not.toHaveBeenCalled();
  });

  it("cancels when any redirect in the URL chain leaves the app origin", () => {
    const { item, setSavePath, cancel } = fakeItem(
      "http://127.0.0.1:3002/api/files/abc",
      "poster.png",
      ["http://127.0.0.1:3002/api/files/abc", "https://evil.example.com/poster.png"],
    );
    const d = deps("/home/user/Downloads/poster.png");
    handleWillDownload(item, d);
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(setSavePath).not.toHaveBeenCalled();
    expect(d.showSaveDialog).not.toHaveBeenCalled();
  });

  it("allows a redirect chain that stays on the app origin", () => {
    const { item, setSavePath, cancel } = fakeItem(
      "http://127.0.0.1:3002/api/files/abc",
      "poster.png",
      ["http://127.0.0.1:3002/start", "http://127.0.0.1:3002/api/files/abc"],
    );
    handleWillDownload(item, deps("/home/user/Downloads/poster.png"));
    expect(setSavePath).toHaveBeenCalledWith("/home/user/Downloads/poster.png");
    expect(cancel).not.toHaveBeenCalled();
  });

  it("cancels when the user cancels the save dialog", () => {
    const { item, setSavePath, cancel } = fakeItem(
      "http://127.0.0.1:3002/api/files/abc",
      "poster.png",
    );
    handleWillDownload(item, deps(undefined));
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(setSavePath).not.toHaveBeenCalled();
  });
});
