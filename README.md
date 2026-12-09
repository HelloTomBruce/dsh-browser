# dsh-browser-view

DSH 插件 + 独立 MCP server:共享 Playwright 浏览器自动化 + 原生界面实时画面面板。一次安装,三件事(+DSH 之外任意 MCP 客户端可直连):

| 模块 | 做什么 |
| --- | --- |
| 🧭 **浏览器自动化** | 共享 Playwright 浏览器:多标签、多 profile、隔离 context、下载/上传、Cookie、what 意图语义定位(`browser_click { what: "登录" }` 一次调用替代快照→查找→点击三轮,零命中返回相近候选 + SoM 看图兜底)、SoM 标徽点击(`mark: N`)、open Shadow DOM 组合树穿透、SPA 路由后 ref 软失效重锚定、点击效果验证(`effect: true`,点了没动静自动换候选)、跨 Frame/IFrame 穿透定位、视口感知动态快照(`viewportOnly`)、多模态 SoM 视口标徽(`som: true`)、批量表单智能填充(`browser_form_fill`)、增量快照(历史版本环形缓存)、抽取字段自动建议(action:suggest),39 个 `browser_*` 工具 |
| 🖥️ **实时画面** | 注入 DSH 界面右下角悬浮面板:浏览器状态 + 实时缩略图,点开大屏模态框(CDP MJPEG 实时流,自动跟随活动标签换页/新开自愈,流不可用时回退轮询截图;访问历史 2 秒轮询);**双向协作**——agent 等待人工操作/敏感审批时显示交互横幅、执行点击/输入前目标元素琥珀色高亮预告(confirmMode:auto 时敏感动作由宿主层强制拦截弹审批,agent 无法绕过),**面板点选教学**(browser_pick_element:疑难元素用户在大图上点一下,直接拿到稳定 selector+指纹+ref),「最近回归」行与报告模态可一键重跑(agent 忙碌自动置灰) |
| ✅ **回归测试闭环** | 录制回放 + 选择器自愈 + 参数化/数据驱动 + 失败自动重试(`retryFailed`)+ 视觉回归 + 运行历史/报告导出 + **一键导出原生 Playwright 规范代码(`action: "export"`)** + 面板一键重跑(`/runs/rerun`,agent 忙碌置灰) |
| 🌐 **MCP 接入** | 独立 stdio server(`dsh-browser-mcp`):Claude Desktop/ZCode/Cursor 等任意 MCP 客户端直连全部 39 个工具,不依赖 DSH;审批闸/录制/打点等安全语义与 DSH 宿主一致 |

设计原则:能做的一次性操作交给 agent 用 bash 完成,插件只做 bash 做不到的常驻浏览器自动化。运行时依赖 `playwright-core`(复用系统已装的 Edge/Chrome,无需下载 Chromium)与 `@modelcontextprotocol/sdk`(仅 MCP 入口使用,不进 DSH 插件加载链),不依赖任何 `@deepseek-ai` 运行时包。

## 安装

```sh
dsh plugin --profile web add dsh-browser-view
```

重启 DSH 生效。不需要时在 `$DSH_HOME/profiles/web/cordis.patch.yml` 里删除 `browser` 行或加 `config: { enabled: false }`。

## 配置(全在 cordis.patch.yml)

```yaml
- insert:
    - id: browser
      name: 'dsh-browser-view'
      config:
        channel: auto        # auto | msedge | chrome | chromium | ""(playwright 默认)
        executablePath: ""   # 显式指定浏览器可执行文件(优先于 channel)
        headless: false      # 默认有头(本机调试/人工登录);服务器场景可改 true
        userDataDir: ""      # 设置后登录态跨 DSH 重启保留
        # viewport: 缺省 = Playwright 默认 1280×720 固定视口仿真(不随窗口变化,测试确定性最佳)
        # viewport: window          # 视口跟随浏览器窗口大小(拖动窗口页面实时重排)
        # viewport: { width: 1920, height: 1080 }  # 自定义固定视口
        profiles: {}         # { work: { userDataDir, channel, headless }, ... }
        workspaceDir: ""     # 截图/下载/上传的落盘基准目录(默认探测会话 cwd,多工作区/服务器场景可钉死)
        screenshotDir: .dsh-browser/screenshots
        downloadDir: .dsh-browser/downloads
        screenshotMaxAgeDays: 7   # 截图保留天数(0 = 不按时间清理)
        screenshotMaxCount: 200   # 截图保留数量上限(0 = 不按数量清理)
        basePath: /browser        # 面板嵌入 + 实时画面 API 基路径(重启生效)
        maxTextChars: 20000
        maxLinks: 50
        timeoutMs: 30000
        baselineDir: .dsh-browser/baselines  # 视觉回归基线目录(不受截图清理约束)
        selectorHealing: true     # 回放/批处理选择器自愈(默认开;只作用于失败路径)
        healTimeoutMs: 3000       # 自愈时单次尝试的超时
        maxRefs: 200              # ARIA 快照每次分配的 ref 上限
        maxRows: 1000             # browser_extract 单次聚合行数上限
        snapshotHistory: 5        # 增量快照保留的历史版本数 K(1-20;since 命中窗口内任意版本都能 diff)
        confirmMode: off          # off | manual | auto(auto: 宿主层在敏感动作前强制弹审批,agent 无法绕过)
        confirmTimeoutMs: 60000   # browser_confirm 等待人工决策的默认超时
        sensitivePatterns: [提交, 删除, 支付]  # auto 模式敏感文本模式(子串匹配 role/name/text/id/testid/tag)
        sensitiveTools: [browser_click]        # auto 模式参与判定的工具(默认只拦 click;type 误报率高,需拦时显式加入)
        confirmInReplay: true     # replay/batch 是否同样走 auto 审批闸(false = 回放不弹审批,风险自担)
        somFallback: true          # what 语义定位零命中时自动附 SoM 标徽截图(多模态看图后 click { mark: N })
        refReanchor: true          # SPA 路由后 ref 软失效重锚定(false = 导航即清空的旧行为)
        toolset: all              # all(默认全量 39 个)| core(高频核心集 25 个,降 systemPrompt 常驻 token)
        scope: session            # 多会话隔离:session(默认,按调用方会话分桶)| shared(全局单桶,0.11 兼容)
        maxBrowsers: 4            # 并发浏览器上限(超限驱逐最久空闲且无人工挂起的会话;全部不可驱逐报结构化错误)
        idleTtlMs: 1800000        # 会话浏览器空闲回收毫秒(30 分钟;0 = 不回收;人工挂起中的会话不回收)
```

