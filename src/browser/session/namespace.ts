// dsh-browser · 会话命名空间 (ns-core)
//
// 按调用方 DSH SessionId 给浏览器会话状态分桶:每个命名空间(Namespace)
// 持有独立的当前 profile、浏览器/profile 状态表、命名上下文、表单快照、
// 人机协作挂起状态与录制 buffer —— 多会话(多对话 / Agent Teams 队友)并发
// 使用 browser_* 工具时互不串台。设计文档:docs/design/multi-session-isolation.md。
//
// key 解析优先级:exec.agent.id(DSH 宿主每次工具调用携带的 Agent 会话 id)
// → exec.transportSessionId(MCP Streamable HTTP 的传输层会话 id)
// → "shared"(MCP stdio / 裸调用降级,等价 0.11 全局单例行为)。
// config.scope === "shared" 时强制全局单桶(兼容开关)。
//
// ns 经 AsyncLocalStorage 从 register.ts 的工具包装层(唯一拦截点)传播到
// session.ts 门面;无 ALS 上下文(定时器/面板路由/直接函数调用)回落
// "shared" —— 定时器类调用方(Reaper)必须显式持 key,不走 ALS。
import { AsyncLocalStorage } from "node:async_hooks";
import type { ToolRunContext } from "../../lib/types.js";
import type { BrowserConfig, FormField, NamedContext, ProfileState, SelectorHint } from "../types.js";
import { AUTO_PROFILE_PREFIX, autoProfileNameOf } from "./profile.js";

/** 调试日志(与 session.ts debugLog 同款:DSH_BROWSER_DEBUG=1 时输出 stderr)。 */
export function debugLog(msg: string): void {
  if (process.env.DSH_BROWSER_DEBUG) console.error(`[dsh-browser] ${new Date().toISOString()} ${msg}`);
}

/** 命名空间 key:DSH SessionId 原文,或 "shared"。 */
export type NsKey = string;

/** 全局单桶 key:scope=shared、MCP stdio、无 agent 上下文时的降级落点。 */
export const SHARED_NS: NsKey = "shared";

// ---------------------------------------------------------------------------
// 人机协作挂起状态类型(原 session/collaboration.ts 模块级单槽;P1 起迁入
// Namespace.collaboration 按会话分桶,面板侧由路由函数跨 ns 汇聚,见 6.5)
// ---------------------------------------------------------------------------

/** 人工接管等待状态(browser_pause_for_human 等待期间非空)。 */
export interface NsPauseState {
  instruction: string;
  startedAt: number;
}

/** 一次待审批的敏感操作(browser_confirm 等待期间供面板展示与提交决策)。 */
export interface PendingConfirm {
  id: string;
  reason: string;
  tool?: string;
  args?: Record<string, any>;
  startedAt: number;
  decision?: "allowed" | "denied";
}

/** 一次等待人工登录的请求(browser_wait_for_login 等待期间供面板展示与确认)。 */
export interface PendingLoginWait {
  id: string;
  instruction: string;
  startedAt: number;
  /** 用户点「我已完成登录」后置 true。 */
  done?: boolean;
}

/** 一次待点选的教学请求(browser_pick_element 等待期间供面板展示与提交)。 */
export interface PendingPick {
  id: string;
  instruction: string;
  startedAt: number;
  /** 建立等待时快照的推流帧视口 CSS 尺寸(CDP metadata);坐标换算基准。 */
  deviceWidth?: number;
  deviceHeight?: number;
  /** 面板提交的点选结果(截图位图像素坐标 + 截图尺寸)。 */
  pick?: { x: number; y: number; imgW: number; imgH: number };
}

/** 一个命名空间的人机协作挂起状态(原 session/collaboration.ts 模块级单例)。 */
export interface NsCollaboration {
  /** 人工接管等待(browser_pause_for_human)。 */
  pauseState: NsPauseState | null;
  /** 待审批请求(browser_confirm)。 */
  pendingConfirm: PendingConfirm | null;
  /** 待登录确认请求(browser_wait_for_login)。 */
  pendingLoginWait: PendingLoginWait | null;
  /** 待点选教学请求(browser_pick_element)。 */
  pendingPick: PendingPick | null;
  /** 在途 live 工具调用数(面板重跑 409 判定;原模块级 toolInFlight)。 */
  toolInFlight: number;
}

// ---------------------------------------------------------------------------
// 录制状态类型(原 session/recorder.ts 模块级单例;P1 起迁入
// Namespace.recording,录制 buffer / 回放数据源按会话隔离)
// ---------------------------------------------------------------------------

/** 一次工具调用的记录(操作轨迹 / 录制 / 回放共用)。 */
export interface TestCall {
  tool: string;
  args: Record<string, any>;
  ok: boolean;
  ms: number;
  ts: number;
  error?: string;
  /** 录制时采集的选择器指纹(回放自愈用;register 包装层异步补齐)。 */
  meta?: { hint?: SelectorHint; source?: "human" };
  /** source: "human" 表示这条来自用户在浏览器中的手动操作(混合录制)。 */
  source?: "human";
}

