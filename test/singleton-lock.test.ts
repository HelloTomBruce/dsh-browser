// SingletonLock 探活与残留回收测试(路线 A,决策点 D2/D3):
// - probeSingletonLock:锁读取 + 指向进程探活(与 doctor 共用,行为逐位一致);
// - reclaimStaleSingleton:双条件验证(精确 --user-data-dir token + Chromium 家族)
//   通过才 TERM→KILL;不可验证/平台不支持 → code=singletonLockOccupied 结构化错误;
// - launchProfile 集成:锁被不可验证进程持有 → 启动前即抛结构化错误(候选循环之前)。
// 进程探测经 setSingletonProbe 注入,不发真实 ps/kill。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { launchProfile } from "../src/browser/session.js";
import {
  isChromiumFamilyCommand,
  ownsProfileDir,
  probeSingletonLock,
  readParentPid,
  reclaimStaleSingleton,
  setSingletonProbe,
  type SingletonProbe,
} from "../src/browser/session/singleton.js";
import { nsRegistryOf, runInNs } from "../src/browser/session/namespace.js";

/** launchPersistentContext 行为开关(TASK-040 聚合错误升级测试用;vi.mock 工厂提升)。 */
const launchBehavior = vi.hoisted(() => ({
  /** 非空:mock 抛出该消息(模拟候选失败),并在 lockDir 写入存活进程的 SingletonLock(模拟启动窗口内被抢锁)。 */
  throwMessage: null as string | null,
  lockDir: null as string | null,
}));

vi.mock("playwright-core", () => ({
  chromium: {
    launchPersistentContext: async () => {
      if (launchBehavior.throwMessage !== null) {
        if (launchBehavior.lockDir !== null) {
          try {
            symlinkSync(`${hostname()}-${process.pid}`, join(launchBehavior.lockDir, "SingletonLock"));
          } catch {
            /* 已存在 */
          }
        }
        throw new Error(`${launchBehavior.throwMessage}\nCall log: - resolving browser`);
      }
      return { pages: () => [], close: async () => {}, on: () => {} };
    },
    launch: async () => ({ close: async () => {}, newPage: async () => ({}), on: () => {} }),
  },
}));

/** 每测试独立临时目录(freshDir 创建,afterEach 统一清理)。 */
let tmp = "";

/** 建一个全新 profile 目录并返回绝对路径。 */
function freshDir(tag: string): string {
  tmp = mkdtempSync(join(tmpdir(), `dsh-singleton-${tag}-`));
  return tmp;
}

/** 注入式进程探测:command 为返回的命令行(null = 不可读);termDies/killDies 模拟进程对信号的反应。 */
function fakeProbe(
  command: string | null,
  opts: {
    termDies?: boolean;
    killDies?: boolean;
    ppid?: number | null;
    deadPids?: number[];
    startTimes?: (string | null)[];
  } = {},
): SingletonProbe & { signals: NodeJS.Signals[] } {
  const signals: NodeJS.Signals[] = [];
  const dead = new Set(opts.deadPids ?? []);
  let killed = false;
  return {
    signals,
    async command() {
      return command;
    },
    /** 默认 1 = 孤儿(宿主已死),即回收目标场景。 */
    async parent() {
      return opts.ppid === undefined ? 1 : opts.ppid;
    },
    /** 依次吐出注入值(用于 PID 复用:第一次 T0,复核时 T1)。耗尽后固定 T0。 */
    async startTime() {
      const seq = opts.startTimes;
      if (seq === undefined || seq.length === 0) return "T0";
      return seq.length === 1 ? (seq[0] as string | null) : (seq.shift() as string | null);
    },
    kill(_pid: number, signal: NodeJS.Signals) {
      signals.push(signal);
      if (signal === "SIGTERM" && opts.termDies !== false) killed = true;
      if (signal === "SIGKILL" && opts.killDies !== false) killed = true;
    },
    isAlive(pid: number) {
      return !killed && !dead.has(pid);
    },
  } as unknown as SingletonProbe & { signals: NodeJS.Signals[] };
}

const tinyOpts = { termTimeoutMs: 60, killTimeoutMs: 40, intervalMs: 10 };

