# 启动冲突两级自愈设计方案

> 状态：✅ 已实施（2026-11-19,TASK-038/039/040 全部落地,605 用例全绿）
> 关联任务：TASK-038（进程内占用自愈）、TASK-039（SingletonLock 残留自愈）、TASK-040（错误结构化）、TASK-041（回归与文档）
> 关联设计：`multi-session-isolation.md` 6.4（决策点 D3：v1 报错 vs 池化，池化仍为 P3 预留）
>
> **增补(2026-12-08,第 8 节)**:线上仍高频出现「profile 被另一个会话的 Chrome 占用」,
> 补齐两级自愈的两个留白 —— 跨进程空闲接管(占用账本)与进程内僵尸登记 GC,见 §8。

## 0. 问题与目标

### 症状
多会话使用时频繁出现「浏览器会话被别的进程占用」，agent 拿到失败后放弃 dsh-browser 工具、改用用户仓库自带 Playwright，浏览器工具形同虚设。

### 两层根因

| 层 | 机制 | 触发场景 | 现状 |
|---|---|---|---|
| 进程内 | scope=session 下所有 namespace 共用 profile "default" → 同一 `~/.dsh-browser/profile` userDataDir，`userDataDirOwners` 登记先到先得 | 会话 A 用完浏览器未关（idle 可达 30 分钟才被 Reaper 回收），会话 B 启动即吃 `userDataDirOccupied` | 有结构化错误但无自愈；容量闸只在打满 `maxBrowsers` 时才驱逐 |
| 跨进程 | 宿主被强杀后 Playwright Chromium 变游离进程，持有 SingletonLock | `launchPersistentContext` 启动即报 `Failed to create a ProcessSingleton`，所有启动候选全灭，聚合错误淹没首因 | doctor 可诊断（`checkSingletonLock`）但只诊断不自愈 |

### 目标
1. 上述两类场景 90% 以上零干预自愈，agent 无感。
2. 不能自愈时，错误对象带 `code` + 占用方身份 + 第一行即可执行的修复命令，杜绝 agent 回退仓库 Playwright。
3. **安全红线：绝不误杀用户主力浏览器或任何非本 profile 的进程。**

### 非目标
- 池化（设计文档 P3 预留，数据模型已按「标签表在 ns、进程在池」预留，本方案不动）。
- 跨进程排队等待（第二个跨进程请求方仍直接失败/自愈，不排队）。
- `scope: shared` 行为改造。

---

## 1. 自愈一：进程内空闲占用驱逐（TASK-038）

### 触发点
`launchProfile`（`src/browser/session.ts` L455-470）现有 `userDataDirOwners` 检查处，在抛 `userDataDirOccupied` 之前插入自愈。

### 判定（全部满足才驱逐占用方 ns）

| 条件 | 取值来源 | 理由 |
|---|---|---|
| 占用方 ≠ 本 ns | `userDataDirOwnersOf()` | 同 ns 重启自己目录（崩溃自愈/profile 回切）走既有路径 |
| 无人工挂起 | `!hasPendingHumanWait(owner)` | 用户正挂在登录等待/审批，绝不能抽走浏览器（与 Reaper、容量闸同口径） |
| 无在途调用 | `owner.collaboration.toolInFlight === 0` | 长时 `browser_eval`/`browser_wait` 期间不能从脚下关浏览器 |
| idle ≥ 5 分钟 | `nsIdleMs(owner, now) >= dirEvictGraceMs(config)`(= min(5min, idleTtlMs)) | 宽限期：占用方可能「刚用完正在思考下一步」——agent 的思考常超过 1 分钟，60s 会误驱逐对端仍在任务中的浏览器；也防两会话快速交替时互关 |

### 动作
`await closeNamespace(owner)`（非 force；因 `toolInFlight === 0`，在途阻断不会触发）。关闭失败 catch 后落回原 `userDataDirOccupied` 结构化错误，行为不劣于现状。

### 判定逻辑抽取
容量闸（L417-440）已有一套「无挂起 + 无在途 → 可驱逐」筛选，抽成公共谓词（如 `evictableNamespace(ns, now, graceMs)`），容量闸传 `graceMs=0`（维持现行为），目录自愈传 `graceMs=60_000`，两处口径不再漂移。

