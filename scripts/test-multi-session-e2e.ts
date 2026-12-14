// scripts/test-multi-session-e2e.ts
// 多会话跨进程隔离 e2e:spawn 两个 lib/mcp.js(各自独立 stdio 进程 = 两个会话),
// 共享同一持久化 userDataDir,验证多会话隔离的核心承诺:
//   1. 会话 A 先启动并持有共享目录(lease 账本落盘);
//   2. 会话 B 并发启动同一目录 → 结构化错误(singletonLockOccupied,
//      「被其他存活进程使用中」—— 绝不盲杀 A 的浏览器);
//   3. B 的失败不影响 A:A 的浏览器照常可用(browser_status open=true);
//   4. A browser_close 释放目录后,B 重试启动成功(锁随浏览器关闭释放);
//   5. 双进程 SIGTERM 干净退出。
// 自包含:不需要 DSH 宿主与外部服务;测试页用 file:// 静态页。
// 前置:pnpm build(直接驱动 bin 产物)。
//
// 注:跨进程「空闲接管」路径(lease touchedAt 空闲 ≥ 5min 宽限后 TERM→KILL)
// 需要真实等待宽限期,e2e 不覆盖 —— 该路径由 test/lease.test.ts + 
// test/singleton-lock.test.ts 注入小宽限值覆盖(80 用例)。
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { performance } from "node:perf_hooks";
import { LEASE_FILENAME } from "../src/browser/session/lease.js";

const repoRoot = resolve(fileURLToPath(import.meta.url), "../..");
const MCP_ENTRY = join(repoRoot, "lib", "mcp.js");
const TARGET_PAGE_URL = `file://${join(repoRoot, "playground", "shadow-dom.html")}`;

/** 极简 MCP stdio 客户端(与 test-mcp-e2e.ts 同款;换行分隔 JSON-RPC)。 */
class McpStdioClient {
  private nextId = 1;
  private buffer = "";
  private readonly pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
  private readonly stderrChunks: string[] = [];
  readonly proc: ChildProcess;
  exitCode: number | null = null;