**工具集裁剪(toolset)**:默认 `all` 注册全部工具。日常浏览/操作/人机协作为主的会话可设 `toolset: core`——只注册 25 个高频核心工具(打开/快照/查找/点击/输入/等待/断言/网络/标签/下载上传/登录等待/人工接管/审批/点选教学/诊断),`browser_record / replay / report / extract / form / profile / context / cookies` 等低频工具不注册、不占 systemPrompt 常驻 token(低频工具的录制管理界面不受影响,已有录制仍可回放,只是 agent 会话内无这些工具)。需要做回归测试或数据抓取时把配置改回 `all` 并重启 DSH 即可。

**GUI 配置(免改 YAML)**:DSH 侧栏「插件」→ 打开 `dsh-browser-view` 组合包详情页,描述下方即配置面板(通道 / 无头 / userDataDir / 视口 / 超时 / 审批模式 / 截图保留)。这些字段在插件导出的 schemastery `Config` 中标记为 volatile,面板经官方 `configForms` 链路读写:改动即时写回当前 profile 的 `cordis.patch.yml` 并由 Loader 热更新——`timeoutMs` / `confirmMode` / 截图保留立即生效;`channel` / `headless` / `userDataDir` / `viewport` 属 launch 期参数,改动后当前浏览器会话自动关闭、下次工具调用按新配置冷启。输入框留空(或视口选「默认」)即删除该键、回落组合包默认值;宿主不可写时面板自动降级只读。`toolset` 影响工具注册表与 systemPrompt 常驻 token,保持 patch-only(不进面板,改后重启生效)。

## 浏览器工具