/** 一个命名空间的录制状态(原 session/recorder.ts 模块级单例)。 */
export interface NsRecording {
  /** 当前录制中的 buffer(非空 = 录制中;原 recordingSteps)。 */
  steps: TestCall[] | null;
  /** 最近一次 start→stop 的录制结果(save 优先使用;原 lastRecording)。 */
  lastRecording: TestCall[] | null;
  /** 最近一次 agent DOM 操作时间戳(工具回声去重窗口基准;原 lastAgentActionAt)。 */
  lastAgentActionAt: number;
  /**
   * 操作轨迹 buffer(按会话隔离;原 recorder.ts 模块级单例 testLog —— 迁移前
   * 多会话并发时互相冲刷 500 条上限且查询串台,违背隔离承诺)。
   */
  testLog: TestCall[];
}

/** 一个调用方会话的浏览器状态命名空间。 */
export interface Namespace {
  key: NsKey;
  /** 当前 profile 名(原 session.ts 模块级 currentProfile)。 */
  currentProfile: string;
  /**
   * 用户是否显式切换过 profile(browser_profile use)。置位后 defaultProfile /
   * autoProfile 的自动绑定不再改写 —— 显式选择永远赢过自动绑定。
   */
  profilePinned: boolean;
  /** profile 名 → 会话状态(原 session.ts 模块级 profileStates)。 */
  profiles: Map<string, ProfileState>;
  /** 命名隔离上下文(browser_context;原 session.ts 模块级 namedContexts)。 */
  namedContexts: Map<string, NamedContext>;
  /** 已保存的表单回放(原 session.ts 模块级 savedForms)。 */
  savedForms: Map<string, FormField[]>;
  /** 最近一次 browser_form 填充的字段(原 session.ts 模块级 lastFormFields)。 */
  lastFormFields: FormField[];
  /** 最近一次工具触碰时间戳(getPage 打点;外部导航判定基准)。 */
  lastToolTouchAt: number;
  /** 人机协作挂起状态(登录等待/审批/点选/人工接管/在途计数,按会话隔离)。 */
  collaboration: NsCollaboration;
  /** 录制 buffer 与最近录制结果(按会话隔离)。 */
  recording: NsRecording;
  /** 命名空间创建时间(Reaper 排序用)。 */
  createdAt: number;
  /** 最近一次触碰时间(Reaper idle 计算;getPage 打点时同步更新)。 */
  lastTouchAt: number;
}

/** 全局命名空间注册表:key → Namespace。doctor / Reaper 遍历用。 */
const nsRegistry = new Map<NsKey, Namespace>();

/**
 * userDataDir 占用登记:resolve 后的持久化目录绝对路径 → 占用方 ns key。
 * launchProfile 启动成功后登记;closeNamespace 释放本 ns 名下条目。
 * 跨 ns 占用同一目录(同一 Chromium profile 无法被两个进程安全共享)时
 * launchProfile 抛结构化错误,把 SingletonLock 互踢从"玄学失败"变成一句话可诊断。
 */
const userDataDirOwners = new Map<string, NsKey>();

/** userDataDir 占用登记表(只读遍历面;launchProfile 冲突检测 / doctor 用)。 */
export function userDataDirOwnersOf(): Map<string, NsKey> {
  return userDataDirOwners;
}

const nsStorage = new AsyncLocalStorage<NsKey>();

/** 日志/面板展示用的短 id:取前 8 位,防全量 SessionId 刷屏。 */
export function shortNs(key: NsKey): string {
  return key === SHARED_NS ? "shared" : key.slice(0, 8);
}

/** 命名空间注册表(只读遍历面;Reaper/doctor 用)。 */
export function nsRegistryOf(): Map<NsKey, Namespace> {
  return nsRegistry;
}

/** 取(或惰性创建)一个命名空间;缺省解析当前 ALS 上下文。 */
export function nsOf(key: NsKey = currentNsKey()): Namespace {
  let ns = nsRegistry.get(key);
  if (ns === undefined) {
    ns = {
      key,
      currentProfile: "default",
      profilePinned: false,
      profiles: new Map(),
      namedContexts: new Map(),
      savedForms: new Map(),
      lastFormFields: [],
      lastToolTouchAt: 0,
      collaboration: {
        pauseState: null,
        pendingConfirm: null,
        pendingLoginWait: null,
        pendingPick: null,
        toolInFlight: 0,
      },
      recording: { steps: null, lastRecording: null, lastAgentActionAt: 0, testLog: [] },
      createdAt: Date.now(),
      lastTouchAt: Date.now(),
    };
    nsRegistry.set(key, ns);
  }
  return ns;
}

/** 当前 ALS 上下文的 ns key;无上下文(定时器/面板路由/直接调用)回落 shared。 */
export function currentNsKey(): NsKey {
  return nsStorage.getStore() ?? SHARED_NS;
}

/** 在指定命名空间内执行 fn:register.ts 包装层的唯一传播入口。 */
export function runInNs<T>(key: NsKey, fn: () => T): T {
  return nsStorage.run(key, fn);
}

