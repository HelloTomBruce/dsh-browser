// 宿主 Config schema(schemastery)契约测试:
// 平台 settings 服务靠 runtime.Config 的 volatile 字段生成共享镜像
// (docs/cookbook/adding-a-settings-card),schema 形状直接决定配置面板的
// 可用字段与默认值,回归必须守住。
import { describe, expect, it } from "vitest";
import { Config } from "../src/lib/config-schema.js";

/** volatile 包装({ get(): T })判定。 */
function isVolatileRef(value: unknown): value is { get(): unknown } {
  return typeof value === "object" && value !== null && typeof (value as { get?: unknown }).get === "function";
}

const VOLATILE_KEYS = [
  "channel",
  "headless",
  "userDataDir",
  "viewport",
  "timeoutMs",
  "confirmMode",
  "screenshotMaxAgeDays",
  "screenshotMaxCount",
] as const;

describe("宿主 Config schema", () => {
  it("GUI 可编辑字段全部是 volatile(进平台设置镜像)", () => {
    const parsed = Config({});
    for (const key of VOLATILE_KEYS) {
      expect(isVolatileRef(parsed[key]), `${key} 应为 Volatile 包装`).toBe(true);
    }
  });

  it("toolset 不进 schema(fiber 级静态,只经 patch 修改)", () => {
    const parsed = Config({ toolset: "core" });
    // 未知键原样透传(不由 schema 管理),但绝不标记 volatile。
    expect(parsed.toolset).toBe("core");
    expect(isVolatileRef(parsed.toolset)).toBe(false);
  });

  it("默认值与契约一致", () => {
    const parsed = Config({});
    const get = (key: string) => (parsed[key] as { get(): unknown }).get();
    expect(get("channel")).toBe("auto");
    expect(get("headless")).toBe(false);
    expect(get("userDataDir")).toBe("");
    expect(get("timeoutMs")).toBe(30000);
    expect(get("confirmMode")).toBe("off");
    expect(get("screenshotMaxAgeDays")).toBe(7);
    expect(get("screenshotMaxCount")).toBe(200);
    expect(get("viewport")).toBeUndefined();
  });

  it("viewport 接受 window 与 { width, height };非法值严格拒绝(响亮失败)", () => {
    const win = Config({ viewport: "window" });
    expect((win.viewport as { get(): unknown }).get()).toBe("window");
    const custom = Config({ viewport: { width: 1920, height: 1080 } });
    expect((custom.viewport as { get(): unknown }).get()).toEqual({ width: 1920, height: 1080 });
    // 严格校验:非法视口值抛错(与改动前 resolveConfig 的响亮失败一致)。
    expect(() => Config({ viewport: "fullscreen" })).toThrow();
    expect(() => Config({ viewport: { width: 0, height: 1080 } })).toThrow();
  });

  it("未知配置键原样透传(兼容 profiles/maxTextChars 等 patch-only 键)", () => {
    const parsed = Config({ maxTextChars: 12345, profiles: { work: {} }, custom: "x" });
    expect(parsed.maxTextChars).toBe(12345);
    expect(parsed.profiles).toEqual({ work: {} });
    expect(parsed.custom).toBe("x");
  });

  it("非法字段值严格抛错(Host 据此拒绝非法 volatile 写入)", () => {
    expect(() => Config({ timeoutMs: "soon" })).toThrow();
    expect(() => Config({ timeoutMs: 0 })).toThrow();
    expect(() => Config({ timeoutMs: 1.5 })).toThrow();
    expect(() => Config({ headless: "yes" })).toThrow();
    expect(() => Config({ channel: "firefox" })).toThrow();
    expect(() => Config({ screenshotMaxAgeDays: -1 })).toThrow();
  });

  it("可序列化(toJSON 供平台 describe 镜像计算 revision)", () => {
    expect(() => Config.toJSON()).not.toThrow();
  });
});
