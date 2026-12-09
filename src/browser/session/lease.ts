// dsh-browser · 会话管理 — userDataDir 跨进程占用账本(lease 心跳)
//
// 解决「浏览器 profile 被另一个会话的 Chrome 占用」的最后一块盲区:跨进程冲突。
// 每个 DSH 会话的 browser 工具跑在各自进程里(插件宿主进程 / MCP stdio 每客户端
// 一进程),同一 userDataDir 的第二方启动时,SingletonLock 被存活、归属正确的进程
// 持有,但孤儿判定为 owned(其宿主进程还活着)→ 现状直接结构化报错。而占用方
// 会话多数早已空闲 —— 进程内有「5 分钟空闲驱逐」,跨进程却因不知道对方是否活跃
// 而无法套用同一政策,每次都要人工介入。
//
// 本模块把「占用方是否活跃」变成跨进程可见的信号:launch 成功后在 userDataDir
// 内写 dsh-browser-lease.json(唯一双方都知道的共享路径),内容
// { v, pid, host, nsKey, profile, startedAt, touchedAt };持有方进程内 30s 心跳,
// 仅在「会话活跃或有保护状态(人工挂起/在途调用)」时推进 touchedAt —— 口径与
// 进程内驱逐完全一致。竞争方在 reclaimStaleSingleton 的 owned 分支读账本:
// touchedAt 已空闲 ≥ 宽限(同 DIR_EVICT_GRACE_MS)且 pid 与锁 pid 一致 → 放行
// 既有 TERM→KILL 回收路径,完成跨进程空闲接管。
//
// 安全边界:账本只是「允许 kill 非孤儿」的**附加**判据 —— kill 目标仍是锁 pid,
// 且必须先通过既有精确 --user-data-dir token + Chromium 家族验证;账本内容无法
// 把 kill 引向其他进程。无账本/解析失败/host 不符/pid 不符一律回落 owned 报错
// (安全方向)。
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join, resolve } from "node:path";
import { DIR_EVICT_GRACE_MS } from "./eviction.js";
import { hasPendingHumanWait, nsIdleMs, nsRegistryOf, type NsKey } from "./namespace.js";

/** 账本文件名(写在 userDataDir 内;Chromium 忽略不认识的文件)。 */
export const LEASE_FILENAME = "dsh-browser-lease.json";

/** 心跳定时器周期(30s;宽限 5min 下最多落后一个周期)。 */
export const LEASE_HEARTBEAT_INTERVAL_MS = 30_000;

/** 「活跃」判定窗口:ns idle 低于该值视为活跃,心跳推进 touchedAt。 */
const ACTIVE_FRESH_MS = 30_000;

/** 账本落盘结构(v1;读侧未知版本按解析失败处理 → 安全方向回落 owned)。 */
export interface LeaseFile {
  v: 1;
  /** 持有该 userDataDir 的 Chromium 进程 pid(与 SingletonLock 指向一致)。 */
  pid: number;
  /** 写入方主机名(共享 HOME 下防止拿别机 pid 判空闲)。 */
  host: string;
  /** 持有方会话命名空间 key(诊断展示用)。 */
  nsKey: string;
  /** 持有方 profile 名(诊断展示用)。 */
  profile: string;
  startedAt: number;
  /** 最近一次「会话活跃」时刻 —— 竞争方按 now - touchedAt >= 宽限判空闲。 */
  touchedAt: number;
}

/** 进程内持有登记:本进程名下在世的 lease(heartbeat/release 只动自己写的)。 */
interface LeaseRecord extends LeaseFile {
  absDir: string;
}

const owned = new Map<string, LeaseRecord>(); // resolve 后的目录绝对路径 → 记录

/** 账本文件路径(userDataDir 内)。 */
export function leasePathOf(userDataDir: string): string {
  return join(resolve(userDataDir), LEASE_FILENAME);
}

/** 读账本(解析失败/版本未知/任一字段缺失或类型非法 → null;调用方按无账本处理)。
 * 字段全量校验:nsKey/profile 会被 doctor 渲染进输出(不可信文件内容),startedAt
 * 参与易主判定 —— 任一畸形都按「无账本」降级,绝不向上游抛错。 */
export function readLease(userDataDir: string): LeaseFile | null {
  try {
    const raw = JSON.parse(readFileSync(leasePathOf(userDataDir), "utf8")) as LeaseFile;
    if (raw?.v !== 1) return null;
    if (!Number.isInteger(raw.pid) || raw.pid <= 0) return null;
    if (typeof raw.host !== "string" || raw.host === "") return null;
    if (typeof raw.nsKey !== "string" || raw.nsKey === "") return null;
    if (typeof raw.profile !== "string" || raw.profile === "") return null;
    if (typeof raw.startedAt !== "number" || !(raw.startedAt > 0)) return null;
    if (typeof raw.touchedAt !== "number" || !(raw.touchedAt > 0)) return null;
    return raw;
  } catch {
    return null;
  }
}

