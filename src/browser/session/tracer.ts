// dsh-browser · 会话全景时光机与链路追踪 (Session Time-Machine Tracer)
//
// P1 可观测迁移:四张 by-profile 映射(consoleLogs / failedRequests / traces /
// activeStep)从模块级 Map 迁入 ProfileState 物理字段(TracerStore 结构),
// 时间线数据随会话命名空间隔离 —— 多会话各自的时间线互不可见,/timeline
// 端点按 ns 分组输出。Tracer 本体只保留全局单调 stepCounter。
import type { Page } from "playwright-core";

export interface ConsoleLogEntry {
  type: string;
  text: string;
  timestamp: number;
  stepId?: string;
}

export interface FailedRequestEntry {
  url: string;
  method: string;
  status?: number;
  error?: string;
  timestamp: number;
  stepId?: string;
}

export interface StepTraceEntry {
  stepId: string;
  stepIndex: number;
  tool: string;
  args?: Record<string, any>;
  url: string;
  startedAt: number;
  durationMs: number;
  success: boolean;
  error?: string;
  consoleLogs: ConsoleLogEntry[];
  failedRequests: FailedRequestEntry[];
  thumbnail?: string; // base64 or file path
  /** 定位失败遥测(M6):失败阶段 + 页面特征,随 /timeline 透出,为按真实流量优化提供数据。 */
  locationFailure?: {
    phase: "zeroMatch" | "ambiguous" | "dialogOverlay" | "staleRef" | "coordinateMiss";
    candidates: number;
    dialogActive: boolean;
    hasShadow: boolean;
  };
}

/** 进行中步骤的快照(endStep 归档前挂在 TracerStore.activeStep 上)。 */
export interface TracerActiveStep {
  stepId: string;
  stepIndex: number;
  tool: string;
  args?: Record<string, any>;
  startedAt: number;
  url: string;
}

/**
 * 时间线存储(结构化接口):ProfileState 实现本结构 —— tracer 不反向依赖
 * types.ts,避免类型环;存储随 ProfileState 归命名空间,浏览器关闭时随
 * profiles 一起清空(与网络/历史/下载同生命周期)。
 */
export interface TracerStore {
  consoleLogs: ConsoleLogEntry[];
  failedRequests: FailedRequestEntry[];
  traces: StepTraceEntry[];
  activeStep: TracerActiveStep | null;
}

class SessionTracer {
  private stepCounter = 0;

  /** 记录 Console 输出 */
  recordConsole(store: TracerStore, entry: ConsoleLogEntry): void {
    const item = { ...entry, stepId: entry.stepId ?? store.activeStep?.stepId };
    store.consoleLogs.push(item);
    if (store.consoleLogs.length > 200) store.consoleLogs.shift();
  }

  /** 记录失败网络请求 (4xx/5xx 或网络断裂) */
  recordFailedRequest(store: TracerStore, entry: FailedRequestEntry): void {
    const item = { ...entry, stepId: entry.stepId ?? store.activeStep?.stepId };
    store.failedRequests.push(item);
    if (store.failedRequests.length > 100) store.failedRequests.shift();
  }

  /** 步骤开始 */
  startStep(
    store: TracerStore,
    tool: string,
    args?: Record<string, any>,
    page?: Page | null,
  ): string {
    const stepId = `step-${++this.stepCounter}-${Date.now().toString(36)}`;
    let url = "";
    try {
      url = page?.url() ?? "";
    } catch {
      /* ignore */
    }

    store.activeStep = {
      stepId,
      stepIndex: this.stepCounter,
      tool,
      args,
      startedAt: Date.now(),
      url,
    };
    return stepId;
  }

  /** 步骤结束并归档 */
  async endStep(
    store: TracerStore,
    success: boolean,
    error?: string,
    page?: Page | null,
    locationFailure?: StepTraceEntry["locationFailure"],
  ): Promise<StepTraceEntry | null> {
    const active = store.activeStep;
    if (!active) return null;
    store.activeStep = null;

    const now = Date.now();
    const durationMs = now - active.startedAt;

    // 筛选该步骤期间产生的 Console 日志与网络失败
    const stepLogs = store.consoleLogs.filter((l) =>
      l.stepId ? l.stepId === active.stepId : l.timestamp >= active.startedAt && l.timestamp <= now,
    );

    const stepFailed = store.failedRequests.filter((f) =>
      f.stepId ? f.stepId === active.stepId : f.timestamp >= active.startedAt && f.timestamp <= now,
    );

    let thumbnail: string | undefined;
    if (page && !page.isClosed()) {
      try {
        const buf = await page.screenshot({ type: "jpeg", quality: 35, scale: "css" });
        thumbnail = `data:image/jpeg;base64,${buf.toString("base64")}`;
      } catch {
        /* ignore */
      }
    }

    let url = active.url;
    try {
      if (page && !page.isClosed()) {
        url = page.url();
      }
    } catch {
      /* ignore */
    }

    const trace: StepTraceEntry = {
      stepId: active.stepId,
      stepIndex: active.stepIndex,
      tool: active.tool,
      args: active.args,
      url,
      startedAt: active.startedAt,
      durationMs,
      success,
      error,
      consoleLogs: stepLogs,
      failedRequests: stepFailed,
      thumbnail,
      ...(locationFailure !== undefined ? { locationFailure } : {}),
    };

    store.traces.push(trace);
    if (store.traces.length > 50) store.traces.shift();

    return trace;
  }

  getTraces(store: TracerStore): StepTraceEntry[] {
    return store.traces;
  }

  /** 清空一个存储(单 profile / 测试隔离用)。 */
  clearStore(store: TracerStore): void {
    store.consoleLogs.length = 0;
    store.failedRequests.length = 0;
    store.traces.length = 0;
    store.activeStep = null;
  }
}

export const sessionTracer = new SessionTracer();