| 工具 | 说明 |
| --- | --- |
| `browser_open` | 打开 URL |
| `browser_tabs` | 标签管理:list / new / switch / close(按 id 或 index) |
| `browser_snapshot` | 页面快照:`mode: "text"`(默认)返回压缩后的文本/链接/输入框;`mode: "aria"` 返回可访问性树,可交互元素带 `[ref=eN]` 短引用;`scope`(CSS 选择器)限定提取区域(text/aria 都生效);`since`(上次返回的 contentVersion)增量重读——未变返回 `unchanged`,变了只返回变化行(`diff` + `changedFrom`/`removed`),翻页后重读 token 降一个量级 |
| `browser_find` | 语义元素定位:按名称/id/data-testid 查找可交互元素,只返回命中 ref + ancestors 区域链(大页面定位单目标比全量 aria 快照省 95%+ token);`exact` 精确匹配、`scope` 限定容器;多命中全返回,零命中附相近候选 |
| `browser_elements` | 可交互元素结构化清单(input/button/select/链接 + 关联 label + 现成 CSS 选择器;有展开下拉时附可见选项) |
| `browser_click` / `browser_type` / `browser_press` | 点击 / 输入(可清空、可回车提交)/ 按键;`selector`(CSS)、`ref`(aria 快照)、`what`(意图语义定位,页内打分匹配并自动注册 ref,零命中返回相近候选)、`mark`(SoM 标徽编号)四选一;click 另有 `effect: true` 点击效果验证(DOM/URL/网络动静摘要,what 多候选首击无动静自动换选);type 定位与点击均失败时做**焦点归属校验**——焦点不在目标内即中止输入不盲打,返回 `typedVia`(fill/clicked/focus-kept/editor)标明输入通道;三者均支持 `expectUrl`(opt-in 页面预期校验,防页面被切换后误操作);检测到非工具触发的页面导航时返回附 `warning`;自动穿透跨域子 Frame 与 open Shadow DOM |
| `browser_select` | 下拉选择原语:原生 `<select>` 与 antd / element-plus / ARIA listbox 通用,selector/ref/what + option 文本一步完成;找不到选项时报错并列出可见选项;触发器点击后展开信号复核(未展开快速失败并归因);支持 `expectUrl` 页面预期校验 |
| `browser_drag` | 拖拽/拖放:把源元素拖到目标元素上。源/目标各自定位——`source`/`sourceRef`/`sourceWhat`(+`sourceScope`)/`sourceMark` 四选一,`target`/`targetRef`/`targetWhat`(+`targetScope`)/`targetMark` 同理;优先 HTML5 原生拖放(dragTo),失败或跨 Frame 自动降级物理鼠标序列(覆盖看板卡片、滑块等鼠标拖动类控件),返回 `via` 标明实际通道;`dragged: true` 表示序列已执行,业务侧是否生效需配合 `browser_assert` 验证 |
| `browser_form_fill` | 智能批量表单填写:一次调用自动识别并填充多个表单控件,结合 UI 适配器自动反查 label、处理输入/选择与弹层并支持稳态等待 |
| `browser_eval` | 在页面上下文执行 JS(表达式直取值/语句自动 return 最后一个顶层表达式/顶层 await 原生支持;结果净化成 lossless JSON,返回 `mode` 标明执行形态) |
| `browser_batch` | 动作批处理:一次调用顺序执行多个步骤 `[{tool, args}]`(点击→等待→输入→提交类小序列减少往返;禁止嵌套;可录制可回放) |
| `browser_screenshot` | 截图存为 PNG(自动清理,见下);`baseline: "<名>"` 存为视觉回归基线;`som: true` 启用多模态 Set-of-Marks 视口标徽,在交互元素上绘制数字徽章并返回映射表供大模型精准看图定位 |
| `browser_wait` / `browser_back` / `browser_reload` | 等待 / 后退 / 刷新 |
| `browser_wait_for_login` | 等待人工登录完成(配 `headless: false` 使用,见下) |
| `browser_pause_for_human` | 人工接管等待:agent 把控制权暂时交还给用户(验证码/二次确认/人工复核),instruction 显示在实时画面面板;`successSelector` / `successUrl` 指定完成条件,都不给则 URL/页面内容变化即视为完成;轮询 2 秒,超时返回 `completed: false` 不抛错 |
| `browser_confirm` | 敏感操作审批:提交/删除/支付类动作前调用,审批请求推送到实时画面面板等待用户点「允许/拒绝」;允许返回 `decision: "allowed"`,拒绝/超时(fail-closed)抛错,live 与 replay/batch 统一按失败处理 |
| `browser_pick_element` | 面板点选教学:调用后实时画面大图显示十字光标,用户点一下目标元素,返回稳定 selector + 自愈兼容指纹 + 可直接使用的 ref;定位失败 2 次后改走人工指路比继续猜选择器更高效 |
| `browser_wait_for` | 通用显式等待(元素状态 / URL / 文本 / 数量 / eval,超时抛错) |
| `browser_assert` | 结构化断言(失败自动截图存证据目录并报错);`visual: { baseline }` 做视觉回归断言(见下) |
| `browser_network` | 接口记录查询:list / failed(4xx/5xx)/ wait(命中返回 waitMs,超时附最近请求摘要)/ stats(按 host 聚合计数/失败数/均耗时/状态码分布)/ clear,含请求/响应体(截断) |
| `browser_extract` | 规则化结构化抽取:fields 定义 CSS 字段(支持嵌套/multiple),`next` 自动翻页聚合,导出 json / csv / jsonl / markdown 落盘工作区;`action: "suggest"` 自动推断字段(表格首行/列表卡片 → 单元格文本/链接 href/图片 src),返回建议 fields + 首行样本,微调后直接交给抽取模式(往返 3-4 次降到 2 次);推断不出规律结构返回原因与容器概览,不猜 |
| `browser_record` | 操作录制:start / stop / save(list/delete 管理;save 支持 `stripReads` 剔除只读步骤、`vars` 把指定步骤字段抽成 `{{占位符}}`;selector 步骤自动附带元素指纹供回放自愈;**录制期间用户在浏览器中的手动输入/点击/选择也会进录制**,标记 `source: "human"`);`action: "export"` 可将录制序列一键编译转译为原生 Playwright TypeScript 测试代码(`format: "playwright"`) |
| `browser_replay` | 回放录制或步骤序列(回归测试,遇错可停);`vars` 注入占位符,`data` / `dataFile`(CSV)逐行数据驱动;选择器失效自动按指纹自愈;`retryFailed: N` 失败步骤自动重试 N 次(500ms×n 退避,重试耗尽才停),返回 `retries: { attempted, recovered }` |
| `browser_report` | 回归报告:list / show / export(运行历史自动记录,export 聚合为 Markdown / 自包含 HTML 落盘) |
| `browser_status` / `browser_close` | 状态 / 关闭会话 |
| `browser_doctor` | 健康诊断(不启动浏览器):可执行文件/channel、playwright-core、userDataDir 与截图/下载/基线目录写权限、工作区基准目录解析来源、会话状态、面板 API 可达性;失败项附修复建议。环境异常(文件落错位置/浏览器起不来)先跑它定位 |
| `browser_download` / `browser_upload` | 下载(保存到工作区;`wait: true` 可轮询等待新下载)/ 上传本地文件 |
| `browser_cookies` | Cookie 管理(list / set / clear,登录态处理) |
| `browser_form` / `browser_form_save` / `browser_forms` | 批量填表 / 保存回放 / 管理已存表单 |
| `browser_profile` | 多配置文件:work/personal 等独立会话与登录态(userDataDir 持久化) |
| `browser_context` | 命名隔离上下文:同一浏览器内 cookies/storage 完全隔离的"标签组"(new/list/switch/close),适合多账号并行验证与干净会话抓取;页进普通标签表,所有工具直接可用。与 profile 的分工:**context = 临时并行隔离(不持久化),profile = 持久配置与登录态**;持久模式(userDataDir)不支持,用 profiles |

**截图自动清理**:`browser_screenshot` 保存的 `.png` 自动修剪——每次截图后即时清理 + 每小时定时清扫;默认保留最近 7 天、最多 200 张(`screenshotMaxAgeDays` / `screenshotMaxCount`,设为 0 关闭对应规则),只清理截图目录直属文件。视觉回归基线(`baselineDir`)不参与清理。

> 首次调用浏览器工具时自动启动浏览器;启动失败会提示安装 Chromium(`npx playwright install chromium`)或配置 `executablePath`。

## 自动化测试

插件提供完整的测试原语,agent 可以写出「等待 + 断言 + 网络校验 + 回放」的测试流程:

