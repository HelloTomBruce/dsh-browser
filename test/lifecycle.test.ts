// 浏览器生命周期测试(P1,设计文档 §6.4/§7 lifecycle):
// - userDataDir 跨 ns 占用登记与结构化冲突(launchProfile 启动前查
//   userDataDirOwners,占用方短 id + 三条出路指引);
// - maxBrowsers 上限:超限驱逐最久 idle 且无挂起/无在途的 ns,全部不可驱逐
//   抛结构化错误列出占用明细;同 ns 同 profile 替换式重启不占名额;
// - Reaper 空闲回收:idle = now - max(lastTouchAt, 挂起开始时间),人工挂起
//   豁免,关浏览器保留元数据;定时器 60s 周期、显式持 ns key 不走 ALS。
// vi.mock playwright-core,不启动真实浏览器。
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  closeBrowser,
  closeNamespace,
  setCurrentProfile,
  getProfileState,
  launchProfile,
  clearPendingConfirm,
  clearPendingLoginWait,
  setPendingConfirm,
  setPendingLoginWait,
  noteToolStart,
  noteToolEnd,
} from "../src/browser/session.js";
import {
  SHARED_NS,
  nsOf,
  nsRegistryOf,
  shortNs,
  userDataDirOwnersOf,
  runInNs,
} from "../src/browser/session/namespace.js";
import {
  REAPER_INTERVAL_MS,
  reapOnce,
  reaperRunning,
  startReaper,
  stopReaper,
} from "../src/browser/session/reaper.js";
import type { BrowserConfig } from "../src/browser/types.js";

/** mock 的 context 带真实事件表:可 __emit("close") 模拟浏览器崩溃(断连自愈测试)。 */
const mockCtl = vi.hoisted(() => ({ lastContext: null as any }));

vi.mock("playwright-core", () => {
  const makeEmitter = (extra: Record<string, any>) => {
    const listeners: Record<string, ((...a: any[]) => void)[]> = {};
    return Object.assign(extra, {
      on: (ev: string, fn: (...a: any[]) => void) => {
        (listeners[ev] ??= []).push(fn);
      },
      __emit: (ev: string) => {
        for (const fn of listeners[ev] ?? []) fn();
      },
    });
  };
  return {
    chromium: {
      launchPersistentContext: async () => {
        const ctx = makeEmitter({ pages: () => [], close: async () => {} });
        mockCtl.lastContext = ctx;
        return ctx;
      },
      launch: async () => makeEmitter({ close: async () => {}, newPage: async () => ({}) }),
    },
  };
});

const NS_1 = "lc-sess-11111111";
const NS_2 = "lc-sess-22222222";
const NS_3 = "lc-sess-33333333";
const DIR_1 = "/tmp/dsh-lifecycle-test-dir-1";
const DIR_2 = "/tmp/dsh-lifecycle-test-dir-2";

const persistent = (userDataDir: string): BrowserConfig =>
  ({ headless: true, userDataDir }) as BrowserConfig;

const fakeBrowser = () => ({ close: async () => {}, on: () => {} }) as any;
const fakeContext = () => ({ close: async () => {}, pages: () => [], on: () => {} }) as any;

/** 测试隔离:清空占用登记、摘除非 shared 命名空间、停 Reaper、还原真实定时器。 */
afterEach(() => {
  stopReaper();
  vi.useRealTimers();
  userDataDirOwnersOf().clear();
  for (const key of [...nsRegistryOf().keys()]) {
    if (key !== SHARED_NS) nsRegistryOf().delete(key);
  }
});

