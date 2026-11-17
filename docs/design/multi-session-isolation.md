# 设计方案:多会话浏览器隔离(Session-scoped Browser Namespaces)

| | |
|---|---|
| 状态 | **草案 v1 — 待评审** |
| 日期 | 2026-11-17 |
| 影响范围 | `src/browser/**`、`src/lib/{schema,config-schema,types}.ts`、客户端面板、README |
| 宿主侧改动 | **零代码改动**(仅契约确认,见附录 A) |
| 目标版本 | 0.12.0 |

---

## 1. 背景与问题

### 1.1 现象

同一 DSH 宿主进程内的多个会话(多对话、Agent Teams 队友)并发使用 `browser_*` 工具时互相串台:两个会话操作同一个 tab、`browser_tabs list` 混合双方标签、`browser_profile use` / `browser_close` 互相覆盖、人机协作原语(登录等待/审批/点选教学)互相吞掉对方的挂起状态、实时画面交替闪烁。

### 1.2 根因

浏览器会话状态全部是**进程级单例**(ES 模块级全局),不按调用方会话分桶。所有会话的工具调用共享同一份 `currentProfile` / `profileStates` / `activeId`:

| 全局状态 | 位置 | 会话语义 |
|---|---|---|
| `currentProfile` | `src/browser/session.ts:21` | ❌ 全局共享,`setCurrentProfile`(session.ts:626)A 切 B 跟着切 |
| `profileStates`(浏览器实例 + pages 表 + activeId) | `src/browser/session.ts:24` | ❌ 共享,`getPage()`(session.ts:530)永远返回全局 activeId 指向的页 |
| `namedContexts` | `src/browser/session.ts:461` | ❌ 共享 |
| `downloadsByProfile` / `historyByProfile` / `networkByProfile` | `session.ts:25/27/51` | ❌ 按 profile 名全局共享 |
| `lastFormFields` | `session.ts:31` | ❌ 共享 |
| `lastToolTouchAt` | `session.ts:177` | ❌ 共享(外部导航判定失真) |
| `pauseState` / `pendingConfirm` / `pendingLoginWait` / `pendingPick` / `toolInFlight` | `session/collaboration.ts:6-144` | ❌ 全局单槽,两个会话同时等登录会互相覆盖 |
| `recordingSteps` / `lastRecording` / `lastAgentActionAt` | `session/recorder.ts:9-77` | ❌ 共享 |
| `consoleLogsByProfile` 等 tracer 映射 | `session/tracer.ts:46-49` | ❌ 按 profile 名共享 |

已按 Page 分键的部分(`cache.ts` 的 `WeakMap<Page, …>`:refs/marks/navSeq/snapshot 缓存)**无需改动**,天然跟随页面归属。

### 1.3 为什么宿主不用改

宿主在每次工具调用时已经把调用方身份传给了插件(dsh-tools `contracts.d.ts:175-176`:`ToolExecutionInput.agent?: Agent`,"set by the agent loop";dsh-agent `types.d.ts:12-14`:`Agent.id: SessionId`;执行管线 `pipeline.js:471` 原样透传 `exec`)。插件侧 `ToolRunContext`(`src/lib/types.ts:23`)已声明并消费 `exec.agent?.session?.meta?.cwd`,链路验证通畅。**会话 id 就在手上,只是没用。**

---

## 2. 目标与非目标

### 目标

1. **G1 会话隔离**:每个调用方会话(DSH `SessionId`)拥有独立的浏览器命名空间:标签表、activeId、当前 profile、命名上下文、网络/访问历史、人机协作挂起状态。会话之间互不可见、互不干扰。
2. **G2 资源可控**:并发浏览器实例数量有上限;空闲会话的浏览器可回收;同 `userDataDir` 并发冲突给出结构化错误而非静默失败。
3. **G3 兼容可控**:提供 `scope: "shared"` 等价旧行为;`exec.agent` 缺失(MCP 模式、裸调用)自动落 `shared` 桶;公开导出符号不删除。
4. **G4 可观测**:doctor 能列出全部命名空间;实时画面可辨识当前跟随的会话;录制元数据带会话标记。

