# AI Harness、模型 Provider 与语音架构

## 1. 文档目的

AI 和语音是本产品的核心能力，但二者不应与教学流程、播放器或具体供应商绑死。

本文档明确：

- AI Harness 与模型调用如何分离；
- API、本地模型、Chrome 内置 AI 和浏览器扩展如何作为可替换 Provider；
- 为什么普通侧边栏 AI 插件不能默认作为稳定 API；
- 课程语音与学习者实时语音为什么要分成两条 ASR 管线；
- 后续如何评估语音质量并避免错误污染学习者知识库。

本文档不决定最终使用哪一家模型或语音服务。

## 2. 总体分层

```mermaid
flowchart LR
    Runtime["Tutor Runtime"] --> Harness["AI Harness"]

    Harness --> Router["Capability Router"]
    Harness --> Context["Context Builder"]
    Memory["Memory：记忆整理与召回"] --> Context
    Harness --> Tools["Tutor Tools"]
    Harness --> Validator["Structured Output Validator"]
    Harness --> Trace["Call Trace / Retry / Fallback"]

    Router --> Api["Remote API Provider"]
    Router --> Local["Local Model Provider"]
    Router --> ChromeAI["Chrome Built-in AI Provider"]
    Router --> Extension["Chrome Extension Bridge Provider"]

    Runtime --> Speech["Speech Runtime"]
    Speech --> BatchASR["Course Batch ASR"]
    Speech --> LiveASR["Live Learner ASR"]
    Speech --> TTS["TTS Provider"]
```

## 3. AI Harness 的职责

AI Harness 是教学系统与具体模型之间的控制层，负责：

- 接收 Tutor Runtime 给出的教学任务，而不是接收任意聊天文本；
- 使用 Memory 提供的有界材料与教学记忆，结合 Tutor Profile、Session Plan 和相关 Learner Model 组装上下文；
- 判断任务需要哪些能力，例如普通生成、结构化输出、长上下文、视觉理解或低延迟；
- 选择满足能力要求的 Provider；
- 统一流式输出、超时、取消、重试和降级；
- 校验结构化结果；
- 限制模型可以调用的 Tutor Tools；
- 记录调用的 Provider、模型、延迟、输入范围、结果状态和失败原因；
- 防止 Provider 直接修改 Learner Model 或控制播放器。

AI Harness 管理的是“如何使用 AI 完成教学任务”，Model Provider 管理的是“如何向某个模型发送请求并取得结果”。

