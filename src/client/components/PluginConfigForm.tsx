// dsh-browser · 客户端组件 — 插件页配置面板
//
// 注册进 DSH 侧栏「插件」页的 plugins.bundle.config keyed slot(key = 包名),
// 渲染在组合包详情页(view: "page")。表单初值取 override ∪ inherited,
// 留空/关闭/选「默认」即保存时删除该键、回落下层值。
// 保存走 {base}/config → 平台 configEditor 写回 cordis.patch.yml 并由 Loader
// 重组:启用 HMR 的 profile 立即重载生效(浏览器会话随插件重启);否则重启生效。
//
// 控件用宿主模块表共享的官方组件库 @deepseek-ai/dsh-client-ui-primitives
// (SettingsForm/SettingsValueField/Switch——纯受控组件,不耦合 configForms,
// 与官方「网页搜索」配置页同款);枚举下拉官方无组件,用原生 select +
// --dsw-alias-* 令牌样式(同 dsh-context 的 .lc-settings-select 手法)。

import { createElement, useEffect, useMemo, useState } from "react";
import { SettingsForm, SettingsValueField, Switch } from "@deepseek-ai/dsh-client-ui-primitives";
import { getBasePath, fetchPluginConfig, savePluginConfigApi } from "../api.js";

/** plugins.bundle.config 的 owner props(契约见 dsh-client-ui-plugin-manager slot-contract)。 */
export interface PluginConfigViewProps {
  view: "summary" | "page";
}

/** 枚举下拉的令牌样式(官方组件库无 Select;focus/hover 态只能走样式表)。 */
const CONFIG_CSS = `
.dshb-cfg-field{display:flex;flex-direction:column;gap:6px;max-width:460px}
.dshb-cfg-label{font-size:13px;font-weight:500;color:var(--dsw-alias-label-primary)}
.dshb-cfg-hint{font-size:12px;color:var(--dsw-alias-label-secondary)}
.dshb-cfg-select{background:var(--dsw-alias-bg-module-platform);height:36px;font:inherit;color:var(--dsw-alias-label-primary);cursor:pointer;transition:background-color var(--ds-transition-duration,.2s) var(--ds-ease-in-out,ease-in-out);border:none;border-radius:18px;align-items:center;padding:0 14px;font-size:13px;display:inline-flex;width:100%}
.dshb-cfg-select:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}
.dshb-cfg-select:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary);outline-offset:1px}
.dshb-cfg-select:disabled{opacity:.55;cursor:not-allowed}
.dshb-cfg-row{display:flex;gap:8px;max-width:460px}
.dshb-cfg-row>div{flex:1;min-width:0}
.dshb-cfg-switch{display:flex;align-items:center;gap:10px}
.dshb-cfg-msg{font-size:12px;color:var(--dsw-alias-label-secondary)}
.dshb-cfg-msg-err{color:var(--dsw-alias-state-error,var(--color-red-500,#e5484d))}
`;

let styleInjected = false;
function ensureConfigStyle(): void {
  if (styleInjected || typeof document === "undefined") return;
  styleInjected = true;
  const el = document.createElement("style");
  el.id = "dshb-cfg-style";
  el.textContent = CONFIG_CSS;
  document.head.appendChild(el);
}

/** 表单草稿:字符串化持有,保存时转成 changes(空串/「默认」→ null 删除键)。 */
interface Draft {
  channel: string; // "" = 默认 | auto | msedge | chrome | chromium | bundled
  headless: boolean; // Switch:on = 无头(true);off = 删除键回默认(默认有头)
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
  headless: false,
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
    headless: merged.headless === true,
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
    headless: d.headless ? true : null,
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

/** 非空时必须为 ≥min 的整数;空 = 合法(回默认)。 */
function intInvalid(s: string, min: number): boolean {
  if (s.trim() === "") return false;
  const n = Number(s);
  return !Number.isInteger(n) || n < min;
}

export function BrowserPluginConfigPage(props: PluginConfigViewProps) {
  const [base, setBase] = useState("/browser");
  const [loading, setLoading] = useState(true);
  const [editable, setEditable] = useState(false);
  const [readonlyReason, setReadonlyReason] = useState("");
  const [draft, setDraft] = useState<Draft>(EMPTY);
  const [initialDraft, setInitialDraft] = useState<Draft>(EMPTY);
  const [overrideKeys, setOverrideKeys] = useState<ReadonlySet<string>>(new Set());
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);