```
# 典型流程
browser_open   打开目标页
browser_wait_for   { selector: "#app", state: "visible" }         # 等页面稳定
browser_assert     { text: "登录成功" }                            # 断言文本
browser_assert     { count: { selector: ".row", op: "gte", value: 10 } }  # 断言数量
browser_network    { action: "failed" }                           # 检查 4xx/5xx
browser_network    { action: "wait", url: "api/orders", status: 200 }  # 等接口返回
browser_screenshot  # 证据
```

**接口出入参**:`browser_network` 自动记录每个 XHR/fetch 的请求体(`postData`)与响应体(`body`,均截断:请求体 2000 字符、响应体 4000 字符;SSE 流与 >500KB 响应跳过;`config.recordBodies: false` 可关闭)。`wait` 匹配到的记录同样带出入参,可直接断言接口返回结构。

**条件格式**(`browser_wait_for` / `browser_assert` 共用):

| 字段 | 示例 | 说明 |
| --- | --- | --- |
| `selector` | `{ selector: "#btn", state: "visible" }` | 元素状态:visible / hidden / attached / detached |
| `ref` | `{ ref: "e3", state: "visible" }` | aria 快照 ref 的状态等待 |
| `url` | `{ url: "https://.*\\.example\\.com" }` | 当前 URL 正则匹配 |
| `text` | `{ text: "保存成功" }` | 页面可见文本包含 |
| `count` | `{ count: { selector: ".row", op: "gte", value: 10 } }` | 元素数量比较(eq/gt/gte/lt/lte) |
| `eval` | `{ eval: "location.hash === '#done'" }` | 任意 JS 表达式求值 truthy |

`browser_assert` 失败时自动截图(`assert-fail-*.png`,存截图目录,受清理策略约束)并抛错,错误消息含原因与截图路径。

**ARIA 快照 + ref 引用(推荐的定位方式)**:`browser_snapshot { mode: "aria" }` 返回页面的可访问性树,可交互元素带 `ref=eN` 短引用:

```
- navigation "主导航"
  - link "首页" [ref=e1]
- main
  - textbox "用户名" [ref=e2]
  - button "登录" [ref=e3]
```

后续 `browser_click { ref: "e3" }`、`browser_type { ref: "e2", text }`、`browser_select { ref, option }`、`browser_press { ref, key }` 直接用 ref 代替 CSS 选择器——比手写选择器更稳、比文本快照更省 token。ref 解析时会校验元素的 role/name 仍一致(防漂移误点),不一致自动降级 `getByRole`,再失灵按快照时的视口坐标兜底(`elementFromPoint` + 相似校验)。SPA 客户端路由切换后默认走**软失效重锚定**(按 role+name 指纹把旧 ref 重映射到新 DOM,免整轮快照;`refReanchor: false` 回退导航即失效);整页跳转仍报错提示重取。读正文仍用默认 `mode: "text"`;多模态场景 `browser_screenshot { som: true }` 后可直接 `browser_click { mark: N }` 点标徽。

**动作批处理**:固定小序列用 `browser_batch` 一次往返执行:

```
browser_batch { steps: [
  { tool: "browser_type", args: { ref: "e2", text: "user", clear: true } },
  { tool: "browser_type", args: { ref: "e3", text: "pass", clear: true } },
  { tool: "browser_click", args: { ref: "e4" } },
  { tool: "browser_wait_for", args: { condition: { text: "欢迎" } } },
] }
```

步骤内禁止嵌套 batch/replay/record;批整体在操作轨迹与录制里记为单条步骤。

**回归测试**:agent 跑通一轮流程后 `browser_record save <name>`,以后用 `browser_replay { name }` 一键回放(默认遇错即停,`failFast: false` 可继续);也可直接传 `steps` 数组。**save 的数据源**:做过 `browser_record start` → `stop` 的,保存该段录制;从未录制的,保存最近 100 次工具调用(返回值的 `source` 字段会标明 `recording` / `recent-log`)。save 时会检查 `browser_upload` 步骤引用的本地文件,缺失的以 `warnings` 返回(回放将失败,请及时重建或改用稳定路径)。已保存录制写入 `$DSH_HOME/.dsh-browser/recordings/<name>.json`(原子替换,名字自动安全化防路径穿越),重启 DSH 后自动加载,可跨会话复用;`browser_record list / delete` 管理。**录制管理界面**:DSH 设置弹窗 → 左侧导航「浏览器」页,可查看列表、展开步骤详情、删除录制。所有工具调用自动记录操作轨迹(面板显示最近 8 条,`/browser/log` 可取全量)。

**选择器自愈**:录制(save)时每个 selector 步骤自动附带元素指纹(`data-testid` / role+name / 可见文本 / id / 标签)。回放时原选择器失败会按 `testid → role+name → text → id → tag+text` 降级重试(每次尝试限时 `healTimeoutMs`,默认 3s,避免等满全局超时),自愈成功的步骤在结果中标记 `healed: true, via: "role+name", resolved: "<新选择器>"` 并计入 `healedCount`——提示你该修录制里的选择器了,而不是默默吞掉页面漂移。仅作用于 replay/batch 的失败路径,live 工具不受影响;`config.selectorHealing: false` 可整体关闭。录制格式为 formatVersion 2,旧格式录制正常回放(无自愈)。

**人机混合录制**:录制(`browser_record start` → `stop`)期间,用户在浏览器窗口中的手动操作——可交互元素上的**点击**、输入框的**输入**(change 提交时记当前值,非逐键)、原生下拉的**选择**——会自动进录制 buffer,映射为 `browser_click / browser_type / browser_select` 步骤并带同样的选择器指纹,`meta.source: "human"` 标记来源。典型范式:agent 打底导航到表单页 → `browser_record start` → 用户补验证码/短信等关键步 → `stop` + `save` → 之后整条流程可无人回放。agent 工具自己触发的页内事件用 1.5s 去重窗口排除,不会双记;文件选择(file input)与清空输入无法可靠回放,自动跳过。