Memory 的层次、生命周期和本次单视频范围统一见 [产品架构第 15 节](PRODUCT_ARCHITECTURE.md#memory)。Harness 不拥有教学记忆存储；应用编排先取得 Memory 上下文，再调用教学任务。需要模型整理记忆时使用独立任务和校验，避免整理任务递归召回自身。端到端语音也必须通过同一课堂记忆与事件边界，供应商连接中的聊天状态不能替代本地记忆。端到端语音若不能提供所需上下文注入、转写确认、输出追溯和取消能力，课堂回退至 ASR → Harness → TTS，不将原生语音模式可用作为 Memory 完成的前提。

真实视频分析到课堂的整体规划见 [产品架构第 16 节](PRODUCT_ARCHITECTURE.md#real-video-teaching)。课程内容生成任务只接收课程材料与处理配置，不为调用模型伪造学习者或教学 Session；仍沿用可替换 Provider、输出校验、取消与调用记录，Batch ASR 独立管理。课中问题准备属于本次真实接入；课后题目准备与验证本次不开发。

## 4. Model Provider 能力协议

每个 Provider 应声明自己的能力，而不是假设所有模型功能相同。建议至少描述：

- 是否支持流式文本；
- 是否支持结构化输出；
- 是否支持多模态输入；
- 可用上下文范围；
- 是否本地运行；
- 是否需要 API Key；
- 是否允许后台自动调用；
- 是否需要用户手势或浏览器界面；
- 是否支持取消；
- 当前健康状态和大致延迟等级。

AI Harness 根据任务需要选择 Provider。例如课中短答优先低延迟，课前备课可接受更长延迟，学习证据判断则优先结构化输出和稳定性。

## 5. Provider 类型

### 5.1 Remote API Provider

通过 API Key 或本地代理调用远程大模型。它是最容易自动化和测试的 Provider，也是当前主要实现路径。

供应商、模型名称、地址和鉴权方式不得写入 Tutor Runtime。

### 5.2 Local Model Provider

调用本机模型服务。是否采用本地模型后续根据硬件、质量、延迟和维护成本决定，当前只保留接口边界。

### 5.3 Chrome Built-in AI Provider

Chrome 正在提供由浏览器管理的内置 AI API，但不同 API 的可用状态、硬件、语言和分发条件可能变化。它可以作为实验性 Provider，不应成为 MVP 唯一依赖。

参考：[Chrome Built-in AI](https://developer.chrome.com/docs/ai/get-started)

### 5.4 Chrome Extension Bridge Provider

如果某个 Chrome 扩展明确开放消息接口，网页或我们的桥接扩展可以通过 Chrome Extension Messaging 与其通信。

Chrome 官方要求扩展通过 `externally_connectable` 明确允许指定网页连接；扩展内部或扩展之间也可使用消息机制。普通网页不能假设任意已安装扩展都开放了模型调用能力。

参考：[Chrome Extension Message Passing](https://developer.chrome.com/docs/extensions/develop/concepts/messaging)、[externally_connectable](https://developer.chrome.com/docs/extensions/reference/manifest/externally-connectable)

因此：

- Ask Gemini、ChatGPT 等侧边栏插件只有在官方提供可调用接口时才能成为自动 Provider；
- 不采用 DOM 抓取、模拟点击或读取第三方侧边栏 UI 作为稳定集成方案；
- 如确有价值，可开发一个受控的 AI Tutor Chrome Bridge 扩展；
- Bridge 扩展负责浏览器权限和消息传递，不负责教学编排；
- 页面仍只调用统一 Model Provider 协议。

Chrome Side Panel API 可以承载我们自己的扩展 UI，但“能显示侧边栏”与“能调用第三方侧边栏中的模型”是两件不同的事。

参考：[Chrome Side Panel API](https://developer.chrome.com/docs/extensions/reference/api/sidePanel)

## 6. Provider 路由与降级

Provider 选择不能散落在业务代码中。AI Harness 应按照任务能力和配置路由：

1. 选择首选 Provider；
2. 检查能力与健康状态；
3. 执行并校验结果；
4. 超时或失败时切换备用 Provider；
5. 所有 Provider 都失败时返回可恢复状态，而不是继续伪造结果。

切换 Provider 后，Tutor Runtime 的会话状态、工具协议、学习证据和 UI 不应改变。

## 7. Tutor Tools

AI 可以建议动作，但动作由 Tutor Runtime 执行。首批概念工具包括：

- 获取当前课程片段和相邻字幕；
- 获取当前知识点与前置知识；
- 获取允许暴露的学习者状态；
- 请求暂停、回看或恢复播放；
- 提出问题或给出提示；
- 提交候选学习证据；
- 请求开始课后总结。

模型不能直接写数据库、任意改变播放器位置或更新长期知识状态。

## 8. Speech Runtime 的定位

语音不是 AI Harness 中一个普通附属功能，而是独立一级技术域。

原因：

- 课程内容主要从视频音轨进入系统；
- 学习者主要通过语音提问和回答；
- ASR 错误会同时污染课程理解、AI 回答和 Learner Model；
- TTS 错误通常只影响听感，ASR 错误可能改变教学事实。

因此，当前优先级为：

`课程 ASR / 学习者实时 ASR > AI 文本回答质量细节 > TTS 语气表现`

## 9. 两条 ASR 管线

### 9.1 Course Batch ASR

用于预处理视频课程，目标是质量优先，可以接受较长处理时间。

需要支持：

- 音频预处理和静音/片段检测；
- 较长上下文转写；
- 时间戳与视频对齐；
- 课程术语、专有名词、数字和符号词典；
- 基于讲义和课程大纲的术语纠错；
- 低置信片段标记；
- 人工修订入口；
- 原始结果、修订结果和修订来源的保留。

课程转写是一次性资产，允许采用更重的模型和人工复核。

### 9.2 Live Learner ASR

用于学习者实时提问和回答，目标是低延迟、可恢复和对真实说话方式鲁棒。

需要关注：

- 儿童及不同年龄语音；
- 含糊发音、停顿、自我修正和口语省略；
- 环境噪声与视频回声；
- 流式识别与端点检测；
- 数字、公式、英文单词和中英混说；
- 低置信时向用户确认；
- 允许快速重说或手动修改；
- 确认后的文本才能形成高权重学习证据。

实时 ASR 不能为了追求表面流畅而隐藏不确定性。

## 10. ASR Provider 与当前候选

ASR Provider 与 LLM Provider 分开管理。一个大模型供应商表现优秀，不代表其语音识别也必须被采用。

当前项目使用 Whisper medium 作为已有基线，实际中文课程识别效果未达到预期。

根据当前使用观察，豆包语音识别被记录为后续重点候选和优先评测对象，但尚不在架构文档中锁定供应商。本地模型、远程 API 和浏览器能力都应通过同一 Speech Provider 协议接入后再比较。

## 11. ASR 评测要求

后续选择 ASR 方案前，必须建立来自真实使用场景的小型评测集，至少包含：

- 当前课程中的代表性视频片段；
- 学习者真实提问和回答；
- 数字、数学术语、英文混说和容易混淆的短句；
- 安静环境和有视频回声的环境。

评测不能只看整体字错率，还应包括：

- 中文字符错误率；
- 关键知识词召回率；
- 数字、符号和专有名词准确率；
- 时间戳偏差；
- 实时首字延迟和最终结果延迟；
- 低置信错误能否被正确发现；
- 通过确认或重说恢复成功率；
- ASR 错误对最终教学判断造成的影响。

对教学来说，把“35”识别为“53”可能比普通文字错一个字严重得多，因此需要单独统计关键语义错误。

## 12. Transcript 的数据要求

课程和实时转写都不应只保存一段最终文本。建议保留：

- 原始音频引用；
- Provider 与模型标识；
- 分段起止时间；
- 原始文本；
- 修订文本；
- 置信信息或候选结果；
- 使用的术语表；
- 修订来源；
- 是否已被用户或人工确认。

进入 Course Package 和 Learning Evidence 的文本，应明确是原始识别、自动修订还是人工确认。

## 13. TTS 范围

第一版 TTS 只要求：

- 中文可理解；
- 可以中断；
- 与字幕同步展示；
- Provider 可替换；
- 失败时可以退回文字显示或浏览器朗读。

自然语调、角色音色和情感表现暂不作为 MVP 核心目标。

课中回答通过 Provider 与 AI Harness 的可取消文本流进入前端；流式文本仅供展示与朗读，完整结构校验后才能执行动作或持久化教学结果。已展示/朗读的部分内容另记为呈现事实；即使取消，已透露的提示也不能从作答独立性判断中抹去。浏览器朗读先缓冲短句，再以朗读位置事件驱动文字展示；不支持位置事件时近似同步，语音不可用时直接展示文字。重试、关闭及打断必须隔离旧流和旧音频。

## 14. 当前不做的决定

- 不决定最终 LLM 供应商；
- 不决定最终 ASR 供应商；
- 不决定 ASR 必须本地或远程；
- 不承诺可以自动调用任意第三方 Chrome 侧边栏插件；
- 不建设复杂多 Agent 系统；
- 不把原始 ASR 文本直接作为高可信学习证据。
