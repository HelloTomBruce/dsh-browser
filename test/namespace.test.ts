// 会话命名空间(ns-core)测试:key 解析矩阵 / ALS 传播 / 状态隔离 / 生命周期边界。
// 纯状态层测试,不启动真实浏览器(ProfileState.browser 为 null 时 close 为安全空操作)。
import { afterEach, describe, expect, it } from "vitest";
import {
  SHARED_NS,
  currentNsKey,
  nsOf,
  resolveNsKey,
  runInNs,
  shortNs,
  nsRegistryOf,
} from "../src/browser/session/namespace.js";
import {
  addNetworkEntry,
  clearNetwork,
  closeAllNamespaces,
  closeBrowser,
  currentProfileOf,
  downloadsOf,
  getProfileState,
  historyOf,
  namedContextsOf,
  networkEntries,
  namespacesOf,
  profileStatesOf,
  setCurrentProfile,
  stateOf,
  setPendingConfirm,
  getPendingConfirm,
  clearPendingConfirm,
  setPendingLoginWait,
  getPendingLoginWait,
  clearPendingLoginWait,
  setPendingPick,
  getPendingPick,
  clearPendingPick,
  setPauseInstruction,
  clearPauseInstruction,
  currentPause,
  panelPendingConfirm,
  panelPendingLoginWait,
  panelPendingPick,
  resolveConfirm,
  resolveLoginWait,
  resolvePick,
  noteToolStart,
  noteToolEnd,
  activeToolCalls,
  startRecording,
  stopRecording,
  isRecording,
  lastRecordingOf,
  recordCall,
  noteAgentAction,
  agentActionRecent,
} from "../src/browser/session.js";
import { BROWSER_DEFAULT_CONFIG } from "../src/lib/schema.js";
import { configFromEnv } from "../src/mcp.js";
import type { BrowserConfig } from "../src/browser/types.js";

/** 测试隔离:摘除非 shared 的测试命名空间,并把 shared 桶协作/录制状态清零,防跨用例串扰。 */
afterEach(() => {
  for (const key of [...nsRegistryOf().keys()]) {
    if (key !== SHARED_NS) namespacesOf().delete(key);
  }
  const shared = nsOf(SHARED_NS);
  shared.collaboration.pauseState = null;
  shared.collaboration.pendingConfirm = null;
  shared.collaboration.pendingLoginWait = null;
  shared.collaboration.pendingPick = null;
  shared.collaboration.toolInFlight = 0;
  shared.recording.steps = null;
  shared.recording.lastRecording = null;
  shared.recording.lastAgentActionAt = 0;
});

const fakeExec = (agentId?: string, transportSessionId?: string) =>
  ({
    signal: new AbortController().signal,
    ...(agentId !== undefined ? { agent: { id: agentId } } : {}),
    ...(transportSessionId !== undefined ? { transportSessionId } : {}),
  }) as any;

describe("resolveNsKey — key 解析矩阵", () => {
  const config = {} as BrowserConfig;

  it("exec.agent.id(DSH 宿主会话)优先", () => {
    expect(resolveNsKey(fakeExec("session-aaaa"), config)).toBe("session-aaaa");
  });

  it("agent.id 缺失时回落 transportSessionId(MCP HTTP)", () => {
    expect(resolveNsKey(fakeExec(undefined, "mcp-http-1"), config)).toBe("mcp-http-1");
  });

  it("两者皆缺(MCP stdio / 裸调用)落 shared", () => {
    expect(resolveNsKey(undefined, config)).toBe(SHARED_NS);
    expect(resolveNsKey(fakeExec(undefined, undefined), config)).toBe(SHARED_NS);
    expect(resolveNsKey(fakeExec("", "mcp-x"), config)).toBe("mcp-x"); // 空串 agent.id 视为缺失
  });

  it("scope=shared 强制全局单桶(兼容开关)", () => {
    expect(resolveNsKey(fakeExec("session-aaaa"), { ...config, scope: "shared" })).toBe(SHARED_NS);
    expect(resolveNsKey(fakeExec("session-aaaa"), { ...config, scope: "session" })).toBe("session-aaaa");
  });
});

