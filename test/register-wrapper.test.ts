// register 包装层回归测试(评审修复 R3/C3):
// 1. noteToolStart 之后的全部路径(含 confirmGate 拒绝/超时抛错)必须在
//    finally 归位在途计数 —— 否则一次被拒的审批就让该会话 toolInFlight 永久
//    +1:Reaper/容量闸永久豁免、面板重跑永久 409。
// 2. 包装层 ALS 路由守卫:注册后的 def.execute 必须把调用放进执行上下文的 ns。
// 3. 面板重跑路由到录制所属会话 ns(sessionId 元数据的消费方)。
import { afterEach, beforeAll, afterAll, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerTools } from "../src/browser/register.js";
import { getRerunHandler } from "../src/browser/tools.js";
import {
  activeToolCalls,
  clearPendingConfirm,
  getProfileState,
  savedRecordings,
  setCurrentProfile,
} from "../src/browser/session.js";
import { SHARED_NS, nsOf, nsRegistryOf, runInNs } from "../src/browser/session/namespace.js";
import type { PlainToolDefinition, ReefContext } from "../src/lib/types.js";
import type { Page } from "playwright-core";

// runs.jsonl 落盘隔离(C3 重跑路径会记运行历史)
const tmpHome = mkdtempSync(join(tmpdir(), "dsh-browser-wrapper-"));
const origHome = process.env.DSH_HOME;
beforeAll(() => {
  process.env.DSH_HOME = tmpHome;
});
afterAll(() => {
  if (origHome === undefined) delete process.env.DSH_HOME;
  else process.env.DSH_HOME = origHome;
  rmSync(tmpHome, { recursive: true, force: true });
});

function buildRegistered(config: Record<string, unknown>): Map<string, PlainToolDefinition> {
  const registered = new Map<string, PlainToolDefinition>();
  const ctx = {
    get: (key: string) =>
      key === "tools"
        ? { register: (def: PlainToolDefinition) => registered.set(def.name, def) }
        : undefined,
  } as unknown as ReefContext;
  registerTools(ctx, config as any);
  return registered;
}

const fakePage = (): Page =>
  ({ url: () => "https://example.com/", isClosed: () => false, evaluate: async () => null }) as any;

afterEach(() => {
  for (const key of [...nsRegistryOf().keys()]) {
    if (key !== SHARED_NS) nsRegistryOf().delete(key);
  }
});

describe("register 包装层:在途计数归位(R3)", () => {
  it("审批闸拒绝抛错后 toolInFlight 归零(修复前永久 +1)", async () => {
    const registered = buildRegistered({
      confirmPolicies: [{ actionPattern: "browser_open", level: "auto", timeoutMs: 1000 }],
      timeoutMs: 5000,
    });
    const open = registered.get("browser_open")!;
    // 闸门要提取目标(activePage → url);往调用方 ns 注入活动页
    runInNs("r3-sess-11111111", () => {
      const st = getProfileState("default");
      st.pages.set(0, fakePage());
      st.activeId = 0;
    });
    await expect(
      open.execute({}, { signal: new AbortController().signal, agent: { id: "r3-sess-11111111" } } as any),
    ).rejects.toThrow("敏感操作被拒绝");
    // 回归点:修复前此处为 1(finally 不覆盖 confirmGate 抛错路径)
    expect(activeToolCalls()).toBe(0);
    runInNs("r3-sess-11111111", () => clearPendingConfirm());
  });

  it("成功路径 toolInFlight 归零,且调用进入执行上下文的命名空间(ALS 守卫)", async () => {
    const registered = buildRegistered({ timeoutMs: 5000 });
    const status = registered.get("browser_status")!;
    await status.execute({}, { signal: new AbortController().signal, agent: { id: "als-guard-1" } } as any);
    expect(activeToolCalls()).toBe(0);
    // ALS 路由守卫:包装层的 session facade 调用(stateOf)已在执行上下文 ns 落桶
    expect(nsOf("als-guard-1").key).toBe("als-guard-1");
    expect(nsOf("als-guard-1").profiles.has("default")).toBe(true);
  });
});

describe("面板重跑路由(C3):sessionId 元数据消费方", () => {
  it("重跑在录制所属会话 ns 内执行(close 步骤关的是该会话的浏览器状态)", async () => {
    buildRegistered({ timeoutMs: 5000 });
    const handler = getRerunHandler();
    expect(handler).not.toBeNull();
    savedRecordings.set("rr-routed", {
      steps: [{ tool: "browser_close", args: {} }],
      savedAt: Date.now(),
      sessionId: "rr-sess-22222222",
    });
    // 预置该会话的浏览器状态:若重跑落错桶(如 shared),close 关不到它
    runInNs("rr-sess-22222222", () => {
      getProfileState("default").browser = { close: async () => {} } as any;
    });
    await handler!({ source: "rr-routed" });
    expect(nsOf("rr-sess-22222222").profiles.size).toBe(0);
    savedRecordings.delete("rr-routed");
    void SHARED_NS;
  });
});

// ---------------------------------------------------------------------------
// 路线 B1/B2 接线:包装层是 applyProfileBinding 的唯一调用点 ——
// 若有人删掉那一行,这里必须变红(此前 600+ 用例全绿而接线已断)。
// ---------------------------------------------------------------------------
describe("register 包装层:profile 自动绑定接线(路线 B1/B2)", () => {
  it("defaultProfile:未 pinned 会话在工具调用时被绑定到该 profile", async () => {
    const registered = buildRegistered({ defaultProfile: "work", timeoutMs: 5000 });
    const def = registered.get("browser_status");
    if (def === undefined) throw new Error("browser_status 未注册");
    const exec = { agent: { id: "rw-sess-work" } } as any;
    await def.execute({}, exec);
    expect(nsOf("rw-sess-work").currentProfile).toBe("work");
  });

  it("autoProfile:每会话绑定各自的 session-<key> profile", async () => {
    const registered = buildRegistered({ autoProfile: true, timeoutMs: 5000 });
    const def = registered.get("browser_status");
    if (def === undefined) throw new Error("browser_status 未注册");
    await def.execute({}, { agent: { id: "rw-sess-a" } } as any);
    await def.execute({}, { agent: { id: "rw-sess-b" } } as any);
    expect(nsOf("rw-sess-a").currentProfile).toBe("session-rw-sess-a");
    expect(nsOf("rw-sess-b").currentProfile).toBe("session-rw-sess-b");
  });

  it("显式 browser_profile use(pinned)后,配置绑定不再改写会话", async () => {
    const registered = buildRegistered({ defaultProfile: "work", timeoutMs: 5000 });
    const def = registered.get("browser_status");
    if (def === undefined) throw new Error("browser_status 未注册");
    const exec = { agent: { id: "rw-sess-pin" } } as any;
    await def.execute({}, exec);
    expect(nsOf("rw-sess-pin").currentProfile).toBe("work");
    // 模拟用户显式切换(等价 browser_profile use)
    runInNs("rw-sess-pin", () => setCurrentProfile("personal"));
    await def.execute({}, exec);
    expect(nsOf("rw-sess-pin").currentProfile).toBe("personal");
  });

  it("缺省 defaultProfile=default:零写入,保持初始值", async () => {
    const registered = buildRegistered({ timeoutMs: 5000 });
    const def = registered.get("browser_status");
    if (def === undefined) throw new Error("browser_status 未注册");
    await def.execute({}, { agent: { id: "rw-sess-plain" } } as any);
    expect(nsOf("rw-sess-plain").currentProfile).toBe("default");
  });
});
