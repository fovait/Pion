# AGENTS.md

本项目是一个学习型项目：用 TypeScript + Node.js 从零实现一个定制化 coding agent，
参考 [`earendil-works/pi`](https://github.com/earendil-works/pi) 的核心机制，但不复刻完整
Pi，也不把 Pi 的公共 API 当作 Pion 的 API。

本文件保存长期协作和教学规则；V1 的「做什么」见 [`docs/SPEC.md`](docs/SPEC.md)，模块
边界见 [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md)，分阶段任务见
[`docs/PLAN.md`](docs/PLAN.md)。四份主文档职责不同，修改行为时不要只更新其中一份。

## 1. 学习工作流（最重要）

每个主题必须先讲清楚概念和原理，再在本项目中落地成可运行代码：

```text
问题/概念 → 架构位置 → 真实代码 → 自动验证 → 手动验收 → TS/Node 回顾
                                                              ↓
                                                等待用户明确继续
```

- 用户负责阅读、提问和理解原理；agent 负责在批准的范围内写代码、测试和解释。
- 每次实现都要点明它体现的 TypeScript / Node.js 知识点，并且讲解必须对应仓库真实代码。
- 从 M1 起，每个里程碑退出前都必须完成一次本地学习回顾；M0 在本规则建立前已经完成，基础
  内容继续由主文档承载，除非后续单独补写。回顾必须链接到真实源码和测试，记录概念/心智模型、
  TypeScript 与 Node.js 基础、自动验证和手动验收事实、已知限制、Git 检查点以及自检题；不能把
  计划中的能力写成已经实现。学习回顾默认保存在被 `.gitignore` 排除的 `docs/learning/` 目录，
  只作为本地教学材料，不属于项目必要文件，也不得自动加入 Git 或上传。
- 每个 M0–M7 里程碑结束后必须暂停，等待用户明确说“继续”；不能因为代码已经能运行就
  自动进入下一阶段。
- 未通过自动验证或手动验收的工作必须标记为未完成，不得在总结中宣称为可用能力。
- 发现实现和文档冲突时，先说明证据和影响，再同步修正文档或请求新的任务契约。

## 2. 技术决策（已定）

- 项目品牌名：Pion。
- npm package 名 / CLI 命令：`pion`。
- 语言：TypeScript，由 Node 原生运行；只使用 erasable syntax，不用 `enum`、`namespace`
  或参数属性。
- 模块：ESM（`package.json` 中为 `"type": "module"`），本地导入使用显式 `.ts` 扩展名。
- LLM：DeepSeek API（OpenAI-compatible，base URL `https://api.deepseek.com`），key 通过
  `DEEPSEEK_API_KEY` 提供。
- 开始 M1 的 DeepSeek 实现前必须做 provider preflight：以 DeepSeek 官方文档核对当前
  base URL/endpoint、可用模型名、Chat Completions streaming/SSE 和 tool calls/function
  calling 字段；记录实际核对日期、结论和链接（[Create Chat Completion](https://api-docs.deepseek.com/api/create-chat-completion/)、
  [List Models](https://api-docs.deepseek.com/api/list-models/)、[Tool Calls](https://api-docs.deepseek.com/guides/tool_calls/)）。
  不得把当前模型名永久固化为架构常量；实现时应集中配置，并以该次 preflight 结果为准。
- 依赖：优先使用 Node 内置模块（`fetch`、`fs/promises`、`child_process`、`readline` 等），
  非必要不引入第三方生产依赖。
- session：默认项目内 `.pion/sessions/`，版本化线性 JSONL；该目录由 `.gitignore` 排除。
- V1：trusted local repository、单进程、单 provider、串行工具；不是 OS 沙箱。

## 3. 工具安全与确认

工具权限是 V1 的固定契约，确认门必须在统一 Tool Registry 执行边界，不得散落在具体
工具实现中：

- `read_file`、`list_directory`、`grep` 是只读工具，默认自动执行。
- `write_file`、`edit_file`、`run_command`、`web_fetch` 每次执行前必须展示目标并询问
  简单的 `y/N`，默认拒绝；只有明确输入 `y`/`Y` 才执行。
- 空输入、`n`/`N`、无效输入或 EOF 才算拒绝；拒绝必须在底层副作用之前发生：不写文件、
  不启动子进程、不发请求，并产生 finalized `status: "denied"` 的 tool result。
- Ctrl+C/`AbortSignal` 在确认期间是 aborted：不生成 denied/tool_denied，不执行当前或后续
  工具，不再请求模型；为当前及该 assistant message 中所有尚未开始的 tool calls 生成
  finalized `status: "aborted"`、`isError` 语义的 ToolResult，用于协议闭合。已完成的先前
  tool result 保留。Coordinator 持久化 assistant tool-call message 及一一对应结果后发唯一
  `run_aborted`（若持久化失败则只能发 `run_failed(session_error)`）。
- `web_fetch` 即使是 GET 也算外部网络动作，必须确认。
- `web_fetch` 初始 URL 只允许 `http`/`https`，最多自动跟随 5 次同源重定向；跨源或协议
  变化不自动请求目标，返回包含目标 URL 的结构化结果，要求模型发起新的、重新确认的
  `web_fetch` 调用；每个重定向目标都重新校验协议。
- 工具、模型和网络请求必须支持 timeout、`AbortSignal` 和响应/结果 size limit；限制不能
  被单个工具绕过。
- 自动读取/列举/搜索工具将相对和绝对目标规范化到启动 cwd；拒绝 cwd 外的目标（含
  symlink realpath escape），并默认拒绝直接读取/搜索 `.env`、`.env.*`、`.pion/sessions/**`、
  `.git/**`。deny patterns 必须集中配置并测试；写入工具的确认策略另行处理。
- `cwd` 只是默认路径上下文，不是安全隔离边界。进程继承用户权限，确认后的
  `run_command` 仍可能访问文件、进程和网络并绕过文件工具策略；不要把这些策略描述成
  沙箱。
- 不在代码中硬编码或打印 API key。已知 provider secret（至少 `DEEPSEEK_API_KEY`）不
  默认传入 `run_command` 子进程环境，并在统一 `ToolResult`/message/session 边界做一致
  替换脱敏；不得把 secret 值写入日志。ToolResult 仍可能含仓库内容、命令/网页输出及
  未知敏感数据，session 必须视为本地敏感数据。
- M2 必须先在 Registry 和最小 `read_file` 中落地并测试这套已知 secret 脱敏、cwd/realpath
  和 `.env`/`.env.*`/`.pion/sessions/**`/`.git/**` deny 策略；后续工具复用集中策略。

### ToolSpec 与 ToolDefinition

- provider-facing `ToolSpec` 只能包含 `name`、`description` 和 `parameters` JSON Schema。
- Registry-owned `ToolDefinition` 组合/扩展 `ToolSpec`，另含确认策略、`execute` 和结果
  limit；LLM Port 只接收 readonly `ToolSpec[]`，永远不持有执行函数。
- M1 只定义/传递 `ToolSpec`（纯文本对话可传 `[]`）；M2 才定义 `ToolDefinition`、
  Registry 和执行路径。

## 4. 代码修改纪律

- 开始编码前阅读相关 SPEC、ARCHITECTURE、PLAN 和现有实现；复杂任务先写 Task Contract：
  目标、非目标、允许文件、禁止变更、实现计划、验证计划、回滚方式和假设。
- 只实现当前分配的契约，做最小且可解释的变更；不要借机广泛重构、改公共 API、数据库、
  auth、支付、加密、删除行为或构建体系。
- 未经明确批准不新增生产依赖；优先复用 Node 内置能力和项目已有约定。
- 修改运行行为时同步更新 SPEC/ARCHITECTURE/PLAN 中受影响的部分和追踪矩阵；只改文档时
  不要顺便改运行时代码。
- 保持现有代码、标识符、注释和提交信息使用英文；面向用户的解释和项目手册默认使用
  简体中文。
- 使用 `apply_patch` 编辑文件。不要使用破坏性命令覆盖工作区，不使用格式化器造成无关
  大 diff；保留用户已有改动。

## 5. 验证与质量

- 每一步都必须能运行、可验证；验证命令和结果要在交付中明确报告。
- 默认测试使用 Node 内置 `node:test`、scripted fake LLM、临时目录和本地 HTTP server；
  不让 API key、公网或真实模型成为默认测试依赖。
- live DeepSeek smoke 只能显式 opt-in，且不得打印 key、写入 session 或改变默认检查。
- 测试要覆盖成功路径、错误路径、确认拒绝、timeout、abort、size limit、资源清理和敏感
  信息边界；既要断言已知 provider secret 被过滤/脱敏，也要断言文档和实现不声称未知
  secret 已被隔离；不要削弱测试来让它通过。
- Agent Loop 必须保持内部 `AgentMessage` 与 provider wire message 分离；streaming delta
  仅用于内存/事件，不直接落 session。
- Agent Loop 只返回内部 `RunResult` 和非终态流事件；Application Coordinator 是唯一
  application-level `run_completed`、`run_failed`、`run_aborted` 的 owner。有 session 时，
  completed/failed/aborted 都必须先尝试按因果顺序持久化本次所有可持久化 finalized messages
  （含 user），再发唯一终态；持久化失败只能变成 `run_failed(session_error)`，并保留原 loop
  outcome 作为诊断原因；no-session 跳过存储。每个持久化 finalized assistant tool call 必须
  恰有一个对应 finalized ToolResult；session load 对悬空/重复关联返回 `session_error`，
  不静默发送给 provider。
- 交付摘要至少包含：改动文件、行为变化、验证命令/结果、剩余不确定性。

## 6. Git 工作流

仓库使用 Git 维护可回滚的学习检查点，并基于 MVP 逐步扩展：

- 每个已验证的里程碑对应一个独立提交；提交前不要把多个主题或用户无关改动混在一起。
- 仓库默认只上传项目运行、测试、构建和必要规格/架构文档所需的文件；学习回顾、个人笔记、
  草稿、临时输出和其他项目无关的本地辅助文件默认不跟踪。`.gitignore` 是第一道筛选，不能
  替代提交前的人工检查。
- 在 `git add`、commit 或 push 之前，若候选文件不属于必要项目内容，必须先列出具体路径和用途，
  向用户请求明确确认；未获确认不得暂存、提交或上传这些文件。即使文件已经存在于工作区，
  也不能因它“有助于学习”而推断出上传授权。
- 提交前依次检查 `git status`、拟暂存文件、staged diff、测试结果和敏感信息（key、env、
  `.pion/sessions/`、日志）。
- 不破坏已有提交历史；不使用 `git reset --hard`、`git checkout --` 等破坏性操作覆盖用户
  内容，除非用户明确授权并且目标已确认。
- 未验证的代码不能提交为“完成”；可以保留工作区变更并明确未完成状态。
- 提交信息不得包含 `Co-Authored-By`、AI 署名、模型名、`Generated-by` 或其他自动生成
  footer，除非用户明确要求。
- 如果发现已有用户改动，先避让并报告，不擅自回滚、删除或混入当前提交。
- Git 只维护源码、配置、文档和测试；session、key、环境文件和日志按 `.gitignore` 处理。

## 7. 文档同步与长期演进

- `README.md`：项目入口、当前真实状态、运行方法和导航；不能宣称未实现功能可用。
- `docs/SPEC.md`：行为契约、错误/安全边界、工具、session、CLI 和验收；回答“做什么”。
- `docs/ARCHITECTURE.md`：组件责任、依赖方向、消息/事件/生命周期和设计理由；回答“为什么”。
- `docs/PLAN.md`：M0–M7 的概念、交付、验证、退出条件和暂停点；回答“怎么做”。
- 本地学习回顾：已完成阶段的源码讲解、验证记录和自检题；回答“学到了什么、如何复习”，但不
  属于仓库文档导航和上传清单，默认保存在被忽略的 `docs/learning/` 目录。
- `AGENTS.md`：本文件的长期协作、教学、安全和 Git 约束，不重复整份产品规格。
- 新增 VNext 能力必须先有独立任务契约，评估对 AgentMessage、RunEvent、Session 和安全
  模型的影响；不能为了未来扩展提前污染 V1。

## 8. 当前学习路径

0. 项目脚手架（package.json / tsconfig / ESM）
1. DeepSeek 流式对话（fetch / SSE / abort）
2. 工具调用 + Agent Loop（消息、事件、确认门）
3. coding agent 工具集（文件、搜索、命令、网络）
4. 项目内 session 持久化（线性 JSONL）
5. CLI / REPL、错误处理和中断
6. V1 集成测试与加固
7. 对照 Pi 源码，形成 VNext 决策

每一项的详细概念、代码位置和退出条件以 `docs/PLAN.md` 为准。
