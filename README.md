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

当前仓库已进入并完成 M1 的实现验证：

- `src/index.ts` 只读取 `package.json`、展示基础 Node/TypeScript 行为，并判断
  `DEEPSEEK_API_KEY` 是否存在；它仍是 M0 诊断入口，不是正式 CLI。
- 已实现 provider-independent 的内部消息、`LLMPort`、`LLMEvent` 和只含 provider 元数据的
  `ToolSpec`，以及真实 DeepSeek Chat Completions adapter。
- 已实现 SSE 分帧、文本与 tool-call delta、usage、`[DONE]`、HTTP/协议错误、timeout、
  abort 和原始响应字节上限；默认离线测试不读取 `.env`、不需要 key 或公网。
- `npm run smoke:deepseek` 是 M1 的显式教学入口，能加载项目内 `.env` 做真实文本流；
  `--tool` 只观察模型提出的无副作用 tool call，不执行函数。
- 尚未实现 Agent Loop、工具执行、确认门、会话恢复、正式 one-shot CLI 或交互式 REPL。
- 目前没有可用的七个 coding 工具，也不能把 `V1` 宣称为已完成。
- `npm run check` 已包含 TypeScript 静态检查、SSE/wire 单元测试和本地 HTTP 集成测试。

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

## 快速开始（M1）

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
```

`.env` 已被 Git 忽略；smoke 只输出模型文本、usage、finish reason 和不执行的 tool-call
结构，不打印 key、认证 header 或完整请求。第二条命令不会执行工具。正式 CLI、工具确认、
全局 secret 脱敏和 ToolResult/session 敏感数据边界会在对应里程碑实现。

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
检查工作区状态、暂存差异、测试结果和敏感信息，只提交当前里程碑相关文件，不破坏已有
历史，也不添加 `Co-Authored-By`、AI 签名或其他自动生成署名。
