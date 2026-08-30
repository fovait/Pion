# Pion 功能规格说明（SPEC）

本文档回答「做什么」：定义 Pion V1 的用户可见行为、模块契约、边界和验收标准。
它不描述每个模块为什么这样拆分；设计理由和依赖方向见
[`docs/ARCHITECTURE.md`](ARCHITECTURE.md)，实施顺序和学习任务见
[`docs/PLAN.md`](PLAN.md)。

## 1. 项目定位与研究基线

Pion 是一个学习型项目：用 TypeScript + Node.js 从零实现一个个人 coding agent，
在可运行的 MVP 上逐层学习模型协议、工具调用、Agent Loop、会话和 CLI。

研究原型是当前的 [`earendil-works/pi`](https://github.com/earendil-works/pi)；Agent Loop
的阅读入口是其
[`packages/agent/src/agent-loop.ts`](https://github.com/earendil-works/pi/blob/main/packages/agent/src/agent-loop.ts)。
这里的「参考」表示研究机制、边界和演进问题，不表示要复刻 Pi 的全部功能、代码组织或
公共 API。Pion 的实现以本项目的学习目标和本规格为准。

## 2. 当前状态与 V1 边界

### 2.1 当前真实状态

当前仓库已完成 M5，M6 也已完成技术验证并于 2026-08-30 经用户验收闭合：M6 没有 production
`src/` 变更，只新增/强化了三个 integration 测试文件；用户已明确将当前状态标记为 V1 MVP。
M7 尚未开始，等待用户另行明确继续。provider-independent 的
内部消息、`LLMPort`、`LLMEvent`、provider-facing `ToolSpec`、DeepSeek Chat Completions
adapter、串行 Agent Loop、统一 Tool Registry、known-secret 脱敏、七个 coding 工具、线性
JSONL Session Store、最小 Application Coordinator 和正式 CLI/REPL 都已落地。生产
`read_file` 默认有 256 KiB 的有限
读取上限，并以 `O_NONBLOCK` 打开后在同一 handle 上 `fstat`，在读取前拒绝 FIFO 等非普通
文件；adapter 支持真实 SSE 文本
流、usage、tool-call delta 基础组装、`[DONE]`、timeout、abort、HTTP/协议错误和响应字节
上限；Agent Loop 支持多轮 continuation、未知工具/坏参数/工具错误作为模型可见结果、
`maxTurns`、确认期 abort 和 finalized tool-result 闭合。

DeepSeek continuation 在 adapter 边界把 finalized assistant tool calls 和 tool results 映射
为 provider wire message，并继续显式设置 `thinking.type=disabled`；streaming tool-call
delta 的具体分片形状仍是 OpenAI-compatible 推断，不能当作 provider 永久承诺。

M5 的 offline `env -u DEEPSEEK_API_KEY npm run check` 验证记录为 typecheck 和 257 个测试
全部通过，其中 M5 新增 33 个测试；默认检查不需要 key 或公网，本地 HTTP 测试只使用
loopback，并用临时目录、本地 HTTP server、真实 JSONL 文件、Scripted LLM、fake Registry 和
controlled stdio 验证文件、进程、网络、持久化、恢复、CLI 和终态边界。2026-08-29 手动执行
`./src/index.ts --help`，exit 0 且显示安全提示；在真实 PTY 执行 `./src/index.ts --no-session`
后于 idle `pion>` 按 Ctrl+C，exit 0，确认没有模型请求且没有创建 session。上述 offline/default
check 不使用 key 或公网；2026-08-30 另经用户授权执行了受限真实 DeepSeek one-shot。此前 M2
的真实 provider smoke 已完成：2026-08-24 经用户明确外发授权
运行 `npm run smoke:agent`，exit 0，观察到 `[tool read_file success]`、模型回答 package name
为 `pion`、version 为 `0.1.0` 和 `run: completed`；未创建 session，未见 key，真实 DeepSeek
continuation 成功。该 smoke 的 wrapper 仍只允许精确 `path: "package.json"`，不能把结果扩大解释
为其他工具已由真实模型验证。M2 已形成独立 Git 检查点 `363f025`，M3 检查点为
`4af4666`；M4 的 Session Store、Coordinator 和离线/本地验证已经完成。

M6 的 `env -u DEEPSEEK_API_KEY npm run check` 在允许本地 loopback 的环境中通过 typecheck 和
`263/263` 测试，较 M5 的 `257/257` 新增 6 个测试；受限沙箱中观察到的 15 个失败均是监听
`127.0.0.1` 的 `EPERM`，不是代码失败。三个 integration 文件证明 production CLI 装配并向
模型投影全部七个 `ToolSpec`；真实 CLI 跨层执行覆盖 `list_directory`、`read_file`、
`edit_file`、`run_command`、`web_fetch`，包括 edit deny/approve、command
deny/approve/non-zero、web deny/approve 及真实本地 HTTP 的 5 跳、6 跳、loop、cross-origin
边界，并以真实 JSONL 验证三工具
success/aborted/aborted 顺序和新 Store/Coordinator 恢复。M6 没有新的 DeepSeek 或公网调用，
历史 M2/M5 授权不扩展；`grep` 和 `write_file` 的执行行为继续由既有 focused tests 覆盖。

2026-08-30 的真实 PTY 手动验收覆盖 question（实际调用 `list_directory` 和 `read_file` 两个只读工具，
无需确认，exit 0）、edit deny/approve、command
success/non-zero、web `/start` 到 `/final`、session 恢复（14 条 finalized messages），以及
active model/confirmation Ctrl+C（exit 130、abort statuses）和 idle Ctrl+C（exit 0）；临时
资源已清理。S-01–S-16 已逐项 audit，没有未批准例外，也没有引入 VNext 能力。未知 secret
仍不作隔离承诺，session 仍是本地敏感数据。

`src/index.ts` 是正式 CLI 入口：通过 Node 原生 `process.loadEnvFile` 加载启动 cwd 下的
`.env`（缺失文件允许继续），再将显式配置交给 `runCli`；package `bin` 提供本地 `pion`
命令。`runCli` 本身不读取环境变量，也不直接调用 `process.exit`，以便使用 controlled
stdio 测试。M5 的自动测试已经覆盖正式 CLI 的参数、输出、session 选择、REPL、确认和中断
边界；idle 真实终端 TTY 已手动验收。2026-08-30 又以真实 Node 进程、真实 PTY、fake LLM 和
`--no-session` 验收 active 模型等待与确认等待：两者均由 Ctrl+C 得到 `run_aborted`/exit 130，
确认场景没有执行工具、产生 denied 或发起后续模型请求，且两项都不访问公网、仓库或 session。
同日经用户单独授权完成真实 DeepSeek M5 受限 one-shot：工具定义为空、`--no-session`，只发送
已披露的 system/user 文本；exit 0，模型返回 `Pion M5 live smoke ok`，随后产生唯一
`completed` 终态，未发送仓库内容、创建或修改 session、打印 key。该结果只验证最小文本
provider 路径，不证明工具调用或 session 路径。M5 已闭合；M6 技术验证和用户验收已完成，
M6 已闭合，当前状态为 V1 MVP。M7 尚未开始，等待用户另行明确继续；这不表示生产就绪、OS
sandbox 或真实 DeepSeek 全工具端到端验证已经完成。

### 2.2 V1 目标

V1 是一个单进程、单用户、单 DeepSeek provider、面向可信本地仓库的命令行 coding agent：

- 支持一次性任务和交互式 REPL。
- 以流式方式接收模型文本和工具调用，并串行执行工具形成 Agent Loop。
- 提供七个工具：`read_file`、`write_file`、`edit_file`、`list_directory`、`grep`、
  `run_command`、`web_fetch`。
- 保存和恢复项目内的线性 JSONL session。
- 有统一的确认、错误、取消、超时和输出大小限制。
- 默认测试不依赖 API key、公网或真实模型。

### 2.3 V1 non-goals 与 VNext

V1 明确不包含：多 provider 注册体系、TUI、JSON/RPC 或 SDK、工具并行、steering/
follow-up 队列、session 树/分支、自动 compaction、retry/backoff、extensions/skills/
插件、多模态、自动 Git 提交/推送，以及真正的操作系统沙箱。

这些属于 VNext 候选，必须在独立设计和验收中引入，不能因为实现方便而提前改变 V1
契约。

## 3. 全局技术和运行约束

- 项目品牌名：Pion。
- npm package 名 / CLI 命令：`pion`。
- TypeScript 由 Node 原生运行，仅使用 erasable syntax；不使用 `enum`、`namespace`、
  参数属性等需要额外运行时转换的语法。
- ESM；`package.json` 使用 `"type": "module"`，本地导入使用显式 `.ts` 扩展名。
- LLM 使用 DeepSeek OpenAI-compatible API，base URL 为
  `https://api.deepseek.com`；key 仅从 `DEEPSEEK_API_KEY` 读取。
- 优先使用 Node 内置能力（`fetch`、`fs/promises`、`child_process`、`readline` 等），
  不为 V1 引入非必要生产依赖。
- 默认工作目录是启动 `pion` 时的 `process.cwd()`；相对路径以它为基准。
- 自动读取/列举/搜索工具将相对或绝对目标规范化到启动 cwd；拒绝 cwd 外目标（包括
  symlink realpath escape），并默认拒绝直接读取/搜索 `.env`、`.env.*`、`.pion/sessions/**`、
  `.git/**`。deny patterns 必须集中配置并测试；这只是文件工具策略，不是沙箱。
- 工具执行保持串行，单个 run 只由一个 active loop 驱动。

## 4. 顶层架构契约

```mermaid
flowchart TD
    CLI[CLI / REPL\n输入、显示、Ctrl+C] --> APP[Application Coordinator\n组装依赖、路由事件、持久化]
    APP --> LOOP[Agent Loop\nmodel → tool → model]
    LOOP --> PORT[小型 LLM Port\n内部消息与流事件]
    PORT --> DS[DeepSeek Adapter\nHTTP、SSE、wire message]
    LOOP --> REG[Tool Registry\nschema、校验、确认、分派]
    REG --> TOOLS[七个工具\n文件、搜索、命令、网络]
    LOOP --> EVENTS[强类型运行事件]
    EVENTS --> APP
    APP --> SESSION[线性 JSONL Session\n只追加 finalized messages]
```

模块职责必须保持如下边界：

- CLI/REPL 负责参数、提示符、展示事件和 Ctrl+C，不直接实现模型协议或工具细节。
- Application Coordinator 负责一次 run 的组装、系统提示/历史加载、事件路由和 session
  写入；它是唯一 application-level `run_completed`、`run_failed`、`run_aborted` 终态事件
  的 owner，不决定 Agent Loop 的内部循环条件。
- Agent Loop 负责模型轮次、工具调用顺序、内部终止条件和 abort 传播；它只返回内部
  `RunResult` 并发出非终态流事件，永不直接发 application-level 终态事件。
- LLM Port 只暴露 `stream` 等最小能力；DeepSeek Adapter 负责 HTTP、鉴权、SSE 和
  provider wire message 的转换。
- Tool Registry 负责工具定义、参数校验、统一执行边界和结果标准化；具体工具不直接
  调用 CLI 或 session。
- Session 只追加已经 finalized 的内部消息，并在统一边界应用已知 secret 脱敏；它不主动
  记录 provider 请求体、key、完整环境快照或认证 header。ToolResult 仍可能含仓库内容、
  命令/网页输出及未知敏感数据，因此 session 是本地敏感数据。

内部 `AgentMessage` 必须与 DeepSeek/OpenAI-compatible wire message 分离：provider 的
字段、delta 组装和 tool-call id 只在 adapter 边界内转换，不能让工具或 session 依赖
provider 的字段形状。

## 5. Agent Loop 契约

一次 run 的控制流如下：

```text
用户输入 finalized user message
             ↓
      写入当前内存上下文
             ↓
       LLM stream 一轮
             ↓
  组装 finalized assistant message
       ┌─────┴─────┐
       │           │
   无工具调用     有工具调用
       │           ↓
   run complete   串行逐个执行
                       ↓
             finalized tool result
                       ↓
                 回到 LLM stream
```

Agent Loop 只返回内部 `RunResult`（例如 completed、failed、aborted 及诊断信息）和非终态
流事件；它不发 `run_completed`、`run_failed` 或 `run_aborted`。Application Coordinator
是唯一 application-level 终态事件 owner。

必须满足：

1. 每一轮只发送当前上下文和 readonly `ToolSpec[]`；工具调用按模型给出的顺序串行处理。
2. assistant 的文本、tool call 和 tool result 在一轮结束后才成为 finalized message；内部
   流式 delta 仅用于当前 run 的事件和内存组装，不直接写 session。CLI 仍接收
   `assistant_delta`，但因 `SecretRedactor` 是 opaque、无法识别跨 delta 分片的 known secret，
   M5 不逐块写 stdout；同一 application run 内所有 finalized assistant content 会缓存，在
   `run_completed`、`run_failed`、`run_aborted` 或安全的 `finishRun()` 时拼接整 run，只做一次完整
   脱敏后才写 stdout。未 finalized 的 aborted/failed partial content 不输出，响应在 terminal
   时显示。这是 M5 的安全优先 tradeoff；跨多 turn 的 known secret 分片脱敏已有回归覆盖，未来
   实时 UI 必须先提供跨 chunk 的 carry-aware redactor。
3. 没有 tool call 时完成 run；达到 `maxTurns` 时以明确错误结束，不无限循环。
4. 未知工具名、参数不是合法 JSON、参数校验失败和工具执行失败，都转换为结构化的
   tool result 返回模型；这些情况不能让整个进程崩溃。
5. provider 协议错误、HTTP 错误和内部不变量错误使 Loop 返回 failed result，并通过错误
   事件/诊断报告；session 写入由 Coordinator 在终态边界处理，不能吞掉错误，也不能伪装
   为成功。
6. `AbortSignal` 从 CLI 传入 loop、LLM 请求和工具；abort 后不得执行当前或后续工具，也
   不得再请求模型。若一个 assistant message 含多个 tool calls，已完成的先前 tool result
   保留；当前及所有尚未开始的 tool calls 各生成一个 finalized、`status: "aborted"` 且
   `isError` 语义为 true 的 ToolResult，用于协议闭合。
7. 一个 run 结束后，Coordinator 对 completed/failed/aborted outcome 都先尝试按因果顺序
   持久化本次所有可持久化 finalized messages（包括 user、assistant tool-call message 及
   一一对应的 tool results），再发唯一终态事件；未完成 delta 不持久化。
8. 有 session 时，若持久化失败，最终只能发 `run_failed`，错误类别为 `session_error`，
   并保留原 Loop outcome 作为诊断原因；不能先发 completed/aborted 后再发 failed。无
   session 时跳过存储，但仍只发一个终态事件。

推荐的初始 `maxTurns` 是 20；它是配置项而不是无限制默认值。

## 6. 消息、工具和运行事件

### 6.1 内部消息

内部消息至少覆盖以下角色/形状：

- `system`：运行时系统指令；默认不由用户直接编辑。
- `user`：用户输入。
- `assistant`：模型文本和/或结构化 tool calls。
- `tool`：对应某个 tool call 的结构化结果。

每个 tool call/result 都带稳定的 `toolCallId`；消息序列保持因果顺序。M4/V1 当前内部消息
不包含通用 `metadata` 字段，严格 session loader 会拒绝未知字段；未来如需 metadata，必须先
扩展 AgentMessage 和版本化 session 契约。ToolResult 可能携带仓库内容、命令/网页输出及未知敏感数据；统一边界
必须对当前进程已配置的已知 provider secret 值做一致替换脱敏，不能声称未知 secret 已
被隔离。

Session invariant：每个被持久化的 finalized assistant tool-call message，必须恰有一个
具有相同 `toolCallId` 的 finalized ToolResult；结果可以是 success、error、denied 或
`status: "aborted"`/`isError: true`。session load 必须校验一一对应关系，发现悬空或重复
关联时返回 `session_error`，不得静默把不完整历史发送给 provider。

### 6.2 Tool Registry 与统一执行边界

provider-facing `ToolSpec` 仅包含 `name`、`description` 和 `parameters` JSON Schema。
Registry-owned `ToolDefinition` 组合/扩展 `ToolSpec`，另含必填的确认策略、`execute` 函数和
结果大小限制。每个 definition 必须显式声明 `confirmation: { type: "never" }` 或
`{ type: "always", describeTarget }`；Registry 注册时严格做运行时校验，缺失、非法 type、
多余字段或缺失 `describeTarget` 都 fail-closed 并拒绝注册，不使用隐式默认值。三个只读工具
显式声明 `confirmation: { type: "never" }`，四个副作用/外部动作工具显式声明 `always` 并
提供 `describeTarget`。LLM Port 只接收 readonly `ToolSpec[]`，永远不持有执行函数。M1 只定义和
传递 `ToolSpec`；M2 定义了 `ToolDefinition`、Registry 和执行路径；M3 的
`createCodingToolDefinitions` 共享一份路径策略并按固定顺序装配七工具。来自模型的参数先
作为 `unknown` 接收，再运行时校验；不能只依赖 TypeScript 类型断言。

当前 `ToolResult.status` 是 `success`、`error`、`denied` 或 `aborted`；`truncated` 是与
status 正交的布尔字段，表示结果内容是否在统一边界被截断，而不是另一种终态。
Tool call metadata 在 Registry 统一校验：`toolCallId` 为非空且最多 128 个 UTF-8 字节，
工具名只允许 `[A-Za-z0-9_-]` 且最多 64 个 UTF-8 字节，错误 code 最多 64 个 UTF-8 字节。
四种 `ToolResult` 状态共享完整 JSON envelope 的默认 64 KiB 上限；限制作用于整个 envelope，
不是只限制 `content`，超限时只能得到有明确 `truncated` 标记的结果或可解释错误。Loop
生成的 synthetic 或二次脱敏 `ToolResult` 也必须复用完整 envelope 限制；`RunDiagnostic` 的
`message` 与 `causeCode` 各有 8 KiB 上限。

确认门位于 Registry 的统一执行边界，而不是散落在七个工具中：

| 工具 | 默认策略 | 确认时展示的目标 |
| --- | --- | --- |
| `read_file` | 自动执行 | 规范化后的文件路径 |
| `list_directory` | 自动执行 | 规范化后的目录路径 |
| `grep` | 自动执行 | pattern 与搜索路径 |
| `write_file` | 每次 `y/N` | 文件路径、预计写入内容摘要/大小 |
| `edit_file` | 每次 `y/N` | 文件路径、替换摘要/大小 |
| `run_command` | 每次 `y/N` | 完整 command、cwd |
| `web_fetch` | 每次 `y/N` | 完整 URL；这是外部网络动作 |

确认提示必须清楚展示目标并说明默认拒绝。只有明确输入 `y`/`Y` 才能执行；空输入、
`n`/`N`、EOF 或无效输入视为拒绝。拒绝时：

- 不调用底层工具函数，不创建/修改文件，不启动子进程，不发起网络请求；
- 产生 finalized、包含 `status: "denied"`、tool call id 和拒绝原因的 tool result；
- 发出 `tool_denied` 事件，让 CLI 能展示结果；
- Agent Loop 可以把该结果交给模型继续处理，拒绝本身不等于整个 run 失败。

Ctrl+C/`AbortSignal` 在确认期间不是拒绝，而是 aborted：不调用当前或后续工具，不生成
denied/tool_denied，也不再请求模型。对于当前 assistant message 中尚未开始的每个 tool
call，各生成一个 finalized、`status: "aborted"`、`isError: true` 语义的 ToolResult；已
完成的先前 tool result 保留。Loop 返回 aborted result；Coordinator 按终态规则持久化
assistant tool-call message 及一一对应结果后发唯一 `run_aborted`，若持久化失败则最终
只能发 `run_failed(session_error)`。

### 6.3 七个工具的 V1 行为

以下 V1 工具契约已经在 M3 的具体实现、统一 Registry 装配和自动测试中落地。M4 已把这些
消息/结果形状接入 session 恢复与终态持久化；正式 CLI/REPL 已由 M5 接入，M6 又以跨层
integration tests 和手动 TTY 场景完成技术验证并通过用户验收，当前状态为已闭合的 V1 MVP。

#### `read_file`

- 输入：`path: string`。
- 相对或绝对目标都先规范化到启动 cwd；cwd 外目标（包括 symlink realpath escape）和
  `.env`、`.env.*`、`.pion/sessions/**`、`.git/**` 直接读取默认拒绝。
- 输出：文本内容、路径和读取字节数；结果超过限制时明确标记截断或失败。
- 生产默认最多读取 256 KiB；读取上限在打开/读取过程中都必须保持有限，不能根据不可信的
  文件大小无限分配内存。
- 目标以 `O_NONBLOCK` 打开，并在同一 handle 上执行 `fstat`；FIFO 等非普通文件在任何读取
  前拒绝，避免特殊文件阻塞或被当作普通文本资源。
- 文件不存在、路径是目录、无权限、编码错误等，返回结构化错误 tool result，不崩溃。

#### `write_file`

- 输入：`path: string`、`content: string`。
- 经确认后创建或覆盖文件，必要时创建父目录；输出路径和写入字节数。
- content 上限为 256 KiB；写入采用同目录临时文件加 rename，覆盖已有普通文件时保留其
  rwx 权限位，新文件遵循进程 umask。
- 父目录无法创建、写入失败或 abort 时不把失败报告为成功。覆盖行为必须在确认提示
  中明显可见。

#### `edit_file`

- 输入：`path: string`、`old_text: string`、`new_text: string`。
- 经确认后只允许唯一精确匹配并替换一次。
- 输入和结果都受 256 KiB 限制；不匹配或匹配多次时在写入前失败，保证不修改文件；
  成功时同样原子替换并输出替换结果和字节数。

#### `list_directory`

- 输入：可选 `path`，缺省为 cwd。
- 相对或绝对目标都先规范化到启动 cwd；cwd 外目标（包括 symlink realpath escape）和
  `.env`、`.env.*`、`.pion/sessions/**`、`.git/**` 直接列出默认拒绝。
- 输出文件/子目录名称、类型和必要的有限元数据。
- 默认非递归；可选择递归。目录项按路径确定性排序，symlink 作为叶节点不跟随；默认跳过
  `node_modules`，统一 deny 策略拒绝 `.git` 等受保护目录，并报告 skipped/truncated 原因。

#### `grep`

- 输入：`pattern: string`、可选 `path`，以及可选的有限搜索选项。
- 相对或绝对目标都先规范化到启动 cwd；cwd 外目标（包括 symlink realpath escape）和
  `.env`、`.env.*`、`.pion/sessions/**`、`.git/**` 直接搜索默认拒绝。
- 输出匹配文件、行号和行内容；使用明确的正则/文本语义，非法 pattern 返回错误。
- 默认是大小写敏感的正则递归搜索；pattern 最多 1024 UTF-8 字节，默认最多检查 1000 个文件、
  每文件读取 256 KiB、返回 200 个匹配行，每行文本最多 4096 UTF-8 字节。第一个匹配列按 1-based
  Unicode code point 计数。
- 正则在 worker 中运行；搜索遵守 10s timeout、abort 和输出限制，timeout/abort 会终止
  worker，不因单个不可读、过大或非法 UTF-8 文件崩溃。

#### `run_command`

- 输入：`command: string`，可选 cwd 不得绕过确认。
- 经确认后用 shell 在当前用户权限下启动子进程，返回有限的 stdout、stderr、退出码和
  signal；默认 timeout 为 60s，原始合并输出上限为 1 MiB，结构化 payload 上限为 24 KiB。
- timeout/abort/输出超限会回收子进程；POSIX 使用独立进程组 TERM→KILL，Windows 只提供
  较弱的单进程回收保证。
- `DEEPSEEK_API_KEY` 及配置的已知 provider secret 默认不传入子进程环境，ToolResult 返回
  前仍由 Registry 统一脱敏。
- 命令可能读取环境变量或访问网络；项目不把它当作安全沙箱，确认提示必须展示完整
  command 和 cwd。

#### `web_fetch`

- 输入：`url: string`。
- 初始 URL 必须是无用户名/密码、无 fragment 的绝对 `http`/`https` URL，最多自动跟随
  5 次重定向；每个 redirect target 都重新校验协议。
- 只自动跟随同源重定向（scheme、host、port 均相同）；跨源或协议变化不请求目标，返回
  包含目标 URL 的结构化结果，要求模型发起新的 `web_fetch` tool call，从而重新经过
  `y/N` 确认。
- 经确认后使用 Node `fetch` 的 streaming body，返回最终 URL、状态码、content type、
  响应文本和重定向记录；默认整体 timeout 为 30s，响应 body 上限为 1 MiB，结构化 payload
  上限为 24 KiB。
- 非 2xx、非法 URL、网络错误、超时和响应过大都返回清晰错误；V1 不承诺 HTML 转 Markdown。
- 即使是只读意义上的 HTTP GET，也属于外部网络动作，始终需要确认。

所有工具结果都必须是有限大小的、可序列化的内部结构；原始异常对象、header 中的凭据
和整个环境对象不得直接传给模型或 session。已知 provider secret 值在 ToolResult、message
和 session 边界统一替换脱敏；ToolResult 仍可能含未知敏感数据，不能声称未知 secret 已
被隔离。

## 7. Session 契约

- 默认目录：当前项目内 `.pion/sessions/`；不得默认写入用户 home 目录。
- 格式：版本化的线性 JSONL。M4/V1 每行精确为
  `{ "version": 1, "type": "message", "message": AgentMessage }`；不支持额外 metadata
  record，未知/缺失字段和未知版本/type 都是 `session_error`。
- session id 必须匹配 `[A-Za-z0-9][A-Za-z0-9_-]{0,127}`；默认使用随机 UUID。路径基于真实
  启动 cwd，逐级拒绝 `.pion`、`sessions` 或目标文件为 symlink/错误类型；新目录/文件请求
  `0700`/`0600`，权限收紧和 no-follow 能力按平台 best effort。路径检查与实际 `open()` 之间
  的 TOCTOU 不在 V1 防御范围内，只能在 trusted local repository 威胁模型下使用。
- 每条 record 的原始 UTF-8 上限为 2 MiB；加载使用 fatal UTF-8 解码，接受 LF、CRLF 和合法的
  无尾换行最后一条，拒绝空记录、损坏 JSON 和超限记录。
- 追加顺序：`system`/`user`/`assistant`/`tool` 等 finalized messages 按发生顺序追加；
  不记录 streaming delta、临时确认提示或未完成的 assistant message。
- 对 assistant tool-call message，必须按因果顺序追加恰好一个对应 finalized ToolResult；
  `denied` 和 `status: "aborted"`/`isError: true` 都是可持久化的结果。
- 恢复：读取并校验版本和记录顺序；损坏行、未知版本或非法消息必须报告 session 错误，
  不能静默丢弃历史。
- 恢复时校验每个 assistant tool call 与 ToolResult 的一一对应关系；悬空或重复关联都是
  `session_error`，不得静默加载后发送给 provider。
- Store 必须先成功 `load()` 才允许 `appendBatch()`；一个 Store 实例同一时间只允许一个
  load/append 操作。一个闭合批次序列化成单个 LF 结尾 append payload；这不提供跨 Store/
  跨进程锁、进程崩溃原子性或事务保证，写入失败后的 Store fail-closed。
- Coordinator 有 Store 时先加载；仅空历史采用 seed messages。它把 Loop 返回完整历史中
  `loaded.length` 之后的 finalized messages 作为本次追加批次。completed/failed/aborted
  都先等待追加完成，再发唯一 application terminal event；load/append 失败只发
  `run_failed(session_error)`，append 失败还保留不含消息正文的脱敏原 outcome 摘要。
- 无 Store 时完全跳过 load/append。若 Loop 在构建初始消息之前因配置错误返回空 messages，
  Coordinator 不重建 seed/user，追加空批次；这是 M4 依赖当前 `RunResult` 完整历史形状的
  已知限制。
- V1 只有线性历史，不支持树、分支、合并或自动 compaction。
- Pion 不主动记录 `DEEPSEEK_API_KEY`、完整 `process.env`、认证 header、provider secret
  或配置快照；已知 provider secret 值在 ToolResult、message 和 session 边界统一替换脱敏，
  且不把 secret 值写入日志。ToolResult 可能含仓库内容、命令/网页输出及未知敏感数据，
  因此 session 必须视为本地敏感数据，不能声称未知 secret 已被隔离。
- `.pion/sessions/` 由项目 `.gitignore` 排除；用户若主动复制或提交它，属于用户的外部
  决策，不改变 Pion 的默认行为。

## 8. CLI / REPL 契约

M5 已实现以下 CLI 语法。正式入口从启动 cwd 的 `.env` 加载 `DEEPSEEK_API_KEY`，本地
package `bin` 名称为 `pion`；`runCli` 只接收显式参数，不读取环境变量或直接结束宿主进程：

```text
pion [--no-session] [--continue | --session <id>] [prompt...]
pion --help
```

选项可以与 prompt token 交错出现；`--` 结束选项解析，后续 token 全部属于 prompt。`--help`
必须单独使用；未知选项、重复选项和 session 选项冲突均为参数错误，进程退出码为 2。

| 模式 | 行为 |
| --- | --- |
| one-shot | 有一个或多个 prompt token 时合并为一次 prompt，运行一个 Agent Loop，完成后退出 |
| REPL | 没有 prompt 时进入 REPL；反复读取用户输入，空行不启动 run，可继续下一次任务 |
| 默认 session | 未指定 session 选项时创建一个新的安全 id；REPL 中的多次 run 复用它 |
| `--continue` | 只在当前项目的 `.pion/sessions/` 中选择合法普通 JSONL 文件；按 mtime 最新选择，相同 mtime 按 id 升序。没有可继续的 session 时返回 `session_error` |
| `--session <id>` | 只接受安全 session id；已有文件恢复线性历史，缺失文件作为空历史新建；不接受任意路径或文件查看模式 |
| `--no-session` | 本次运行完全不读取或写入 Session Store，也不创建 session 目录 |
| `--help` | 输出最小用法、模式和安全提示后退出 |

交互行为：

- active run 时按 Ctrl+C 发送 abort；等待工具、网络或模型响应都必须可取消。
- one-shot active Ctrl+C 会等待 Coordinator 完成 abort，再以 130 退出；REPL active Ctrl+C
  会 abort 当前 run，完成收尾后回到 idle。idle REPL 的 Ctrl+C 正常退出（0），不把它误报
  为 active run 失败；当前 run 停止期间收到的第二次 Ctrl+C 会被忽略，不强杀进程。
- 工具确认在统一边界显示到交互界面；一个 LineReader 串行复用 REPL 输入和 confirmation，
  不并发读取 stdin。CLI 虽接收 `assistant_delta` 事件，但 stdout 不逐块实时输出；同一 application
  run 内所有 finalized assistant content 在 `run_completed`、`run_failed`、`run_aborted` 或安全
  的 `finishRun()` 时拼接整 run，只经统一脱敏一次后输出。未 finalized 的 aborted/failed partial
  content 不输出，响应在 terminal 时显示。help 同样写 stdout；stderr 输出 prompt、确认提示、
  工具/运行状态及诊断，且这些输出与 JSONL session 相互隔离。这是 M5 的安全优先取舍；跨多
  turn 的 known secret 分片脱敏已有回归覆盖，未来恢复实时 UI 时必须使用能跨 chunk 识别 secret
  的 carry-aware redactor。
- 退出码约定：`0` 成功、help 或 REPL 正常退出，`1` run/provider/session/internal 失败，`2`
  参数或配置错误，`130` one-shot active 用户中断。session failure 覆盖原 Loop outcome 并
  以 1 返回；单次工具失败或用户拒绝由 ToolResult 表示，不自动把仍可继续的 run 改成进程失败。

## 9. 安全、资源和威胁模型

Pion V1 是 trusted local repository 工具，不是沙箱：

- 工具进程继承启动用户的文件、进程和网络权限。
- `cwd` 只是默认路径解析上下文，不是安全隔离边界；自动读取/列举/搜索工具会将相对/绝对
  目标规范化到 cwd，拒绝 cwd 外目标（含 symlink realpath escape），并默认拒绝直接读取/
  搜索 `.env`、`.env.*`、`.pion/sessions/**`、`.git/**`。这些 deny patterns 必须集中配置
  并测试，不能被描述为沙箱。
- `run_command` 可能执行任意 shell 命令，`web_fetch` 可能访问外部网络；用户应只在
  信任的仓库和环境中运行；它经确认后仍可能绕过文件工具的 workspace/deny 策略。
- 已知 provider secret（至少 `DEEPSEEK_API_KEY`）不默认传入 `run_command` 子进程环境。
  Pion 不主动记录 key/env/header；已知 secret 值在 ToolResult、message 和 session 边界
  统一替换脱敏，且不把 secret 值写入日志。工具输出若含未知敏感值，V1 不承诺能识别或
  隔离，session 必须视为本地敏感数据。

所有外部边界都要有可测试的资源控制，初始默认值可在实现时集中配置：

| 边界 | 初始限制 |
| --- | --- |
| 单次模型请求 | timeout 60s，可由 abort 提前结束 |
| 单次模型流响应 | 默认 1 MiB 原始网络字节，超出时取消 reader 并报错 |
| 单个命令 | timeout 60s，abort 时回收子进程 |
| 单次 web 请求 | timeout 30s，限制响应体大小 |
| 单个完整 ToolResult envelope（四种 status 共用，含 synthetic/二次脱敏结果） | 默认 64 KiB，超出时截断并标注或报错 |
| RunDiagnostic message / causeCode | 各 8 KiB |
| tool call metadata | name 64 UTF-8 bytes、toolCallId 128 UTF-8 bytes、error code 64 UTF-8 bytes |
| 单个 web response | 默认 1 MiB，超出时终止/报错 |
| Agent Loop | 默认最多 20 turns |

限制超出必须成为可解释的错误或截断结果；不能静默放宽限制，也不能吞掉 abort。

## 10. 事件与错误契约

非终态 `RunEvent` 是 CLI、session 和测试之间的稳定观察边界，至少包含：

`run_started`、`assistant_delta`、`assistant_message_finalized`、`tool_call_requested`、
`tool_confirmation_required`、`tool_started`、`tool_finished`、`tool_denied`。

事件必须带 run 标识和必要的 tool call 标识；delta 事件可高频产生但不落盘。当前 Loop 将
事件监听器抛错视为 observer failure，在 Loop 内统一转换为 `internal_error` 的 failed
`RunResult`，并完成必要的工具结果闭合；不能把该异常交给 Coordinator，也不能让一个 UI
listener 破坏工具/消息核心状态。事件 listener 是同步观察边界；返回 Promise 属于 observer
contract violation，不能把 async listener 当作排队/背压机制。
`run_completed`、`run_failed`、`run_aborted` 不属于 M2 `RunEvent`；M4 以独立的
`ApplicationTerminalEvent` 联合表达，并由 Application Coordinator 在持久化边界之后发出
唯一一次。Agent Loop 仍只返回内部 `RunResult` 和上述非终态流事件。

错误至少按以下类别区分：

- `invalid_input`：CLI 参数、URL、pattern 或 tool args 不合法；
- `provider_error` / `protocol_error`：HTTP、鉴权、SSE 或 wire message 解析失败；
- `timeout`：adapter 自身的模型请求 deadline 到期；
- `response_too_large`：provider 响应超过配置的原始字节上限；
- `tool_error`：工具执行失败、退出码非零、响应非 2xx 或资源限制；
- `denied`：用户以 `n`/`N`、空输入、无效输入或 EOF 拒绝，表示无副作用的拒绝；
- `session_error`：目录、JSONL 版本、记录或读写失败；
- `aborted`：用户或上层 `AbortSignal` 主动取消；
- `internal_error`：违反内部不变量或未预期异常。

错误报告应包含可行动的 message、稳定类别和必要的目标信息；已知 provider secret 值
必须在 ToolResult、message、session 和日志边界统一替换脱敏，不记录 secret 值。原始堆栈
只进入受控 stderr/debug 输出，不作为模型消息直接透传。ToolResult 可能含未知敏感数据，
不能声称未知 secret 已被隔离。

## 11. 测试与验收契约

默认使用 Node 内置 `node:test`，不增加非必要生产依赖。测试分层如下：

- 单元测试：SSE/delta parser、消息转换、参数校验、确认门、各工具的错误/限制分支。
- Agent Loop 集成测试：使用 scripted fake LLM，覆盖无工具、多轮工具、未知工具、拒绝、
  tool error、maxTurns、确认期 abort 和 abort 后不再请求模型；不需要 API key。
- 多工具 abort 回归：第 1 个 tool 完成，第 2 个在确认时 abort，第 3 个未启动；断言第
  2/3 个无副作用、无 denied/tool_denied，各有 finalized aborted ToolResult（`isError`），
  无后续模型请求；session 因果顺序完整且可恢复。
- session 测试：使用临时目录，验证版本化 JSONL、只保存 finalized messages、恢复、坏行
  和敏感字段边界；断言 assistant tool-call 与 ToolResult 一一对应，悬空/重复记录为
  `session_error`；断言已知 provider secret 被过滤/脱敏，也断言未知 secret 不被声称为已
  隔离。Coordinator 集成测试必须重建 Store 后继续对话，并验证 delta/provider wire 字段不
  落盘、三种 outcome 的持久化先于唯一终态以及 session failure 覆盖原终态。
- CLI 测试：使用可控 stdin/stdout/stderr，验证模式、Ctrl+C 和退出码。
- 文件工具测试：使用临时目录覆盖 cwd 外路径、symlink realpath escape，以及 `.env`、
  `.env.*`、`.pion/sessions/**`、`.git/**` deny patterns。
- web_fetch 测试：使用本地 HTTP server 覆盖同源重定向成功、循环/超过 5 次停止、跨源
  停止且未请求目标，不依赖公网。
- live smoke：仅通过 `npm run smoke:deepseek` 或 `npm run smoke:agent` 显式运行并加载项目
  `.env`，不能成为默认 `check` 的必要条件；M1 的 `--tool` 只验证 tool-call wire 结构，
  不执行工具；M2 的 Agent smoke 只注册 smoke 专用的 `read_file` 包装定义，validator 精确
  允许 `path: "package.json"`，不直接打印 raw `ToolResult`/`content`、key、认证 header、
  完整环境或 session，只输出工具名称/status 与脱敏后的模型回答；模型可能引用允许外发的
  `package.json` 内容。只有成功的 `tool_finished(read_file)` 和最终 `completed` 才通过。该
  smoke 已于 2026-08-24 经明确外发授权实际验证成功（exit 0）：观察到
  `[tool read_file success]`、模型回答 package name/version 为 `pion`/`0.1.0` 和
  `run: completed`；未创建 session，未见 key，真实 DeepSeek continuation 成功。读取范围仍
  只限 `package.json`，不能据此宣称其他工具已验证。

V1 端到端验收至少包括：

1. 问答：模型通过 `list_directory`/`read_file` 获取项目上下文后回答；只读工具无需确认。
2. 改代码：模型提出 `read_file` + `edit_file`；界面显示目标并要求 y/N，输入 `n` 后文件
   不变且产生 denied result，输入 `y` 后才修改。
3. 执行命令：`run_command` 确认提示展示 command/cwd；超时和非零退出码可解释返回。
4. 查资料：`web_fetch` 明确显示 URL 并要求确认；本地/ live smoke 能验证成功、同源重定向、
   跨源/协议变化停止、非 2xx、超时和过大响应。
5. 会话恢复：退出再启动后能恢复线性历史；streaming delta 不在文件中，Pion 不主动记录
   key/env/header，已知 secret 被脱敏；ToolResult 可能有未知敏感数据，session 仍视为本地
   敏感数据。
6. 中断：active run 的 Ctrl+C 可取消模型/工具；确认期 abort 不产生 denied/tool_denied，
   不执行当前/后续工具、不再请求模型，并为尚未开始的 tool calls 生成 finalized aborted
   ToolResult；Coordinator 持久化 assistant tool-call message 及结果后只发 run_aborted，
   存储失败则只发 run_failed；idle REPL 的 Ctrl+C 正常退出。

### 6.4 M6 技术验证记录

M6 没有 production `src/` 变更，只新增/强化了三个 integration 测试文件：
`test/integration/v1-workflows.test.ts`、`test/integration/web-fetch-http.test.ts` 和
`test/integration/session-coordinator.test.ts`。`env -u DEEPSEEK_API_KEY npm run check` 在
允许本地 loopback 的环境中通过 typecheck 和 `263/263` 测试，较 M5 的 `257/257` 新增 6 个；
受限沙箱中的 15 个失败均为监听 `127.0.0.1` 的 `EPERM`，不是代码失败。

跨层验证证明 production CLI 装配并向模型投影全部七个 `ToolSpec`；真实 CLI 跨层执行覆盖
`list_directory`、`read_file`、`edit_file`、`run_command`、`web_fetch`，包括 edit
deny/approve、command deny/approve/non-zero、web deny/approve 及真实本地 HTTP 的 5 跳、6 跳、
loop、cross-origin 边界；`grep` 和 `write_file` 的执行行为继续由既有 focused tests 覆盖。真实 JSONL 验证三
工具 success/aborted/aborted 顺序和新建 Store/Coordinator 恢复。2026-08-30 的真实 PTY 手动
验收覆盖 question（实际调用 `list_directory` 和 `read_file` 两个只读工具，无需确认，exit 0）、edit
deny/approve、command success/non-zero、web `/start` 到
`/final`、session 恢复（14 条 finalized messages）、active model/confirmation Ctrl+C（exit 130、
abort statuses）和 idle Ctrl+C（exit 0）；临时资源已清理。

M6 没有新的 DeepSeek 或公网调用，历史 M2/M5 授权不扩展。S-01–S-16 已逐项 audit，没有未
批准例外，也没有引入 VNext。已知 secret 的脱敏规则和 unknown secret/session 的敏感数据边界
保持不变。2026-08-30 用户已完成验收并明确把当前状态标记为 V1 MVP，M6 已闭合；M7 尚未开始，
等待用户另行明确继续。这不表示生产就绪、OS sandbox 或真实 DeepSeek 全工具端到端验证已经完成。

## 12. 要求追踪矩阵

每个 V1 规格要求必须能追溯到计划里程碑和验收：

| ID | 规格要求 | 计划里程碑 | 主要验收 |
| --- | --- | --- | --- |
| S-01 | 项目定位、研究基线、技术约束 | M0、M7 | 文档审阅；能说明与 Pi 的边界 |
| S-02 | 小型 LLM port、DeepSeek adapter、wire 分离 | M1 | fake/provider parser 测试；live smoke opt-in |
| S-03 | Agent Loop、finalized message、maxTurns、串行工具 | M2 | scripted fake LLM 多轮测试 |
| S-04 | 七个工具的输入/输出/错误行为 | M3 | 每工具单测和端到端任务 |
| S-05 | 统一确认门、y/N、默认拒绝、denied 无副作用 | M2、M3、M6 | 拒绝前后文件/进程/网络断言 |
| S-06 | timeout、abort、size limits、错误分类 | M1、M2、M3、M6 | abort/超时/大结果测试 |
| S-07 | `.pion/sessions/`、版本化线性 JSONL、finalized-only、不主动记录 key/env、已知 secret 脱敏 | M4、M6 | 临时目录 session 测试、已知 secret 过滤和未知敏感数据边界 |
| S-08 | one-shot、REPL、continue/session/no-session/help、I/O/退出码 | M5、M6 | CLI stdin/stdout/stderr/exit code 测试 |
| S-09 | trusted local repository、非沙箱威胁模型 | M3、M6 | 文档审阅；确认和限制行为验收 |
| S-10 | node:test、fake LLM、临时目录、本地 HTTP、live smoke | M1–M6 | 默认检查无 key/公网依赖，live 明确 opt-in |
| S-11 | V1 non-goals 与 VNext 边界 | M0、M7 | 里程碑 review 不引入未批准能力 |
| S-12 | 已知 secret 脱敏、run_command 环境、文件工具 workspace/deny 策略 | M2、M3、M4、M6 | secret 过滤、未知 secret 不作隔离承诺、路径/symlink/deny 测试 |
| S-13 | RunResult、Coordinator 唯一终态、completed/failed/aborted 持久化顺序及 tool-call/result 一一对应 invariant | M2、M4、M5、M6 | 终态唯一性、存储失败降级、原 loop outcome 诊断、悬空/重复 load 失败测试 |
| S-14 | 确认期 n/N/空/无效/EOF 与 abort 的不同终态及多工具协议闭合 | M2、M4、M5、M6 | denied 可继续；abort 无 denied/tool_denied、无副作用/后续模型请求；尚未开始 calls 各有 aborted ToolResult，session 因果可恢复 |
| S-15 | provider ToolSpec 与 Registry ToolDefinition 分层 | M1、M2 | LLM 只收到 readonly ToolSpec，执行函数不跨 port 边界 |
| S-16 | web_fetch http/https、5 次同源重定向和跨源/协议停止 | M3、M6 | 本地 HTTP 同源、循环/超限、跨源未请求目标测试 |

当实现、测试或用户决定改变其中一项时，必须同时更新本表、对应规格和 `PLAN.md`，再
开始下一阶段。