/** 已验证归属的样例命令行(macOS 真实形态,含空格路径)。 */
const verifiedCommand = (dir: string) =>
  `/Applications/Google Chrome.app/Contents/MacOS/Google Chrome --user-data-dir=${dir} --no-first-run`;

afterEach(() => {
  setSingletonProbe(null);
  launchBehavior.throwMessage = null;
  launchBehavior.lockDir = null;
  if (tmp !== "") rmSync(tmp, { recursive: true, force: true });
  tmp = "";
});

describe("probeSingletonLock", () => {
  it("无锁 → no-lock", () => {
    const dir = freshDir("nolock");
    expect(probeSingletonLock(dir)).toMatchObject({ state: "no-lock" });
  });

  it("符号链接指向死进程 → stale(带 pid)", () => {
    const dir = freshDir("stale");
    symlinkSync(`${hostname()}-999999999`, join(dir, "SingletonLock"));
    expect(probeSingletonLock(dir)).toMatchObject({ state: "stale", pid: 999999999 });
  });

  it("目标无法解析 → stale(无 pid,不误报)", () => {
    const dir = freshDir("garbage");
    writeFileSync(join(dir, "SingletonLock"), "not-a-pid");
    const r = probeSingletonLock(dir);
    expect(r.state).toBe("stale");
    expect(r.state === "stale" ? r.pid : "narrowed").toBeUndefined();
  });

  it("符号链接指向存活进程 → held(当前测试进程)", () => {
    const dir = freshDir("held");
    symlinkSync(`${hostname()}-${process.pid}`, join(dir, "SingletonLock"));
    expect(probeSingletonLock(dir)).toMatchObject({ state: "held", pid: process.pid });
  });

  it("Windows 风格纯数字 lockfile + 存活 pid → held", () => {
    const dir = freshDir("winfile");
    writeFileSync(join(dir, "lockfile"), String(process.pid));
    expect(probeSingletonLock(dir)).toMatchObject({ state: "held", pid: process.pid });
  });
});

describe("归属验证谓词", () => {
  it("ownsProfileDir:精确整 token 匹配", () => {
    const dir = "/tmp/profile-a";
    expect(ownsProfileDir(`chrome --user-data-dir=${dir} --x`, dir)).toBe(true);
    expect(ownsProfileDir(`chrome --user-data-dir=/tmp/other --x`, dir)).toBe(false);
    // 子串 ≠ 整 token:目录名互为前缀时不误判
    expect(ownsProfileDir(`chrome --user-data-dir=${dir}-suffix`, dir)).toBe(false);
    expect(ownsProfileDir(`chrome --flag --user-data-dir=${dir} --y`, dir)).toBe(true);
  });

  it("isChromiumFamilyCommand:全命令行匹配(含空格路径)", () => {
    expect(isChromiumFamilyCommand("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome --x")).toBe(true);
    expect(isChromiumFamilyCommand("/usr/bin/msedge --x")).toBe(true);
    expect(isChromiumFamilyCommand("/opt/chrome-for-testing/headless_shell --x")).toBe(true);
    expect(isChromiumFamilyCommand("/usr/bin/node script.js --x")).toBe(false);
  });
});

