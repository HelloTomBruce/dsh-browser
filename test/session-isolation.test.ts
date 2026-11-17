// 双会话交错隔离测试(P1 scope=session,设计文档 §7 session-isolation):
// 模拟 register.ts 包装层 runInNs(resolveNsKey(exec, config)) 的调用语义,
// 用 fake page 注入 per-ns profile 状态,验证:标签表互不可见、activePage
// 互不抢夺、profile 切换互不影响、network/history 隔离、同一 SessionId
// 状态延续(resume 语义)、无 agent 上下文落 shared 桶不污染会话桶。
// 不启动真实浏览器(ProfileState.browser 为 null)。
import { afterEach, describe, expect, it } from "vitest";
import {
  activePage,
  addNetworkEntry,
  clearPendingLoginWait,
  currentProfileOf,
  getProfileState,
  historyOf,
  networkEntries,
  panelFocus,
  registerTabPage,
  setPendingLoginWait,
  setCurrentProfile,
  stateOf,
  tabList,
} from "../src/browser/session.js";
import {
  SHARED_NS,
  nsOf,
  nsRegistryOf,
  resolveNsKey,
  runInNs,
} from "../src/browser/session/namespace.js";
import type { BrowserConfig } from "../src/browser/types.js";
import type { Page } from "playwright-core";

const CONFIG = { scope: "session" } as BrowserConfig; // P1 默认值

const AGENT_A = "iso-sess-aaaa-1111";
const AGENT_B = "iso-sess-bbbb-2222";

/** 模拟 DSH 宿主传入的工具执行上下文(exec.agent.id 必有)。 */
const execOf = (agentId: string) =>
  ({ signal: new AbortController().signal, agent: { id: agentId } }) as any;

/** 模拟 register.ts 包装层:按 exec 解析 ns 并在 ALS 上下文内执行。 */
function asSession<T>(exec: unknown, fn: () => T): T {
  return runInNs(resolveNsKey(exec as any, CONFIG), fn);
}

/** 测试隔离:摘除非 shared 的测试命名空间。 */
afterEach(() => {
  for (const key of [...nsRegistryOf().keys()]) {
    if (key !== SHARED_NS) nsRegistryOf().delete(key);
  }
});

function makeFakePage(url: string): Page {
  const listeners: Record<string, (() => void)[]> = {};
  return {
    url: () => url,
    title: async () => "fake",
    setDefaultTimeout: () => {},
    on: (ev: string, fn: () => void) => {
      (listeners[ev] ??= []).push(fn);
    },
    isClosed: () => false,
    exposeBinding: async () => {},
    addInitScript: async () => {},
    evaluate: async () => undefined,
  } as any;
}

describe("双会话交错隔离", () => {
  it("标签表互不可见;A 的 activePage 不因 B 的开标签/切页改变", async () => {
    asSession(execOf(AGENT_A), () => {
      const state = stateOf();
      registerTabPage(state, makeFakePage("https://a.example/1"));
      registerTabPage(state, makeFakePage("https://a.example/2"));
    });
    const aActiveBefore = asSession(execOf(AGENT_A), () => stateOf().activeId);
    // B 开自己的标签并切页:不得触碰 A 的任何状态
    asSession(execOf(AGENT_B), () => {
      const state = stateOf();
      registerTabPage(state, makeFakePage("https://b.example/1"));
      state.activeId = [...state.pages.keys()][0];
    });
    const tabsA = await asSession(execOf(AGENT_A), () => tabList());
    expect(tabsA.map((t) => t.url)).toEqual(["https://a.example/1", "https://a.example/2"]);
    const tabsB = await asSession(execOf(AGENT_B), () => tabList());
    expect(tabsB.map((t) => t.url)).toEqual(["https://b.example/1"]);
    expect(asSession(execOf(AGENT_A), () => stateOf().activeId)).toBe(aActiveBefore);
    // activePage 各自指向自己的活动标签
    expect(asSession(execOf(AGENT_A), () => activePage()?.url())).toBe("https://a.example/2");
    expect(asSession(execOf(AGENT_B), () => activePage()?.url())).toBe("https://b.example/1");
  });

  it("profile use 互不影响(browser_profile 语义),profile 状态表按 ns+profile 双键隔离", () => {
    asSession(execOf(AGENT_A), () => setCurrentProfile("work"));
    expect(asSession(execOf(AGENT_B), () => currentProfileOf())).toBe("default"); // B 不跟随 A 切换
    asSession(execOf(AGENT_B), () => setCurrentProfile("personal"));
    expect(asSession(execOf(AGENT_A), () => currentProfileOf())).toBe("work");
    expect(asSession(execOf(AGENT_B), () => currentProfileOf())).toBe("personal");
    asSession(execOf(AGENT_A), () => {
      getProfileState("work").counter = 7;
    });
    // B 的同名 profile 是独立对象
    expect(asSession(execOf(AGENT_B), () => getProfileState("work").counter)).toBe(0);
    expect(asSession(execOf(AGENT_A), () => getProfileState("work").counter)).toBe(7);
  });

  it("network / history 随会话 profile 隔离(browser_network 断言互不串数据)", () => {
    asSession(execOf(AGENT_A), () => {
      addNetworkEntry("work", { url: "https://api.a.example/x", method: "GET", resourceType: "xhr", startedAt: 1 });
      historyOf("work").push({ url: "https://a.example/", title: "", ts: 1 });
    });
    expect(asSession(execOf(AGENT_B), () => networkEntries("work"))).toEqual([]);
    expect(asSession(execOf(AGENT_B), () => historyOf("work"))).toEqual([]);
    expect(asSession(execOf(AGENT_A), () => networkEntries("work"))).toHaveLength(1);
    expect(asSession(execOf(AGENT_A), () => historyOf("work"))).toHaveLength(1);
  });

  it("同一 SessionId 状态延续(resume 语义),不同 SessionId 各自新桶", () => {
    const first = asSession(execOf(AGENT_A), () => {
      stateOf().counter = 5;
      return stateOf();
    });
    // 会话 resume:同一 SessionId → 同一状态容器(登录态/标签表延续)
    const resumed = asSession(execOf(AGENT_A), () => stateOf());
    expect(resumed).toBe(first);
    expect(asSession(execOf(AGENT_B), () => stateOf())).not.toBe(first);
  });

  it("无 agent 上下文(MCP stdio / 面板端点)落 shared 桶,不污染会话桶", () => {
    const sharedState = stateOf(); // 无 ALS → shared
    expect(nsOf(SHARED_NS).profiles.get(currentProfileOf())).toBe(sharedState);
    expect(asSession(execOf(AGENT_B), () => stateOf())).not.toBe(sharedState);
  });
});

