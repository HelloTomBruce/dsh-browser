// profile 绑定与 userDataDir 派生测试(路线 B1/B2,决策点 D6/D7):
// - applyProfileBinding:autoProfile(B2)> defaultProfile(B1)> "default",pinned 不改写;
// - resolveProfileUserDataDir / profileConfig:显式 profiles 目录 > default 名全局目录
//   > 非 default 名派生 ~/.dsh-browser/profiles/<name>(autoProfile 派生名落 auto/ 子目录);
// - env:DSH_BROWSER_DEFAULT_PROFILE 经 configFromEnv 平铺键解析。
// vi.mock playwright-core,不启动真实浏览器。
import { afterEach, describe, expect, it, vi } from "vitest";
import { homedir } from "node:os";
import { join } from "node:path";
import { launchProfile, profileConfig, resolveProfileUserDataDir, setCurrentProfile } from "../src/browser/session.js";
import {
  applyProfileBinding,
  autoProfileNameOf,
  nsOf,
  nsRegistryOf,
  runInNs,
  SHARED_NS,
  userDataDirOwnersOf,
} from "../src/browser/session/namespace.js";
import type { BrowserConfig } from "../src/browser/types.js";
import { configFromEnv } from "../src/mcp.js";
import { resolveConfig } from "../src/lib/config.js";
import { BROWSER_CONFIG_SCHEMA, BROWSER_DEFAULT_CONFIG } from "../src/lib/schema.js";

vi.mock("playwright-core", () => ({
  chromium: {
    launchPersistentContext: async () => ({ pages: () => [], close: async () => {}, on: () => {} }),
    launch: async () => ({ close: async () => {}, newPage: async () => ({}), on: () => {} }),
  },
}));

const NS_A = "pb-sess-aaaaaaaa";
const NS_B = "pb-sess-bbbbbbbb";

afterEach(() => {
  userDataDirOwnersOf().clear();
  for (const key of [...nsRegistryOf().keys()]) {
    if (key !== SHARED_NS) nsRegistryOf().delete(key);
  }
});

describe("applyProfileBinding(优先级:autoProfile > defaultProfile > default)", () => {
  it("defaultProfile 绑定到未 pinned 会话", () => {
    applyProfileBinding(NS_A, { defaultProfile: "work" } as BrowserConfig);
    expect(nsOf(NS_A).currentProfile).toBe("work");
  });

  it("无 defaultProfile(缺省 default)→ 零写入,保持初始值", () => {
    applyProfileBinding(NS_A, {} as BrowserConfig);
    expect(nsOf(NS_A).currentProfile).toBe("default");
  });

  it("pinned(browser_profile use)会话不被自动绑定改写", () => {
    runInNs(NS_A, () => setCurrentProfile("personal"));
    applyProfileBinding(NS_A, { defaultProfile: "work" } as BrowserConfig);
    expect(nsOf(NS_A).currentProfile).toBe("personal");
    expect(nsOf(NS_A).profilePinned).toBe(true);
  });

  it("autoProfile 派生 session-<短id> profile,优先于 defaultProfile", () => {
    applyProfileBinding(NS_A, { autoProfile: true, defaultProfile: "work" } as BrowserConfig);
    expect(nsOf(NS_A).currentProfile).toBe(autoProfileNameOf(NS_A));
    expect(nsOf(NS_A).currentProfile).toBe(`session-${NS_A}`);
  });

  it("autoProfile + scope=shared → 忽略(单桶语义不变),回落 defaultProfile", () => {
    applyProfileBinding(NS_A, { autoProfile: true, scope: "shared", defaultProfile: "work" } as BrowserConfig);
    expect(nsOf(NS_A).currentProfile).toBe("work");
  });

  it("autoProfile + shared 桶(stdio 无 agent 上下文)→ 忽略", () => {
    applyProfileBinding(SHARED_NS, { autoProfile: true } as BrowserConfig);
    expect(nsOf(SHARED_NS).currentProfile).toBe("default");
  });

  it("两个会话各自绑定不同 profile 互不影响", () => {
    applyProfileBinding(NS_A, { defaultProfile: "work" } as BrowserConfig);
    applyProfileBinding(NS_B, { defaultProfile: "personal" } as BrowserConfig);
    expect(nsOf(NS_A).currentProfile).toBe("work");
    expect(nsOf(NS_B).currentProfile).toBe("personal");
  });
});

