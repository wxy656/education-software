# 一对一 AI 助教：产品理念与总体架构

## 1. 文档目的

本文档用于约束项目长期方向，回答以下问题：

- 产品究竟是什么，不是什么；
- 哪些能力属于全年龄、全课程通用基建；
- 哪些内容必须根据课程和学习者动态变化；
- 后续功能模块如何分工；
- MVP 应验证什么，暂时不建设什么。

当具体实现与本文档冲突时，应先讨论并更新本文档，而不是在代码中悄悄改变产品方向。

## 2. 产品定位

本产品是一个以用户自选视频课程为载体的、一对一 AI 助教系统。

它围绕单个学习者完成：

1. 课前理解课程并准备本次助教计划；
2. 课中结合视频进度进行倾听、提问、答疑、解释、练习和适时介入；
3. 课后验证理解、生成总结、安排复习；
4. 将每次学习证据持续沉淀到学习者长期知识模型中；
5. 在下一次课程中根据历史状态调整教学方式。

一句话原则：

> 课程由用户选择，系统负责理解课程、理解学习者，并像熟悉这个人的一对一老师一样持续陪学。

## 3. 产品不是什么

当前及可预见阶段内，本产品不是：

- 培训机构的课程、班级、教师或教研管理平台；
- 课程商城或课程质量评价系统；
- 替用户决定完整课程体系的内容平台；
- 只在视频旁边增加一个聊天框的播放器；
- 只为小学数学或儿童设计的垂直应用；
- 让大模型自由决定全部流程的自主 Agent。

课程质量、难度划分和教学大纲由用户或原课程提供方负责。课程大纲如被导入，只用于课程理解、跨课知识关联和个性化助教，不用于内容运营。

## 4. MVP 与长期产品的关系

长期产品面向全年龄、全学科和不同课程层次。

当前 MVP 只服务一个小学一年级儿童，并使用一套小学数学视频课程。这是第一套验证配置，不是通用架构中的默认假设。

架构是否合格的判断标准是：未来接入大学课程、成人语言课程或职业培训时，主要新增或调整课程画像、学习者画像和助教策略，而不是重写播放器、会话运行时和数据层。

## 5. 产品设计原则

### 5.1 通用学习外壳，动态助教行为

播放器、会话生命周期、事件记录、学习者模型和 AI 调用属于稳定基建。

语气、讲解方式、互动密度、提示阶梯、练习形式、主动介入阈值和掌握判断标准属于动态教学策略。

### 5.2 AI 负责教学表达，程序负责过程与事实

程序确定：

- 当前处于课前、播放、答疑、练习还是课后阶段；
- 哪些事件被记录；
- 哪些证据可以更新学习者状态；
- 什么时候需要恢复、重试或切换 AI Provider；
- 哪些课程事实可以被使用。

AI 在约束内负责：

- 解释和举例；
- 根据回答追问；
- 生成适合当前学习者的练习；
- 将自然语言互动整理成结构化候选证据；
- 生成学习者可读的总结。

### 5.3 学习者模型不是聊天记录

聊天与音频是原始记录，长期知识库应保存结构化、可追溯的学习状态，例如：

- 某知识点当前为未知、学习中、不稳定、已掌握或待复习；
- 最近一次判断来自哪道题、是否使用提示；
- 常见错因和混淆概念；
- 哪种解释方式有效或无效；
- 学习节奏、交互偏好和复习需求。

任何知识状态变化都应能追溯到具体学习证据。

### 5.4 课程理解复用，单课计划个性化

视频、字幕、讲义和课程大纲只需进行一次通用处理，形成 Course Package。

每次学习开始前，再结合 Course Package、Learner Model 和 Tutor Profile 生成本次 Session Plan。这样既避免为每个学习者重复处理课程，又允许助教行为真正个性化。

### 5.5 核心流程不绑定具体 AI 模型

教学编排、上下文管理、工具调用、学习证据和状态迁移属于 AI Harness。

具体模型调用属于 Model Provider。无论使用远程 API、本地模型、Chrome 内置 AI，还是具备公开桥接能力的浏览器扩展，都不应改变上层教学流程。