describe("reclaimStaleSingleton(注入式进程探测)", () => {
  it("无锁 → 直接放行,不触碰进程探测", async () => {
    const dir = freshDir("reclaim-nolock");
    const p = fakeProbe(verifiedCommand(dir));
    setSingletonProbe(p);
    await expect(reclaimStaleSingleton(dir, tinyOpts)).resolves.toMatchObject({ safe: true, action: "no-lock" });
    expect(p.signals).toEqual([]);
  });

  it("stale 锁(死进程)→ 放行(Chromium 自动接管)", async () => {
    const dir = freshDir("reclaim-stale");
    symlinkSync(`${hostname()}-999999999`, join(dir, "SingletonLock"));
    const p = fakeProbe(verifiedCommand(dir));
    setSingletonProbe(p);
    await expect(reclaimStaleSingleton(dir, tinyOpts)).resolves.toMatchObject({ safe: true, action: "stale-lock" });
    expect(p.signals).toEqual([]);
  });

  it("可验证残留 → TERM 后进程退出 → reclaimed-term(无 KILL)", async () => {
    const dir = freshDir("reclaim-term");
    symlinkSync(`${hostname()}-${process.pid}`, join(dir, "SingletonLock"));
    const p = fakeProbe(verifiedCommand(dir));
    setSingletonProbe(p);
    await expect(reclaimStaleSingleton(dir, tinyOpts)).resolves.toMatchObject({
      safe: true,
      action: "reclaimed-term",
      pid: process.pid,
    });
    expect(p.signals).toEqual(["SIGTERM"]);
  });

  it("TERM 不退出 → KILL 兜底 → reclaimed-kill", async () => {
    const dir = freshDir("reclaim-kill");
    symlinkSync(`${hostname()}-${process.pid}`, join(dir, "SingletonLock"));
    const p = fakeProbe(verifiedCommand(dir), { termDies: false, killDies: true });
    setSingletonProbe(p);
    await expect(reclaimStaleSingleton(dir, tinyOpts)).resolves.toMatchObject({ safe: true, action: "reclaimed-kill" });
    expect(p.signals).toEqual(["SIGTERM", "SIGKILL"]);
  });

  it("TERM+KILL 都不退出 → 结构化错误(回收超时,首行含 kill 命令)", async () => {
    const dir = freshDir("reclaim-timeout");
    symlinkSync(`${hostname()}-${process.pid}`, join(dir, "SingletonLock"));
    setSingletonProbe(fakeProbe(verifiedCommand(dir), { termDies: false, killDies: false }));
    const err = await reclaimStaleSingleton(dir, tinyOpts).then(
      () => null,
      (e) => e,
    );
    expect(err).toBeInstanceOf(Error);
    expect(err.code).toBe("singletonLockOccupied");
    expect(err.lockPid).toBe(process.pid);
    expect(err.reasonCode).toBe("reclaim-timeout");
    expect(err.message).toContain(`kill -TERM ${process.pid}`);
    expect(err.message).toContain(dir);
  });

  it("命令行不含本目录 token(模拟用户主力 Chrome)→ 绝不 kill,抛归属不明", async () => {
    const dir = freshDir("reclaim-mismatch");
    symlinkSync(`${hostname()}-${process.pid}`, join(dir, "SingletonLock"));
    const p = fakeProbe("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome --user-data-dir=/Users/x/Library/Chrome");
    setSingletonProbe(p);
    const err = await reclaimStaleSingleton(dir, tinyOpts).then(
      () => null,
      (e) => e,
    );
    expect(err).toBeInstanceOf(Error);
    expect(err.code).toBe("singletonLockOccupied");
    expect(err.reasonCode).toBe("owner-mismatch");
    expect(err.message).not.toContain("kill -TERM"); // 疑似用户浏览器:不给 kill 指令
    expect(p.signals).toEqual([]); // 安全线:未发任何信号
  });

  it("非 Chromium 家族命令行(如 node)→ 不 kill,抛归属不明", async () => {
    // 目录名刻意避开 chrom 字样:回收等待只看锁与进程,家族判定只看命令行
    const dir = freshDir("reclaim-notbrowser");
    symlinkSync(`${hostname()}-${process.pid}`, join(dir, "SingletonLock"));
    const p = fakeProbe(`/usr/local/bin/node server.js --user-data-dir=${dir}`);
    setSingletonProbe(p);
    const err = await reclaimStaleSingleton(dir, tinyOpts).then(
      () => null,
      (e) => e,
    );
    expect(err.code).toBe("singletonLockOccupied");
    expect(p.signals).toEqual([]);
  });

  it("命令行不可读(spawn 被拒)→ 不 kill,抛无法验证", async () => {
    const dir = freshDir("reclaim-unreadable");
    symlinkSync(`${hostname()}-${process.pid}`, join(dir, "SingletonLock"));
    const p = fakeProbe(null);
    setSingletonProbe(p);
    const err = await reclaimStaleSingleton(dir, tinyOpts).then(
      () => null,
      (e) => e,
    );
    expect(err.code).toBe("singletonLockOccupied");
    expect(err.reasonCode).toBe("unverifiable");
    expect(p.signals).toEqual([]);
  });

  it("win32 → 直接结构化错误(平台不支持,不读命令行不 kill)", async () => {
    const dir = freshDir("reclaim-win32");
    writeFileSync(join(dir, "lockfile"), String(process.pid));
    const p = fakeProbe(verifiedCommand(dir));
    setSingletonProbe(p);
    const err = await reclaimStaleSingleton(dir, { ...tinyOpts, platform: "win32" as NodeJS.Platform }).then(
      () => null,
      (e) => e,
    );
    expect(err.code).toBe("singletonLockOccupied");
    expect(err.reasonCode).toBe("unsupported-platform");
    expect(p.signals).toEqual([]);
  });
});

