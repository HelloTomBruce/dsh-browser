// dsh-browser · 会话管理 — autoProfile 目录磁盘 GC
//
// autoProfile(路线 B2)按会话 key 派生 `~/.dsh-browser/auto/<key>` 完整 Chromium
// profile 目录(几十 MB 起)。一次性会话(MCP HTTP 短连接 transportSessionId 等)
// 结束后目录没有任何清理路径,长期运行磁盘单调增长 —— Reaper 关浏览器是「冷启
// 语义」(保留注册表条目),不删目录。
//
// 本模块在 Reaper 周期里顺带清扫无主 auto 目录,删除判据全部取保守交集:
// 1. 目录 mtime 空闲 ≥ 阈值(与 Reaper 同口径 idleTtlMs;0 = 不 GC);
// 2. 本进程无在世句柄认领(userDataDirOwners 无此目录);
// 3. 无 lease 账本(本进程名下 owned 集合不含;目录内无 dsh-browser-lease.json)——
//    有账本 = 其他进程可能仍持有(心跳窗口),绝不碰;
// 4. 无存活 SingletonLock(probe = no-lock 或 stale)—— held = Chromium 还在用。
// 任一条件不满足即跳过,误删代价(丢登录态)远大于晚删一轮的磁盘占用。
//
// 跨进程安全性:账本/锁都是共享文件上的真值,两个进程并发 GC 同一目录时,
// 双方都只有读到「无主」才会删;rmSync 前对锁复探一次,把「他进程正在 launch」
// 的窗口压到毫秒级残余(最坏晚删一轮 60s,不损坏正在写入的目录)。
import { readdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { probeSingletonLock } from "./singleton.js";
import { readLease, ownedLeaseDirs } from "./lease.js";
import { userDataDirOwnersOf } from "./namespace.js";

export interface AutoGcResult {
  /** 本轮删除的目录绝对路径。 */
  removed: string[];
  /** 跳过的目录数(有主/有锁/有账本/太新)。 */
  skipped: number;
}

/**
 * 一轮 auto 目录清扫。autoRoot 缺省 `~/.dsh-browser/auto`;idleTtlMs 与 Reaper
 * 同源(config.idleTtlMs,默认 30 分钟,0 = 不 GC)。全路径容错:单目录失败不
 * 中断整轮(下一轮再试)。
 */
export function autoGcOnce(autoRoot: string, now = Date.now(), idleTtlMs = 1_800_000): AutoGcResult {
  const result: AutoGcResult = { removed: [], skipped: 0 };
  if (!(idleTtlMs > 0)) return result; // 0 = 不回收(与 Reaper 同口径)
  const owners = userDataDirOwnersOf();
  const owned = new Set(ownedLeaseDirs());
  let entries: string[];
  try {
    entries = readdirSync(autoRoot);
  } catch {
    return result; // 无 auto 根目录(未开过 autoProfile)= 无事可做
  }
  for (const entry of entries) {
    const abs = join(autoRoot, entry);
    let dir: import("node:fs").Stats;
    try {
      dir = statSync(abs);
    } catch {
      continue; // 并发被删等瞬时态
    }
    if (!dir.isDirectory()) continue;
    // 判据 1:目录 mtime 空闲 ≥ 阈值。Chromium 持续写 profile 文件,活跃目录
    // mtime 一直在动;停用后静止 —— mtime 即「最后一次真实使用」的保守下界。
    if (now - dir.mtimeMs < idleTtlMs) {
      result.skipped++;
      continue;
    }
    // 判据 2:本进程无在世句柄认领(占用登记真值 = 在世浏览器句柄)
    if (owners.has(abs)) {
      result.skipped++;
      continue;
    }
    // 判据 3:无 lease 账本(本进程名下 / 目录内文件任一存在 = 其他进程可能持有)
    if (owned.has(abs) || readLease(abs) !== null) {
      result.skipped++;
      continue;
    }
    // 判据 4:无存活 SingletonLock(held = Chromium 正在使用,stale/无锁才可删)。
    // 判据 3 与 4 之间留有毫秒级窗口(他进程可能刚好开始 launch),rmSync 前复探
    // 一次锁把损坏正被写入目录的概率再压一个量级;残余窗口最坏晚删一轮,可接受。
    if (probeSingletonLock(abs).state === "held") {
      result.skipped++;
      continue;
    }
    try {
      rmSync(abs, { recursive: true, force: true });
      result.removed.push(abs);
    } catch {
      result.skipped++; // 删除竞态(他进程刚好接管)下一轮再看
    }
  }
  return result;
}
