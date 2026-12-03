# 多 Agent 敏捷并发 TDD 治理规范（caslatch）

> English version: [WORKFLOW.en.md](WORKFLOW.en.md)

本规范定义由主控 Agent 编排、显式异质分工的轻量工程闭环：**侦察 / 实现默认 `dsh`（`deepseek-flash`），测试 / 审计默认 `codex`（`gpt-6.2-sol`，`reasoningEffort: "xhigh"`）**。核心投影方向固定为：**切片规格文档 → 测试 → 实现**。

## 0. 核心理念与默认分工

1. **显式异质默认分工（红蓝分离）**：
   - **侦察 / 实现**：默认 `dsh`（`dsh --profile headless`，作者模型 `deepseek-flash`）。
   - **测试 / 审计**：默认 `codex`（`gpt-6.2-sol`，`reasoningEffort: "xhigh"`；亦支持在 `agents/caslatch.json` 中显式切换其他工具或模型）。
2. **乐观锁优先**：把精力前置在写准工单（冻结签名 + 互不重叠白名单 + 验收点），默认并发执行产出可靠；合流时由 `caslatch check` 做确定性 CAS 校验，越界或红灯再回退重派。
3. **主控省 token，但绝不零审 diff（`1+1+n` 抽检制 + 体量红线）**：`dsh` 负责大范围只读侦察、业务实现与长日志分析；`codex` 负责独立编写强断言测试与门禁异质审计；主控只看一行门禁结论、三行 Agent 回报、精简结构化审计结论，并在合流时看 **`1+1+n` 处 diff**：`caslatch check` 随机抽出的 1 个变更文件 + 主控自选的 1 个高风险接缝文件 + `n` 个 `MUST_INSPECT` 文件。`n` 来自显式 `--must-inspect`、`.dsh/must-inspect.json` 与 `lib/diff-hints.mjs` 的只读探针（仅作导航，永不阻塞）；`n>3` 标出 `TOO_MANY_MUST_INSPECT`（高危热点过多），实际改动体量超出 `sliceBudget`（默认 `maxFiles=12` / `maxLines=600`，不含已锁定文件）则标出 `SLICE_TOO_LARGE`（`1+1+n` 抽检覆盖不足，应拆分切片或扩大人工审阅）。
4. **基础设施极简**：不建 worktree、不打中间锁 commit、不养重型统计框架；静态治理文档与轻封装放项目 `agents/`，动态锁与日志放 gitignored `.dsh/`。

## 1. 派单、隔离与契约边界

- **缺省角色矩阵**：侦察=`dsh`（只读）、测试=`codex`（规格→测试）、实现=`dsh`（规格+测试→实现）、审计=`codex`（只读异质审查）。
- **同工作区乐观并发**：按模块拆分为**互不重叠的写文件白名单**直写主工作区，天然共享依赖、零合流成本。
- **共享写入点禁进白名单**：生成表、锁文件、规格文档、已验收测试、`.dsh/` 禁止进入执行 Agent 白名单，由主控合流后统一处理。
- **契约优先，细节留白**：跨模块公共接口（类型、签名、事件、错误码）在派并发 Agent 之前由主控定死；模块内部实现细节留待测试与实现阶段边做边发现。
- **工单最小模板**（内联于派单消息，不新建文档）：`目标`（一句话）/ `冻结签名`（跨模块接口）/ `写白名单`（互不重叠的 `file:line` 或目录）/ `验收点`（可执行断言与命令）/ `非目标`（明确不做什么）。
- **Agent 收尾报告契约（三行 + 可选 NOTE）**：
  ```text
  STATUS: DONE | BLOCKED | FAILED
  FILES: <改动文件，逗号分隔；无则写 无>
  CHECK: <执行命令 + 一行结果>
  NOTE: <一行风险/阻塞/需主控决策；可省略>
  ```
  `STATUS` 不是 `DONE` 或 `CHECK` 不是 PASS 时，主控不得合流。

## 2. 三档路由与优先级（严车道默认）

按**从高到低优先级**互斥分流，消除边界重叠：

| 优先级 | 档位 | 适用范围 | 流程 |
|---|---|---|---|
| 1（最优先） | **主控直改** | 单文件几行内局部修补、纯文案/注释笔误、1–2 次局部定位，且不涉及契约或行为变更 | 主控直接修改并跑定向自检，不拉外部 Agent |
| 2（显式例外） | **快车道** | 超出主控直改范围，但仅限纯文档、机械批量替换、孤立脚手架等无并发/鉴权/状态机/持久化风险的切片；须由主控在工单中显式写明降级理由 | 工单内联简短规格与冻结签名 → `codex` 写测试（RED，或单 Agent 一次 RED→GREEN）→ `dsh` 写实现（GREEN）→ `caslatch check` + `caslatch gate`；**首次返工即由主控升严车道并插一次 `codex` 异质审计**（先于熔断上限） |
| 3（默认） | **严车道** | 其余所有功能、缺陷修复与重构切片（并发竞态、安全鉴权、核心状态机、持久化原子性强制走此道） | 走第 3 节完整「`dsh` 侦察 → 规格锁 → `codex` 测试锁 → `dsh` 实现 → `codex` 审计 → 刷新共享产物 → 全量门禁」闭环 |

