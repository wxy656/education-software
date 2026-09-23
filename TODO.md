# Development TODO

本清单供后续 LLM 和开发者按阶段实施。任务按依赖顺序排列；除非前一阶段的验收条件满足，否则不要提前扩展平台功能。

## 当前已有基础

- [x] 单节课程 PDF OCR 与视频转写流程。
- [x] 课程上下文、字幕、讲义和知识点 JSON 产物。
- [x] 基于 Video.js 的本地播放器。
- [x] 固定知识点暂停、文字提问、演示回答、语音输入和朗读原型。
- [ ] 通用产品数据协议、学习者模型和完整学习闭环。

## Phase 0：固定架构边界

### 0.1 核心对象协议

- [x] 定义 Course Package 的稳定协议和 schema 版本。
- [x] 定义稳定的 course、lesson、concept 和 media segment 标识规则。
- [x] 定义 Learner Model、Concept State、Learning Event 和 Learning Evidence。
- [x] 定义 Tutor Profile 和 Session Plan。
- [x] 定义 Provider Capability、AI Call Trace 和 ASR Transcript。
- [x] 为每个协议准备一个小学数学示例和一个差异课程示例。

验收条件：不引用具体 UI 或模型供应商，也能完整描述一次学习会话的数据输入、事件、结果和状态变化。

实现位置：`src/contracts/`、`contracts/schemas/v1/` 和 `contracts/examples/`。两套合成 Session 示例及证据链校验已通过自动测试。

### 0.2 模块边界

- [x] 明确 Course Understanding、Learner Model、Session Planner、Tutor Runtime、Evidence Engine、AI Harness 和 Speech Runtime 的输入输出。
- [x] 禁止通用模块依赖“小学”“儿童”“数学”等领域常量。
- [x] 将小学低年级数学行为定义为 Tutor Profile，而不是全局提示词。

验收条件：新增成人或大学课程时，不需要修改通用状态机的基本阶段。

实现位置：`src/modules/` 和 `profiles/tutors/`。模块依赖、模型/语音隔离、领域常量及跨课程 Session 阶段已由自动测试约束。

## Phase 1：本地数据与可恢复会话

### 1.1 本地数据层

- [x] 引入 SQLite 和可重复执行的数据迁移机制。
- [x] 保存固定本地 learner。
- [x] 保存 Course Package 索引、Tutor Profile、Session Plan、Learning Event、Learning Evidence 和当前进度。
- [x] 视频、音频、讲义和图片继续保存在文件系统，数据库保存稳定引用。
- [x] 提供本地数据备份与恢复方式。

验收条件：关闭程序后重新打开，课程进度、Session 状态和 Learner Model 均可恢复。

实现位置：`src/local-data/` 和 `scripts/local-data.ts`。迁移重放、跨对象引用、revision 冲突、进程重启及备份恢复已由纯合成数据自动验收。

### 1.2 Course Package 整理

- [x] 使用 `.env` 去除服务端单课目录硬编码，并配置外部课程数据路径。
- [x] 从课程索引选择和加载 Course Package。
- [x] 将当前知识点数据迁移到新协议。
- [x] 保留原始转写和课程材料来源引用。

验收条件：新增第二个课程目录后，无需修改服务端代码即可加载。

实现位置：`course_package.py`、`contracts/course-catalog.schema.json`、`src/course-catalog/` 和 MVP 课程选择适配。双合成课程、稳定 ID、原始转写保留、索引切换和服务端加载已由自动测试验收。

## Phase 2：AI Harness 与可替换 Provider

### 2.1 AI Harness

- [x] 将上下文组装、教学任务、工具定义和模型请求拆开。
- [x] 定义课前备课、课中答疑、生成练习、证据判断和课后总结等任务类型。
- [x] 实现结构化输出校验、超时、取消、重试和失败状态。
- [x] 记录 Provider、模型、任务、延迟、结果状态和降级过程。
- [x] 禁止模型直接写 Learner Model 或直接控制播放器。

验收条件：相同 Tutor Runtime 可以在不修改业务代码的情况下切换两个 Model Provider。

实现位置：`src/ai-harness/`。五类任务、分层上下文、提议式 Tutor Tools、能力路由、输出校验、重试/超时/取消/降级和 AI Call Trace 已实现；两个合成 Provider 在不修改调用方的情况下完成切换与故障降级验收。

### 2.2 首批 Model Provider