### 非目标

- 不做跨进程隔离(独立进程 = 天然隔离,维持现状:README 已有 MCP 并行指引)。
- 不改变单会话内部的工具语义与 `systemPrompt` 契约(对单个会话的使用体验零变化)。
- 首版不做同 profile 多会话的浏览器进程池化(列为 P3,见 6.4)。
- 不做面板端多会话并行画面(v2 再议,首版"跟随最近活跃会话"已满足排障需求)。

---

## 3. 假设(评审时请先确认)

1. 插件在同一宿主进程内服务多个会话(web 宿主进程内每个会话一个 Agent 对象),这是串台的根源,也是本方案的前提。
2. `exec.agent.id` 在 live 模型驱动路径上必有值;MCP 入口与回放数据流可能缺失 → 落 `shared` 桶。
3. 会话 resume 复用同一 `SessionId`,命名空间(含登录态)随之延续;宿主**没有**会话销毁回调,回收只能靠空闲 TTL。
4. 单会话内工具调用串行(agent loop 串行派发),命名空间内部不需要互斥锁。
5. 团队队友各自持有独立 `SessionId`,隔离自动生效,不需要专门的 team 感知逻辑。

---

## 4. 能力地图(Capability Map)

| 模块 id | 职责 | 依赖 |
|---|---|---|
| `ns-core` | 会话 key 解析、命名空间容器、AsyncLocalStorage 通道、注册表(含 userDataDir 占用登记) | — |
| `session-facade` | getPage/newPage/tabs/profile/context/cookies 按 ns 运作 | `ns-core` |
| `browser-lifecycle` | 每 ns 冷启、空闲回收(Reaper)、`maxBrowsers` 上限与驱逐 | `ns-core`, `session-facade` |
| `human-loop` | 人机协作原语按 ns 挂起;并发冲突结构化错误 | `ns-core` |
| `observability` | tracer/network/history/downloads 按 ns;doctor ns 视图;录制会话标记 | `ns-core` |
| `panel` | 实时画面跟随最近活跃 ns + 会话角标 | `observability` |

**构建顺序**:`ns-core` → `session-facade` → `browser-lifecycle` → `human-loop` → `observability` → `panel`。无环;每个模块可独立验收。

---

## 5. 方案选型

### 5.1 候选对比

| | A. 会话命名空间(本方案) | B. 宿主 per-session 插件 fiber | C. 仅串行锁 | D. 进程外 broker |
|---|---|---|---|---|
| 隔离强度 | 高(标签表/浏览器实例级) | 最高(彻底独立) | 无隔离,只防交错 | 高 |
| 资源开销 | N 会话最多 N 浏览器,有上限回收 | 同 A | 1 个浏览器 | 1 进程 + N 浏览器 |
| 宿主改动 | **零** | 大(改 cordis 装载模型) | 零 | 零(但部署复杂) |
| 插件改动 | 中(状态容器搬家 + 单一拦截点) | 中 | 小 | 大(IPC 协议) |
| 并行度 | 会话间真并行 | 会话间真并行 | 串行排队 | 真并行 |
| 风险 | 同 userDataDir 冲突需显式处理 | 侵入宿主核心,版本升级即碎 | 吞吞吐吐,不解决"抢 tab" | 新增运维面 |

**选 A**:不动宿主、隔离强度够、可灰度(`scope` 开关)、与 MCP 多进程模式正交。C 可作为 A 内的一个附加模式(`shared` + 占用提示),D 仅在用户已有独立进程实践(README 既有指引)时需要,不新建。

### 5.2 子选型:ns 如何传递到深层函数