describe("resolveProfileUserDataDir / profileConfig(决策点 D6 派生规则)", () => {
  it("显式 profiles[name].userDataDir 优先", () => {
    const cfg = { userDataDir: "/tmp/pb-global", profiles: { work: { userDataDir: "/tmp/pb-work" } } } as BrowserConfig;
    expect(resolveProfileUserDataDir("work", cfg)).toBe("/tmp/pb-work");
    expect(profileConfig(cfg, "work").userDataDir).toBe("/tmp/pb-work");
    // 覆盖键生效(行为契约),而非断言某键恰好缺省
    expect(profileConfig(cfg, "work").userDataDir).toBe("/tmp/pb-work");
  });

  it("default 名回落全局目录(现状不变)", () => {
    const cfg = { userDataDir: "/tmp/pb-global" } as BrowserConfig;
    expect(resolveProfileUserDataDir("default", cfg)).toBe("/tmp/pb-global");
    expect(profileConfig(cfg, "default").userDataDir).toBe("/tmp/pb-global");
  });

  it("非 default 名未显式配目录 → 派生 ~/.dsh-browser/profiles/<name>(声明与未声明一致)", () => {
    const declared = { userDataDir: "/tmp/pb-global", profiles: { work: { headless: true } } } as BrowserConfig;
    const undeclared = { userDataDir: "/tmp/pb-global" } as BrowserConfig;
    const expected = join(homedir(), ".dsh-browser", "profiles", "work");
    expect(resolveProfileUserDataDir("work", declared)).toBe(expected);
    expect(profileConfig(declared, "work").userDataDir).toBe(expected);
    expect(profileConfig(declared, "work").headless).toBe(true); // 其余覆盖键保留
    expect(profileConfig(undeclared, "work").userDataDir).toBe(expected);
  });

  it("显式空目录串 = 主动退出持久化,不派生", () => {
    const cfg = { userDataDir: "/tmp/pb-global", profiles: { work: { userDataDir: "" } } } as BrowserConfig;
    expect(profileConfig(cfg, "work").userDataDir).toBe("");
  });

  it("非持久化模式(无全局 userDataDir)→ 不派生,维持非持久化", () => {
    const cfg = { headless: true } as BrowserConfig;
    expect(resolveProfileUserDataDir("work", cfg)).toBeUndefined();
    expect(profileConfig(cfg, "work").userDataDir).toBeUndefined();
  });

  it("autoProfile 派生名(session-*)落 auto/ 子目录", () => {
    const cfg = { userDataDir: "/tmp/pb-global", autoProfile: true } as BrowserConfig;
    const name = autoProfileNameOf(NS_A);
    expect(profileConfig(cfg, name).userDataDir).toBe(join(homedir(), ".dsh-browser", "auto", NS_A));
  });

  it("两 ns 开 autoProfile 并发 → 各自 session-* 目录互不阻塞", async () => {
    const cfg = { headless: true, userDataDir: "/tmp/pb-global", autoProfile: true } as BrowserConfig;
    await runInNs(NS_A, () => {
      applyProfileBinding(NS_A, cfg);
      return launchProfile(nsOf().currentProfile, cfg);
    });
    await runInNs(NS_B, () => {
      applyProfileBinding(NS_B, cfg);
      return launchProfile(nsOf().currentProfile, cfg);
    });
    const owners = [...userDataDirOwnersOf().keys()];
    expect(owners).toHaveLength(2);
    expect(owners).toContain(join(homedir(), ".dsh-browser", "auto", NS_A));
    expect(owners).toContain(join(homedir(), ".dsh-browser", "auto", NS_B));
    expect(owners).not.toContain("/tmp/pb-global");
  });

  it("resume 延续:同 ns 重复绑定得到同一 profile 与目录(登录态跨重启保留)", () => {
    const cfg = { userDataDir: "/tmp/pb-global", autoProfile: true } as BrowserConfig;
    applyProfileBinding(NS_A, cfg);
    const name1 = nsOf(NS_A).currentProfile;
    applyProfileBinding(NS_A, cfg); // 模拟会话 resume 后的再次绑定
    expect(nsOf(NS_A).currentProfile).toBe(name1);
    expect(profileConfig(cfg, name1).userDataDir).toBe(join(homedir(), ".dsh-browser", "auto", NS_A));
  });
});

