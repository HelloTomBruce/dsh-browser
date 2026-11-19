# 多会话浏览器冲突治理：两条路线实施方案

> 状态：✅ 已拍板并全部落地（2026-11-19,D1~D9 落地;TASK-038~044 七任务完成 + 代码评审整改:新增 D9 孤儿判定、宽限上调至 5 分钟、profile 解析抽模块;四闸门全绿）
> 关联：`launch-conflict-selfheal.md`（路线 A 详细设计，已评审稿）、`multi-session-isolation.md` 6.4
> 任务板：路线 A = TASK-038~041，路线 B = TASK-042~044，收尾 = TASK-041

## 0. 总览

| | 路线 A：被动自愈 | 路线 B：主动隔离 |
|---|---|---|
| 思路 | 冲突发生时自动消解（驱逐空闲占用方 / 回收残留锁），消不掉则给可执行错误 | 让并发会话从一开始就用不同 userDataDir，冲突不再发生 |
| 解决 | 进程内空闲占用、跨进程 SingletonLock 残留 | 多会话 / 多账号 / DSH 与独立 MCP 并行的结构性隔离 |
| 用户动作 | 零（默认生效） | 配置一次（或开 autoProfile 后零） |
| 登录态 | 不变（共享 default profile） | 隔离（每 profile / 每会话各自登录） |
| 任务 | TASK-038/039/040/041 | TASK-042/043/044 + 041 |
| 风险 | 杀错进程（双条件验证兜底） | 登录态碎片化（opt-in + 决策树兜底） |

**两路线互补不互斥**：A 解决「忘了配」的兜底，B 提供「主动分开」的正道。建议都做，A 先行（当前痛点是自愈缺失），B1 随后（小改动大收益），B2 视需求跟进。

---

## 1. 路线 A：被动自愈（摘要，详见 launch-conflict-selfheal.md）

- **TASK-038** 进程内空闲占用驱逐：`launchProfile` 抛 `userDataDirOccupied` 前，占用方满足「无人工挂起 + 无在途调用 + idle ≥ 5 分钟（`min(5min, idleTtlMs)`）」→ `closeNamespace(owner)` 后继续启动；判定谓词与容量闸抽公共实现。
- **TASK-039** 跨进程 SingletonLock 回收：doctor 锁探活抽共享模块；命令行含精确 `--user-data-dir=<目录>` token 且为 Chromium 家族才 TERM→KILL 回收；任何验证失败不杀、降级结构化错误。
- **TASK-040** 错误结构化：`code=singletonLockOccupied` + `lockPid` + 首行修复命令；候选聚合失败不再淹没首因。
- 决策点 D1（5 分钟宽限，评审后由 60s 上调）/ D2（TERM 5s）/ D3（Windows 不自动回收）/ D4（驱逐留痕）/ D5（bundled-chromium 不顺带处理）——见路线 A 文档第 5 节，**尚待拍板**。

---

## 2. 路线 B：主动隔离（profiles 多 userDataDir）

### 2.1 现状盘点

| 已有能力 | 现状 | 差距 |
|---|---|---|
| `profiles: { work: { userDataDir, ... } }` | 浅继承全局配置，同名键覆盖（`profileConfig`，session.ts L77-85） | profile 名不同但未配 userDataDir 时**共享全局目录**——名隔离 ≠ 目录隔离，照样 SingletonLock 互踢 |
| `browser_profile`（list/use） | 按 ns 切换 `currentProfile`，launch 期生效 | 跨进程（DSH 与独立 MCP、多 MCP 进程）无「进程级绑定」，各进程都得靠人记得切 |
| `nsOf()` 种子 | `currentProfile: "default"` 硬编码（namespace.ts L170） | 所有会话天然挤同一个 default profile——占用问题的土壤 |
| `browser_context` | 同进程内 cookies 隔离标签组 | 持久模式（userDataDir）明确不支持，与路线 B 无关 |
| MCP env | `DSH_BROWSER_*` 平铺键自动生效（configFromEnv） | `profiles` 嵌套键不支持 env（mcp.ts L40）——跨进程配置 profiles 只能走 JSON 键 |

### 2.2 路线 B 的三个增量

#### B1（TASK-042）：`defaultProfile` 实例级绑定 + userDataDir 派生规则

**目标**：跨进程并行时，每个进程/实例一行配置绑定到自己的 profile，零代码隔离。