describe("孤儿判定(R1:只有游离进程才回收)", () => {
  /** 造一个「锁被存活进程持有 + 命令行归属正确」的场景,差异只在父进程。 */
  function heldByChromium(tag: string) {
    const dir = freshDir(tag);
    symlinkSync(`${hostname()}-${process.pid}`, join(dir, "SingletonLock"));
    return dir;
  }

  it("父进程是其他存活进程(另一 DSH/MCP 正在用)→ 绝不 kill,抛被占用", async () => {
    const dir = heldByChromium("orphan-owned");
    // 父进程用一个真实存活 PID(当前测试进程的父进程),保证 isAlive 为真
    const p = fakeProbe(verifiedCommand(dir), { ppid: 4242 });
    setSingletonProbe(p);
    const err = await reclaimStaleSingleton(dir, tinyOpts).then(
      () => null,
      (e) => e,
    );
    expect(err).toBeInstanceOf(Error);
    expect(err.code).toBe("singletonLockOccupied");
    expect(err.reasonCode).toBe("owned");
    expect(err.message).toContain("请勿 kill");
    expect(err.message).not.toContain("kill -TERM"); // 绝不把误杀指令交给 agent
    expect(p.signals).toEqual([]); // 安全线:一个信号都没发
  });

  it("父进程已消失(ppid=1,真孤儿)→ 正常回收", async () => {
    const dir = heldByChromium("orphan-real");
    const p = fakeProbe(verifiedCommand(dir), { ppid: 1 });
    setSingletonProbe(p);
    await expect(reclaimStaleSingleton(dir, tinyOpts)).resolves.toMatchObject({ action: "reclaimed-term" });
    expect(p.signals).toEqual(["SIGTERM"]);
  });

  it("父进程是已死进程(ppid 不存活)→ 按孤儿回收", async () => {
    const dir = heldByChromium("orphan-deadparent");
    const p = fakeProbe(verifiedCommand(dir), { ppid: 4243, deadPids: [4243] }); // 父进程已死
    setSingletonProbe(p);
    await expect(reclaimStaleSingleton(dir, tinyOpts)).resolves.toMatchObject({ action: "reclaimed-term" });
  });

  it("父进程是本进程(自身子浏览器)→ 可回收(launchProfile 已先关旧句柄)", async () => {
    const dir = heldByChromium("orphan-ownchild");
    const p = fakeProbe(verifiedCommand(dir), { ppid: process.pid });
    setSingletonProbe(p);
    await expect(reclaimStaleSingleton(dir, tinyOpts)).resolves.toMatchObject({ action: "reclaimed-term" });
  });

  it("父进程信息不可读 → 安全方向拒绝(抛无法判定)", async () => {
    const dir = heldByChromium("orphan-unknown");
    const p = fakeProbe(verifiedCommand(dir), { ppid: null });
    setSingletonProbe(p);
    const err = await reclaimStaleSingleton(dir, tinyOpts).then(
      () => null,
      (e) => e,
    );
    expect(err.code).toBe("singletonLockOccupied");
    expect(err.reasonCode).toBe("orphan-unknown");
    expect(p.signals).toEqual([]);
  });
});

