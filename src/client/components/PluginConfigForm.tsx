// dsh-browser · 客户端组件 — 插件页配置面板
//
// 注册进 DSH 侧栏「插件」页的 plugins.bundle.config keyed slot(key = 包名),
// 渲染在组合包详情页的描述与行列表之间(view: "page")。表单初值取
// override(profile 层显式值),留空/选「默认」即保存时删除该键、回落继承值。
// 保存走 {base}/config → 平台 configEditor 写回 cordis.patch.yml 并由 Loader
// 重组:启用 HMR 的 profile 立即重载生效(浏览器会话随插件重启);否则重启生效。

import { createElement, useEffect, useState } from "react";
import { getBasePath, fetchPluginConfig, savePluginConfigApi } from "../api.js";
import { DARK, LIGHT, useDarkTheme } from "../theme.js";
import { styleFor } from "./styles.js";

/** plugins.bundle.config 的 owner props(契约见 dsh-client-ui-plugin-manager slot-contract)。 */
export interface PluginConfigViewProps {
  view: "summary" | "page";
}

/** 表单草稿:字符串化持有,保存时转成 changes(空串/「默认」→ null 删除键)。 */
interface Draft {
  channel: string; // "" = 默认 | auto | msedge | chrome | chromium | bundled
  headless: string; // "" = 默认 | "true" | "false"
  userDataDir: string;
  viewportMode: string; // "" = 默认(1280×720) | window | custom
  viewportWidth: string;
  viewportHeight: string;
  timeoutMs: string;
  toolset: string; // "" = 默认 | all | core
  confirmMode: string; // "" = 默认 | off | manual | auto
  screenshotMaxAgeDays: string;
  screenshotMaxCount: string;
}

const EMPTY: Draft = {
  channel: "",
  headless: "",
  userDataDir: "",
  viewportMode: "",
  viewportWidth: "",
  viewportHeight: "",
  timeoutMs: "",
  toolset: "",
  confirmMode: "",
  screenshotMaxAgeDays: "",
  screenshotMaxCount: "",
};

/** override + inherited → 草稿(override 优先;viewport 对象拆成 mode + 宽高)。 */
function draftFrom(state: { override: Record<string, unknown>; inherited: Record<string, unknown> }): Draft {
  const merged = { ...state.inherited, ...state.override };
  const viewport = merged.viewport;
  let viewportMode = "";
  let viewportWidth = "";
  let viewportHeight = "";
  if (viewport === "window") viewportMode = "window";
  else if (typeof viewport === "object" && viewport !== null) {
    viewportMode = "custom";
    viewportWidth = String((viewport as any).width ?? "");
    viewportHeight = String((viewport as any).height ?? "");
  }
  return {
    channel: typeof merged.channel === "string" ? (merged.channel === "" ? "bundled" : merged.channel) : "",
    headless: typeof merged.headless === "boolean" ? String(merged.headless) : "",
    userDataDir: typeof merged.userDataDir === "string" ? merged.userDataDir : "",
    viewportMode,
    viewportWidth,
    viewportHeight,
    timeoutMs: typeof merged.timeoutMs === "number" ? String(merged.timeoutMs) : "",
    toolset: typeof merged.toolset === "string" ? merged.toolset : "",
    confirmMode: typeof merged.confirmMode === "string" ? merged.confirmMode : "",
    screenshotMaxAgeDays:
      typeof merged.screenshotMaxAgeDays === "number" ? String(merged.screenshotMaxAgeDays) : "",
    screenshotMaxCount:
      typeof merged.screenshotMaxCount === "number" ? String(merged.screenshotMaxCount) : "",
  };
}

