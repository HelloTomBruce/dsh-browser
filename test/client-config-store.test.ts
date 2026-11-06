// 客户端配置 store(configForms 适配层)测试:
// prefsOf 快照映射(默认值/视口拆解/用户层透传)+ attach/set/unset 直通。
import { describe, expect, it } from "vitest";
import { createBrowserPrefs, prefsOf } from "../src/client/configStore.js";
import type { BrowserPrefs } from "../src/client/configStore.js";
import type { ConfigFormScope } from "@deepseek-ai/dsh-client-runtime/client";

type Snapshot = ReturnType<ConfigFormScope["getSnapshot"]>;

function snapshotOf(partial: Partial<Snapshot>): Snapshot {
  return {
    status: "ready",
    value: {},
    base: undefined,
    user: undefined,
    revision: 1,
    writable: true,
    ...partial,
  };
}

const INITIAL: BrowserPrefs = createBrowserPrefs().getSnapshot();

describe("prefsOf 快照映射", () => {
  it("loading/unavailable 透传状态,value 缺失时保留既有值", () => {
    const loading = prefsOf(snapshotOf({ status: "loading", value: undefined, writable: false }), INITIAL);
    expect(loading.status).toBe("loading");
    expect(loading.writable).toBe(false);
    expect(loading.channel).toBe("auto");

    const unavailable = prefsOf(snapshotOf({ status: "unavailable", value: undefined }), INITIAL);
    expect(unavailable.status).toBe("unavailable");
  });

  it("生效值映射:字符串/数字/布尔/枚举", () => {
    const prefs = prefsOf(
      snapshotOf({
        value: {
          channel: "chrome",
          headless: true,
          userDataDir: "/tmp/profile",
          timeoutMs: 45000,
          confirmMode: "manual",
          screenshotMaxAgeDays: 3,
          screenshotMaxCount: 50,
        },
      }),
      INITIAL,
    );
    expect(prefs.channel).toBe("chrome");
    expect(prefs.headless).toBe(true);
    expect(prefs.userDataDir).toBe("/tmp/profile");
    expect(prefs.timeoutMs).toBe("45000");
    expect(prefs.confirmMode).toBe("manual");
    expect(prefs.screenshotMaxAgeDays).toBe("3");
    expect(prefs.screenshotMaxCount).toBe("50");
  });

  it("视口拆解:缺省 / window / custom", () => {
    const plain = prefsOf(snapshotOf({ value: {} }), INITIAL);
    expect(plain.viewportMode).toBe("");

    const win = prefsOf(snapshotOf({ value: { viewport: "window" } }), INITIAL);
    expect(win.viewportMode).toBe("window");

    const custom = prefsOf(snapshotOf({ value: { viewport: { width: 1920, height: 1080 } } }), INITIAL);
    expect(custom.viewportMode).toBe("custom");
    expect(custom.viewportWidth).toBe("1920");
    expect(custom.viewportHeight).toBe("1080");
  });

  it("用户层原始覆盖原样透传(键存在 = 已覆盖)", () => {
    const prefs = prefsOf(snapshotOf({ value: {}, user: { channel: "chrome" } }), INITIAL);
    expect(prefs.user).toEqual({ channel: "chrome" });
  });
});

describe("createBrowserPrefs", () => {
  function fakeScope(snapshot: Snapshot) {
    const listeners = new Set<() => void>();
    let current = snapshot;
    const calls: Array<{ op: "set" | "unset"; field: string; value?: unknown }> = [];
    const scope: ConfigFormScope = {
      getSnapshot: () => current,
      subscribe(listener) {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
      set(field, value) {
        calls.push({ op: "set", field, value });
        current = { ...current, value: { ...(current.value as object), [field]: value } };
        for (const l of listeners) l();
        return Promise.resolve(true);
      },
      unset(field) {
        calls.push({ op: "unset", field });
        return Promise.resolve(true);
      },
    };
    return { scope, calls };
  }

  it("attach 后快照就绪并随 scope 订阅同步", async () => {
    const store = createBrowserPrefs();
    const { scope, calls } = fakeScope(snapshotOf({ value: { channel: "msedge" } }));
    const detach = store.attach(scope);
    expect(store.getSnapshot().status).toBe("ready");
    expect(store.getSnapshot().channel).toBe("msedge");

    const seen: string[] = [];
    const off = store.subscribe(() => seen.push(store.getSnapshot().channel));
    await store.set("channel", "chrome");
    expect(calls).toEqual([{ op: "set", field: "channel", value: "chrome" }]);
    expect(seen).toEqual(["chrome"]);
    off();
    detach();
  });

  it("set/unset 直通 scope;未 attach 时拒绝", async () => {
    const store = createBrowserPrefs();
    await expect(store.set("headless", true)).resolves.toBe(false);
    const { scope, calls } = fakeScope(snapshotOf({ value: {} }));
    store.attach(scope);
    await store.unset("viewport");
    expect(calls).toEqual([{ op: "unset", field: "viewport" }]);
  });
});
