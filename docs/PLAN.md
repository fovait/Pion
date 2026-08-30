# Pion 分阶段实施与学习计划（PLAN）

本文档回答「怎么做、按什么顺序」。它把
[`docs/SPEC.md`](SPEC.md) 的行为契约拆成 M0–M7 八个里程碑，并为每个里程碑规定概念、
架构位置、交付物、TypeScript/Node.js 知识点、自动验证、手动验收和退出条件。

每个里程碑都必须经历：

```text
讲清概念 → 阅读对应代码 → 实现 → 自动验证 → 手动验收 → 回顾知识点
                                                      ↓
                                      暂停，等待用户明确说“继续”
```

在用户明确继续前，不开始下一阶段；“代码写完”不等于里程碑完成。每个已验证里程碑才
允许作为一个独立 Git 提交，未验证的工作保持未完成状态。

## 1. 路线总览

| 里程碑 | 主题 | 目标状态 | 主要规格追踪 |
| --- | --- | --- | --- |
| M0 | 项目基线与手册 | 当前脚手架 + 可执行项目契约 | S-01、S-11 |
| M1 | DeepSeek 流式对话 | 真实 provider 被隔离在 adapter | S-02、S-10、S-15 |
| M2 | Agent Loop 与统一工具边界 | fake LLM 能串行调用工具并正确拒绝 | S-03、S-05、S-06、S-12–S-15 |
| M3 | 七个 coding 工具 | trusted local repository 的工具闭环 | S-04–S-06、S-09、S-12、S-16 |
| M4 | 线性 JSONL session | 能安全保存/恢复 finalized messages | S-07、S-12、S-13 |
| M5 | CLI / REPL | one-shot 与交互模式已验证，真实 provider 受限 smoke 通过 | S-08、S-13、S-14 |
| M6 | V1 加固与验收 | M6 已闭合；V1 MVP 已由用户验收 | S-01–S-16 |
| M7 | 对照 Pi 与 VNext 设计 | 能解释取舍，形成后续决策 | S-01、S-11 |

依赖关系：

```text
M0
 ↓
M1 ──→ M2 ──→ M3 ──→ M4 ──→ M5 ──→ M6
                                      ↓
                                     M7
```

M4 需要 M2 的消息/事件语义和 M3 的工具结果形状；M5 需要 M2–M4 的边界；M6 是完整
V1 的加固而不是另一个功能堆积阶段。任何阶段发现规格需要改变时，先更新 SPEC 的追踪
矩阵和本计划，再继续编码。

## 2. 目标目录演进

当前只保证已有脚手架文件；下面是随里程碑逐步形成的目标结构，不代表今天所有文件都
已经存在：

```text
pion/
├── README.md
├── AGENTS.md
├── package.json
├── tsconfig.json
├── .gitignore
├── docs/
│   ├── SPEC.md
│   ├── ARCHITECTURE.md
│   └── PLAN.md
├── src/
│   ├── index.ts                 # M0/M5 入口
│   ├── llm/
│   │   ├── types.ts             # M1：内部 port / stream 事件
│   │   ├── deepseek.ts           # M1：provider adapter
│   │   └── sse.ts                # M1：SSE/delta parser
│   ├── smoke/
│   │   ├── deepseek.ts           # M1：显式 provider smoke
│   │   └── agent-loop.ts         # M2：显式 Agent Loop smoke
│   ├── agent/
│   │   ├── messages.ts           # M2：AgentMessage
│   │   ├── loop.ts               # M2：Agent Loop
│   │   └── events.ts             # M2：RunEvent
│   ├── tools/
│   │   ├── registry.ts           # M2：定义、校验、确认门
│   │   ├── read-file.ts          # M2/M3
│   │   ├── write-file.ts         # M3
│   │   ├── edit-file.ts          # M3
│   │   ├── list-directory.ts     # M3
│   │   ├── grep.ts               # M3
│   │   ├── run-command.ts        # M3
│   │   └── web-fetch.ts          # M3
│   ├── session/
│   │   ├── types.ts              # M4
│   │   ├── validation.ts         # M4
│   │   ├── store.ts              # M4
│   │   └── catalog.ts            # M5：最近 session 的只读选择
│   ├── application/
│   │   ├── events.ts             # M4：application terminal events
│   │   └── coordinator.ts        # M4：session/loop/terminal 编排
│   └── cli/
│       ├── args.ts               # M5
│       ├── main.ts               # M5：runCli 与入口编排
│       ├── repl.ts               # M5
│       └── output.ts             # M5
└── test/
    ├── unit/                     # M1–M6
    ├── integration/              # M2–M6
    └── fixtures/                 # M2–M6
```

实际实现可根据代码规模合并文件；目录名不是公共 API。每次新增模块都要说明它解决的
真实复杂度，避免为学习项目提前搭建空抽象。

## 3. M0：项目基线与手册

### 概念

建立项目契约：什么是 coding agent、什么是 Agent Loop、哪些能力属于 V1，为什么把
provider、loop、工具、session 和 CLI 分开。复习 Node 原生运行 TypeScript、ESM、
`import.meta.url`、`fs/promises`、`process.env` 以及 Git 工作区的基本模型。

### 架构位置

M0 不实现 agent runtime；它固定后续所有模块要遵守的边界、确认策略、session 位置、
威胁模型和测试策略。它是从脚手架到真实功能之间的契约层。

### 交付物

- `README.md`：项目定位、研究基线、当前真实状态、运行方法和文档导航；
- `docs/SPEC.md`：V1 行为、边界、工具/loop/session/CLI/测试契约及追踪矩阵；
- `docs/ARCHITECTURE.md`：模块职责、消息/事件/确认/生命周期边界；
- `docs/PLAN.md`：本阶段计划；
- `AGENTS.md`：教学、安全、Git、质量和文档同步规则；
- 保留现有 `package.json`、`tsconfig.json`、`.gitignore` 和脚手架代码，不在本阶段引入
  运行时依赖或改写 `src/**`。

### TypeScript / Node.js 知识点

类型只在编译期存在的 erasable syntax、ESM 本地导入、顶层 `await`、Node 内置模块、
环境变量的最小暴露面，以及 Git 的 status/diff/stage/commit 检查点。

