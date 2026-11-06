// dsh-browser · 浏览器 — 会话与标签页管理 (核心调度与门面)
import { readdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import type { Browser, BrowserContext, Page, Request } from "playwright-core";
import type { BrowserConfig, ProfileState, DownloadEntry, FormField, NavEntry, RefEntry, ReplayStep, SelectorHint } from "./types.js";
import { injectWalker } from "./walker.js";

export * from "./session/cache.js";
export * from "./session/collaboration.js";
export * from "./session/recorder.js";
export * from "./session/screenshot.js";
export * from "./session/target.js";
export * from "./session/semantic.js";

import { clearPageRefs, clearPageMarks, bumpPageNav, markStableNav, noteExternalNav } from "./session/cache.js";
import { HUMAN_BINDING, handleHumanEvent, installHumanRecorder } from "./session/recorder.js";
import { sessionTracer } from "./session/tracer.js";
import { screencastManager } from "./session/screencast.js";

/** 当前活动 profile 名(默认 "default")。 */
export let currentProfile = "default";
/** 多配置文件浏览器会话:name → 会话状态。 */
export const profileStates = new Map<string, ProfileState>();
/** 最近下载记录 [{ download, suggestedFilename, at }](按 profile 名隔离)。 */
const downloadsByProfile = new Map<string, DownloadEntry[]>();
/** 页面访问历史(按 profile 名隔离)。不随 closeBrowser 清空,DSH 重启才重置。 */
const historyByProfile = new Map<string, NavEntry[]>();
/** 已保存的表单回放:name → fields 数组。 */
export const savedForms = new Map<string, FormField[]>();
/** 最近一次 browser_form 填充的字段(供 browser_form_save 无参保存)。 */
export let lastFormFields: FormField[] = [];


/** 网络请求/响应记录。 */
export interface NetworkEntry {
  url: string;
  method: string;
  resourceType: string;
  status?: number;
  ok?: boolean;
  failed?: boolean;
  error?: string;
  startedAt: number;
  durationMs?: number;
  /** 请求体(截断,默认记录)。 */
  postData?: string | null;
  /** 响应体(截断,默认记录;SSE 与大响应跳过)。 */
  body?: string | null;
}

const networkByProfile = new Map<string, NetworkEntry[]>();

function networkOf(name: string): NetworkEntry[] {
  let list = networkByProfile.get(name);
  if (list === undefined) {
    list = [];
    networkByProfile.set(name, list);
  }
  return list;
}

export function networkEntries(name: string): NetworkEntry[] {
  return networkOf(name);
}

export function addNetworkEntry(profile: string, entry: NetworkEntry): void {
  const list = networkOf(profile);
  list.push(entry);
  if (list.length > 500) list.shift();
}

export function clearNetwork(profile: string): void {
  networkByProfile.delete(profile);
}

export function profileConfig(config: BrowserConfig, name: string): BrowserConfig {
  const named = config.profiles?.[name];
  if (!named || typeof named !== "object") return { ...config };
  return {
    ...config,
    ...named,
    profiles: config.profiles,
  };
}

export function getProfileState(name: string): ProfileState {
  let state = profileStates.get(name);
  if (state === undefined) {
    state = { browser: null, context: null, persistent: false, pages: new Map(), activeId: null, counter: 0 };
    profileStates.set(name, state);
  }
  return state;
}

export function downloadsOf(name: string): DownloadEntry[] {
  let list = downloadsByProfile.get(name);
  if (list === undefined) {
    list = [];
    downloadsByProfile.set(name, list);
  }
  return list;
}

/** 某 profile 的访问历史(按时间先后)。 */
export function historyOf(name: string): NavEntry[] {
  let list = historyByProfile.get(name);
  if (list === undefined) {
    list = [];
    historyByProfile.set(name, list);
  }
  return list;
}

/** 把一次主 frame 导航记入该 profile 的访问历史(去重 + 上限 50 条)。 */
function recordNav(profile: string, url: string): NavEntry {
  const list = historyOf(profile);
  const last = list[list.length - 1];
  if (last !== undefined && last.url === url) {
    last.ts = Date.now(); // 同 URL 重载:刷新时间戳
    return last;
  }
  const entry: NavEntry = { url, title: "", ts: Date.now() };
  list.push(entry);
  if (list.length > 50) list.shift();
  return entry;
}

const DOM_COMPAT_SCRIPT = `
(() => {
  if (window.__dsh_compat_initialized) return;
  window.__dsh_compat_initialized = true;
  window.__name = (t, v) => t;
  globalThis.__name = (t, v) => t;

  const origDocQS = Document.prototype.querySelector;
  const origDocQSA = Document.prototype.querySelectorAll;
  const origElemQS = Element.prototype.querySelector;
  const origElemQSA = Element.prototype.querySelectorAll;
  const isVis = (el) => !!(el && (el.offsetWidth || el.offsetHeight || el.getClientRects().length) && getComputedStyle(el).visibility !== 'hidden' && getComputedStyle(el).display !== 'none');

  Document.prototype.querySelector = function(sel) {
    if (typeof sel === 'string' && /:visible\\b/.test(sel)) {
      const clean = sel.replace(/:visible\\b/g, '').trim() || '*';
      const list = Array.from(origDocQSA.call(this, clean));
      return list.find(isVis) || null;
    }
    return origDocQS.apply(this, arguments);
  };
  Document.prototype.querySelectorAll = function(sel) {
    if (typeof sel === 'string' && /:visible\\b/.test(sel)) {
      const clean = sel.replace(/:visible\\b/g, '').trim() || '*';
      const list = Array.from(origDocQSA.call(this, clean));
      return list.filter(isVis);
    }
    return origDocQSA.apply(this, arguments);
  };
  Element.prototype.querySelector = function(sel) {
    if (typeof sel === 'string' && /:visible\\b/.test(sel)) {
      const clean = sel.replace(/:visible\\b/g, '').trim() || '*';
      const list = Array.from(origElemQSA.call(this, clean));
      return list.find(isVis) || null;
    }
    return origElemQS.apply(this, arguments);
  };
  Element.prototype.querySelectorAll = function(sel) {
    if (typeof sel === 'string' && /:visible\\b/.test(sel)) {
      const clean = sel.replace(/:visible\\b/g, '').trim() || '*';
      const list = Array.from(origElemQSA.call(this, clean));
      return list.filter(isVis);
    }
    return origElemQSA.apply(this, arguments);
  };
})();
`;

/** 最近一次工具触碰时间戳(getPage 打点):外部导航判定基准。 */
let lastToolTouchAt = 0;

export function attachPage(page: Page, config: BrowserConfig): void {
  const timeoutMs = config.timeoutMs ?? 30000;
  page.setDefaultTimeout(timeoutMs);
  page.addInitScript(DOM_COMPAT_SCRIPT).catch(() => {});
  page.evaluate(DOM_COMPAT_SCRIPT).catch(() => {});
  page.on("download", (download) => {
    const list = downloadsOf(currentProfile);
    list.push({ download, suggestedFilename: download.suggestedFilename(), at: Date.now() });
    if (list.length > 20) list.shift();
  });
  // 访问历史:记录主 frame 导航,load 后异步补齐标题。
  const profile = currentProfile;
  page.on("framenavigated", (frame) => {
    if (frame !== page.mainFrame()) return;
    // 导航后旧 SoM 标徽全部失效;ref 表按 refReanchor 配置二选一:
    // 默认(软失效):推进 navSeq 代际,注册表保留,定位失败时按指纹重锚定
    // (SPA 路由切换 DOM 大部分未变,直接判死会浪费一整轮快照往返);
    // refReanchor: false 回退旧行为(导航即清空)。
    clearPageMarks(page);
    if (config.refReanchor !== false) {
      bumpPageNav(page);
    } else {
      clearPageRefs(page);
    }
    const url = frame.url();
    if (!url || url === "about:blank") return;
    recordNav(profile, url);
    // 外部导航判定(启发式):距上次工具触碰 >10s 的导航记疑似外部
    // (页面自动跳转或人工操作);工具自身引发的导航刚在 getPage 打过点,不误报。
    if (Date.now() - lastToolTouchAt > 10_000) {
      noteExternalNav(page, url);
    }
  });
  page.on("load", () => {
    const list = historyOf(profile);
    const entry = list[list.length - 1];
    if (entry === undefined) return;
    page
      .title()
      .then((t) => {
        if (t) entry.title = t;
      })
      .catch(() => {});
  });
  // 网络记录:只跟踪 XHR/fetch 接口请求(测试断言用),按 profile 隔离。
  // recordBodies 开启时记录请求体/响应体(截断;SSE 流与超大响应跳过)。
  const recordBodies = config.recordBodies !== false;
  const pendingReqs = new WeakMap<Request, { url: string; method: string; startedAt: number; postData: string | null }>();
  page.on("request", (req) => {
    if (req.resourceType() !== "xhr" && req.resourceType() !== "fetch") return;
    let postData: string | null = null;
    if (recordBodies) {
      try {
        const raw = req.postData();
        if (raw) postData = raw.length > 2000 ? `${raw.slice(0, 2000)}…(截断)` : raw;
      } catch {
        /* 读取失败忽略 */
      }
    }
    pendingReqs.set(req, { url: req.url(), method: req.method(), startedAt: Date.now(), postData });
  });
  page.on("response", async (res) => {
    const req = res.request();
    if (req.resourceType() !== "xhr" && req.resourceType() !== "fetch") return;
    const info = pendingReqs.get(req);
    if (info === undefined) return;
    let body: string | null = null;
    if (recordBodies) {
      try {
        const headers = res.headers();
        const contentType = (headers["content-type"] ?? "").toLowerCase();
        const contentLength = Number(headers["content-length"] ?? 0);
        // 跳过 SSE 流(永不结束)与超大响应(>500KB),避免挂起/内存膨胀。
        if (!contentType.includes("text/event-stream") && !(contentLength > 500_000)) {
          const text = await res.text();
          if (text) body = text.length > 4000 ? `${text.slice(0, 4000)}…(截断)` : text;
        }
      } catch {
        /* 响应体读取失败忽略 */
      }
    }
    if (res.status() >= 400) {
      sessionTracer.recordFailedRequest(profile, {
        url: res.url(),
        method: info.method,
        status: res.status(),
        timestamp: Date.now(),
      });
    }
    addNetworkEntry(profile, {
      url: res.url(),
      method: info.method,
      resourceType: req.resourceType(),
      status: res.status(),
      ok: res.ok(),
      startedAt: info.startedAt,
      durationMs: Date.now() - info.startedAt,
      postData: info.postData,
      body,
    });
  });
  page.on("requestfailed", (req) => {
    if (req.resourceType() !== "xhr" && req.resourceType() !== "fetch") return;
    const info = pendingReqs.get(req);
    if (info === undefined) return;
    sessionTracer.recordFailedRequest(profile, {
      url: req.url(),
      method: info.method,
      error: req.failure()?.errorText ?? "failed",
      timestamp: Date.now(),
    });
    addNetworkEntry(profile, {
      url: req.url(),
      method: info.method,
      resourceType: req.resourceType(),
      failed: true,
      error: req.failure()?.errorText ?? "failed",
      startedAt: info.startedAt,
      durationMs: Date.now() - info.startedAt,
    });
  });
  page.on("console", (msg) => {
    try {
      sessionTracer.recordConsole(profile, {
        type: msg.type(),
        text: msg.text().slice(0, 500),
        timestamp: Date.now(),
      });
    } catch {
      /* ignore */
    }
  });
  page.on("pageerror", (err) => {
    try {
      sessionTracer.recordConsole(profile, {
        type: "error",
        text: `Uncaught: ${err.message}`.slice(0, 500),
        timestamp: Date.now(),
      });
    } catch {
      /* ignore */
    }
  });
  // 人工操作录制:exposeBinding 常驻(对后续导航生效),init script 每次导航自动
  // 重装监听;node 侧只在 recording 开启时生效。失败(旧页面已绑定等)静默忽略。
  void page
    .exposeBinding(HUMAN_BINDING, (_source: unknown, payload: unknown) => {
      handleHumanEvent(payload);
      return null;
    })
    .then(() => page.addInitScript(installHumanRecorder))
    .then(() => page.evaluate(installHumanRecorder).catch(() => {})) // 已加载的当前文档也装上
    .catch(() => {
      /* 绑定已存在或页面已关闭:忽略 */
    });
}

export async function loadPlaywright(): Promise<typeof import("playwright-core")> {
  try {
    return await import("playwright-core");
  } catch {
    throw new Error(
      "dsh-browser: playwright-core is not installed. Run `dsh plugin --profile web add playwright-core` or install it in the profile.",
    );
  }
}

interface LaunchCandidate {
  headless: boolean;
  channel?: string;
  executablePath?: string;
}

/**
 * 解析 viewport 配置为 Playwright context 选项:
 * - "window" → viewport: null(关闭视口仿真,视口 = 浏览器窗口客户区,
 *   拖动窗口页面实时重排;此时 page.viewportSize() 返回 null,坐标换算
 *   一律走 window.innerWidth/innerHeight 兜底);
 * - { width, height } → 固定视口仿真(自定义尺寸);
 * - 缺省 → {}(Playwright 默认 1280×720 固定仿真,行为不变)。
 * 形状非法时抛中文配置错误(schema 层只声明 any,这里做精确校验)。
 */
export function viewportOptionOf(
  config: BrowserConfig,
): { viewport: { width: number; height: number } | null } | Record<string, never> {
  const v = config.viewport;
  if (v === undefined || v === null) return {};
  if (v === "window") return { viewport: null };
  if (typeof v === "object") {
    const width = Number((v as any).width);
    const height = Number((v as any).height);
    if (Number.isInteger(width) && width > 0 && Number.isInteger(height) && height > 0) {
      return { viewport: { width, height } };
    }
  }
  throw new Error(
    'dsh-browser: config.viewport 无效 — 只接受 "window"(视口跟随窗口)或 { width, height }(正整数)',
  );
}

export async function launchProfile(name: string, config: BrowserConfig): Promise<void> {
  const pw = await loadPlaywright();
  const state = getProfileState(name);
  const resolved = profileConfig(config, name);
  const base: LaunchCandidate = { headless: resolved.headless ?? false };
  // 在候选重试循环之外解析:配置形状非法应直接报配置错误,
  // 不能被 catch 吞进「启动失败」里逐候选重试
  const viewportOption = viewportOptionOf(resolved);
  const candidates: LaunchCandidate[] = [];
  if (resolved.executablePath) {
    candidates.push({ ...base, executablePath: resolved.executablePath });
  } else if (resolved.channel && resolved.channel !== "auto") {
    candidates.push({ ...base, channel: resolved.channel });
  } else {
    const order =
      process.platform === "win32"
        ? ["msedge", "chrome", "chromium"]
        : ["chrome", "msedge", "chromium"];
    for (const channel of order) candidates.push({ ...base, channel });
    candidates.push(base); // playwright's own bundled chromium fallback
  }
  // 聚合每个候选的失败根因:只报最后一个会把真实首因吞掉
  // (如 chrome 候选因 profile SingletonLock 残留失败,报错却只剩 bundled 缺失)
  const failures: string[] = [];
  for (const options of candidates) {
    try {
      if (resolved.userDataDir) {
        // 持久化配置文件目录:登录态(Cookie/localStorage)跨重启保留
        const context = await pw.chromium.launchPersistentContext(resolved.userDataDir, {
          ...options,
          headless: resolved.headless ?? false,
          ...viewportOption, // viewport 是 context 级选项,只能在启动时注入
        });
        // 会话恢复的残留标签(如上次会话的登录页)关闭需 await(3s 上限):
        // fire-and-forget 失败时会漏成游离僵尸标签
        await Promise.race([
          Promise.all(context.pages().map((p) => p.close().catch(() => {}))),
          new Promise((r) => setTimeout(r, 3_000)),
        ]);
        state.browser = null;
        state.context = context;
        state.persistent = true;
        state.channel = options.channel ?? options.executablePath ?? "bundled";
        return;
      }
      const browser = await pw.chromium.launch(options);
      state.browser = browser;
      state.context = null;
      state.persistent = false;
      state.channel = options.channel ?? options.executablePath ?? "bundled";
      return;
    } catch (error) {
      const label = options.channel ?? options.executablePath ?? "bundled";
      const message = error instanceof Error ? error.message : String(error);
      // 只取首行:Playwright 报错附带大段 Call log,首行已是根因
      failures.push(`${label}: ${message.split("\n")[0]}`);
    }
  }
  throw new Error(
    `dsh-browser: could not launch a Chromium-based browser (${failures.length} candidate(s) failed):\n` +
      failures.map((f) => `  - ${f}`).join("\n") +
      `\nInstall one, set config executablePath, or run \`npx playwright install chromium\`.`,
  );
}

/** 当前 profile 状态(未启动时创建空状态)。 */
export function stateOf(): ProfileState {
  return getProfileState(currentProfile);
}

// ---------------------------------------------------------------------------
// 命名隔离上下文(browser_context):同一浏览器进程内独立 cookies/storage 的
// "标签组"。页仍注册进 profile 的标签表(既有 tabs/getPage/activePage 全兼容),
// 此处只额外记录 context → 页 id 的归属,供 list/switch/close。
// ---------------------------------------------------------------------------

export interface NamedContext {
  context: BrowserContext;
  pageIds: Set<number>;
  createdAt: number;
}

const namedContexts = new Map<string, NamedContext>();

export function namedContextsOf(): Map<string, NamedContext> {
  return namedContexts;
}

/** 同步摘除已关闭页面(手动关标签/渲染崩溃的僵尸句柄)。
 * activeId 指向被摘页时置 null 而非自动迁移——静默换页对 click/type 是错页执行,
 * 由 getPage 报错引导显式恢复(switch / browser_open 自愈)。 */
function pruneClosedPages(state: ProfileState): void {
  for (const [id, page] of state.pages) {
    if (page.isClosed()) {
      state.pages.delete(id);
      state.tabMeta?.delete(id);
      if (state.activeId === id) state.activeId = null;
    }
  }
}

/** 实时画面流跟随活动页(推模型:session 层在 activeId 变化点主动通知,
 * screencast 模块不反查本 facade,避免循环依赖)。 */
function syncScreencast(state: ProfileState): void {
  if (state !== stateOf()) return; // 只跟随当前 profile 的活动页
  // 免 prune 直读:通知点刚写完 activeId,僵尸页由各自的 close 监听路径收敛
  void screencastManager.syncTo(state.pages.get(state.activeId ?? -1) ?? null);
}

/** 把一个已 attach 的页面注册进 profile 标签表并激活,返回分配的 tab id。
 * 唯一注册路径:同时挂 close 监听幂等摘除外部关闭的页(否则僵尸句柄会永久占用
 * activeId,所有工具连报 "Target page...closed" 而 tabs list 仍显示存活)。 */
export function registerTabPage(state: ProfileState, page: Page): number {
  const id = state.counter++;
  state.pages.set(id, page);
  state.activeId = id;
  (state.tabMeta ??= new Map()).set(id, { createdAt: Date.now() });
  syncScreencast(state);
  page.on("close", () => {
    // 幂等:tabs close 等路径已手动删除时直接跳过,防双写竞态
    if (!state.pages.has(id)) return;
    state.pages.delete(id);
    state.tabMeta?.delete(id);
    if (state.activeId === id) state.activeId = null;
    syncScreencast(state);
  });
  return id;
}

/** 新建一个页面(当前 profile 会话未启动时先启动)。 */
export async function newPage(config: BrowserConfig): Promise<Page> {
  const state = stateOf();
  const resolved = profileConfig(config, currentProfile);
  if (state.browser === null && state.context === null) await launchProfile(currentProfile, config);
  const context = state.context;
  const browser = state.browser;
  if (context !== null) {
    const page = await context.newPage();
    attachPage(page, resolved);
    return page;
  }
  if (browser !== null) {
    // browser.newPage 每次隐式新建 context:viewport(context 级选项)在此注入
    const page = await browser.newPage(viewportOptionOf(resolved));
    attachPage(page, resolved);
    return page;
  }
  throw new Error("dsh-browser: browser session failed to start");
}

/** 返回当前活动页面(没有则新建),并保证浏览器已启动。 */
export async function getPage(config: BrowserConfig): Promise<Page> {
  // 工具触碰打点(外部导航判定用):任何工具先 getPage,期间发生的导航
  // 视为工具自身引发,不会误报"外部导航"
  lastToolTouchAt = Date.now();
  const state = stateOf();
  if (state.browser === null && state.context === null) await launchProfile(currentProfile, config);
  pruneClosedPages(state);
  if (state.pages.size === 0) {
    const page = await newPage(config);
    registerTabPage(state, page);
    return page;
  }
  const page = state.pages.get(state.activeId ?? -1);
  if (page === undefined) {
    // 活动标签已死而其他页存活:报错引导,不静默换目标(换页操作对 click/type 是错页执行)
    const err = new Error(
      'dsh-browser: 活动标签已关闭或崩溃;请 browser_tabs { action: "list" } 查看存活标签并 switch,或 browser_open 打开目标 URL(将自动新建标签)',
    );
    (err as any).code = "activeTabClosed";
    throw err;
  }
  return page;
}

/** 活动页面(可能为 null,不触发启动)。 */
export function activePage(): Page | null {
  const state = stateOf();
  pruneClosedPages(state);
  return state.pages.get(state.activeId ?? -1) ?? null;
}

/** 投影当前 profile 的标签列表(先摘除僵尸页,附注册时间)。 */
export async function tabList() {
  const state = stateOf();
  pruneClosedPages(state);
  const tabs = [];
  for (const [id, page] of state.pages) {
    let title = "";
    try {
      title = await page.title();
    } catch {
      /* closed */
    }
    const createdAt = state.tabMeta?.get(id)?.createdAt;
    tabs.push({ id, url: page.url(), title, ...(createdAt !== undefined ? { createdAt } : {}) });
  }
  return tabs;
}

export async function closeBrowser(): Promise<void> {
  await screencastManager.stop().catch(() => {});
  namedContexts.clear();
  for (const [name, state] of profileStates) {
    const { browser, context } = state;
    state.browser = null;
    state.context = null;
    state.pages = new Map();
    state.tabMeta?.clear();
    state.activeId = null;
    state.counter = 0;
    try {
      if (context !== null) {
        await context.close();
      } else if (browser !== null) {
        await browser.close();
      }
    } catch {
      /* already closed */
    }
    void name;
  }
  profileStates.clear();
  downloadsByProfile.clear();
}

/** Best-effort current page identity, safe when nothing is open.title 有界防页面忙时挂起。 */
export async function pageIdentity(page: Page) {
  // 稳定代际打点:所有交互工具成功返回都会经过这里,navSinceStable 以此为基准
  markStableNav(page);
  try {
    const title = await new Promise<string>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error("title timeout")), 2_000);
      page.title().then(resolve, reject).finally(() => clearTimeout(t));
    }).catch(() => "");
    return { url: page.url(), title };
  } catch {
    return { url: "", title: "" };
  }
}

/** 设置最近一次表单填充(供 browser_form_save 无参保存)。 */
export function setLastFormFields(fields: FormField[]): void {
  lastFormFields = fields;
}

/** 切换当前 profile。 */
export function setCurrentProfile(name: string): void {
  currentProfile = name;
  // profile 切换不经 registerTabPage,单独通知实时画面流跟随新 profile 的活动页
  const state = stateOf();
  void screencastManager.syncTo(state.pages.get(state.activeId ?? -1) ?? null);
}

// ---------------------------------------------------------------------------
// 截图清理:每次截图后懒清理 + 每小时定时清扫(只删该目录下的 .png)