describe("userDataDir 跨 ns 占用检测", () => {
  it("跨 ns 启动同一持久化目录 → 结构化错误(占用方短 id + 三条出路指引)", async () => {
    await runInNs(NS_1, () => launchProfile("default", persistent(DIR_1)));
    expect(userDataDirOwnersOf().get(DIR_1)).toBe(NS_1);

    const err = await runInNs(NS_2, () =>
      launchProfile("default", persistent(DIR_1)).then(
        () => null,
        (e) => e,
      ),
    );
    expect(err).toBeInstanceOf(Error);
    expect(err.code).toBe("userDataDirOccupied");
    expect(err.occupiedBy).toBe(NS_1);
    expect(err.userDataDir).toBe(DIR_1);
    expect(err.message).toContain(DIR_1);
    expect(err.message).toContain(shortNs(NS_1));
    // 三条出路:独立 profiles.userDataDir / scope:"shared" / 错峰释放
    expect(err.message).toContain("profiles.userDataDir");
    expect(err.message).toContain('scope:"shared"');
    expect(err.message).toContain("错峰");
    // 失败方未登记占用、浏览器状态保持空
    expect(userDataDirOwnersOf().get(DIR_1)).toBe(NS_1);
    expect(nsOf(NS_2).profiles.get("default")?.browser ?? null).toBeNull();
  });

  it("同 ns 重启自己的目录不受影响(崩溃自愈 / profile 回切)", async () => {
    await runInNs(NS_1, () => launchProfile("default", persistent(DIR_1)));
    await expect(
      runInNs(NS_1, () => launchProfile("default", persistent(DIR_1))),
    ).resolves.toBeUndefined();
    expect(userDataDirOwnersOf().get(DIR_1)).toBe(NS_1);
  });

  it("不同目录互不冲突;非持久化启动不登记占用", async () => {
    await runInNs(NS_1, () => launchProfile("default", persistent(DIR_1)));
    await expect(
      runInNs(NS_2, () => launchProfile("default", persistent(DIR_2))),
    ).resolves.toBeUndefined();
    expect(userDataDirOwnersOf().get(DIR_2)).toBe(NS_2);
    const ownersBefore = userDataDirOwnersOf().size;
    await runInNs(NS_2, () => launchProfile("default", { headless: true } as BrowserConfig));
    expect(userDataDirOwnersOf().size).toBe(ownersBefore);
  });

  it("closeBrowser 释放占用,其他会话即可启动同一目录", async () => {
    await runInNs(NS_1, () => launchProfile("default", persistent(DIR_1)));
    await runInNs(NS_1, () => closeBrowser());
    expect(userDataDirOwnersOf().has(DIR_1)).toBe(false);
    await expect(
      runInNs(NS_2, () => launchProfile("default", persistent(DIR_1))),
    ).resolves.toBeUndefined();
    expect(userDataDirOwnersOf().get(DIR_1)).toBe(NS_2);
  });

  it("相对路径 userDataDir 按 resolve 归一后同样检测冲突", async () => {
    await runInNs(NS_1, () => launchProfile("default", persistent("dsh-lc-rel-dir")));
    const err = await runInNs(NS_2, () =>
      launchProfile("default", persistent("dsh-lc-rel-dir")).then(
        () => null,
        (e) => e,
      ),
    );
    expect(err).toBeInstanceOf(Error);
    expect(err.code).toBe("userDataDirOccupied");
  });
});

describe("userDataDir 占用自愈驱逐(决策点 D1/D5:5 分钟宽限)", () => {
  it("占用方 idle ≥ 60s 且无挂起/在途 → 自动驱逐,启动方接管目录", async () => {
    await runInNs(NS_1, () => launchProfile("default", persistent(DIR_1)));
    nsOf(NS_1).lastTouchAt = Date.now() - 6 * 60_000; // idle 6min ≥ 5min 宽限
    await expect(
      runInNs(NS_2, () => launchProfile("default", persistent(DIR_1))),
    ).resolves.toBeUndefined();
    expect(nsOf(NS_1).profiles.size).toBe(0); // 占用方浏览器被关(冷启语义)
    expect(userDataDirOwnersOf().get(DIR_1)).toBe(NS_2); // 所有权转移给启动方
    expect(nsOf(NS_2).profiles.get("default")?.context).not.toBeNull();
  });

  it("idle 在宽限期内(< 5min)→ 不驱逐,维持结构化错误(刚用完/仍在思考的会话保护)", async () => {
    await runInNs(NS_1, () => launchProfile("default", persistent(DIR_1)));
    nsOf(NS_1).lastTouchAt = Date.now() - 60_000; // 1min:过去的 60s 值现在属保护范围
    const err = await runInNs(NS_2, () =>
      launchProfile("default", persistent(DIR_1)).then(
        () => null,
        (e) => e,
      ),
    );
    expect(err).toBeInstanceOf(Error);
    expect(err.code).toBe("userDataDirOccupied");
    expect(err.occupiedBy).toBe(NS_1);
    expect(nsOf(NS_1).profiles.get("default")?.context).not.toBeNull(); // 未被驱逐
  });

  it("占用方人工挂起(即使 idle 已超宽限)→ 不驱逐,结构化错误不变", async () => {
    // 必须 await launchProfile:浮动 promise 会在 runInNs 的 ALS 作用域外续跑,
    // 把状态/占用登记写进 shared 桶,污染后续用例
    await runInNs(NS_1, async () => {
      await launchProfile("default", persistent(DIR_1));
      setPendingLoginWait({ id: "lw-evict", instruction: "x", startedAt: Date.now() - 10 * 60_000 });
    });
    nsOf(NS_1).lastTouchAt = Date.now() - 10 * 60_000; // idle 口径 = 挂起开始时间起算 10min ≥ 宽限
    const err = await runInNs(NS_2, () =>
      launchProfile("default", persistent(DIR_1)).then(
        () => null,
        (e) => e,
      ),
    );
    expect(err).toBeInstanceOf(Error);
    expect(err.code).toBe("userDataDirOccupied");
    expect(userDataDirOwnersOf().get(DIR_1)).toBe(NS_1); // 占用保留
    expect(nsOf(NS_1).profiles.get("default")?.context).not.toBeNull();
    runInNs(NS_1, () => clearPendingLoginWait());
  });

  it("占用方在途调用(即使 idle 已超宽限)→ 不驱逐,结构化错误不变", async () => {
    // 同上:必须 await,防止浮动 promise 泄漏到 shared 桶
    await runInNs(NS_1, async () => {
      await launchProfile("default", persistent(DIR_1));
      noteToolStart(); // 模拟长时 eval/wait 在途
    });
    nsOf(NS_1).lastTouchAt = Date.now() - 10 * 60_000;
    const err = await runInNs(NS_2, () =>
      launchProfile("default", persistent(DIR_1)).then(
        () => null,
        (e) => e,
      ),
    );
    expect(err).toBeInstanceOf(Error);
    expect(err.code).toBe("userDataDirOccupied");
    expect(userDataDirOwnersOf().get(DIR_1)).toBe(NS_1);
    expect(nsOf(NS_1).profiles.get("default")?.context).not.toBeNull();
    runInNs(NS_1, () => noteToolEnd());
  });
});

