// browser_doctor 纯逻辑单元测试:可执行文件检查、目录可写性检查、
// doctorTool 输出结构(summary 统计 / 失败项带 advice / 探针注入)。
import { describe, it, expect, beforeEach } from "vitest";
import { mkdtempSync, rmSync, chmodSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir, hostname } from "node:os";
import { join } from "node:path";
import { doctorTool, checkExecutable, checkWritableDir, checkSingletonLock, setDoctorProbe } from "../src/browser/tools.js";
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

describe("doctorTool", () => {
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
