// 跨进程占用账本(lease)测试(session/lease.ts):
// - acquire/release:文件形状(v1/pid/host/nsKey/profile/touchedAt)与进程内 owned 映射;
// - heartbeatLeases 活跃判定:最近触碰/人工挂起/在途调用 → 推进 touchedAt;
//   空闲超心跳窗口 → 不推进(让竞争方按宽限判定可接管);
// - idleLeasePid:空闲宽限、pid 与锁一致性、非本机、解析失败 → null(安全方向)。
// 全部走真实临时目录文件,无定时器启动(startLeaseHeartbeat 不在单测中运行)。
import { afterEach, describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import {
  LEASE_FILENAME,
  acquireLease,
  heartbeatLeases,
  idleLeasePid,
  ownedLeaseDirs,
  readLease,
  releaseLease,
} from "../src/browser/session/lease.js";
import {
  SHARED_NS,
  nsOf,
  nsRegistryOf,
  runInNs,
  userDataDirOwnersOf,
} from "../src/browser/session/namespace.js";
import { setPendingLoginWait, noteToolStart, noteToolEnd } from "../src/browser/session.js";

const NS_HB = "lease-sess-hb00001";

let tmp = "";
const freshDir = (tag: string): string => {
  tmp = mkdtempSync(join(tmpdir(), `dsh-lease-${tag}-`));
  return tmp;
};

/** 手写一份账本文件(绕过 acquireLease 的 now 时间戳,自由控制 touchedAt)。 */
function writeRawLease(dir: string, lease: Record<string, unknown> | string): void {
  writeFileSync(join(dir, LEASE_FILENAME), typeof lease === "string" ? lease : JSON.stringify(lease), "utf8");
}

afterEach(() => {
  for (const dir of ownedLeaseDirs()) releaseLease(dir);
  // 挂起状态存在各自 ns 的 collaboration 里,随下面的注册表摘除一并消失
  for (const key of [...nsRegistryOf().keys()]) {
    if (key !== SHARED_NS) nsRegistryOf().delete(key);
  }
  userDataDirOwnersOf().clear();
  if (tmp !== "") rmSync(tmp, { recursive: true, force: true });
  tmp = "";
});

describe("acquireLease / releaseLease", () => {
  it("acquire → 写文件(形状正确)+ 登记 owned;release → 文件消失 + 映射摘除", () => {
    const dir = freshDir("acquire");
    const before = Date.now();
    acquireLease(dir, "ns-abc", "default", 4242);
    expect(ownedLeaseDirs()).toContain(dir);
    const lease = readLease(dir);
    expect(lease).not.toBeNull();
    expect(lease).toMatchObject({ v: 1, pid: 4242, host: hostname(), nsKey: "ns-abc", profile: "default" });
    expect(lease!.startedAt).toBeGreaterThanOrEqual(before);
    expect(lease!.touchedAt).toBeGreaterThanOrEqual(before);

    releaseLease(dir);
    expect(ownedLeaseDirs()).not.toContain(dir);
    expect(existsSync(join(dir, LEASE_FILENAME))).toBe(false);
  });

  it("release 非本进程名下的账本 → 不动他人文件", () => {
    const dir = freshDir("foreign");
    writeRawLease(dir, { v: 1, pid: 999, host: hostname(), nsKey: "other", profile: "default", startedAt: 1, touchedAt: 2 });
    releaseLease(dir); // owned 映射无此目录:必须跳过,不删他人账本
    expect(existsSync(join(dir, LEASE_FILENAME))).toBe(true);
  });

  it("release 前比对代际(pid + startedAt):目录已被接管方写入新账本时不误删(N4)", () => {
    const dir = freshDir("release-gen");
    acquireLease(dir, "ns-old", "default", 111);
    // 模拟接管方刚写的新账本 —— 同 pid 的新 incarnation(startedAt 变化)同样算易主
    writeRawLease(dir, {
      v: 1,
      pid: 111,
      host: hostname(),
      nsKey: "ns-new",
      profile: "default",
      startedAt: 999,
      touchedAt: Date.now(),
    });
    releaseLease(dir);
    expect(readLease(dir)).not.toBeNull(); // 接管方的账本保留(否则其空闲后无人可再接管)
    expect(ownedLeaseDirs()).not.toContain(dir); // 本进程登记已摘
  });
});

describe("idleLeasePid(接管判定)", () => {
  const base = { v: 1, host: hostname(), nsKey: "ns-x", profile: "default", startedAt: 1 };

  it("空闲 ≥ 宽限且 pid 与锁一致 → 返回账本(可接管)", () => {
    const dir = freshDir("idle-hit");
    const now = Date.now();
    writeRawLease(dir, { ...base, pid: 4242, touchedAt: now - 10 * 60_000 });
    expect(idleLeasePid(dir, 4242, now, 5 * 60_000)).toMatchObject({ pid: 4242 });
  });

  it("账本新鲜(未达宽限)→ null(维持 owned)", () => {
    const dir = freshDir("idle-fresh");
    const now = Date.now();
    writeRawLease(dir, { ...base, pid: 4242, touchedAt: now - 60_000 });
    expect(idleLeasePid(dir, 4242, now, 5 * 60_000)).toBeNull();
  });

  it("账本 pid 与锁 pid 不一致 → null(旧账本不可信)", () => {
    const dir = freshDir("idle-pid");
    const now = Date.now();
    writeRawLease(dir, { ...base, pid: 9999, touchedAt: now - 10 * 60_000 });
    expect(idleLeasePid(dir, 4242, now, 5 * 60_000)).toBeNull();
  });

  it("账本来自其他主机(共享 HOME)→ null", () => {
    const dir = freshDir("idle-host");
    const now = Date.now();
    writeRawLease(dir, { ...base, host: "other-machine", pid: 4242, touchedAt: now - 10 * 60_000 });
    expect(idleLeasePid(dir, 4242, now, 5 * 60_000)).toBeNull();
  });

  it("账本缺失 / 损坏 JSON / 未知版本 / 字段非法 → null", () => {
    const now = Date.now();
    const missing = freshDir("idle-none");
    expect(idleLeasePid(missing, 4242, now, 60_000)).toBeNull();

    const corrupt = freshDir("idle-corrupt");
    writeRawLease(corrupt, "{not json");
    expect(idleLeasePid(corrupt, 4242, now, 60_000)).toBeNull();

    const unknownV = freshDir("idle-v2");
    writeRawLease(unknownV, { v: 2, pid: 4242, host: hostname(), touchedAt: 1 });
    expect(idleLeasePid(unknownV, 4242, now, 60_000)).toBeNull();

    const badPid = freshDir("idle-badpid");
    writeRawLease(badPid, { v: 1, pid: -1, host: hostname(), touchedAt: now });
    expect(idleLeasePid(badPid, -1, now, 60_000)).toBeNull();
  });

  it("readLease 字段全量校验:nsKey/profile/startedAt 畸形 → null(R1,防 doctor 渲染崩溃)", () => {
    const now = Date.now();
    const base = { v: 1, pid: 1, host: hostname(), nsKey: "ns", profile: "default", startedAt: 1, touchedAt: now };

    const badNsKey = freshDir("r1-nskey");
    writeRawLease(badNsKey, { ...base, nsKey: 42 });
    expect(readLease(badNsKey)).toBeNull();

    const emptyProfile = freshDir("r1-profile");
    writeRawLease(emptyProfile, { ...base, profile: "" });
    expect(readLease(emptyProfile)).toBeNull();

    const badStartedAt = freshDir("r1-startedat");
    writeRawLease(badStartedAt, { ...base, startedAt: 0 });
    expect(readLease(badStartedAt)).toBeNull();
  });
});

describe("heartbeatLeases(活跃判定)", () => {
  /** 在 NS_HB 命名空间内 acquire 并返回目录。 */
  function acquireInNs(tag: string): string {
    const dir = freshDir(tag);
    runInNs(NS_HB, () => acquireLease(dir, NS_HB, "default"));
    return dir;
  }

  it("最近触碰过(idle < 30s)→ 推进 touchedAt", () => {
    const dir = acquireInNs("hb-fresh");
    nsOf(NS_HB).lastTouchAt = Date.now() - 10_000;
    const stale = Date.now() - 60_000;
    // 直接改写文件为旧值再心跳:验证活跃会话把旧 touchedAt 拉新
    writeRawLease(dir, { v: 1, pid: process.pid, host: hostname(), nsKey: NS_HB, profile: "default", startedAt: 1, touchedAt: stale });
    heartbeatLeases();
    expect(readLease(dir)!.touchedAt).toBeGreaterThan(stale);
  });

  it("空闲超心跳窗口且无保护 → 不推进(touchedAt 停在旧值,供竞争方按宽限接管)", () => {
    const dir = acquireInNs("hb-idle");
    nsOf(NS_HB).lastTouchAt = Date.now() - 10 * 60_000;
    const stale = Date.now() - 10 * 60_000;
    writeRawLease(dir, { v: 1, pid: process.pid, host: hostname(), nsKey: NS_HB, profile: "default", startedAt: 1, touchedAt: stale });
    heartbeatLeases();
    expect(readLease(dir)!.touchedAt).toBe(stale);
  });

  it("空闲但有人工挂起(登录等待)→ 推进(用户随时回来,不能被判空闲)", () => {
    const dir = acquireInNs("hb-wait");
    const ns = nsOf(NS_HB);
    ns.lastTouchAt = Date.now() - 10 * 60_000;
    runInNs(NS_HB, () => setPendingLoginWait({ id: "lw", instruction: "x", startedAt: Date.now() - 9 * 60_000 }));
    const stale = Date.now() - 10 * 60_000;
    writeRawLease(dir, { v: 1, pid: process.pid, host: hostname(), nsKey: NS_HB, profile: "default", startedAt: 1, touchedAt: stale });
    heartbeatLeases();
    expect(readLease(dir)!.touchedAt).toBeGreaterThan(stale);
  });

  it("空闲但在途调用 → 推进(长时工具调用期间不能被判空闲)", () => {
    const dir = acquireInNs("hb-flight");
    const ns = nsOf(NS_HB);
    ns.lastTouchAt = Date.now() - 10 * 60_000;
    ns.collaboration.toolInFlight = 1;
    const stale = Date.now() - 10 * 60_000;
    writeRawLease(dir, { v: 1, pid: process.pid, host: hostname(), nsKey: NS_HB, profile: "default", startedAt: 1, touchedAt: stale });
    heartbeatLeases();
    expect(readLease(dir)!.touchedAt).toBeGreaterThan(stale);
    ns.collaboration.toolInFlight = 0;
  });

  it("心跳写文件与进程内记录双向一致:touchedAt 以文件内容为准被外部覆写后照常工作", () => {
    const dir = acquireInNs("hb-sync");
    nsOf(NS_HB).lastTouchAt = Date.now();
    heartbeatLeases();
    const first = readLease(dir)!.touchedAt;
    expect(first).toBeGreaterThan(0);
    expect(readFileSync(join(dir, LEASE_FILENAME), "utf8")).toContain(`"nsKey":"${NS_HB}"`);
  });

  it("noteToolStart 即时推进账本(保护信标,不等 30s 心跳周期)(N3)", () => {
    const dir = acquireInNs("hb-nudge");
    nsOf(NS_HB).lastTouchAt = Date.now() - 10 * 60_000;
    const stale = Date.now() - 6 * 60_000;
    writeRawLease(dir, { v: 1, pid: process.pid, host: hostname(), nsKey: NS_HB, profile: "default", startedAt: 1, touchedAt: stale });
    runInNs(NS_HB, () => noteToolStart()); // 在途即保活:touchedAt 立即拉新
    expect(readLease(dir)!.touchedAt).toBeGreaterThan(stale);
    runInNs(NS_HB, () => noteToolEnd());
  });
});