| | B1. AsyncLocalStorage(推荐) | B2. 显式参数穿透 |
|---|---|---|
| 改动面 | 仅 `register.ts` 包装层 + `session.ts` 状态容器 | `session.ts` 门面 + `tools/*` 全部签名 |
| 可读性 | 隐式上下文,调试需工具 | 显式,一目了然 |
| 泄漏风险 | fire-and-forget 异步携带调用方 ns(可接受:本就属于该会话);定时器类必须显式传 ns | 无 |

**推荐 B1 起步**:工具调用串行、ns 生命周期与调用一一对应,ALS 语义完全匹配;把 `tools/*` 六百处调用的签名改动省下来。`node:async_hooks` 是内置模块,零依赖。P3 若团队觉得隐式上下文难维护,再做 B2 机械重构(编译器能兜底,风险低)。

---

## 6. 详细设计

### 6.1 会话身份与 ns key 解析(`ns-core`)

```ts
// src/browser/session/namespace.ts(新文件)
type NsKey = string; // SessionId 原文,或 "shared"

function resolveNsKey(exec?: ToolRunContext, config?: BrowserConfig): NsKey {
  if (config.scope === "shared") return "shared";          // 旧行为开关
  return exec?.agent?.id ?? exec?.transportSessionId ?? "shared"; // MCP/裸调用降级
}
```

- `scope: "session" | "shared"`,默认 `"session"`(**决策点 D1**)。
- key 优先级:`exec.agent.id`(DSH 宿主)> `exec.transportSessionId`(MCP HTTP,附录 B)> `"shared"`。
- key 即 DSH `SessionId` 原文;日志与面板展示取前 8 位(`session:16a73c76`)防刷屏。
- `nsRegistry: Map<NsKey, Namespace>` 全局注册表;另维护 `userDataDirOwners: Map<resolvedPath, NsKey>` 用于 6.4 的冲突检测。
- `AsyncLocalStorage<NsKey>`:`runInNs(key, fn)` 包住每次工具执行;`currentNs(): NsKey` 供 `session.ts` 门面读取(无 ALS 上下文时回落 `"shared"`——定时器/reaper 显式持 key,不走 ALS)。

### 6.2 数据模型与状态迁移清单

```ts
interface Namespace {
  key: NsKey;
  currentProfile: string;                       // 原 session.ts:21,每会话一份
  profiles: Map<string, ProfileState>;          // 原 profileStates,每会话一份
  namedContexts: Map<string, NamedContext>;     // 原 session.ts:461
  savedForms / lastFormFields;                  // 原 session.ts:31
  lastToolTouchAt: number;                      // 原 session.ts:177(外部导航判定 + idle 计算)
  collaboration: { pauseState, pendingConfirm, pendingLoginWait, pendingPick, toolInFlight };
  recording: { steps, lastRecording, lastAgentActionAt };   // 原 session/recorder.ts
  createdAt: number; lastTouchAt: number;       // Reaper 用
}
```

- `ProfileState` 本体结构不变;`downloadsByProfile` / `historyByProfile` / `networkByProfile` / tracer 的四张 by-profile 映射**搬进 `ProfileState` 字段**(原"按 profile 名分键"在多会话下会串,改为物理归属)。
- `cache.ts` 的 `WeakMap<Page, …>` 不动。
- `screenshot.ts:lastScreenshotDir`、`doctorProbe`、`rerunHandler` 保持全局(纯环境派生,无会话语义)。
- 录制文件库(`$DSH_HOME/.dsh-browser/recordings/*.json`)保持全局共享 + 每条加 `sessionId` 元数据;**回放永远在调用方 ns 内执行**。

### 6.3 调用链改造(单一拦截点)

`register.ts` 的 `register(def)` 包装层是所有工具调用的唯一必经点(现打点/审批/录制都在这):

```ts
def.execute = async (args, exec) => {
  const nsKey = resolveNsKey(exec, config);
  return runInNs(nsKey, () => wrappedOriginal(args, exec));
};
```