> 默认从严；工具本身无状态、不持久化返工计数，由主控在首次返工时执行升级与 `caslatch audit` 触发，禁止因赶工默认走快车道。

## 3. 严车道闭环（6 步）

1. **并行侦察（按需，默认 `dsh`）**：并发派只读 `dsh`，只回 `file:line` + 一句话影响面，不贴代码。
2. **切片规格、接口桩 & 规格锁（门禁零）**：
   - 主控写本轮单个切片规格（编号条目 `S1/S2…` 或 Gherkin，一条一行）+ 冻结跨模块签名，与用户定稿；
   - 涉及新公共接口时先写仅含签名的接口桩并过类型检查，保证测试可编译且按断言真 RED；
   - 运行 `caslatch lock spec <规格路径>` 写入 `.dsh/lock.json`（不打中间 commit；第一批白名单仅含测试文件，天然锁死接口桩与业务代码）。
3. **第一批 `codex`：规格 → 测试**：
   - 默认派 `codex`（`gpt-6.2-sol`，`xhigh`）按文件边界并发写复现/契约测试与守护对照测试；**严禁改动规格文档、接口桩或任何业务代码**；
   - 测试文件注释只描述永久契约，**禁止写「当前预期 RED / 零接口桩」等瞬态注释**，文件末尾保持单个 LF 换行。
4. **测试验收 & 测试锁（门禁一）**：
   - 实跑确认新行为测试真 RED、守护测试真 GREEN，且 `caslatch check --allow <测试白名单>` 通过；
   - **锁测前断言强度抽查**：涉及核心状态机、形式化验证器或外部异质审计暂不可用时，主控在锁测试前先过一遍测试断言与不变量清单，提前拦截同义反复验证、过宽状态迁移表与过严非幂等断言；
   - 运行 `caslatch lock test <测试路径...>` 锁定测试基线哈希。
5. **第二批独立 `dsh`：规格 + 测试 → 实现**：
   - 默认派 `dsh`（`deepseek-flash`）按白名单与冻结契约并发实现业务代码，并同步受影响的长期文档；
   - 发现规格、签名或测试有误**必须停下回报**，禁止擅改。
6. **合流校验、`1+1+n` 抽检、`codex` 异质审计、刷新共享产物 & 全量门禁（门禁二）**：
   - 运行 `caslatch check --allow <实现白名单> [--must-inspect <files...>] [--no-diff-hints]`：校验规格锁 + 测试锁零改动 + 无越界写入，并在 `PASS` 时输出 1 个随机抽检文件（`RANDOM_SPOT_CHECK`）、合并后的 `MUST_INSPECT(n)` 及体量/热点告警；
   - **`1+1+n` diff 抽检与体量告警**：主控查看「`RANDOM_SPOT_CHECK` 指定的 1 个文件 + 自选的 1 个高风险文件 + 全部 `MUST_INSPECT` 文件」的 diff；`n` 由显式参数、`.dsh/must-inspect.json`（`string[]` 或 `{ "files": [...] }`）与只读探针合并去重得到（常态 `n=0`，`n>3` 提示 `TOO_MANY_MUST_INSPECT`）；若非锁定改动超出 `sliceBudget`（默认 `maxFiles=12`、`maxLines=600`），工具标出 `SLICE_TOO_LARGE(files=..., lines=...)` 提示拆片或扩大审阅，二者均不阻断；
   - **只读 diff 探针（`lib/diff-hints.mjs`）**：只扫描 `git diff HEAD --unified=0` 的 `+` 行与未跟踪文本文件，识别 `ESCAPE` / `EMPTY_CATCH` / `SPIKE` / `FORMAT_NOISE` / `DEEP_NESTING` / `BOOL_ARGS`，排除内部路径、二进制、超大文件与默认非代码后缀；输出 `DIFF_HINTS` 仅作导航，必须回源核验，永不直接作为审计发现，也永不阻塞；
   - **固定插一次异质审计**（`caslatch audit --stage gate2 [--contract <file>] ...`，默认 `codex` `gpt-6.2-sol` `xhigh`）：按第 4 节契约，在独立只读会话中合并审查测试质量（过松/过度 mock/偏离规格）+ 实现（并发/安全/状态机/持久化与跨模块接缝）；
   - **先刷新共享写入点，最后跑全量门禁**：合流审计通过后，由主控统一刷新生成表、依赖锁文件等共享产物，**随后**运行 `caslatch gate` 执行全量门禁（完整日志落 `.dsh/logs/`，主控只看一行结论），确保最终待提交快照与通过门禁的代码完全一致。

## 4. 异质 Agent 审计机制（一等操作）