### 决策点 D1/D5：宽限期取 5 分钟常量（**评审后由 60s 上调**）
- 初版取 60s，代码评审指出代价不对称：误驱逐 = 对端丢掉标签页/已填表单（不可恢复），误拒 = 本方一条可重试的清晰报错。而 agent 两次工具调用之间的思考常超过 1 分钟。
- 最终取 5 分钟，并 `min(5min, idleTtlMs)`：配置把回收周期调短时，Reaper 反正会先回收，自愈宽限无需更长。仍不进 config（避免配置面膨胀），常量置于 `session/eviction.ts`。

### 竞态与边界
- **ping-pong**：A 驱逐 B 后 B 下次调用又驱逐 A（A 也 idle>60s）→ 可接受：每次驱逐都要求 60s idle，活跃交替的实际效果是「输家冷启」，不会抖动。
- **与 Reaper 竞态**：Reaper 周期 60s 也在 `closeNamespace`，幂等（关闭已关浏览器为 no-op + catch）。
- **顺序**：容量闸先跑（其驱逐会顺带释放目录占用，既有注释 L447-449），本自愈在其后，互不干扰。

### 测试（`test/lifecycle.test.ts` 扩展）
1. 占用方 idle>5min 无挂起无在途 → 启动成功、占用方浏览器被关、所有权转移。
2. 人工挂起 / 在途调用 / idle 未达宽限 三条保护路径 → `code=userDataDirOccupied` 错误文案不变。
3. 同 ns 重启自己目录 → 不触发自愈（既有用例回归）。
4. `closeNamespace` 抛错 → 落回原错误（注入故障）。

---

## 2. 自愈二：跨进程 SingletonLock 残留回收（TASK-039）

### 锁形态（探活逻辑从 doctor `checkSingletonLock` 抽到共享模块 `src/browser/session/singleton.ts`）

| 平台 | 形态 | 解析 |
|---|---|---|
| macOS/Linux | `SingletonLock` 符号链接 → `hostname-pid` | `readlink` 取 pid |
| Windows | `SingletonLock` 普通文件，内容为纯数字 pid | 读文件取 pid（仅探活，不自动回收，见 D3） |

探活返回 `{ held, pid?, lockPath, stale }`；doctor 与 launch 共用，行为不回退（`test/doctor.test.ts` 既有断言保绿）。

### 归属验证（kill 的前置双条件，全部满足才动手）

1. **userDataDir token 精确匹配**：命令行 argv 含 `--user-data-dir=<resolve 后的目录>` 原文 token。`launchPersistentContext` 与临时目录 launch 都会传此参数，但只有指向**我们这个 profile 目录**的进程才匹配——用户主力 Chrome 指向自己的 profile，永远不命中。
2. **Chromium 家族**：可执行文件路径 basename 命中 `/chrom(e|ium)|edge|chrome-for-testing/i`。

命令行读取：macOS `ps -p <pid> -o command=`；Linux `/proc/<pid>/cmdline`（NUL 分隔）。**任一环节失败（spawn 被沙箱拒绝、命令不存在、输出为空）→ 不杀，降级为结构化错误**——绝不凭「锁存在 + pid 存活」就动手。

### 回收流程（状态机）

```
锁存在且 pid 存活
  → 读命令行验证双条件
      失败/不可读 → 抛 code=singletonLockOccupied（原因注明）
      通过 → SIGTERM
        → 轮询 250ms×≤5s：锁消失 或 kill(pid,0) 抛 ESRCH → 成功，继续正常启动
        → 超时 → SIGKILL → 再轮询 ≤2s
            → 成功 → 继续启动
            → 仍未退 → 放弃，抛结构化错误（TERM+KILL 都失败的进程必有蹊跷，不硬刚）
```

TERM 优雅退出时 Chromium 自删锁；KILL 留下的 stale lock 由 Chromium 启动时自动接管（本次实测验证过这条路径）。

### 安全论证
- 该 profile 是 dsh 私有目录，主力浏览器 token 不匹配 → 结构性不可能误杀。
- pid 复用窗口：读命令行与 kill 间隔毫秒级，且复用者必须恰好是「同 userDataDir 的 Chromium」才满足双条件——实际不可构造。
- 本进程自身是 node，token 不匹配，不可能自杀。
- Windows（D3）：无可靠命令行读取面，v1 直接结构化错误，不做自动回收。

### 决策点 D2：TERM 超时 5s、KILL 后等待 2s
- 依据：Chromium 收 TERM 的正常退出在 1~2s 内；5s 已是 2.5 倍余量。过长会拖慢「启动即自愈」路径（此路径在 `browser_open` 关键链路上）。
- 备选：TERM 3s（更激进）/ 10s（更稳但慢）。可先 5s 上线看数据。