包装层内部读全局的 `currentProfile` / `activePage()` 改为经 `currentNs()` 解析;`session.ts` 门面(`getPage`/`newPage`/`tabList`/`launchProfile`/`closeBrowser`/`stateOf`)函数签名**不变**,内部 `stateOf()` 改读 `nsRegistry.get(currentNs())`。`tools/*` 六个文件的调用代码零改动。

`src/lib/types.ts` 的 `ToolRunContext` 补充声明:`agent?: { id?: string; session?: { meta?: { cwd?: string } } }`(宿主实际已传,类型对齐即可)。

`export let currentProfile` 保留导出(语义收窄为 shared 桶的当前值)并标注 deprecated,避免破坏下游 import。

### 6.4 浏览器生命周期与资源治理(`browser-lifecycle`)

1. **每 ns 冷启**:会话首次触碰浏览器时按其 `currentProfile`(默认 `"default"`)走现有 `launchProfile`,互不影响。
2. **同 `userDataDir` 并发(首版策略)**:`launchProfile` 前查 `userDataDirOwners`;已被其他 ns 占用 → 抛结构化错误:
   `dsh-browser: 持久化目录 <path> 正被会话 <short-id> 使用。请为并发会话配置独立 profiles.userDataDir,或设 scope:"shared" 串行共用。`
   Chromium SingletonLock 跨进程本来就拦第二家,这里把"进程内第二家"也变成一句话可诊断(**决策点 D3**:v1 报错 vs 直接做池化)。
3. **池化(P3 预留,首版不实现)**:浏览器/上下文由"启动身份"(channel+executablePath+userDataDir 的哈希)全局持有,ns 只持有自己的标签注册表;`browser_close` 语义 = 关自己标签,引用计数归零才杀进程。数据模型(标签表在 ns、进程在池)已按此预留。
4. **Reaper**:60s 周期扫描 `nsRegistry`;`browserIdleTtlMs`(默认 30 分钟,0=不回收)到期的 ns 关闭其浏览器(保留 Namespace 元数据,下次调用冷启)。idle 计算 = `now - max(lastTouchAt, 挂起的人机等待开始时间)`;**有人机协作挂起(pause/login-wait/pick/confirm)的 ns 永不回收**。
5. **上限**:`maxBrowsers`(默认 4)。新启动超限时驱逐"最久 idle 且无挂起"的 ns 浏览器;全部不可驱逐 → 结构化错误列出各 ns 的占用与 idle 时长。

### 6.5 人机协作原语的会话语义(`human-loop`)

`pauseState` / `pendingConfirm` / `pendingLoginWait` / `pendingPick` 从全局单槽迁入 `Namespace.collaboration`:

- 每个会话可以独立挂起登录等待/审批/点选教学,互不吞并。
- **面板侧唯一性约束**:同一时刻面板只服务一个"等待人工"的会话(首版按 lastActive 路由)。第二个会话发起人工等待时返回结构化错误:`dsh-browser: 会话 <A-short-id> 正在等待人工操作(登录等待/审批),请先在面板完成或让其取消后再试`。
- `browser_pause_for_human` / `browser_wait_for_login` 的轮询条件天然限定在调用方 ns 的页面上。

### 6.6 实时画面与面板(`panel`)

- 跟随策略:全局 `ScreencastManager` 不动(仍是"喂页面"),喂入方改为"最近活跃 ns 的活动页"(比较各 ns `lastTouchAt`);`setCurrentProfile`/`registerTabPage` 的通知点改为通知自己的 ns,由一个 `panelFocus()` 汇总函数决定最终喂入页。
- 画面角标:面板缩略图与大图叠加 `session:<id8>` 标识,避免"不知道在看谁"。
- v2(不在本版):面板会话下拉切换、多画面墙。

### 6.7 观测与落盘(`observability`)