describe("加固判据:跨主机锁 / PID 复用 / token 归一", () => {
  it("锁指向另一台主机(共享 HOME)→ 拒绝回收,不 kill", async () => {
    const dir = freshDir("xhost");
    symlinkSync(`other-host-${process.pid}`, join(dir, "SingletonLock"));
    const p = fakeProbe(verifiedCommand(dir));
    setSingletonProbe(p);
    const err = await reclaimStaleSingleton(dir, tinyOpts).then(
      () => null,
      (e) => e,
    );
    expect(err.reasonCode).toBe("cross-host");
    expect(p.signals).toEqual([]);
  });

  it("校验期间 PID 被复用(启动时刻变化)→ 放弃回收,不 kill", async () => {
    const dir = freshDir("pidreuse");
    symlinkSync(`${hostname()}-${process.pid}`, join(dir, "SingletonLock"));
    const p = fakeProbe(verifiedCommand(dir), { startTimes: ["T0", "T1"] });
    setSingletonProbe(p);
    const err = await reclaimStaleSingleton(dir, tinyOpts).then(
      () => null,
      (e) => e,
    );
    expect(err.reasonCode).toBe("pid-reused");
    expect(p.signals).toEqual([]);
  });

  it("启动时刻不可读 → 跳过复用复核但仍回收(不以不可读为由阻断)", async () => {
    const dir = freshDir("pidreuse-na");
    symlinkSync(`${hostname()}-${process.pid}`, join(dir, "SingletonLock"));
    const p = fakeProbe(verifiedCommand(dir), { startTimes: [null] });
    setSingletonProbe(p);
    await expect(reclaimStaleSingleton(dir, tinyOpts)).resolves.toMatchObject({ action: "reclaimed-term" });
  });

  it("token 归一:命令行带尾斜杠/相对段,仍认出是自己的孤儿", () => {
    expect(ownsProfileDir(`/bin/chrome --user-data-dir=${"/tmp/x/" }`, "/tmp/x")).toBe(true);
    expect(ownsProfileDir("/bin/chrome --user-data-dir=/tmp/a/../x", "/tmp/x")).toBe(true);
    expect(ownsProfileDir("/bin/chrome --user-data-dir=/tmp/xy", "/tmp/x")).toBe(false);
  });
});

describe("真实探针(defaultProbe,无注入)", () => {
  /** ps/proc 在沙箱里可能被拒:两条分支都断言,环境不同则断言不同的安全行为。 */
  it("读自身命令行:可读则含 node,不可读则回收路径安全降级为结构化错误", async () => {
    const dir = freshDir("real-probe");
    // 用当前进程做「持锁者」:命令行必然是 node,不属于 Chromium 家族
    symlinkSync(`${hostname()}-${process.pid}`, join(dir, "SingletonLock"));
    const err = await reclaimStaleSingleton(dir, tinyOpts).then(
      () => null,
      (e) => e,
    );
    // 无论 ps 是否可用,都不得 kill 自己:要么「归属不明」,要么「无法验证」
    expect(err).toBeInstanceOf(Error);
    expect(err.code).toBe("singletonLockOccupied");
    expect(["owner-mismatch", "unverifiable"]).toContain(err.reasonCode);
  });

  it("readParentPid(真实实现):对自身返回正数父 PID,或明确 null(ps 被沙箱拒绝)", async () => {
    const ppid = await readParentPid(process.pid);
    if (ppid === null) return; // 沙箱环境:安全降级路径已在上一例覆盖
    expect(ppid).toBeGreaterThan(0);
    expect(ppid).not.toBe(process.pid);
  });
});

