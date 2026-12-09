// dsh-browser · 会话管理 — SingletonLock 探活与残留回收(跨进程自愈,路线 A/决策点 D2/D3)
//
// Chromium 在 userDataDir 写 SingletonLock(macOS/Linux 为指向 `<hostname>-<PID>`
// 的符号链接;Windows 为纯数字内容的 lockfile)。宿主进程被强杀后 Playwright
// Chromium 变游离进程继续持锁,launchPersistentContext 启动即报
// "Target page, context or browser has been closed"/"Failed to create a ProcessSingleton"。
//
// 本模块提供两级能力(原 doctor checkSingletonLock 的探活逻辑抽此共用):
// 1. probeSingletonLock:锁读取 + 指向进程探活(doctor 诊断面);
// 2. reclaimStaleSingleton:launch 前自愈 —— 锁被存活进程持有时读命令行验证
//    归属(精确 `--user-data-dir=<本目录>` token + Chromium 家族可执行文件),
//    验证通过才 SIGTERM → 轮询 → SIGKILL 回收;任一环节失败/不可验证 → 抛
//    code=singletonLockOccupied 结构化错误,绝不盲杀(用户主力浏览器的
//    --user-data-dir 指向自己的 profile,结构性不命中)。
//
// 安全红线:kill 前置双条件缺一不可;命令行读取失败(沙箱/权限)按「无法验证」
// 处理而非猜测;Windows 无可靠命令行面,直接结构化错误(D3,v1 不自动回收)。
import { execFile } from "node:child_process";
import { existsSync, readFileSync, readlinkSync } from "node:fs";
import { hostname } from "node:os";
import { join, resolve } from "node:path";
import { idleLeasePid } from "./lease.js";

// ---------------------------------------------------------------------------
// 探活:锁读取 + 指向进程存活判定(doctor 与 launch 共用)
// ---------------------------------------------------------------------------

/**
 * 锁状态判别联合:held 时 pid 必填(消费方不必再强转/判空),
 * stale 的 pid 仅在「目标可解析但进程已死」时存在。
 */
export type SingletonLockStatus =
  | { state: "no-lock"; lockPath: string }
  | { state: "stale"; lockPath: string; raw?: string; pid?: number; host?: string }
  | { state: "held"; lockPath: string; raw: string; pid: number; host?: string };

/** 读锁 + 探活(原 doctor checkSingletonLock 的读取逻辑,行为逐位一致)。 */
export function probeSingletonLock(userDataDir: string): SingletonLockStatus {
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
  if (raw === null || raw === "") return { state: "no-lock", lockPath };

  // 目标格式:<hostname>-<PID> 或纯数字 PID(Windows lockfile)
  const m = /^(.*)-(\d+)$/.exec(raw);
  const pid = m ? Number(m[2]) : /^\d+$/.test(raw) ? Number(raw) : NaN;
  if (!Number.isInteger(pid) || pid <= 0) return { state: "stale", lockPath, raw }; // 无法解析按 stale 处理
  const host = m?.[1];
  if (!pidAlive(pid)) return { state: "stale", pid, lockPath, raw, host };
  return { state: "held", pid, lockPath, raw, host };
}

/** 0 号信号存活探测(EPERM = 进程存在但无权发信号,仍视为存活)。 */
function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

// ---------------------------------------------------------------------------
// 进程命令行探测(可注入,测试仿 doctor 的 setDoctorProbe 模式)
// ---------------------------------------------------------------------------

export interface SingletonProbe {
  /** 读进程完整命令行;不可读(spawn 被沙箱拒绝/权限/平台无此面)返回 null。 */
  command(pid: number): Promise<string | null>;
  /** 读父进程 PID(孤儿判定用);不可读返回 null。 */
  parent(pid: number): Promise<number | null>;
  /** 读进程启动时刻标识(PID 复用检测用);不可读返回 null。 */
  startTime(pid: number): Promise<string | null>;
  /** 发信号;进程已退出时静默。 */
  kill(pid: number, signal: NodeJS.Signals): void;
  /** 存活探测(轮询回收等待用)。 */
  isAlive(pid: number): boolean;
}

let probeOverride: SingletonProbe | null = null;