describe("AsyncLocalStorage 传播", () => {
  it("runInNs 内 currentNsKey 命中,外层回落 shared", () => {
    expect(currentNsKey()).toBe(SHARED_NS);
    runInNs("ns-als", () => {
      expect(currentNsKey()).toBe("ns-als");
      runInNs("ns-inner", () => {
        expect(currentNsKey()).toBe("ns-inner");
      });
      expect(currentNsKey()).toBe("ns-als");
    });
    expect(currentNsKey()).toBe(SHARED_NS);
  });

  it("异步边界传播:await 之后仍在原命名空间", async () => {
    await runInNs("ns-async", async () => {
      await new Promise((r) => setTimeout(r, 1));
      expect(currentNsKey()).toBe("ns-async");
    });
  });
});

describe("命名空间状态隔离", () => {
  it("两个 ns 的 currentProfile / namedContexts / savedForms 互不可见", () => {
    runInNs("ns-iso-a", () => {
      setCurrentProfile("work");
      namedContextsOf().set("ctx-a", { context: null as any, pageIds: new Set(), createdAt: 1 });
    });
    runInNs("ns-iso-b", () => {
      expect(currentProfileOf()).toBe("default"); // 不受 ns-a 的 profile 切换影响
      expect(namedContextsOf().has("ctx-a")).toBe(false);
      setCurrentProfile("personal");
    });
    expect(currentProfileOf("ns-iso-a")).toBe("work");
    expect(currentProfileOf("ns-iso-b")).toBe("personal");
    expect(currentProfileOf()).toBe("default");
  });

  it("profile 状态表按 ns 隔离(getProfileState / stateOf / profileStatesOf)", () => {
    runInNs("ns-state-a", () => {
      const state = getProfileState("default");
      state.counter = 42;
      expect(stateOf()).toBe(state);
    });
    runInNs("ns-state-b", () => {
      const state = getProfileState("default");
      expect(state.counter).toBe(0); // 独立对象,不是 ns-a 的 42
      expect(stateOf()).toBe(state);
      expect(state).not.toBe(profileStatesOf("ns-state-a").get("default"));
    });
  });

  it("downloads / history / network 随 profile-state 归 ns", () => {
    runInNs("ns-data-a", () => {
      addNetworkEntry("default", { url: "https://a.example/x", method: "GET", resourceType: "xhr", startedAt: 1 });
      historyOf("default").push({ url: "https://a.example/", title: "", ts: 1 });
      downloadsOf("default").push({ download: null as any, suggestedFilename: "a.zip", at: 1 });
    });
    runInNs("ns-data-b", () => {
      expect(networkEntries("default")).toEqual([]);
      expect(historyOf("default")).toEqual([]);
      expect(downloadsOf("default")).toEqual([]);
    });
    expect(networkEntries("default", nsOf("ns-data-a"))).toHaveLength(1);
    // shared 桶同样隔离于两个测试 ns
    expect(networkEntries("default")).toEqual([]);
  });

  it("clearNetwork 只清当前 ns", () => {
    runInNs("ns-clear-a", () => addNetworkEntry("default", { url: "u", method: "GET", resourceType: "xhr", startedAt: 1 }));
    runInNs("ns-clear-b", () => addNetworkEntry("default", { url: "u", method: "GET", resourceType: "xhr", startedAt: 2 }));
    runInNs("ns-clear-a", () => clearNetwork("default"));
    expect(networkEntries("default", nsOf("ns-clear-a"))).toHaveLength(0);
    expect(networkEntries("default", nsOf("ns-clear-b"))).toHaveLength(1);
  });
});

