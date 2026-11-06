// dsh-browser · DSH 宿主环境客户端类型声明 (消除对本地物理路径的强绑定)

declare module "@deepseek-ai/dsh-client-runtime/client" {
  export interface SlotRegistry {
    inject(name: string, factory: () => unknown): unknown;
    register(meta: Record<string, unknown>, component: unknown): unknown;
  }

  /** 官方配置表单服务(dsh-client-ui-settings 提供)的单命名空间视图。 */
  export interface ConfigFormScope {
    getSnapshot(): {
      status: "loading" | "ready" | "unavailable";
      /** schema 解析后的生效值(含默认值)。 */
      value: Record<string, unknown> | undefined;
      /** 组合层(下层 patch)值。 */
      base: unknown;
      /** 用户层原始覆盖(键的存在性 = 已覆盖)。 */
      user: unknown;
      revision: number | undefined;
      writable: boolean;
    };
    subscribe(listener: () => void): () => void;
    set(field: string, value: unknown): Promise<boolean>;
    unset(field: string): Promise<boolean>;
  }

  /** 官方配置表单服务:按 Host 条目 id 读写 volatile 配置。 */
  export interface ConfigFormsService {
    get(namespace: string): ConfigFormScope;
    whileServed(namespaces: readonly string[], register: (served: ReadonlySet<string>) => () => void): () => void;
  }

  export interface ClientContext {
    slots: SlotRegistry;
    get<T = unknown>(name: string): T | undefined;
    provide(name: string, value: unknown): void;
    inject(deps: string[], callback: (...args: any[]) => void): void;
    effect(fn: () => void | (() => void), label?: string): void;
    on(event: string, listener: (...args: any[]) => void): () => void;
    emit(event: string, ...args: any[]): void;
    /** dsh-client-ui-settings 提供(inject(['configForms']) 延迟绑定)。 */
    configForms?: ConfigFormsService;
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
// 物理包)。只声明我们用到的组件;props 契约取自 ui-primitives 源码
// (packages/client/ui-primitives/src/Menu.tsx、Switch.tsx、icons/)。
declare module "@deepseek-ai/dsh-client-ui-primitives" {
  import type { ComponentType, ReactNode } from "react";

  /** Menu 的可选数据行。 */
  export interface MenuItem {
    id: string;
    label: ReactNode;
    disabled?: boolean;
    icon?: ReactNode;
    danger?: boolean;
  }
  export interface MenuSeparator {
    type: "separator";
    id: string;
  }
  export interface MenuLabel {
    type: "label";
    id: string;
    text: string;
  }
  export type MenuEntry = MenuItem | MenuSeparator | MenuLabel;

  /** 官方锚定下拉菜单(下拉选择器的唯一官方通道,见 docs/web-styling)。 */
  export const Menu: ComponentType<{
    open: boolean;
    anchor: ReactNode;
    items?: readonly MenuEntry[];
    selectedId?: string;
    onSelect?: (id: string) => void;
    onClose: () => void;
    align?: "start" | "end";
    side?: "bottom" | "top" | "right";
    portal?: boolean;
    autoFocus?: boolean;
    dense?: boolean;
    compact?: boolean;
    selection?: "check" | "fill";
    className?: string;
    listClassName?: string;
    children?: ReactNode;
  }>;

  /** 布尔开关(36×20;label 必填)。 */
  export const Switch: ComponentType<{
    checked: boolean;
    label: string;
    disabled?: boolean;
    onChange: (checked: boolean) => void;
  }>;

  /** 下拉 trigger 的 chevron 图标。 */
  export const IconChevronDownOutlineRegular: ComponentType<{ className?: string; size?: number }>;
}