describe("maxBrowsers 并发上限", () => {
  it("超限驱逐最久 idle 的 ns,顺带释放并消解目录冲突", async () => {
    // A 持有浏览器与 DIR_1 占用,idle 10 分钟
    runInNs(NS_1, () => {
      getProfileState("default").browser = fakeBrowser();
    });
    userDataDirOwnersOf().set(DIR_1, NS_1);
    nsOf(NS_1).lastTouchAt = Date.now() - 10 * 60_000;
    // B(maxBrowsers=1)启动同一目录:先驱逐 A 释放目录,再正常启动
    await runInNs(NS_2, () =>
      launchProfile("default", { ...persistent(DIR_1), maxBrowsers: 1 } as BrowserConfig),
    );
    expect(nsOf(NS_1).profiles.size).toBe(0); // A 被驱逐(整 ns 关浏览器)
    expect(userDataDirOwnersOf().get(DIR_1)).toBe(NS_2); // 目录转归 B
    expect(nsOf(NS_2).profiles.get("default")?.context).not.toBeNull();
  });

  it("全部不可驱逐(人工挂起)→ 结构化错误列出占用明细", async () => {
    runInNs(NS_1, () => {
      getProfileState("default").browser = fakeBrowser();
      setPendingConfirm({ id: "cf-1", reason: "挂起中的审批", startedAt: Date.now() });
    });
    nsOf(NS_1).lastTouchAt = Date.now() - 10 * 60_000;
    const err = await runInNs(NS_2, () =>
      launchProfile("default", { headless: true, maxBrowsers: 1 } as BrowserConfig).then(
        () => null,
        (e) => e,
      ),
    );
    expect(err).toBeInstanceOf(Error);
    expect(err.code).toBe("maxBrowsersExceeded");
    expect(err.maxBrowsers).toBe(1);
    expect(err.message).toContain("maxBrowsers=1");
    expect(err.message).toContain(shortNs(NS_1)); // 占用方短 id 在明细里
    expect(err.message).toContain("人工挂起");
    expect(err.message).toContain("browser_close"); // 出路指引
    // A 未被驱逐,B 未启动
    expect(nsOf(NS_1).profiles.size).toBe(1);
    expect(nsOf(NS_2).profiles.get("default")?.browser ?? null).toBeNull();
    runInNs(NS_1, () => clearPendingConfirm());
  });

  it("同 ns 同 profile 替换式重启不占新名额", async () => {
    runInNs(NS_1, () => {
      getProfileState("default").browser = fakeBrowser();
    });
    await expect(
      runInNs(NS_1, () =>
        launchProfile("default", { ...persistent(DIR_1), maxBrowsers: 1 } as BrowserConfig),
      ),
    ).resolves.toBeUndefined();
    expect(nsOf(NS_1).profiles.get("default")?.context).not.toBeNull();
  });
});

