# Core Contracts v1

本目录是通用学习系统的数据协议边界。协议不依赖播放器 UI、数据库实现、课程领域或具体 AI/语音供应商。

## Source of truth

- `src/contracts/schemas.ts`：TypeScript 类型和运行时 schema 的唯一来源；
- `contracts/schemas/v1/`：供 Python 和其他进程使用的 JSON Schema 2020-12 导出物；
- `src/contracts/validator.ts`：跨对象引用和学习证据链校验；
- `contracts/examples/`：小学数学与成人英语的最小合成 Session。

`contracts/course-catalog.schema.json` 另行约束仓库外的本地课程索引。它可以包含逻辑 ref 到本机文件的私有路径绑定，因此不是可迁移的核心合同，不得与生成的课程索引数据一起提交。

`contracts/course-asr-config.schema.json` 约束仓库外的课程 ASR 术语和确定性修订规则。讲义辅助、课程术语和数字/符号规则必须携带中立来源与理由，不能把课程专用词表写入通用 Batch ASR 模块。

修改协议后运行：

```bash
npm run verify
```

## Version policy

所有顶层对象都携带 `schemaVersion`。当前版本为 `1.0.0`：

- 补充可选字段属于向后兼容变更；
- 删除字段、改变含义或收紧既有合法值需要新的主版本；
- 旧版本数据的迁移由后续数据层负责，读取时不得静默猜测版本。

`AI Call Trace.attempts` 可以为空，但仅表示任务在 Provider 调用前因取消或没有满足能力的 Provider 而结束；只要已经发起调用，每次尝试都必须记录。

## Stable identity policy

实体 ID 使用 `<entity>_<uuid>`，例如 `lesson_...`。ID 在首次导入时生成并持久化，之后不得根据标题、文件名、绝对路径或内容修订重新计算。显示名称、媒体位置和来源版本是可变属性，不是实体身份。

媒体与来源采用逻辑引用，例如 `local-media://...`。协议拒绝绝对文件路径和 `file://` 引用，实际路径解析属于本地数据层。

## Evidence trace

一次可持久化的知识状态变化必须形成以下链路：

```text
Learning Event(s)
  → candidate Learning Evidence
  → deterministic rule or human resolution
  → accepted Learning Evidence
  → Concept State transition
  → new Learner Model revision
```

AI 可以提出候选证据；只有确定性程序规则或人工审核可以接受证据并应用 Learner Model 更新。聊天文本和未确认 ASR 结果只作为原始记录或事件引用存在。