### 自动验证

- `npm run check`；
- `npm run start`；
- `git status --short`，确认没有意外生成的 session、日志或敏感文件；
- `git log -1 --oneline` 应显示项目基线提交 `0c71106 chore: establish project baseline`；
  本手册验收后形成第二个独立提交，第二个 hash 不预先写入文档；
- 文档内部链接、七个工具名称、M0–M7 和 SPEC 追踪 ID 的人工/脚本化搜索检查。

### 手动验收

- 能说明当前 `src/index.ts` 只有脚手架行为，不能把 V1 写成已实现；
- 能从 README 导航到 SPEC、ARCHITECTURE、PLAN；
- 能解释「读工具自动、其余每次 y/N、默认拒绝」和「不是沙箱」；
- 能确认 `.pion/sessions/` 的项目内位置及 Git 排除策略。

### 退出条件

脚手架命令通过、四份主文档职责不冲突、规格追踪矩阵完整、用户理解并明确同意进入
M1。退出前暂停，等待用户明确继续。

## 4. M1：DeepSeek 流式对话

### 开始条件：DeepSeek 官方文档 preflight（强制）

在 M1 的任何 DeepSeek 生产实现或 live smoke 之前，必须先核对官方文档，不得凭旧记忆
或仅凭“OpenAI-compatible”假设协议细节。至少核对：

- base URL 和 Chat Completions endpoint；
- 当前可用模型名（模型名只能进入集中配置，不能永久固化为架构常量）；
- Chat Completions 的 streaming/SSE 响应格式、结束标记和 delta 字段；
- tool calls/function calling 的请求与响应字段、参数增量和 tool-call id。

必须在 M1 实现记录中填写以下 preflight 记录，未填写日期和结论不得开始编码：

```text
核对日期：2026-08-17
核对结论：当前 OpenAI-compatible base URL 为 https://api.deepseek.com，Chat
Completions endpoint 为 POST /chat/completions。官方 API 当前列出的模型为
deepseek-v4-flash 和 deepseek-v4-pro；模型名只作为 adapter 的集中默认配置，仍允许
通过 DEEPSEEK_MODEL 覆盖，不固化到 AgentMessage 或 LLMPort。stream=true 返回
text/event-stream 的 data-only SSE，事件 JSON 使用 choices[0].delta.content、
choices[0].finish_reason 等字段，以 data: [DONE] 结束；stream_options.include_usage=true
会在 [DONE] 前发送 choices=[] 的 usage chunk。tool calls 使用 tools[].type=function
及 function.name/description/parameters；非流式最终 tool call 的 id、function.name 和
function.arguments 有官方定义。当前官方页面没有完整列出流式 tool-call fragment，M1
对 delta.tool_calls[] 的 index/id/function.name/function.arguments 采用
OpenAI-compatible 形状作为待 live smoke 验证的推断，不把它写成已确认事实。本 M1 明确
设置 thinking.type=disabled，避免把 reasoning_content 当作普通回答；tool-call 增量仍按
adapter 内的推断形状解析并转换为内部事件。
官方文档注明 beta 的 strict tool schema 和 chat-prefix 等能力使用 beta base URL；本阶段
不使用这些 beta 字段。
官方链接：
- https://api-docs.deepseek.com/api/create-chat-completion/
- https://api-docs.deepseek.com/api/list-models/
- https://api-docs.deepseek.com/guides/tool_calls/
```

### M1 实现与验证记录

实现验证日期：2026-08-18。

- 已实现内部文本消息、`LLMPort`/`LLMEvent`、readonly `ToolSpec`、provider-neutral SSE
  framing、DeepSeek request/wire adapter、usage、tool-call fragment 组装、HTTP/协议错误、
  timeout、caller abort、reader cleanup 和 1 MiB 原始响应字节上限。
- `npm run check` 使用 Node 原生 TypeScript 与 `node:test`，默认不加载 `.env`、不访问公网；
  当前 52 个离线测试通过，其中 9 个通过本地 HTTP server 验证真实 Node `fetch`/SSE、
  abort、timeout、响应上限与连接清理。
- 显式文本 live smoke 成功：收到非空文本 delta、usage（37 total tokens）、唯一 `done`，
  `finish_reason=stop`。
- 显式 `--tool` live smoke 成功：真实 provider 返回 `finish_reason=tool_calls`，adapter 组装
  出 `get_version {}`；runner 只观察结构，未执行函数。该结果为单工具调用提供 live
  evidence，不把多工具或未来版本的所有 fragment 行为视为永久契约。
- smoke 输出与测试产物未包含 API key、Authorization header 或完整请求，也未创建 session。

M1 的实现和自动/live 验证已经完成，并已形成独立 Git 检查点；进入 M2 前已按暂停点等待
用户明确继续。

### 概念

从一次 prompt 到一次模型响应，学习 HTTP 请求、OpenAI-compatible message 形状、SSE
事件、ReadableStream、`TextDecoder`、异步迭代、timeout 和 abort。重点理解：provider
协议是适配层细节，不能污染通用 AgentMessage。

### 架构位置

实现 LLM Port 和 DeepSeek Adapter，但还不实现完整工具 loop。测试可通过 fake port
验证上层不依赖真实 provider。

### 交付物

- 内部 `AgentMessage`、`LLMEvent`、`LLMPort` 类型；
- provider-facing `ToolSpec`（仅 `name`、`description`、`parameters` JSON Schema），以及
  只接收 readonly `ToolSpec[]` 的 LLM Port；纯文本对话传 `[]`，不跨 port 传执行函数；
- 已填写日期、结论和上述链接的 DeepSeek 官方文档 preflight 记录；
- DeepSeek adapter：请求构造、鉴权、HTTP 状态错误、SSE/delta 解析、文本流和 tool-call
  delta 的基础组装；
- timeout/abort/body size limit 的可配置边界；
- node:test 单元测试和可选的 live smoke 脚本/开关；
- 文档中的 provider 行为若与实际 DeepSeek 协议有差异，先同步 SPEC/ARCHITECTURE。
- provider endpoint、当前模型名和 wire 字段集中配置；模型名不得散落为架构常量。