describe("实时画面焦点(panelFocus,设计文档 6.6)", () => {
  it("跟随最近活跃 ns 的活动页;页面消失回落存活次新;全部无页为 null", () => {
    asSession(execOf(AGENT_A), () => {
      registerTabPage(stateOf(), makeFakePage("https://a.example/focus"));
    });
    asSession(execOf(AGENT_B), () => {
      registerTabPage(stateOf(), makeFakePage("https://b.example/focus"));
    });
    // 明确活跃次序:A 先触碰,B 后触碰 → 焦点在 B
    nsOf(resolveNsKey(execOf(AGENT_A), CONFIG)).lastTouchAt = 1_000;
    nsOf(resolveNsKey(execOf(AGENT_B), CONFIG)).lastTouchAt = 2_000;
    let focus = panelFocus();
    expect(focus?.ns.key).toBe(AGENT_B);
    expect(focus?.page.url()).toBe("https://b.example/focus");

    // A 重新活跃 → 焦点切回 A
    nsOf(resolveNsKey(execOf(AGENT_A), CONFIG)).lastTouchAt = 3_000;
    focus = panelFocus();
    expect(focus?.ns.key).toBe(AGENT_A);

    // B 的页面消失:不影响 A 的焦点(存活过滤)
    asSession(execOf(AGENT_B), () => {
      const st = stateOf();
      st.pages.clear();
      st.activeId = null;
    });
    expect(panelFocus()?.ns.key).toBe(AGENT_A);

    // 全部无存活页 → null(画面停喂)
    asSession(execOf(AGENT_A), () => {
      const st = stateOf();
      st.pages.clear();
      st.activeId = null;
    });
    expect(panelFocus()).toBeNull();
  });

  it("人工挂起优先(R4):等待中的会话优先成为焦点,即使活跃度更旧", () => {
    asSession(execOf(AGENT_A), () => {
      registerTabPage(stateOf(), makeFakePage("https://a.example/recent"));
    });
    asSession(execOf(AGENT_B), () => {
      registerTabPage(stateOf(), makeFakePage("https://b.example/waiting"));
      setPendingLoginWait({ id: "lw-focus", instruction: "x", startedAt: Date.now() });
    });
    nsOf(resolveNsKey(execOf(AGENT_A), CONFIG)).lastTouchAt = 9_000; // A 活跃度更新
    nsOf(resolveNsKey(execOf(AGENT_B), CONFIG)).lastTouchAt = 1_000;
    const focus = panelFocus();
    expect(focus?.ns.key).toBe(AGENT_B); // 挂起优先:画面跟随等待人工的会话
    expect(focus?.page.url()).toBe("https://b.example/waiting");
    asSession(execOf(AGENT_B), () => clearPendingLoginWait());
    expect(panelFocus()?.ns.key).toBe(AGENT_A); // 挂起解除后回到活跃度规则
  });
});
