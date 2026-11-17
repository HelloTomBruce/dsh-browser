// 启动失败聚合报错测试:全部候选失败时,错误必须列出每个候选的根因,
// 不得只报最后一个候选(历史缺陷:chrome 候选因 profile SingletonLock 残留失败,
// 报错却只剩 bundled chromium 缺失,把排障引向错误方向)。
import { describe, it, expect, beforeEach, vi } from "vitest";
import { getProfileState, currentProfileOf } from "../src/browser/session.js";
import type { BrowserConfig } from "../src/browser/types.js";

// vi.mock 提升后同文件只有一个 factory 生效:用 vi.hoisted 共享失败文案
const hoisted = vi.hoisted(() => ({
  failures: {} as Record<string, string>,
}));

vi.mock("playwright-core", () => {
  const fail = (opts: any): never => {
    const label = opts.channel ?? opts.executablePath ?? "bundled";
    throw new Error(hoisted.failures[label] ?? `${label} generic failure\nCall log noise`);
  };
  return {
    chromium: {
      launchPersistentContext: async (_dir: string, opts: any) => fail(opts),
      launch: async (opts: any) => fail(opts),
    },
  };
});

const BASE: BrowserConfig = { headless: true, timeoutMs: 5000 };

beforeEach(() => {
  hoisted.failures = {};
  const state = getProfileState(currentProfileOf());
  state.pages = new Map();
  state.tabMeta?.clear();
  state.activeId = null;
  state.counter = 0;
  state.browser = null;
  state.context = null;
  state.persistent = false;
});

describe("启动失败聚合报错", () => {
  it("auto 模式全败:列出每个候选根因,首因(profile 锁)不被吞", async () => {
    hoisted.failures = {
      chrome:
        "browserType.launchPersistentContext: Failed to create a ProcessSingleton for your profile directory.\nCall log: ...",
      chromium:
        "browserType.launchPersistentContext: Executable doesn't exist at /cache/chromium-1254/chrome",
    };
    const { launchProfile } = await import("../src/browser/session.js");
    const err = await launchProfile(currentProfileOf(), {
      ...BASE,
      channel: "auto",
      userDataDir: "/tmp/dsh-launch-fail-test",
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    const msg = (err as Error).message;
    // 首因(profile 锁冲突)必须出现在报错里
    expect(msg).toContain("ProcessSingleton");
    // 每个候选带标签逐条列出(mac/linux 序:chrome → msedge → chromium → bundled)
    expect(msg).toContain("chrome:");
    expect(msg).toContain("msedge:");
    expect(msg).toContain("chromium:");
    expect(msg).toContain("bundled:");
    // 修复建议保留
    expect(msg).toContain("npx playwright install chromium");
  });

  it("显式 executablePath 单候选失败:直报该路径的错误", async () => {
    const { launchProfile } = await import("../src/browser/session.js");
    await expect(
      launchProfile(currentProfileOf(), { ...BASE, executablePath: "/nonexistent/browser" }),
    ).rejects.toThrow(/\/nonexistent\/browser: \/nonexistent\/browser generic failure/);
  });

  it("显式 channel 单候选失败:直报该 channel 的错误", async () => {
    hoisted.failures = {
      chromium: "browserType.launch: Executable doesn't exist at /cache/chromium-1254/chrome",
    };
    const { launchProfile } = await import("../src/browser/session.js");
    await expect(
      launchProfile(currentProfileOf(), { ...BASE, channel: "chromium" }),
    ).rejects.toThrow(/chromium: .*chromium-1254/);
  });
});