### TypeScript / Node.js 知识点

接口和函数类型、判别联合、`unknown` narrowing、`AsyncIterable`、`fetch`、
`AbortController`、`ReadableStream`、SSE 的行缓冲和 JSON 解析、错误包装。

### 自动验证

- parser 单测覆盖分块边界、空行、结束标记、坏 JSON 和截断流；
- wire → internal message 转换单测；
- ToolSpec 序列化/传递单测，断言没有 `execute` 或其他 Registry 执行字段进入 LLM Port；
- fake response 的 HTTP/timeout/abort/body limit 测试；
- `node:test` 默认运行不需要 `DEEPSEEK_API_KEY` 或公网；
- live smoke 只有显式开关和 key 时运行，且不进入默认 `check`。

### 手动验收

- 用本地 fake HTTP server 看见文本逐步输出；
- 设置 key 后显式运行 live smoke，key 不会出现在 stdout、错误或测试产物中；
- 解释 provider wire message 与内部 AgentMessage 的差别；
- 模拟 Ctrl+C/abort 后 fetch 结束且没有挂起的 reader。

### 退出条件

S-02、S-15 的 port/adapter/wire/ToolSpec 分离可由测试证明，默认测试离线通过，live smoke（若执行）
结果明确；用户能解释 SSE 和 abort 后明确同意进入 M2。退出前暂停。

## 5. M2：Agent Loop、消息和统一工具边界

### M2 实现与验证记录

实现状态：核心代码、offline 自动验证和真实 provider smoke 均已完成。2026-08-24 经明确
外发授权后实际运行 `npm run smoke:agent`，exit 0，观察到 `[tool read_file success]`、
模型回答 package name/version 为 `pion`/`0.1.0` 和 `run: completed`；未创建 session，未见 key，
真实 DeepSeek continuation 成功。smoke wrapper 只允许精确读取 `package.json`，不能把结果扩大
解释为其他工具已验证。M2 已形成独立 Git 检查点；M3 已在后续阶段完成。

#### DeepSeek provider preflight（强制复核）

核对日期：2026-08-23。

核对结论：当前 OpenAI-compatible base URL 为 `https://api.deepseek.com`，Chat Completions
endpoint 为 `POST /chat/completions`；当前官方模型列表包含 `deepseek-v4-flash` 和
`deepseek-v4-pro`，但模型名只进入 adapter 的集中配置并允许 `DEEPSEEK_MODEL` 覆盖，
不进入 AgentMessage/LLMPort 契约。`stream=true` 返回 data-only SSE，结束标记为
`data: [DONE]`；`stream_options.include_usage=true` 的 usage chunk 在结束前以
`choices=[]` 形式出现。工具请求使用 `tools[].type=function` 及
`function.name/description/parameters`；continuation 的 assistant tool call 映射到
`tool_calls`，工具结果通过 `role: "tool"`、`tool_call_id` 和有限的结构化内容返回。
本项目显式发送 `thinking.type=disabled`，不把 reasoning 字段当作普通回答。

官方页面没有完整列出 streaming tool-call fragment 的每一帧，因此
`delta.tool_calls[].index/id/function.name/function.arguments` 的具体分片形状仍是
OpenAI-compatible 推断，不能写成已由官方完整确认的永久契约；当前实现将其限制在
DeepSeek adapter 内，并在 `done` 时聚合成 provider-independent `ToolCall`。

官方链接：