**配置形状**（平铺键 → `DSH_BROWSER_DEFAULT_PROFILE` env 自动生效，mcp.ts 无需改动）：

```yaml
defaultProfile: work     # 缺省 "default"
```

**实现点**：
1. `src/lib/schema.ts` 增平铺键 `defaultProfile`（env 链路免费获得）；归类为「选择期参数」：不关当前浏览器，下次触碰按新绑定冷启。
2. `Namespace` 增字段 `profilePinned: boolean`（初始 false）；`setCurrentProfile`（session.ts L776）置 true——显式 `browser_profile use` 永远赢过自动绑定。
3. `namespace.ts` 新增 `applyProfileBinding(nsKey, config)`：ns 刚创建（或尚未 pinned）时写 `ns.currentProfile = config.defaultProfile ?? "default"`；种子点在 `register.ts` L83 `runInNs(...)` 包装层首行（唯一拦截点，exec/config 都在手）；面板/定时器路径不 seed（本就回落 shared）。
4. **userDataDir 派生规则（关键）**：新增 `resolveProfileUserDataDir(name, config)`：
   - `profiles[name].userDataDir` 显式配置 → 用它；
   - `name === "default"` → 全局 `userDataDir`（现状不变）;
   - 其余未显式配置的 profile 名 → 派生 `~/.dsh-browser/profiles/<name>`。

   没有这条规则，`defaultProfile: work` 只换名字不换目录，隔离不成立；它同时修掉「多个 profile 不配 dir 共享全局目录」的既有暗坑。

**行为矩阵**：显式 profiles 配置 > 派生目录；`browser_profile use` > `defaultProfile`；env 与 YAML 同名键 YAML 优先（宿主合并语义，维持现状）。

**测试**：env → ns 绑定；pinned 后 env 不覆盖；派生目录命中 `~/.dsh-browser/profiles/<name>`；default 名为回落；两进程模拟（两 ns 各绑异 profile 并发 launch 成功）。

#### B2（TASK-043）：`autoProfile` 会话级自动隔离（opt-in）

**目标**：开了就不需要任何人记得任何事——scope=session 下每个会话天然各用各的 userDataDir，占用问题整类消失。

```yaml
autoProfile: true   # 默认 false;仅 scope=session 有意义
```

**派生规则**：profile 名 = `session-<nsKey 前 8 位>`（与 doctor 现有展示形状一致）；userDataDir = 显式 `profiles["session-xxx"]` 配置优先，否则 `~/.dsh-browser/auto/<ns8>`。

**实现点**：
1. `applyProfileBinding` 内置优先级：`autoProfile` 派生 > `defaultProfile` > `"default"`；三者都尊重 `profilePinned`。
2. 目录治理：auto 目录**不自动删除**（登录态保留，防误删）——Reaper 关浏览器后目录冷启可复用；doctor 输出 auto 目录清单与占用状态；v1 不做 TTL 清理（决策点 D8）。
3. `maxBrowsers`（默认 4）语义变化：autoProfile 下每会话一浏览器，即最多 4 个并发会话浏览器，容量闸自动驱逐 idle 会话、冷启恢复——README 注明调优建议。
4. resume 延续：同 SessionId → 同 ns → 同目录，登录态跨重启保留（与设计文档 6.9「会话 resume 命名空间与登录态延续」对齐）。
5. `scope: shared` 时忽略 autoProfile（单桶语义不变，0.11 兼容基线不受影响）。

**代价与风险**：登录态碎片化（每会话各自登录一次）；每会话一个 Chromium 进程（maxBrowsers + 驱逐兜底）。→ 决策点 D7：默认值 false（opt-in），用文档决策树引导。

**测试**：两 ns 开 autoProfile 并发各自目录互不阻塞；resume 后同目录延续；显式 profiles 配置优先于派生；`use` 切走后 binding 不回写；shared 忽略。

#### B3（TASK-044）：doctor 预警 + 选型文档

1. **doctor 预警**：namespaces 区块统计「共享同一 profile 的 ns 数」，≥2 时输出 info：`N 个会话共享 profile "default"（同 userDataDir），并发将互相阻塞；出路：空闲占用已内置自愈（路线 A）/ 开 autoProfile 或 defaultProfile（路线 B）`。
2. **README 新章节「多账号与多会话并行实操」**：
   - 选用决策树：需要共享登录态 → default + 路线 A 兜底；多会话并行不要共享 → autoProfile；固定多身份（work/personal）→ profiles + defaultProfile；DSH 与独立 MCP 并行 → 各自 defaultProfile/env。
   - 可粘贴配置样例：DSH YAML 与 MCP JSON/env 两套。
   - 坑位清单：每 profile 首次需分别登录；`maxBrowsers` 并发上限；`browser_context` 与 profile 的分工（临时隔离 vs 持久隔离）；MCP env 不支持嵌套 profiles。

