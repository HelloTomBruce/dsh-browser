// dsh-browser · 会话管理 — 浏览器驱逐判定与占用明细
//
// 容量闸(maxBrowsers,满额即驱逐最久 idle)与目录占用自愈(空闲宽限后驱逐)
// 共用同一套「可驱逐」口径,集中在此处避免两处漂移。
// 纯判定/投影,不 hold 浏览器句柄也不关闭任何东西 —— 关闭动作留在 session.ts
// (closeNamespace 需要 screencast/焦点等门面依赖,放这里会引入循环依赖)。
import { hasPendingHumanWait, nsIdleMs, nsRegistryOf, shortNs, type Namespace, type NsKey } from "./namespace.js";
import type { BrowserConfig } from "../types.js";

/**
 * 目录占用自愈驱逐的空闲宽限(设计决策点 D1/D5)。
 *
 * 5 分钟而非 60s:agent 两次工具调用之间的「思考」常超过 1 分钟,60s 宽限会把
 * 对端仍在任务中的浏览器驱逐掉(标签页/已填表单丢失)。代价不对称 ——
 * 误驱逐=对方丢状态,误拒=本方一条可重试的清晰报错,故取保守值。
 */
export const DIR_EVICT_GRACE_MS = 5 * 60_000;

/**
 * 实际生效的目录驱逐宽限:不超过 idleTtlMs(配置把回收周期调得更短时,
 * Reaper 反正会先回收,自愈宽限无需更长)。
 */
export function dirEvictGraceMs(config: BrowserConfig): number {
  const ttl = Number(config.idleTtlMs ?? 1_800_000);
  return ttl > 0 ? Math.min(DIR_EVICT_GRACE_MS, ttl) : DIR_EVICT_GRACE_MS;
}

/**
 * 可驱逐判定:无人工挂起(用户随时回面板操作)+ 无在途调用(不能从脚下抽走
 * 浏览器)+ idle ≥ graceMs。容量闸(maxBrowsers)与目录占用自愈共用同一宽限
 * (dirEvictGraceMs,见 session.ts ensureBrowserCapacity):全部太新时容量闸
 * 改走 maxBrowsersExceeded 结构化报错,不驱逐刚活跃的会话浏览器。
 */
export function evictableNamespace(ns: Namespace, now: number, graceMs: number): boolean {
  if (hasPendingHumanWait(ns) || ns.collaboration.toolInFlight > 0) return false;
  return nsIdleMs(ns, now) >= graceMs;
}

/** 在世浏览器槽位清单(全部 ns;可排除某 ns 的某 profile —— 替换式重启不占新名额)。 */
export function liveBrowserSlots(exclude?: { nsKey: NsKey; profile: string }): { ns: Namespace; profile: string }[] {
  const slots: { ns: Namespace; profile: string }[] = [];
  for (const ns of nsRegistryOf().values()) {
    for (const [profile, ps] of ns.profiles) {
      if (ps.browser === null && ps.context === null) continue;
      if (exclude !== undefined && ns.key === exclude.nsKey && profile === exclude.profile) continue;
      slots.push({ ns, profile });
    }
  }
  return slots;
}

/** 占用明细行(结构化错误用):每 ns 一行 — 短 id / 标签数 / idle / 挂起状态。 */
export function occupantLines(now: number): string[] {
  return [...nsRegistryOf().values()]
    .filter((ns) => ns.profiles.size > 0)
    .map((ns) => {
      const tabs = [...ns.profiles.values()].reduce((sum, ps) => sum + ps.pages.size, 0);
      const status = hasPendingHumanWait(ns)
        ? "人工挂起"
        : ns.collaboration.toolInFlight > 0
          ? "工具在途"
          : "空闲";
      return `  - 会话 ${shortNs(ns.key)}: ${tabs} 个标签,空闲 ${(nsIdleMs(ns, now) / 1000).toFixed(0)}s,${status}`;
    });
}
