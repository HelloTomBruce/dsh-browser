// dsh-browser · 浏览器工具 — 环境自检与诊断探针
import { accessSync, constants as fsConstants, existsSync, mkdirSync, readFileSync, readlinkSync, statSync, writeFileSync, unlinkSync } from "node:fs";
import { dirname, join, resolve, isAbsolute } from "node:path";
import { hostname } from "node:os";
import type { ToolRunContext } from "../../lib/types.js";
import type { BrowserConfig } from "../types.js";
import { currentProfileOf, loadPlaywright, activePage, getPage, stateOf, profileStatesOf, namespacesOf, pendingHumanWaitKindOf } from "../session.js";
import { nsIdleMs, shortNs, type Namespace, type NsKey } from "../session/namespace.js";
import { workspaceBaseDir } from "../../lib/tools.js";

/** 一项诊断结果(ok=false 时附 advice 修复建议)。导出供测试。 */
export interface DoctorCheck {
  name: string;
  ok: boolean;
  detail: string;
  advice?: string;
}

/** 面板自检探针(由 index.ts 在注册 API 后注入;fetch 本机 /status)。 */
let doctorProbe: ((basePath: string) => Promise<{ ok: boolean; detail: string; advice?: string }>) | null = null;

export function setDoctorProbe(fn: ((basePath: string) => Promise<{ ok: boolean; detail: string; advice?: string }>) | null): void {
  doctorProbe = fn;
}

/** 目录可写性检查(mkdir + 写探针文件 + 删除)。导出供测试。 */
export function checkWritableDir(dir: string): { ok: boolean; detail: string } {
  try {
    mkdirSync(dir, { recursive: true });
    const probe = join(dir, `.doctor-probe-${Date.now()}`);
    writeFileSync(probe, "ok");
    unlinkSync(probe);
    return { ok: true, detail: dir };
  } catch (e) {
    return { ok: false, detail: `${dir} — ${e instanceof Error ? e.message : String(e)}` };
  }
}

/** 可执行文件存在性检查(executablePath 显式配置用)。导出供测试。 */
export function checkExecutable(path: string): DoctorCheck {
  if (!existsSync(path)) {
    return {
      name: "executable",
      ok: false,
      detail: `executablePath 指向的文件不存在: ${path}`,
      advice: "修正 cordis.patch.yml 的 browser.executablePath,或清空该字段改用 channel 自动探测",
    };
  }
  try {
    accessSync(path, fsConstants.X_OK);
  } catch {
    return {
      name: "executable",
      ok: false,
      detail: `文件存在但不可执行: ${path}`,
      advice: "chmod +x 或确认路径指向浏览器主程序",
    };
  }
  const st = statSync(path);
  return {
    name: "executable",
    ok: st.isFile(),
    detail: st.isFile() ? path : `不是普通文件: ${path}`,
    ...(st.isFile() ? {} : { advice: "确认路径指向浏览器可执行文件而非目录" }),
  };
}

/**
 * Singleton 锁残留实例检查:Chromium 启动时会在 userDataDir 写入 SingletonLock
 * (macOS/Linux 为指向 `<hostname>-<PID>` 的符号链接;Windows 为纯数字内容的 `lockfile`)。
 * 若锁指向的进程仍存活,新的 launchPersistentContext 会立即退出,表现为
 * "Target page, context or browser has been closed" —— 二进制/目录权限等静态检查
 * 发现不了这个问题,故单独探活。导出供测试。
 */