describe("launchProfile 集成:持锁即抛,候选循环之前", () => {
  it("锁被不可验证进程持有 → 启动即抛 singletonLockOccupied", async () => {
    const dir = freshDir("launch-held");
    symlinkSync(`${hostname()}-${process.pid}`, join(dir, "SingletonLock"));
    setSingletonProbe(fakeProbe("/usr/bin/node decoy.js --user-data-dir=/elsewhere"));
    const err = await runInNs("sl-sess-11111111", () =>
      launchProfile("default", { headless: true, userDataDir: dir } as any).then(
        () => null,
        (e) => e,
      ),
    );
    expect(err).toBeInstanceOf(Error);
    expect(err.code).toBe("singletonLockOccupied");
    expect(err.lockPid).toBe(process.pid);
    expect(err.lockPath).toBe(join(dir, "SingletonLock"));
    expect(nsRegistryOf().has("sl-sess-11111111")).toBe(true);
  });

  it("启动窗口内被抢锁:候选全败(ProcessSingleton)且锁仍被持有 → 聚合错误升级为结构化错误", async () => {
    const dir = freshDir("launch-window");
    // 预检时无锁(reclaim no-lock 放行) → mock 候选抛 ProcessSingleton 并模拟抢锁 → 后置探活 held
    launchBehavior.throwMessage = "browserType.launchPersistentContext: Failed to create a ProcessSingleton for your profile directory.";
    launchBehavior.lockDir = dir;
    const err = await runInNs("sl-sess-22222222", () =>
      launchProfile("default", { headless: true, userDataDir: dir } as any).then(
        () => null,
        (e) => e,
      ),
    );
    expect(err).toBeInstanceOf(Error);
    expect(err.code).toBe("singletonLockOccupied");
    expect(err.lockPid).toBe(process.pid);
    expect(err.reasonCode).toBe("owned");
    expect(err.message).not.toContain("kill -TERM"); // 未验证归属/孤儿的场景不给 kill 指令
    expect(err.message).toContain(dir);
    // launchBehavior 在 afterEach 复位
  });

  it("候选全败但无锁 → 维持原聚合错误(非锁问题不误报)", async () => {
    const dir = freshDir("launch-aggregate");
    launchBehavior.throwMessage = "browserType.launchPersistentContext: Failed to create a ProcessSingleton for your profile directory.";
    launchBehavior.lockDir = null; // 不写锁
    const err = await runInNs("sl-sess-33333333", () =>
      launchProfile("default", { headless: true, userDataDir: dir } as any).then(
        () => null,
        (e) => e,
      ),
    );
    expect(err).toBeInstanceOf(Error);
    expect(err.code).toBeUndefined();
    expect(err.message).toContain("could not launch a Chromium-based browser");
    expect(err.message).toContain("ProcessSingleton"); // 首因不被吞
  });
});