- `sessionTracer` 四张 by-profile 映射迁入 `ProfileState`;`browser_report` 汇总时按 ns 输出。
- `browser_network` / 访问历史 / 下载记录随 `ProfileState` 归 ns,`browser_network` 等查询类工具天然只看到本会话的。
- `browser_doctor` 新增 `namespaces` 区块:每个 ns 的 key(short)、currentProfile、标签数、idle 时长、浏览器 channel、是否挂起人机等待。
- 截图/下载目录**首版不改**(全局目录,文件名带时间戳,碰撞概率低;目录改动会破坏既有面板/清理假设)。列为 v2 可选:`<dir>/<ns8>/`。

### 6.8 配置面

`src/lib/schema.ts` + `config-schema.ts` + GUI 即时表单新增:

```yaml
scope: session          # session(默认)| shared(等价 0.11 旧行为)
maxBrowsers: 4          # 并发浏览器上限
browserIdleTtlMs: 1800000  # 空闲回收,0 = 不回收
```

- volatile 字段:`scope` / `maxBrowsers` 即时生效;`browserIdleTtlMs` 即时生效。三个都不属于 launch 期参数,不触发浏览器冷启。
- **MCP 环境变量零代码生效**:`configFromEnv`(`src/mcp.ts:35`)按 `BROWSER_CONFIG_SCHEMA` 类型自动解析 `DSH_BROWSER_*` 环境变量,camelCase 转换已验证(`max_browsers→maxBrowsers`、`idle_ttl_ms→idleTtlMs`),schema 声明后 `DSH_BROWSER_SCOPE` / `DSH_BROWSER_MAX_BROWSERS` / `DSH_BROWSER_IDLE_TTL_MS` 即可用,`src/mcp.ts` 无需改动。
- README:新增「多会话并行」章节(与既有「与 DSH 并行运行的注意」互补)。

### 6.9 兼容性

| 场景 | 行为 |
|---|---|
| `scope: "shared"` | 所有调用落 shared 桶 = 0.11 行为逐位一致(回归基线验证) |
| MCP 入口(stdio,`exec.agent` 缺失) | 落 shared 桶 = 现状 |
| MCP 入口(Streamable HTTP 多客户端) | `transportSessionId` 分桶;显式 `scope: "shared"` 则保留 0.11 语义(附录 B.5) |
| 旧版本录制回放 | 录制文件全局共享,步骤在调用方 ns 执行,回放体验不变 |
| 会话 resume | 同 SessionId → 命名空间与登录态延续 |
| 团队队友 | 各自 SessionId → 天然隔离,零额外逻辑 |
| 公开导出 | 不删符号;`currentProfile` 标注 deprecated |

---

## 7. 测试策略

- 框架沿用 vitest(`pnpm test` = `vitest run`),闸门沿用 `pnpm verify`(typecheck + lint + test + build)。
- **回归基线先行**:改造前在 `scope=shared` 下跑通全量现有测试作为黄金基线;P0 验收标准 = 基线全绿 + 行为逐位一致。
- 新增测试(全部用 fake `exec` 对象 `{ agent: { id } }` 驱动,无需真实浏览器,复用现有 test/ 的 mock Page 手法):

| 测试文件 | 覆盖点 |
|---|---|
| `namespace.test.ts` | key 解析矩阵(session/shared/缺失/scope 开关/transportSessionId fallback)、ALS 传播、定时器路径不走 ALS |
| `session-isolation.test.ts` | 双会话交错:tabs 互不可见、A 的 open 不改 B 的 activePage、profile use 互不影响、network/history 隔离 |
| `lifecycle.test.ts`(fake timers) | TTL 回收、人机挂起豁免回收、maxBrowsers 驱逐与报错、userDataDir 占用冲突 |
| `human-loop.test.ts` | 双会话并发登录等待/审批的隔离与面板冲突结构化错误 |
| `doctor.test.ts` 扩展 | namespaces 区块 |