- [x] 保留 Demo Provider，供无模型时测试完整流程。
- [x] 实现通用 Remote API Provider。
- [x] 为本地模型 Provider 保留接口和能力声明。
- [x] 为 Chrome Built-in AI Provider 做可用性探测，不作为唯一依赖。
- [x] 完成 Chrome Extension Bridge 技术验证：网页、受控扩展和 AI Harness 之间可双向传递一个结构化请求。
- [x] 明确记录第三方侧边栏插件只有开放接口后才能接入，不使用 UI 自动化作为正式 Provider。

验收条件：Provider 不可用时能自动选择备用方案，并向 Tutor Runtime 返回明确的可恢复状态。

实现位置：`src/model-providers/` 和 `experiments/ai-tutor-bridge-extension/`。Demo、Remote API、本地 transport、Chrome Prompt API 探测及版本化 Extension Bridge 已实现；无凭据、鉴权失败、限流、服务故障、浏览器能力缺失、错误 origin/协议/响应均由合成测试验证降级或明确失败。

## Phase 3：Speech Runtime 与 ASR 质量

### 3.1 ASR 评测基础

基础开发项（进入后续 Speech Runtime 模块前必须完成）：

- [x] 定义版本化、供应商无关的评测集与 Provider 结果格式。
- [x] 统一记录字符错误率、关键词召回、关键数字准确率、时间戳偏差、延迟、低置信发现率和恢复率。
- [x] 使用同一组合成数据重复比较 Whisper medium 与豆包候选结果，并定位关键语义错误。
- [x] 提供仓库外数据模板、命令行入口和真实音频/报告的 Git 隔离。

可选/延期质量项（当前工具、依赖或真实数据不具备时不阻塞 3.2—3.4）：

- [ ] 从现有课程选择代表性视频片段建立真实评测集。
- [ ] 采集少量真实学习者提问和回答，覆盖数字、数学术语、短句、停顿和视频回声。
- [ ] 保存人工确认的标准文本。
- [ ] 评测当前 Whisper medium 真实基线。
- [ ] 将豆包 ASR 作为优先候选纳入同一批真实评测，不预设最终结论。

基础开发验收条件：同一批合成数据可以重复比较不同 ASR Provider，指标与样本顺序稳定，并能单独定位关键词和“35/53”类关键数字错误。此条件已满足，可以继续 Phase 3.2。

真实质量验收条件：在最终选择 ASR Provider、宣称真实场景质量达标或允许 ASR 结果形成高权重学习证据前，必须完成上述延期项，并使用同一批人工确认数据比较候选。延期不等于取消，也不能用合成结果替代真实质量结论。

实现位置：`src/asr-evaluation/`、`scripts/asr-eval.ts` 和 `scripts/asr-eval-whisper.py`。版本化评测集、统一 Provider/导入边界、完整指标和合成可重复验收已完成；真实数据与实际 Provider 报告保存在仓库外，按质量门槛延期。

### 3.2 Course Batch ASR

- [x] 将课程视频转写抽象为 Batch ASR Provider。
- [x] 支持音频预处理、分段、时间戳对齐和低置信标记。
- [x] 支持课程术语表、讲义辅助纠错和数字/符号规范化。
- [x] 保存原始转写、自动修订和人工修订的关系。
- [x] 提供轻量人工复核入口或可编辑产物。

验收条件：课程关键知识词和数字错误可以被发现并修正，不覆盖原始结果。

实现位置：`batch_asr.py`、`process_course.py`、`course_package.py` 和 ASR Transcript 合同。课程处理器通过可替换 Batch ASR Provider 生成中立转写、低置信复核、可追溯自动/人工修订及旧播放器兼容投影；合成 Provider、FFmpeg 参数、时间轴错误、关键术语/数字修订、人工复核幂等和 Course Package 双绑定均已自动验收。

### 3.3 Live Learner ASR

- [x] 将实时语音识别抽象为 Streaming ASR Provider。
- [x] 支持开始、停止、取消、端点检测和中间结果。
- [x] 处理视频回声或至少在交互时自动降低/暂停视频音量。
- [x] 低置信或关键数字不确定时显示确认步骤。
- [x] 支持一键重说和文本修正。
- [x] 只有确认后的内容才能形成高权重学习证据。

验收条件：错误识别不会在无提示情况下直接改变教学判断或 Learner Model。

实现位置：`src/live-asr/`、`mvp/live-asr-provider.mjs` 和 `mvp/public/live-asr.js`。确定性 Runtime 管理流式事件、停止/取消/重说、候选确认和可追溯修正；MVP 的远端适配器支持豆包双向流式 PCM 输入和中间结果，兼容保留 buffered 与浏览器识别降级路径。所有候选确认前均不可形成高权重证据；由于 Phase 3.1 真实质量项仍延期，独立质量闸门默认关闭，确认后也不会绕过该门槛。