- **一等操作，不推进状态**：任意暂停点可插入，在独立只读短会话中运行，只产出结论，不修改任何文件、不动锁、不推进阶段。
- **三条独立性铁律**：
  1. **按 `model id` 互斥**：`auditor_model_id !== author_model_id`（默认 `dsh` `deepseek-flash` 实现 → `codex` `gpt-6.2-sol` `xhigh` 审计；亦可在 `agents/caslatch.json` 配 `cursor-agent` 等），否则工具 fail-closed 拒跑。
  2. **审计者互不可见**：多路并行审计彼此隔离，不共享中间或最终输出。
  3. **只读 + 快照比对**：审计前后由 `caslatch` 自动比对全仓（含 `.dsh/lock.json`）快照指纹，任何写入副作用直接判 `SNAPSHOT: DIRTY` 与 `AUDIT: BLOCK`。
- **审计输出三铁律（报告纪律）**：
  1. `DIFF_HINTS` 每条都必须回源核验；把提示直接当作 finding 会判定本次审计无效。
  2. 只判本次 diff 触及的行；既有背景问题写入 `OBSERVATIONS`，不得混入 `FINDINGS`。
  3. 没有具体触发证据的 `HIGH` 不得写入 `FINDINGS`（应降级或放入 `OBSERVATIONS`）：触发证据可以是可执行输入/调用路径，**在纯静态审计下针对并发竞态、持久化原子性、状态机缺陷，则可以是引用 diff 精确行号的显式交错时序（interleaving）或崩溃点路径（crash-point trace）**；仅拦截缺乏具体触发序列的泛化猜测。
- **四个行为审查面**（默认 focus）：掩盖真实失败的防御 fallback / 宽 catch；零语义转发包装；重复实现仓库已有能力；越界改动与格式噪声。另查并发竞态、安全鉴权、核心状态机、持久化原子性等接缝。
- **强制 Reduction Pass**：必须输出非空 `REDUCE: <可删层/兼容分支/冗余抽象，或 无>`；缺失即 fail-closed 为 `AUDIT: BLOCK` + `AUDIT_INCOMPLETE`，即使审计者写了 `AUDIT: PASS` 也不放行。
- **可选架构契约**：`--contract <file>` 或 `agents/caslatch.json` 的 `auditor.contract` 指定；未指定时自动探测仓库根 `ARCH_CONTRACT.md`；`--contract ""` 或 `false` 关闭。审计契约内联于本文与 `lib/audit.mjs`。
- **触发规则（由主控执行，工具无状态）**：
  - 严车道：**门禁二固定插一次**；门禁零/一按需手动插入；
  - 快车道：**首次返工即由主控升严车道并插一次异质审计**（先于 2 次重派熔断上限）；若触发熔断由主控接手修补，收尾前仍须再过一次异质审计与全量门禁。
- **无异质审计者时由主控决策**：
  - `caslatch audit` 本身只是一次性动作（跑一次、验快照、写报告、给结论）；若审计者未配置、进程启动失败或非零退出且无结构化结论，工具只返回 `AUDIT: UNAVAILABLE`。
  - 收到 `AUDIT: UNAVAILABLE` 后，由**主控**自行按原定方案决定：直接审 diff、改派只读 `dsh`（配合 `caslatch snap` 验只读），或切换另一异质审计者。
- **输出格式（省 Token）**：
  ```text
  AUDIT: PASS | BLOCK | UNAVAILABLE
  MODEL: <auditor_model_id> (author: <author_model_id>)
  SNAPSHOT: CLEAN | DIRTY
  FINDINGS: <无，或 [HIGH|MED|LOW] file:line — 一句话问题，以 " ; " 连接>
  REDUCE: <可删层/兼容分支，或 无；缺失时为 MISSING (AUDIT_INCOMPLETE)>
  OBSERVATIONS: <仅当非空时输出>
  REPORT: .dsh/logs/<filename>
  ```

## 5. 反向回路、止损与交付

- **唯一反向通路**：下游或审计发现规格遗漏/公共接口错误只能回报，由主控改规格 → `caslatch lock spec` → `codex` 同步测试与 `caslatch lock test` → `dsh` 更新实现。
- **测试快回路**：不削弱断言强度的笔误/fixture 路径修正，主控批准后直接修测试并刷新 `caslatch lock test`。
- **越界 / 篡改锁**：回退越界改动，换全新对应角色 Agent（测试用 `codex`、实现用 `dsh`）收紧白名单重派。
- **门禁红灯**：将 `.dsh/logs/` 失败日志路径交给新 `dsh` 定点修复；几行残余由主控补齐。
- **熔断上限**：同一子工单最多重派 **2 次**，同一切片反向回路最多 **2 次**；超限由主控接手，接手改完后仍须执行一次异质审计（非直改小修时）与 `caslatch gate`。
- **交付红线**：所有执行 Agent（`dsh` / `codex`）禁止 `commit`/`push`/`reset`/`checkout`/`stash`/`clean`/打 tag/部署；用户说「提交」只做本地 `git commit`，未获明确授权绝不推送或发布。