---

## 8. 里程碑

| 阶段 | 内容 | 验收 |
|---|---|---|
| **P0 等价改造** | `ns-core` + 状态容器搬家 + register 拦截点,`scope` 默认 `"shared"` 发 | 现有全量测试全绿;行为与 0.11 一致;可独立合入 |
| **P1 隔离生效** | `scope` 默认 `"session"`;per-ns 协作原语;userDataDir 冲突检测;Reaper + maxBrowsers | 第 7 节新增测试全绿;双会话手工验收(两个对话并发操作互不干扰) |
| **P2 可观测** | doctor ns 视图;画面角标;录制 sessionId 元数据;README 多会话章节 | doctor 能回答"现在有几个会话占着浏览器、各在什么页面" |
| **P3(可选)** | 同 profile 池化 + 引用计数;面板会话切换器;B2 显式传参重构 | 按需立项 |

细粒度任务(每任务 ≤5 文件、带验收与验证命令)在方案批准后拆入工作区任务看板。

---

## 9. 风险与缓解

| 风险 | 缓解 |
|---|---|
| N 会话 × N Chromium 内存放大 | `maxBrowsers` 上限 + TTL 回收;doctor 暴露占用 |
| ALS 隐式上下文被误用(定时器路径读到错误 ns) | 定时器/reaper 强制显式持 key;`currentNs()` 在无 ALS 上下文时回落 shared 并在 debug 日志告警 |
| 默认行为变更惊现网用户 | 决策点 D1;发版说明显著标注;`scope: "shared"` 一行回退 |
| 同 userDataDir 双会话报错被误解为 bug | 错误文案带三条出路(独立 profile / scope=shared / 错峰) |
| 面板单槽人机等待限制并发人工流 | 结构化错误即时反馈;v2 多槽 |
| tracer/report 聚合口径变化 | report 按 ns 分组输出,总量 = 各 ns 之和,保留汇总行 |

---

## 10. 成功标准

1. 双模拟会话交错调用:标签表互不可见、activePage 互不抢夺、profile 切换互不影响(自动化测试覆盖)。
2. `scope=shared` + MCP 模式行为与 0.11 逐位一致(黄金基线)。
3. 同 `userDataDir` 并发第二个启动者收到含指引的结构化错误,非静默失败。
4. 空闲 TTL 到期浏览器进程退出、再次调用冷启成功;挂起人机等待的会话不被回收。
5. `pnpm verify` 全绿;新增测试 ≥5 个文件全部通过。
6. 面板实时画面角标可辨识当前跟随会话。
7. 单会话用户体验零变化(工具名、参数、返回结构不变)。

---

## 11. 边界

- **Always**:改动前建立 shared 黄金基线;每阶段结束跑 `pnpm verify`;新配置进 schema 并补 `config-schema.test.ts`;错误一律结构化(带出路指引)。
- **Ask first**:默认 scope 取值;同 userDataDir 策略(报错 vs 池化);截图/下载目录是否按 ns 分子目录;面板交互改动。
- **Never**:不引入新运行时依赖(`node:async_hooks` 为内置);不删除公开导出符号;不在方案定稿前触碰 `confirmGate` 语义;不在 shared 桶内偷偷改行为。

---

## 12. 决策点(请拍板)

- **D1 默认 scope**:`"session"`(本方案推荐,发版说明标注)vs 首发 `"shared"` 下版再切。
- **D2 ns 传递方式**:ALS(推荐,改动小)vs 显式参数穿透(更显式)。
- **D3 同 userDataDir 并发**:v1 结构化报错(推荐)vs 直接实现池化。
- **D4 资源参数默认值**:`maxBrowsers=4`、`browserIdleTtlMs=30min` 是否合适。
- **D5 面板人工等待单槽**:首版是否接受(冲突时报错)。

---

## 附录 A:宿主侧契约备忘(零改动结论)