  constructor(env: NodeJS.ProcessEnv) {
    this.proc = spawn(process.execPath, [MCP_ENTRY], {
      cwd: repoRoot,
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.proc.stdout!.setEncoding("utf8");
    this.proc.stdout!.on("data", (chunk: string) => this.onStdout(chunk));
    this.proc.stderr!.setEncoding("utf8");
    this.proc.stderr!.on("data", (chunk: string) => this.stderrChunks.push(chunk));
    this.proc.on("exit", (code) => {
      this.exitCode = code;
      for (const { reject } of this.pending.values()) reject(new Error("MCP server 进程提前退出"));
      this.pending.clear();
    });
  }

  get stderrText(): string {
    return this.stderrChunks.join("");
  }

  private onStdout(chunk: string): void {
    this.buffer += chunk;
    let idx: number;
    while ((idx = this.buffer.indexOf("\n")) >= 0) {
      const line = this.buffer.slice(0, idx).trim();
      this.buffer = this.buffer.slice(idx + 1);
      if (line.length === 0) continue;
      const msg = JSON.parse(line) as { id?: number; result?: unknown; error?: { message: string } };
      if (msg.id !== undefined && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id)!;
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message));
        else resolve(msg.result);
      }
    }
  }

  request(method: string, params: unknown, timeoutMs = 90_000): Promise<any> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method} 请求超时(${timeoutMs}ms)`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      this.proc.stdin!.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  }

  notify(method: string): void {
    this.proc.stdin!.write(`${JSON.stringify({ jsonrpc: "2.0", method })}\n`);
  }

  async waitForExit(timeoutMs = 15_000): Promise<number | null> {
    if (this.exitCode !== null) return this.exitCode;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("等待进程退出超时")), timeoutMs);
      this.proc.once("exit", (code) => {
        clearTimeout(timer);
        this.exitCode = code;
        resolve(code);
      });
    });
  }
}

async function runStep(name: string, fn: () => Promise<string>): Promise<void> {
  const t0 = performance.now();
  try {
    const detail = await fn();
    console.log(`  ✅ [PASS] ${name} (${(performance.now() - t0).toFixed(1)}ms)`);
    console.log(`     ↳ ${detail}`);
  } catch (err: any) {
    console.log(`  ❌ [FAIL] ${name} (${(performance.now() - t0).toFixed(1)}ms)`);
    console.log(`     ↳ 错误: ${err.message}`);
    throw err;
  }
}

/** tool 调用并断言成功,返回文本结果。 */
async function callOk(client: McpStdioClient, name: string, args: Record<string, unknown>): Promise<string> {
  const result = await client.request("tools/call", { name, arguments: args });
  if (result.isError) throw new Error(`${name} 失败: ${result.content?.[0]?.text ?? "(无错误文本)"}`);
  return result.content?.[0]?.text ?? "";
}

/** tool 调用并断言返回 isError,返回错误文本(MCP 通道的工具级失败,非 JSON-RPC error)。 */
async function callErr(client: McpStdioClient, name: string, args: Record<string, unknown>): Promise<string> {
  const result = await client.request("tools/call", { name, arguments: args });
  if (!result.isError) throw new Error(`${name} 应当失败却成功了: ${(result.content?.[0]?.text ?? "").slice(0, 120)}`);
  return result.content?.[0]?.text ?? "";
}

async function main() {
  if (!existsSync(MCP_ENTRY)) {
    throw new Error("lib/mcp.js 不存在——先跑 pnpm build(本测试直接驱动构建产物)");
  }
  const isHeadless = process.env.HEADLESS !== "false"; // 默认无头,HEADLESS=false 弹窗观察
  const dshHomeA = mkdtempSync(join(tmpdir(), "dsh-multi-a-"));
  const dshHomeB = mkdtempSync(join(tmpdir(), "dsh-multi-b-"));
  // 共享持久化目录:两个会话的 default profile 指向同一 userDataDir(冲突源)
  const sharedDir = mkdtempSync(join(tmpdir(), "dsh-multi-shared-"));
  const baseEnv = {
    ...process.env,
    HEADLESS: isHeadless ? "true" : "false",
    DSH_BROWSER_USER_DATA_DIR: sharedDir, // configFromEnv: DSH_BROWSER_USER_DATA_DIR → userDataDir
    DSH_BROWSER_HEADLESS: isHeadless ? "true" : "false",
  };
  const clientA = new McpStdioClient({ ...baseEnv, DSH_HOME: dshHomeA });
  const clientB = new McpStdioClient({ ...baseEnv, DSH_HOME: dshHomeB });
  console.log("======================================================================");
  console.log(`🚀 多会话跨进程隔离 e2e (Headless: ${isHeadless})`);
  console.log(`🔌 会话 A: node lib/mcp.js (DSH_HOME=${dshHomeA})`);
  console.log(`🔌 会话 B: node lib/mcp.js (DSH_HOME=${dshHomeB})`);
  console.log(`📁 共享 userDataDir: ${sharedDir}`);
  console.log("======================================================================\n");

  try {
    await runStep("A/B initialize 握手(两个独立 stdio 进程)", async () => {
      const [ra, rb] = await Promise.all([
        clientA.request("initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "multi-a", version: "0.0.0" } }),
        clientB.request("initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "multi-b", version: "0.0.0" } }),
      ]);
      clientA.notify("notifications/initialized");
      clientB.notify("notifications/initialized");
      if (!ra.serverInfo?.name || !rb.serverInfo?.name) throw new Error("握手响应缺 serverInfo");
      return `A=${ra.serverInfo.name}@${ra.serverInfo.version} · B=${rb.serverInfo.name}@${rb.serverInfo.version}`;
    });

    await runStep("A browser_open 持有共享目录(lease 账本落盘)", async () => {
      const text = await callOk(clientA, "browser_open", { url: TARGET_PAGE_URL });
      if (!/shadow-dom\.html/.test(text)) throw new Error(`A 打开返回未含目标 URL: ${text.slice(0, 120)}`);
      const leasePath = join(sharedDir, LEASE_FILENAME);
      if (!existsSync(leasePath)) throw new Error(`lease 账本未落盘: ${leasePath}`);
      const lease = JSON.parse(readFileSync(leasePath, "utf8"));
      if (!lease.pid || !lease.touchedAt) throw new Error(`lease 内容不完整: ${JSON.stringify(lease)}`);
      return `A 已持有目录,lease={pid:${lease.pid}, nsKey:${lease.nsKey}}`;
    });

    await runStep("B 并发启动同一目录 → 结构化冲突错误(绝不盲杀 A)", async () => {
      const errText = await callErr(clientB, "browser_open", { url: TARGET_PAGE_URL });
      if (!errText.includes("SingletonLock")) throw new Error(`错误未含 SingletonLock 结论: ${errText.slice(0, 160)}`);
      if (!errText.includes("无法安全回收")) throw new Error(`错误非结构化回收拒绝: ${errText.slice(0, 160)}`);
      if (!errText.includes("非游离残留") && !errText.includes("存活进程")) {
        throw new Error(`错误原因非「占用方存活」: ${errText.slice(0, 160)}`);
      }
      return `B 被拒: ${errText.replace(/\s+/g, " ").slice(0, 110)}…`;
    });

    await runStep("B 的失败不影响 A:browser_status open=true(浏览器未被波及)", async () => {
      const result = await clientA.request("tools/call", { name: "browser_status", arguments: {} });
      if (result.isError) throw new Error("A 的 browser_status 失败");
      if (result.structuredContent?.open !== true) throw new Error(`A 被误伤: open=${result.structuredContent?.open}`);
      return `A 完好: open=true, tabs=${result.structuredContent.tabs ?? "?"}`;
    });

    await runStep("A browser_close 释放共享目录(锁 + lease 注销)", async () => {
      await callOk(clientA, "browser_close", {});
      const leasePath = join(sharedDir, LEASE_FILENAME);
      if (existsSync(leasePath)) throw new Error("A 关闭后 lease 账本残留(应注销)");
      return "A 已释放目录,lease 账本已注销";
    });

    await runStep("B 重试启动同一目录 → 成功(锁随 A 浏览器关闭释放)", async () => {
      const text = await callOk(clientB, "browser_open", { url: TARGET_PAGE_URL });
      if (!/shadow-dom\.html/.test(text)) throw new Error(`B 打开返回未含目标 URL: ${text.slice(0, 120)}`);
      const result = await clientB.request("tools/call", { name: "browser_status", arguments: {} });
      if (result.structuredContent?.open !== true) throw new Error(`B status open=${result.structuredContent?.open}`);
      return `B 成功接管目录: open=true, tabs=${result.structuredContent.tabs ?? "?"}`;
    });

    await runStep("双进程 SIGTERM 干净退出(exit 0)", async () => {
      clientA.proc.kill("SIGTERM");
      clientB.proc.kill("SIGTERM");
      const [ca, cb] = await Promise.all([clientA.waitForExit(), clientB.waitForExit()]);
      if (ca !== 0) throw new Error(`A 退出码 ${ca}(期望 0)`);
      if (cb !== 0) throw new Error(`B 退出码 ${cb}(期望 0)`);
      return `A/B 退出码均 0,浏览器会话已清理`;
    });

    console.log("\n🎉 多会话隔离 e2e 全部通过(7 项)\n");
  } finally {
    if (clientA.exitCode === null) clientA.proc.kill("SIGKILL");
    if (clientB.exitCode === null) clientB.proc.kill("SIGKILL");
    rmSync(dshHomeA, { recursive: true, force: true });
    rmSync(dshHomeB, { recursive: true, force: true });
    rmSync(sharedDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(`\n💥 多会话 e2e 失败: ${err.message}\n`);
  process.exit(1);
});