**参数化与数据驱动**:save 时用 `vars` 把指定步骤的字段抽成占位符:

```
browser_record { action: "save", name: "login",
                 vars: { username: "#1.args.text", password: "#2.args.text" } }  # 步骤号 1 起
browser_replay { name: "login", vars: { username: "a@x.com", password: "***" } } # 单次注入
browser_replay { name: "login", data: [{ username: "a@x.com", password: "1" },
                                       { username: "b@x.com", password: "2" }] }   # 逐行回放
browser_replay { name: "login", dataFile: "testdata/users.csv" }  # CSV 首行为变量名
```

缺失的占位符直接报错(不做空串替换);data 模式每行独立 failFast、失败不中断后续行,返回 `runs` 按行聚合。注意 vars 值会随运行记录写入报告,敏感值请自行管理数据文件。

**视觉回归**:先用 `browser_screenshot { baseline: "login" }` 建立基线(存 `.dsh-browser/baselines/`,不受截图清理约束),之后在断言中比对:

```
browser_assert { visual: { baseline: "login", threshold: 0.1, maxDiffRatio: 0.005,
                           mask: [".timestamp", ".ad-banner"] } }
```

- 逐像素加权亮度差超过 `threshold`(0–1,默认 0.1)计为差异;`diffRatio` 超过 `maxDiffRatio`(默认 0.5%)判失败;
- `mask` 为忽略区域选择器数组(时钟/广告位/随机头像等动态内容),两图同步填白后比对;
- 尺寸不一致直接失败;失败时落盘当前截图与红标 diff 图,路径在错误消息里;
- 超过 1000px 边长的大图会先等比缩放再比对(性能折中,亚像素级差异可能漏检);
- 零额外依赖:像素比对在浏览器内 canvas 完成。

**回归报告**:每次 `browser_replay` / `browser_batch` 自动记入运行历史(`$DSH_HOME/.dsh-browser/reports/runs.jsonl`,上限 1000 条):

```
browser_report { action: "list" }                                  # 最近运行
browser_report { action: "show" }                                  # 最近一条详情
browser_report { action: "export", format: "html", file: "reports/r.html" }
browser_report { action: "export", source: "login" }               # 只聚合某录制
```

报告含运行趋势、失败步骤 Top、自愈步骤清单(建议修复录制选择器)。面板状态行会显示最近一次回归结果。**定时回归**:用 DSH 的 schedule 能力组合即可——定时触发 `browser_replay { name }` + `browser_report { action: "export" }`,早上看报告。

**结构化抽取**:`browser_extract` 做规则化抓取(CSS/属性,不含模型),支持翻页与导出:

```
browser_extract {
  fields: [
    { name: "title", selector: "h1" },
    { name: "rows", selector: "table tbody tr", multiple: true,
      fields: [{ name: "name", selector: "td:nth-of-type(1)" },
               { name: "link", selector: "a", attr: "href" }] },
  ],
  next: ".pagination .next", maxPages: 5,
  format: "csv", file: "output/rows.csv",
}
```

`attr` 缺省取可见文本,可指定 `href` / `src` 等属性;`next` 翻页直到消失/禁用或达 `maxPages`;路径限工作区内。语义化抽取(「总结要点」「按 schema 出 JSON」)不在此工具范围——用 `browser_snapshot` 读文本后交给 `jev_extract` 等模型侧工具,插件负责拿到干净的候选文本。

## 人工登录(验证码 / 扫码 / 双因素)

很多网站需要登录。插件支持"agent 打开登录页 → 人工在浏览器窗口完成登录 → agent 继续"的协作流程:

```yaml
config:
  userDataDir: ~/.dsh-browser/profile-work   # 登录态持久化,重启/切回无头后仍有效
```

> `headless` 默认已是 `false`(有头窗口);服务器等无 GUI 场景请显式覆盖为 `true`。

1. agent 用 `browser_open` 打开登录页(此时弹出真实浏览器窗口);
2. agent 告知用户完成登录,并调用 `browser_wait_for_login`(可选 `successSelector` / `successUrl` 指定确定性完成条件);
3. 用户在窗口中输入账号 / 扫码 / 完成双因素;
4. 用户点 DSH 面板登录等待卡上的 **「我已完成登录」**(常驻悬浮,面板收起也可见),工具立即返回,agent 继续后续操作。

> 完成与否由用户点按钮说了算,不做任何登录状态自动猜测(启发式判定对登录表单隐藏不卸载/URL 仍含 auth 特征的 SPA 会永久漏判)。给了 `successSelector` / `successUrl` 时也支持自动判定;独立 MCP 模式没有面板,必须显式给二者之一,否则调用直接报错。

配置 `userDataDir` 后,登录态(Cookie / localStorage)会保存到该目录,后续即使切回 `headless: true` 或重启 DSH,已登录的网站仍保持登录态。

### 人工接管:验证码 / 二次确认 / 人工复核

`browser_wait_for_login` 的通用版:`browser_pause_for_human` 适用于任何需要人补一步的场景。

```ts
browser_pause_for_human({
  instruction: "请输入短信验证码并提交",
  successSelector: ".dashboard",   // 或 successUrl: "dashboard",都不给则页面变化即完成
  timeoutMs: 300000,
})
// → { completed, status: "completed" | "timedOut", instruction, detail, waitedMs, url, title }
```

