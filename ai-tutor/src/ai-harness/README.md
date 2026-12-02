# AI Harness

本目录实现 `src/modules/ai-harness/port.ts` 的通用编排层：

- `tasks.ts` 固定教学任务的能力、输出和超时边界；
- `context-builder.ts` 从核心合同构建分层、受限上下文；
- `tools.ts` 只描述可提交给 Tutor Runtime 的动作建议；
- `model-provider.ts` 定义与具体供应商无关的模型请求协议；
- `validation.ts` 提取模型回复、动作建议和候选 Evidence，并为可选字段提供默认值；
- `harness.ts` 负责能力路由、重试、超时、取消、降级和 AI Call Trace。

具体 Demo、Remote API、本地模型 transport、浏览器内置 AI 探测和扩展桥接位于 `src/model-providers/`，不反向进入本目录的编排逻辑。模型输出不能执行播放器 effect、写数据库或应用 Learner Model revision。