### 注入点与测试
`setSingletonProbe(fn)` 仿 doctor 的 `setDoctorProbe` 模式，测试注入假 pid/命令行/锁状态。用例矩阵：
1. 匹配残留 → TERM 后锁释放，启动成功。
2. TERM 超时 → KILL 兜底成功。
3. TERM+KILL 都超时 → 结构化错误（原因=回收超时）。
4. 命令行不匹配（模拟用户 Chrome）→ 不 kill，错误（原因=归属不明）。
5. 命令行不可读（spawn EPERM）→ 不 kill，错误（原因=无法验证）。
6. win32 → 直接错误（原因=平台不支持）。
7. 无锁 → 零开销路径（一次 readlink，无 spawn）。

### doctor 联动
`singleton-lock` 检查 detail 追加一句：「已验证归属的残留锁将在下次启动时自动回收」/「无法验证归属，建议人工确认后 kill -TERM <pid>」。

---

## 3. 自愈兜底：错误结构化（TASK-040）

自动恢复不可行时（占用方受保护 / 归属验证失败 / 回收超时），错误必须第一行可执行。

### 错误对象形状

```ts
// 跨进程锁
err.code = "singletonLockOccupied";
err.lockPid = 2025;
err.lockPath = "/Users/.../profile/SingletonLock";
err.reason = "归属不明" | "回收超时" | "平台不支持" | "无法验证";
// 消息首行：
// dsh-browser: userDataDir <path> 的 SingletonLock 被进程 <pid> 占用且无法安全回收（<原因>）。
// 立即修复：确认该进程非你的主力浏览器后执行 kill -TERM <pid> 再重试；
// 或为并发会话配置独立 profiles.userDataDir / 设 scope:"shared"。

// 进程内占用（既有，补齐确认）
err.code = "userDataDirOccupied"; err.occupiedBy = <nsKey>; err.userDataDir = <abs>;
```

### 兼容性
- 聚合错误（L529-533）在检测到 ProcessSingleton/"has been closed" 且探活确认仍被占用时**改抛**上述结构化错误（候选失败明细保留在消息体中，`launch-failure-report.test.ts` 的「首因不被吞」断言不回归）。
- 探活正常（非锁问题）→ 维持现有聚合错误，零变化。

---

## 4. 风险清单

| 风险 | 缓解 |
|---|---|
| 误杀用户浏览器 | 双条件验证（精确 token + 进程名）；任何验证环节失败一律不杀 |
| 误杀**另一个存活实例**正在用的浏览器 | 第三条件：孤儿判定（ppid 已死/为 1/为本进程）；父进程读不到 → 拒绝回收（D9） |
| 沙箱内 `ps` 被拒（spawn 同步抛 EPERM） | `runPs` try/catch 兜底 → 返回 null → 结构化错误（评审实测命中的真实缺陷） |
| PID 复用导致误杀 | 发信号前比对启动时刻（`ps -o lstart=` / `/proc/<pid>/stat` 第 22 字段），不一致即放弃（D9 同批加固） |
| 跨主机共享 HOME | 锁里 host ≠ 本机 → 直接拒绝（`cross-host`），不在本机对他人 PID 做存活判断 |
| 自家子进程被 SIGTERM 后留僵尸句柄 | ①启动前先关闭本 profile 句柄与「本 ns 其他 profile 认领同目录」的句柄；②`context.on("close")` / `browser.on("disconnected")` 断连自愈置空（重启门恢复） |
| 驱逐他 ns 活跃浏览器 | 三重保护（挂起/在途/5min idle），且只驱逐「最近 5 分钟完全没动过」的会话 |
| ps 被沙箱禁用（本次评审现场就遇到） | 降级为结构化错误并提示人工 kill——正是本方案要消灭的「agent 无路可走」场景的兜底 |
| 启动关键链路变慢 | 无锁路径只加一次 readlink；有锁路径最多 +7.5s（极端 TERM+KILL 超时），正常 ≤1s |
| 测试抖动 | 全部走注入点 + 显式时间参数，无真实 sleep |

---

## 5. 决策点汇总（✅ 已拍板 2026-11-19,全部按推荐值落地）

