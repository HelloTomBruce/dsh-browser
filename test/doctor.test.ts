// browser_doctor 纯逻辑单元测试:可执行文件检查、目录可写性检查、
// doctorTool 输出结构(summary 统计 / 失败项带 advice / 探针注入)。
import { describe, it, expect, beforeEach } from "vitest";
import { mkdtempSync, rmSync, chmodSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir, hostname } from "node:os";
import { join } from "node:path";
import { afterEach } from "vitest";
import { doctorTool, checkExecutable, checkWritableDir, checkSingletonLock, checkAutoProfiles, setDoctorProbe } from "../src/browser/tools.js";
import { getProfileState, setPendingLoginWait } from "../src/browser/session.js";
import { SHARED_NS, nsOf, nsRegistryOf, runInNs, userDataDirOwnersOf } from "../src/browser/session/namespace.js";
import type { BrowserConfig } from "../src/browser/types.js";

const CONFIG: BrowserConfig = { channel: "auto", headless: true, timeoutMs: 5000 };

let tmp: string;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "doctor-"));
  return () => rmSync(tmp, { recursive: true, force: true });
});

describe("checkWritableDir", () => {
  it("可写目录通过(自动创建)", () => {
    const dir = join(tmp, "a/b/c");
    expect(checkWritableDir(dir)).toEqual({ ok: true, detail: dir });
  });

  it("不可写目录失败并带原因", () => {
    const dir = join(tmp, "ro");
    mkdirSync(dir);
    chmodSync(dir, 0o500);
    const r = checkWritableDir(join(dir, "sub"));
    expect(r.ok).toBe(false);
    expect(r.detail).toContain("ro");
    chmodSync(dir, 0o700); // 恢复以便清理
  });
});

describe("checkExecutable", () => {
  it("存在的可执行文件通过", () => {
    const f = join(tmp, "bin");
    writeFileSync(f, "#!/bin/sh\n", { mode: 0o755 });
    const r = checkExecutable(f);
    expect(r.ok).toBe(true);
  });

  it("不存在的路径失败并给修复建议", () => {
    const r = checkExecutable(join(tmp, "nope"));
    expect(r.ok).toBe(false);
    expect(r.detail).toContain("不存在");
    expect(r.advice).toContain("executablePath");
  });

  it("目录而非文件失败", () => {
    const r = checkExecutable(tmp);
    expect(r.ok).toBe(false);
  });
});

describe("checkSingletonLock", () => {
  it("无锁通过", () => {
    const dir = join(tmp, "profile-empty");
    mkdirSync(dir);
    const r = checkSingletonLock(dir);
    expect(r.ok).toBe(true);
    expect(r.detail).toContain("无 Singleton 锁");
  });

  it("stale lock(持有进程已死)通过并注明自动接管", () => {
    const dir = join(tmp, "profile-stale");
    mkdirSync(dir);
    symlinkSync(`${hostname()}-999999999`, join(dir, "SingletonLock"));
    const r = checkSingletonLock(dir);
    expect(r.ok).toBe(true);
    expect(r.detail).toContain("stale lock");
    expect(r.detail).toContain("999999999");
  });

  it("锁被存活进程占用(当前测试进程)失败并带 kill 建议", () => {
    const dir = join(tmp, "profile-live");
    mkdirSync(dir);
    symlinkSync(`${hostname()}-${process.pid}`, join(dir, "SingletonLock"));
    const r = checkSingletonLock(dir);
    expect(r.ok).toBe(false);
    expect(r.detail).toContain(String(process.pid));
    expect(r.advice).toContain(`kill -TERM ${process.pid}`);
  });

  it("目标无法解析按 stale lock 处理(不误报)", () => {
    const dir = join(tmp, "profile-garbage");
    mkdirSync(dir);
    writeFileSync(join(dir, "SingletonLock"), "not-a-pid");
    expect(checkSingletonLock(dir).ok).toBe(true);
  });

  it("Windows 风格纯数字 lockfile 被存活进程占用也失败", () => {
    const dir = join(tmp, "profile-win");
    mkdirSync(dir);
    writeFileSync(join(dir, "lockfile"), String(process.pid));
    const r = checkSingletonLock(dir);
    expect(r.ok).toBe(false);
  });
});