describe("Reaper 空闲回收(reapOnce,显式 now)", () => {
  it("idle 超时的 ns 关浏览器保留元数据并释放 userDataDir 占用;新鲜 ns 不动", async () => {
    const now = Date.now();
    runInNs(NS_1, () => {
      const st = getProfileState("default");
      st.context = fakeContext();
      st.persistent = true;
    });
    userDataDirOwnersOf().set(DIR_1, NS_1);
    nsOf(NS_1).lastTouchAt = now - 31 * 60_000; // idle 31min ≥ ttl 30min
    runInNs(NS_2, () => {
      getProfileState("default").browser = fakeBrowser();
    });
    nsOf(NS_2).lastTouchAt = now - 1_000; // 新鲜
    const result = await reapOnce({ idleTtlMs: 30 * 60_000 } as BrowserConfig, now);
    expect(result.reaped.map((r) => r.key)).toEqual([NS_1]);
    expect(nsOf(NS_1).profiles.size).toBe(0); // 浏览器状态清空
    expect(nsRegistryOf().has(NS_1)).toBe(true); // 元数据保留(冷启语义)
    expect(userDataDirOwnersOf().has(DIR_1)).toBe(false); // 目录占用释放
    expect(nsOf(NS_2).profiles.size).toBe(1); // 新鲜 ns 不动
  });

  it("idleTtlMs=0 不回收", async () => {
    const now = Date.now();
    runInNs(NS_1, () => {
      getProfileState("default").browser = fakeBrowser();
    });
    nsOf(NS_1).lastTouchAt = now - 999 * 60_000;
    const result = await reapOnce({ idleTtlMs: 0 } as BrowserConfig, now);
    expect(result.reaped).toEqual([]);
    expect(nsOf(NS_1).profiles.size).toBe(1);
  });

  it("挂起豁免 + idle 口径 = max(lastTouchAt, 挂起开始时间)", async () => {
    const now = Date.now();
    // A:lastTouch 40min 前,但 25min 前挂起登录等待 → idle = 25min < 30min,按口径不回收
    runInNs(NS_1, () => {
      getProfileState("default").browser = fakeBrowser();
      setPendingLoginWait({ id: "lw-a", instruction: "x", startedAt: now - 25 * 60_000 });
    });
    nsOf(NS_1).lastTouchAt = now - 40 * 60_000;
    // B:lastTouch 与挂起都是 40min 前 → idle = 40min ≥ ttl,但人工挂起豁免,不回收
    runInNs(NS_2, () => {
      getProfileState("default").browser = fakeBrowser();
      setPendingLoginWait({ id: "lw-b", instruction: "x", startedAt: now - 40 * 60_000 });
    });
    nsOf(NS_2).lastTouchAt = now - 40 * 60_000;
    // C:同样 40min 前触碰,无挂起 → 回收(对照组)
    runInNs(NS_3, () => {
      getProfileState("default").browser = fakeBrowser();
    });
    nsOf(NS_3).lastTouchAt = now - 40 * 60_000;
    const result = await reapOnce({ idleTtlMs: 30 * 60_000 } as BrowserConfig, now);
    expect(result.reaped.map((r) => r.key)).toEqual([NS_3]);
    expect(nsOf(NS_1).profiles.size).toBe(1); // 公式:挂起期内不累积空闲
    expect(nsOf(NS_2).profiles.size).toBe(1); // 豁免:有人工挂起永不回收
    runInNs(NS_1, () => clearPendingLoginWait());
    runInNs(NS_2, () => clearPendingLoginWait());
  });

  it("在途调用豁免:toolInFlight > 0 的 ns 不回收(长时 eval/wait 保护)", async () => {
    const now = Date.now();
    runInNs(NS_1, () => {
      getProfileState("default").browser = fakeBrowser();
      noteToolStart(); // 模拟在途工具(与容量闸同口径的在途豁免)
    });
    nsOf(NS_1).lastTouchAt = now - 40 * 60_000; // idle 已超 ttl
    const result = await reapOnce({ idleTtlMs: 30 * 60_000 } as BrowserConfig, now);
    expect(result.reaped).toEqual([]);
    expect(nsOf(NS_1).profiles.size).toBe(1);
    runInNs(NS_1, () => noteToolEnd());
    // 在途结束后,同样的 idle 即可回收
    const after = await reapOnce({ idleTtlMs: 30 * 60_000 } as BrowserConfig, now);
    expect(after.reaped.map((r) => r.key)).toEqual([NS_1]);
  });
});

