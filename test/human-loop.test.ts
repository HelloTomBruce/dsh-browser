// 双会话人机协作并发测试(P1,设计文档 §6.5/§7 human-loop):
// 1. 挂起状态按 ns 隔离互不吞并;第二个会话发起人工等待(登录/审批/点选/
//    人工接管)→ 面板人工等待单槽约束抛结构化错误(含占用方会话短 id);
// 2. 面板端点路由函数(无 ALS)跨 ns 展示最近挂起、按 id 跨 ns 提交决策,
//    工具侧轮询只认自己的请求,A 的等待不被 B 的冲突尝试破坏;
// 3. 同会话内新请求取代旧请求的既有语义不回退。
// fake page 注入,不启动真实浏览器。
import { afterEach, describe, expect, it } from "vitest";
import {
  confirmTool,
  pickToolOnPage,
  runPauseOnPage,
  runWaitForLoginOnPage,
} from "../src/browser/tools.js";
import {
  clearPendingLoginWait,
  getPendingConfirm,
  getPendingLoginWait,
  panelPendingConfirm,
  panelPendingLoginWait,
  panelPendingPick,
  resolveConfirm,
  resolveLoginWait,
  setPendingLoginWait,
} from "../src/browser/session.js";
import { SHARED_NS, nsRegistryOf, runInNs, shortNs } from "../src/browser/session/namespace.js";
import type { Page } from "playwright-core";

const NS_A = "hl-sess-aaaaaaaa";
const NS_B = "hl-sess-bbbbbbbb";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** 等面板路由(无 ALS)看到挂起;返回挂起条目(非空)。 */
async function waitForPanelWait<T>(read: () => T | null, timeoutMs = 3_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const item = read();
    if (item !== null) return item;
    await sleep(10);
  }
  throw new Error("面板路由 3s 内未见挂起条目");
}

/** fake page:登录等待/pause 轮询用(waitForTimeout 15ms 节拍,条件永不满足 → 走到超时/被确认)。 */
function makeWaitPage(opts: { evaluateResult?: unknown } = {}): Page {
  return {
    url: () => "https://example.com/login",
    title: async () => "示例页",
    evaluate: async () => opts.evaluateResult ?? "sig-constant",
    waitForTimeout: async () => {
      await sleep(15);
    },
    isClosed: () => false,
    context: () => null,
    locator: () => ({ first: () => ({ isVisible: async () => false }) }),
  } as any;
}

/** fake page:pick 用(viewportSize 固定,evaluate 返回 null = elementFromPoint 未命中)。 */
function makePickPage(): Page {
  return {
    url: () => "https://example.com/page",
    evaluate: async () => null,
    viewportSize: () => ({ width: 1280, height: 800 }),
    isClosed: () => false,
  } as any;
}

/** 测试隔离:摘除非 shared 的测试命名空间(挂起状态随 ns 一并消失)。 */
afterEach(() => {
  for (const key of [...nsRegistryOf().keys()]) {
    if (key !== SHARED_NS) nsRegistryOf().delete(key);
  }
});