describe("协作/录制容器按 ns 隔离(P1 迁移,设计文档 6.2/6.5)", () => {
  it("登录等待/审批/点选/人工接管挂起状态按 ns 分桶,互不吞并", () => {
    runInNs("ns-col-a", () => {
      setPendingLoginWait({ id: "lw-a", instruction: "A 请登录", startedAt: 1000 });
      setPendingConfirm({ id: "cf-a", reason: "A 审批", startedAt: 1000 });
      setPendingPick({ id: "pk-a", instruction: "A 点选", startedAt: 1000 });
      setPauseInstruction("A 接管中");
    });
    runInNs("ns-col-b", () => {
      expect(getPendingLoginWait()).toBeNull();
      expect(getPendingConfirm()).toBeNull();
      expect(getPendingPick()).toBeNull();
      expect(nsOf("ns-col-b").collaboration.pauseState).toBeNull();
    });
    expect(nsOf("ns-col-a").collaboration.pendingLoginWait?.id).toBe("lw-a");
    // 清理,防泄漏到后续用例
    runInNs("ns-col-a", () => {
      clearPendingLoginWait();
      clearPendingConfirm();
      clearPendingPick();
      clearPauseInstruction();
    });
  });

  it("面板路由函数(无 ALS)跨 ns 取最近挂起;resolve 按 id 跨 ns 提交", () => {
    runInNs("ns-route-a", () => {
      setPendingLoginWait({ id: "lw-a", instruction: "A 请登录", startedAt: 1000 });
      setPendingConfirm({ id: "cf-a", reason: "A 审批", startedAt: 1000 });
      setPendingPick({ id: "pk-a", instruction: "A 点选", startedAt: 1000 });
      setPauseInstruction("A 接管中");
    });
    // 面板端点上下文(无 ALS)能看到 A 的挂起
    expect(panelPendingLoginWait()?.id).toBe("lw-a");
    expect(panelPendingConfirm()?.id).toBe("cf-a");
    expect(panelPendingPick()?.id).toBe("pk-a");
    expect(currentPause()?.instruction).toBe("A 接管中");
    // 面板提交按 id 路由到 A 的桶
    expect(resolveLoginWait("lw-a")).toBe(true);
    expect(resolveConfirm("cf-a", "denied")).toBe(true);
    expect(resolvePick("pk-a", { x: 1, y: 2, imgW: 10, imgH: 10 })).toBe(true);
    expect(resolveLoginWait("lw-其他")).toBe(false);
    expect(resolveConfirm("cf-其他", "allowed")).toBe(false);
    runInNs("ns-route-a", () => {
      expect(getPendingLoginWait()?.done).toBe(true);
      expect(getPendingConfirm()?.decision).toBe("denied");
      expect(getPendingPick()?.pick).toEqual({ x: 1, y: 2, imgW: 10, imgH: 10 });
    });
    runInNs("ns-route-a", () => {
      clearPendingLoginWait();
      clearPendingConfirm();
      clearPendingPick();
      clearPauseInstruction();
    });
  });

  it("录制 buffer / lastRecording / agent 回声窗口按 ns 分桶", () => {
    runInNs("ns-rec-a", () => {
      startRecording();
      recordCall({ tool: "browser_open", args: { url: "https://a.example/" }, ok: true, ms: 1, ts: 1 });
      noteAgentAction();
    });
    runInNs("ns-rec-b", () => {
      expect(isRecording()).toBe(false); // A 录制中,B 不在录制
      expect(agentActionRecent(Date.now())).toBe(false); // A 的回声窗口不外溢
      expect(lastRecordingOf()).toBeNull();
    });
    runInNs("ns-rec-a", () => {
      expect(isRecording()).toBe(true);
      expect(agentActionRecent(Date.now())).toBe(true);
      const steps = stopRecording();
      expect(steps).toHaveLength(1);
      expect(lastRecordingOf()).toBe(steps);
    });
    // 录制结束:两 ns 都回到未录制
    expect(isRecording()).toBe(false);
  });

  it("toolInFlight 按 ns 计数,activeToolCalls 跨 ns 聚合(面板忙碌判定)", () => {
    expect(activeToolCalls()).toBe(0);
    runInNs("ns-tif-a", () => noteToolStart());
    runInNs("ns-tif-b", () => noteToolStart());
    expect(activeToolCalls()).toBe(2); // 任一会话忙碌面板即忙碌
    runInNs("ns-tif-a", () => noteToolEnd());
    expect(activeToolCalls()).toBe(1);
    runInNs("ns-tif-b", () => noteToolEnd());
    expect(activeToolCalls()).toBe(0);
  });

  it("P1:scope 默认 session(默认配置按会话分桶,无 agent 上下文仍降级 shared)", () => {
    expect(BROWSER_DEFAULT_CONFIG.scope).toBe("session");
    const cfg = BROWSER_DEFAULT_CONFIG as BrowserConfig;
    expect(resolveNsKey(fakeExec("sess-1"), cfg)).toBe("sess-1");
    expect(resolveNsKey(fakeExec("sess-2"), cfg)).toBe("sess-2"); // 不同会话不同桶
    expect(resolveNsKey(undefined, cfg)).toBe(SHARED_NS); // MCP stdio / 裸调用
    expect(resolveNsKey(fakeExec(undefined, "mcp-http-9"), cfg)).toBe("mcp-http-9");
  });

  it("MCP HTTP transportSessionId 与 DSH agent.id 分桶互不串(附录 B fallback 链)", () => {
    const cfg = BROWSER_DEFAULT_CONFIG as BrowserConfig;
    // 同值不同源:agent.id 优先于 transportSessionId,不会因为恰巧同值而合并
    expect(resolveNsKey(fakeExec("client-1", "client-1"), cfg)).toBe("client-1");
    // 两个 HTTP 客户端各自分桶
    expect(resolveNsKey(fakeExec(undefined, "mcp-client-a"), cfg)).not.toBe(
      resolveNsKey(fakeExec(undefined, "mcp-client-b"), cfg),
    );
    // HTTP 客户端与 DSH 会话互不可见(不同桶)
    expect(resolveNsKey(fakeExec(undefined, "mcp-client-a"), cfg)).not.toBe(
      resolveNsKey(fakeExec("dsh-sess-1"), cfg),
    );
  });
});