- 调用后提示语会显示在界面右下角实时画面面板(琥珀色横幅),用户去浏览器窗口完成操作;
- 完成条件默认为 URL 或页面内容发生变化(比登录场景的「URL 跳转」更宽,适合弹层/验证码);
- 超时不抛错,返回 `completed: false`,agent 可再次调用或改走其他路径;
- 也可用于录制中的人机混合回放:回放到该步即暂停等人。

### 敏感操作审批(browser_confirm)

```ts
browser_confirm({
  reason: "提交白名单表单,会产生线上数据变更",
  tool: "browser_click",                    // 可选:即将执行的工具
  args: { selector: "#submit" },            // 可选:面板展示用
  timeoutMs: 60000,
})
// 用户允许 → { decision: "allowed", id, reason, waitedMs, detail }
// 用户拒绝 / 超时 → 抛错「敏感操作被拒绝: …」,replay/batch 该步记为失败
```

- 审批卡片(红色横幅 + 允许/拒绝按钮)显示在界面右下角实时画面面板;
- **fail-closed**:等待超时按拒绝处理,绝不默认放行;
- 配置 `confirmMode: manual` 后,systemPrompt 会要求 agent 在提交/删除/支付类动作前必须先调用本工具(默认 `off`,不改变既有行为,工具仍可随时手动调用);
- 回放含 browser_confirm 步骤时同样弹卡等人,人机混合回归的安全闸。

### 失败自动重跑 + 面板一键重跑

- **`browser_replay { retryFailed: N }`**:整轮回放中失败(自愈链耗尽)的步骤自动重试 N 次(0-10,步骤间 500ms×n 线性退避);failFast 语义保持——重试耗尽才停;偶发超时/网络抖动导致的失败在重试中挽回时,结果行标 `recovered: true`,返回值与运行历史(reports/runs.jsonl)记 `retries: { attempted, recovered }`。
- **面板一键重跑**:实时画面面板「最近回归」行与内嵌报告模态均有「↻ 重跑」按钮,POST `/browser/runs/rerun { source, retryOf }` 走与 `browser_replay` 完全相同的路径(`stepImpls` + auto 审批闸);**agent 忙碌(有工具调用或回放在途)时端点回 409,按钮置灰**;重跑产生的运行在历史中标 `retryOf: <原 runId>`,报告可见重试挽回次数。纯 web 进程(无 tools 服务)回 503。

### 自动拦截(confirmMode: auto,硬约束)

`manual` 依赖 agent 自觉,`auto` 把信任边界收回到宿主层:配置后,`sensitiveTools`(默认只拦 `browser_click`)执行前,宿主层自动解析目标 selector/ref → 页内取元素统一描述(role/name/text/id/testid/tag)→ 与 `sensitivePatterns`(默认 `提交/删除/支付`)子串匹配(大小写不敏感);**命中即复用上面的审批管线弹卡等人,拒绝/超时该步直接失败,agent 无法绕过**;未命中(翻页、展开下拉等)直接放行,每次判定只多一次页内 evaluate,无感知延迟。live 调用与 replay/batch 默认同样拦截;定时/数据驱动回归可设 `confirmInReplay: false` 关掉回放侧审批——⚠️ 这意味着无人值守的回放可以不经审批执行提交/删除/支付类动作,仅在受控环境使用,风险自担。

## 实时画面面板

安装后 DSH 界面右下角出现 🌐 悬浮按钮(跟随 DSH 亮/暗主题):

- **状态行**:浏览器开关、标签数、当前 URL;
- **实时缩略图**:浏览器打开时显示,点击弹出大屏模态框——2 秒轮询实时画面,下方列出**访问历史**(最近 50 条,点击可在新标签打开);
- **最近回归**:面板底部一行显示最近一次 `browser_replay` / `browser_batch` 的结果(通过数 / 自愈数 / 时间)。

## MCP 接入(独立 server,不依赖 DSH)

v0.8.0 起本包附带独立 MCP 入口 `dsh-browser-mcp`(stdio),DSH 之外的 MCP 客户端(Claude Desktop / ZCode / Cursor 等)可直接调用全部 39 个工具——走与 DSH 宿主**同一条** registerTools 装配链,审批闸/录制打点/时光机行为一致:

```jsonc
// 客户端 mcpServers 配置(推荐:先全局安装一次,再用绝对路径启动)
// 第一步:npm i -g dsh-browser-view
// 第二步:command 填 bin 绝对路径(`which dsh-browser-mcp` 查,如 /usr/local/bin/dsh-browser-mcp)
{
  "mcpServers": {
    "dsh-browser": {
      "command": "/usr/local/bin/dsh-browser-mcp",
      "env": {
        "DSH_BROWSER_HEADLESS": "true",
        "DSH_BROWSER_USER_DATA_DIR": "/home/you/.dsh-browser/mcp-profile",
        "DSH_BROWSER_TOOLSET": "core"
      },
      "timeoutMs": 60000
    }
  }
}
```

快速体验也可用 `"command": "npx", "args": ["-y", "dsh-browser-view"]`,但注意:

- **npx 冷安装可能超过客户端的 MCP 默认超时**(常见 30s):本包依赖 `playwright-core`,慢网络下首次下载数分钟,期间无响应会被判启动失败——务必加 `"timeoutMs": 120000`,或改用上面的全局安装方案(一次性下载不受超时约束,日常启动 1~2s);
- **env 里的路径必须写绝对路径**:`~` 不会被展开(环境变量注入不经过 shell),写 `~/.dsh-browser/...` 会在进程工作目录下建名为 `~` 的目录。