### 3.4 TTS

- [x] 抽象 TTS Provider。
- [x] 支持播放、取消和失败回退。
- [x] AI 语音播放时同步展示文字。
- [x] 暂不优化角色音色和情感表现。

验收条件：任何 TTS 故障都不阻断文字学习流程。

实现位置：`src/tts/`、`mvp/tts-provider.mjs` 和 `mvp/public/tts.js`。确定性 Runtime 管理 Provider 顺序、合成/播放状态、取消、抢占、迟到结果隔离和临时音频释放；MVP 先展示 AI 文字，再按远端 TTS、浏览器 SpeechSynthesis、仅文字顺序降级。全部语音路径失败仍返回可用文字，不进入角色音色或情感优化。

## Phase 4：课前—课中—课后闭环

### 4.1 Session Planner

- [x] 根据 Course Package、Learner Model 和 Tutor Profile 生成 Session Plan。
- [x] 区分课程通用底稿与每次学习的个性化计划。
- [x] 记录计划生成时使用的学习者状态和课程范围。
- [x] 支持课中根据新证据调整计划并保留调整记录。

验收条件：同一课程在不同 Learner Model 状态下生成不同但可解释的计划。

实现位置：`src/session-planner/`。确定性 Planner 先从 Course Package 生成无 learner/Profile 数据的课程底稿，再按 learner concept state 和 Tutor Profile 生成个性化目标、前置检查、重点片段、介入与课后验证；只有同 Session 且事件链完整的已接受 Evidence 可追加幂等调整。同课不同 learner revision、前置状态、错误证据、取消与 SQLite 调整恢复已由合成测试验收。

### 4.2 课前阶段

- [x] 支持后台备课。
- [x] 决定第一版是否显示学习者可见的热身诊断。
- [x] 若显示热身，限制题量并允许直接开始视频。
- [x] 将热身结果写入本次 Session，不立即过度更新长期状态。

验收条件：进入视频前已有明确的重点、介入条件和课后验证目标。

实现位置：`src/pre-session/`、`mvp/pre-session-service.mjs` 和 `mvp/public/pre-session.js`。Coordinator 先生成确定性 Session Plan，再通过 AI Harness 做可选背景补充；Provider 失败时保留确定性结果。第一版仅在计划包含前置检查时显示最多两道可跳过热身，回答、跳过和开课均作为本次 Session 事件写入 SQLite，不生成 Learning Evidence，也不更新 Learner Model。

### 4.3 课中阶段

- [x] 实现明确状态机：播放、倾听、主动提问、AI 介入、练习、回看、恢复。
- [x] 支持学习者随时语音或文字提问。
- [x] AI 主动介入必须依据 Session Plan 或实时证据。
- [x] 记录提示次数、回看、答题过程和 ASR 修正。
- [x] 支持页面刷新后恢复当前状态。

验收条件：AI 介入后可以明确返回播放流程，且不会重复触发同一未完成互动。

实现位置：`src/tutor-runtime/`、`mvp/in-session-service.mjs` 和 `mvp/public/in-session.js`。确定性 Runtime 独占课中 phase、interaction 与播放器 effect；课中服务通过 AI Harness 处理提问和练习，并将计划介入、确认语音、提示、回答、回看与恢复写为 SQLite Session 事件。页面或服务重启可恢复活动 Session，重复请求和迟到响应不会重复触发未完成互动；本阶段不创建 Learning Evidence 或更新 Learner Model。

### 4.4 课后阶段

- [x] 根据计划目标进行少量验证。
- [x] 生成学习者可读总结。
- [x] 生成结构化 Learning Evidence。
- [x] 通过 Evidence Engine 更新 Learner Model。
- [x] 生成下次复习建议。

验收条件：每次知识状态变化都能追溯到问题、回答、提示和判断依据。

实现位置：`src/evidence-engine/`、`src/post-session/`、`mvp/post-session-service.mjs` 和 `mvp/public/post-session.js`。课后服务按计划验证目标执行少量验证题：AI Harness 只能提议候选 Learning Evidence，确定性 Evidence Engine 按规则校验引用事件链、提示次数与独立性一致性和 Profile 允许的证据类型后才采纳或拒绝；只有已采纳 Evidence 才驱动 Learner Model 更新和复习建议，AI 失败时进入可恢复状态并输出确定性兜底总结。每次知识状态变化都可通过 SQLite 追溯到题目展示、提示、回答、AI 调用与规则判定；证据链追溯、拒绝/失败时不更新模型和重启恢复已由合成测试验收。

