# Changelog

消费者视角的变更记录(What changed and do I care),新版本在上。
内部实现细节见 git 历史;设计文档见 `docs/design/`。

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
