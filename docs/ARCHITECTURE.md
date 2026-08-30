# Pion 架构手册（ARCHITECTURE）

本文档回答「为什么这样拆分、运行时如何协作」。它描述目标 V1 的模块边界和数据流，
不把尚未实现的模块写成当前能力。行为、错误和验收以
[`SPEC.md`](SPEC.md) 为准，分阶段实现以 [`PLAN.md`](PLAN.md) 为准。

## 1. 设计目标与取舍

Pion 要同时满足两个目标：

1. 能在可信的本地项目中完成一个小而完整的 coding-agent 闭环；
2. 每个关键抽象都能对应一个 TypeScript / Node.js 学习点，并且可以用 fake LLM 和临时
   资源独立验证。

因此，V1 选择单 provider、单进程、串行工具和线性 session。它有意不提前引入多 provider
注册、并发调度、session 树或插件系统。这些功能可能有价值，但会把学习重点从「消息、
边界、状态和错误」转移到平台抽象。

参考实现是 [`earendil-works/pi`](https://github.com/earendil-works/pi)，重点研究其
[`agent-loop.ts`](https://github.com/earendil-works/pi/blob/main/packages/agent/src/agent-loop.ts)
以及 agent、provider、coding-agent 和 UI 之间的职责分离。Pion 只借鉴设计问题和
机制，不复刻实现，也不兼容 Pi 的公共 API。

当前实现已完成 M5，M6 也已完成技术验证并于 2026-08-30 经用户验收闭合：M6 没有 production
`src/` 变更，只新增/强化了三个 integration 测试文件；用户已明确将当前状态标记为 V1 MVP。
M7 尚未开始，等待用户另行明确继续。内部消息与 `RunResult`、非终态 `RunEvent`、串行 Agent Loop、统一 Tool Registry、known-secret
脱敏、七个 coding 工具、线性 JSONL Session Store、最小 Application Coordinator 和正式 CLI/REPL
都已落地。共享
helper 统一处理路径策略、abort/deadline、确定性遍历、原子写入和 bounded JSON；M5 offline
`env -u DEEPSEEK_API_KEY npm run check` 的验证记录为
typecheck 和 257 个测试全部通过，其中 M5 新增 33 个测试，并通过临时目录、本地 HTTP server、
真实 JSONL 恢复场景和 controlled stdio 做了不访问公网的验收；默认检查不使用 key 或公网，
本地 HTTP 测试只使用 loopback。2026-08-29 已手动执行 `./src/index.ts --help`，exit 0 且显示安全提示；
随后在真实 PTY 执行 `./src/index.ts --no-session`，于 idle `pion>` 按 Ctrl+C 后 exit 0，确认
没有模型请求且没有创建 session。此前 M2 的 Agent smoke 已完成：2026-08-24 经用户明确外发授权运行
`npm run smoke:agent`，exit 0，观察到 `[tool read_file success]`、模型回答 package name/version
为 `pion`/`0.1.0` 和 `run: completed`；未创建 session，未见 key，真实 DeepSeek continuation
成功。smoke wrapper 只允许精确读取 `package.json`，不能据此宣称 M3 工具、M4 session 或
M5 CLI 已由真实模型验证。M2 已形成独立 Git 检查点 `363f025`，M3 检查点为 `4af4666`。
正式入口 `src/index.ts` 使用 Node 原生 `process.loadEnvFile` 加载启动 cwd 的 `.env`，再把
显式配置交给 `runCli`；package 声明供 `npm link` 使用的 `bin` 映射。idle 真实终端 TTY 已验收；
2026-08-30 又以真实 Node 进程、真实 PTY、fake LLM 和 `--no-session` 验收 active 模型等待与
确认等待：两者均由 Ctrl+C 得到 `run_aborted`/exit 130，确认场景没有执行工具、产生 denied
或发起后续模型请求。两项都不访问公网、仓库或 session。真实 DeepSeek M5 CLI 的新 payload
随后于 2026-08-30 单独获得用户授权并完成受限 one-shot：工具定义为空、`--no-session`，只发送
已披露的 system/user 文本；exit 0，模型返回 `Pion M5 live smoke ok`，随后产生唯一
`completed` 终态。未发送仓库内容、未创建或修改 session、未打印 key。该结果只验证真实
provider 的最小文本 CLI 路径，不证明工具调用或 session 路径。

M6 的全量检查 `env -u DEEPSEEK_API_KEY npm run check` 在允许本地 loopback 的环境中通过
typecheck 和 `263/263` 测试，较 M5 的 `257/257` 新增 6 个测试；受限沙箱的 15 个失败均为
监听 `127.0.0.1` 的 `EPERM`，不是代码失败。跨层证据证明 production CLI 装配并向模型投影
全部七个 `ToolSpec`；真实 CLI 跨层执行覆盖 `list_directory`、`read_file`、`edit_file`、
`run_command`、`web_fetch`，包括 edit deny/approve、command deny/approve/non-zero、web
deny/approve 以及真实本地 HTTP 的 5 跳、6 跳、loop、cross-origin 边界；`grep` 和 `write_file`
的执行行为继续由既有 focused tests 覆盖。真实 JSONL 验证三工具 success/aborted/aborted 顺序和新建
Store/Coordinator 恢复。2026-08-30 的真实 PTY 手动验收覆盖 question（实际调用 `list_directory` 和
`read_file` 两个只读工具，无需确认，exit 0）、edit deny/approve、command success/non-zero、web `/start` 到 `/final`、14 条 finalized messages 的
session 恢复、active model/confirmation Ctrl+C（exit 130、abort statuses）和 idle Ctrl+C（exit 0），
临时资源已清理。S-01–S-16 逐项 audit 无未批准例外、无 VNext；M6 没有新的 DeepSeek 或公网调用，
历史 M2/M5 授权不扩展。未知 secret 仍不作隔离承诺，session 仍是本地敏感数据。

## 2. 系统总览

```mermaid
flowchart LR
    USER[用户] --> CLI[CLI / REPL]
    ENTRY["src/index.ts<br/>Node load .env"] --> CLI
    CLI --> ARGS[argv parser]
    CLI --> READER[one LineReader]
    CLI --> CATALOG[read-only session catalog]
    CLI --> OUT[stdout / stderr renderer]
    CLI --> SIGNAL[SIGINT state]
    CLI --> APP[Application Coordinator]
    APP --> LOOP[Agent Loop]
    LOOP --> PORT[LLM Port]
    PORT --> DS[DeepSeek Adapter]
    DS --> API[DeepSeek API]
    LOOP --> REG[Tool Registry]
    REG --> GATE[Confirmation Gate]
    GATE --> TOOL[Tool Implementations]
    LOOP --> EV[Run Events]
    EV --> APP
    APP --> STORE[Session Store]
    STORE --> JSONL[.pion/sessions/*.jsonl]
```

核心数据流是：

```text
Node 入口加载 `.env` 并把配置显式传给 CLI
  ↓
argv parser 选择 one-shot / REPL 和 session source
  ├── `--continue` → read-only session catalog 按 mtime/id 选择
  ├── `--session <id>` → 受限 id 的 Store（可恢复/新建）
  └── `--no-session` → 不创建 Store
  ↓
用户输入（one-shot prompt 或 REPL line）
  ↓
Coordinator 加载历史并追加 user message
  ↓
Agent Loop 调 LLM Port
  ↓
DeepSeek Adapter 把 wire stream 转成内部流事件
  ↓
assistant message finalized → Agent Loop 返回 RunResult
  ├── 无 tool call → completed outcome
  └── 有 tool call → Registry 校验 → Confirmation Gate → tool result finalized
                                      ↓
                                 回到 Agent Loop
  ↓
Coordinator 对 completed/failed/aborted outcome 按因果顺序追加本次所有可持久化
finalized messages（含 user）到线性 JSONL
  ↓
Session 成功 → Coordinator 发唯一 application-level terminal event
Session 失败 → Coordinator 只发 run_failed(session_error)，保留原 outcome 诊断
```

`src/index.ts` 是进程入口，使用 Node 原生 `process.loadEnvFile` 读取启动 cwd 下的 `.env`，
处理缺失文件后把 `apiKey`、`model`、标准流和 cwd 显式交给 `runCli`。`runCli` 不读取
process 环境、不直接调用 `process.exit`，因此 CLI 核心可以由 controlled stdio 测试。

如果确认期间 abort，一个 assistant message 中已完成的 tool result 保留；当前及所有尚未
开始的 tool calls 各生成 finalized `status: "aborted"`、`isError` 语义的 ToolResult。当前
和后续工具都不执行，也不再请求模型；Coordinator 持久化 assistant tool-call message 与
一一对应结果后只发 `run_aborted`，存储失败则只发 `run_failed(session_error)`。

这里有两个必须保持的边界：

- provider wire 格式只存在于 DeepSeek Adapter 内；Agent Loop、工具和 session 使用内部
  类型。
- streaming delta 只存在于当前 run 的内存和事件流；session 只接收 finalized messages。
- Agent Loop 只返回内部 `RunResult` 和非终态流事件；`run_completed`、`run_failed`、
  `run_aborted` 由 Application Coordinator 在持久化边界之后各发一次。

## 3. 模块职责与依赖方向

### 3.1 CLI / REPL

`src/cli/main.ts` 的 `runCli` 是 CLI 核心；`src/index.ts` 只负责进程入口、Node 原生 `.env`
加载和最终 `process.exitCode`。CLI 的稳定输入语法是：

```text
pion [--no-session] [--continue | --session <id>] [prompt...]
pion --help
```

职责：

- 解析 one-shot、REPL、`--continue`、`--session <id>`、`--no-session` 和 `--help`；`--`
  结束选项解析，未知、重复和冲突参数在启动 run 前返回 2；
- 将无 prompt 路由到 REPL，将 prompt token 合并成 one-shot；默认创建新 session，或根据
  选项选择继续、指定/新建 session，或者完全跳过存储；
- 创建或取消当前 run 的 `AbortController`；
- 接收 `assistant_delta` 作为运行观察事件，但不逐块展示模型文本；同一 application run 内
  缓存所有 finalized assistant content，在 `run_completed`、`run_failed`、`run_aborted` 或安全的
  `finishRun()` 时拼接整 run、只做一次完整脱敏后展示；工具确认、错误和结果也由事件驱动；
- 区分 stdout、stderr 和退出码：完整 finalized run 模型内容/help 写 stdout，prompt/确认/工具与
  运行状态和诊断写 stderr；退出码为 0、1、2 或 active one-shot 中断的 130。

`src/cli/repl.ts` 提供一个 `LineReader`，由一次 CLI 调用独占，并串行复用 REPL 输入和
Registry confirmation callback；它不会让 REPL 和确认并发读取 stdin。active Ctrl+C 只
abort 当前 run，并等待 Coordinator 收尾；one-shot 随后返回 130，REPL 回到 idle。idle
Ctrl+C 关闭 reader 并正常返回 0；停止期间的第二次 Ctrl+C 被忽略。`src/cli/output.ts`
只消费 application events，使用与运行相同的 known-secret redactor，并保持模型文本与诊断流
分离。它仍接收 `assistant_delta`，但不逐块写 stdout：`SecretRedactor` 是 opaque 的，无法
识别跨 delta 分片的 known secret，因此在同一 application run 内缓存所有 finalized assistant
content，并在 `run_completed`、`run_failed`、`run_aborted` 或安全的 `finishRun()` 时拼接整 run，
只在完整文本上统一脱敏一次后输出；aborted/failed 且未 finalized 的 partial content 不输出，
响应在 terminal 时显示。这是 M5 的安全优先 tradeoff，内部 DeepSeek/Agent Loop 仍然流式；
跨多 turn 的 known secret 分片脱敏已有回归覆盖，未来若恢复实时 UI，必须引入跨 chunk 的
carry-aware redactor。

CLI 不负责 DeepSeek 请求格式、工具参数校验、文件读写或 session JSONL 解析。CLI 只通过
Coordinator 的输入和强类型事件工作。

`src/session/catalog.ts` 是 CLI 使用的只读 session 选择边界：它不创建 session 目录，只
考虑安全 id 对应的普通 `*.jsonl` 文件，按 mtime 最新选择，相同 mtime 按 id 升序；非法
同级条目忽略，`.pion` 或 `sessions` 的不安全目录结构报告 `session_error`。缺少可继续
session 时 `--continue` 报 `session_error`，由 CLI 映射为退出码 1。

### 3.2 Application Coordinator

Coordinator 是应用编排层，负责：

- 以 cwd、配置和 CLI 选项组装一次 run；
- 加载系统指令和 session 历史，创建 user message；
- 把 Registry 的确认回调连接到 CLI；
- 订阅 Agent Loop 事件并转发给 UI；
- 在 run 结束边界统一调用 Session Store，并在持久化成功后发唯一 application-level
  terminal event；持久化失败只能转成 `run_failed(session_error)`，保留原 Loop outcome
  作为诊断原因。持久化的 assistant tool-call message 必须与 finalized ToolResult 一一
  对应。
- 有 Store 时先恢复历史，仅空历史采用 seed；Loop 返回后以加载历史长度切出本次新增的
  finalized messages。无 Store 时完全跳过 load/append。
- 使用独立的 `ApplicationTerminalEvent` 联合，不把终态加入 Agent Loop 的 `RunEvent`；事件
  observer 与 Loop 一致，必须同步完成，不能被当作异步队列。

Coordinator 不实现 `while` 循环；这样可以让 Agent Loop 在没有终端的测试中运行。

### 3.3 Agent Loop

Agent Loop 是一个有明确终止条件的状态机：

```text
idle
  ↓ start
requesting_model ── abort/error ──→ aborted/failed
  ↓ finalized assistant
dispatching_tools ── denied/tool error ──→ append tool result
  ↓ no tool calls
completed (internal RunResult)
```

每一轮负责：

1. 把当前内部消息和 readonly `ToolSpec[]` 交给 LLM Port；
2. 消费流事件并组装一份完整 assistant message；
3. 没有 tool call 时完成；
4. 有 tool call 时按顺序调用 Registry，把结果追加回上下文；若确认期间 abort，则保留
   已完成结果，并为当前及所有未开始 call 生成 aborted/isError ToolResult，不执行它们；
5. 检查 abort 和 `maxTurns` 后进入下一轮。

它不关心用户确认是通过终端、测试 fake 还是未来的其他 UI 实现的，只等待一个确认
决策结果；它不直接发 application-level terminal event。

### 3.4 LLM Port 与 DeepSeek Adapter

Port 是内部最小接口，M1 使用单个只读请求对象：

```text
stream({
  messages: readonly AgentMessage[],
  tools: readonly ToolSpec[],
  signal?: AbortSignal
}): AsyncIterable<LLMEvent>
```

其中 `LLMEvent` 至少能表达文本 delta、tool-call delta、usage（如 provider 提供）和
stream 完成。它不暴露 `fetch`、HTTP header 或 DeepSeek 的请求对象。

provider-facing `ToolSpec` 只有 `name`、`description` 和 `parameters` JSON Schema。
M1 只定义/传递 `ToolSpec`，纯文本对话可以传 `[]`；M2 已由 Registry-owned
`ToolDefinition` 组合/扩展它，并添加确认策略、`execute` 和 result limit。LLM Port 只接收
readonly `ToolSpec[]`，永远不持有执行函数。

DeepSeek Adapter 负责：

- 从 `DEEPSEEK_API_KEY` 读取 key，不把 key 放进内部消息；
- 组装 DeepSeek/OpenAI-compatible wire request；
- 通过 Node `fetch` 发送请求，消费 SSE/stream；
- 增量组装 provider 的 tool-call id、名称和参数片段；
- 将 provider 错误和协议错误转成内部错误；
- 响应 `AbortSignal`、timeout 和 body size limit。

M1/M2 adapter 集中配置 `https://api.deepseek.com`、`POST /chat/completions`、默认模型
`deepseek-v4-flash`（可由 `DEEPSEEK_MODEL` 覆盖）、60s timeout 和 1 MiB 原始响应字节
上限。请求显式设置 `stream=true`、usage 和 `thinking.type=disabled`；SSE framing 与
DeepSeek JSON narrowing 分开，成功流必须收到 `[DONE]`。调用方 abort 和内部 timeout
分别分类，都会主动取消 response reader，不依赖底层 stream 自行结束。

M2 的 continuation 沿用同一个 provider 边界：内部 assistant `toolCalls` 映射为 wire
`assistant.tool_calls`，每个 tool message 映射为 `role: "tool"`、`tool_call_id` 和有限的
结构化结果 JSON；下一轮请求携带完整的内部因果消息序列。`thinking.type=disabled` 仍然
显式发送，reasoning 字段不作为普通回答或 session 消息；模型名仍由集中配置和可选的
`DEEPSEEK_MODEL` 决定。

开始 M1 实现前必须进行一次 DeepSeek 官方文档 preflight，并在实现记录中记录实际核对
日期、结论和链接；M2 在接入 continuation 前于 2026-08-23 复核了同一组官方文档：

- [Create Chat Completion](https://api-docs.deepseek.com/api/create-chat-completion/)
- [List Models](https://api-docs.deepseek.com/api/list-models/)
- [Tool Calls](https://api-docs.deepseek.com/guides/tool_calls/)

preflight 至少核对 base URL/endpoint、当前可用模型名、Chat Completions streaming/SSE
和 tool calls/function calling 字段。2026-08-23 的复核结论是：当前 base URL 仍为
`https://api.deepseek.com`，endpoint 为 `POST /chat/completions`；官方模型列表包含
`deepseek-v4-flash` 与 `deepseek-v4-pro`；`stream=true` 使用 data-only SSE，工具请求
使用 `tools[].type=function` 与 `function.name/description/parameters`，assistant 的
工具调用继续通过 `tool_calls`，工具结果通过 `role: "tool"` 与 `tool_call_id` 返回；本项目
显式设置 `thinking.type=disabled`。官方页面没有完整列出流式 tool-call fragment 的每一帧，
因此 `delta.tool_calls[].index/id/function.name/function.arguments` 的具体分片形状仍是
OpenAI-compatible 推断，不能写成永久确认事实；live smoke 只负责提供当前环境的额外证据。
当前模型名不能永久固化为架构常量，应在 adapter 配置中集中管理；provider 协议变更时重新
核对并同步文档。

这样做的学习价值是把「通用 agent 语义」和「一个 provider 的协议」分开。未来增加
provider 时应新增 adapter，而不是让 Agent Loop 出现 provider 分支。

### 3.5 Tool Registry 与具体工具

Registry 保存 Registry-owned `ToolDefinition`，并提供统一的执行入口。它组合 provider-facing
`ToolSpec` 与必填确认策略、`execute` 函数和结果 limit；这些执行函数只存在 Registry 一侧，
不会跨入 LLM Port。注册时对 confirmation policy 做严格运行时校验：缺失、非法 type、
多余字段或缺失 `describeTarget` 都 fail-closed，绝不隐式补默认策略。M3 的
`createCodingToolDefinitions` 创建一份共享 `WorkspacePathPolicy`，并按固定顺序装配七工具；
三个只读工具显式使用 `never`，四个副作用/外部动作工具使用 `always`：

```text
unknown args
   ↓
JSON Schema / runtime validation
   ↓
prepare display target
   ↓
if requiresConfirmation → y/N gate
   ↓
execute(ctx, validatedArgs, signal)
   ↓
normalize bounded ToolResult
```

统一入口是确认策略、结构化错误、known-secret 脱敏和完整 ToolResult envelope 限制的唯一
边界。工具内部 payload 默认先压缩到 24 KiB，Registry 再保证完整 envelope 不超过 64 KiB。
具体工具只实现自己的 I/O：

- 文件工具使用 `fs/promises`；write/edit 通过同目录临时文件加 rename 原子替换，edit 在
  任何写入前验证唯一精确匹配；
- list/grep 共享确定性、symlink 不跟随、带 entry/file/byte limit 的文件树；`grep` 每次执行
  只创建一个 worker，使 timeout 或 abort 能终止灾难性正则回溯；
- `run_command` 使用 Node 子进程能力和有限 pipe；POSIX 通过独立进程组执行 TERM→KILL，
  caller abort 与 deadline 使用 first-cause 语义，已知 provider secret 从子进程环境移除；
- `web_fetch` 使用 Node streaming `fetch`，初始 URL 只允许无凭据的绝对 `http`/`https`，
  最多自动跟随 5 次同源
  重定向；跨源或协议变化不请求目标，返回包含目标 URL 的结构化结果，要求模型发起新的
  tool call 重新确认。每个 redirect target 都重新校验协议。

具体工具不读取 CLI 输入、不打印确认提示、不写 session，也不直接调用模型。

M3 已把七工具接入同一 Registry；生产 `read_file` 默认有限读取上限为 256 KiB，并以
`O_NONBLOCK` 打开目标、在同一 handle 上 `fstat`，在读取前拒绝 FIFO 等非普通文件。所有
自动读取/列举/搜索工具（`read_file`、`list_directory`、`grep`）将相对或绝对目标规范化
到启动 cwd，拒绝 cwd 外目标（含 symlink realpath escape），并默认拒绝直接读取/搜索
`.env`、`.env.*`、`.pion/sessions/**`、`.git/**`。deny patterns 集中配置并测试；这只是
文件工具策略，确认后的 `run_command` 仍可能绕过它，不是沙箱。

### 3.6 Session Store

Session Store 只认识内部 finalized messages 和版本化记录：

```text
AgentMessage[] ──redact + validate──→ {version: 1, type: "message", message}
JSONL records ──fatal UTF-8 + strict validate──→ AgentMessage[]
```

`types.ts` 固定 record、Store 和 `session_error`；`validation.ts` 从 `unknown` 严格恢复四种
消息与四种 ToolResult，并以 pending queue 验证 tool-call/result 的顺序闭合；`store.ts`
负责真实 cwd、路径类型、2 MiB 单 record 上限、JSONL 流式加载和单批追加。

它默认写入项目内 `.pion/sessions/`，采用线性追加；session id 是受限文件名，目录/文件创建
请求 `0700`/`0600`。同一 Store 实例只允许一个在途 load/append，批次用一次 LF 结尾 payload
追加；这些约束不等于跨进程锁、crash atomicity、事务或 OS 沙箱。Store 不实现树、分支、
compaction 或自动摘要；目录/目标检查与实际 `open()` 之间仍有 trusted-local 威胁模型下的
TOCTOU 窗口。它也不主动记录 `process.env` 快照、key、认证 header 或 provider 请求
体；已知 provider secret 在 ToolResult、message 和 session 边界统一替换脱敏。ToolResult
仍可能包含仓库内容、命令/网页输出及未知敏感数据，因此 session 必须视为本地敏感数据。

## 4. 内部数据模型

M1–M5 已按学习节奏落地以下内部接口；后续阶段必须保持这些语义边界。

### 4.1 AgentMessage

内部消息可用 TypeScript 判别联合表达：

```text
AgentMessage
├── { role: "system", content: string }
├── { role: "user", content: string }
├── { role: "assistant", content, toolCalls?: ToolCall[] }
└── { role: "tool", toolCallId, name, result: ToolResult }
```

需要传给 provider 的时候，由 adapter 映射到 wire message；从 provider 回来的 delta 先
由 adapter 组装，再生成 assistant message。session 只序列化该内部模型，不序列化
provider 专属字段。

### 4.2 ToolSpec、ToolDefinition / ToolResult

provider-facing `ToolSpec` 仅包含名称、描述和参数 JSON Schema；Registry-owned
`ToolDefinition` 组合/扩展它，另含必填确认策略、执行函数和输出限制。`LLMPort` 永远只接收
readonly `ToolSpec[]`。`ToolResult.status` 区分 `success`、`error`、`denied`、`aborted`；
`truncated` 是与 status 正交的布尔字段，并带 tool call id；`aborted` 结果具有
`status: "aborted"` 和 `isError: true` 语义。Tool call metadata 在 Registry 统一校验：
`toolCallId` 最多 128 个 UTF-8 字节，工具名只允许 `[A-Za-z0-9_-]` 且最多 64 个 UTF-8
字节，错误 code 最多 64 个 UTF-8 字节。四种状态共享完整 JSON ToolResult envelope 的
默认 64 KiB 上限，而不是只限制 `content`；超限时必须截断并标注或返回可解释错误。Loop
生成的 synthetic 或二次脱敏 `ToolResult` 也复用该完整 envelope 限制；`RunDiagnostic` 的
`message` 与 `causeCode` 各有 8 KiB 上限。传给模型的内容必须是有限、可序列化的结构；已知 provider secret 值在
ToolResult/message/session 边界统一替换，未知敏感数据不保证可识别或隔离。

### 4.3 RunEvent

事件是一份面向 UI 和测试的观察协议，至少包含：

```text
run_started
assistant_delta
assistant_message_finalized
tool_call_requested
tool_confirmation_required
tool_started
tool_finished
tool_denied
```

事件带 `runId`；与工具有关的事件带 `toolCallId`。事件是观察，不是 session 数据；尤其
不能因为收到了 `assistant_delta` 就追加一行半成品消息。Agent Loop 只返回内部
`RunResult` 和非终态事件；`run_completed`、`run_failed`、`run_aborted` 不属于这个联合，
由 M4 Coordinator 在持久化边界之后发出唯一一次。确认期 abort 不发 `tool_denied`，而是
为当前及所有尚未开始的 tool calls 生成 finalized aborted ToolResult。

## 5. 确认门与副作用边界

确认门必须在 Registry 的统一入口，行为如下：

```text
Tool call
   ↓ 参数校验
需要确认？ ── 否 ──→ 执行只读工具
   │ 是
   ↓
显示目标 + "[y/N]"
   ├── y/Y → 执行一次
   ├── 其他/EOF → finalized denied result，不执行，可继续模型
   └── Ctrl+C/AbortSignal → aborted；当前/后续 calls 各有 aborted result，不执行、不再请求模型
```

`read_file`、`list_directory`、`grep` 自动执行。`write_file`、`edit_file`、
`run_command` 和 `web_fetch` 每次都确认，且提示必须展示文件路径、command/cwd 或 URL。
`web_fetch` 即使使用 GET，也属于外部网络动作。

拒绝必须发生在副作用之前：底层写文件、子进程和网络函数都不能被调用。被拒绝的
finalized tool result 仍然进入 Agent Loop，让模型决定解释、换方案或结束；它不是一个
静默跳过。确认期 abort 不产生 denied/tool_denied，不执行当前或后续工具，也不再进入下一次
模型请求；当前及所有尚未开始的 tool calls 各生成 finalized `status: "aborted"`、
`isError: true` 语义的 ToolResult，已完成的先前结果保留。

这个确认门是用户意图保护，不是沙箱。V1 进程仍继承当前用户权限，cwd 只是默认解析
上下文，不能阻止确认后的命令访问其有权限访问的资源。

## 6. Session 生命周期

一次有 session 的 run：

```text
resolve .pion/sessions/<id>.jsonl under the real cwd
      ↓
load + validate existing records (missing session is an empty history)
      ↓
use seed only for empty history; append user message in memory
      ↓
run loop; only finalized messages become durable
      ↓
slice RunResult.messages after loaded.length
and append that closed finalized batch in causal order
      ↓
session success → Coordinator emits the one terminal event
session failure → only run_failed(session_error), preserving original outcome
```

M4 把 completed/failed/aborted 时 `RunResult.messages` 中加载历史之后的部分视为本次已
finalized 且可持久化的消息（含 user），按因果顺序追加；不能写入未完成的 delta，也
不能把失败伪装为成功。completed/failed/aborted 都先走这个持久化边界；no-session 跳过
存储。每个 finalized assistant tool-call message 必须恰有一个对应 finalized ToolResult，
包括确认期为尚未开始 call 生成的 `status: "aborted"`/`isError: true` 结果；load 时发现
悬空或重复关联必须是 `session_error`，不能静默发送给 provider，也不能先发 completed/
aborted 再补发 failed。

如果 Loop 在构建初始消息之前因配置错误返回空 `messages`，Coordinator 不从输入重建
seed/user，只追加空批次。这保持“只持久化 Loop 明确认定为 finalized 的消息”，代价是 M4
依赖当前 `RunResult` 的“完整上下文 + 按加载长度切片”形状；未来若改变 Loop 初始消息语义，
必须重新审查这个边界。

`.pion/sessions/` 已列入项目 `.gitignore`，避免把运行时历史默认纳入 Git。session
不主动记录 key/env/header，但仍可能包含源代码片段、命令/网页输出及未知敏感数据；用户
必须把它视为本地敏感运行数据。已知 provider secret 在持久化边界统一替换脱敏，secret
值不写入日志。

## 7. 取消、错误与资源生命周期

### 7.1 Abort 传播

```text
CLI Ctrl+C
    ↓
AbortController.abort()
    ↓
Coordinator → Agent Loop → LLM fetch / confirmation / tool
    ↓
Loop returns aborted → finalize aborted results for current/unstarted calls
    ↓
Coordinator persists assistant tool-call message/results → one run_aborted
```

active run 的 abort 不得启动后续 tool call；正在执行的 fetch、子进程和可取消的文件/搜索
操作要尽快结束并释放资源。确认期 abort 不生成 denied/tool_denied，不执行当前或后续工具，
不再请求模型；当前及所有尚未开始的 tool calls 各生成 finalized aborted/isError ToolResult，
已完成的先前结果保留。如果持久化此前 finalized messages 或这些结果失败，唯一终态改为
`run_failed(session_error)`。idle REPL 的 Ctrl+C 走进程退出路径。

### 7.2 错误边界

- 参数和 schema 错误在 Registry 内变成 tool error；
- 文件、命令和网络执行错误变成 tool result，通常允许模型继续；
- provider/协议错误和内部不变量错误让 Loop 返回 failed result；Coordinator 负责终态；
- session 错误覆盖原终态，最终只能是 `run_failed(session_error)`，并保留原 outcome 诊断；
- 用户 `n`/`N`、空、无效输入或 EOF 是 finalized `denied` result，不等于 process failure；
- 确认期 Ctrl+C/AbortSignal 是 aborted，不产生 denied/tool_denied；当前及所有尚未开始的
  calls 各有 finalized aborted/isError ToolResult，不再请求模型；
- CLI 负责把错误类别映射到 stderr 和退出码。

每个外部资源都有 timeout 和 size limit。初始默认值见 SPEC：模型/命令 60s、grep 10s、
模型流/命令原始合并输出/web response 1 MiB、web 30s、生产 `read_file` 与单个 grep 文件及
write/edit 内容 256 KiB、工具 payload 24 KiB、完整 ToolResult envelope 64 KiB、
RunDiagnostic message/causeCode 各 8 KiB、tool metadata 受集中字节上限约束、loop 20 turns。
限制集中配置，不能由单个工具绕过。

## 8. 测试架构

测试优先验证边界而不是依赖真实模型的“聪明程度”：

```text
Pure unit tests
  ├── wire/SSE parser
  ├── message conversion
  ├── ToolSpec/ToolDefinition + confirmation gate
  └── tool behavior/limits
        ↓
Agent Loop + scripted fake LLM
        ↓
Session + temporary directory
        ↓
CLI + controlled stdio
      ↓
web_fetch + local HTTP server
      ↓
optional live DeepSeek smoke
```

默认测试使用 Node `node:test`、临时目录和本地 HTTP server；不要求 API key 或公网。
fake LLM 应能精确安排无工具、多轮工具、未知工具、拒绝、确认期 abort、错误、maxTurns
和 abort 后不再请求模型，让 loop 测试成为确定性的协议测试，而非端到端猜测。多工具
回归必须覆盖第 1 个 tool 完成、第 2 个在确认时 abort、第 3 个未启动：第 2/3 个无副作用、
无 denied/tool_denied，各有 finalized aborted/isError ToolResult，无后续模型请求，session
因果完整且可恢复。测试还要验证 Agent Loop 不发 application-level terminal event，由
Coordinator 在持久化成功后只发一个终态；持久化失败时只发 `run_failed(session_error)`。

文件工具测试覆盖 cwd 外路径、symlink realpath escape、`.env`/`.env.*`、`.pion/sessions/**`
和 `.git/**` deny patterns。secret 测试断言已知 provider secret 被过滤/脱敏、不会进入
日志，且明确未知 secret 不保证被隔离。web_fetch 的本地 HTTP 测试覆盖同源重定向成功、
循环/超过 5 次停止、跨源停止且未请求目标。M3 offline 检查记录为 196 个测试全部通过，
并以本地 Registry harness 完成七工具协议验收；默认检查与手动验收都不读取 `.env`、不要求
API key、不访问公网。M4 在此基础上把检查扩展为 224 个测试，并以真实 JSONL Store +
Scripted LLM 验证落盘、重建恢复、继续对话和终态顺序。M5 使用
`env -u DEEPSEEK_API_KEY npm run check` 通过 typecheck 和 257 个测试（新增 33 个），并
以 controlled stdio 验证 CLI 及跨多 turn 的 known secret 分片脱敏回归；本地 HTTP 测试只使用
loopback。idle 以及 active 模型等待/确认期的真实终端 TTY 均已手动验收；active 验收使用
fake LLM 和 `--no-session`，因此不访问公网、仓库或 session。2026-08-30 经用户单独授权的
真实 DeepSeek M5 受限 one-shot 也已通过：工具定义为空、`--no-session`，exit 0，模型返回
`Pion M5 live smoke ok` 并产生唯一 `completed` 终态；它只验证最小文本 provider 路径。此前的
`npm run smoke:agent` 仅显式 opt-in，只注册精确允许 `package.json` 的 smoke 专用
`read_file` 包装定义，并以成功的 `tool_finished(read_file)` 和最终 `completed` 为通过条件。
它不直接打印 raw `ToolResult`/`content`、key、认证 header、完整环境或 session，但会打印脱敏
后的模型回答，因此模型可能引用允许外发的 `package.json` 内容。该 smoke 已于 2026-08-24
经明确外发授权实际验证成功（exit 0）：观察到 `[tool read_file success]`、模型回答
package name/version 为 `pion`/`0.1.0` 和 `run: completed`；未创建 session，未见 key，真实
DeepSeek continuation 成功。读取范围仍只限 `package.json`，不能据此宣称其他工具已验证。

M6 在上述分层之上只新增/强化三个 integration 测试文件：`v1-workflows.test.ts` 观察
production CLI → Coordinator → Loop → Registry 的跨层因果，验证七个 `ToolSpec` 的完整投影，
并实际执行 `list_directory`、`read_file`、`edit_file`、`run_command`、`web_fetch`；
`web-fetch-http.test.ts` 观察本地 HTTP server 的重定向/循环/跨源边界，
`session-coordinator.test.ts` 观察真实 JSONL Store 与新建 Store/Coordinator 的恢复及
三工具 success/aborted/aborted 持久化顺序；没有 production `src/` 变更。全量
`env -u DEEPSEEK_API_KEY npm run check` 在允许 loopback 的环境中通过 typecheck 和
`263/263` 测试（较 M5 的 `257/257` 新增 6 个）；受限沙箱的 15 个失败均为监听
`127.0.0.1` 的 `EPERM`。真实 PTY 的六组场景与 S-01–S-16 audit 作为跨层证据补充，
且临时资源已清理。M6 没有新的 DeepSeek 或公网调用，历史 M2/M5 授权不扩展；未知
secret 仍不作隔离承诺，session 仍是本地敏感数据。2026-08-30 用户已完成验收并明确将当前
状态标记为 V1 MVP，M6 已闭合；M7 尚未开始，等待用户另行明确继续。这不表示生产就绪、OS
sandbox 或真实 DeepSeek 全工具端到端验证已经完成。

## 9. 演进边界

V1 稳定后，可能按独立设计引入：

- provider adapter 注册表；
- 更丰富的 TUI 和结构化输出；
- 并行工具与资源调度；
- session tree、分支、compaction；
- retry/backoff、扩展和 skills；
- OS/container 级沙箱。

每一项都必须先回答它对 AgentMessage、事件、session 和安全模型的影响，并更新 SPEC、
ARCHITECTURE 和 PLAN；不能把 VNext 的抽象提前泄漏进 V1 的最小实现。