// ---------------------------------------------------------------------------
// 跨进程空闲接管(占用账本,session/lease.ts):锁被存活非孤儿进程持有(owned)
// 时,若占用账本证明对方会话已空闲 ≥ 宽限,放行 TERM→KILL 回收 —— 政策与进程内
// 「空闲占用方驱逐」对称。账本缺失/新鲜/pid 不符/非本机一律维持 owned(安全方向)。
// ---------------------------------------------------------------------------
describe("跨进程空闲接管(占用账本)", () => {
  const takeoverOpts = { ...tinyOpts, idleGraceMs: 60_000 };
  /** 锁与账本共同指向的「Chromium 子进程」pid:生产中 ≠ 写账本的宿主 pid,且必须
   * 真实存活(probeSingletonLock 走真实 kill(pid,0) 探活,合成 pid 会被判 stale)。 */
  let holderPid = 0;
  let dummy: ReturnType<typeof import("node:child_process").spawn> | null = null;

  beforeEach(() => {
    if (process.ppid && process.ppid !== process.pid) {
      holderPid = process.ppid; // 常规进程池:宿主父进程存活且 ≠ 本 pid
    } else {
      // worker 线程池下 ppid === pid:起一个哑进程兜底
      dummy = spawn(process.execPath, ["-e", "setInterval(() => {}, 1e6)"], { stdio: "ignore" });
      holderPid = dummy.pid!;
    }
  });

  afterEach(() => {
    dummy?.kill();
    dummy = null;
  });

  /** 写一份指向 lockPid 的占用账本;touchedAt 相对 now 的偏移可控制空闲度。 */
  function writeLease(dir: string, lockPid: number, touchedAtOffsetMs: number, host = hostname()): void {
    writeFileSync(
      join(dir, "dsh-browser-lease.json"),
      JSON.stringify({
        v: 1,
        pid: lockPid,
        host,
        nsKey: "other-sess-0001",
        profile: "default",
        startedAt: Date.now() - 3_600_000,
        touchedAt: Date.now() + touchedAtOffsetMs,
      }),
      "utf8",
    );
  }

  /** 锁 + 存活非孤儿 + 归属验证全通过的标准场景(账本是唯一的变量)。 */
  function heldByLiveSession(tag: string) {
    const dir = freshDir(tag);
    symlinkSync(`${hostname()}-${holderPid}`, join(dir, "SingletonLock"));
    const p = fakeProbe(verifiedCommand(dir), { ppid: holderPid + 1 }); // 父进程存活 → owned
    setSingletonProbe(p);
    return { dir, p };
  }

  it("账本证明对方会话已空闲 ≥ 宽限 → 放行回收(此前只能 owned 报错)", async () => {
    const { dir, p } = heldByLiveSession("lease-takeover");
    writeLease(dir, holderPid, -10 * 60_000); // 最后活跃 10 分钟前
    await expect(reclaimStaleSingleton(dir, takeoverOpts)).resolves.toMatchObject({ action: "reclaimed-term" });
    expect(p.signals).toEqual(["SIGTERM"]);
  });

  it("账本新鲜(对方仍在活跃使用)→ 维持 owned 报错,不 kill", async () => {
    const { dir, p } = heldByLiveSession("lease-fresh");
    writeLease(dir, holderPid, -30_000); // 最后活跃 30s 前
    const err = await reclaimStaleSingleton(dir, takeoverOpts).then(
      () => null,
      (e) => e,
    );
    expect(err.reasonCode).toBe("owned");
    expect(err.message).toContain("请勿 kill");
    expect(p.signals).toEqual([]);
  });

  it("无账本(旧版本持有方/外来进程)→ 维持 owned 报错(向后兼容)", async () => {
    const { dir, p } = heldByLiveSession("lease-none");
    const err = await reclaimStaleSingleton(dir, takeoverOpts).then(
      () => null,
      (e) => e,
    );
    expect(err.reasonCode).toBe("owned");
    expect(p.signals).toEqual([]);
  });

  it("账本 pid 与锁 pid 不一致 → 不信任账本,维持 owned", async () => {
    const { dir, p } = heldByLiveSession("lease-pid");
    writeLease(dir, 9999, -10 * 60_000); // 旧一轮持有的残留账本
    const err = await reclaimStaleSingleton(dir, takeoverOpts).then(
      () => null,
      (e) => e,
    );
    expect(err.reasonCode).toBe("owned");
    expect(p.signals).toEqual([]);
  });

  it("账本来自其他主机(共享 HOME)→ 不信任账本,维持 owned", async () => {
    const { dir, p } = heldByLiveSession("lease-host");
    writeLease(dir, holderPid, -10 * 60_000, "other-machine");
    const err = await reclaimStaleSingleton(dir, takeoverOpts).then(
      () => null,
      (e) => e,
    );
    expect(err.reasonCode).toBe("owned");
    expect(p.signals).toEqual([]);
  });

  it("账本损坏(半截 JSON)→ 按无账本处理,维持 owned(安全方向)", async () => {
    const { dir, p } = heldByLiveSession("lease-corrupt");
    writeFileSync(join(dir, "dsh-browser-lease.json"), '{"v":1,"pid":4242,"h', "utf8");
    const err = await reclaimStaleSingleton(dir, takeoverOpts).then(
      () => null,
      (e) => e,
    );
    expect(err.reasonCode).toBe("owned");
    expect(p.signals).toEqual([]);
  });

  it("TERM 超时 → KILL 兜底(接管路径同样成立)", async () => {
    const dir = freshDir("lease-takeover-kill");
    symlinkSync(`${hostname()}-${holderPid}`, join(dir, "SingletonLock"));
    const p = fakeProbe(verifiedCommand(dir), { ppid: holderPid + 1, termDies: false }); // 父存活 + TERM 不退
    setSingletonProbe(p);
    writeLease(dir, holderPid, -10 * 60_000);
    await expect(reclaimStaleSingleton(dir, takeoverOpts)).resolves.toMatchObject({ action: "reclaimed-kill" });
    expect(p.signals).toEqual(["SIGTERM", "SIGKILL"]);
  });
});
