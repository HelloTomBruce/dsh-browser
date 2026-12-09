// dsh-browser · 会话管理 — 人机协同、审批与在途计数状态
//
// P1 隔离生效(docs/design/multi-session-isolation.md 6.5):全部挂起状态从
// 模块级单槽迁入 Namespace.collaboration,每个会话可独立挂起登录等待/审批/
// 点选教学,互不吞并。两类访问面:
// - 工具侧(有 ALS 上下文):set*/get*/clear* 按 nsOf() 读写调用方自己的桶;
// - 面板侧(HTTP 端点,无 ALS):currentPause/panelPending* 跨 ns 路由到
//   最近发起等待的会话(lastActive),resolve* 按 id 跨 ns 定位提交目标。
// 面板人工等待单槽:第二个会话发起人工等待时由 assertHumanWaitSlotAvailable
// 抛结构化错误(附占用方短 id 与出路指引),不再互相覆盖。
import { nsOf, nsRegistryOf, shortNs, type Namespace, type NsKey } from "./namespace.js";
import { nudgeLeases } from "./lease.js"; // 保护信标:登记即推进占用账本,压窄跨进程接管盲窗

// 挂起状态类型已上移 ns-core(Namespace 容器需要);此处转发保持既有 import 路径。
export type {
  NsPauseState,
  PendingConfirm,
  PendingLoginWait,
  PendingPick,
} from "./namespace.js";
import type {
  NsPauseState,
  PendingConfirm,
  PendingLoginWait,
  PendingPick,
} from "./namespace.js";

let interactivePanelPresent = true;

/** 标记当前宿主环境是否挂载了交互面板(DSH 插件=true;独立 MCP 模式=false)。 */
export function setInteractivePanelPresent(present: boolean): void {
  interactivePanelPresent = present;
}

export function isInteractivePanelPresent(): boolean {
  return interactivePanelPresent;
}

// ---------------------------------------------------------------------------
// 人工接管等待(browser_pause_for_human)
// ---------------------------------------------------------------------------

/** 当前命名空间设置人工接管等待提示(工具侧,ALS 作用域)。 */
export function setPauseInstruction(instruction: string): void {
  nsOf().collaboration.pauseState = { instruction, startedAt: Date.now() };
  nudgeLeases(); // 挂起即保活:竞争方读账本不能判本会话空闲
}

/** 清除当前命名空间的人工接管等待(工具侧,ALS 作用域)。 */
export function clearPauseInstruction(): void {
  nsOf().collaboration.pauseState = null;
}

/**
 * 面板路由:全部命名空间中最近发起的人工接管等待(等待期间面板展示提示语)。
 * 单槽约束下至多一个会话挂起;跨 ns 取 startedAt 最新者兜底瞬态并存。
 */
export function currentPause(): NsPauseState | null {
  let best: NsPauseState | null = null;
  for (const ns of nsRegistryOf().values()) {
    const pause = ns.collaboration.pauseState;
    if (pause !== null && (best === null || pause.startedAt > best.startedAt)) best = pause;
  }
  return best;
}

// ---------------------------------------------------------------------------
// 敏感操作审批(browser_confirm)
// ---------------------------------------------------------------------------

/** 当前命名空间登记待审批请求(工具侧,ALS 作用域)。 */
export function setPendingConfirm(entry: PendingConfirm): void {
  nsOf().collaboration.pendingConfirm = entry;
  nudgeLeases(); // 挂起即保活:竞争方读账本不能判本会话空闲
}

/** 当前命名空间的待审批请求(工具侧轮询用,ALS 作用域)。 */
export function getPendingConfirm(): PendingConfirm | null {
  return nsOf().collaboration.pendingConfirm;
}

export function clearPendingConfirm(): void {
  nsOf().collaboration.pendingConfirm = null;
}

