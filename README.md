# Pion

Pion 是一个用 TypeScript + Node.js 从零实现的、面向本地项目的学习型 coding agent。
它以 Pi Agent Harness 的核心思想为研究原型，通过逐步实现模型调用、工具调用、Agent
Loop、会话和 CLI，学习 agent 开发以及 TypeScript / Node.js 工程实践。

Pion 的目标不是复刻完整 Pi，也不是一开始就做成通用平台，而是让每一个抽象都能在
一份小而可运行的代码中被解释、测试和修改。

项目品牌使用 `Pion`，而技术标识保留小写：npm package 名和未来 CLI 命令是 `pion`，
项目内 session 目录是 `.pion/sessions/`，目标目录树根也记作 `pion/`。这样可以同时与
远程仓库的品牌大小写保持一致，并遵循 npm 和命令行的命名约定。

## 研究原型

研究基线是当前的 [`earendil-works/pi`](https://github.com/earendil-works/pi) 仓库。
阅读 Agent Loop 时优先参考其
[`packages/agent/src/agent-loop.ts`](https://github.com/earendil-works/pi/blob/main/packages/agent/src/agent-loop.ts)，
再把其中值得学习的边界和事件流，按 Pion 的学习目标重新实现。Pi 的实现细节会随版本
变化；本项目只借鉴机制和设计问题，不把 Pi 的 API 当作 Pion 的公共 API。

## 当前真实状态

当前仓库已完成 M4：M1–M3 的模型、Agent Loop 与七工具边界之上，项目内线性 JSONL
Session Store 和最小 Application Coordinator 已经落地，并通过离线自动验证和不访问公网的
本地手动验收：

- `src/index.ts` 只读取 `package.json`、展示基础 Node/TypeScript 行为，并判断
  `DEEPSEEK_API_KEY` 是否存在；它仍是 M0 诊断入口，不是正式 CLI。
- 已实现 provider-independent 的内部消息、`LLMPort`、`LLMEvent` 和只含 provider 元数据的
  `ToolSpec`，以及真实 DeepSeek Chat Completions adapter。
- 已实现 SSE 分帧、文本与 tool-call delta、usage、`[DONE]`、HTTP/协议错误、timeout、
  abort 和原始响应字节上限；默认离线测试不读取 `.env`、不需要 key 或公网。
- 已实现 `AgentMessage`、`ToolCall`、`ToolResult`、非终态 `RunEvent`、`RunResult` 和串行
  Agent Loop：支持无工具完成、多轮工具、unknown/bad-args/tool-error、`maxTurns`、
  abort 以及多工具 abort 时的 finalized `aborted` 结果闭合。
- 已实现统一 `ToolRegistry`：运行时参数校验、结果大小限制、exact `y`/`Y` 确认门、
  known provider secret 脱敏和结构化工具错误。`createCodingToolDefinitions` 以固定顺序装配
  `read_file`、`list_directory`、`grep`、`write_file`、`edit_file`、`run_command`、
  `web_fetch`；LLM 仍然只看到不含执行函数的 readonly `ToolSpec[]`。
- 三个只读工具默认执行，并共享 cwd lexical/realpath/symlink/deny 策略；目录与搜索结果
  具有确定性顺序、条目/文件/行/字节限制，`grep` 在 worker 中执行正则，以便 timeout 或
  abort 时能终止灾难性回溯。生产 `read_file` 仍默认最多读取 256 KiB，并拒绝非普通文件。
- `write_file` 和 `edit_file` 在确认后使用同目录临时文件加 rename 的原子替换；edit 只允许
  唯一精确匹配，零匹配或多匹配不会写文件。写入内容上限为 256 KiB，覆盖已有文件时保留
  rwx 权限位。
- `run_command` 在确认后通过 shell 串行执行，返回有限的 stdout/stderr/退出信息，支持
  timeout、abort 和子进程回收；已知 provider secret 默认从子进程环境移除，并在 Registry
  返回边界继续脱敏。命令 cwd 可超出项目，因此它明确不是沙箱。
- `web_fetch` 在确认后使用流式 `fetch`，只接受无凭据的绝对 `http`/`https` URL；最多自动
  跟随 5 次同源重定向。跨源或协议变化不会请求目标，而是返回结构化暂停结果，要求模型
  发起新的、需要再次确认的调用。
- Tool call metadata 的格式和字节上限由 Registry 集中校验；`success`、`error`、`denied`、
  `aborted` 四种 `ToolResult` 共用完整 JSON envelope 的默认 64 KiB 限制，`truncated` 是
  与 status 正交的结果字段；synthetic 或二次脱敏的 `ToolResult` 也复用这一个完整 envelope
  限制，Loop 的 `RunDiagnostic` message/causeCode 各有 8 KiB 上限。
- 每个 `ToolDefinition` 都必须显式声明 confirmation policy；Registry 注册时严格运行时校验，
  缺失或非法策略 fail-closed。三个只读工具显式使用 `never`，四个副作用/网络工具显式使用
  `always` 并提供确认目标。
- 已实现版本化 Session Store：每个 finalized `AgentMessage` 写成一条
  `{version: 1, type: "message", message}` JSONL record；session id 使用安全文件名格式，单条
  record 上限 2 MiB，加载时严格拒绝坏 JSON、坏 UTF-8、未知字段/版本、非法消息以及悬空、
  乱序、重复的 tool-call/result 关联。
- Session Store 默认位于真实启动 cwd 的 `.pion/sessions/`，逐级拒绝 symlink 和错误文件
  类型；创建目录/文件时请求 `0700`/`0600`。它只保证单 Store 实例单在途操作和单批 append，
  不承诺跨进程锁、进程崩溃原子性或 OS 沙箱；路径检查与实际 `open()` 之间仍存在
  trusted-local-repository 威胁模型下的 TOCTOU 窗口。
- 已实现最小 Application Coordinator：有 session 时先恢复历史，仅空历史采用 seed；三种
  Loop outcome 都先追加本次 finalized messages，再发唯一 `run_completed`、`run_failed` 或
  `run_aborted`。load/append 失败只产生 `run_failed(session_error)`；append 失败保留不含消息
  正文的脱敏原 outcome 摘要。无 session 时完全跳过存储。
- `npm run smoke:deepseek` 是 M1 的显式教学入口，能加载项目内 `.env` 做真实文本流；
  `--tool` 只观察模型提出的无副作用 tool call，不执行函数。
- `npm run smoke:agent` 是 M2 的显式 live Agent Loop 入口：默认要求模型先读取
  `package.json` 再回答 name/version，只注册一个 smoke 专用的 `read_file` 包装定义，
  validator 只允许精确的 `path: "package.json"`，因此自定义 prompt 也不能扩大读取范围；
  它共享已知 secret 脱敏边界，不创建 session；不直接打印 raw `ToolResult`/`content`、key、
  认证 header、完整环境或 session，只输出工具名称/status 和脱敏后的模型回答（模型可能
  引用允许外发的 `package.json` 内容），并且只把成功的 `tool_finished(read_file)` 计为 smoke
  通过条件。该 live smoke 已在 2026-08-24 经用户明确外发授权实际运行：
  `npm run smoke:agent` exit 0，观察到 `[tool read_file success]`、模型回答 package name
  `pion` / version `0.1.0` 和 `run: completed`；未创建 session，未见 key。真实 DeepSeek
  continuation 成功。读取范围仍严格限制为 `package.json`，不能把该结果扩大解释为其他工具已验证。
- 尚未实现正式 one-shot CLI 或交互式 REPL；`src/index.ts` 仍是 M0 诊断入口，因此当前是可
  组合的 M4 runtime，不是面向最终用户的完整 CLI，不能把 V1 宣称为已完成。
- M4 offline 检查记录为 `npm run check` 的 224 个测试全部通过；默认不加载 `.env`、不需要
  API key、不访问公网。M4 用临时项目、真实 JSONL Store、Scripted LLM 和 fake 只读 Registry
  完成工具调用、落盘、重建恢复与继续对话验收；没有运行真实 DeepSeek 或公网 M4 smoke。
  上面的 M2 live smoke 仍只证明受限的 `read_file(package.json)` continuation，不能扩大解释
  为七工具或 session 已由真实模型调用。

因此，本文档中的 V1 是目标规格和验收标准，不是当前功能清单。每完成一个里程碑，都会
先验证，再由用户明确继续下一阶段。

## 已确定的 V1 方向

V1 面向可信的本地仓库，单进程、单用户、单 DeepSeek provider，工具串行执行：

- 只读的 `read_file`、`list_directory`、`grep` 默认执行。
- `write_file`、`edit_file`、`run_command`、`web_fetch` 每次执行前都要展示目标并询问
  简单的 `y/N`；默认拒绝。拒绝必须产生无副作用的 denied tool result，并让模型知道工具
  没有执行。
- `n`/`N`、空输入、无效输入或 EOF 才是拒绝；确认期间 Ctrl+C/AbortSignal 是 aborted：
  不生成 denied/tool_denied，不执行当前或后续工具，不再请求模型；为当前及该 assistant
  message 中所有尚未开始的 tool calls 生成 finalized `status: "aborted"`、`isError` 语义
  的 ToolResult，用于协议闭合。
- 会话保存到项目内 `.pion/sessions/`，格式为带版本字段的线性 JSONL。运行时会话文件
  已由 `.gitignore` 排除。
- 每个被持久化的 finalized assistant tool call 必须恰有一个对应 finalized ToolResult；
  session 加载时校验悬空/重复关联并报告错误。
- Pion 不主动记录 API key、完整环境变量快照、认证 header 或 provider secret；但
  `ToolResult` 可能含仓库内容、命令/网页输出及未知敏感数据，因此 `.pion/sessions/`
  必须视为本地敏感数据。
- 已知的 provider secret（至少 `DEEPSEEK_API_KEY`）不默认传入 `run_command` 子进程环境；
  在统一 `ToolResult`、message 和 session 边界对当前进程已配置的已知 secret 值做一致
  替换脱敏，且不把 secret 值记录进日志。
- 自动读取/列举/搜索工具将相对或绝对目标规范化到启动 cwd，拒绝 cwd 外（含 symlink
  realpath escape）目标，并默认拒绝直接读取/搜索 `.env`、`.env.*`、`.pion/sessions/**`、
  `.git/**`；这是文件工具策略，不是沙箱，确认后的 `run_command` 仍可能绕过它。
- `web_fetch` 初始 URL 只接受 `http`/`https`，最多自动跟随 5 次同源重定向；跨源或协议
  变化停止并返回目标 URL，需模型发起新的、重新确认的调用。
- 这是权限边界内的工具编排器，不是操作系统沙箱。进程继承当前用户权限，`cwd` 也不是
  安全隔离边界；超时、取消和输出大小限制只能降低风险，不能替代沙箱。

完整行为契约见 [`docs/SPEC.md`](docs/SPEC.md)，模块边界见
[`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md)，分阶段路线见
[`docs/PLAN.md`](docs/PLAN.md)。

## 快速开始（M4）

需要 Node.js `>=22.19.0`。在项目根目录执行：

```bash
npm install
npm run check
npm run start
```

`npm run start` 仍只运行脚手架诊断。要显式验证真实 DeepSeek 流，请把
`.env.example` 复制为项目内 `.env` 并填写 `DEEPSEEK_API_KEY`，然后运行：

```bash
npm run smoke:deepseek -- "请用一句简短中文确认连接成功"
npm run smoke:deepseek -- --tool
npm run smoke:agent
```

`.env` 已被 Git 忽略；M1 smoke 只输出模型文本、usage、finish reason 和不执行的 tool-call
结构，不打印 key、认证 header 或完整请求。第二条命令不会执行工具。M2 Agent smoke 会
实际执行只读 `read_file`，但不会直接打印 raw `ToolResult`/`content`、key、认证 header、完整
环境或 session；它会打印经过脱敏的模型回答，因此模型可能引用允许外发的 `package.json`
内容。只有成功的 `read_file` `tool_finished` 且 run 为 `completed` 才通过，否则命令以非零退出。
这些 live 命令仍是 M1/M2 的受限教学入口，不会调用 M3 新增的六个工具，也不会创建 M4
session。七工具、Session Store 和 Coordinator 当前通过源码、测试与本地验收 harness 使用；
正式 CLI/REPL 属于 M5。

## 学习方式

每个里程碑都遵循同一个闭环：

```text
概念与问题
    ↓
架构位置
    ↓
真实代码实现
    ↓
自动验证 + 手动验收
    ↓
回顾 TypeScript / Node.js 知识点
    ↓
暂停，等待用户明确继续
```

用户负责阅读、提问和理解原理，agent 负责在当前任务范围内实现代码、测试并解释它和
文档的对应关系。未验证的工作不会被标记为完成，也不会作为已完成里程碑提交。

## 计划中的能力边界

MVP/V1 之后再考虑的方向包括多 provider、TUI、工具并行、steering/follow-up、session
树和分支、自动 compaction、retry/backoff、扩展/插件、多模态和真正的 OS 级沙箱。这些
能力不属于当前 V1 承诺，只有在 V1 的行为、测试和安全边界稳定后才会单独立项。

## 文档导航

| 文档 | 职责 |
| --- | --- |
| [`AGENTS.md`](AGENTS.md) | 长期协作、教学、安全、Git 和质量约束 |
| [`docs/SPEC.md`](docs/SPEC.md) | 做什么：V1 行为、边界、接口契约和验收 |
| [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) | 为什么这样拆分：模块、消息、事件和运行流 |
| [`docs/PLAN.md`](docs/PLAN.md) | 怎么做：M0–M7 的学习、实现和验证顺序 |

四份主文档分别负责入口、行为、架构和路线；修改运行行为时同步更新对应文档，不把同一
份契约复制到多个地方。

## Git 维护

仓库使用 Git 保存每个可回滚的学习检查点。一个已验证的里程碑对应一个独立提交；提交前
检查工作区状态、暂存差异、测试结果和敏感信息，只提交当前里程碑相关的源码、测试、配置
和必要项目文档，不破坏已有历史，也不添加 `Co-Authored-By`、AI 签名或其他自动生成署名。
项目无关文件默认不跟踪；如确需上传，必须先列出具体路径和用途并获得用户明确确认。