describe("面板人工等待单槽(跨会话冲突)", () => {
  it("A 挂起登录等待后 B 再发起登录等待 → 结构化错误;A 的等待不受影响并正常完成", async () => {
    const waitA = runInNs(NS_A, () =>
      runWaitForLoginOnPage(makeWaitPage(), { timeoutMs: 10_000, pollIntervalMs: 100 }),
    );
    const pendingA = await waitForPanelWait(panelPendingLoginWait);
    expect(pendingA.id).toBeTruthy();

    // B 发起 → 单槽冲突,结构化错误含占用方短 id 与等待类型
    const errB = await runInNs(NS_B, () =>
      runWaitForLoginOnPage(makeWaitPage(), { timeoutMs: 10_000 }).then(
        () => null,
        (e) => e,
      ),
    );
    expect(errB).toBeInstanceOf(Error);
    expect(errB.message).toContain(`会话 ${shortNs(NS_A)} 正在等待人工操作`);
    expect(errB.message).toContain("登录等待");
    expect(errB.message).toContain("请先在面板完成");
    expect(errB.code).toBe("humanWaitSlotBusy");
    expect(errB.occupiedBy).toBe(NS_A);

    // 面板点「我已完成登录」→ 路由回 A,A 正常返回 loggedIn:true
    expect(resolveLoginWait(pendingA.id)).toBe(true);
    const resultA = await waitA;
    expect(resultA.loggedIn).toBe(true);
    expect(resultA.detail).toContain("用户已在面板确认完成登录");
    // A 的 finally 清理了自己的挂起(B 从未产生挂起)
    expect(runInNs(NS_A, () => getPendingLoginWait())).toBeNull();
  });

  it("A 挂起审批后 B 发起审批/人工接管 → 同槽冲突;面板决策路由回 A", async () => {
    const confirmA = runInNs(NS_A, () => confirmTool({}, { reason: "提交订单", timeoutMs: 10_000 }));
    const pendingA = await waitForPanelWait(panelPendingConfirm);
    expect(pendingA.reason).toBe("提交订单");

    // B 审批 → 冲突(占用类型 = 审批)
    const errConfirmB = await runInNs(NS_B, () =>
      confirmTool({}, { reason: "B 删除数据", timeoutMs: 10_000 }).then(
        () => null,
        (e) => e,
      ),
    );
    expect(errConfirmB).toBeInstanceOf(Error);
    expect(errConfirmB.code).toBe("humanWaitSlotBusy");
    expect(errConfirmB.message).toContain(`会话 ${shortNs(NS_A)} 正在等待人工操作(审批)`);

    // B 人工接管 → 同样冲突(面板同一时刻只服务一个等待人工的会话)
    const errPauseB = await runInNs(NS_B, () =>
      runPauseOnPage(makeWaitPage(), { instruction: "B 请输入验证码", timeoutMs: 10_000 }).then(
        () => null,
        (e) => e,
      ),
    );
    expect(errPauseB).toBeInstanceOf(Error);
    expect(errPauseB.code).toBe("humanWaitSlotBusy");

    // 面板允许 → 决策路由回 A(不是 B)
    expect(resolveConfirm(pendingA.id, "allowed")).toBe(true);
    const resultA = await confirmA;
    expect(resultA).toMatchObject({ decision: "allowed", reason: "提交订单" });
    expect(runInNs(NS_A, () => getPendingConfirm())).toBeNull();
  });

  it("A 挂起点选教学后 B 发起点选 → 冲突;A 超时正常收尾", async () => {
    const pickA = runInNs(NS_A, () => pickToolOnPage(makePickPage(), {}, { timeoutMs: 800 }));
    await waitForPanelWait(panelPendingPick);

    const errPickB = await runInNs(NS_B, () =>
      pickToolOnPage(makePickPage(), {}, { timeoutMs: 10_000 }).then(
        () => null,
        (e) => e,
      ),
    );
    expect(errPickB).toBeInstanceOf(Error);
    expect(errPickB.code).toBe("humanWaitSlotBusy");
    expect(errPickB.message).toContain("点选教学");

    // A 按自己的节奏超时(B 的冲突尝试未破坏 A 的单槽状态机)
    const resultA = await pickA;
    expect(resultA).toMatchObject({ picked: false, status: "timedOut" });
  });
});

describe("同会话并发等待:既有取代语义不回退", () => {
  it("同 ns 的新登录等待取代旧请求,旧请求按『被取代』退出", async () => {
    const waitOld = runInNs(NS_A, () =>
      runWaitForLoginOnPage(makeWaitPage(), { timeoutMs: 10_000, pollIntervalMs: 100 }),
    );
    const pendingOld = await waitForPanelWait(panelPendingLoginWait);
    // 同会话直接写入新请求(单槽约束只限跨会话)
    runInNs(NS_A, () => {
      setPendingLoginWait({ id: "lw-new", instruction: "新的等待", startedAt: Date.now() });
    });
    const resultOld = await waitOld;
    expect(resultOld.loggedIn).toBe(false);
    expect(resultOld.detail).toContain("取代");
    // 面板路由现在展示新请求
    expect(panelPendingLoginWait()?.id).toBe("lw-new");
    expect(resolveLoginWait("lw-new")).toBe(true);
    expect(pendingOld.id).not.toBe("lw-new");
    // 清理新请求的挂起
    runInNs(NS_A, () => clearPendingLoginWait());
  });
});
