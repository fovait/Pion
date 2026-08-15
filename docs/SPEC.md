# pion 规格说明（SPEC）

本文档回答「做什么」：功能范围、行为、边界条件、验收标准。
配套文档：`docs/PLAN.md`（怎么做、按什么顺序）。

## 1. 项目目标

从零实现一个**定制化 coding agent**：用户通过命令行下达指令，agent 自主调用工具
（读文件、改文件、跑命令、搜索、抓网页）完成任务。

本项目同时是 TypeScript + Node.js 的学习载体，参考实现为 earendil-works/pi（Pi Agent Harness）。

## 2. 整体架构

```mermaid
flowchart TD
    A[CLI / REPL] --> B[Agent Loop<br/>核心 while 循环]
    B --> C[Context<br/>消息历史 + 系统提示]
    B --> D[LLM Client<br/>DeepSeek 流式]
    B --> E[Tool Registry<br/>工具注册表]
    E --> F[read_file / write_file / edit_file]
    E --> G[run_command / grep / list_directory]
    E --> H[web_fetch]
    C --> I[Session<br/>JSON 持久化]
    D --> J[DeepSeek API]
```

## 3. V1 功能范围

V1 是一个**单模型、命令行、可持久化会话**的 coding agent。

### 3.1 核心功能

1. 与 DeepSeek 模型对话，**流式**输出回复。
2. **Agent Loop**：模型可多轮调用工具，直到任务完成或用户中止。
3. 工具集（7 个）：`read_file`、`write_file`、`edit_file`、`list_directory`、`grep`、`run_command`、`web_fetch`。
4. **会话持久化**：保存对话历史，下次能恢复继续。

### 3.2 Non-goals（V1 明确不做）

- 图形化 TUI（先用最简单的命令行 REPL）
- 多 provider 抽象（仅 DeepSeek）
- 权限系统 / 沙箱（使用用户当前系统权限）
- 工具并行执行（先串行）
- 上下文自动压缩 / 摘要
- git 自动提交等 git 操作

## 4. 技术约束

- 项目名 / CLI 命令：`pion`。
- 语言：TypeScript，由 Node 原生运行（仅 erasable syntax：不用 `enum` / `namespace` / 参数属性）。
- 模块：ESM（`"type": "module"`，本地导入使用显式 `.ts` 扩展名）。
- LLM：DeepSeek API（OpenAI 兼容，base URL `https://api.deepseek.com`）。
- 依赖：优先 Node 内置模块，非必要不引入第三方依赖。
- API key 通过环境变量 `DEEPSEEK_API_KEY` 提供，不硬编码进代码。

## 5. 工具规格

每个工具定义：输入、输出、错误行为、验收标准。

### 5.1 read_file

- 输入：`path`（文件路径）
- 输出：文件文本内容
- 错误：文件不存在、是目录、无权限 → 返回清晰错误信息（不崩溃）
- 验收：能读项目内任意文件；读不存在的文件返回清晰错误

### 5.2 write_file

- 输入：`path`、`content`
- 输出：成功确认（路径 + 写入字节数）
- 行为：覆盖已存在文件；父目录不存在时自动创建
- 验收：能新建/覆盖文件；能自动创建父目录

### 5.3 edit_file

- 输入：`path`、`old_text`、`new_text`
- 输出：精确替换结果
- 行为：精确匹配 `old_text` 并替换为 `new_text`
- 错误：`old_text` 不匹配、或多个匹配（不唯一）→ 返回错误且**不做任何修改**
- 验收：精确替换一次；不唯一/不匹配时安全失败，不破坏代码

### 5.4 list_directory

- 输入：`path`（可选）
- 输出：目录内容列表（文件 / 子目录，标注类型）
- 行为：默认忽略 `node_modules`、`.git` 等重量级目录
- 验收：能列出目录；默认跳过重量级目录

### 5.5 grep

- 输入：`pattern`、`path`（可选）
- 输出：匹配的文件、行号、行内容
- 验收：支持正则搜索，结果包含文件 + 行号

### 5.6 run_command

- 输入：`command`
- 输出：`stdout`、`stderr`、退出码
- 行为：有超时控制（默认 60s）
- 验收：能执行 shell 命令并返回完整输出；超时被终止并返回

### 5.7 web_fetch

- 输入：`url`
- 输出：响应文本（V1 返回原始文本，HTML→Markdown 后续再做）
- 行为：处理重定向、超时、非 2xx 状态码
- 验收：能抓取网页并返回内容；错误状态返回清晰错误

## 6. V1 端到端验收

以下场景跑通即视为 V1 完成：

1. **问答**：输入「介绍一下这个项目」，agent 能调用 `list_directory` / `read_file` 等工具后作答。
2. **改代码**：输入「在 `src/index.ts` 里加一个函数」，agent 实际调用 `read_file` + `edit_file` 修改文件。
3. **查资料**：输入「抓取某个 URL 的内容」，agent 调用 `web_fetch` 返回结果。
4. **会话恢复**：退出后重新启动，能接着上次对话继续。