describe("checkAutoProfiles(路线 B2 目录清单)", () => {
  it("根目录不存在 → 信息性通过", () => {
    const r = checkAutoProfiles(join(tmp, "no-auto-root"));
    expect(r.ok).toBe(true);
    expect(r.detail).toContain("无 auto 会话目录");
  });

  it("目录清单 + 占用状态标注", () => {
    const root = join(tmp, "auto");
    mkdirSync(join(root, "aaaaaaaa"), { recursive: true });
    mkdirSync(join(root, "bbbbbbbb"), { recursive: true });
    userDataDirOwnersOf().set(join(root, "aaaaaaaa"), "oc-sess-aaaaaaaa");
    const r = checkAutoProfiles(root);
    expect(r.ok).toBe(true);
    expect(r.detail).toContain("2 个 auto 会话目录");
    expect(r.detail).toContain("aaaaaaaa(占用中:会话 oc-sess-)"); // shortNs 8 位展示
    expect(r.detail).toContain("bbbbbbbb(空闲)");
    userDataDirOwnersOf().delete(join(root, "aaaaaaaa"));
  });
});

describe("doctorTool", () => {
  // 测试隔离:当前会话生效目录用例会创建命名空间(如 doctor-cur-ns),防止泄漏进
  // 后续用例的 namespaces 区块 / 共享目录预警视图
  afterEach(() => {
    for (const key of [...nsRegistryOf().keys()]) {
      if (key !== SHARED_NS) nsRegistryOf().delete(key);
    }
  });

  it("全绿时 summary.ok=true,checks 覆盖关键项", async () => {
    const r = await doctorTool({ ...CONFIG, workspaceDir: tmp, executablePath: process.execPath }, {});
    const names = (r.checks as any[]).map((c) => c.name);
    expect(names).toEqual(
      expect.arrayContaining(["executable", "userDataDir", "workspaceDir", "screenshotDir", "downloadDir", "baselineDir", "session", "panel"]),
    );
    expect(r.summary.failed).toBe(0);
    expect(r.summary.ok).toBe(true);
    expect(r.summary.passed).toBe(r.checks.length);
  });

  it("executablePath 配错时该项失败且带建议", async () => {
    const r = await doctorTool({ ...CONFIG, workspaceDir: tmp, executablePath: join(tmp, "nope") }, {});
    const bad = (r.checks as any[]).find((c) => c.name === "executable");
    expect(bad.ok).toBe(false);
    expect(bad.advice).toBeDefined();
    expect(r.summary.failed).toBe(1);
    expect(r.summary.ok).toBe(false);
  });

  it("工作区基准目录来源标注 config.workspaceDir", async () => {
    const r = await doctorTool({ ...CONFIG, workspaceDir: tmp }, {});
    const ws = (r.checks as any[]).find((c) => c.name === "workspaceDir");
    expect(ws.detail).toContain("config.workspaceDir");
  });

  it("userDataDir 被存活 Singleton 锁占用:singleton-lock 失败且 summary 转红", async () => {
    const dir = join(tmp, "profile-live");
    mkdirSync(dir);
    symlinkSync(`${hostname()}-${process.pid}`, join(dir, "SingletonLock"));
    const r = await doctorTool({ ...CONFIG, workspaceDir: tmp, userDataDir: dir, executablePath: process.execPath }, {});
    const lock = (r.checks as any[]).find((c) => c.name === "singleton-lock");
    expect(lock.ok).toBe(false);
    expect(lock.advice).toBeDefined();
    expect(r.summary.failed).toBe(1);
    expect(r.summary.ok).toBe(false);
  });

  it("held 锁 + pid 一致的合法账本 → singleton-lock detail 渲染占用账本与会话短 id", async () => {
    const dir = join(tmp, "profile-lease");
    mkdirSync(dir);
    symlinkSync(`${hostname()}-${process.pid}`, join(dir, "SingletonLock"));
    writeFileSync(
      join(dir, "dsh-browser-lease.json"),
      JSON.stringify({
        v: 1,
        pid: process.pid,
        host: hostname(),
        nsKey: "other-sess-0042",
        profile: "default",
        startedAt: Date.now() - 3_600_000,
        touchedAt: Date.now() - 600_000, // 空闲 10min ≥ 宽限
      }),
      "utf8",
    );
    const r = await doctorTool({ ...CONFIG, workspaceDir: tmp, userDataDir: dir, executablePath: process.execPath }, {});
    const lock = (r.checks as any[]).find((c) => c.name === "singleton-lock");
    expect(lock.ok).toBe(false);
    expect(lock.detail).toContain("占用账本");
    expect(lock.detail).toContain("other-se"); // nsKey 前 8 位
    expect(lock.detail).toContain("已超空闲宽限");
  });

  it("账本 pid 与锁不一致 → 标注残留账本,不做接管承诺", async () => {
    const dir = join(tmp, "profile-lease-stale");
    mkdirSync(dir);
    symlinkSync(`${hostname()}-${process.pid}`, join(dir, "SingletonLock"));
    writeFileSync(
      join(dir, "dsh-browser-lease.json"),
      JSON.stringify({
        v: 1,
        pid: process.pid + 1, // 与锁不一致:上一轮持有的残留
        host: hostname(),
        nsKey: "old-sess-00001",
        profile: "default",
        startedAt: 1,
        touchedAt: Date.now() - 600_000,
      }),
      "utf8",
    );
    const r = await doctorTool({ ...CONFIG, workspaceDir: tmp, userDataDir: dir, executablePath: process.execPath }, {});
    const lock = (r.checks as any[]).find((c) => c.name === "singleton-lock");
    expect(lock.detail).toContain("不一致");
    expect(lock.detail).not.toContain("将自动接管");
  });

  it("畸形账本(nsKey 非字符串)→ doctor 不崩,按无账本渲染(R1 回归)", async () => {
    const dir = join(tmp, "profile-lease-bad");
    mkdirSync(dir);
    symlinkSync(`${hostname()}-${process.pid}`, join(dir, "SingletonLock"));
    writeFileSync(
      join(dir, "dsh-browser-lease.json"),
      JSON.stringify({ v: 1, pid: process.pid, host: hostname(), nsKey: 42, profile: "default", startedAt: 1, touchedAt: Date.now() }),
      "utf8",
    );
    const r = await doctorTool({ ...CONFIG, workspaceDir: tmp, userDataDir: dir, executablePath: process.execPath }, {});
    const lock = (r.checks as any[]).find((c) => c.name === "singleton-lock");
    expect(lock.ok).toBe(false); // 锁占用仍如实报告
    expect(lock.detail).not.toContain("占用账本"); // 账本畸形 → 按无账本降级
    expect(r.summary.failed).toBe(1); // doctor 整体正常完成,只有锁一项失败
  });

  it("defaultProfile/profiles 的解析目录逐个锁探活:派生/显式目录上的占用不再漏报", async () => {
    const zcodeDir = join(tmp, "zcode");
    mkdirSync(zcodeDir);
    symlinkSync(`${hostname()}-${process.pid}`, join(zcodeDir, "SingletonLock")); // 锁被存活进程持有
    const r = await doctorTool(
      {
        ...CONFIG,
        workspaceDir: tmp,
        executablePath: process.execPath,
        profiles: { zcode: { userDataDir: zcodeDir } },
      },
      {},
    );
    const lock = (r.checks as any[]).find((c) => c.name === "profile-lock(zcode)");
    expect(lock).toBeDefined();
    expect(lock.ok).toBe(false); // 真实案例回归:doctor 曾全绿,但启动用的目录锁被占
    expect(lock.detail).toContain(zcodeDir);
    expect(lock.advice).toBeDefined();
    expect(r.summary.ok).toBe(false);
  });

  it("全局目录与 profile 解析目录相同 → 只出一份 singleton-lock,不重复检查", async () => {
    const dir = join(tmp, "same");
    const r = await doctorTool(
      { ...CONFIG, workspaceDir: tmp, userDataDir: dir, executablePath: process.execPath, profiles: { p1: { userDataDir: dir } } },
      {},
    );
    const names = (r.checks as any[]).map((c) => c.name);
    expect(names.filter((n) => n === "singleton-lock").length).toBe(1);
    expect(names.filter((n) => n.startsWith("profile-lock")).length).toBe(0);
  });

  it("当前会话生效的 profile 目录被标注(当前会话生效目录)", async () => {
    const workDir = join(tmp, "work");
    mkdirSync(workDir);
    const r = await runInNs("doctor-cur-ns", async () => {
      nsOf("doctor-cur-ns").currentProfile = "work";
      return doctorTool(
        {
          ...CONFIG,
          workspaceDir: tmp,
          executablePath: process.execPath,
          userDataDir: join(tmp, "global"),
          profiles: { work: { userDataDir: workDir } },
        },
        {},
      );
    });
    const lock = (r.checks as any[]).find((c) => c.name === "profile-lock(work)");
    expect(lock).toBeDefined();
    expect(lock.detail).toContain("(当前会话生效目录)");
  });

  it("面板探针:注入后可达通过 / 失败报错", async () => {
    setDoctorProbe(async () => ({ ok: true, detail: "面板 API 可达" }));
    const ok = await doctorTool({ ...CONFIG, workspaceDir: tmp }, {});
    expect((ok.checks as any[]).find((c) => c.name === "panel").ok).toBe(true);

    setDoctorProbe(async () => ({ ok: false, detail: "超时", advice: "检查端口" }));
    const bad = await doctorTool({ ...CONFIG, workspaceDir: tmp }, {});
    const panel = (bad.checks as any[]).find((c) => c.name === "panel");
    expect(panel.ok).toBe(false);
    expect(panel.advice).toBe("检查端口");
    setDoctorProbe(null); // 还原,避免影响其他测试
  });
});

