// dsh-browser · 客户端组件 — 插件页配置面板
//
// 注册进 DSH 侧栏「插件」页的 plugins.bundle.config keyed slot(key = 包名),
// 渲染在组合包详情页(view: "page")。读写走官方 configForms 服务
// (dsh-client-ui-settings):宿主 Config schema 的 volatile 字段进共享
// describe 镜像,set/unset 即时生效并持久化到 profile 的 cordis.patch.yml;
// 本组件不做自研 HTTP 读写,也不持有保存按钮——每次交互直接落盘,
// 与 dsh-context 的设置卡片同一范式。
//
// 布局按 dsh-context settingsCard 范式:行 = 左 label + 右控件,
// 控件内容宽度自适应(不再有撑满整页的超宽输入框);枚举下拉用官方
// ui-primitives 的 Menu(docs/web-styling:下拉菜单一律 Menu),trigger
// 为胶囊按钮 + chevron;布尔用官方 Switch;数字/文本为紧凑输入框,
// blur/Enter 提交、Esc 还原、留空 = unset 回默认。

import { createElement, useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { ReactNode } from "react";
import { Menu, Switch, IconChevronDownOutlineRegular } from "@deepseek-ai/dsh-client-ui-primitives";
import type { createBrowserPrefs } from "../configStore.js";

/** plugins.bundle.config 的 owner props(契约见 dsh-client-ui-plugin-manager slot-contract)。 */
export interface PluginConfigViewProps {
  view: "summary" | "page";
  /** 入口注入的配置 store(绑着 configForms scope)。 */
  store: ReturnType<typeof createBrowserPrefs>;
}

/** 面板样式(官方令牌;hover/focus 态只能走样式表)。 */
const CONFIG_CSS = `
.dshb-cfg-prefs{padding:4px 0;max-width:640px}
.dshb-cfg-group+.dshb-cfg-group{border-top:.5px solid var(--dsw-alias-border-l2);margin-top:18px;padding-top:18px}
.dshb-cfg-group-title{letter-spacing:.01em;color:var(--dsw-alias-label-primary);font-size:15px;font-weight:600;line-height:22px;margin:0 0 4px}
.dshb-cfg-row{display:flex;align-items:center;gap:8px;padding:8px 0}
.dshb-cfg-label{flex:1;min-width:0;color:var(--dsw-alias-label-primary);font-size:13px;line-height:20px}
.dshb-cfg-select{background:var(--dsw-alias-bg-module-platform);height:32px;font:inherit;color:var(--dsw-alias-label-primary);cursor:pointer;transition:background-color var(--ds-transition-duration,.2s) var(--ds-ease-in-out,ease-in-out);border:none;border-radius:16px;align-items:center;gap:8px;padding:0 12px;font-size:13px;line-height:20px;display:inline-flex;max-width:320px}
.dshb-cfg-select:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}
.dshb-cfg-select:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:1px}
.dshb-cfg-select:disabled{opacity:.5;cursor:default}
.dshb-cfg-select-label{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0}
.dshb-cfg-chevron{color:var(--dsw-alias-label-caption,var(--dsw-alias-label-tertiary));flex:none;display:inline-flex;transition:transform .12s}
.dshb-cfg-chevron[data-open=true]{transform:rotate(180deg)}
.dshb-cfg-input{height:32px;padding:0 12px;border:.5px solid var(--dsw-alias-border-l4);border-radius:var(--dsw-radius-md);background:var(--dsw-alias-bg-layer-3);font:inherit;font-size:13px;line-height:20px;color:var(--dsw-alias-label-primary);width:104px;box-sizing:border-box;transition:border-color var(--ds-transition-duration,.2s) var(--ds-ease-in-out,ease-in-out)}
.dshb-cfg-input:focus{outline:none;border-color:var(--dsw-alias-state-business-primary)}
.dshb-cfg-input:disabled{opacity:.55;cursor:default}
.dshb-cfg-input[data-invalid=true]{border-color:var(--dsw-alias-state-error-primary,var(--color-red-500,#e5484d))}
.dshb-cfg-input-wide{flex:0 1 280px}
.dshb-cfg-viewport{display:inline-flex;align-items:center;gap:6px}
.dshb-cfg-viewport .dshb-cfg-input{width:84px}
.dshb-cfg-x{color:var(--dsw-alias-label-tertiary);font-size:12px}
.dshb-cfg-note{color:var(--dsw-alias-label-tertiary);margin:12px 0 4px;font-size:12px;line-height:1.5}
.dshb-cfg-note-err{color:var(--dsw-alias-state-error-primary,var(--color-red-500,#e5484d))}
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

// ---------------------------------------------------------------------------
// 行控件
// ---------------------------------------------------------------------------

interface SelectRowProps {
  label: string;
  value: string;
  options: ReadonlyArray<{ id: string; label: string }>;
  disabled: boolean;
  onPick: (id: string) => void;
}

/** 枚举行:官方 Menu + 胶囊 trigger(dsh-context PrefRow 同一范式)。 */
function SelectRow(props: SelectRowProps): ReactNode {
  const [open, setOpen] = useState(false);
  const active = props.options.find((o) => o.id === props.value)?.label ?? props.value;
  return createElement(
    "div",
    { className: "dshb-cfg-row" },
    createElement("span", { className: "dshb-cfg-label" }, props.label),
    createElement(Menu, {
      open,
      onClose: () => setOpen(false),
      items: props.options.map((o) => ({ id: o.id, label: o.label })),
      selectedId: props.value,
      onSelect: (id: string) => {
        setOpen(false);
        props.onPick(id);
      },
      align: "end",
      portal: true,
      anchor: createElement(
        "button",
        {
          type: "button",
          className: "dshb-cfg-select",
          disabled: props.disabled,
          "aria-haspopup": "menu",
          "aria-expanded": open,
          "aria-label": props.label,
          onClick: () => setOpen((v) => !v),
        },
        createElement("span", { className: "dshb-cfg-select-label" }, active),
        createElement(
          "span",
          { className: "dshb-cfg-chevron", "data-open": open, "aria-hidden": true },
          createElement(IconChevronDownOutlineRegular, {}),
        ),
      ),
    }),
  );
}

interface SwitchRowProps {
  label: string;
  checked: boolean;
  disabled: boolean;
  onChange: (checked: boolean) => void;
}

function SwitchRow(props: SwitchRowProps): ReactNode {
  return createElement(
    "div",
    { className: "dshb-cfg-row" },
    createElement("span", { className: "dshb-cfg-label" }, props.label),
    createElement(Switch, {
      checked: props.checked,
      label: props.label,
      disabled: props.disabled,
      onChange: props.onChange,
    }),
  );
}

interface DraftInputProps {
  label: string;
  /** 已提交值(store 真值)。 */
  value: string;
  placeholder?: string;
  wide?: boolean;
  /** 非空时必须为 ≥min 的整数;不传则任意文本。 */
  min?: number;
  disabled: boolean;
  /** 提交:空串 = null(调用方决定 unset);数字字段为解析后的 number。 */
  onCommit: (value: string | number | null) => void;
}

/** 起草输入框:blur/Enter 提交,Esc 还原;非法输入(blur 时)还原。 */
function DraftInput(props: DraftInputProps): ReactNode {
  const [draft, setDraft] = useState(props.value);
  const [focused, setFocused] = useState(false);
  if (!focused && draft !== props.value) setDraft(props.value);

  const trimmed = draft.trim();
  const numeric = props.min !== undefined;
  const parsed = numeric && trimmed !== "" ? Number(trimmed) : null;
  const invalid = numeric && trimmed !== "" && (!Number.isInteger(parsed) || (parsed as number) < (props.min as number));

  const commit = (): void => {
    if (trimmed === "") {
      if (props.value !== "") props.onCommit(null);
      return;
    }
    if (invalid) return;
    if (numeric) {
      if (String(parsed) !== props.value) props.onCommit(parsed as number);
    } else if (trimmed !== props.value) {
      props.onCommit(trimmed);
    }
  };
  const revert = (): void => setDraft(props.value);

  return createElement("input", {
    className: `dshb-cfg-input${props.wide === true ? " dshb-cfg-input-wide" : ""}`,
    type: "text",
    ...(numeric ? { inputMode: "numeric" } : {}),
    value: draft,
    placeholder: props.placeholder ?? "",
    disabled: props.disabled,
    "aria-label": props.label,
    ...(invalid ? { "data-invalid": true, "aria-invalid": true } : {}),
    onFocus: () => setFocused(true),
    onBlur: () => {
      setFocused(false);
      if (invalid) revert();
      else commit();
    },
    onChange: (e: any) => setDraft(e?.target?.value ?? ""),
    onKeyDown: (e: any) => {
      if (e?.key === "Enter") {
        e.preventDefault();
        if (invalid) revert();
        else commit();
        (e.currentTarget as HTMLInputElement | null)?.blur?.();
      } else if (e?.key === "Escape") {
        e.preventDefault();
        revert();
        (e.currentTarget as HTMLInputElement | null)?.blur?.();
      }
    },
  });
}

interface TextRowProps extends DraftInputProps {}

/** 文本/数字行:左 label + 右起草输入框。 */
function TextRow(props: TextRowProps): ReactNode {
  return createElement(
    "div",
    { className: "dshb-cfg-row" },
    createElement("span", { className: "dshb-cfg-label" }, props.label),
    createElement(DraftInput, { ...props }),
  );
}

// ---------------------------------------------------------------------------
// 配置页
// ---------------------------------------------------------------------------

const CHANNEL_OPTIONS: ReadonlyArray<{ id: string; label: string }> = [
  { id: "auto", label: "auto(依次尝试 Chrome → Edge → Chromium)" },
  { id: "chrome", label: "Chrome" },
  { id: "msedge", label: "Edge" },
  { id: "chromium", label: "Chromium" },
  { id: "bundled", label: "Playwright 内置 Chromium" },
];

const VIEWPORT_OPTIONS: ReadonlyArray<{ id: string; label: string }> = [
  { id: "", label: "默认(1280×720 固定仿真)" },
  { id: "window", label: "跟随浏览器窗口大小" },
  { id: "custom", label: "自定义固定尺寸" },
];

const CONFIRM_OPTIONS: ReadonlyArray<{ id: string; label: string }> = [
  { id: "off", label: "off(不主动拦截)" },
  { id: "manual", label: "manual(提示 agent 先调 browser_confirm)" },
  { id: "auto", label: "auto(宿主层硬拦截提交/删除/支付)" },
];

export function BrowserPluginConfigPage(props: PluginConfigViewProps): ReactNode {
  useEffect(() => {
    ensureConfigStyle();
  }, []);
  const state = useSyncExternalStore(props.store.subscribe, props.store.getSnapshot);
  const [failed, setFailed] = useState(false);
  // 快速连续写入时前序写会被宿主跳过(false):只有最新一次报告决定错误条,
  // 避免「被取代的写」闪出误报。
  const reportSeq = useRef(0);

  if (props.view === "summary") return null;
  if (state.status === "unavailable") return null;

  const disabled = state.status !== "ready" || !state.writable;

  const report = (ok: Promise<boolean>): void => {
    const seq = ++reportSeq.current;
    void ok.then((accepted) => {
      if (seq === reportSeq.current) setFailed(!accepted);
    });
  };
  const setField = (field: string, value: unknown): void => report(props.store.set(field, value));
  const unsetField = (field: string): void => report(props.store.unset(field));

  // channel:stored '' ↔ UI 'bundled';unset 回落组合层(默认 auto)。
  const channelValue = state.channel === "" ? "bundled" : state.channel;
  const pickChannel = (id: string): void => {
    if (id === "auto") unsetField("channel");
    else setField("channel", id === "bundled" ? "" : id);
  };

  // viewport:默认 → unset;window/custom → set。
  const pickViewport = (id: string): void => {
    if (id === "") unsetField("viewport");
    else if (id === "window") setField("viewport", "window");
    else {
      const width = Number(state.viewportWidth) || 1280;
      const height = Number(state.viewportHeight) || 720;
      setField("viewport", { width, height });
    }
  };
  const commitViewportSide = (side: "width" | "height") => (value: string | number | null): void => {
    // 清空一侧不联动 unset 整个 viewport(会把用户正在编辑的另一侧也带走);
    // 回默认走「页面视口」下拉的「默认」选项。
    if (value === null) return;
    const width = side === "width" ? Number(value) : Number(state.viewportWidth);
    const height = side === "height" ? Number(value) : Number(state.viewportHeight);
    if (Number.isInteger(width) && width >= 1 && Number.isInteger(height) && height >= 1) {
      setField("viewport", { width, height });
    }
  };

  const commitText = (field: string) => (value: string | number | null): void => {
    if (value === null) unsetField(field);
    else setField(field, value);
  };

  return createElement(
    "div",
    { className: "dshb-cfg-prefs" },
    state.status === "ready" && !state.writable
      ? createElement(
          "p",
          { className: "dshb-cfg-note", role: "status" },
          "当前环境只读,可手改 profile 的 cordis.patch.yml",
        )
      : null,
    createElement(
      "div",
      { className: "dshb-cfg-group" },
      createElement("h4", { className: "dshb-cfg-group-title" }, "浏览器"),
      createElement(SelectRow, {
        label: "浏览器通道",
        value: channelValue,
        options: CHANNEL_OPTIONS,
        disabled,
        onPick: pickChannel,
      }),
      createElement(SwitchRow, {
        label: "无头模式(默认有头,本机调试/人工登录友好)",
        checked: state.headless,
        disabled,
        onChange: (checked: boolean) => setField("headless", checked),
      }),
      createElement(TextRow, {
        label: "登录态持久化目录 (userDataDir)",
        value: state.userDataDir,
        placeholder: "如 ~/.dsh-browser/profile-work,留空 = 不持久化",
        wide: true,
        disabled,
        onCommit: commitText("userDataDir"),
      }),
    ),
    createElement(
      "div",
      { className: "dshb-cfg-group" },
      createElement("h4", { className: "dshb-cfg-group-title" }, "页面与操作"),
      createElement(SelectRow, {
        label: "页面视口",
        value: state.viewportMode,
        options: VIEWPORT_OPTIONS,
        disabled,
        onPick: pickViewport,
      }),
      state.viewportMode === "custom"
        ? createElement(
            "div",
            { className: "dshb-cfg-row" },
            createElement("span", { className: "dshb-cfg-label" }, "自定义尺寸(宽 × 高)"),
            createElement(
              "div",
              { className: "dshb-cfg-viewport" },
              createElement(DraftInput, {
                label: "宽度",
                value: state.viewportWidth,
                placeholder: "1920",
                min: 1,
                disabled,
                onCommit: commitViewportSide("width"),
              }),
              createElement("span", { className: "dshb-cfg-x", "aria-hidden": true }, "×"),
              createElement(DraftInput, {
                label: "高度",
                value: state.viewportHeight,
                placeholder: "1080",
                min: 1,
                disabled,
                onCommit: commitViewportSide("height"),
              }),
            ),
          )
        : null,
      createElement(TextRow, {
        label: "操作超时 (timeoutMs,毫秒)",
        value: state.timeoutMs,
        placeholder: "默认 30000,留空回默认",
        min: 1,
        disabled,
        onCommit: commitText("timeoutMs"),
      }),
    ),
    createElement(
      "div",
      { className: "dshb-cfg-group" },
      createElement("h4", { className: "dshb-cfg-group-title" }, "自动化"),
      createElement(SelectRow, {
        label: "敏感操作审批 (confirmMode)",
        value: state.confirmMode,
        options: CONFIRM_OPTIONS,
        disabled,
        onPick: (id) => setField("confirmMode", id),
      }),
      createElement(TextRow, {
        label: "截图保留天数 (0 = 不按时间清理)",
        value: state.screenshotMaxAgeDays,
        placeholder: "默认 7,留空回默认",
        min: 0,
        disabled,
        onCommit: commitText("screenshotMaxAgeDays"),
      }),
      createElement(TextRow, {
        label: "截图保留数量 (0 = 不按数量清理)",
        value: state.screenshotMaxCount,
        placeholder: "默认 200,留空回默认",
        min: 0,
        disabled,
        onCommit: commitText("screenshotMaxCount"),
      }),
      createElement(
        "p",
        { className: "dshb-cfg-note" },
        "改动即时保存生效;通道/无头/登录态/视口在下次浏览器启动时应用(当前会话自动关闭)。",
      ),
      failed
        ? createElement(
            "p",
            { className: "dshb-cfg-note dshb-cfg-note-err", role: "alert" },
            "保存被宿主拒绝,已恢复为当前生效值",
          )
        : null,
    ),
  );
}
