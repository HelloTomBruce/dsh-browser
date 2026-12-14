// dsh-browser · 会话管理 — 浏览器资源 Reaper(空闲回收)
//
// 60s 周期扫描 nsRegistry:idle 超过 config.idleTtlMs(默认 30 分钟,0 =
// 不回收)的命名空间关闭其浏览器并释放 userDataDir 占用,保留 Namespace
// 元数据(注册表条目不摘除),调用方下次触碰即按原会话身份冷启。
// 有人机协作挂起(登录等待/审批/点选/人工接管)的 ns 永不回收。
// idle 口径 = now - max(lastTouchAt, 挂起开始时间),见 namespace.nsIdleMs。
//
// 定时器回调不在任何 ALS 上下文内:遍历注册表显式持 ns key / Namespace
// 对象,全程不读 currentNsKey()(设计文档 6.4「定时器路径不走 ALS」)。
import { closeNamespace, namespacesOf } from "../session.js";
import {
  hasPendingHumanWait,
  nsIdleMs,
  type NsKey,
} from "./namespace.js";
import { autoGcOnce, type AutoGcResult } from "./auto-gc.js";
import { debugLog } from "./namespace.js";
import { homedir } from "node:os";
import { join } from "node:path";
import type { BrowserConfig, ProfileState } from "../types.js";

/** Reaper 扫描周期(60s;idleTtlMs 默认 30min,两档都远大于工具调用时长)。 */
export const REAPER_INTERVAL_MS = 60_000;

/** 一轮回收的结果(诊断与测试断言用)。 */
export interface ReapResult {
  /** 本轮被回收的 ns:key 与回收时的 idle 时长。 */
  reaped: { key: NsKey; idleMs: number }[];
  /** 本轮 auto 目录磁盘 GC 结果(P5;ttl=0 时 removed 恒空)。 */
  autoGc: AutoGcResult;
}

/** ns 是否还持有浏览器(纯元数据空壳无需回收)。 */
function hasLiveBrowser(ns: {
  profiles: Map<string, ProfileState>;
}): boolean {
  for (const state of ns.profiles.values()) {
    if (state.browser !== null || state.context !== null) return true;
  }
  return false;
}

/**
 * 执行一轮空闲回收:扫全部命名空间,把「持有浏览器 + 无人工挂起 +
 * idle ≥ idleTtlMs(idleTtlMs > 0)」的 ns 关浏览器保留元数据。
 * 显式接收 now,测试可直接传入时间点(配合 fake timers 不必要)。
 */
export async function reapOnce(config: BrowserConfig, now = Date.now()): Promise<ReapResult> {
  const ttl = Number(config.idleTtlMs ?? 1_800_000);
  const reaped: ReapResult["reaped"] = [];
  if (!(ttl > 0)) return { reaped, autoGc: { removed: [], skipped: 0 } }; // 0 = 不回收
  for (const ns of namespacesOf().values()) {
    // 双豁免:人工挂起(用户随时回面板操作)与在途调用(toolInFlight——
    // 长时 browser_eval/browser_wait 期间绝不能从脚下抽走浏览器,与容量闸同口径)
    if (hasPendingHumanWait(ns) || ns.collaboration.toolInFlight > 0) continue;
    if (!hasLiveBrowser(ns)) continue; // 空壳元数据无需关闭
    const idleMs = nsIdleMs(ns, now);
    if (idleMs < ttl) continue;
    reaped.push({ key: ns.key, idleMs });
    // closeNamespace 关浏览器 + 释放 userDataDir 占用,保留注册表条目(冷启语义)
    await closeNamespace(ns).catch(() => {});
  }
  // autoProfile 目录磁盘 GC(P5):四重保守判据(空闲/无主/无账本/无活锁)下
  // 删除无主 auto 目录,防止一次性会话的 profile 目录无限累积。失败静默
  // (下一轮再试),DSH_BROWSER_DEBUG=1 时留痕。
  const gc = autoGcOnce(join(homedir(), ".dsh-browser", "auto"), now, ttl);
  if (gc.removed.length > 0) {
    debugLog(`auto 目录 GC:清理 ${gc.removed.length} 个无主目录(${gc.removed.map((d) => d.split("/").pop()).join(", ")})`);
  }
  return { reaped, autoGc: gc };
}

let reaperTimer: ReturnType<typeof setInterval> | null = null;

/** 启动 Reaper 定时器(幂等;config 按引用捕获,volatile 字段每轮读取最新值)。 */
export function startReaper(config: BrowserConfig): void {
  if (reaperTimer !== null) return;
  reaperTimer = setInterval(() => {
    void reapOnce(config).catch(() => {});
  }, REAPER_INTERVAL_MS);
  reaperTimer.unref?.();
}

/** 停止 Reaper 定时器(插件 dispose 时调用)。 */
export function stopReaper(): void {
  if (reaperTimer !== null) {
    clearInterval(reaperTimer);
    reaperTimer = null;
  }
}

/** Reaper 是否在运行(诊断/测试用)。 */
export function reaperRunning(): boolean {
  return reaperTimer !== null;
}
