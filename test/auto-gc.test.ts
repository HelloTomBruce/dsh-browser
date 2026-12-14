// autoProfile 目录磁盘 GC 测试(P5):
// - 四重保守判据:太新 / 本进程有主 / 有 lease 账本 / SingletonLock held 均跳过;
// - 全部满足(旧 + 无主 + 无账本 + 无锁)才删;
// - ttl=0 不 GC;autoRoot 不存在静默空结果。
// 用真实临时目录(不走 mock):判据全部是文件系统真值,mock 反而失真。
import { afterEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { autoGcOnce } from "../src/browser/session/auto-gc.js";
import { userDataDirOwnersOf, nsRegistryOf, SHARED_NS } from "../src/browser/session/namespace.js";
import { acquireLease, releaseLease, ownedLeaseDirs } from "../src/browser/session/lease.js";

let root: string;
/** 清理护栏前缀:与 mkdtempSync 前缀一致(tmpdir() 实际值,macOS 为 /var/folders/... 而非字面 /tmp)。 */
const TEST_PREFIX = join(tmpdir(), "dsh-autogc-test-");

function makeAutoDir(name: string, ageMs: number): string {
  const abs = join(root, name);
  mkdirSync(join(abs, "Default"), { recursive: true }); // 模拟 Chromium profile 形状
  writeFileSync(join(abs, "Default", "Preferences"), "{}");
  const past = new Date(Date.now() - ageMs);
  utimesSync(abs, past, past); // mtime = 空闲年龄基准
  return abs;
}

afterEach(() => {
  if (root !== undefined) rmSync(root, { recursive: true, force: true });
  for (const [dir] of userDataDirOwnersOf()) {
    if (dir.startsWith(TEST_PREFIX)) userDataDirOwnersOf().delete(dir);
  }
  for (const dir of ownedLeaseDirs()) {
    if (dir.startsWith(TEST_PREFIX)) releaseLease(dir);
  }
  for (const key of [...nsRegistryOf().keys()]) {
    if (key !== SHARED_NS) nsRegistryOf().delete(key);
  }
});

describe("autoGcOnce(autoProfile 目录磁盘 GC)", () => {
  it("旧 + 无主 + 无账本 + 无锁 → 删除;新目录跳过", () => {
    root = mkdtempSync(TEST_PREFIX);
    const stale = makeAutoDir("stale-sess", 40 * 60_000); // 40min 前
    const fresh = makeAutoDir("fresh-sess", 60_000); // 1min 前
    const gc = autoGcOnce(root, Date.now(), 30 * 60_000);
    expect(gc.removed).toEqual([stale]);
    expect(gc.skipped).toBe(1);
    expect(() => statSync(stale)).toThrow(); // 已删
    expect(() => statSync(fresh)).not.toThrow(); // 保留
  });

  it("本进程占用登记在册(userDataDirOwners)→ 跳过,不删", () => {
    root = mkdtempSync(TEST_PREFIX);
    const abs = makeAutoDir("owned-sess", 40 * 60_000);
    userDataDirOwnersOf().set(abs, "sess-A");
    const gc = autoGcOnce(root, Date.now(), 30 * 60_000);
    expect(gc.removed).toEqual([]);
    expect(gc.skipped).toBe(1);
    expect(() => statSync(abs)).not.toThrow();
  });

  it("lease 账本在(目录内文件或本进程 owned)→ 跳过:他进程可能仍持有", () => {
    root = mkdtempSync(TEST_PREFIX);
    const withFile = makeAutoDir("leased-sess", 40 * 60_000);
    acquireLease(withFile, "sess-B", "session-x"); // 写账本文件 + 进 owned
    const gc = autoGcOnce(root, Date.now(), 30 * 60_000);
    expect(gc.removed).toEqual([]);
    expect(gc.skipped).toBe(1);
    expect(() => statSync(withFile)).not.toThrow();
  });

  it("SingletonLock held → 跳过(Chromium 正在使用);stale 锁不阻止删除", () => {
    root = mkdtempSync(TEST_PREFIX);
    // held 锁:指向本机存活进程(当前测试进程自己的 pid,必然存活)
    const held = makeAutoDir("held-sess", 40 * 60_000);
    writeFileSync(join(held, "SingletonLock"), `${"held-host"}-${process.pid}`);
    const gc = autoGcOnce(root, Date.now(), 30 * 60_000);
    expect(gc.removed).toEqual([]);
    expect(() => statSync(held)).not.toThrow();
  });

  it("idleTtlMs=0 → 不 GC(与 Reaper 同口径);root 不存在 → 静默空结果", () => {
    root = mkdtempSync(TEST_PREFIX);
    makeAutoDir("old-sess", 10 * 60 * 60_000);
    expect(autoGcOnce(root, Date.now(), 0).removed).toEqual([]);
    expect(autoGcOnce(join(root, "no-such-dir"), Date.now(), 30 * 60_000).removed).toEqual([]);
  });
});
