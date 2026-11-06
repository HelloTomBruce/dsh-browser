// dsh-browser · 插件配置读写(插件页配置面板的宿主侧支撑)
//
// 读:经平台 configEditor 服务找到本插件的 profile 条目,返回 override
//    (profile 层显式值)/ inherited(下层组合值)/ effective(运行中生效值)。
// 写:校验后通过 configEditor.edit() 持久化到当前 profile 的 cordis.patch.yml
//    ——平台负责原子写入与 Loader 重组(HMR 下插件自动重载生效;未启用 HMR
//    的 profile 仍需重启,与手改 YAML 语义一致)。本插件不直接写配置文件。
//
// 零 @deepseek-ai 依赖:configEditor 全部鸭子类型访问,服务缺失时只读降级。

import type { ReefContext } from "../lib/types.js";
import { BROWSER_CONFIG_SCHEMA, BROWSER_DEFAULT_CONFIG } from "../lib/schema.js";
import { validateConfig } from "../lib/config.js";
import type { BrowserConfig } from "./types.js";
import { viewportOptionOf } from "./session.js";

/** configEditor 服务的最小鸭子类型(对齐 @deepseek-ai/dsh-config-editor)。 */
interface ConfigEditorEntry {
  options: { id: string; name: string; config?: Record<string, unknown> };
}

interface ConfigEditorLike {
  entries(): ConfigEditorEntry[];
  configuration(): Array<{
    entry: ConfigEditorEntry;
    inherited: Record<string, unknown>;
    override: Record<string, unknown>;
  }>;
  edit(
    entry: ConfigEditorEntry,
    change: (
      current: Record<string, unknown>,
      inherited: Record<string, unknown>,
    ) => Record<string, unknown>,
  ): Promise<void>;
}

function configEditorOf(ctx: ReefContext): ConfigEditorLike | undefined {
  const editor = ctx.get<ConfigEditorLike>("configEditor") ?? (ctx as any).configEditor;
  if (
    editor !== undefined &&
    typeof editor.entries === "function" &&
    typeof editor.configuration === "function" &&
    typeof editor.edit === "function"
  ) {
    return editor;
  }
  return undefined;
}

/** 定位本插件的 profile 条目(按包名;恰一个才可编辑,与平台「唯一定位」约束一致)。 */
function findOwnEntry(editor: ConfigEditorLike):
  | { ok: true; entry: ConfigEditorEntry }
  | { ok: false; reason: string } {
  let entries: ConfigEditorEntry[];
  try {
    entries = editor.entries();
  } catch {
    return { ok: false, reason: "读取 profile 条目失败" };
  }
  const own = entries.filter((e) => e?.options?.name === "dsh-browser-view");
  if (own.length === 0) return { ok: false, reason: "当前 profile 中未找到本插件条目" };
  if (own.length > 1) return { ok: false, reason: "profile 中存在多个 dsh-browser-view 条目,无法唯一定位,请手改 cordis.patch.yml" };
  return { ok: true, entry: own[0]! };
}

export interface PluginConfigView {
  editable: boolean;
  reason?: string;
  /** profile 层显式覆盖值(用户可编辑的部分)。 */
  override: Record<string, unknown>;
  /** 下层(组合包 patch)组合出的值。 */
  inherited: Record<string, unknown>;
  /** 运行中生效的完整配置(resolveConfig 之后)。 */
  effective: BrowserConfig;
}

export function getPluginConfig(ctx: ReefContext, effective: BrowserConfig): PluginConfigView {
  const editor = configEditorOf(ctx);
  if (editor === undefined) {
    return { editable: false, reason: "当前环境无 configEditor 服务(非 DSH profile 宿主)", override: {}, inherited: {}, effective };
  }
  const found = findOwnEntry(editor);
  if (!found.ok) {
    return { editable: false, reason: found.reason, override: {}, inherited: {}, effective };
  }
  let override: Record<string, unknown> = {};
  let inherited: Record<string, unknown> = {};
  try {
    const row = editor.configuration().find((r) => r.entry === found.entry);
    override = { ...(row?.override ?? {}) };
    inherited = { ...(row?.inherited ?? {}) };
  } catch {
    /* 读取失败按空层处理 */
  }
  return { editable: true, override, inherited, effective };
}

/** 配置变更集:key → 新值;值为 null 表示从条目配置中删除(回落到继承/默认)。 */
export type PluginConfigChanges = Record<string, unknown>;

/**
 * 校验并持久化配置变更。抛错(中文消息)即拒绝,不写盘。
 * - 只接受 schema 声明过的键;
 * - 值按 BROWSER_CONFIG_SCHEMA 校验(viewport 额外走 viewportOptionOf 形状校验);
 * - 校验以「合并默认值后的完整候选」进行,与启动时 resolveConfig 口径一致。
 */
export async function savePluginConfig(
  ctx: ReefContext,
  changes: PluginConfigChanges,
): Promise<{ saved: true }> {
  const editor = configEditorOf(ctx);
  if (editor === undefined) throw new Error("当前环境无 configEditor 服务,无法保存配置");
  const found = findOwnEntry(editor);
  if (!found.ok) throw new Error(found.reason);

  for (const key of Object.keys(changes)) {
    if (!(key in BROWSER_CONFIG_SCHEMA)) {
      throw new Error(`未知配置键: ${key}`);
    }
  }

  await editor.edit(found.entry, (current) => {
    const next: Record<string, unknown> = { ...(current ?? {}) };
    for (const [key, value] of Object.entries(changes)) {
      if (value === null) delete next[key];
      else next[key] = value;
    }
    // 完整候选校验(合并默认值;删除键视为回默认):与启动时 resolveConfig 同口径
    const candidate = { ...BROWSER_DEFAULT_CONFIG, ...next };
    const errors = validateConfig(BROWSER_CONFIG_SCHEMA, candidate);
    if (errors.length > 0) throw new Error(`配置无效 — ${errors.join("; ")}`);
    if (next.viewport !== undefined) viewportOptionOf(next as BrowserConfig); // 形状精确校验(any 字段)
    return next;
  });
  return { saved: true };
}