describe("closeNamespace 并发护栏(R1)", () => {
  it("非 force:在途调用阻断关闭,目录占用保留;force:正常关闭并释放", async () => {
    runInNs(NS_1, () => {
      const st = getProfileState("default");
      st.browser = fakeBrowser();
      st.launchedUserDataDir = DIR_1;
      noteToolStart(); // 模拟:close 的 await 窗口内有新工具调用进入
    });
    userDataDirOwnersOf().set(DIR_1, NS_1);
    // 非 force(Reaper/容量闸路径):在途即中止 —— 不关浏览器、不清条目、不释放占用
    await closeNamespace(nsOf(NS_1));
    expect(nsOf(NS_1).profiles.get("default")?.browser).not.toBeNull();
    expect(userDataDirOwnersOf().get(DIR_1)).toBe(NS_1);
    // force(browser_close 自身关闭意图):无视在途正常关闭
    await closeNamespace(nsOf(NS_1), { force: true });
    expect(nsOf(NS_1).profiles.size).toBe(0);
    expect(userDataDirOwnersOf().has(DIR_1)).toBe(false);
    runInNs(NS_1, () => noteToolEnd());
  });
});

describe("Reaper 定时器(fake timers,显式持 key 不走 ALS)", () => {
  it("60s 周期触发回收;stopReaper 后停止;startReaper 幂等", async () => {
    vi.useFakeTimers();
    try {
      runInNs(NS_1, () => {
        getProfileState("default").browser = fakeBrowser();
      });
      nsOf(NS_1).lastTouchAt = Date.now() - 31 * 60_000;
      startReaper({ idleTtlMs: 30 * 60_000 } as BrowserConfig);
      startReaper({} as BrowserConfig); // 幂等:不重复起定时器
      expect(reaperRunning()).toBe(true);
      await vi.advanceTimersByTimeAsync(REAPER_INTERVAL_MS);
      expect(nsOf(NS_1).profiles.size).toBe(0); // 到点回收
      stopReaper();
      expect(reaperRunning()).toBe(false);
      // 停止后再放过期 ns,推进时间不再触发回收
      runInNs(NS_2, () => {
        getProfileState("default").browser = fakeBrowser();
      });
      nsOf(NS_2).lastTouchAt = Date.now() - 31 * 60_000;
      await vi.advanceTimersByTimeAsync(REAPER_INTERVAL_MS * 2);
      expect(nsOf(NS_2).profiles.size).toBe(1);
    } finally {
      stopReaper();
      vi.useRealTimers();
    }
  });
});

describe("断连自愈与 profile 切换(subagent 复核第 2/3 条)", () => {
  it("context 被外部关闭 → 状态置空,重启门恢复(不再永久 activeTabClosed)", async () => {
    await runInNs(NS_1, () => launchProfile("default", persistent(DIR_1)));
    const state = nsOf(NS_1).profiles.get("default");
    expect(state?.context).not.toBeNull();
    // 模拟浏览器崩溃:发射 context 的 close 事件(生产者已挂断连自愈监听)
    const fire = mockCtl.lastContext?.__emit;
    expect(typeof fire).toBe("function");
    fire("close");
    expect(state?.context).toBeNull();
    expect(state?.browser).toBeNull();
  });

  it("profile 切换关闭旧 profile 的活浏览器并释放其目录占用", async () => {
    await runInNs(NS_1, async () => {
      await setCurrentProfile("work"); // 先切到 work(真实流程:launch 的是当前 profile)
      await launchProfile("work", persistent(DIR_1));
      await setCurrentProfile("personal");
    });
    const profiles = nsOf(NS_1).profiles;
    expect(profiles.has("work")).toBe(false); // 旧 profile 状态按冷启语义摘除
    expect(userDataDirOwnersOf().has(DIR_1)).toBe(false); // 目录占用已释放
    expect(nsOf(NS_1).currentProfile).toBe("personal");
    expect(nsOf(NS_1).profilePinned).toBe(true);
  });

  it("切走再切回:bound 名仍可选(pinned 不被绑定覆盖)", async () => {
    await runInNs(NS_1, async () => {
      await setCurrentProfile("work");
      await launchProfile("work", persistent(DIR_1));
      await setCurrentProfile("personal");
      await setCurrentProfile("work"); // 切回
    });
    expect(nsOf(NS_1).currentProfile).toBe("work");
  });
});