/** 注入进程探测(测试用;传 null 还原默认实现)。 */
export function setSingletonProbe(p: SingletonProbe | null): void {
  probeOverride = p;
}

function currentProbe(): SingletonProbe {
  if (probeOverride !== null) return probeOverride;
  return defaultProbe;
}

/**
 * 跑 ps 并取 stdout;任何失败(命令不存在/权限拒绝/超时)一律返回 null。
 * 注意:沙箱/受限环境下 execFile 会**同步**抛 EPERM(spawn 失败不进回调),
 * 所以必须 try/catch 包住调用本身 —— 否则异常会穿透成裸错误、绕过「无法验证 →
 * 结构化降级」的安全路径。
 */
function runPs(args: string[]): Promise<string | null> {
  return new Promise((resolvePs) => {
    try {
      execFile("ps", args, (err, stdout) => {
        resolvePs(err ? null : String(stdout).trim() || null);
      });
    } catch {
      resolvePs(null);
    }
  });
}

/** 读父进程 PID:macOS 走 ps,Linux 走 /proc/<pid>/stat(第 4 字段;comm 含空格需跳过括号段)。 */
export async function readParentPid(pid: number): Promise<number | null> {
  if (process.platform === "darwin") {
    const out = await runPs(["-p", String(pid), "-o", "ppid="]);
    if (out === null) return null;
    const ppid = Number(out);
    return Number.isInteger(ppid) && ppid > 0 ? ppid : null;
  }
  if (process.platform === "linux") {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      const tail = stat.slice(stat.lastIndexOf(")") + 2).split(" "); // comm 可能含空格/括号
      const ppid = Number(tail[1]);
      return Number.isInteger(ppid) && ppid > 0 ? ppid : null;
    } catch {
      return null;
    }
  }
  return null;
}

/** 读进程启动时刻:macOS `ps -o lstart=`,Linux /proc/<pid>/stat 第 22 字段(starttime)。 */
export async function readStartTime(pid: number): Promise<string | null> {
  if (process.platform === "darwin") return runPs(["-p", String(pid), "-o", "lstart="]);
  if (process.platform === "linux") {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      const tail = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      return tail[19] ?? null; // 第 22 字段 = tail[19]
    } catch {
      return null;
    }
  }
  return null;
}

const defaultProbe: SingletonProbe = {
  parent: readParentPid,
  startTime: readStartTime,
  async command(pid) {
    if (process.platform === "linux") {
      try {
        // NUL 分隔参数,替换为空格后按 token 匹配(含空格的路径会碎化 → 验证失败 → 安全方向)
        return readFileSync(`/proc/${pid}/cmdline`, "utf8").replace(/\0/g, " ").trim() || null;
      } catch {
        return null;
      }
    }
    if (process.platform === "darwin") {
      return runPs(["-p", String(pid), "-o", "command="]);
    }
    return null; // win32 等:无可靠命令行面(D3:不自动回收)
  },
  kill(pid, signal) {
    try {
      process.kill(pid, signal);
    } catch {
      /* 已退出 */
    }
  },
  isAlive: pidAlive,
};

// ---------------------------------------------------------------------------
// 归属验证与回收
// ---------------------------------------------------------------------------

/**
 * Chromium 家族判定(全命令行匹配;ps 输出不加引号,含空格的可执行路径如
 * "/Applications/Google Chrome.app/..." 无法按首 token 取 basename —— 命令行
 * 任意位置含 chrome/chromium/msedge/headless_shell 即认定。主防线仍是精确
 * `--user-data-dir=<本目录>` token,家族检查只是纵深防御)。
 */
export function isChromiumFamilyCommand(commandLine: string): boolean {
  return /chrom(e|ium)|msedge|headless_shell/i.test(commandLine);
}

/**
 * 归属验证:命令行里有 `--user-data-dir=` 且其值与目标目录**归一后相等**。
 *
 * 不能直接整 token 比较目标绝对路径:Playwright 把配置里的原始字符串(可能带尾斜杠、
 * 相对段或 `~`)原样拼进 `--user-data-dir=`,于是一个真孤儿也会被判「归属不明」。
 * 这里切出每个取值再 resolve 归一比较。含空格的路径在 ps 输出里会碎化 → 归一失败 →
 * 拒绝回收(安全方向)。
 */
