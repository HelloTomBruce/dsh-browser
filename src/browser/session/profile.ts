// dsh-browser · 会话管理 — profile 解析与 userDataDir 派生(路线 B1/B2)
//
// 单一职责:给定 profile 名 + 配置,算出该 profile 最终使用的 userDataDir。
// 派生规则(设计决策点 D6):
//   1) profiles[name].userDataDir 显式配置(含 "" = 主动退出持久化)→ 原样;
//   2) name === "default" → 全局 config.userDataDir(现状不变);
//   3) 非持久化模式(无全局 userDataDir)→ 不派生(临时目录天然互不冲突);
//   4) autoProfile 派生的 session-* 名 → `~/.dsh-browser/auto/<key>`;
//   5) 其余手动 profile 名 → `~/.dsh-browser/profiles/<name>`
//      —— 修掉「多个 profile 不配 dir 静默继承全局目录 → SingletonLock 互踢」暗坑。
//
// 本模块只依赖类型与 node 内置模块(session.ts / namespace.ts 均可安全依赖它,
// 无循环依赖);旧位置(session.ts)的导出经 session.ts 的 `export *` 保持不变。
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import type { BrowserConfig } from "../types.js";

/** 全局缺省 profile 名(继承 config.userDataDir 的特殊名)。 */
export const DEFAULT_PROFILE = "default";

/** autoProfile 派生 profile 名的前缀。 */
export const AUTO_PROFILE_PREFIX = "session-";

/**
 * 路径安全净化:只保留 [A-Za-z0-9_-]。
 *
 * 两个边界都显式处理:
 * 1. **防穿越**:点号一并替换 —— 允许 "." 就可能拼出 "..";
 * 2. **防碰撞**:替换会不可逆,"a.b" 与 "a-b" 会归一到同一目录(两个不同会话共用
 *    一个 profile → SingletonLock 互踢)。发生替换时追加原文短哈希,保证不同 key
 *    永不落到同一目录;未发生替换时零后缀(常见 session id 保持可读)。
 * 空串显式兜底,避免 join 出 `.../profiles` 目录本身。
 */
export function safePathSegment(raw: string): string {
  const cleaned = raw.replace(/[^a-zA-Z0-9_-]/g, "-");
  if (cleaned === "") return "empty";
  if (cleaned === raw) return cleaned;
  const digest = createHash("sha1").update(raw).digest("hex").slice(0, 8);
  return `${cleaned}-${digest}`;
}

/**
 * autoProfile 派生名:session-<完整会话 key 净化>。
 * 刻意不用 shortNs 8 位:有公共前缀的 id 空间(如 "pb-sess-…")会碰撞出同名
 * profile / 同一 auto 目录 —— 完整 key 派生零碰撞。
 */
export function autoProfileNameOf(nsKey: string): string {
  return `${AUTO_PROFILE_PREFIX}${safePathSegment(nsKey)}`;
}

/** autoProfile 派生目录:`~/.dsh-browser/auto/<净化后的 key>`,与手动 profile 的派生目录分开。 */
export function autoProfileUserDataDir(name: string): string {
  const key = name.startsWith(AUTO_PROFILE_PREFIX) ? name.slice(AUTO_PROFILE_PREFIX.length) : name;
  return join(homedir(), ".dsh-browser", "auto", safePathSegment(key));
}

/**
 * profile 的 userDataDir 唯一解析入口(规则见文件头)。
 * 返回 undefined = 该 profile 不持久化。
 */
export function effectiveUserDataDir(name: string, config: BrowserConfig): string | undefined {
  const declared = config.profiles?.[name]?.userDataDir;
  if (typeof declared === "string") return declared; // 显式配置优先(含 "" = 主动退出持久化)
  if (name === DEFAULT_PROFILE) return config.userDataDir; // default 名继承全局
  if (!config.userDataDir) return undefined; // 非持久化模式:不派生
  if (config.autoProfile === true && name.startsWith(AUTO_PROFILE_PREFIX)) return autoProfileUserDataDir(name);
  return join(homedir(), ".dsh-browser", "profiles", safePathSegment(name));
}

/** 兼容名(历史导出,语义等同 effectiveUserDataDir)。 */
export function resolveProfileUserDataDir(name: string, config: BrowserConfig): string | undefined {
  return effectiveUserDataDir(name, config);
}

/**
 * 合并 profile 覆盖项并落定 userDataDir:
 * `{ ...config, ...named }` 之后必须用 effectiveUserDataDir 复算目录 ——
 * 否则未显式配目录的 profile 会静默继承全局目录(名隔离、目录相同的伪隔离)。
 */
export function profileConfig(config: BrowserConfig, name: string): BrowserConfig {
  const named = config.profiles?.[name];
  const merged: BrowserConfig =
    named !== undefined && typeof named === "object"
      ? { ...config, ...named, profiles: config.profiles }
      : { ...config };
  const dir = effectiveUserDataDir(name, config);
  if (dir !== undefined) merged.userDataDir = dir;
  return merged;
}