## 6. 通用基建与动态配置

| 通用基建 | 动态配置 |
|---|---|
| 视频播放、字幕、时间定位 | 学科、课程层次和课程特征 |
| 课前—课中—课后状态机 | 学习者年龄、能力、知识状态和偏好 |
| 文字、语音、选择题、白板等交互通道 | 助教语气、回答长度和表达习惯 |
| 学习事件与证据记录 | 教学法、提示阶梯和练习方式 |
| 学习者状态存取与更新机制 | 主动介入的时机、频率和强度 |
| AI Harness、Provider 管理与降级 | 本次课程的个性化 Session Plan |
| 本地数据、恢复、日志和评测接口 | 当前会话根据实时表现做出的调整 |

动态配置覆盖顺序：

`Base Policy → Course Profile → Learner Profile → Tutor Profile → Session Plan → Live Evidence`

越靠右越具体，可以在不违反基础规则的情况下覆盖左侧默认值。

## 7. 核心功能模块

### 7.1 Course Understanding

输入：视频、音频、字幕、讲义、可选课程大纲。

输出：中立 Course Package，包括课程、课次、章节、知识点、时间片段、前置关系、课程材料引用和可交互位置。

该模块只理解和索引课程，不评价课程质量。

### 7.2 Learner Model

维护学习者长期状态，包括：

- 学习者基本画像；
- 知识点状态；
- 错因与概念混淆；
- 学习证据；
- 提示依赖；
- 有效教学方式；
- 节奏与交互偏好；
- 复习计划。

MVP 使用一个固定的本地 learner，不依赖账号系统。

### 7.3 Tutor Profile

描述一类老师的教学行为，包括：

- 角色与语气；
- 回答长度和语言复杂度；
- 常用教学法；
- 主动介入策略；
- 提示阶梯；
- 练习类型；
- 反馈习惯；
- 掌握证据要求。

第一版至少包含通用默认策略和小学低年级数学策略。

### 7.4 Session Planner

在课前合并 Course Package、Learner Model 和 Tutor Profile，生成本次 Session Plan：

- 需要确认的前置知识；
- 本课学习目标；
- 高风险或重点关注片段；
- 计划介入点和介入条件；
- 备选解释与练习；
- 课后验证策略。

### 7.5 Tutor Runtime

播放器背后的通用学习会话编排器，统一管理：

- 课前热身或诊断；
- 视频播放与定位；
- 学习者主动提问；
- AI 主动介入；
- 回看、解释和练习；
- 恢复播放；
- 课后验证和总结；
- 中断恢复与异常降级。

### 7.6 Learning Evidence Engine

把课中和课后的回答转换为候选学习证据，通过确定性规则与 AI 辅助判断更新 Learner Model。

模型不能直接任意写入长期知识状态；状态变化必须保存来源、判断依据和置信度。

### 7.7 AI Harness

负责教学任务编排、上下文组装、工具选择、Provider 路由、结构化输出校验、重试、降级、缓存和调用记录。

AI Harness 不关心底层模型来自 API、本地进程、Chrome 内置 AI 还是扩展桥接。

### 7.8 Speech Runtime

负责课程批量转写、课堂实时识别和语音合成。ASR 是一级关键能力，独立于大语言模型 Provider 管理。

详细要求见 [AI_HARNESS_AND_SPEECH.md](AI_HARNESS_AND_SPEECH.md)。

## 8. 总体架构

