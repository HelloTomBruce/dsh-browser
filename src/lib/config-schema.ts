// dsh-browser · 宿主 Loader 配置 Schema(schemastery)
//
// 官方「即时配置表单」约定(docs/cookbook/adding-a-settings-card):
// 插件入口导出 schemastery Config,Loader 据此校验配置;标记 volatile 的
// 字段进入平台设置文档(describe 镜像),客户端经 configForms 服务读写,
// 保存即时生效(loader/volatile-update),无需手改 cordis.patch.yml。
//
// volatile 字段到达 apply 时是 Volatile<T> 包装({ get(): T }),由
// src/index.ts 的 liveConfig 解包成 getter,所有按调用点读取的代码
// (timeoutMs、launch 选项、清扫参数)自动读到最新值。
//
// 只有「能在运行中安全换值」的字段才是 volatile。toolset 影响工具注册表
// 与 systemPrompt 常驻 token(fiber 级静态),保持非 volatile,只经
// cordis.patch.yml 修改后重启生效,不进设置面板。
//
// 运行时解析:@deepseek-ai/* 由 DSH 的 ResolutionRouter 映射到宿主安装
// (同 dsh-context 的引法),因此 schemastery 只进 peerDependencies,
// 永远不打进产物(tsdown neverBundle)。

import z from "@deepseek-ai/schemastery";

/** 标记字段为 volatile;宿主 schemastery 过老没有 volatile() 时原样返回(降级为普通字段)。 */
function volatileField<S>(field: S): S {
  const volatileFn = (field as unknown as { volatile?: () => S }).volatile;
  return typeof volatileFn === "function" ? volatileFn.call(field) : field;
}

/**
 * 宿主 Loader 消费的 Config 契约面(可调用校验 + toJSON 序列化)。
 * volatile 字段的输出类型含 cosmokit 的 Volatile 包装,推断类型不可移植
 * (TS2742),故显式标注最小契约,精确类型留在运行时。
 */
export interface LoaderConfigSchema {
  (value?: unknown): Record<string, unknown>;
  toJSON(): unknown;
}

/**
 * GUI 可编辑字段。刻意不标 loose:非法值在启动期直接报错(与改动前
 * resolveConfig 的行为一致,手改 YAML 出错要响亮),Host 在持久化
 * volatile 写入前也以完整 schema 校验,非法写入被拒并反馈给面板,
 * 不会静默回落默认值污染 patch。
 *
 * 其余配置键(profiles、maxTextChars、toolset 等)不进 schema,
 * schemastery object 对未知键原样透传,仍由 resolveConfig 兜底校验。
 */
export const Config = z.object({
  /** 浏览器通道;'auto' 依次尝试 chrome → msedge → chromium,'' = Playwright 内置 Chromium。 */
  channel: volatileField(z.union(["auto", "msedge", "chrome", "chromium", ""]).default("auto")),
  /** 无头模式(默认有头,本机调试/人工登录友好)。 */
  headless: volatileField(z.boolean().default(false)),
  /** 登录态持久化目录;空串 = 不持久化。 */
  userDataDir: volatileField(z.string().default("")),
  /** 页面视口:undefined = 1280×720 固定仿真;'window' 跟随窗口;{ width, height } 自定义。 */
  viewport: volatileField(
    z.union(["window", z.object({ width: z.number().min(1).step(1), height: z.number().min(1).step(1) })]),
  ),
  /** 浏览器操作超时(毫秒)。 */
  timeoutMs: volatileField(z.number().min(1).step(1).default(30_000)),
  /** 敏感操作审批:off | manual(提示 agent 先 browser_confirm) | auto(宿主层硬拦截)。 */
  confirmMode: volatileField(z.union(["off", "manual", "auto"]).default("off")),
  /** 截图保留天数(0 = 不按时间清理)。 */
  screenshotMaxAgeDays: volatileField(z.number().min(0).step(1).default(7)),
  /** 截图保留数量(0 = 不按数量清理)。 */
  screenshotMaxCount: volatileField(z.number().min(0).step(1).default(200)),
  /** 实例级 profile 绑定(路线 B1):未显式 browser_profile use 的会话落在该 profile。 */
  defaultProfile: volatileField(z.string().default("default")),
  /** 会话级自动隔离(路线 B2,opt-in):scope=session 下每会话派生独立 profile 与 userDataDir。 */
  autoProfile: volatileField(z.boolean().default(false)),
  /** 多会话隔离:session(按调用方会话分桶,P1 默认)| shared(全局单桶,兼容旧行为)。 */
  scope: volatileField(z.union(["session", "shared"]).default("session")),
  /** 并发浏览器实例上限(超限驱逐最久空闲的会话浏览器)。 */
  maxBrowsers: volatileField(z.number().min(1).step(1).default(4)),
  /** 会话浏览器空闲回收毫秒(0 = 不回收;人工挂起中的会话不回收)。 */
  idleTtlMs: volatileField(z.number().min(0).step(1).default(1_800_000)),
}) as unknown as LoaderConfigSchema;