export function checkSingletonLock(userDataDir: string): DoctorCheck {
  const name = "singleton-lock";
  const lockPath = join(userDataDir, "SingletonLock");
  const lockFile = join(userDataDir, "lockfile");
  let raw: string | null = null;
  try {
    raw = readlinkSync(lockPath); // 悬空符号链接也能读到目标
  } catch {
    if (existsSync(lockPath)) {
      try {
        raw = readFileSync(lockPath, "utf8").trim();
      } catch {
        /* 读不了按无锁处理 */
      }
    }
  }
  if (raw === null && existsSync(lockFile)) {
    try {
      raw = readFileSync(lockFile, "utf8").trim();
    } catch {
      /* ignore */
    }
  }
  if (raw === null || raw === "") {
    return { name, ok: true, detail: "无 Singleton 锁(无残留实例占用此 profile)" };
  }

  // 目标格式:<hostname>-<PID> 或纯数字 PID
  const m = /^(.*)-(\d+)$/.exec(raw);
  const pid = m ? Number(m[2]) : /^\d+$/.test(raw) ? Number(raw) : NaN;
  if (!Number.isInteger(pid) || pid <= 0) {
    return { name, ok: true, detail: `SingletonLock 目标无法解析("${raw}"),按 stale lock 处理` };
  }

  let alive: boolean;
  try {
    process.kill(pid, 0);
    alive = true;
  } catch (e) {
    alive = (e as NodeJS.ErrnoException)?.code === "EPERM"; // 进程存在但无权发信号,仍视为存活
  }
  if (!alive) {
    return {
      name,
      ok: true,
      detail: `stale lock(锁指向 PID ${pid},持有进程已不存在,下次启动 Chromium 会自动接管)`,
    };
  }
  const remoteHost = m?.[1] && m[1] !== hostname() ? ` · 主机 ${m[1]}` : "";
  return {
    name,
    ok: false,
    detail: `Singleton 锁被存活进程占用:PID ${pid}${remoteHost} · ${lockPath}`,
    advice: `这是 launchPersistentContext 启动即报 "Target page, context or browser has been closed" 的常见根因:确认 PID ${pid} 非主力浏览器后 kill -TERM ${pid} 释放锁(profile 数据保留);或改用其他 userDataDir`,
  };
}

/** 一个命名空间的占用快照(doctorTool 输出的 namespaces 区块;导出供测试)。 */
export interface DoctorNamespace {
  key: NsKey;
  short: string;
  currentProfile: string;
  profiles: number;
  tabs: number;
  idleMs: number;
  /** 在世浏览器的 channel(无浏览器为空串)。 */
  channel: string;
  /** 挂起的人工等待类型(无挂起为空串):登录等待/审批/点选教学/人工接管等待。 */
  pending: string;
}

/** 命名空间占用快照(设计文档 6.7:doctor 能回答「现在有几个会话占着浏览器」)。 */
function namespacesSnapshot(now: number): DoctorNamespace[] {
  return [...namespacesOf().values()].map((ns: Namespace) => {
    const live = [...ns.profiles.values()].find((ps) => ps.browser !== null || ps.context !== null);
    return {
      key: ns.key,
      short: shortNs(ns.key),
      currentProfile: ns.currentProfile,
      profiles: ns.profiles.size,
      tabs: [...ns.profiles.values()].reduce((sum, ps) => sum + ps.pages.size, 0),
      idleMs: nsIdleMs(ns, now),
      channel: live?.channel ?? "",
      pending: pendingHumanWaitKindOf(ns) ?? "",
    };
  });
}