| # | 决策 | 拍板结果 | 备注 |
|---|---|---|---|
| D1 | 进程内驱逐宽限期 | ✅ 5 分钟常量 `DIR_EVICT_GRACE_MS`（`min(5min, idleTtlMs)`） | 评审后由 60s 上调;不进 config |
| D2 | TERM 超时 + KILL 后等待 | ✅ 5s / 2s | 轮询间隔 250ms |
| D3 | Windows 自动回收 | ✅ 不支持,直接结构化错误 | 原因=平台不支持 |
| D4 | 驱逐留痕 | ✅ debugLog(`DSH_BROWSER_DEBUG=1` 门控 stderr) | doctor namespaces 区块本就展示占用 |
| D5 | 宽限期取值 | ✅ 5 分钟（见上） | 60s 曾因误驱逐风险被否 |
| D9 | 跨进程回收的额外前置条件 | ✅ **必须确属孤儿**（父进程已消失/为 1/为本进程）；跨主机锁、PID 复用、token 归一均单列判据 | 评审发现：仅凭命令行会把「另一个存活实例正在用的浏览器」杀掉 |
| D10 | 错误文案按原因分档 | ✅ `reasonCode` 8 档；`owned`/`owner-mismatch`/`unverifiable`/`orphan-unknown`/`cross-host`/`pid-reused` **不给** kill 指令 | 评审发现：统一附 `kill -TERM` 等于让 agent 完成代码刚拒绝的破坏 |

## 6. 实施顺序与工作量

TASK-038（约半天）→ TASK-039（约 1 天，注入点 + 跨平台）→ TASK-040（约半天）→ TASK-041（约半天，全量测试 + lint + build 四闸门 + README/设计文档，**不 commit**，遵守 AGENTS.md）。

## 7. 手工冒烟清单（自动化无法覆盖真实 Chromium 生命周期时执行）

单测的进程探测是注入的；真实 `ps` / `/proc` 路径与真实 Chromium 的锁行为需手工验证一次：

1. `autoProfile: false`、`userDataDir: ~/.dsh-browser/profile`，让会话 A 打开任一页面（`browser_open`）。
2. 找到 A 所在宿主进程 PID，`kill -9` 它 → Playwright 启动的 Chromium 变孤儿，`SingletonLock` 仍指向它。
3. 在**另一个** DSH 会话执行 `browser_open`：
   - 期望：自动识别孤儿并回收，启动成功；`DSH_BROWSER_DEBUG=1` 时 stderr 出现 `SingletonLock 残留回收:reclaimed-term`。
   - 若父进程信息读不到（沙箱）：期望 `code=singletonLockOccupied`，reason 含「无法判定是否游离」，**不应**出现裸 `EPERM` 错误。
4. 反向验证（不得误杀）：另开一个独立 MCP 进程，与 DSH 配**同一** userDataDir 且都保持运行 →
   第二个进程 `browser_open` 应抛 `code=singletonLockOccupied`、`reasonCode="owned"`，
   消息含「请勿 kill」且**不含** kill 指令，第一个进程的浏览器**仍然存活**。
5. 崩溃自愈：浏览器窗口被手动关闭（或模拟崩溃）后，同一会话再次 `browser_open` 应能自行重启，
   而不是永久报 `activeTabClosed`。
6. `browser_profile use` 切换：旧 profile 的浏览器应被关闭、其 userDataDir 占用释放；
   另一个会话借用该目录时不应把当前 profile 的浏览器连带驱逐。

---

## 8. 增补(2026-12-08):跨进程空闲接管(占用账本) + 僵尸登记 GC

### 8.0 残留问题(0.13 上线后用户实测仍高频复现)

| 场景 | 0.13 行为 | 症结 |
|---|---|---|
| 跨进程冲突,占用方是**另一个存活实例**的会话 | `orphanVerdict=owned` → 结构化报错(D9 红线) | 占用方会话多数早已空闲,但「对方是否活跃」跨进程不可见 —— 进程内有 5 分钟空闲驱逐,跨进程只能干等,**每次都要人工介入** |
| 进程内,占用方浏览器**已崩溃/外部关闭** | 断连自愈只清句柄,`userDataDirOwners` 登记残留 → 后续会话查到占用 | 占用真值已消失(锁随 Chromium 死亡变 stale),却要等驱逐宽限(5min)或 Reaper(30min);占用方不可驱逐(挂起/在途)时**误报 occupied** |

### 8.1 自愈三:跨进程空闲接管(占用账本,`session/lease.ts`)

把「占用方是否活跃」变成跨进程可见信号:launch 成功后在 userDataDir 内写
`dsh-browser-lease.json`(`{v:1, pid, host, nsKey, profile, startedAt, touchedAt}`,
临时文件 + rename 原子落盘);持有方进程 30s 心跳,并在 noteToolStart / 人工挂起
登记时即时推进(保护信标),**仅在会话活跃或受保护(人工挂起/在途调用/idle<30s)
时推进 touchedAt** —— 与进程内驱逐口径互补:空闲中的会话不再推进,竞争方按
`now - touchedAt ≥ DIR_EVICT_GRACE_MS` 判可接管。信标把「占用方恰在宽限临界恢复
活动」的保护盲窗从心跳周期(30s)压到竞争方「读判 → TERM」之间的毫秒级。