/**
 * 从工具执行上下文解析 ns key:
 * 1. config.scope === "shared" → 强制全局单桶(0.11 兼容开关);
 * 2. exec.agent.id(DSH 宿主 Agent 会话 id)→ 按会话分桶;
 * 3. exec.transportSessionId(MCP HTTP 传输层会话 id)→ 按客户端分桶;
 * 4. 其余(MCP stdio / 裸调用)→ shared。
 */
export function resolveNsKey(exec: ToolRunContext | undefined, config: BrowserConfig | undefined): NsKey {
  if (config?.scope === "shared") return SHARED_NS;
  const agentId = (exec as { agent?: { id?: unknown } } | undefined)?.agent?.id;
  if (typeof agentId === "string" && agentId !== "") return agentId;
  const transportId = (exec as { transportSessionId?: unknown } | undefined)?.transportSessionId;
  if (typeof transportId === "string" && transportId !== "") return transportId;
  return SHARED_NS;
}

// autoProfile 派生名/目录与路径净化集中在 session/profile.ts(单一来源);
// 这里重导出保持既有 import 面不变。
export { autoProfileNameOf, autoProfileUserDataDir, effectiveUserDataDir, profileConfig, resolveProfileUserDataDir } from "./profile.js";

/**
 * profile 自动绑定(路线 B1/B2,docs/design/parallel-browser-two-routes.md §2.2):
 * 把未显式选择 profile 的会话落到实例/会话专属 profile,让并发各用各的 userDataDir,
 * SingletonLock 互不相干。优先级:autoProfile(B2,scope=session 且非 shared 桶)
 * > defaultProfile(B1)> "default"(现状)。已 pinned(用户显式 browser_profile use)
 * 的会话不改写 —— 显式选择永远赢过自动绑定。
 * 种子点:register.ts 工具包装层(所有 live 调用的唯一必经点);缺省值 "default"
 * 不写(保持 nsOf 的初始值,零开销路径)。
 */
export function applyProfileBinding(nsKey: NsKey, config: BrowserConfig | undefined): void {
  const ns = nsOf(nsKey);
  if (ns.profilePinned) return;
  const autoOn = config?.autoProfile === true && config.scope !== "shared" && nsKey !== SHARED_NS;
  // 已有活浏览器时不改绑:改绑只是换指针,旧浏览器不会关闭 —— 会留下看不见的
  // 第二只浏览器并继续占着它的 userDataDir(直到 Reaper 回收)。配置变更的
  // 正规路径是 index.ts 的 LAUNCH_CONFIG_KEYS(改动即关闭旧浏览器)后再绑定。
  if ([...ns.profiles.values()].some((ps) => ps.browser !== null || ps.context !== null)) {
    // autoProfile 会话静默退出隔离的可观测化(P4):auto 开启但 currentProfile
    // 是非 auto 手动 profile(如显式 open 了 default),后续调用不会再改绑,
    // 该会话从此与其他会话共用目录 —— 不打日志就是无感退化,违背隔离预期。
    if (autoOn && !ns.currentProfile.startsWith(AUTO_PROFILE_PREFIX)) {
      debugLog(
        `autoProfile 会话 ${shortNs(nsKey)} 已绑定手动 profile "${ns.currentProfile}" 且有活浏览器,` +
          `自动隔离不再生效(目录不派生)。出路:browser_close 后自动落回 auto profile,或显式 browser_profile use 保持现状`,
      );
    }
    return;
  }
  if (autoOn) {
    ns.currentProfile = autoProfileNameOf(nsKey);
    return;
  }
  const dp = typeof config?.defaultProfile === "string" && config.defaultProfile !== "" ? config.defaultProfile : "default";
  if (dp !== "default") ns.currentProfile = dp;
}

/** 是否有人机协作挂起(登录等待/审批/点选/人工接管);Reaper 回收豁免 + 驱逐不可驱逐判定。 */
export function hasPendingHumanWait(ns: Namespace): boolean {
  const c = ns.collaboration;
  return (
    c.pauseState !== null ||
    c.pendingConfirm !== null ||
    c.pendingLoginWait !== null ||
    c.pendingPick !== null
  );
}

/** 最近一次人工挂起的开始时间(无挂起返回 null;仅供 nsIdleMs 使用,不外暴)。 */
function pendingHumanWaitSince(ns: Namespace): number | null {
  const c = ns.collaboration;
  let latest: number | null = null;
  for (const p of [c.pauseState, c.pendingConfirm, c.pendingLoginWait, c.pendingPick]) {
    if (p !== null && (latest === null || p.startedAt > latest)) latest = p.startedAt;
  }
  return latest;
}

/**
 * 命名空间空闲毫秒 = now - max(lastTouchAt, 挂起开始时间)。
 * 挂起人机等待期间不累积空闲(用户可能随时回到面板操作),
 * Reaper 回收与 maxBrowsers 驱逐共用本口径(设计文档 6.4)。
 */
export function nsIdleMs(ns: Namespace, now = Date.now()): number {
  const since = pendingHumanWaitSince(ns);
  return now - Math.max(ns.lastTouchAt, since ?? 0);
}