/** 一次性健康诊断:不启动浏览器,只做静态/本地检查。 */
export async function doctorTool(config: BrowserConfig, _args: Record<string, any>, exec?: ToolRunContext) {
  const checks: DoctorCheck[] = [];

  // 1) 浏览器可执行文件
  if (config.executablePath) {
    checks.push(checkExecutable(config.executablePath));
  } else {
    const channel = config.channel ?? "auto";
    checks.push({
      name: "channel",
      ok: true,
      detail:
        channel === "auto" || channel === ""
          ? "auto:按平台序探测已装浏览器(chrome → msedge → chromium;Windows 为 msedge 优先),启动失败会提示安装"
          : `channel = ${channel}(由 Playwright 在首次启动时解析)`,
    });
    // 附带看一眼 playwright 自带 chromium 是否可用(作为最后回退)
    try {
      const pw = await loadPlaywright();
      const bundled = pw.chromium.executablePath();
      checks.push({
        name: "bundled-chromium",
        ok: existsSync(bundled),
        detail: existsSync(bundled) ? bundled : `playwright 捆绑 chromium 未安装(${bundled})`,
        ...(existsSync(bundled)
          ? {}
          : { advice: "可选:npx playwright install chromium 安装兜底浏览器,或依赖系统已装的 Edge/Chrome" }),
      });
    } catch {
      checks.push({
        name: "playwright-core",
        ok: false,
        detail: "playwright-core 不可用",
        advice: "在 profile 中安装 playwright-core(dsh plugin --profile web add playwright-core)",
      });
    }
  }

  // 2) userDataDir 可写性 + Singleton 锁残留实例
  if (config.userDataDir) {
    const w = checkWritableDir(config.userDataDir);
    checks.push({
      name: "userDataDir",
      ok: w.ok,
      detail: w.ok ? `${config.userDataDir}(登录态将持久化)` : w.detail,
      ...(!w.ok ? { advice: "确认目录存在且当前用户可写" } : {}),
    });
    checks.push(checkSingletonLock(config.userDataDir));
  } else {
    checks.push({ name: "userDataDir", ok: true, detail: "未配置(登录态随会话,DSH 重启后失效)" });
  }

  // 3) 工作区基准目录 + 截图/下载/基线目录
  const baseDir = workspaceBaseDir(config, exec);
  const baseWritable = checkWritableDir(baseDir);
  checks.push({
    name: "workspaceDir",
    ok: baseWritable.ok,
    detail: baseWritable.ok
      ? `${baseDir}(来源: ${config.workspaceDir ? "config.workspaceDir" : "会话 cwd 探测"})`
      : baseWritable.detail,
    ...(!baseWritable.ok ? { advice: "设置 config.workspaceDir 钉死基准目录,或修正会话工作区权限" } : {}),
  });
  for (const [name, dir] of [
    ["screenshotDir", config.screenshotDir ?? ".dsh-browser/screenshots"],
    ["downloadDir", config.downloadDir ?? ".dsh-browser/downloads"],
    ["baselineDir", config.baselineDir ?? ".dsh-browser/baselines"],
  ] as const) {
    const abs = isAbsolute(dir) ? dir : resolve(baseDir, dir);
    const w = checkWritableDir(abs);
    checks.push({
      name,
      ok: w.ok,
      detail: w.ok ? abs : w.detail,
      ...(!w.ok ? { advice: `检查 ${abs} 的创建/写权限(父目录需可写)` } : {}),
    });
  }

  // 4) 当前会话状态(信息性,恒 ok)
  const state = stateOf();
  checks.push({
    name: "session",
    ok: true,
    detail: `当前 profile "${currentProfileOf()}"${state.browser !== null ? " 已启动浏览器" : " 浏览器未启动(首次调用工具时自动启动)"} · ${state.pages.size} 个标签 · 共 ${profileStatesOf().size} 个 profile`,
  });

  // 5) 命名空间占用(信息性,恒 ok):多会话下的浏览器资源视图 ——
  //    每个会话的短 id / 当前 profile / 标签数 / idle 时长 / channel / 人工挂起。
  const now = Date.now();
  const namespaces = namespacesSnapshot(now);
  checks.push({
    name: "namespaces",
    ok: true,
    detail:
      namespaces.length === 0
        ? "无活跃命名空间(会话首次调用工具时创建;scope=session 下每个对话一份)"
        : `${namespaces.length} 个命名空间 — ${namespaces
            .map(
              (n) =>
                `${n.short}(profile "${n.currentProfile}",${n.tabs} 标签,空闲 ${(n.idleMs / 1000).toFixed(0)}s${n.pending ? `,${n.pending}挂起` : ""})`,
            )
            .join("; ")}`,
  });

  // 6) 面板 API 可达性(探针由 index.ts 注入;无 webServer 的进程跳过)
  const basePath = config.basePath ?? "/browser";
  if (doctorProbe !== null) {
    try {
      const r = await doctorProbe(basePath);
      checks.push({ name: "panel", ok: r.ok, detail: r.detail, ...(r.advice ? { advice: r.advice } : {}) });
    } catch (e) {
      checks.push({
        name: "panel",
        ok: false,
        detail: `探针执行失败: ${e instanceof Error ? e.message : String(e)}`,
        advice: `在浏览器打开 http://<DSH地址>${basePath}/status 手动验证`,
      });
    }
  } else {
    checks.push({ name: "panel", ok: true, detail: `本进程无 webServer(工具半),面板 API 基路径 ${basePath}` });
  }

  const failed = checks.filter((c) => !c.ok).length;
  return {
    checks,
    namespaces,
    summary: { ok: failed === 0, passed: checks.length - failed, failed },
  };
}
