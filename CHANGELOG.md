# Changelog

消费者视角的变更记录(What changed and do I care),新版本在上。
内部实现细节见 git 历史;设计文档见 `docs/design/`。

## [0.15.0] - 2026-12-15

### Fixed

- **操作轨迹跨会话串台**:testLog 从模块级单例迁入会话命名空间 —— 多会话并发时不再互相冲刷 500 条上限、查询不再看到他会话的操作;面板轨迹端点仅显示 shared 桶(会话桶轨迹随命名空间隔离)
- **容量闸误驱逐刚活跃会话**:maxBrowsers 驱逐与目录占用自愈对齐同一宽限口径(dirEvictGraceMs,默认 5 分钟)—— 对方会话刚用过(<5min)的浏览器不再被上限驱逐丢状态,全部太新时走 maxBrowsersExceeded 结构化报错(含占用明细与出路指引)
- **同目录并发启动竞态**:launch 加 per-directory 启动互斥 —— 原「检查占用→启动(数秒)→登记」窗口内两会话并发启动同一 userDataDir 会双双放行,败者吃 ProcessSingleton 玄学错误;现在败者拿到 userDataDirOccupied 结构化错误(含占用方短 id 与三条出路)

### Added

- **autoProfile 目录磁盘 GC**:一次性会话(MCP HTTP 短连接等)残留的 `~/.dsh-browser/auto/<key>` profile 目录(几十 MB/个)由 Reaper 周期顺带清扫;四重保守判据(空闲 ≥ idleTtl / 本进程无句柄 / 无 lease 账本 / SingletonLock 非持有,删除前锁复探),idleTtlMs=0 同口径不 GC
- **autoProfile 隔离退化可观测**:auto 会话显式绑定手动 profile 且有活浏览器时,自动隔离静默失效 —— 现以 DSH_BROWSER_DEBUG=1 输出 warning 并附出路指引
- **多会话双进程 e2e 回归脚本**(`npm run test:multi-session`):spawn 两个独立 MCP server 进程共享同一持久化目录,端到端验证冲突全生命周期(A 持有→B 结构化冲突且 A 不受损→A 释放→B 接管→干净退出);跨进程空闲接管路径仍由单测注入小宽限值覆盖

### Changed

- lint 质量闸覆盖 `scripts/**`(e2e/dev 脚本此前不在 biome 范围)

## [0.14.0] - 2026-12-09

### Added

- **跨进程空闲接管(占用账本)**:多会话/多客户端并行时,「profile 被另一个会话的 Chrome 占用」不再需要人工介入。持有方在 userDataDir 内写 `dsh-browser-lease.json` 心跳账本(pid 为 Chromium 子进程,与 SingletonLock 指向同源),竞争方读到「本机 + pid 与锁一致 + 会话空闲 ≥ 5 分钟」的账本即自动接管;工具开始/人工挂起(登录等待等)登记即时推进心跳 —— 在途调用与等待用户操作的会话不可能被接管。账本缺失/损坏/异主机/pid 不符回落原 `owned` 结构化报错,对旧版本持有方完全兼容
- **占用登记僵尸 GC**:占用方浏览器已崩溃/被外部关闭时,启动前直接摘除失效的占用登记 —— 不再误报 `userDataDirOccupied`,也无需等驱逐宽限或 Reaper(30 分钟)
- **doctor 锁检查覆盖全部持久化目录**:全局 userDataDir + defaultProfile + profiles + 当前会话生效目录逐一探活,修复「doctor 全绿但实际启动目录被别的实例锁着」的盲区;检查项标注当前会话生效目录,持有账本的锁展示会话短 id 与空闲时长(「何时能自动接管」可预测)

### Fixed

- 跨进程接管账本 pid 与 SingletonLock 同源(Chromium 子进程 pid):修复误写宿主 pid 导致接管判据永不命中(评审发现,附回归守卫测试)
- 账本文件字段全量校验:畸形账本不再影响 doctor 渲染与接管判定(一律按无账本安全降级)
- 占用账本注销按 pid + startedAt 比对代际:被接管方晚到的断连事件不会误删接管方刚写入的新账本

## [0.13.0] - 2026-11-19

### Added

- 启动冲突两级自愈:进程内空闲占用方(空闲 ≥ 5 分钟且无人工挂起/无在途调用)自动驱逐;跨进程游离 SingletonLock 经命令行归属验证(精确 `--user-data-dir` token + Chromium 家族)与孤儿判定后 TERM→KILL 回收;冲突错误按原因分档结构化(首行即结论与出路)
- 多账号/多会话 profile 隔离:`defaultProfile` 实例级绑定、`autoProfile` 会话自动派生独立目录、非 default profile 的 userDataDir 派生规则(`~/.dsh-browser/profiles/<name>`)、`browser_profile use` 切换即关旧浏览器

## [0.12.1] - 2026-11-17

### Fixed

- 评审整改:回收竞态护栏、面板焦点派生、在途计数归位、点选焦点路由

## [0.12.0] - 2026-11-17

### Added

- 多会话浏览器隔离:`scope` 默认 session 按会话分桶,空闲回收(idleTtlMs)与并发上限(maxBrowsers)