/** 草稿 → changes(空/默认 → null 删除键;数字字段转成 number)。 */
function changesFrom(d: Draft): Record<string, unknown> {
  const num = (s: string) => (s.trim() === "" ? null : Number(s));
  const changes: Record<string, unknown> = {
    channel: d.channel === "" ? null : d.channel === "bundled" ? "" : d.channel,
    headless: d.headless === "" ? null : d.headless === "true",
    userDataDir: d.userDataDir.trim() === "" ? null : d.userDataDir.trim(),
    timeoutMs: num(d.timeoutMs),
    toolset: d.toolset === "" ? null : d.toolset,
    confirmMode: d.confirmMode === "" ? null : d.confirmMode,
    screenshotMaxAgeDays: num(d.screenshotMaxAgeDays),
    screenshotMaxCount: num(d.screenshotMaxCount),
  };
  if (d.viewportMode === "") changes.viewport = null;
  else if (d.viewportMode === "window") changes.viewport = "window";
  else {
    changes.viewport = { width: Number(d.viewportWidth), height: Number(d.viewportHeight) };
  }
  return changes;
}

export function BrowserPluginConfigPage(props: PluginConfigViewProps) {
  const dark = useDarkTheme();
  const p = dark ? DARK : LIGHT;
  const S = styleFor(p);
  const [base, setBase] = useState("/browser");
  const [loading, setLoading] = useState(true);
  const [editable, setEditable] = useState(false);
  const [readonlyReason, setReadonlyReason] = useState("");
  const [draft, setDraft] = useState<Draft>(EMPTY);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);

  useEffect(() => {
    let alive = true;
    (async () => {
      const b = (await getBasePath()).replace(/\/+$/, "");
      if (!alive) return;
      setBase(b);
      const state = await fetchPluginConfig(b);
      if (!alive) return;
      if (state === null) {
        setReadonlyReason("无法读取插件配置(宿主 API 不可达)");
      } else {
        setEditable(state.editable);
        if (!state.editable) setReadonlyReason(state.reason ?? "当前环境不支持在线编辑");
        setDraft(draftFrom(state));
      }
      setLoading(false);
    })();
    return () => {
      alive = false;
    };
  }, []);

  if (props.view === "summary") return null;

  const inputStyle: import("react").CSSProperties = {
    height: "28px",
    padding: "0 8px",
    border: `1px solid ${p.border}`,
    borderRadius: "6px",
    background: "transparent",
    color: p.primary,
    font: "inherit",
    fontSize: "13px",
    minWidth: 0,
  };
  const fieldRow = (label: string, control: React.ReactNode, hint?: string) =>
    createElement(
      "div",
      { style: { display: "flex", flexDirection: "column", gap: "4px" } },
      createElement("span", { style: { fontSize: "13px", color: p.primary, fontWeight: 500 } }, label),
      control,
      hint !== undefined
        ? createElement("span", { style: { fontSize: "12px", color: p.tertiary } }, hint)
        : null,
    );
  const set = (key: keyof Draft) => (e: any) => {
    const value = e?.target?.value ?? "";
    setDraft((prev) => ({ ...prev, [key]: value }));
    setMessage(null);
  };
  const select = (key: keyof Draft, options: Array<[string, string]>) =>
    createElement(
      "select",
      { value: draft[key], onChange: set(key), style: inputStyle, disabled: !editable },
      ...options.map(([value, label]) => createElement("option", { key: value, value }, label)),
    );
  const text = (key: keyof Draft, placeholder: string) =>
    createElement("input", {
      value: draft[key],
      onChange: set(key),
      placeholder,
      style: inputStyle,
      disabled: !editable,
    });

  const onSave = async () => {
    setSaving(true);
    setMessage(null);
    const result = await savePluginConfigApi(base, changesFrom(draft));
    setSaving(false);
    if (result.ok) {
      setMessage({ ok: true, text: "已保存并经 Loader 应用;浏览器会话随插件重载重启,未生效时请重启 DSH" });
    } else {
      setMessage({ ok: false, text: `保存失败: ${result.error ?? "未知错误"}` });
    }
  };

  return createElement(
    "div",
    { style: { display: "flex", flexDirection: "column", gap: "12px", padding: "4px 0" } },
    loading
      ? createElement("span", { style: { fontSize: "13px", color: p.tertiary } }, "读取配置中…")
      : !editable
        ? createElement(
            "span",
            { style: { fontSize: "13px", color: p.tertiary } },
            `只读: ${readonlyReason}(可手改 profile 的 cordis.patch.yml)`,
          )
        : null,
    fieldRow(
      "浏览器通道",
      select("channel", [
        ["", "默认(auto:依次尝试 chrome → msedge → chromium)"],
        ["auto", "auto"],
        ["chrome", "Chrome"],
        ["msedge", "Edge"],
        ["chromium", "Chromium"],
        ["bundled", "Playwright 内置 Chromium"],
      ]),
    ),
    fieldRow(
      "无头模式",
      select("headless", [
        ["", "默认(有头窗口,本机调试/人工登录)"],
        ["false", "有头"],
        ["true", "无头(服务器场景)"],
      ]),
    ),
    fieldRow("登录态持久化目录 (userDataDir)", text("userDataDir", "留空 = 不持久化"), "设置后 Cookie/localStorage 跨重启保留"),
    fieldRow(
      "页面视口",
      select("viewportMode", [
        ["", "默认(1280×720 固定仿真,测试确定性最佳)"],
        ["window", "跟随浏览器窗口大小"],
        ["custom", "自定义固定尺寸"],
      ]),
    ),
    draft.viewportMode === "custom"
      ? createElement(
          "div",
          { style: { display: "flex", gap: "8px", alignItems: "center" } },
          createElement("input", {
            value: draft.viewportWidth,
            onChange: set("viewportWidth"),
            placeholder: "宽度,如 1920",
            style: { ...inputStyle, width: "120px" },
          }),
          createElement("span", { style: { color: p.tertiary } }, "×"),
          createElement("input", {
            value: draft.viewportHeight,
            onChange: set("viewportHeight"),
            placeholder: "高度,如 1080",
            style: { ...inputStyle, width: "120px" },
          }),
        )
      : null,
    fieldRow("操作超时 (timeoutMs,毫秒)", text("timeoutMs", "默认 30000")),
    fieldRow(
      "工具集 (toolset)",
      select("toolset", [
        ["", "默认(all:全量工具)"],
        ["all", "all(全量)"],
        ["core", "core(高频核心集,降 systemPrompt 常驻 token)"],
      ]),
    ),
    fieldRow(
      "敏感操作审批 (confirmMode)",
      select("confirmMode", [
        ["", "默认(off)"],
        ["off", "off(不主动拦截)"],
        ["manual", "manual(提示 agent 先调用 browser_confirm)"],
        ["auto", "auto(宿主层硬拦截提交/删除/支付类点击)"],
      ]),
    ),
    fieldRow("截图保留天数 (screenshotMaxAgeDays)", text("screenshotMaxAgeDays", "默认 7;0 = 不按时间清理")),
    fieldRow("截图保留数量 (screenshotMaxCount)", text("screenshotMaxCount", "默认 200;0 = 不按数量清理")),
    createElement(
      "div",
      { style: { display: "flex", alignItems: "center", gap: "10px" } },
      createElement(
        "button",
        {
          onClick: () => void onSave(),
          disabled: !editable || saving,
          style: {
            ...S.btn,
            height: "30px",
            padding: "0 16px",
            ...(editable && !saving
              ? { background: dark ? "rgba(99, 102, 241, 0.25)" : "rgba(99, 102, 241, 0.12)", color: p.primary }
              : { opacity: 0.5, cursor: "not-allowed" }),
          },
        },
        saving ? "保存中…" : "保存配置",
      ),
      message !== null
        ? createElement(
            "span",
            { style: { fontSize: "12px", color: message.ok ? p.secondary : p.danger } },
            message.text,
          )
        : null,
    ),
  );
}
