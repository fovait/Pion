# AGENTS.md

本项目是一个学习型项目：用 TypeScript + Node.js 从零实现一个定制化 coding agent。
参考实现是 earendil-works/pi（Pi Agent Harness）。

## 学习工作流（最重要）

- 每个主题先讲清楚「概念 / 原理」，再直接在本项目中落地成可运行的代码。
- 用户负责阅读、提问、理解原理；agent 负责写代码。
- 每次实现都要点明：这段代码体现了哪个 TS / Node 知识点。
- 讲解要和仓库里的真实代码一一对应，不要空谈。

## 技术决策（已定）

- 项目名 / CLI 命令：`pion`（参考实现 earendil-works/pi，勿混淆）。
- 语言：TypeScript，由 Node 原生运行（仅 erasable syntax：不用 enum / namespace / 参数属性）。
- 模块：ESM（`package.json` 中 `"type": "module"`，本地导入使用显式 `.ts` 扩展名）。
- LLM：DeepSeek API（OpenAI 兼容，base URL `https://api.deepseek.com`），key 通过环境变量 `DEEPSEEK_API_KEY` 提供。
- 依赖：优先用 Node 内置模块（fetch、fs/promises、child_process、readline 等），非必要不引入第三方依赖。

## 学习路径

0. 项目脚手架（package.json / tsconfig / ESM）
1. 与模型对话（流式输出）
2. 工具调用 + Agent Loop
3. coding agent 工具集（文件读写、跑命令、搜索）
4. 会话状态持久化
5. 打磨（UI、错误处理、多 provider 抽象）
6. 对照 Pi 源码，尝试贡献

## 约定

- 不在代码里硬编码 API key，用环境变量 / `.env`（`.env` 加入 `.gitignore`）。
- 每一步都要能运行、可验证。
- 先解释，后写代码。

## 项目文档

- 功能范围与验收标准：`docs/SPEC.md`
- 分阶段实施计划：`docs/PLAN.md`
