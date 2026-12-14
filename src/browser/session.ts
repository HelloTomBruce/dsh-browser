// dsh-browser · 浏览器 — 会话与标签页管理 (核心调度与门面)
import { readdirSync, rmSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { Browser, Page, Request } from "playwright-core";
import type { BrowserConfig, ProfileState, DownloadEntry, FormField, NavEntry, RefEntry, ReplayStep, SelectorHint, NetworkEntry, NamedContext } from "./types.js";
import { injectWalker } from "./walker.js";

export * from "./session/cache.js";
export * from "./session/collaboration.js";
export * from "./session/recorder.js";
export * from "./session/screenshot.js";
export * from "./session/target.js";
export * from "./session/semantic.js";
export * from "./session/profile.js";

import { clearPageRefs, clearPageMarks, bumpPageNav, markStableNav, noteExternalNav } from "./session/cache.js";
import { HUMAN_BINDING, handleHumanEvent, installHumanRecorder } from "./session/recorder.js";
import { sessionTracer } from "./session/tracer.js";
import { screencastManager } from "./session/screencast.js";
import { nsOf, nsRegistryOf, runInNs, currentNsKey, shortNs, userDataDirOwnersOf, hasPendingHumanWait, nsIdleMs, debugLog, type Namespace, type NsKey } from "./session/namespace.js";
import { probeSingletonLock, reclaimStaleSingleton, singletonLockOccupiedError } from "./session/singleton.js";
import { acquireLease, releaseLease } from "./session/lease.js";
import { profileConfig } from "./session/profile.js";
import { dirEvictGraceMs, evictableNamespace, liveBrowserSlots, occupantLines } from "./session/eviction.js";

// ---------------------------------------------------------------------------
// 会话命名空间(多会话隔离):模块级单例状态已迁入 Namespace(ns-core,
// 见 docs/design/multi-session-isolation.md)。本文件所有门面函数经 nsOf()
// 解析当前调用方命名空间;scope=shared 或无 agent 上下文(MCP stdio)时
// 全部落 shared 桶 = 0.11 全局单例行为。
// ---------------------------------------------------------------------------

/** 当前命名空间的当前 profile 名(多会话时各会话独立;原模块级 currentProfile)。 */
export function currentProfileOf(key?: NsKey): string {
  return nsOf(key).currentProfile;
}

/** 当前命名空间的 profile 状态表(原模块级 profileStates 导出)。 */
export function profileStatesOf(key?: NsKey): Map<string, ProfileState> {
  return nsOf(key).profiles;
}

/** 全部命名空间注册表(遍历面:doctor / Reaper / 全量清理)。 */
export function namespacesOf(): Map<NsKey, Namespace> {
  return nsRegistryOf();
}

/** 当前命名空间某 profile 的下载记录(原 downloadsByProfile)。 */
export function downloadsOf(name: string, ns: Namespace = nsOf()): DownloadEntry[] {
  return getProfileState(name, ns).downloads;
}

/** 当前命名空间某 profile 的访问历史(原 historyByProfile)。 */
export function historyOf(name: string, ns: Namespace = nsOf()): NavEntry[] {
  return getProfileState(name, ns).history;
}

/** 当前命名空间的已保存表单回放(原模块级 savedForms)。 */
export function savedFormsOf(key?: NsKey): Map<string, FormField[]> {
  return nsOf(key).savedForms;
}

/** 当前命名空间最近一次 browser_form 填充的字段(原模块级 lastFormFields)。 */
export function lastFormFieldsOf(key?: NsKey): FormField[] {
  return nsOf(key).lastFormFields;
}

export function networkEntries(name: string, ns: Namespace = nsOf()): NetworkEntry[] {
  return getProfileState(name, ns).network;
}

export function addNetworkEntry(profile: string, entry: NetworkEntry, ns: Namespace = nsOf()): void {
  const list = getProfileState(profile, ns).network;
  list.push(entry);
  if (list.length > 500) list.shift();
}

export function clearNetwork(profile: string, ns: Namespace = nsOf()): void {
  getProfileState(profile, ns).network = [];
}

export function getProfileState(name: string, ns: Namespace = nsOf()): ProfileState {
  let state = ns.profiles.get(name);
  if (state === undefined) {
    state = {
      browser: null,
      context: null,
      persistent: false,
      pages: new Map(),
      activeId: null,
      counter: 0,
      downloads: [],
      history: [],
      network: [],
      consoleLogs: [],
      failedRequests: [],
      traces: [],
      activeStep: null,
    };
    ns.profiles.set(name, state);
  }
  return state;
}

/** 把一次主 frame 导航记入该 profile 的访问历史(去重 + 上限 50 条)。 */
function recordNav(ns: Namespace, profile: string, url: string): NavEntry {
  const list = historyOf(profile, ns);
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

/** 最近一次工具触碰时间戳(getPage 打点):外部导航判定基准(原模块级 let,现随 ns)。 */
export function attachPage(page: Page, config: BrowserConfig): void {
  const timeoutMs = config.timeoutMs ?? 30000;
  // 页面事件(download/framenavigated/request)在 attach 之后异步触发,
  // 届时已脱离调用方 ALS 上下文 —— 在 attach 时刻捕获归属 ns 与 profile
  // 状态对象,事件回调按捕获值写入,保证页面数据(Console/失败请求/网络/
  // 时间线)的 ns 归属与创建者一致。
  const ns = nsOf();
  const profile = ns.currentProfile;
  const profileState = getProfileState(profile, ns);
  page.setDefaultTimeout(timeoutMs);
  page.addInitScript(DOM_COMPAT_SCRIPT).catch(() => {});
  page.evaluate(DOM_COMPAT_SCRIPT).catch(() => {});
  page.on("download", (download) => {
    const list = downloadsOf(profile, ns);
    list.push({ download, suggestedFilename: download.suggestedFilename(), at: Date.now() });
    if (list.length > 20) list.shift();
  });
  // 访问历史:记录主 frame 导航,load 后异步补齐标题。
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
    recordNav(ns, profile, url);
    // 外部导航判定(启发式):距上次工具触碰 >10s 的导航记疑似外部
    // (页面自动跳转或人工操作);工具自身引发的导航刚在 getPage 打过点,不误报。
    if (Date.now() - ns.lastToolTouchAt > 10_000) {
      noteExternalNav(page, url);
    }
  });
  page.on("load", () => {
    // 页面事件无 ALS 上下文:必须显式传捕获的 ns,否则回落 shared 桶,
    // 会把标题写进别的会话(或 shared)的历史条目上
    const list = historyOf(profile, ns);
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
      sessionTracer.recordFailedRequest(profileState, {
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
    }, ns);
  });
  page.on("requestfailed", (req) => {
    if (req.resourceType() !== "xhr" && req.resourceType() !== "fetch") return;
    const info = pendingReqs.get(req);
    if (info === undefined) return;
    sessionTracer.recordFailedRequest(profileState, {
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
    }, ns);
  });
  page.on("console", (msg) => {
    try {
      sessionTracer.recordConsole(profileState, {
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
      sessionTracer.recordConsole(profileState, {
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
  // binding 回调在页面事件里触发,已脱离调用方 ALS 上下文 —— 按本页归属 ns
  // 重入上下文,人工步骤写进创建者的录制 buffer(录制按会话隔离)。
  void page
    .exposeBinding(HUMAN_BINDING, (_source: unknown, payload: unknown) => {
      runInNs(ns.key, () => handleHumanEvent(payload));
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

/**
 * 并发浏览器容量闸(maxBrowsers,设计文档 6.4):在世浏览器数达到上限时,
 * 逐个驱逐「无人工挂起 + 无在途调用」中 idle 最久的 ns(整 ns 关浏览器并
 * 释放 userDataDir 占用);全部不可驱逐 → code=maxBrowsersExceeded 结构化
 * 错误列出各 ns 占用明细。驱逐后重算在世数直到有名额。
 */
async function ensureBrowserCapacity(name: string, nsKey: NsKey, config: BrowserConfig): Promise<void> {
  const max = Math.max(1, Math.floor(Number(config.maxBrowsers ?? 4)));
  let live = liveBrowserSlots({ nsKey, profile: name });
  while (live.length >= max) {
    const now = Date.now();
    // 候选 ns:可驱逐判定(无人工挂起 + 无在途调用)。宽限与目录占用自愈共用
    // dirEvictGraceMs 口径(eviction.ts 决策点 D1/D5):刚活跃(<5min)的会话
    // 浏览器不驱逐 —— 误驱逐=对方丢标签页/表单状态,误拒=本方一条可重试的
    // 结构化报错,代价不对称。全部太新 → 走下方 maxBrowsersExceeded 明细报错。
    const candidates = [...new Set(live.map((s) => s.ns))]
      .filter((ns) => evictableNamespace(ns, now, dirEvictGraceMs(config)))
      .sort((a, b) => nsIdleMs(b, now) - nsIdleMs(a, now)); // 最久 idle 先驱逐
    if (candidates.length === 0) {
      const err = new Error(
        `dsh-browser: 已达并发浏览器上限(maxBrowsers=${max}),且无可驱逐的会话浏览器(占用方均有人工挂起或在途调用,含本会话的其他浏览器 —— 见下方明细),` +
          `无法为会话 ${shortNs(nsKey)} 启动浏览器。占用明细:\n${occupantLines(now).join("\n")}\n` +
          `出路:调大 maxBrowsers;或让闲置会话 browser_close 释放;或等对方人工挂起完成后再试`,
      ) as Error & { code: string; maxBrowsers: number; occupants: string[] };
      err.code = "maxBrowsersExceeded";
      err.maxBrowsers = max;
      err.occupants = occupantLines(now);
      throw err;
    }
    await closeNamespace(candidates[0]).catch(() => {});
    live = liveBrowserSlots({ nsKey, profile: name });
  }
}

/** per-directory 启动互斥(进程内):目录 → 末尾等待者的 Promise。 */
const launchLocks = new Map<string, Promise<unknown>>();

/**
 * launchProfile(对外签名不变):同一 userDataDir 的并发启动串行化。
 *
 * 原「检查占用 → launch(数秒) → 登记占用」存在 TOCTOU 窗口:两个 ns 并发启动
 * 同一目录时都可能在检查点看到「无占用」而双双放行,败者吃 ProcessSingleton
 * 玄学错误。互斥后等待方进入临界区时**重新执行完整检查**(占用登记此刻已写入),
 * 落回既有 userDataDirOccupied 结构化错误 —— 检查逻辑不变,只是不再有时间窗。
 * 非持久化(临时目录)天然互不冲突,不持锁零开销。
 */
export function launchProfile(name: string, config: BrowserConfig): Promise<void> {
  const resolvedDir = profileConfig(config, name).userDataDir;
  const dir = resolvedDir ? resolve(resolvedDir) : "";
  if (dir === "") return launchProfileLocked(name, config);
  const prev = launchLocks.get(dir) ?? Promise.resolve();
  const run = prev.then(() => launchProfileLocked(name, config));
  const guard = run.catch(() => {}); // 锁链本身不传播失败,否则后续等待者连锁 reject
  launchLocks.set(dir, guard);
  // 清理挂永不 reject 的 guard 上:挂 run.finally 会在失败时再造一个无人接的
  // rejected promise → unhandledRejection(guard.finally 自身也不会 reject)
  void guard.finally(() => {
    if (launchLocks.get(dir) === guard) launchLocks.delete(dir);
  });
  return run;
}

async function launchProfileLocked(name: string, config: BrowserConfig): Promise<void> {
  const pw = await loadPlaywright();
  const state = getProfileState(name);
  const resolved = profileConfig(config, name);
  const nsKey = currentNsKey();
  // 并发浏览器容量闸先于目录冲突检查:驱逐会顺带释放 userDataDir 占用,
  // 先腾位再查目录可以让「上限驱逐」路径自然消解目录冲突(更好的出路指引)。
  await ensureBrowserCapacity(name, nsKey, config);
  // 同 userDataDir 并发冲突检测(设计文档 6.4):Chromium profile 目录跨进程
  // 本有 SingletonLock 互踢,进程内第二个会话再启动同一目录同样必败 —— 启动前
  // 先查占用登记(userDataDirOwners),跨 ns 占用直接抛结构化错误(含三条出路
  // 指引),把"玄学失败"变成一句话可诊断。同一 ns 重启自己的目录(崩溃自愈/
  // profile 回切)不受影响。
  const userDataDirAbs = resolved.userDataDir ? resolve(resolved.userDataDir) : "";
  if (userDataDirAbs !== "") {
    const firstOwner = userDataDirOwnersOf().get(userDataDirAbs);
    if (firstOwner !== undefined && firstOwner !== nsKey) {
      // 登记一致性 GC(占用真值 = 在世浏览器句柄,登记表只是索引):占用方 ns 已无
      // 在世句柄认领该目录(浏览器崩溃/外部关闭走断连自愈,登记未及释放)→ 直接
      // 摘除僵尸登记,不做驱逐也不报错 —— 目录实际是空闲的,SingletonLock 已随
      // Chromium 死亡变 stale,下面的 reclaim 路径可自然放行。
      const firstOwnerNs = namespacesOf().get(firstOwner);
      if (firstOwnerNs === undefined) {
        debugLog(`登记一致性:占用方 ${shortNs(firstOwner)} 已不在注册表,摘除僵尸登记 ${userDataDirAbs}`);
        userDataDirOwnersOf().delete(userDataDirAbs);
      } else {
        releaseUnclaimedUserDataDirs(firstOwnerNs);
      }
      const owner = userDataDirOwnersOf().get(userDataDirAbs);
      if (owner !== undefined && owner !== nsKey) {
        // 目录占用自愈(决策点 D1/D4):占用方多数是其他会话用完没关的空闲浏览器
        // (Reaper TTL 默认 30 分钟,期间新会话全被阻塞)。满足「无人工挂起 +
        // 无在途调用 + idle ≥ 宽限(默认 5 分钟,不超过 idleTtlMs)」先驱逐再启动;
        // 任一保护条件命中则维持下方结构化错误(occupantLines 有在途/挂起明细)。
        const ownerNs = namespacesOf().get(owner);
        if (ownerNs !== undefined && evictableNamespace(ownerNs, Date.now(), dirEvictGraceMs(config))) {
          debugLog(`目录占用自愈:会话 ${shortNs(nsKey)} 驱逐空闲占用方 ${shortNs(owner)} 释放 ${userDataDirAbs}`);
          await closeNamespace(ownerNs).catch(() => {});
        }
        // 驱逐成功 → 占用登记已释放,继续正常启动;closeNamespace 在 await 窗口内
        // 被并发在途调用中止时占用保留 → 落回结构化错误(owner 取当前值防漂移)
        const stillOwner = userDataDirOwnersOf().get(userDataDirAbs);
        if (stillOwner !== undefined && stillOwner !== nsKey) {
          const err = new Error(
            `dsh-browser: 持久化目录 ${userDataDirAbs} 正被会话 ${shortNs(stillOwner)} 使用,无法并行启动同一 userDataDir` +
              `(Chromium 单例锁会互踢)。三条出路:1) 为并发会话配置独立的 profiles.userDataDir(登录态各自隔离);` +
              `2) 设 scope:"shared" 全局单桶,多会话串行共用同一浏览器;` +
              `3) 错峰使用 —— 先让对方会话 browser_close 释放目录后再启动`,
          ) as Error & { code: string; occupiedBy: string; userDataDir: string };
          err.code = "userDataDirOccupied";
          err.occupiedBy = stillOwner;
          err.userDataDir = userDataDirAbs;
          throw err;
        }
      }
    }
  }
  const base: LaunchCandidate = { headless: resolved.headless ?? false };
  // 跨进程 SingletonLock 残留自愈(路线 A,决策点 D2/D3/D9):进程内占用登记查不到
  // 的「游离 Chromium 持锁」在这里兜底 —— 无锁/stale 锁直接放行(一次 readlink 的
  // 代价);锁被存活进程持有时还需同时满足「归属验证(精确 --user-data-dir=<本目录>
  // token + Chromium 家族)」与「确属孤儿(D9:父进程已消失)」才 TERM→KILL 回收 ——
  // 另一个仍在运行的 DSH/MCP 实例正在用的浏览器不是孤儿,杀了会让对端任务中途失败;
  // 任一条件不满足 → code=singletonLockOccupied 结构化错误,绝不盲杀。
  if (userDataDirAbs !== "") {
    // 本 ns 名下该目录若仍有活句柄(替换式重启:profile 回切/崩溃自愈),先按
    // 冷启语义关掉它 —— 否则回收只能靠杀信号,内存里会留下指向死进程的僵尸句柄。
    if (state.browser !== null || state.context !== null) {
      debugLog(`替换式重启:先关闭本 profile 旧浏览器句柄 ${userDataDirAbs}`);
      await closeProfileState(state).catch(() => {});
    }
    // 本 ns 的其他 profile 若认领同一目录(显式配同一 userDataDir / 切换后残留),
    // 其句柄会在下面 reclaim 杀掉子进程后变僵尸 —— 先按冷启语义关掉再回收。
    for (const [profile, ps] of [...nsOf().profiles.entries()]) {
      if (profile === name || ps.launchedUserDataDir !== userDataDirAbs) continue;
      if (ps.browser === null && ps.context === null) continue;
      debugLog(`同目录互斥:先关闭本会话 profile "${profile}" 的旧浏览器 ${userDataDirAbs}`);
      await closeProfileState(ps).catch(() => {});
      nsOf().profiles.delete(profile);
    }
    releaseUnclaimedUserDataDirs(nsOf());
    const reclaimed = await reclaimStaleSingleton(userDataDirAbs);
    if (reclaimed.action === "reclaimed-term" || reclaimed.action === "reclaimed-kill") {
      debugLog(`SingletonLock 残留回收:${reclaimed.action} PID ${reclaimed.pid} · ${userDataDirAbs}`);
    }
  }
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
        // 断连自愈:上下文/浏览器被外部关闭(崩溃、被系统或其他进程杀掉)时把状态置空,
        // 否则「browser===null && context===null」的重启门永不触发,该 profile 会永久
        // 卡在 activeTabClosed;同时避免 liveBrowserSlots 继续把它算作在世而占名额。
        context.on("close", () => {
          if (state.context !== context) return; // 已被替换/正常关闭路径已先置空
          resetProfileStateHandles(state);
        });
        state.channel = options.channel ?? options.executablePath ?? "bundled";
        // 启动成功后登记目录占用(跨 ns 冲突检测数据源;closeNamespace 时释放)
        if (userDataDirAbs !== "") userDataDirOwnersOf().set(userDataDirAbs, nsKey);
        // 登记跨进程占用账本(30s 心跳,空闲宽限后他进程可接管;断连/关闭时注销)。
        // pid 必须是 Chromium 子进程 —— 竞争方拿 SingletonLock 解析出的**浏览器** pid
        // 来比对账本,写宿主 pid 会让接管判据永不命中。Playwright 句柄优先
        // (browser.process() 运行时存在但公开类型未声明 → 结构化窄类型访问;可选调用
        // 兼容测试的最小 mock),不可用回落锁探活(竞争方同一来源,天然一致);仍取
        // 不到则不登记账本(竞争方回落 owned 报错,安全方向,行为不劣于无账本)。
        if (userDataDirAbs !== "") {
          const browser = state.context.browser?.() ?? null;
          const browserPid =
            (browser as { process?: () => { pid?: number } | null } | null)?.process?.()?.pid ?? null;
          const lock = browserPid === null ? probeSingletonLock(userDataDirAbs) : null;
          const leasePid = browserPid ?? (lock !== null && lock.state === "held" ? lock.pid : null);
          if (leasePid !== null) acquireLease(userDataDirAbs, nsKey, name, leasePid);
        }
        state.launchedUserDataDir = userDataDirAbs !== "" ? userDataDirAbs : undefined;
        return;
      }
      const browser = await pw.chromium.launch(options);
      state.browser = browser;
      state.context = null;
      state.persistent = false;
      browser.on("disconnected", () => {
        if (state.browser !== browser) return; // 同上:仅处理"当前句柄"的意外断开
        resetProfileStateHandles(state);
      });
      state.channel = options.channel ?? options.executablePath ?? "bundled";
      state.launchedUserDataDir = undefined; // 非持久化启动清除旧认领
      return;
    } catch (error) {
      const label = options.channel ?? options.executablePath ?? "bundled";
      const message = error instanceof Error ? error.message : String(error);
      // 只取首行:Playwright 报错附带大段 Call log,首行已是根因
      failures.push(`${label}: ${message.split("\n")[0]}`);
    }
  }
  // 启动冲突兜底(路线 A/TASK-040):候选失败含 ProcessSingleton/"has been closed"
  // 且锁此刻仍被存活进程占用(启动窗口内被抢占/回收后又被抢)→ 改抛结构化错误,
  // 首行即含 PID 与 kill 命令 —— 不让首因淹没在聚合错误里,避免 agent 面对
  // "could not launch..." 玄学报错直接回退仓库 Playwright。
  if (userDataDirAbs !== "" && /ProcessSingleton|has been closed/i.test(failures.join("\n"))) {
    const lock = probeSingletonLock(userDataDirAbs);
    if (lock.state === "held") {
      debugLog(`启动候选全败且锁仍被占用:改抛结构化错误 PID ${lock.pid} · ${userDataDirAbs}`);
      throw singletonLockOccupiedError({
        pid: lock.pid, // 判别联合:held 时 pid 必填
        lockPath: lock.lockPath,
        userDataDir: userDataDirAbs,
        code: "owned", // 启动窗口内锁仍被占用:按「被其他存活进程使用中」给建议(不附 kill)
      });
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
  return getProfileState(nsOf().currentProfile);
}

// ---------------------------------------------------------------------------
// 命名隔离上下文(browser_context):同一浏览器进程内独立 cookies/storage 的
// "标签组"。页仍注册进 profile 的标签表(既有 tabs/getPage/activePage 全兼容),
// 此处只额外记录 context → 页 id 的归属,供 list/switch/close。
// NamedContext 类型已迁至 types.ts;上下文表随 ns(多会话各持一份)。
// ---------------------------------------------------------------------------

/** 当前命名空间的命名上下文表。 */
export function namedContextsOf(key?: NsKey): Map<string, NamedContext> {
  return nsOf(key).namedContexts;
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

/**
 * 实时画面焦点(设计文档 6.6):全部命名空间中「最近活跃(lastTouchAt 最新)
 * 且当前 profile 有存活活动页」的那一页。多会话并发时,面板跟随最近操作的
 * 会话画面,而不是锚死 shared 桶;无人持有页面时返回 null(画面停喂)。
 */
export function panelFocus(): { ns: Namespace; page: Page } | null {
  // 人工挂起优先:面板画面跟随「正在等待人工」的会话(登录等待要用户在
  // 对应页面操作;点选教学的坐标也换算在该页上),其次按 lastTouchAt 最新。
  let waiting: { ns: Namespace; page: Page } | null = null;
  let best: { ns: Namespace; page: Page } | null = null;
  for (const ns of namespacesOf().values()) {
    const state = ns.profiles.get(ns.currentProfile);
    const page = state?.pages.get(state.activeId ?? -1);
    if (state === undefined || page === undefined) continue;
    const closed = typeof (page as { isClosed?: () => boolean }).isClosed === "function"
      ? (page as { isClosed: () => boolean }).isClosed()
      : false;
    if (closed) continue;
    if (waiting === null && hasPendingHumanWait(ns)) {
      waiting = { ns, page };
      continue;
    }
    if (best === null || ns.lastTouchAt > best.ns.lastTouchAt) best = { ns, page };
  }
  return waiting ?? best;
}

/** 实时画面流跟随焦点页(推模型:session 层在标签变化点主动重新解析焦点,
 * screencast 模块不反查本 facade,避免循环依赖)。多会话下任一 ns 的标签
 * 变化都触发焦点重算 —— 画面始终跟随最近活跃会话;manager 对同页同步去重。 */
function syncScreencast(_state: ProfileState): void {
  void screencastManager.syncTo(panelFocus()?.page ?? null);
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

/** 新建一个页面(当前命名空间的当前 profile 会话未启动时先启动)。 */
export async function newPage(config: BrowserConfig): Promise<Page> {
  const state = stateOf();
  const resolved = profileConfig(config, nsOf().currentProfile);
  if (state.browser === null && state.context === null) await launchProfile(nsOf().currentProfile, config);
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
  // 工具触碰打点(外部导航判定 + Reaper idle 计算):任何工具先 getPage,
  // 期间发生的导航视为工具自身引发,不会误报"外部导航"
  const ns = nsOf();
  const now = Date.now();
  ns.lastToolTouchAt = now;
  ns.lastTouchAt = now;
  const state = stateOf();
  if (state.browser === null && state.context === null) await launchProfile(nsOf().currentProfile, config);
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

/** 清空一个 profile 状态的句柄与标签表(不断言 close,供断连自愈与关闭路径共用)。
 * 不改 launchedUserDataDir:目录认领的释放由 releaseUnclaimedUserDataDirs 统一判定。
 * 同步注销跨进程占用账本:浏览器句柄消亡(崩溃/外部关闭/主动关闭)即释放,
 * 不等 Reaper/驱逐路径 —— 否则账本 touchedAt 停在旧值,竞争方要等满宽限才能接管
 * 一个实际已空闲的目录。非本进程名下的账本(releaseLease 内部判定)不动。 */
function resetProfileStateHandles(state: ProfileState): void {
  state.browser = null;
  state.context = null;
  state.pages = new Map();
  state.tabMeta?.clear();
  state.activeId = null;
  state.counter = 0;
  if (state.launchedUserDataDir !== undefined) releaseLease(state.launchedUserDataDir);
}

/** 释放本 ns 名下、且已无在世浏览器认领的 userDataDir 占用。 */
function releaseUnclaimedUserDataDirs(ns: Namespace): void {
  for (const [dir, owner] of userDataDirOwnersOf()) {
    if (owner !== ns.key) continue;
    const claimed = [...ns.profiles.values()].some(
      (ps) => ps.launchedUserDataDir === dir && (ps.browser !== null || ps.context !== null),
    );
    if (!claimed) userDataDirOwnersOf().delete(dir);
  }
}

/** 关闭单个 profile 的浏览器/上下文并清空其标签状态(幂等)。
 * closeNamespace(整 ns 回收)与 launchProfile(同 ns 替换式重启)共用,
 * 避免两处各写一份「先置空字段再 close」的时序代码。 */
async function closeProfileState(state: ProfileState): Promise<void> {
  const { browser, context } = state;
  resetProfileStateHandles(state);
  try {
    if (context !== null) {
      await context.close();
    } else if (browser !== null) {
      await browser.close();
    }
  } catch {
    /* already closed */
  }
}

/** 关闭一个命名空间的全部浏览器与状态(不摘除注册表条目,保留 ns 元数据供冷启)。
 *
 * 并发护栏:Reaper/容量闸在调用前检查「无在途调用」,但 close 过程有多次 await,
 * 窗口内同 ns 的新工具调用可能完成 noteToolStart → 冷启新浏览器并写回同一
 * state 对象 —— 因此 force(调用方自己 browser_close)之外,每个条目关闭前
 * 与收尾前都复查在途计数,在途即中止本次关闭:剩余条目与并发新增的浏览器
 * 保持原状,目录占用按「是否仍有在世浏览器认领」保留,绝不吞掉并发新增。
 */
export async function closeNamespace(ns: Namespace, opts: { force?: boolean } = {}): Promise<void> {
  ns.namedContexts.clear();
  for (const state of [...ns.profiles.values()]) {
    if (opts.force !== true && ns.collaboration.toolInFlight > 0) return; // 中止:留给下一轮
    await closeProfileState(state);
  }
  // 最后一段 await 窗口的复查;以下收尾全程同步(事件循环原子,无再穿插)
  if (opts.force !== true && ns.collaboration.toolInFlight > 0) return;
  for (const [name, state] of [...ns.profiles.entries()]) {
    // await 窗口内被并发冷启重新填充的条目保留(浏览器在世);其余按冷启语义摘除
    if (state.browser === null && state.context === null) ns.profiles.delete(name);
  }
  // 释放本 ns 名下、且无在世浏览器认领的 userDataDir 占用
  releaseUnclaimedUserDataDirs(ns);
}

/** 关闭当前命名空间(browser_close 语义:只影响调用方会话;force = 自身关闭
 * 意图不受包装层在途计数阻断)。关闭后实时画面重算焦点(跟随仍存活的最近
 * 活跃会话;全部无页则停流),不再全局 stop 掐掉其他会话的推流。 */
export async function closeBrowser(): Promise<void> {
  await closeNamespace(nsOf(), { force: true });
  void screencastManager.syncTo(panelFocus()?.page ?? null);
}

/** 关闭全部命名空间的浏览器(插件 dispose / 配置重载的进程级清理)。 */
export async function closeAllNamespaces(): Promise<void> {
  await screencastManager.stop().catch(() => {});
  for (const ns of namespacesOf().values()) {
    await closeNamespace(ns, { force: true });
  }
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
  nsOf().lastFormFields = fields;
}

/**
 * 切换当前命名空间的当前 profile(多会话时只影响调用方会话)。
 *
 * 切换前先按冷启语义关闭**旧 profile 的活浏览器**:
 * 1) 不关会留下"看不见的浏览器"继续占着它的 userDataDir —— 别的会话等这个目录时,
 *    5 分钟宽限后会驱逐"整个 ns",把当前正在用的新 profile 浏览器一起关掉;
 * 2) autoProfile 会话的旧目录只能等到 Reaper(30 分钟)才释放。
 * 置 profilePinned:显式 browser_profile use 永远赢过 defaultProfile/autoProfile
 * 自动绑定(applyProfileBinding 对 pinned 会话不再改写)。
 */
export async function setCurrentProfile(name: string): Promise<void> {
  const ns = nsOf();
  const previous = ns.currentProfile;
  if (previous !== name) {
    const oldState = ns.profiles.get(previous);
    if (oldState !== undefined && (oldState.browser !== null || oldState.context !== null)) {
      debugLog(`profile 切换:关闭 "${previous}" 的旧浏览器(避免遗留活会话占目录)`);
      await closeProfileState(oldState).catch(() => {});
      ns.profiles.delete(previous); // 冷启语义:与 closeNamespace 一致,状态随之摘除
      releaseUnclaimedUserDataDirs(ns);
    }
  }
  ns.currentProfile = name;
  ns.profilePinned = true;
  // profile 切换与标签变化同口径:重算全局焦点(panelFocus),不旁路直推本 ns
  const state = stateOf();
  syncScreencast(state);
}

// ---------------------------------------------------------------------------
// 截图清理:每次截图后懒清理 + 每小时定时清扫(只删该目录下的 .png)