## Phase 5：通用性验证

- [x] 选择一个与小学数学差异明显的课程。
- [x] 创建对应 Course Profile 和 Tutor Profile。
- [x] 运行完整课前—课中—课后流程。
- [x] 记录为了接入第二类课程所需修改的通用模块。
- [x] 将领域差异迁回 Profile 或扩展协议，避免继续积累硬编码。

验收条件：第二类课程主要通过配置、课程数据和策略扩展完成接入，而不是复制一套应用。

实现位置：第二门课程为**成人职场英语**（`en-US`、成人学习者、`spoken-english`/`workplace-communication`），在学科（语言 vs 数学）、学习者（成人 vs 儿童）、语言（en vs zh）三个轴上都与小学数学明显不同。接入产物只有三件：

- `profiles/tutors/adult-workplace-english.v1.json` —— 第二类课程的 Tutor Profile（教学语气、方法、提示阶梯、介入与掌握策略全部走 Profile 配置）；
- `tests/fixtures/generality/workplace-english.course-package.v1.json` —— 第二类课程的 Course Package，其 `course.profile` 即 Course Profile（`subject`/`level`/`primaryLanguage`/`tags`），含一个主概念与一个前置概念（顺带覆盖课前热身/前置检查路径），全部使用逻辑引用与合成 `contentHash`；
- `tests/generality/phase5-generality.test.mjs` —— 通用性 E2E，在同一个 store / 同一个 Session 上串起真实的服务与模块，跑完整「课前 `prepare`→热身作答→`start` → 课中 `restore`→`ask`→`practice`→`respond`→`resume` → 课后 `restore`→`start`→验证→证据判定→`finish`」流程，并覆盖两个场景：(a) 合成可采纳掌握证据 → 英文概念 `unknown→mastered`、证据被确定性规则采纳且可追溯到事件链、Learner Model 修订、Session 完成、生成英文总结；(b) 纯 `DemoModelProvider` 路径（无密钥演示模式）→ 流程完整走完、`inconclusive` 证据被确定性规则拒绝、Learner Model 诚实不更新、仍生成英文总结。

为接入第二类课程而**修改的通用模块只有一处**：`src/post-session/coordinator.ts` 的确定性兜底总结原本写死中文标签与句式，对 `en-US` 课程会输出中文总结，属于通用模块里的语言假设。修复方式是按课程语言选择 locale（`src/post-session/types.ts` 的 `ComposeSessionFactsRequest` 增加可选 `language` 字段；coordinator 内 `zh`（默认，输出与现状逐字节一致）与 `en` 两套 locale 表 + `resolveSummaryLocale`；`mvp/post-session-service.mjs` 把 `course.profile.primaryLanguage` 传入）。将来新增语言 = 加一张 locale 表，不动状态机与模块边界。**其余通用模块——Session Planner、Tutor Runtime、AI Harness、Model Providers（`DemoModelProvider`）、Evidence Engine、local-data 层与三个 MVP 服务——均未改动。**

结论：第二类课程通过「课程数据 + Tutor Profile + 一处语言策略扩展（locale 选择）」接入，复用了同一套服务、模块、Runtime、AI Harness、Provider、Evidence Engine 与本地数据层，没有复制任何应用代码，验收达成。既有小学数学课程 `primaryLanguage: zh-CN` 仍走 `zh` locale，其中文总结逐字节断言保持不变。

## Phase 6：质量与开发保障

- [ ] 为状态机建立可重放的场景测试。
- [ ] 为 AI Harness 建立固定输入和结构化输出测试。
- [ ] 为 Learner Model 更新建立规则测试和审计记录。
- [ ] 为 Provider 故障、超时、断网和页面刷新建立恢复测试。
- [ ] 提供本地诊断页，查看当前 Session、Learner Model、Provider 状态和最近事件。
- [ ] 将 ASR 评测加入可重复执行的验证流程。

验收条件：主要教学流程和知识状态更新可以在不播放真实视频的情况下重放验证。

## 暂不进入 TODO 的事项

- 多账号、多儿童、机构、班级和权限系统。
- 课程商城、课程质量评分和内容审核后台。
- 多租户、微服务和独立消息队列。
- 大规模云部署和付费系统。
- 大量年龄/学科模板。
- 高级 TTS 音色、情绪和数字人表现。