**pid 同源不变量(评审 C1)**:账本 pid 必须是 Chromium 子进程 —— 竞争方按
SingletonLock 解析出的**浏览器** pid 比对账本,写宿主 pid 会让接管判据永不命中。
取值:Playwright `browser.process()` 优先(公开类型未声明,结构化窄类型访问),
回落锁探活(与竞争方同一来源,天然一致);仍取不到则不登记账本(竞争方回落
owned,安全方向)。曾有实现误写宿主 pid、测试用假 pid 把「锁持有者」与「账本
写入者」捏合成同一进程而全绿 —— 回归守卫:lifecycle 用例注入「存活且 ≠ 宿主」的
浏览器 pid,断言 `lease.pid === 浏览器子进程 pid`。

接管点:`reclaimStaleSingleton` 的 `owned` 分支(孤儿判定之前命令行归属验证之后),
账本满足「本机 + pid 与锁 pid 一致 + 空闲 ≥ 宽限(可经 `idleGraceMs` 注入)」→
放行既有 TERM→KILL 路径。竞争方多进程并发接管时互斥由 SingletonLock 本身兜底
(输家的候选循环失败走 L558 结构化兜底,不排队仍是既定非目标)。已知残留竞态
(ms 级,概率可忽略,后果同为「对端冷启重试」):① 竞争方「读账本判空闲 → TERM」
窗口内占用方会话恰好恢复活动(信标已把窗口压到毫秒级);② pid 精确复用 + 竞争方
恰在「新锁已建、新账本未写」的窗口读账本,采信旧一代账本。两者后果均为被杀方走
既有断连自愈重置句柄、下次调用冷启重试,与进程内驱逐的「输家冷启」语义一致。
`releaseLease` 按 pid + startedAt 比对代际:被接管方晚到的断连事件不会误删接管方
刚写入的新账本。

安全边界(账本只是**附加**判据,不能扩大 kill 面):
- kill 目标仍是锁 pid,且必须先通过精确 `--user-data-dir=` token + Chromium 家族验证;
- 账本缺失/损坏/未知版本/非本机 host/pid 与锁不一致 → 一律回落 `owned` 报错;
- 人工挂起(登录等待等)期间心跳持续推进 → 正在等用户操作的会话**不可能**被跨进程接管;
- TERM 超时→KILL、PID 复用校验、跨主机拒绝等既有判据全部不变。

接线:`index.ts` 插件启动 `startLeaseHeartbeat()`(卸载停表);`mcp.ts` stdio 启动/停机同语义;
`resetProfileStateHandles`(断连自愈与关闭路径共用)同步注销账本 —— 句柄消亡即释放,
不留给 Reaper。`doctor` singleton-lock 检查展示持有方会话/空闲时长,接管时机可预测。

### 8.2 自愈四:进程内占用登记僵尸 GC

`launchProfile` 占用检查入口:占用方 ns **无在世句柄认领该目录**
(复用 `releaseUnclaimedUserDataDirs` 的 claimed 谓词)或 ns 已不在注册表 →
直接摘登记放行,不驱逐也不报错。驱逐/结构化错误路径仅在「确有在世句柄」时触达,
既有测试(挂起/在途/宽限内保护)语义不变。

### 8.3 测试

- `test/lease.test.ts`(新):acquire/release 文件形状与 owned 映射、心跳活跃判定
  (最近触碰/挂起/在途推进,空闲不推进)、`idleLeasePid` 矩阵(宽限/pid/主机/损坏)。
- `test/singleton-lock.test.ts` 增补:账本空闲→放行回收(含 KILL 兜底)、新鲜/无/损坏/
  pid 不符/异主机账本→维持 owned 且零信号。
- `test/lifecycle.test.ts` 增补:僵尸登记 GC 三例(崩溃后登记残留→直接成功;
  在世句柄→保护路径照旧;孤儿登记→摘除放行)。
- 全量 660 用例 + typecheck/lint/build 四闸门通过(含 12-09 代码评审轮:C1 pid 同源修复与
  回归守卫、R1 账本字段全量校验、N3 保护信标、N4 release 代际比对、doctor 账本展示用例)。