describe("生命周期边界", () => {
  it("closeBrowser 只关闭当前 ns,其他 ns 状态保留", async () => {
    runInNs("ns-close-a", () => getProfileState("default"));
    runInNs("ns-close-b", () => getProfileState("default"));
    await runInNs("ns-close-a", () => closeBrowser());
    expect(profileStatesOf("ns-close-a").size).toBe(0);
    expect(profileStatesOf("ns-close-b").size).toBe(1); // ns-b 不受影响
  });

  it("closeAllNamespaces 清空全部 ns 的浏览器状态并保留注册表条目", async () => {
    runInNs("ns-close-all", () => getProfileState("default"));
    await closeAllNamespaces();
    expect(profileStatesOf("ns-close-all").size).toBe(0);
    expect(nsOf("ns-close-all").key).toBe("ns-close-all"); // 元数据保留(冷启语义)
  });
});

describe("configFromEnv — 新增三键自动生效(schema 驱动,零 mcp.ts 改动)", () => {
  it("DSH_BROWSER_SCOPE / MAX_BROWSERS / IDLE_TTL_MS", () => {
    const raw = configFromEnv({
      DSH_BROWSER_SCOPE: "session",
      DSH_BROWSER_MAX_BROWSERS: "6",
      DSH_BROWSER_IDLE_TTL_MS: "600000",
    });
    expect(raw.scope).toBe("session");
    expect(raw.maxBrowsers).toBe(6);
    expect(raw.idleTtlMs).toBe(600000);
  });

  it("非法值回退原字符串(交由 resolveConfig 校验报错)", () => {
    expect(Number.isNaN(configFromEnv({ DSH_BROWSER_MAX_BROWSERS: "abc" }).maxBrowsers)).toBe(true); // 既有实现:Number("abc")=NaN,由 resolveConfig 的 min 校验兜底
  });
});

describe("shortNs — 展示用短 id", () => {
  it("shared 原样,长 id 取前 8 位", () => {
    expect(shortNs(SHARED_NS)).toBe("shared");
    expect(shortNs("session-16a73c76-9a47")).toBe("session-");
  });
});
