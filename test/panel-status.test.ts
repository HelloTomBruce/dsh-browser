// /status 焦点派生测试(评审修复 R2):
// scope=session 下浏览器开在会话 ns,shared 恒空 —— open/tabs/url/channel 必须
// 以焦点页(panelFocus,跨 ns)派生;否则 status.open:false 会让面板把实时画面
// 整体关掉(status?.open 渲染门禁),而登录等待/审批卡(跨 ns 路由)却照常弹出。
// 同时覆盖:人工挂起优先(等待中的会话成为焦点)与全无页面的降级。
import { afterEach, describe, expect, it } from "vitest";
import { registerBrowserApi } from "../src/browser/ui.js";
import { getProfileState, setPendingLoginWait } from "../src/browser/session.js";
import { SHARED_NS, nsOf, nsRegistryOf, runInNs, shortNs } from "../src/browser/session/namespace.js";
import type { WebRoute } from "../src/lib/types.js";

let handler: ((req: unknown, res: unknown) => Promise<void>) | null = null;

function buildApi(): void {
  const webServer = {
    register: (route: WebRoute) => {
      handler = route.handler as (req: unknown, res: unknown) => Promise<void>;
      return () => {};
    },
  };
  registerBrowserApi({ get: (key: string) => (key === "webServer" ? webServer : undefined), effect: () => {} } as any, "/browser");
}

async function getStatus(): Promise<Record<string, any>> {
  const captured: { status?: number; body?: string } = {};
  const res = {
    writeHead: (status: number) => {
      captured.status = status;
    },
    end: (body?: string) => {
      captured.body = body ?? "";
    },
    write: () => {},
  };
  await handler!({ url: "/browser/status", headers: {} } as any, res as any);
  return JSON.parse(captured.body ?? "{}");
}

const fakePage = (url: string): any => ({ url: () => url, isClosed: () => false });

afterEach(() => {
  for (const key of [...nsRegistryOf().keys()]) {
    if (key !== SHARED_NS) nsRegistryOf().delete(key);
  }
  handler = null;
});

describe("/status 焦点派生(R2)", () => {
  it("会话 ns 的浏览器照常点亮 open/tabs/url/channel,并带 focus.session 角标数据", async () => {
    buildApi();
    runInNs("ps-sess-11111111", () => {
      const st = getProfileState("default");
      st.browser = { close: async () => {} } as any;
      st.channel = "chrome";
      st.pages.set(0, fakePage("https://a.example/"));
      st.activeId = 0;
    });
    nsOf("ps-sess-11111111").lastTouchAt = 2_000;
    const r = await getStatus();
    expect(r.open).toBe(true); // 回归点:修复前取 shared 桶恒 false,面板画面整体失效
    expect(r.tabs).toBe(1);
    expect(r.url).toBe("https://a.example/");
    expect(r.channel).toBe("chrome");
    expect(r.focus.session).toBe(shortNs("ps-sess-11111111"));
  });

  it("人工挂起优先:等待中的会话成为焦点(登录等待卡与画面同源)", async () => {
    buildApi();
    runInNs("ps-wait-33333333", () => {
      const st = getProfileState("default");
      st.pages.set(0, fakePage("https://login.example/"));
      st.activeId = 0;
      setPendingLoginWait({ id: "lw-status", instruction: "x", startedAt: Date.now() });
    });
    nsOf("ps-wait-33333333").lastTouchAt = 1_000;
    const r = await getStatus();
    expect(r.open).toBe(true);
    expect(r.focus.session).toBe(shortNs("ps-wait-33333333"));
    expect(r.url).toBe("https://login.example/");
  });

  it("全部无页面:open:false 且 focus:null", async () => {
    buildApi();
    const r = await getStatus();
    expect(r.open).toBe(false);
    expect(r.focus).toBeNull();
  });
});