- 全局安装后两个 bin 别名等价(`dsh-browser-mcp` / `dsh-browser-view`);GUI 客户端(Claude Desktop 等)建议写绝对路径,避免 PATH 差异;
- 配置走环境变量 `DSH_BROWSER_<大写蛇形>` → 同名配置键(`TIMEOUT_MS`→`timeoutMs`),`true/false` 转 boolean、纯数字转 number、列表键逗号分隔;校验与默认值复用同一套(见上方配置表,不新增配置键);
- 工具使用指引由 server `instructions` 下发(与 DSH systemPrompt 同源),`what:"登录"` 语义定位等用法完全一致;
- 工具元数据支持 MCP 2025 标准 `annotations`(`readOnlyHint` / `destructiveHint` 等属性);
- 工具返回同时带 text 渲染与 `structuredContent`;`browser_screenshot` 额外返回原生多模态 `ImageContent`(base64 内联 PNG),多模态客户端(如 Claude Desktop)可直接渲染截图。

**与 DSH 并行运行的注意**:两者是独立进程、各自独立浏览器会话——同一持久化 `userDataDir` 会因 Chromium 单例锁让后启动者失败,截图目录相同会写入交错,并行时务必给 MCP 配独立的 `DSH_BROWSER_USER_DATA_DIR` / `DSH_BROWSER_SCREENSHOT_DIR`。

**人机协作降级(Fast-fail)**:MCP 模式没有 DSH 前端面板,`confirmMode: auto` 时敏感操作与 `browser_confirm` 均**立即 fail-closed 抛错拒绝**(Fast-fail,不再无谓空转 60s);`browser_pick_element` 快速返回失败;需要人工登录或人机辅助的会话设 `DSH_BROWSER_HEADLESS=false`,用户直接在弹出的真实浏览器窗口操作。

## 多会话并行(scope)

v0.12 起默认 `scope: session`:同一 DSH 宿主进程内的多个会话(多对话、Agent Teams 队友)并发使用 `browser_*` 工具时,各自拥有独立的浏览器命名空间——标签表、活动标签、当前 profile、网络/访问历史、人机协作挂起状态、录制 buffer 互不可见、互不干扰。会话身份取自宿主每次工具调用携带的 `exec.agent.id`(DSH `SessionId`);会话 resume 复用同一 id,命名空间与登录态随之延续。单会话内的工具语义与返回结构零变化。

| 场景 | 行为 |
|---|---|
| DSH 多对话 / 团队队友并发 | 天然隔离,零配置:各会话独立标签表与浏览器实例,互不抢 tab |
| 会话 resume | 同 SessionId → 同一命名空间,登录态延续 |
| MCP stdio(一客户端一进程) | 无 agent 上下文自动落 `shared` 桶 = 单命名空间,行为与 0.11 逐位一致,零影响 |
| MCP Streamable HTTP 多客户端 | 按传输层会话 id(`transportSessionId`)分桶 → 真隔离 |
| 显式 `scope: "shared"` | 全局单桶(0.11 兼容开关):多会话继续共用同一浏览器,会串台——这是明示的兼容语义,非缺陷 |

**资源治理(自动生效,均可配)**:

- `maxBrowsers`(默认 4):并发浏览器实例上限。新启动超限时自动驱逐「最久空闲且无人工挂起、无在途调用」的会话浏览器;全部不可驱逐时报结构化错误并列出各会话占用明细(标签数/idle/挂起状态)与出路。
- `idleTtlMs`(默认 30 分钟,0 = 不回收):空闲会话的浏览器 60s 周期自动回收,保留会话元数据,下次调用冷启;有人工等待(登录等待/审批/点选/人工接管)挂起的会话永不回收,挂起期间不累积空闲。
- 同 `userDataDir` 跨会话并发:第二个会话启动同一持久化目录时**先自愈再报错**——空闲超 5 分钟(不超过 `idleTtlMs`)且无人工挂起/无在途调用的占用方会被自动驱逐(冷启语义,登录态保留);占用方受保护(挂起中/在途/idle 未达宽限)时给出结构化错误(`code=userDataDirOccupied`,含占用方会话短 id 与三条出路)。宽限刻意取 5 分钟而非 60s:agent 两次工具调用之间的思考常超过 1 分钟,过短的宽限会把对端仍在任务中的标签页驱逐掉。占用方浏览器已崩溃/外部关闭而登记未及释放时,启动前会直接摘除僵尸登记(占用真值 = 在世浏览器句柄),不报错也不等宽限。
- 跨进程 SingletonLock 残留自愈:持锁进程**同时满足**「命令行归属正确(精确 `--user-data-dir=<本目录>` token + Chromium 家族)」与「确属游离进程(父进程已消失)」才 SIGTERM→SIGKILL 回收并继续启动;另一个仍在运行的 DSH/MCP 实例正在用的浏览器不是孤儿,**不会被杀**,而是抛 `code=singletonLockOccupied` 结构化错误(含 PID 与 `reasonCode`);**只有**「归属正确 + 确属孤儿 + 回收超时」这一档才附 `kill` 命令,其余档位明确写「请勿 kill」并给出配独立目录等出路。
- 跨进程空闲接管(占用账本):另一实例正在用的浏览器虽非孤儿,但若其会话早已空闲,冲突同样无需人工。持有方在 userDataDir 内写 `dsh-browser-lease.json` 心跳账本(pid 为 Chromium 子进程,与 SingletonLock 指向同源;含 host/nsKey/profile/touchedAt),30s 心跳并在工具开始/人工挂起登记时即时推进,仅在「会话活跃或有人工挂起/在途调用」时推进 touchedAt —— 口径与进程内驱逐一致;竞争方在 `owned` 分支读到「pid 与锁一致 + 本机 + touchedAt 空闲 ≥ 5 分钟」的账本时,放行既有 TERM→KILL 回收完成接管。账本缺失/损坏/非本机/pid 不符一律回落 `owned` 报错(安全方向,向后兼容旧版本持有方)。`browser_doctor` 的 singleton-lock 检查会展示账本里的持有方会话与空闲时长,「何时能自动接管」可预测。

