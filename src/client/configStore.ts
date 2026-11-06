// dsh-browser · 客户端 — 插件配置 store(configForms 适配层)
//
// 官方「即时配置表单」链路(见 dsh-context src/client/settings.ts 同一范式):
//   configForms.get('browser') 返回本插件 Host 条目的共享视图
//   (getSnapshot/subscribe/set/unset),本模块把它适配成 React 可订阅的
//   store;组件每次交互直接 set/unset,保存即时生效(平台 Loader 对
//   volatile 字段做 HMR,launch 期参数变化由宿主侧监听器关会话冷启)。
//
// 写入失败(Host 拒绝/冲突)时 ConfigForm 自动重读 Host 真值,快照回流
// 后 UI 恢复,无需本地回滚。

import type { ConfigFormScope } from "@deepseek-ai/dsh-client-runtime/client";

/** 视口草稿:stored viewport('window' | {width,height} | undefined)的 UI 映射。 */
export type ViewportMode = "" | "window" | "custom";

/** 配置面板的视图状态(从 scope 快照映射;数字字段保持字符串,组件局部起草)。 */
export interface BrowserPrefs {
  status: "loading" | "ready" | "unavailable";
  writable: boolean;
  /** '' | auto | msedge | chrome | chromium('' = Playwright 内置)。 */
  channel: string;
  headless: boolean;
  userDataDir: string;
  viewportMode: ViewportMode;
  viewportWidth: string;
  viewportHeight: string;
  timeoutMs: string;
  confirmMode: string; // off | manual | auto
  screenshotMaxAgeDays: string;
  screenshotMaxCount: string;
  /** 用户层原始覆盖(键存在 = 已覆盖)。 */
  user: Record<string, unknown>;
}

const INITIAL: BrowserPrefs = {
  status: "loading",
  writable: false,
  channel: "auto",
  headless: false,
  userDataDir: "",
  viewportMode: "",
  viewportWidth: "",
  viewportHeight: "",
  timeoutMs: "30000",
  confirmMode: "off",
  screenshotMaxAgeDays: "7",
  screenshotMaxCount: "200",
  user: {},
};

function str(value: unknown, fallback: string): string {
  return typeof value === "string" ? value : fallback;
}

function num(value: unknown, fallback: string): string {
  return typeof value === "number" && Number.isFinite(value) ? String(value) : fallback;
}

/** scope 快照 → 视图状态。value 缺失(loading/unavailable)时保留现状。 */
export function prefsOf(snapshot: ReturnType<ConfigFormScope["getSnapshot"]>, prev: BrowserPrefs): BrowserPrefs {
  const status =
    snapshot.status === "ready" || snapshot.status === "unavailable" ? snapshot.status : "loading";
  const value =
    snapshot.value !== null && typeof snapshot.value === "object"
      ? (snapshot.value as Record<string, unknown>)
      : undefined;
  const user =
    snapshot.user !== null && typeof snapshot.user === "object"
      ? (snapshot.user as Record<string, unknown>)
      : {};
  if (value === undefined) return { ...prev, status, writable: snapshot.writable, user };
  const viewport = value.viewport;
  let viewportMode: ViewportMode = "";
  let viewportWidth = "";
  let viewportHeight = "";
  if (viewport === "window") viewportMode = "window";
  else if (typeof viewport === "object" && viewport !== null) {
    viewportMode = "custom";
    const v = viewport as { width?: unknown; height?: unknown };
    viewportWidth = num(v.width, "");
    viewportHeight = num(v.height, "");
  }
  return {
    status,
    writable: snapshot.writable,
    channel: str(value.channel, "auto"),
    headless: value.headless === true,
    userDataDir: str(value.userDataDir, ""),
    viewportMode,
    viewportWidth,
    viewportHeight,
    timeoutMs: num(value.timeoutMs, "30000"),
    confirmMode: str(value.confirmMode, "off"),
    screenshotMaxAgeDays: num(value.screenshotMaxAgeDays, "7"),
    screenshotMaxCount: num(value.screenshotMaxCount, "200"),
    user,
  };
}

export interface BrowserPrefsStore {
  subscribe(listener: () => void): () => void;
  getSnapshot(): BrowserPrefs;
  /** 绑定 configForms scope;返回解绑函数。 */
  attach(scope: ConfigFormScope): () => void;
  /** 写字段(即时生效);返回宿主是否接受。 */
  set(field: string, value: unknown): Promise<boolean>;
  /** 清除字段覆盖,回落组合层/默认。 */
  unset(field: string): Promise<boolean>;
}

export function createBrowserPrefs(): BrowserPrefsStore {
  let state = INITIAL;
  let scope: ConfigFormScope | undefined;
  let detachCurrent: (() => void) | undefined;
  const listeners = new Set<() => void>();
  const publish = (next: BrowserPrefs): void => {
    if (next === state) return;
    // 浅比较:除 user 外全部相等则跳过(user 每快照新建,单独比键值)。
    const keys = Object.keys(next) as (keyof BrowserPrefs)[];
    const same = keys.every((k) => (k === "user" ? shallowEqualRecord(next.user, state.user) : next[k] === state[k]));
    if (same) return;
    state = next;
    for (const listener of listeners) listener();
  };
  const sync = (bound: ConfigFormScope): void => {
    publish(prefsOf(bound.getSnapshot(), state));
  };
  return {
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getSnapshot: () => state,
    attach(bound) {
      // 重复 attach(宿主设置服务 HMR 后重新注入)先解绑旧 scope,防订阅泄漏。
      detachCurrent?.();
      scope = bound;
      sync(bound);
      const unsubscribe = bound.subscribe(() => {
        sync(bound);
      });
      const detach = () => {
        unsubscribe();
        if (scope === bound) scope = undefined;
        if (detachCurrent === detach) detachCurrent = undefined;
      };
      detachCurrent = detach;
      return detach;
    },
    set(field, value) {
      const bound = scope;
      if (bound === undefined) return Promise.resolve(false);
      return bound.set(field, value);
    },
    unset(field) {
      const bound = scope;
      if (bound === undefined) return Promise.resolve(false);
      return bound.unset(field);
    },
  };
}

function shallowEqualRecord(a: Record<string, unknown>, b: Record<string, unknown>): boolean {
  const ak = Object.keys(a);
  const bk = Object.keys(b);
  return ak.length === bk.length && ak.every((k) => a[k] === b[k]);
}