export function ownsProfileDir(commandLine: string, dir: string): boolean {
  const target = resolve(dir);
  for (const token of commandLine.split(/\s+/)) {
    if (!token.startsWith("--user-data-dir=")) continue;
    const raw = token.slice("--user-data-dir=".length);
    if (raw === "") continue;
    if (resolve(raw) === target) return true;
  }
  return false;
}

export interface ReclaimOutcome {
  /** true = 可以继续启动。 */
  safe: boolean;
  action: "no-lock" | "stale-lock" | "reclaimed-term" | "reclaimed-kill";
  /** 被回收的 PID(action=reclaimed-* 时存在)。 */
  pid?: number;
}

export interface ReclaimOptions {
  /** SIGTERM 后等待退出上限(默认 5000,决策点 D2)。 */
  termTimeoutMs?: number;
  /** SIGKILL 后等待退出上限(默认 2000)。 */
  killTimeoutMs?: number;
  /** 轮询间隔(默认 250)。 */
  intervalMs?: number;
  /** 平台(测试注入;默认 process.platform)。 */
  platform?: NodeJS.Platform;
  /**
   * 跨进程空闲接管的账本空闲宽限(默认 DIR_EVICT_GRACE_MS;测试注入小值)。
   * 仅影响「锁被存活非孤儿进程持有」时是否依据占用账本放行回收,不影响孤儿路径。
   */
  idleGraceMs?: number;
}

/** 拒绝回收的原因码(决定错误文案里的「该做什么」,不同原因出路完全不同)。 */
export type SingletonLockReasonCode =
  | "owned" // 另一个存活进程正在使用(非孤儿)
  | "owner-mismatch" // 命令行不指向本目录(疑似用户自己的浏览器)
  | "unverifiable" // 命令行读不到
  | "orphan-unknown" // 父进程读不到,无法判定游离
  | "reclaim-timeout" // 已验证归属与孤儿,但 TERM/KILL 后仍未退出
  | "unsupported-platform" // win32 等无可靠验证面
  | "cross-host" // 锁指向另一台主机的 PID(共享 HOME)
  | "pid-reused"; // 校验期间 PID 被复用

const REASON_TEXT: Record<SingletonLockReasonCode, string> = {
  owned: "被其他存活进程使用中(父进程仍在运行,非游离残留)",
  "owner-mismatch": "归属不明(命令行未指向本 userDataDir)",
  unverifiable: "无法验证(进程命令行不可读)",
  "orphan-unknown": "无法判定是否游离(父进程信息不可读)",
  "reclaim-timeout": "回收超时(TERM+KILL 后进程仍未退出)",
  "unsupported-platform": "平台不支持(Windows 无可靠命令行验证面)",
  "cross-host": "锁指向另一台主机(共享 HOME,无法在本机判定与回收)",
  "pid-reused": "校验期间 PID 已被其他进程复用",
};

/**
 * 每个原因的「该做什么」。
 *
 * 关键点:`owned` 与 `owner-mismatch` **不给** kill 命令 —— 前者是另一个存活实例
 * 正在用的浏览器,后者疑似用户主力浏览器;代码刚拒绝做的破坏,不能靠一句修复建议
 * 让读到错误的 agent 去完成。只有已确认「归属正确且确属孤儿」的超时场景才给 kill。
 */
