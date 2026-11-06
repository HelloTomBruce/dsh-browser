// dsh-browser · DSH 宿主环境客户端类型声明 (消除对本地物理路径的强绑定)

declare module "@deepseek-ai/dsh-client-runtime/client" {
  export interface SlotRegistry {
    inject(name: string, factory: () => unknown): unknown;
    register(meta: Record<string, unknown>, component: unknown): unknown;
  }

  export interface ClientContext {
    slots: SlotRegistry;
    get<T = unknown>(name: string): T | undefined;
    provide(name: string, value: unknown): void;
    inject(deps: string[], callback: (...args: any[]) => void): void;
    effect(fn: () => void | (() => void)): void;
    on(event: string, listener: (...args: any[]) => void): () => void;
    emit(event: string, ...args: any[]): void;
    logger?: {
      info?(msg: string): void;
      warn?(msg: string): void;
      error?(msg: string): void;
      debug?(msg: string): void;
    };
  }
}

declare module "@deepseek-ai/dsh-client-ui-settings/client" {
  export interface SettingsSectionOwnerProps {
    close: () => void;
  }
}

declare module "@deepseek-ai/dsh-client-ui-slots" {
  export interface SlotMap {
    [key: string]: unknown;
  }
}

// DSH 前端宿主模块表共享的官方组件库(运行时由 __ModuleLoader__ 解析,无本地
// 物理包)。只声明我们用到的三个受控组件;props 契约取自官方配置页用法
// (ui-settings-web-search)——组件本身不耦合 configForms,耦合的是我们
// 不用的 SettingsFormModel。
declare module "@deepseek-ai/dsh-client-ui-primitives" {
  import type { ComponentType, ReactNode } from "react";

  /** SettingsForm 的纯快照 state(我们自己构造,不经 configForms)。 */
  export interface SettingsFormState {
    available: boolean;
    writable: boolean;
    dirty: boolean;
    invalid: boolean;
    saving: boolean;
    failed: boolean;
  }

  /** 表单骨架:只读/不可用横幅 + 保存按钮(dirty/invalid/saving 时禁用)。 */
  export const SettingsForm: ComponentType<{
    state: SettingsFormState;
    labels: {
      unavailable: string;
      readOnly: string;
      saveFailed: string;
      saving: string;
      save: string;
    };
    onSave: () => void;
    /** 卸载时自动调用(平台「离开页面丢弃暂存」语义)。 */
    onDiscard: () => void;
    children?: ReactNode;
  }>;

  /** 受控文本/数字字段:label + 输入框 + hint,带「已覆盖」徽章与重置按钮。 */
  export const SettingsValueField: ComponentType<{
    id: string;
    label: string;
    hint?: string;
    disabled?: boolean;
    text: string;
    placeholder?: string;
    numeric?: boolean;
    invalid?: boolean;
    invalidLabel?: string;
    overridden?: boolean;
    overriddenLabel?: string;
    resetLabel?: string;
    onReset?: () => void;
    onEdit: (text: string) => void;
  }>;

  /** 布尔开关。 */
  export const Switch: ComponentType<{
    checked: boolean;
    label: string;
    disabled?: boolean;
    onChange: (checked: boolean) => void;
  }>;
}