### 2.3 决策点（✅ 已拍板 2026-11-19,全部按推荐值落地）

| # | 决策 | 拍板结果 | 备注 |
|---|---|---|---|
| D6 | 非 default profile 未显式配 userDataDir → 派生独立目录 | ✅ 是 | `resolveProfileUserDataDir`:仅持久化模式派生;实施中发现派生名不能只用 8 位短 id(公共前缀 id 空间碰撞),autoProfile 改用完整 key sanitize |
| D7 | `autoProfile` 默认值 | ✅ false(opt-in) | schema 默认值 + README 决策树引导 |
| D8 | auto 目录清理 | ✅ v1 不自动清理 | doctor `checkAutoProfiles` 列目录与占用状态 |

---

## 3. 选用决策树（写进 README）

```
并发使用浏览器吗？
├─ 否 → 什么都不用配（现状即可）
├─ 是，且需要共享登录态（同一批网站的登录态跨会话用）
│    → 维持 default profile，靠路线 A 自愈兜底（TASK-038/039 落地后冲突窗口极小）
├─ 是，多会话/多队友并行，不需要共享登录态
│    → autoProfile: true（B2，零心智）
├─ 是，固定几种身份（work/personal…）要在同一会话里切换
│    → profiles 配多套 userDataDir + 会话内 browser_profile use；跨进程加 defaultProfile（B1）
└─ DSH 与独立 MCP / 多个 MCP 进程并行
     → 各进程 DSH_BROWSER_DEFAULT_PROFILE=<不同名>（或独立 DSH_BROWSER_USER_DATA_DIR）
```

## 4. 任务板映射与依赖图

```
TASK-038 (A1 进程内驱逐) ─┐
TASK-039 (A2 锁回收) ─────┼→ TASK-040 (A3 错误结构化) ─┐
TASK-042 (B1 defaultProfile+派生) → TASK-043 (B2 autoProfile) → TASK-044 (B3 预警+文档) ─┤
                                                                              TASK-041 (双路线总回归+文档)
```

TASK-038/039 与 TASK-042 相互独立，可并行开工；TASK-041 扩为双路线收尾（全量测试 + lint + build 四闸门 + README 两章 + 设计文档标注，**不 commit**）。

## 5. 验收矩阵（TASK-041 执行）

| # | 场景 | 期望 |
|---|---|---|
| 1 | 两会话 × 同 default profile（B 未配） | idle>5min 自愈驱逐；保护路径结构化错误（TASK-038 用例） |
| 2 | 游离 Chromium 持锁 | 归属验证通过 → 自动回收启动成功；不匹配 → 结构化错误（TASK-039 用例） |
| 3 | 两会话 × defaultProfile=work/personal | 并行无冲突，目录落在派生路径，登录态各自持久 |
| 4 | 三会话 × autoProfile | 各自 session-xxx 目录；resume 延续；显式 profiles 优先 |
| 5 | DSH 与独立 MCP 并行 | 各自 defaultProfile（或独立 userDataDir）无互踢 |
| 6 | scope=shared + autoProfile | autoProfile 被忽略，单桶行为与 0.11 一致 |
| 7 | doctor | 共享 profile 预警出现；auto 目录清单正确 |
| 8 | 回归 | 既有 553 用例 + 新增用例全绿；biome lint；tsdown build |

## 6. 实施顺序建议

1. **第一批（并行）**：TASK-038 + TASK-039（路线 A 主修复，当天止疼）‖ TASK-042（路线 B1，纯增量）。
2. **第二批**：TASK-040（错误结构化，依赖 A 主修复的错误路径）→ TASK-043（autoProfile，依赖 042 的 binding/pinned 基建）。
3. **收尾**：TASK-044（doctor 预警 + 文档）→ TASK-041（双路线总回归 + README/设计文档）。

工作量估计：A 约 2 天、B1 约半天、B2 约 1 天、B3+收尾约 1 天，合计约 4.5 个工作日（单人）。