  useEffect(() => {
    ensureConfigStyle();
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
        const d = draftFrom(state);
        setDraft(d);
        setInitialDraft(d);
        setOverrideKeys(new Set(Object.keys(state.override)));
      }
      setLoading(false);
    })();
    return () => {
      alive = false;
    };
  }, []);

  const invalid = useMemo(
    () =>
      intInvalid(draft.timeoutMs, 1) ||
      intInvalid(draft.screenshotMaxAgeDays, 0) ||
      intInvalid(draft.screenshotMaxCount, 0) ||
      (draft.viewportMode === "custom" &&
        (intInvalid(draft.viewportWidth, 1) ||
          intInvalid(draft.viewportHeight, 1) ||
          draft.viewportWidth.trim() === "" ||
          draft.viewportHeight.trim() === "")),
    [draft],
  );
  const dirty = useMemo(() => JSON.stringify(draft) !== JSON.stringify(initialDraft), [draft, initialDraft]);

  if (props.view === "summary") return null;

  const set = (key: keyof Draft, value: string | boolean) => {
    setDraft((prev) => ({ ...prev, [key]: value }));
    setMessage(null);
    setFailed(false);
  };
  const onEdit = (key: keyof Draft) => (text: string) => set(key, text);

  const enumField = (
    key: "channel" | "viewportMode" | "toolset" | "confirmMode",
    label: string,
    options: Array<[string, string]>,
    hint?: string,
  ) =>
    createElement(
      "div",
      { className: "dshb-cfg-field" },
      createElement("span", { className: "dshb-cfg-label" }, label),
      createElement(
        "select",
        {
          className: "dshb-cfg-select",
          value: draft[key],
          onChange: (e: any) => set(key, e?.target?.value ?? ""),
          disabled: !editable || saving,
        },
        ...options.map(([value, text]) => createElement("option", { key: value, value }, text)),
      ),
      hint !== undefined ? createElement("span", { className: "dshb-cfg-hint" }, hint) : null,
    );

  const valueField = (
    key: "userDataDir" | "timeoutMs" | "screenshotMaxAgeDays" | "screenshotMaxCount" | "viewportWidth" | "viewportHeight",
    label: string,
    opts: { hint?: string; placeholder?: string; numeric?: boolean; invalid?: boolean; overrideKey?: string } = {},
  ) =>
    createElement(SettingsValueField, {
      id: `dshb-cfg-${key}`,
      label,
      ...(opts.hint !== undefined ? { hint: opts.hint } : {}),
      ...(opts.placeholder !== undefined ? { placeholder: opts.placeholder } : {}),
      ...(opts.numeric === true ? { numeric: true } : {}),
      invalid: opts.invalid === true,
      invalidLabel: "需为合法数字,或留空回默认",
      text: draft[key],
      disabled: !editable || saving,
      overridden: overrideKeys.has(opts.overrideKey ?? key),
      overriddenLabel: "已覆盖",
      resetLabel: "重置",
      onReset: () => set(key, ""),
      onEdit: onEdit(key),
    });

  const onSave = async () => {
    setSaving(true);
    setMessage(null);
    setFailed(false);
    const result = await savePluginConfigApi(base, changesFrom(draft));
    setSaving(false);
    if (result.ok) {
      setInitialDraft(draft);
      setMessage({ ok: true, text: "已保存并经 Loader 应用;浏览器会话随插件重载重启,未生效时请重启 DSH" });
    } else {
      setFailed(true);
      setMessage({ ok: false, text: `保存失败: ${result.error ?? "未知错误"}` });
    }
  };

  const formState = {
    available: !loading,
    writable: editable,
    dirty,
    invalid,
    saving,
    failed,
  };
  const labels = {
    unavailable: "配置读取中…",
    readOnly: `当前环境只读(${readonlyReason}),可手改 profile 的 cordis.patch.yml`,
    saveFailed: "保存被宿主拒绝,请修正后重试",
    saving: "保存中…",
    save: "保存配置",
  };

  return createElement(
    SettingsForm,
    { state: formState, labels, onSave: () => void onSave(), onDiscard: () => setDraft(initialDraft) },
    enumField("channel", "浏览器通道", [
      ["", "默认(auto:依次尝试 chrome → msedge → chromium)"],
      ["auto", "auto"],
      ["chrome", "Chrome"],
      ["msedge", "Edge"],
      ["chromium", "Chromium"],
      ["bundled", "Playwright 内置 Chromium"],
    ]),
    createElement(
      "div",
      { className: "dshb-cfg-field" },
      createElement(
        "div",
        { className: "dshb-cfg-switch" },
        createElement(Switch, {
          checked: draft.headless,
          label: "无头模式",
          disabled: !editable || saving,
          onChange: (checked: boolean) => set("headless", checked),
        }),
      ),
      createElement(
        "span",
        { className: "dshb-cfg-hint" },
        "默认有头窗口(本机调试/人工登录);服务器场景开启无头。关闭即回默认。",
      ),
    ),
    valueField("userDataDir", "登录态持久化目录 (userDataDir)", {
      hint: "设置后 Cookie/localStorage 跨重启保留;留空 = 不持久化",
      placeholder: "如 ~/.dsh-browser/profile-work",
    }),
    enumField("viewportMode", "页面视口", [
      ["", "默认(1280×720 固定仿真,测试确定性最佳)"],
      ["window", "跟随浏览器窗口大小"],
      ["custom", "自定义固定尺寸"],
    ]),
    draft.viewportMode === "custom"
      ? createElement(
          "div",
          { className: "dshb-cfg-row" },
          valueField("viewportWidth", "宽度", {
            numeric: true,
            placeholder: "如 1920",
            invalid: intInvalid(draft.viewportWidth, 1) || draft.viewportWidth.trim() === "",
            overrideKey: "viewport",
          }),
          valueField("viewportHeight", "高度", {
            numeric: true,
            placeholder: "如 1080",
            invalid: intInvalid(draft.viewportHeight, 1) || draft.viewportHeight.trim() === "",
            overrideKey: "viewport",
          }),
        )
      : null,
    valueField("timeoutMs", "操作超时 (timeoutMs,毫秒)", {
      numeric: true,
      placeholder: "默认 30000",
      invalid: intInvalid(draft.timeoutMs, 1),
    }),
    enumField("toolset", "工具集 (toolset)", [
      ["", "默认(all:全量工具)"],
      ["all", "all(全量)"],
      ["core", "core(高频核心集,降 systemPrompt 常驻 token)"],
    ]),
    enumField("confirmMode", "敏感操作审批 (confirmMode)", [
      ["", "默认(off)"],
      ["off", "off(不主动拦截)"],
      ["manual", "manual(提示 agent 先调用 browser_confirm)"],
      ["auto", "auto(宿主层硬拦截提交/删除/支付类点击)"],
    ]),
    valueField("screenshotMaxAgeDays", "截图保留天数 (screenshotMaxAgeDays)", {
      numeric: true,
      placeholder: "默认 7;0 = 不按时间清理",
      invalid: intInvalid(draft.screenshotMaxAgeDays, 0),
    }),
    valueField("screenshotMaxCount", "截图保留数量 (screenshotMaxCount)", {
      numeric: true,
      placeholder: "默认 200;0 = 不按数量清理",
      invalid: intInvalid(draft.screenshotMaxCount, 0),
    }),
    message !== null
      ? createElement(
          "span",
          { className: `dshb-cfg-msg${message.ok ? "" : " dshb-cfg-msg-err"}`, role: "status" },
          message.text,
        )
      : null,
  );
}
