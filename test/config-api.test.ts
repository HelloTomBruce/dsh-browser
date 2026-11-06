// 插件配置读写(config-api)测试:条目定位、校验拒绝、edit 变更集语义。
import { describe, it, expect } from "vitest";
import { getPluginConfig, savePluginConfig } from "../src/browser/config-api.js";
import type { ReefContext } from "../src/lib/types.js";
import type { BrowserConfig } from "../src/browser/types.js";

const EFFECTIVE: BrowserConfig = { channel: "auto", headless: false, timeoutMs: 30000 };

interface FakeEntry {
  options: { id: string; name: string; config?: Record<string, unknown> };
}

function makeCtx(opts: {
  entries?: FakeEntry[];
  override?: Record<string, unknown>;
  inherited?: Record<string, unknown>;
  onEdit?: (entry: FakeEntry, next: Record<string, unknown>) => void;
}): { ctx: ReefContext; edits: Array<Record<string, unknown>> } {
  const entries = opts.entries ?? [];
  const edits: Array<Record<string, unknown>> = [];
  const editor = {
    entries: () => entries,
    configuration: () =>
      entries.map((entry) => ({
        entry,
        inherited: opts.inherited ?? {},
        override: opts.override ?? {},
      })),
    edit: async (entry: FakeEntry, change: (c: Record<string, unknown>, i: Record<string, unknown>) => Record<string, unknown>) => {
      const current = { ...(entry.options.config ?? {}) };
      const next = change(current, opts.inherited ?? {});
      opts.onEdit?.(entry, next);
      edits.push(next);
      entry.options.config = next;
    },
  };
  const ctx: ReefContext = {
    get: <T = any>(name: string): T | undefined => (name === "configEditor" ? (editor as T) : undefined),
    effect: () => {},
  };
  return { ctx, edits };
}

// 每条用例独立条目(edit 会原地改写 options.config,共享对象会串测试)
const makeOwn = () => ({ options: { id: "browser", name: "dsh-browser-view", config: { headless: true } } });

describe("getPluginConfig", () => {
  it("无 configEditor 服务 → 只读并说明原因", () => {
    const ctx: ReefContext = { get: () => undefined, effect: () => {} };
    const view = getPluginConfig(ctx, EFFECTIVE);
    expect(view.editable).toBe(false);
    expect(view.reason).toContain("configEditor");
    expect(view.effective).toBe(EFFECTIVE);
  });

  it("找到唯一条目 → 返回 override/inherited", () => {
    const { ctx } = makeCtx({ entries: [makeOwn()], override: { headless: true }, inherited: { channel: "chrome" } });
    const view = getPluginConfig(ctx, EFFECTIVE);
    expect(view.editable).toBe(true);
    expect(view.override).toEqual({ headless: true });
    expect(view.inherited).toEqual({ channel: "chrome" });
  });

  it("条目缺失/多条同名 → 只读", () => {
    expect(getPluginConfig(makeCtx({ entries: [] }).ctx, EFFECTIVE).editable).toBe(false);
    const dup = makeCtx({ entries: [makeOwn(), { options: { id: "browser2", name: "dsh-browser-view" } }] });
    const view = getPluginConfig(dup.ctx, EFFECTIVE);
    expect(view.editable).toBe(false);
    expect(view.reason).toContain("唯一定位");
  });
});

describe("savePluginConfig", () => {
  it("合法变更写入条目(config 合并语义)", async () => {
    const { ctx, edits } = makeCtx({ entries: [makeOwn()] });
    await savePluginConfig(ctx, { viewport: "window", timeoutMs: 5000 });
    expect(edits).toEqual([{ headless: true, viewport: "window", timeoutMs: 5000 }]);
  });

  it("null 值删除键(回默认/继承)", async () => {
    const { ctx, edits } = makeCtx({ entries: [makeOwn()] });
    await savePluginConfig(ctx, { headless: null });
    expect(edits).toEqual([{}]);
  });

  it("未知键拒绝,不写盘", async () => {
    const { ctx, edits } = makeCtx({ entries: [makeOwn()] });
    await expect(savePluginConfig(ctx, { hack: true })).rejects.toThrow(/未知配置键/);
    expect(edits).toEqual([]);
  });

  it("非法值拒绝(枚举/数字范围)", async () => {
    const { ctx } = makeCtx({ entries: [makeOwn()] });
    await expect(savePluginConfig(ctx, { confirmMode: "yolo" })).rejects.toThrow(/confirmMode/);
    await expect(savePluginConfig(ctx, { timeoutMs: 0 })).rejects.toThrow(/timeoutMs/);
  });

  it("viewport 形状精确校验(schema any 字段)", async () => {
    const { ctx } = makeCtx({ entries: [makeOwn()] });
    await expect(savePluginConfig(ctx, { viewport: "fullscreen" })).rejects.toThrow(/viewport/);
    await expect(savePluginConfig(ctx, { viewport: { width: 0, height: 100 } })).rejects.toThrow(/viewport/);
    await expect(savePluginConfig(ctx, { viewport: { width: 1600, height: 900 } })).resolves.toEqual({ saved: true });
  });

  it("无 configEditor / 条目缺失 → 抛错", async () => {
    const noEditor: ReefContext = { get: () => undefined, effect: () => {} };
    await expect(savePluginConfig(noEditor, { headless: true })).rejects.toThrow(/configEditor/);
    const { ctx } = makeCtx({ entries: [] });
    await expect(savePluginConfig(ctx, { headless: true })).rejects.toThrow(/未找到/);
  });
});