describe("并发启动:各绑定异 profile(派生目录)互不阻塞", () => {
  it("两 ns 各绑 work/personal → 各自派生目录,占用登记互不相干", async () => {
    const cfg = { headless: true, userDataDir: "/tmp/pb-global", defaultProfile: "work" } as BrowserConfig;
    await runInNs(NS_A, () => {
      applyProfileBinding(NS_A, cfg);
      return launchProfile(nsOf().currentProfile, cfg);
    });
    await runInNs(NS_B, () => {
      // 模拟另一进程:绑定 personal
      applyProfileBinding(NS_B, { ...cfg, defaultProfile: "personal" });
      return launchProfile(nsOf().currentProfile, cfg);
    });
    const owners = [...userDataDirOwnersOf().keys()];
    expect(owners).toHaveLength(2);
    expect(owners).toContain(join(homedir(), ".dsh-browser", "profiles", "work"));
    expect(owners).toContain(join(homedir(), ".dsh-browser", "profiles", "personal"));
    expect(owners).not.toContain("/tmp/pb-global"); // 全局目录无人占用
  });
});

describe("env 与默认值(DSH_BROWSER_DEFAULT_PROFILE)", () => {
  it("configFromEnv 平铺键解析 defaultProfile", () => {
    expect(configFromEnv({ DSH_BROWSER_DEFAULT_PROFILE: "work" })).toEqual({ defaultProfile: "work" });
    expect(configFromEnv({ DSH_BROWSER_AUTO_PROFILE: "true" })).toEqual({ autoProfile: true });
  });

  it("resolveConfig 合并默认值 defaultProfile=default / autoProfile=false", () => {
    const merged = resolveConfig("browser", BROWSER_CONFIG_SCHEMA, BROWSER_DEFAULT_CONFIG, {});
    expect(merged.defaultProfile).toBe("default");
    expect(merged.autoProfile).toBe(false);
  });
});

describe("R2:配置变更不得留下第二只活浏览器", () => {
  it("已有活浏览器时 applyProfileBinding 不改绑(防同 ns 双活)", async () => {
    const cfgWork = { headless: true, userDataDir: "/tmp/pb-global", defaultProfile: "work" } as BrowserConfig;
    await runInNs(NS_A, () => {
      applyProfileBinding(NS_A, cfgWork);
      return launchProfile(nsOf().currentProfile, cfgWork);
    });
    expect(nsOf(NS_A).currentProfile).toBe("work");
    // 运行期把绑定改成 personal:此时 work 的浏览器仍活着 → 不得改绑
    applyProfileBinding(NS_A, { ...cfgWork, defaultProfile: "personal" } as BrowserConfig);
    expect(nsOf(NS_A).currentProfile).toBe("work");
    const live = [...nsOf(NS_A).profiles.values()].filter((ps) => ps.browser !== null || ps.context !== null);
    expect(live).toHaveLength(1); // 仍然只有一只
  });

  it("LAUNCH_CONFIG_KEYS 覆盖 profile 绑定键(改动即关闭旧浏览器)", async () => {
    const { LAUNCH_CONFIG_KEYS } = await import("../src/index.js");
    expect(LAUNCH_CONFIG_KEYS.has("defaultProfile")).toBe(true);
    expect(LAUNCH_CONFIG_KEYS.has("autoProfile")).toBe(true);
  });
});