**人机协作单槽**:实时画面面板同一时刻只服务一个「等待人工」的会话;第二个会话发起登录等待/审批/点选教学/人工接管时立即得到结构化错误(含占用方会话短 id),不会互相吞掉对方的挂起状态。面板实时画面跟随最近活跃会话,缩略图与大图都叠加 `session:<id8>` 角标,`browser_doctor` 的 `namespaces` 区块可回答「现在有几个会话占着浏览器、各在什么页面」。

**MCP HTTP 部署建议**:Streamable HTTP 单进程多客户端部署依赖默认 `scope: session` 即可按客户端分桶;若显式设 `DSH_BROWSER_SCOPE=shared`,多客户端并发行为与 0.11 相同(会串台)。stdio 单客户端无需任何配置。跨进程并行(DSH 与独立 MCP、多个 MCP 进程)仍遵循上节指引:各自独立的 `userDataDir` / 截图目录。

**环境变量(MCP 入口,零代码生效)**:`DSH_BROWSER_SCOPE` / `DSH_BROWSER_MAX_BROWSERS` / `DSH_BROWSER_IDLE_TTL_MS` / `DSH_BROWSER_DEFAULT_PROFILE` / `DSH_BROWSER_AUTO_PROFILE` 按 schema 类型自动解析(camelCase 映射已验证)。

生效方式分三档(别混):

| 字段 | 生效方式 |
|---|---|
| `scope` / `maxBrowsers` / `idleTtlMs` | volatile:面板或配置改动**即时生效**,不惊扰浏览器 |
| `defaultProfile` / `autoProfile` | volatile,但属「绑定键」:改动会**关闭现有浏览器**,下次工具调用按新绑定冷启(否则同一会话会留下看不见的第二只浏览器,并继续占着旧 userDataDir) |
| `userDataDir` / `profiles` / `channel` / `headless` / `viewport` | 同为绑定键,同样关闭后冷启;MCP 入口需重启进程 |

## 多账号与多会话并行实操(选型)

并发使用浏览器时,按下面的决策树选路线(**两条路线互补:自愈是忘了配的兜底,隔离是主动分开的正道**):

```
并发使用浏览器吗?
├─ 否 → 什么都不用配(现状即可)
├─ 是,且需要共享登录态(同一批网站的登录态跨会话用)
│    → 维持 default profile;占用问题由自愈兜底(空闲占用方 5 分钟宽限自动驱逐)
├─ 是,多会话/多队友并行,不需要共享登录态
│    → autoProfile: true(每会话自动独立 userDataDir,零心智)
├─ 是,固定几种身份(work/personal…)要在同一会话里切换
│    → profiles 配多套 userDataDir + 会话内 browser_profile use;跨进程加 defaultProfile
└─ DSH 与独立 MCP / 多个 MCP 进程并行
     → 各进程 DSH_BROWSER_DEFAULT_PROFILE=<不同名>(或各自独立 userDataDir)
```

**路线一 autoProfile(会话级自动隔离,opt-in)**:

```yaml
browser:
  autoProfile: true   # scope=session 下每个会话自动派生独立 profile 与 userDataDir
```

- 派生规则:profile 名 `session-<完整会话key>`,目录 `~/.dsh-browser/auto/<会话key>`;显式 `profiles["session-…"]` 配置优先于派生。
- 会话 resume(同 SessionId)沿用同一目录,登录态跨重启保留;`browser_profile use` 显式切换后(pinned)自动绑定不再改写。
- **代价**:登录态按会话隔离(每会话首次使用需各自登录);`maxBrowsers`(默认 4)变成「最多 4 个并发会话浏览器」,空闲会话仍会被容量闸/Reaper 驱逐回收、冷启恢复。
- 目录治理:不自动删除(防误删登录态);`browser_doctor` 开启 autoProfile 后会列出 auto 目录清单与占用状态。
- `scope: "shared"` 时 autoProfile 被忽略(单桶语义不变)。

**路线二 profiles + defaultProfile(固定多身份)**:

```yaml
browser:
  profiles:
    work:
      userDataDir: ~/.dsh-browser/profiles/work
    personal:
      userDataDir: ~/.dsh-browser/profiles/personal
      headless: true
  defaultProfile: work   # 本实例(进程)的会话默认落在 work
```

- 会话内切换:`browser_profile { action: "use", name: "personal" }`(后续工具调用作用于该 profile)。
- **派生规则(决策点 D6)**:非 default 的 profile 未显式配 `userDataDir` 时,自动派生 `~/.dsh-browser/profiles/<name>` 独立目录——不再静默继承全局目录(那会名隔离、目录相同、照样单例锁互踢)。
- MCP env(平铺键,嵌套的 profiles 不支持 env,走 JSON 配置键):`DSH_BROWSER_DEFAULT_PROFILE=work` 让整个 MCP 进程绑定 work profile。

**坑位清单**:

- 每个 profile(userDataDir)是独立登录态,首次使用要分别登录一次。
- `browser_context`(命名隔离上下文)是临时并行隔离(不持久化);持久模式(userDataDir)下不支持,多账号请用 profiles。
- 跨进程并行时除 userDataDir 外,截图/下载目录也要各自独立(`DSH_BROWSER_SCREENSHOT_DIR` 等),否则文件交错。
- doctor 出现 `profile-sharing` 提示(≥2 个会话共享同一 profile)即是在提醒:并发将互相阻塞,按上面决策树选路线。

## 开发

```sh
pnpm install
pnpm verify   # typecheck + test + build
```

## License

MIT