function adviceOf(code: SingletonLockReasonCode, pid: number): string {
  switch (code) {
    case "owned":
      return (
        "这不是残留:该进程仍被另一个实例使用,**请勿 kill**。" +
        "若对方会话已空闲 ≥5 分钟,本方下次启动会依据占用账本自动接管(无需人工);" +
        "仍冲突说明对方正在活跃使用 —— 出路:给它或本实例配置独立的 profiles.userDataDir(或 DSH_BROWSER_USER_DATA_DIR);" +
        "或设 scope:\"shared\" 串行共用;或让对方会话 browser_close 后再试"
      );
    case "owner-mismatch":
      return (
        "该进程命令行未指向本 userDataDir,疑似你自己打开的浏览器或其他 profile,**已放弃回收且不建议 kill**。" +
        `请手动关闭占用本目录的浏览器窗口后重试,或运行 browser_doctor 查看占用明细(PID ${pid})`
      );
    case "unverifiable":
    case "orphan-unknown":
      return (
        "无法读取该进程的命令行/父进程信息,按安全优先放弃回收(受限沙箱/权限环境常见)。" +
        "出路:运行 browser_doctor 定位;或为该 profile 配置独立 profiles.userDataDir;或在有权限的终端里确认后手动结束该进程"
      );
    case "unsupported-platform":
      return "Windows 暂不支持自动回收:请手动结束占用该 profile 的浏览器进程,或改用独立的 userDataDir";
    case "cross-host":
      return "该 profile 目录可能位于网络共享且被另一台主机使用:请让那台主机上的浏览器退出,或为本机配置独立的 userDataDir";
    case "pid-reused":
      return "进程在校验期间被替换/PID 被复用,为安全起见放弃回收。可重试一次;若反复出现请用 browser_doctor 诊断";
    case "reclaim-timeout":
      return `归属已确认且为游离进程,但未能退出。请在终端确认后手动执行 kill -TERM ${pid} 或 kill -9 ${pid}`;
  }
}

/** 结构化错误:锁被持有且无法安全回收(code/reasonCode 供程序判定,首行是结论)。 */
export function singletonLockOccupiedError(args: {
  pid: number;
  lockPath: string;
  userDataDir: string;
  code: SingletonLockReasonCode;
}): Error & {
  code: string;
  reasonCode: SingletonLockReasonCode;
  reason: string;
  lockPid: number;
  lockPath: string;
  userDataDir: string;
} {
  const reason = REASON_TEXT[args.code];
  const err = new Error(
    `dsh-browser: userDataDir ${args.userDataDir} 的 SingletonLock 被进程 ${args.pid} 持有,无法安全回收(${reason})。` +
      `处理:${adviceOf(args.code, args.pid)}`,
  ) as Error & {
    code: string;
    reasonCode: SingletonLockReasonCode;
    reason: string;
    lockPid: number;
    lockPath: string;
    userDataDir: string;
  };
  err.code = "singletonLockOccupied";
  err.reasonCode = args.code;
  err.reason = reason;
  err.lockPid = args.pid;
  err.lockPath = args.lockPath;
  err.userDataDir = args.userDataDir;
  return err;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * 轮询等待「进程真正退出」。
 *
 * 刻意只以进程存活为判据,不看锁文件:Chromium 收到 SIGTERM 后会在自身收尾早期就
 * unlink SingletonLock,但进程可能还活着 —— 此时放行会让我们与它同时写同一个
 * profile。锁文件消失只说明「可以接管」,不说明「没有别的实例」。
 */
async function waitForExit(p: SingletonProbe, pid: number, timeoutMs: number, intervalMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!p.isAlive(pid)) return true;
    await sleep(intervalMs);
  }
  return !p.isAlive(pid);
}

/**
 * 游离(孤儿)判定 —— R1 安全核心:光看命令行分不清「宿主被强杀后的残留浏览器」与
 * 「另一个仍在运行的 DSH/MCP 实例正在用的浏览器」,后者被杀会让对端任务中途失败。
 * 判据:父进程已消失(被 init 收养,pid<=1)或父进程已死 → 孤儿,可回收;
 * 父进程是其他存活进程 → 不是孤儿,拒绝回收;父进程即本进程 → 本进程自己启动的
 * 子浏览器(替换式重启路径,launchProfile 已先 closeProfileState),可回收。
 * 父进程信息读不到 → unknown,按安全方向拒绝。
 */
async function orphanVerdict(p: SingletonProbe, pid: number): Promise<"orphan" | "owned" | "unknown"> {
  const ppid = await p.parent(pid).catch(() => null);
  if (ppid === null) return "unknown";
  if (ppid === process.pid) return "orphan"; // 自己的子进程:本进程有权回收
  if (ppid <= 1 || !p.isAlive(ppid)) return "orphan"; // 父进程已不在:真·游离
  return "owned";
}