/** 面板路由:跨 ns 取最近发起的待审批请求(GET /confirm 展示用)。 */
export function panelPendingConfirm(): PendingConfirm | null {
  let best: PendingConfirm | null = null;
  for (const ns of nsRegistryOf().values()) {
    const pending = ns.collaboration.pendingConfirm;
    if (pending !== null && (best === null || pending.startedAt > best.startedAt)) best = pending;
  }
  return best;
}

/**
 * 面板提交审批决策:按 id 跨 ns 定位目标请求;id 不匹配(已被新审批取代/
 * 超时清理)时返回 false。POST /confirm 无 ALS 上下文,必须全局路由。
 */
export function resolveConfirm(id: string, decision: "allowed" | "denied"): boolean {
  for (const ns of nsRegistryOf().values()) {
    const pending = ns.collaboration.pendingConfirm;
    if (pending !== null && pending.id === id) {
      pending.decision = decision;
      return true;
    }
  }
  return false;
}

// ---------------------------------------------------------------------------
// 等待人工登录(browser_wait_for_login):登录完成由用户主动告知——面板常驻
// 登录等待卡点「我已完成登录」→ POST /login → resolveLoginWait。不再自动
// 猜测登录状态(启发式对登录表单隐藏不卸载/URL 仍含 auth 子串的 SPA 会永久
// 漏判,用户已登录仍空转到超时)。
// ---------------------------------------------------------------------------

/** 当前命名空间登记登录等待请求(工具侧,ALS 作用域)。 */
export function setPendingLoginWait(entry: PendingLoginWait): void {
  nsOf().collaboration.pendingLoginWait = entry;
  nudgeLeases(); // 挂起即保活:竞争方读账本不能判本会话空闲
}

/** 当前命名空间的登录等待请求(工具侧轮询用,ALS 作用域)。 */
export function getPendingLoginWait(): PendingLoginWait | null {
  return nsOf().collaboration.pendingLoginWait;
}

export function clearPendingLoginWait(): void {
  nsOf().collaboration.pendingLoginWait = null;
}

/** 面板路由:跨 ns 取最近发起的登录等待请求(GET /login 展示用)。 */
export function panelPendingLoginWait(): PendingLoginWait | null {
  let best: PendingLoginWait | null = null;
  for (const ns of nsRegistryOf().values()) {
    const pending = ns.collaboration.pendingLoginWait;
    if (pending !== null && (best === null || pending.startedAt > best.startedAt)) best = pending;
  }
  return best;
}

/** 面板提交「用户已完成登录」:按 id 跨 ns 定位;不匹配返回 false。 */
export function resolveLoginWait(id: string): boolean {
  for (const ns of nsRegistryOf().values()) {
    const pending = ns.collaboration.pendingLoginWait;
    if (pending !== null && pending.id === id) {
      pending.done = true;
      return true;
    }
  }
  return false;
}

// ---------------------------------------------------------------------------
// 面板点选教学(browser_pick_element):agent 挂起等待,用户在实时画面大图上
// 点击目标元素,面板把「截图位图像素坐标 + 图片尺寸」POST 回来,Node 侧按
// CDP metadata(deviceWidth/Height)换算成页面视口 CSS 坐标后 elementFromPoint。
// ---------------------------------------------------------------------------

/** 当前命名空间登记点选教学请求(工具侧,ALS 作用域)。 */
export function setPendingPick(entry: PendingPick): void {
  nsOf().collaboration.pendingPick = entry;
  nudgeLeases(); // 挂起即保活:竞争方读账本不能判本会话空闲
}

/** 当前命名空间的点选请求(工具侧轮询用,ALS 作用域)。 */
export function getPendingPick(): PendingPick | null {
  return nsOf().collaboration.pendingPick;
}

export function clearPendingPick(): void {
  nsOf().collaboration.pendingPick = null;
}

/** 面板路由:跨 ns 取最近发起的点选请求(GET /pick 展示用)。 */
export function panelPendingPick(): PendingPick | null {
  let best: PendingPick | null = null;
  for (const ns of nsRegistryOf().values()) {
    const pending = ns.collaboration.pendingPick;
    if (pending !== null && (best === null || pending.startedAt > best.startedAt)) best = pending;
  }
  return best;
}