function writeLeaseFile(dir: string, lease: LeaseFile): void {
  // 临时文件 + rename 原子落盘:竞争方并发读不会读到半截 JSON(半截 → 解析失败 → owned,安全方向)
  const tmp = `${leasePathOf(dir)}.${process.pid}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(lease), "utf8");
    renameSync(tmp, leasePathOf(dir));
  } catch {
    try {
      rmSync(tmp, { force: true });
    } catch {
      /* ignore */
    }
  }
}

/**
 * launch 成功后登记持有(覆盖可能残留的旧账本 —— 本进程已实际持有锁与目录)。
 */
export function acquireLease(userDataDir: string, nsKey: NsKey, profile: string, pid = process.pid): void {
  const absDir = resolve(userDataDir);
  const now = Date.now();
  const lease: LeaseFile = {
    v: 1,
    pid,
    host: hostname(),
    nsKey,
    profile,
    startedAt: now,
    touchedAt: now,
  };
  writeLeaseFile(absDir, lease);
  owned.set(absDir, { ...lease, absDir });
}

/**
 * 注销持有(本进程只删自己名下;异常吞掉 —— 账本消失只会让竞争方回落 owned)。
 *
 * 删除前比对代际(pid + startedAt):被接管方 Chrome 被 TERM 后,断连事件可能晚于
 * 接管方 acquireLease 到达 —— 此时目录里的账本已是接管方的新账本,绝不能顺手删掉
 * (否则接管方一旦空闲心跳停更,该目录此后只能 owned 报错)。pid 相同的新 incarnation
 * 由 startedAt 区分。
 */
export function releaseLease(userDataDir: string): void {
  const absDir = resolve(userDataDir);
  const record = owned.get(absDir);
  if (record === undefined) return; // 非本进程名下(他人残留)不动
  owned.delete(absDir);
  const current = readLease(absDir);
  if (current !== null && (current.pid !== record.pid || current.startedAt !== record.startedAt)) return; // 已易主,保留
  try {
    rmSync(leasePathOf(absDir), { force: true });
  } catch {
    /* ignore */
  }
}

/**
 * 一轮心跳:对本进程名下每个 lease,仅当持有会话「活跃或有保护状态」时推进
 * touchedAt。活跃口径与进程内驱逐(evictableNamespace)互补:
 * - 人工挂起(登录等待/审批/点选/接管):用户随时回来,必须保活;
 * - 在途调用:长时 browser_eval/browser_wait 期间不能被判空闲;
 * - idle < ACTIVE_FRESH_MS:刚用过,视为活跃。
 * 三者皆否(已空闲超过一个心跳周期)不推进 —— touchedAt 停在最后活跃时刻,
 * 竞争方按宽限判定可接管。这正是进程内「5 分钟空闲驱逐」的跨进程镜像。
 */
export function heartbeatLeases(now = Date.now()): void {
  for (const record of owned.values()) {
    const ns = nsRegistryOf().get(record.nsKey);
    // 活跃 = ns 仍在注册表且(有人工挂起 | 在途调用 | 刚用过)。
    // ns 已不在注册表(理论不可达,防御):不推进,让账本自然过期供竞争方接管。
    const active =
      ns !== undefined &&
      (hasPendingHumanWait(ns) ||
        ns.collaboration.toolInFlight > 0 ||
        nsIdleMs(ns, now) < ACTIVE_FRESH_MS);
    if (!active) continue;
    record.touchedAt = now;
    const { absDir: _absDir, ...file } = record; // absDir 是进程内字段,不落盘
    writeLeaseFile(record.absDir, file);
  }
}

/**
 * 空闲接管判定:账本存在、本机、pid 与锁 pid 一致、touchedAt 已空闲 ≥ graceMs
 * → 返回账本(证明占用方会话已空闲,可放行回收);否则 null(回落 owned)。
 * graceMs 缺省取 DIR_EVICT_GRACE_MS,与进程内目录驱逐宽限同值 —— 两个进程
 * 面对同一「空闲占用方」的行为对称。
 */
export function idleLeasePid(
  userDataDir: string,
  lockPid: number,
  now = Date.now(),
  graceMs = DIR_EVICT_GRACE_MS,
): LeaseFile | null {
  const lease = readLease(userDataDir);
  if (lease === null) return null;
  if (lease.host !== hostname()) return null;
  if (lease.pid !== lockPid) return null;
  if (!(now - lease.touchedAt >= graceMs)) return null;
  return lease;
}

/** 本进程名下在世 lease(诊断/测试面)。 */
export function ownedLeaseDirs(): string[] {
  return [...owned.keys()];
}

/**
 * 保护信标:工具开始(noteToolStart)/人工挂起登记(setPending*)时同步调用,
 * 立即推进活跃 lease 的 touchedAt —— 把「占用方恰在宽限临界恢复活动」的接管盲窗
 * 从心跳周期(30s)压到竞争方「读判 → TERM」之间的毫秒级,让跨进程的
 * 「在途调用绝不能被杀」与进程内同一承诺对齐。无持有 lease 时零开销。
 */
export function nudgeLeases(now = Date.now()): void {
  if (owned.size === 0) return;
  heartbeatLeases(now);
}

// ---------------------------------------------------------------------------
// 心跳定时器(与 Reaper 同级接线;进程退出/插件卸载停表)
// ---------------------------------------------------------------------------

let heartbeatTimer: ReturnType<typeof setInterval> | null = null;

/** 启动心跳定时器(幂等;无持有 lease 时空转,零开销)。 */
export function startLeaseHeartbeat(): void {
  if (heartbeatTimer !== null) return;
  heartbeatTimer = setInterval(() => {
    try {
      heartbeatLeases();
    } catch {
      /* 心跳失败不影响持有;竞争方只会回落 owned 报错 */
    }
  }, LEASE_HEARTBEAT_INTERVAL_MS);
  heartbeatTimer.unref?.();
}

/** 停止心跳定时器(测试/进程退出)。 */
export function stopLeaseHeartbeat(): void {
  if (heartbeatTimer === null) return;
  clearInterval(heartbeatTimer);
  heartbeatTimer = null;
}

/** 心跳定时器是否在运行(测试)。 */
export function leaseHeartbeatRunning(): boolean {
  return heartbeatTimer !== null;
}
