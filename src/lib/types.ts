// dsh-browser 共享类型定义(运行时零依赖;仅编译期使用)。

/** 最小 Cordis 上下文(我们只消费这几个成员)。 */
export interface ReefContext {
  get<T = any>(name: string): T | undefined;
  effect(fn: () => (() => void) | void, label?: string): void;
  on?(event: string, listener: (...args: unknown[]) => unknown): (() => void) | void;
  inject?(names: string[], callback: (ctx: ReefContext) => void): unknown;
  logger?: {
    info?: (message: string) => void;
    warn?: (message: string) => void;
    error?: (message: string) => void;
  };
  tools?: {
    register(definition: PlainToolDefinition): unknown;
  };
  systemPrompt?: {
    section(section: { name: string; order?: number; text: string }): () => void;
  };
}

/** 工具执行上下文(ToolRunContext 的我们用到的最小面)。 */
export interface ToolRunContext {
  signal: AbortSignal;
  agent?: {
    /** DSH 宿主 Agent 的会话 id(SessionId);有状态插件按它分区状态(多会话隔离)。 */
    id?: string;
    session?: {
      meta?: { cwd?: string };
    };
  };
  /** 部分宿主直接给执行上下文挂 cwd(次于 session.meta.cwd 的候选)。 */
  cwd?: string;
  callId?: string;
  /** MCP 传输层会话 id(Streamable HTTP 的 Mcp-Session-Id);stdio 下缺省。 */
  transportSessionId?: string;
}

/** 规范化工具输出契约。 */
export interface PlainToolOutput {
  schema: Record<string, unknown>;
  render: (args: unknown, value: unknown) => { type: "text"; text: string }[];
}

/** 注册到 ctx.tools 的规范化工具定义。 */
export interface PlainToolDefinition {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  output: PlainToolOutput;
  execute: (args: any, exec: ToolRunContext) => Promise<unknown> | unknown;
  presentCall?: (args: any) => unknown;
  isConcurrencySafe?: () => boolean;
  timeoutMs?: number;
}

/** webServer 路由契约。 */
export interface WebRoute {
  kind: "exact" | "prefix";
  path: string;
  handler: (req: import("node:http").IncomingMessage, res: import("node:http").ServerResponse) => void | Promise<void>;
}
