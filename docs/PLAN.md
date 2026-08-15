# pion 实施计划（PLAN）

本文档回答「怎么做、按什么顺序」：阶段划分、交付物、涉及知识点、验收。
配套文档：`docs/SPEC.md`（做什么）。

## 1. 阶段总览

| 阶段 | 主题 | 交付物 | 涉及知识点 |
| --- | --- | --- | --- |
| 0 | 脚手架 | `package.json` / `tsconfig.json` / `src/index.ts` | ESM、类型、Node 原生跑 TS |
| 1 | 与模型对话 | `src/chat.ts` | `fetch`、SSE 流、`ReadableStream`、`async/await` |
| 2 | 工具调用 + Agent Loop | `src/tools.ts`、`src/agent.ts` | 判别联合类型、JSON Schema、循环控制 |
| 3 | coding 工具集 | `src/tools/*.ts`（7 个工具） | `fs/promises`、`child_process`、`path`、正则 |
| 4 | 会话持久化 | `src/session.ts`、`src/context.ts` | JSON 序列化、文件读写 |
| 5 | CLI 打磨 | `src/cli.ts`、错误处理 | `readline`、`process.argv`、错误边界 |
| 6 | 对照 Pi | 学习笔记 | 阅读大工程、工程规范 |

## 2. 目标目录结构

```
pion/
├── package.json
├── tsconfig.json
├── AGENTS.md
├── docs/
│   ├── SPEC.md
│   └── PLAN.md
└── src/
    ├── index.ts        # 入口（当前为脚手架 hello world，后续演进）
    ├── chat.ts         # 阶段 1：LLM client（DeepSeek 流式对话）
    ├── agent.ts        # 阶段 2：agent loop
    ├── tools.ts        # 阶段 2：工具类型 + 注册表
    ├── tools/          # 阶段 3：具体工具实现
    │   ├── read-file.ts
    │   ├── write-file.ts
    │   ├── edit-file.ts
    │   ├── list-directory.ts
    │   ├── grep.ts
    │   ├── run-command.ts
    │   └── web-fetch.ts
    ├── context.ts      # 阶段 4：消息历史管理
    ├── session.ts      # 阶段 4：会话持久化
    └── cli.ts          # 阶段 5：REPL / CLI 界面
```

## 3. 各阶段详细计划

### 阶段 0：脚手架（已完成）

- 目标：建立能运行、能类型检查的 Node + TS 项目骨架。
- 交付物：`package.json`、`tsconfig.json`、`.gitignore`、`src/index.ts`、`AGENTS.md`。
- 验收：`npm run start` 和 `npm run check` 均通过。

### 阶段 1：与模型对话（流式输出）

- 目标：用 Node 内置 `fetch` 调 DeepSeek，实现「输入 prompt → 流式打印回复」。
- 交付物：`src/chat.ts`。
- 知识点：`fetch`、HTTP 请求体、SSE 流式响应、`ReadableStream` + 异步迭代、消息结构（`role` / `content`）、环境变量读取。
- 验收：运行脚本能流式输出 DeepSeek 的回复。

### 阶段 2：工具调用 + Agent Loop

- 目标：模型能「声明」要调用工具，程序执行工具并把结果喂回，形成循环。
- 交付物：`src/tools.ts`（工具类型 + 注册表 + 一个示例工具）、`src/agent.ts`（while 循环）。
- 知识点：判别联合类型、JSON Schema、参数校验、`async/await` 循环控制、中止信号。
- 验收：给一个示例工具（如 `read_file`），模型能正确调用并完成多轮交互。

### 阶段 3：coding 工具集

- 目标：实现 7 个真实工具。
- 交付物：`src/tools/read-file.ts`、`write-file.ts`、`edit-file.ts`、`list-directory.ts`、`grep.ts`、`run-command.ts`、`web-fetch.ts`。
- 知识点：`fs/promises`、`child_process`、`path`、正则、路径安全、超时控制。
- 验收：每个工具能独立运行；集成进 agent 后能完成真实任务。

### 阶段 4：会话持久化

- 目标：保存 / 恢复对话历史。
- 交付物：`src/session.ts`、`src/context.ts`。
- 知识点：JSON 序列化、`fs` 写文件、状态恢复。
- 验收：退出后重启能接着上次对话继续。

### 阶段 5：CLI 打磨

- 目标：交互式 REPL + 统一错误处理。
- 交付物：`src/cli.ts`（`readline`）、错误处理。
- 知识点：`readline`、`process.argv`、stdin/stdout、错误边界。
- 验收：能交互使用；中断（Ctrl+C）等处理合理。

### 阶段 6：对照 Pi

- 目标：读懂 Pi 的 `packages/agent/src/agent-loop.ts`，找差异，尝试贡献。
- 交付物：学习笔记（`docs/` 下）。
- 验收：能解释 Pi 的关键设计，提出一个改进点。

## 4. 依赖关系

- 阶段 1、2 有强依赖：先会「调模型」，再会「循环调工具」。
- 阶段 3 依赖阶段 2 的工具框架。
- 阶段 4、5 相对独立，可在阶段 3 后并行。
- 每个阶段结束都是「可运行、可验证」的检查点。