- `ToolExecutionInput.agent?: Agent` — "The agent on whose behalf the call runs (set by the agent loop)" — `@deepseek-ai/dsh-tools/lib/types/contracts.d.ts:175-176`
- `ToolRunContext extends ToolExecution` 透传至工具 `execute(args, exec)` — 同文件 `:231`;执行管线 `@deepseek-ai/dsh-tools/lib/pipeline.js:471` `tool.execute(exec.arguments, exec)`
- `Agent.id: SessionId` — `@deepseek-ai/dsh-agent/lib/types/types.d.ts:12-14`;resume 不变
- 插件已消费 `exec.agent?.session?.meta?.cwd`(`src/lib/types.ts:23-31`)→ 链路现成可用
- 宿主侧唯一建议动作:把 `exec.agent.id` 写入插件开发契约文档,作为"有状态插件分区状态"的标准 key

---

## 附录 B:MCP 入口兼容性(可行性结论:可行,且是兼容性最好的消费方)

### B.1 装配链路:与宿主共用同一包装层,拦截点自动生效

MCP 入口的工具集合不是独立拼装的——`collectToolDefinitions`(`src/mcp.ts:66-91`)用 shim `ReefContext` 调用的就是 **同一个 `registerTools`**。也就是说:审批闸、打点、录制包装与本方案的 ALS 拦截点(`register.ts` 的 `def.execute` 包装层)在 MCP 模式下**自动生效**,`src/mcp.ts` 的调用链(`executeWithTimeout` → `def.execute(args, exec)`)零改动。

### B.2 exec 形状与降级路径

MCP CallTool handler 构造的 exec(`src/mcp.ts:211-214`)为 `{ signal: extra.signal, cwd: process.cwd() }`,**无 `agent` 字段** → `resolveNsKey` 落 `"shared"` → 单命名空间 = 0.11 现行为逐位一致。stdio 部署完全无感。

### B.3 部署形态矩阵

| MCP 部署形态 | 进程模型 | 改造前 | 改造后 |
|---|---|---|---|
| **stdio 一客户端一进程**(主流用法,`dsh-browser-mcp` bin) | 1 客户端 = 1 进程 = 1 浏览器 | 天然完全隔离 | 行为逐位不变,零影响 |
| **Streamable HTTP 单进程多客户端** | 1 进程服务 N 客户端 | 串台(同插件模式问题) | `extra.sessionId` 做 ns key → 真隔离 |
| 跨进程同 `userDataDir` | N 进程争 1 profile | Chromium SingletonLock 拦截(README L328) | 维持 + 结构化错误(6.4 策略同样覆盖此路径) |

HTTP 模式的增强量:SDK 的 `RequestHandlerExtra.sessionId?: string` 现成可用(`@modelcontextprotocol/sdk/dist/esm/shared/protocol.d.ts:185`,"The session ID from the transport";stdio 下为 undefined)。改动 = mcp.ts 的 exec 构造处多传一个字段 `transportSessionId: extra.sessionId` + `src/lib/types.ts` 声明该可选字段,约 5 行;`resolveNsKey` 的 fallback 链已按此设计(6.1)。

### B.4 MCP 既有降级面不受影响

- 人机协作:MCP 模式本就 fast-fail(README L330),per-ns `collaboration` 在 shared 单桶下 = 现状。
- 面板/点选教学/实时画面:MCP 模式本来就没有面板,不涉及。
- 录制/回放:文件库全局共享 + 步骤在调用方 ns 执行,MCP 下所有调用同桶,行为不变。

### B.5 一个需要写进 README 的部署建议

Streamable HTTP 多客户端部署应显式 `DSH_BROWSER_SCOPE=session`(或依赖默认值);若用户显式设 `scope=shared` 且多客户端并发,行为与 0.11 相同(会串台)——这是"兼容模式"的明示语义,非缺陷。stdio 单客户端无需任何配置。