/** 面板提交点选坐标:按 id 跨 ns 定位;不匹配(已被新请求取代/超时清理)返回 false。 */
export function resolvePick(
  id: string,
  pick: { x: number; y: number; imgW: number; imgH: number },
): boolean {
  for (const ns of nsRegistryOf().values()) {
    const pending = ns.collaboration.pendingPick;
    if (pending !== null && pending.id === id) {
      pending.pick = pick;
      return true;
    }
  }
  return false;
}

// ---------------------------------------------------------------------------
// 面板人工等待单槽约束(设计文档 6.5,决策点 D5):同一时刻面板只服务一个
// 「等待人工」的会话。第二个会话发起人工等待(登录/审批/点选/人工接管)时
// 抛结构化错误,列出占用方会话短 id 与出路指引;同会话内并发等待不受影响
// (沿用既有「新请求取代旧请求」语义)。
// ---------------------------------------------------------------------------

/** 占用方的等待类型中文标签(错误消息与结构化字段用)。 */
function occupiedKindOf(ns: Namespace): string | null {
  const c = ns.collaboration;
  if (c.pendingLoginWait !== null) return "登录等待";
  if (c.pendingConfirm !== null) return "审批";
  if (c.pendingPick !== null) return "点选教学";
  if (c.pauseState !== null) return "人工接管等待";
  return null;
}

/** 命名空间当前挂起的人工等待类型(无挂起返回 null);doctor ns 视图用。 */
export function pendingHumanWaitKindOf(ns: Namespace): string | null {
  return occupiedKindOf(ns);
}

/**
 * 面板人工等待单槽检查:其他会话已有挂起的人工等待时抛结构化错误。
 * wantKind 为当前会话要发起的等待类型(仅用于错误文案);同命名空间调用直接放行。
 */
export function assertHumanWaitSlotAvailable(wantKind: string): void {
  const current = nsOf();
  for (const ns of nsRegistryOf().values()) {
    if (ns === current) continue;
    const occupied = occupiedKindOf(ns);
    if (occupied === null) continue;
    const err = new Error(
      `dsh-browser: 会话 ${shortNs(ns.key)} 正在等待人工操作(${occupied}),面板同一时刻只能服务一个等待人工的会话` +
        `——本次${wantKind}未发起。请先在面板完成或让该会话取消等待后再试;` +
        `或错峰发起人工等待(并发会话请各自使用独立流程,scope:"shared" 仅恢复全局单桶,不解除本约束)`,
    ) as Error & { code: string; occupiedBy: string; occupiedKind: string };
    err.code = "humanWaitSlotBusy";
    err.occupiedBy = ns.key;
    err.occupiedKind = occupied;
    throw err;
  }
}

// ---------------------------------------------------------------------------
// 在途工具计数(F2 面板一键重跑的忙碌判定):agent 会话有 live 浏览器工具
// 调用在途时,POST /runs/rerun 回 409(面板据此置灰重跑按钮)。计数随 ns
// 分桶(register 包装层在 ALS 内打点),面板判定跨 ns 聚合——任一会话忙碌
// 都不应让面板重跑插进去。
// ---------------------------------------------------------------------------

/** live 工具调用开始(register 包装层调用;计入调用方命名空间)。 */
export function noteToolStart(): void {
  nsOf().collaboration.toolInFlight++;
  nudgeLeases(); // 在途即保活:把接管盲窗从 30s 心跳压到毫秒级(lease.ts nudgeLeases)
}

/** live 工具调用结束(成功/失败都算结束)。 */
export function noteToolEnd(): void {
  const c = nsOf().collaboration;
  if (c.toolInFlight > 0) c.toolInFlight--;
}

/** 当前在途的 live 工具调用总数(跨 ns 聚合;0 = 全部会话空闲)。 */
export function activeToolCalls(): number {
  let total = 0;
  for (const ns of nsRegistryOf().values()) total += ns.collaboration.toolInFlight;
  return total;
}