/**
 * 启动前自愈:无锁/stale 锁(死进程)直接放行(Chromium 启动自动接管 stale 锁);
 * 锁被存活进程持有时需连续通过四道判据才回收:
 *   1) 平台支持(D3) 2) 归属正确(命令行 token 归一相等 + Chromium 家族)
 *   3) 确属孤儿(D9;owned 例外 —— 占用账本证明对方会话已空闲 ≥ 宽限时,
 *      跨进程空闲接管放行,政策与进程内空闲驱逐对称,见 session/lease.ts)
 *   4) 校验期间 PID 未被复用(Q5)
 * 任一不过 → 抛 code=singletonLockOccupied(按原因给出不同出路,见 adviceOf)。
 */
export async function reclaimStaleSingleton(userDataDir: string, opts: ReclaimOptions = {}): Promise<ReclaimOutcome> {
  const abs = resolve(userDataDir);
  const lock = probeSingletonLock(abs);
  if (lock.state === "no-lock") return { safe: true, action: "no-lock" };
  if (lock.state === "stale") return { safe: true, action: "stale-lock" };

  const pid = lock.pid; // 判别联合:held 时 pid 必填
  const fail = (code: SingletonLockReasonCode) =>
    singletonLockOccupiedError({ pid, lockPath: lock.lockPath, userDataDir: abs, code });

  // 0) 跨主机锁(6b):共享 HOME(NFS/SMB)下 lock 里的 host 不是本机 → PID 无本地意义
  if (lock.host !== undefined && lock.host !== hostname()) throw fail("cross-host");
  // 1) 平台支持(D3)
  const platform = opts.platform ?? process.platform;
  if (platform === "win32") throw fail("unsupported-platform");

  const p = currentProbe();
  // 2) 归属验证(6c:token 归一比较,防「真孤儿因尾斜杠/相对段被判归属不明」)
  const cmd = await p.command(pid).catch(() => null);
  if (cmd === null) throw fail("unverifiable");
  if (!isChromiumFamilyCommand(cmd) || !ownsProfileDir(cmd, abs)) throw fail("owner-mismatch");
  // 3) 孤儿判定(D9):另一个存活实例正在用的浏览器同样满足上面两条,杀它会让对端失败
  const verdict = await orphanVerdict(p, pid);
  if (verdict === "owned") {
    // 跨进程空闲接管(占用账本,session/lease.ts):非孤儿 = 对方宿主进程还活着,
    // 但其会话可能早已空闲 —— 账本 touchedAt 空闲 ≥ 宽限且 pid 与锁 pid 一致时,
    // 套用与进程内完全相同的「空闲占用方驱逐」政策放行回收。宽限取常量(缺省
    // DIR_EVICT_GRACE_MS,不随本进程 idleTtlMs 收窄 —— 跨进程读不到对方配置,取保守值)。
    // 账本缺失/解析失败/非本机/pid 不符 → 维持 owned 报错(安全方向)。
    const lease = idleLeasePid(abs, pid, Date.now(), opts.idleGraceMs);
    if (lease === null) throw fail("owned");
  }
  if (verdict === "unknown") throw fail("orphan-unknown");

  // 4) 发信号前复核 PID 身份(Q5):读命令行到此刻可能已隔数秒,防 PID 复用误杀
  const startedAt = await p.startTime(pid).catch(() => null);
  if (startedAt !== null) {
    const again = await p.startTime(pid).catch(() => null);
    if (again !== null && again !== startedAt) throw fail("pid-reused");
  }

  // 归属 + 孤儿 + 身份均已确认:TERM → 等进程真退出 → KILL → 再等
  p.kill(pid, "SIGTERM");
  if (await waitForExit(p, pid, opts.termTimeoutMs ?? 5_000, opts.intervalMs ?? 250)) {
    return { safe: true, action: "reclaimed-term", pid };
  }
  p.kill(pid, "SIGKILL");
  if (await waitForExit(p, pid, opts.killTimeoutMs ?? 2_000, opts.intervalMs ?? 250)) {
    return { safe: true, action: "reclaimed-kill", pid };
  }
  throw fail("reclaim-timeout");
}