```mermaid
flowchart TB
    Source["用户课程：视频、音频、字幕、讲义、可选大纲"]

    subgraph Dynamic["动态教学层"]
        CourseProfile["Course Profile"]
        LearnerProfile["Learner Profile"]
        TutorProfile["Tutor Profile"]
        SessionPlan["Session Plan"]
    end

    subgraph Foundation["通用产品基建"]
        Processor["Course Understanding"]
        Planner["Session Planner"]
        Runtime["Tutor Runtime"]
        Shell["Learning Shell：播放器、语音、文字、题目、白板"]
        Evidence["Learning Evidence Engine"]
        Harness["AI Harness"]
        ModelProviders["Model Providers"]
        Speech["Speech Runtime / ASR / TTS"]
    end

    subgraph Data["本地数据层"]
        CourseStore["Course Package"]
        LearnerStore["Learner Model"]
        EventStore["Learning Events"]
        SessionStore["Session Plan / Progress / Summary"]
    end

    Source --> Processor --> CourseStore
    CourseStore --> CourseProfile
    LearnerStore --> LearnerProfile
    CourseProfile --> Planner
    LearnerProfile --> Planner
    TutorProfile --> Planner
    Planner --> SessionPlan --> Runtime
    Shell <--> Runtime
    Runtime <--> Harness <--> ModelProviders
    Runtime <--> Speech
    Runtime --> EventStore --> Evidence --> LearnerStore
    Runtime --> SessionStore
    LearnerStore --> Planner
```

## 9. 核心数据对象

### Course Package

课程事实与媒体索引。课程、课次和知识点必须具有稳定标识，以便学习记录跨 Session 关联。

### Learner Model

长期学习者状态的当前快照，不保存不可解释的“AI 印象”。

### Tutor Profile

可复用的教学策略配置，不与具体学习者或具体课次绑定。

### Session Plan

一次学习会话的个性化计划，可在课中根据新证据调整，但所有调整需要记录。

### Learning Event

事实记录，例如播放、暂停、提问、回答、提示、回看、答题结果、ASR 修正和 AI 调用。

### Learning Evidence

由一个或多个 Learning Event 形成的可解释判断，用于更新 Learner Model。

## 10. 关键技术方向

- 前端：React + TypeScript + Vite；继续使用 Video.js。
- 应用服务：Node.js + TypeScript + Fastify，保持模块化单体。
- 内容处理：Python，作为独立离线处理器。
- 数据：SQLite 起步；需要多用户和高并发时再迁移 PostgreSQL。
- 文本检索：时间索引、知识点映射和 SQLite FTS5 起步；暂不上独立向量数据库。
- AI：AI Harness 与 Model Provider 分离，不先使用重型 Agent 框架。
- 语音：独立 Speech Runtime；课程批量 ASR 与实时 ASR 分开优化。
- 文件：本地文件起步；未来可替换为对象存储/CDN。

## 11. MVP 开发范围

MVP 必须验证：

- 当前课程能形成稳定 Course Package；
- 小学数学逻辑以 Tutor Profile 存在，而不是写死在通用模块中；
- 课前、课中、课后共享同一个 Session；
- 学习证据可以更新固定 learner 的知识状态；
- 下一次 Session Plan 会使用上一次学习结果；
- LLM Provider 可以替换，AI Harness 无需重写；
- ASR 错误可被发现、修正并记录；
- 页面刷新或程序重启后能够恢复进度和学习状态。

MVP 暂不建设：

- 账号、角色、班级、教师和机构管理；
- 课程商城、质量评级和内容运营；
- 多租户和微服务；
- 独立向量数据库；
- 面向全部学科的大量 Tutor Profile；
- 完整商业化安全与权限体系。

## 12. 架构通用性验证

小学数学闭环跑通后，选择一个差异明显的课程进行最小验证，例如成人英语、大学编程或职业技能课程。

如果第二类课程主要通过新增 Course Profile、Tutor Profile 和 Session Plan 即可运行，而不需要修改 Tutor Runtime、Learner Model 和 AI Harness 的核心边界，则说明通用层与动态层基本拆分正确。

## 13. 产品成功信号

MVP 不以课程数量、对话次数或 AI 主动暂停次数作为主要成功指标。

优先观察：

- 下一次助教行为是否真实使用了历史学习证据；
- ASR 错误是否被及时发现并恢复，而不是污染后续教学；
- AI 的介入是否解决真实卡点，而不是增加打扰；
- 知识状态变化是否可解释、可追溯；
- 替换模型或语音 Provider 时，教学流程是否保持稳定；
- 接入差异课程时，通用基建是否无需大改。