- [Create Chat Completion](https://api-docs.deepseek.com/api/create-chat-completion/)
- [List Models](https://api-docs.deepseek.com/api/list-models/)
- [Tool Calls](https://api-docs.deepseek.com/guides/tool_calls/)

#### M2 核心实现与验证

- 已实现内部 `AgentMessage`、`ToolCall`、`ToolResult`、非终态 `RunEvent` 和内部
  `RunResult`；`run_completed`/`run_failed`/`run_aborted` 保留给未来 Coordinator，Loop
  不直接发 application-level terminal event。
- 已实现串行 Agent Loop：无工具、多轮 continuation、unknown tool、坏 JSON/坏参数、tool
  error、`maxTurns`、LLM/provider error、abort，以及多工具 abort 时当前/未开始 call 的
  finalized `status: "aborted"` / `isError` 结果闭合。
- 已实现统一 `ToolRegistry`：provider-facing `ToolSpec` 与 Registry-owned `ToolDefinition`
  分层；参数先以 `unknown` 接收，再通过运行时 validator 校验。M2 不引入完整 JSON Schema
  引擎，JSON Schema 是 provider 元数据，运行时函数是权威校验；工具名、toolCallId 和错误
  code 的 metadata 上限/格式由 Registry 集中校验，四种 `ToolResult` status 共用完整 JSON
  envelope 的默认 64 KiB 限制；synthetic 或二次脱敏的 `ToolResult` 也复用该完整 envelope
  限制，Loop 的 `RunDiagnostic` message/causeCode 各有 8 KiB 上限。
- 确认门只允许 exact `y`/`Y`；空输入、`n`/`N`、无效输入和 EOF 是 denied，确认期 abort
  单独是 aborted，不执行副作用。每个 `ToolDefinition` 必须显式声明 `never` 或 `always`
  confirmation policy；Registry 对缺失/非法策略严格运行时校验并 fail-closed，`read_file`
  显式声明 `confirmation: { type: "never" }`。`truncated` 是与 `status` 正交的结果字段。
- 已知 `DEEPSEEK_API_KEY` 在 Registry、Loop 的 message/event/result/diagnostic 边界统一
  替换；实现明确不声称未知 secret 能被识别或隔离。
- 最小 `read_file` 已接入 Registry：相对/绝对路径先做 cwd lexical 检查，再做 realpath
  检查；生产默认最多读取 256 KiB；通过 `O_NONBLOCK` 打开后在同一 handle 上 `fstat`，在读取
  前拒绝 FIFO 等非普通文件；拒绝 cwd 外/realpath escape 和嵌套 `.env`、`.env.*`、
  `.pion/sessions/**`、`.git/**`。
- 新增显式 `npm run smoke:agent`：加载项目 `.env`，只注册启动 cwd 的 smoke 专用
  `read_file` 包装定义，validator 只允许精确 `path: "package.json"`，因此用户自定义 prompt
  不能扩大读取范围；使用同一个 `SecretRedactor` 贯穿 Registry/Loop，默认强制模型先读
  `package.json` 再回答 name/version；不直接打印 raw `ToolResult`/`content`、key、认证 header、
  完整环境或 session，只输出工具名称/status 与脱敏后的模型回答（模型可能引用允许外发的
  `package.json` 内容），且只有成功的 `tool_finished(read_file)` 与最终 `completed` 才通过。
  `DEEPSEEK_MODEL` 可选。
- offline `npm run check` 验证记录：117 个测试全部通过，且不读取 `.env`、不访问公网；上述
  `npm run smoke:agent` live 验证也已完成（2026-08-24，exit 0）。M2 的实现、自动验证和 live
  验证、独立 Git 检查点 `363f025` 和学习回顾均已完成；M3 已在后续阶段完成。

### 概念

学习 agent 的核心闭环：模型提出行动，程序执行行动，把结果作为新消息反馈，再让模型
决定下一步。学习判别联合、运行时参数验证、`while` 循环终止、结构化事件、错误作为数据、
以及 `AbortSignal` 的层层传播。

### 架构位置

连接 M1 的 readonly `ToolSpec[]`、Agent Loop、Registry 和 RunEvent；在本阶段定义
Registry-owned `ToolDefinition`，先实现一个最小只读工具 `read_file` 来验证闭环，再为
后续七工具预留相同的注册入口。确认门必须在 Registry 统一边界，不能复制到每个工具函数。

### 交付物

- `AgentMessage`、`ToolCall`、`ToolResult` 和 `RunEvent` 的内部类型；
- Agent Loop：无工具完成、多轮工具、串行执行、unknown tool、坏参数、tool error、
  `maxTurns` 和 abort，并返回内部 `RunResult`/非终态流事件；
- Tool Registry：`ToolDefinition`、provider JSON Schema 元数据 + runtime validator、结果大小
  限制、统一确认回调；
- Registry 统一的已知 provider-secret 脱敏边界（至少 `DEEPSEEK_API_KEY`），以及最小
  `read_file` 的 cwd 规范化、realpath escape 拒绝和 `.env`、`.env.*`、`.pion/sessions/**`、
  `.git/**` deny 策略；后续工具复用该集中策略；
- Application Coordinator 的终态边界契约：它唯一负责 application-level
  `run_completed`/`run_failed`/`run_aborted`，Loop 不直接发终态事件；
- `read_file` 的最小实现；
- scripted fake LLM 测试 fixtures。
- DeepSeek tool-call continuation 的 wire 映射（assistant tool calls / tool results）与
  `thinking.type=disabled` 的集中配置；streaming delta shape 的推断边界记录在文档中。

### TypeScript / Node.js 知识点

判别联合与穷尽检查、`unknown` 与自定义 type guard、泛型回调、异步生成器/迭代器、
闭包、Promise 生命周期、`AbortSignal`、错误对象到可序列化数据的转换。

### 自动验证

- fake LLM 无工具请求只产生一个 finalized assistant message；
- fake LLM 多轮 tool call 按顺序执行，消息因果顺序正确；
- 未知工具/坏 args/tool failure 成为 tool result，不使进程崩溃；
- `maxTurns` 终止无限脚本；
- abort 后不启动后续工具；
- 需确认的 fake 写工具：`y` 执行一次，`n`/空/无效/EOF 产生 finalized denied 且底层
  函数调用次数为 0；
- 确认期 abort 不调用底层函数、不产生 denied result、不再请求 fake LLM；
- 确认期 abort 为当前及该 assistant message 中所有尚未开始的 tool calls 各生成 finalized
  `status: "aborted"`、`isError` 语义的 ToolResult；已完成结果保留，不生成 denied/tool_denied，
  不执行第 2/3 个工具，也不再请求 fake LLM；
- 多工具回归：第 1 工具完成、第 2 个在确认时 abort、第 3 个未启动；断言第 2/3 个无副作用、
  各有 aborted result，assistant/result 因果关系可恢复；
- 已知 provider secret 在 ToolResult/message 边界被替换且不进入日志；测试明确 unknown
  secret 不被声称为已隔离；最小 `read_file` 覆盖 cwd 外路径、symlink realpath escape 和
  `.env`、`.env.*`、`.pion/sessions/**`、`.git/**` deny patterns；
- Agent Loop 不发 application-level terminal event，只返回 RunResult/非终态事件；
- delta 事件不直接写入任何 session（可用内存 spy 验证）。
- `npm run check` 的离线记录为 117/117 tests passed；live Agent smoke 已在 2026-08-24 经
  明确外发授权实际运行并通过：exit 0，观察到 `[tool read_file success]`、模型回答
  package name/version 为 `pion`/`0.1.0` 和 `run: completed`；未创建 session，未见 key，真实
  DeepSeek continuation 成功。读取范围只限 `package.json`。

### 手动验收

- 使用 fake LLM 运行「先读文件，再回答」；
- 运行一个需要确认的假写操作，观察目标展示、默认拒绝和无副作用；分别演示 `n` 的
  denied 可继续路径和 Ctrl+C 的 aborted 停止路径；
- 解释为什么「工具失败」是模型可见数据，而「provider 协议失败」结束当前 run；
- 手动触发 Ctrl+C，确认 active loop 进入 aborted 状态。
- 已在用户明确外发授权后于 2026-08-24 实际运行 `npm run smoke:agent`，确认真实 DeepSeek
  先调用 `read_file(package.json)`、成功完成 `tool_finished(read_file)`、最终为 `completed`，
  exit 0；不直接打印 raw `ToolResult`/`content`、key、认证 header、完整环境或 session，而是
  输出工具名称/status 与脱敏后的模型回答（模型回答 package name/version 为 `pion`/`0.1.0`），
  且没有创建 session、未见 key。真实 DeepSeek continuation 成功，读取范围只限 `package.json`。

### 退出条件

S-03、S-05、S-06、S-12–S-15 的核心 loop/registry 契约由确定性测试覆盖；确认门不会绕过；
S-12 的已知 secret 脱敏、unknown secret 的诚实边界、最小 `read_file` cwd lexical/realpath/
nested deny 策略均已有测试；所有运行事件和 finalized message 语义清楚。M2 的实现、自动验证
和 live smoke 均已完成并形成独立 Git 检查点；随后经用户明确指示进入 M3。

## 6. M3：七个 coding 工具与资源限制

### M3 实现与验证记录

实现状态：七个工具、共享资源边界、统一 Registry 装配、自动验证和本地手动验收均已完成。
`createCodingToolDefinitions` 共享一份 `WorkspacePathPolicy`，按固定顺序注册三个自动执行的
只读工具和四个每次确认的副作用/外部动作工具；没有改变 Agent Loop 或 LLM Port API，也没有
新增生产依赖。

2026-08-27 最终运行 `env -u DEEPSEEK_API_KEY npm run check`，typecheck 与 196 个测试全部通过。
验证只使用临时目录、子进程和本地 HTTP server，不读取项目 `.env`、不需要 API key、
不访问公网。另以本地 Registry harness 观察七工具的 ToolSpec、确认目标、denied 无副作用、
approved 执行、command timeout、同源重定向和跨源暂停；本阶段没有运行真实 DeepSeek 或
公网 M3 smoke。此前 M2 live smoke 只允许 `read_file(package.json)`，不能扩大解释为 M3
工具已由真实模型验证。此后 M4 已在独立任务契约下完成，M3 的范围和检查点保持不变。

### 概念

学习 Node 文件系统、路径、目录遍历、正则、子进程、HTTP 和资源生命周期。实现文件工具
的 cwd/realpath/deny-pattern 策略、已知 secret 脱敏和 web 重定向策略；理解「工具策略
+ 确认」与「真正安全隔离」的差别，并明确 V1 是 trusted local repository，不是沙箱。

### 架构位置

把具体实现接到 M2 的 Registry，不改变 Agent Loop 的 API。每个工具独立封装 I/O，统一
返回 bounded ToolResult；write/edit/command/web 只能通过确认门产生副作用或外部动作。

### 交付物

- `read_file`、`write_file`、`edit_file`、`list_directory`、`grep`、`run_command`、
  `web_fetch` 七个工具；
- 自动读取/列举/搜索的文件/目录路径解析：相对/绝对目标规范化到启动 cwd，拒绝 cwd 外
  目标（含 symlink realpath escape）；默认拒绝 `.env`、`.env.*`、`.pion/sessions/**`、
  `.git/**`，deny patterns 集中配置；
- edit 的唯一精确匹配和失败不写入；
- list/grep 的默认忽略项、文件数量/输出限制；
- command timeout/abort/子进程回收；已知 provider secret（至少 `DEEPSEEK_API_KEY`）不
  默认传入子进程环境，返回前在 ToolResult 边界脱敏；
- web redirect：初始 URL 仅 `http`/`https`，最多 5 次，只自动跟随同源；跨源/协议变化
  停止并返回目标 URL，要求模型发起新的 web_fetch 调用重新确认；
- 工具级错误和敏感数据边界文档。

### TypeScript / Node.js 知识点

`fs/promises`、`path`、目录异步迭代、Buffer/字节数、正则异常、`child_process` 的
stdio/exit/kill、`fetch` 的 response body、Promise cleanup、临时目录与本地 HTTP server。

### 自动验证

- 每个工具至少有成功、不存在/无权限/错误输入、限制和 abort 分支测试；
- 文件工具覆盖 cwd 外路径、symlink realpath escape 和 `.env`、`.env.*`、`.pion/sessions/**`、
  `.git/**` deny patterns；
- edit 不匹配或多匹配时文件字节完全不变；
- command 非零退出、超时和取消都回收子进程；
- secret 测试断言已知 provider secret 被过滤/脱敏、不会写入日志，并断言未知 secret 不被
  声称为已隔离；
- web 本地 server 覆盖同源重定向成功、循环/超过 5 次停止、跨源/协议变化停止且未请求
  目标、非 2xx、超时和过大响应；
- 写/编辑/命令/web 的拒绝路径断言底层副作用为零；
- 默认测试只使用临时目录和本地 HTTP，不调用公网。

### 手动验收

- 在临时项目中让模型列目录、搜索和读取文件，三者无确认；
- 让模型创建/编辑文件，确认目标和 y/N，分别验证拒绝和批准；
- 让模型执行 `echo` 和一个超时命令，观察 stdout/stderr/退出码；
- 让模型抓取本地 HTTP URL，确认 URL 展示、同源重定向和跨源/协议变化重新确认；
- 观察并说明 cwd/文件 deny 策略不是沙箱，确认后的命令仍可能绕过它并继承用户权限。

### 退出条件

七个工具都接入同一 Registry，S-04–S-06、S-09、S-12、S-16 的测试和手动验收通过，默认限制
集中可见且没有新生产依赖；用户明确继续后进入 M4。退出前暂停。

## 7. M4：项目内线性 JSONL Session

### M4 实现与验证记录

实现状态：版本化 JSONL record、严格消息/因果校验、项目内 Session Store、最小 Application
Coordinator、独立 application terminal event 和 no-session 装配接口均已完成。实现没有修改
Agent Loop、LLM Port、七工具、DeepSeek、CLI、构建配置或生产依赖。

Session record 固定为 `{version: 1, type: "message", message: AgentMessage}`；单条原始 UTF-8
上限 2 MiB。Store 使用真实 cwd、受限 session id、逐级 `lstat`/可用时 no-follow、fatal UTF-8
逐行加载、`0700`/`0600` best-effort 权限和单实例单在途操作。它只用一次 LF 结尾 payload
追加已验证闭合的批次，不提供跨进程锁、crash atomicity 或事务保证；路径检查与 `open()`
之间的 TOCTOU 仍属于 trusted-local 威胁模型的已知限制。

Coordinator 已实现 `load → runAgentLoop → appendBatch → terminal` 顺序：仅空历史采用 seed，
三种 Loop outcome 均先持久化 `result.messages.slice(loaded.length)`；session 失败只产生
`run_failed(session_error)`，append 失败保留脱敏且不含 messages 的原 outcome 摘要。Loop 在
初始消息构造前配置失败时可能返回空 messages，Coordinator 不重建 seed/user，这是当前
`RunResult` 边界的已知限制。

2026-08-28 最终运行 `env -u DEEPSEEK_API_KEY npm run check`，typecheck 与 224 个测试全部
通过。M4 集成验收使用临时真实 cwd、真实 JSONL Store、Scripted LLM 和 fake 只读 Registry：
完成 assistant/tool/assistant 工具闭环，检查 delta/provider wire 不落盘，重建 Store 后带
userMessage 恢复继续，并验证每次 append 先于唯一终态。测试不读取项目 `.env`、不使用 API
key、不访问公网；没有运行真实 DeepSeek 或公网 M4 smoke。

### 概念

学习状态持久化、JSON 序列化、追加写入、版本化记录、恢复和数据边界。核心原则是：只
持久化 finalized messages，不把 provider wire、streaming delta 或主动收集的 key/env/header
当作会话状态；已知 provider secret 在统一边界脱敏，ToolResult 的未知敏感数据仍使 session
属于本地敏感数据。

### 架构位置

Session Store 由 Coordinator 持有，Agent Loop 不直接打开文件。它消费内部消息，在
`.pion/sessions/` 中写版本化线性 JSONL，并在恢复时校验版本和顺序。Coordinator 对
completed/failed/aborted outcome 都先尝试持久化本次所有可持久化 finalized messages（含
user），再发唯一终态；存储失败只能是 `run_failed(session_error)`，保留原 Loop outcome
作为诊断；no-session 跳过存储。

### 交付物

- session record 类型和 `version` 字段；
- 项目内 `.pion/sessions/` 的创建、命名、追加和加载；
- finalized-only 写入边界、含 user 的因果顺序和 completed/failed/aborted 统一持久化；
- assistant tool-call 与 finalized ToolResult 一一对应的 session invariant；确认期 abort 生成
  的 `status: "aborted"`/`isError` 结果也按因果顺序持久化；load 拒绝悬空/重复关联；
- 已知 provider secret 的 ToolResult/message/session 脱敏，以及不对未知 secret 作隔离承诺；
- 坏行、未知版本、非法消息、并发/写入失败的错误报告；
- `--no-session` 所需的无持久化模式接口（CLI 选项在 M5 接通）。

### TypeScript / Node.js 知识点

JSON 序列化/反序列化的 `unknown` narrowing、判别联合、pending queue、fatal `TextDecoder`、
异步迭代、`fs/promises` 的 `open`/`lstat`/`realpath`/`chmod`、文件 handle 与 stream 资源关闭、
UTF-8 字节上限、追加写入和部分写入思考，以及版本迁移的最小策略。

### 自动验证

- 临时目录创建并恢复线性历史；
- 文件每行是合法 JSON，版本和消息顺序可验证；
- streaming delta、临时确认和未完成 assistant 不写入；
- session 不主动记录 key、完整 env、认证 header 或 provider request，已知 secret 被过滤/脱敏，
  但测试明确 ToolResult 可能含未知敏感数据；
- assistant tool-call 每个 call 恰有一个 finalized ToolResult；悬空/重复关联返回 `session_error`，
  不静默发送给 provider；
- 坏 JSONL、未知版本、非法 message 和写入失败返回 `session_error`，不静默丢历史；
- `--no-session` 依赖的 store mock 确认没有读写。

### 手动验收

- 完成一次多轮工具 run，打开项目内 `.pion/sessions/` 检查含 user 的 finalized records 按
  因果顺序追加；
- 重启后恢复并继续对话；
- 检查 session 路径被 `.gitignore` 排除；
- 说明为什么 command 的环境不是 session 的环境快照、已知 secret 如何脱敏，以及工具输出
  可能包含未知敏感值这一 V1 限制。

### 退出条件

S-07、S-12、S-13 的路径、格式、恢复、敏感信息、终态和 finalized-only 行为已通过临时目录
与跨 run 恢复测试；四份主文档和本地学习回顾已同步。M4 完成后暂停，只有用户再次明确
“继续”才进入 M5。

## 8. M5：CLI / REPL 产品化

### M5 实现与验证记录

实现状态：正式入口 `src/index.ts` 使用 Node 原生 `process.loadEnvFile` 加载启动 cwd 下的
`.env`，package `bin` 提供本地 `pion` 命令；CLI 核心 `runCli` 不读取环境变量或直接调用
`process.exit`。已实现语法为 `pion [--no-session] [--continue | --session <id>] [prompt...]`
和单独的 `pion --help`；`--` 结束选项解析，未知/重复/冲突参数返回 2。无 prompt 进入
REPL，默认创建新 session；`--continue` 按合法普通 JSONL 的 mtime 最新选择，tie 按 id
升序，缺失时返回 `session_error`/1；`--session <id>` 只接受安全 id，可恢复或新建；
`--no-session` 完全跳过 Store。

CLI 使用一个串行 `LineReader` 复用 REPL 和 confirmation；它仍接收 `assistant_delta`，但出于
M5 的安全优先取舍不逐块写 stdout；同一 application run 内所有 finalized assistant content
会缓存，在 `run_completed`、`run_failed`、`run_aborted` 或安全的 `finishRun()` 时拼接整 run，只
做一次完整脱敏后才输出；aborted/failed 未 finalized 的 partial content 不输出，响应在 terminal
时显示。内部 DeepSeek/Agent Loop 仍保持流式；跨多 turn 的 known secret 分片脱敏已有回归覆盖，
未来若恢复实时 UI 需要跨 chunk 的 carry-aware redactor。stdout 输出 finalized run 模型文本/help，
stderr 输出 prompt、确认、状态和诊断，并共享 known-secret redactor。idle Ctrl+C 返回 0；active
one-shot Ctrl+C 等 Coordinator 收尾后返回 130；REPL active Ctrl+C abort 后回到 idle，停止期间
第二次 Ctrl+C 不强杀。退出码为 0/1/2/130。

2026-08-29 运行 `env -u DEEPSEEK_API_KEY npm run check`，typecheck 和 257 个测试全部通过，
其中 M5 新增 33 个测试；默认不使用 key 或公网，本地 HTTP 测试只使用 loopback。2026-08-29
已手动执行 `./src/index.ts --help`，exit 0 且显示安全提示；在真实 PTY 执行
`./src/index.ts --no-session` 后于 idle `pion>` 按 Ctrl+C，exit 0，确认没有模型请求且没有创建
session。2026-08-30 又以真实 Node 进程、真实 PTY、fake LLM 和 `--no-session` 完成 active
模型等待与确认等待验收：两者均由 Ctrl+C 得到 `run_aborted`/exit 130；确认场景 executions 为
0、requests 为 1，没有 denied 或后续 request。两项均不访问公网、仓库或 session。随后于
2026-08-30 经用户单独批准运行 M5 受限 DeepSeek one-shot：工具定义为空、
`--no-session`，只发送已披露的 system/user 文本；exit 0，模型返回
`Pion M5 live smoke ok`，随后产生唯一 `completed` 终态。未发送仓库内容、未创建或修改
session、未打印 key；该结果只验证真实 provider 的最小文本 CLI 路径。此前 M2 的受限 live
smoke 事实保持不变，两个 smoke 使用独立授权和证据边界。

### 概念

学习 `process.argv`、`readline`、stdin/stdout/stderr、信号处理、退出码和交互状态机。
把前面稳定的内部模块接到用户界面，同时保持 CLI 不侵入模型/工具实现。

### 架构位置

在现有 Application Coordinator 之上实现 CLI/REPL：解析模式、选择/禁用 session、展示事件、
提供确认 callback，并把 Ctrl+C 转为 active run abort 或 idle exit。Coordinator 继续作为唯一
application-level terminal event owner；active run 的 completed/failed/aborted outcome 都
先持久化 finalized messages，再发唯一终态，存储失败覆盖为 `run_failed(session_error)`。

### 交付物

- one-shot prompt 与 `pion --help`；
- REPL，空输入、连续 run 和退出；
- `--continue`、`--session <id>`、`--no-session`、`--` 的参数/行为；
- stdout/stderr 输出策略和退出码映射；
- active/idle Ctrl+C 状态处理；
- 必要的最小帮助文本和安全提示。

### TypeScript / Node.js 知识点

argv 解析、`readline` 生命周期、异步事件、signal handler、stdin backpressure、标准流
分离、进程退出和子进程测试替身。

### 自动验证

- `env -u DEEPSEEK_API_KEY npm run check`：typecheck 和 257 个测试全部通过，M5 新增 33 个；
- controlled stdin/stdout/stderr 的 one-shot、REPL、help、`--` 和 no-session 测试；
- `--continue` 按 mtime/id 规则恢复最近 session，`--session <id>` 恢复或新建指定 session；
- active one-shot Ctrl+C 得到 `run_aborted`/130，REPL active Ctrl+C abort 后回到 idle，idle
  Ctrl+C 正常退出；第二次 active Ctrl+C 不强杀；
- 确认期 Ctrl+C 不产生 denied/tool_denied、不执行当前或后续工具、不再请求模型；当前及
  尚未开始的 calls 各生成 finalized aborted/isError ToolResult，此前结果按规则持久化，
  存储失败只得到 `run_failed(session_error)`；
- 参数错误为 2，run/provider/session/internal 错误为 1，成功/help 为 0；
- 确认提示和模型输出不会互相污染 JSONL 或 stderr 诊断；默认测试不读取 `.env`；跨多 turn 的
  known secret 分片脱敏回归通过。

### 手动验收

已完成：

- 直接执行 `./src/index.ts --help` 显示安全提示；
- 真实 PTY 的 idle `pion>` 按 Ctrl+C 正常 exit 0，且没有模型请求或 session；
- 真实 Node 进程和真实 PTY 中，使用 fake LLM 验收 active 模型等待与确认等待的 Ctrl+C：两者
  均得到 `run_aborted`/exit 130；确认场景没有执行工具、产生 denied 或发起后续模型请求；
- 上述 active 场景使用 `--no-session`，确认没有公网、仓库读取或 session 写入。连续 REPL、
  session 恢复和确认默认拒绝的行为由 controlled-stdio / integration 自动测试覆盖。

- 经用户明确批准，将单独列出的 system/user 新 payload 发送给真实 DeepSeek，以工具定义为空的
  `--no-session` one-shot 完成最小文本问答；exit 0，模型返回 `Pion M5 live smoke ok`，随后
  产生唯一 `completed` 终态。没有发送仓库内容、创建或修改 session、打印 key。此前 M2 对
  `package.json` 的授权没有被扩展，本次使用的是独立授权。

### 退出条件

S-08、S-13、S-14 的自动模式、I/O、确认、终态和退出码测试已经通过；idle 与 active
模型等待/确认期的真实终端 TTY 已验收，真实 DeepSeek CLI 新 payload 的受限 one-shot 也已
通过。M5 已闭合并同步学习回顾；随后 M6 已完成技术验证并经用户验收闭合，M7 尚未开始，
等待用户另行明确继续，退出前暂停。

## 9. M6：V1 加固、集成与端到端验收

### 概念

学习错误边界、资源清理、可观察事件、测试分层和回归控制。重点不是堆新功能，而是把
S-01–S-16 的承诺变成可重复验证的 V1 检查清单。

### 架构位置

跨层检查 CLI → Coordinator → Loop → Port/Adapter/Registry → 工具 → Session 的数据和
abort 流；为每个边界补上事件、错误类别、资源限制、secret 脱敏和唯一终态规则。

### 交付物

- 完整 node:test 单元、fake LLM 集成、临时目录 session、controlled CLI 和本地 HTTP 测试；
- V1 端到端验收 fixtures；
- 统一错误类别、事件检查和 timeout/size limit 配置；
- RunResult 与 Coordinator 唯一 terminal event 的回归测试：completed/failed/aborted 先持久化，
  存储失败只发 `run_failed(session_error)` 并保留原 outcome 诊断；
- 确认期 abort 的回归测试：无 denied/tool_denied、当前/后续工具无副作用、尚未开始 calls
  各有 finalized aborted/isError ToolResult、无后续模型请求；assistant/result invariant 可
  恢复；
- live smoke 的 opt-in 文档和脱敏检查；
- README/SPEC/ARCHITECTURE/PLAN 与实际行为的同步 review。

### TypeScript / Node.js 知识点

测试隔离与 fixture、依赖注入、mock/fake、事件观察、资源清理、错误传播、测试超时、
文件/子进程/HTTP 的生命周期和回归测试设计。

### 自动验证

- `env -u DEEPSEEK_API_KEY npm run check` 在允许本地 loopback 的环境中通过 typecheck 和
  `263/263` 测试，较 M5 的 `257/257` 新增 6 个测试；默认不使用 API key 或公网。
- M6 只新增/强化三个 integration 测试文件：`test/integration/v1-workflows.test.ts`、
  `test/integration/web-fetch-http.test.ts` 和 `test/integration/session-coordinator.test.ts`；
  没有 production `src/` 变更。
- production CLI 装配并向模型投影全部七个 `ToolSpec`；真实 CLI 跨层执行覆盖
  `list_directory`、`read_file`、`edit_file`、`run_command`、`web_fetch`，包括 question、edit
  deny/approve、command deny/approve/non-zero、web deny/approve。`grep` 和 `write_file` 的执行
  行为继续由既有 focused tests 覆盖；本地 HTTP 覆盖真实 5 跳、6 跳、loop 和 cross-origin
  边界；真实 JSONL 覆盖三工具 success/aborted/aborted 顺序以及新建 Store/Coordinator 恢复。
- 受限沙箱中观察到的 15 个失败均为监听 `127.0.0.1` 的 `EPERM`，不是代码失败；允许
  loopback 后全量检查通过。已知 provider secret 的脱敏和 unknown secret/session 敏感数据边界
  保持原契约。
- M6 没有新的 DeepSeek 或公网调用；历史 M2/M5 live smoke 授权不扩展。S-01–S-16 已逐项
  audit，没有未批准例外，也没有引入 VNext。

### 手动验收

2026-08-30 在真实 Node 进程和真实 PTY 中按 SPEC 验收六组场景：question（实际调用
`list_directory` 和 `read_file` 两个只读工具，无需确认，exit 0）、edit
deny/approve、command success/non-zero、web `/start` 到 `/final`、session 恢复（14 条
finalized messages），以及 active model/confirmation Ctrl+C（exit 130、abort statuses）和
idle Ctrl+C（exit 0）。临时目录、本地 HTTP server、子进程和其他临时资源均已清理。

### M6 实施与验证记录

本阶段的变更边界是 integration-level 加固与证据收集：没有 production `src/` 变更，只有上述
三个 integration 测试文件新增/强化。测试验证了 CLI → Coordinator → Loop → Registry → 工具
以及 Store/Coordinator 恢复的跨层因果，包含确认拒绝无副作用、批准后执行、非零命令结果、
web 重定向安全边界、三工具 session 因果顺序和 active confirmation abort 的协议闭合。

2026-08-30 用户已完成验收并明确把当前状态标记为 V1 MVP，M6 已闭合。M7 尚未开始，等待用户
另行明确继续；这不表示生产就绪、OS sandbox 或真实 DeepSeek 全工具端到端验证已经完成。

### 退出条件

S-01–S-16 的技术验证、audit 和用户验收已完成，没有未批准例外或 VNext 变更；文档与代码
一致，M6 已闭合，V1 MVP 已由用户明确确认。M7 尚未开始，等待用户另行明确继续；退出前暂停。

## 10. M7：对照 Pi 与 VNext 决策

### 概念

学习如何阅读一个较大的 TypeScript agent 工程：从 `earendil-works/pi` 的 agent-loop、
provider、coding-agent、session 和 UI 边界出发，区分「我们已经理解并实现的机制」与
「为了产品化而存在的复杂度」。

### 架构位置

这是 V1 之后的架构 review，不直接把 Pi 的扩展能力加入生产代码。只评估它们对
AgentMessage、LLM Port、Tool Registry、RunEvent、Session Store 和安全模型的影响。

### 交付物

- 一份对照笔记（可作为后续独立文档），记录 Pi 与 Pion 的边界/差异；
- 至少一个差异的因果解释：它解决了什么问题，Pion 当前为何暂不需要；
- VNext 候选的优先级、风险、迁移点和独立验收草案；
- 若要贡献上游，先形成单独 proposal，不在本阶段直接修改公共 API 或引入大 refactor。

### TypeScript / Node.js 知识点

大型仓库导航、模块依赖、事件驱动设计、类型抽象演进、兼容性、测试作为架构文档，以及
从 MVP 到产品化时识别真实复杂度。

### 自动验证

- 文档链接、版本/研究基线和当前实现引用可访问；
- 对照笔记中的结论能由源码位置或可复现实验支持；
- V1 默认测试仍通过，M7 不改变运行行为；
- 新的 VNext 建议没有混入 SPEC 的 V1 验收。

### 手动验收

- 能画出 Pi 与 Pion 的 agent loop/adapter/session 对照；
- 能解释至少一个 Pi 的复杂机制为何解决了更大的产品问题；
- 能从候选中选出下一步 MVP，并说明不会破坏现有 finalized message、确认和 session 契约。

### 退出条件

完成有证据的对照和 VNext 决策，V1 仍可回滚、可验证、边界清晰。用户选择下一项独立
任务后，重新建立新的 Task Contract；M7 结束前暂停。

## 11. 里程碑提交规则

每个里程碑通过退出条件后，按以下顺序维护 Git 检查点：

1. `git status` 确认只包含当前里程碑相关变更；
2. 检查 staged diff 和敏感信息（特别是 key、env、session、日志）；
3. 执行该阶段的自动验证，并记录命令和结果；
4. 只暂存相关文件，创建一个清晰、独立的里程碑提交；
5. 提交信息不含 `Co-Authored-By`、AI 签名或其他自动生成署名；
6. 如需回滚，使用 Git 的可恢复历史，不破坏用户已有提交。

实现过程中若发现当前工作区有用户无关变更，不擅自覆盖或混入提交；先保留、避让并报告。