describe("doctorTool namespaces 区块(P2 可观测,设计文档 6.7)", () => {
  // 测试隔离:摘除非 shared 的测试命名空间,清掉挂起
  afterEach(() => {
    for (const key of [...nsRegistryOf().keys()]) {
      if (key !== SHARED_NS) nsRegistryOf().delete(key);
    }
    const shared = nsOf(SHARED_NS);
    shared.collaboration.pendingLoginWait = null;
    shared.collaboration.pendingConfirm = null;
    shared.collaboration.pendingPick = null;
    shared.collaboration.pauseState = null;
  });

  it("每 ns 输出短 id / currentProfile / 标签数 / idle / channel / 挂起", async () => {
    runInNs("doctor-aaaa1111", () => {
      const st = getProfileState("default");
      st.browser = { close: async () => {} } as any;
      st.channel = "chrome";
      st.pages.set(0, { url: () => "https://a.example/", isClosed: () => false } as any);
      st.activeId = 0;
      setPendingLoginWait({ id: "lw-doc", instruction: "x", startedAt: Date.now() });
    });
    nsOf("doctor-aaaa1111").lastTouchAt = Date.now() - 120_000;
    // 注:挂起开始时间参与 idle 口径(max(lastTouchAt, 挂起开始)),
    // 刚发起的挂起会把 idle 拉回 ~0 —— 下方断言 idleMs 远小于 lastTouch 差值。
    runInNs("doctor-bbbb2222", () => {
      getProfileState("default"); // 空壳 ns(无浏览器)
    });

    const r = await doctorTool({ ...CONFIG, workspaceDir: tmp }, {});
    const list = (r as any).namespaces as Array<Record<string, unknown>>;
    const a = list.find((n) => n.short === "doctor-a");
    const b = list.find((n) => n.short === "doctor-b");
    expect(a).toBeDefined();
    expect(b).toBeDefined();
    if (a === undefined || b === undefined) throw new Error("namespaces 缺少测试会话条目");
    expect(a.currentProfile).toBe("default");
    expect(a.tabs).toBe(1);
    expect(a.channel).toBe("chrome");
    expect(a.pending).toBe("登录等待");
    expect(Number(a.idleMs)).toBeLessThan(120_000); // 挂起参与 idle 口径:刚发起即归零
    expect(b.tabs).toBe(0);
    expect(b.channel).toBe("");
    expect(b.pending).toBe("");

    // checks 带 namespacess 汇总行,detail 含双方短 id 与挂起标注
    const check = (r.checks as any[]).find((c) => c.name === "namespaces");
    expect(check.ok).toBe(true);
    expect(check.detail).toContain("doctor-a");
    expect(check.detail).toContain("doctor-b");
    expect(check.detail).toContain("登录等待挂起");
    // 空壳 ns 无 channel,活跃 ns 标注 channel —— doctor 能回答「几个会话占着浏览器」
  });

  it("无会话占用时仅列出 shared 空壳,checks 恒 ok", async () => {
    // doctorTool 的 session 检查会物化 shared 桶的 profile 状态:即使无人用浏览器,
    // namespaces 也如实列出空壳(0 标签 / 无 channel / 无挂起),恒 informational。
    const r = await doctorTool({ ...CONFIG, workspaceDir: tmp }, {});
    const list = (r as any).namespaces as Array<Record<string, unknown>>;
    expect(list.every((n) => n.tabs === 0 && n.pending === "")).toBe(true);
    const check = (r.checks as any[]).find((c) => c.name === "namespaces");
    expect(check.ok).toBe(true);
    expect(check.detail).toContain("shared");
  });

  it("≥2 个会话共享同一 userDataDir → profile-sharing 预警(信息性,含两条路线出路)", async () => {
    const cfg = { ...CONFIG, workspaceDir: tmp, userDataDir: tmp };
    runInNs("doctor-cccc3333", () => {
      getProfileState("default");
    });
    runInNs("doctor-dddd4444", () => {
      getProfileState("default");
    });
    const r = await doctorTool(cfg, {});
    const warn = (r.checks as any[]).find((c) => c.name === "profile-sharing");
    expect(warn).toBeDefined();
    expect(warn.ok).toBe(true); // 信息性:不进失败统计
    expect(warn.detail).toContain(`共享 userDataDir ${tmp}`);
    expect(warn.detail).toContain("autoProfile");
    expect(warn.detail).toContain("DSH_BROWSER_DEFAULT_PROFILE");
  });

  it("异名 profile 但显式配同一目录 → 仍然预警(按解析目录聚合,不比名字)", async () => {
    const cfg = {
      ...CONFIG,
      workspaceDir: tmp,
      userDataDir: tmp,
      profiles: { work: { userDataDir: tmp }, personal: { userDataDir: tmp } },
    };
    runInNs("doctor-gggg7777", () => {
      nsOf().currentProfile = "work";
      getProfileState("work");
    });
    runInNs("doctor-hhhh8888", () => {
      nsOf().currentProfile = "personal";
      getProfileState("personal");
    });
    const r = await doctorTool(cfg as any, {});
    expect((r.checks as any[]).find((c) => c.name === "profile-sharing")).toBeDefined();
  });

  it("各会话 profile 解析到不同目录 → 不出共享预警", async () => {
    const cfg = { ...CONFIG, workspaceDir: tmp, userDataDir: tmp };
    runInNs("doctor-eeee5555", () => {
      nsOf().currentProfile = "work";
      getProfileState("work");
    });
    runInNs("doctor-ffff6666", () => {
      nsOf().currentProfile = "personal";
      getProfileState("personal");
    });
    const r = await doctorTool(cfg, {});
    expect((r.checks as any[]).find((c) => c.name === "profile-sharing")).toBeUndefined();
  });
});
