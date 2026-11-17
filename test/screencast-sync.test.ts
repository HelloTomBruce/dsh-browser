// session 层 → screencast 推模型通知钩子测试:
// registerTabPage / 页面关闭 / setCurrentProfile 必须主动 syncTo;
// 画面跟随「最近活跃 ns 的活动页」(panelFocus 汇总,P1 多会话语义)——
// 任一 ns 的标签变化都触发焦点重算,非焦点页的变化不改变喂入目标(no-op 收敛)。
import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";

const syncMock = vi.hoisted(() => vi.fn());

vi.mock("../src/browser/session/screencast.js", () => ({
  screencastManager: { syncTo: syncMock, stop: vi.fn() },
  ScreencastManager: class {},
}));

import { registerTabPage, getProfileState, setCurrentProfile } from "../src/browser/session.js";
import { SHARED_NS, nsOf, nsRegistryOf, runInNs } from "../src/browser/session/namespace.js";
import type { Page } from "playwright-core";

function makePage(): { page: Page; close: () => void } {
  const closeHandlers: Array<() => void> = [];
  const page = {
    isClosed: () => false,
    on: (event: string, handler: () => void) => {
      if (event === "close") closeHandlers.push(handler);
    },
  } as unknown as Page;
  return { page, close: () => { for (const h of [...closeHandlers]) h(); } };
}

const NS_A = "sc-aaaa1111";
const NS_B = "sc-bbbb2222";

afterEach(() => {
  // 测试隔离:摘除非 shared ns,清空 shared 的标签与 profile 表,还原 currentProfile
  for (const key of [...nsRegistryOf().keys()]) {
    if (key !== SHARED_NS) nsRegistryOf().delete(key);
  }
  const shared = nsOf(SHARED_NS);
  shared.profiles.clear();
  shared.currentProfile = "default";
});

describe("实时画面流跟随钩子(推模型,panelFocus 焦点)", () => {
  beforeEach(() => {
    syncMock.mockClear();
  });

  it("registerTabPage 注册页时 syncTo(该页) —— 唯一存活页即焦点", () => {
    const state = getProfileState("default");
    const { page } = makePage();
    const id = registerTabPage(state, page);
    expect(syncMock).toHaveBeenCalledTimes(1);
    // 通知的目标必须是刚激活的活动页
    expect(syncMock).toHaveBeenLastCalledWith(page);
    void id;
  });

  it("多会话:标签注册触发焦点重算,目标跟随最近活跃 ns", () => {
    // A 先注册(lastTouchAt 显式钉在过去)
    runInNs(NS_A, () => registerTabPage(getProfileState("default"), makePage().page));
    nsOf(NS_A).lastTouchAt = 1_000;
    // B 注册即成为最近活跃 ns(新建 ns 的 lastTouchAt = now)→ 焦点切到 B
    runInNs(NS_B, () => registerTabPage(getProfileState("default"), makePage().page));
    expect(syncMock).toHaveBeenLastCalledWith(
      nsOf(NS_B).profiles.get("default")?.pages.get(nsOf(NS_B).profiles.get("default")!.activeId ?? -1),
    );
    // A 重新活跃后 A 内再注册:焦点回到 A,目标为 A 的新活动页
    nsOf(NS_B).lastTouchAt = 500;
    const pageA2 = makePage().page;
    runInNs(NS_A, () => registerTabPage(getProfileState("default"), pageA2));
    expect(syncMock).toHaveBeenLastCalledWith(pageA2);
  });

  it("非当前 profile 的标签注册:通知发生,但目标保持焦点页(不跟随旁路 profile)", () => {
    const { page } = makePage();
    registerTabPage(getProfileState("default"), page); // 焦点页(default)
    syncMock.mockClear();
    const other = makePage().page;
    registerTabPage(getProfileState("other-profile"), other);
    // 焦点只取 ns.currentProfile 的活动页:通知发生(推模型每次重算),但目标不是旁路页
    expect(syncMock).toHaveBeenCalledTimes(1);
    expect(syncMock).toHaveBeenLastCalledWith(page);
    expect(syncMock).not.toHaveBeenCalledWith(other);
  });

  it("活动页关闭(activeId 置 null)且无其他存活页时 syncTo(null)", () => {
    const state = getProfileState("default");
    const { page, close } = makePage();
    registerTabPage(state, page);
    syncMock.mockClear();

    close();
    expect(syncMock).toHaveBeenCalledTimes(1);
    expect(syncMock).toHaveBeenLastCalledWith(null);
  });

  it("背景页关闭不改变活动页,通知仍是当前焦点页(no-op 收敛)", () => {
    const state = getProfileState("default");
    const active = makePage();
    const background = makePage();
    registerTabPage(state, active.page);
    registerTabPage(state, background.page); // 注册即激活,焦点页变为 background
    const current = background.page;
    syncMock.mockClear();

    active.close(); // 旧活动页关闭,activeId 已指向 background,焦点不变
    expect(syncMock).toHaveBeenCalledTimes(1);
    expect(syncMock).toHaveBeenLastCalledWith(current);
  });

  it("setCurrentProfile 通知 screencast 跟随新 profile 活动页(空 profile → null 停流)", () => {
    setCurrentProfile("profile-x");
    expect(syncMock).toHaveBeenCalledTimes(1);
    // 新 profile 无打开页面,应同步为 null(停流)
    expect(syncMock).toHaveBeenLastCalledWith(null);
    setCurrentProfile("default"); // 还原,避免影响其他测试
  });
});
