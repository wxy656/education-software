# 统一伴学产品框架与核心接口设计

> 状态：统一伴学架构基准（更新于 2026-12-05；Stage 1–3 骨架与核心闭环已完成并合入 `main`）。
>
> 适用范围：`ai-tutor/` 与共享包 `packages/` 的伴学演进。`practice-app/`（刷题与错题）当前保持独立演进，待后续建立分学科课程体系后再规划联动。

---

## 1. 产品定位与核心判断

### 1.1 一个「伴学」，三大输入源
原有的「视频课堂（`/`）」与「实时伴学（`/live.html`）」本质上是同一个产品——**一对一 AI 伴学（Companion）**，差异仅在于内容输入源与备课深度，不应分裂成“有脑子没眼睛”和“有眼睛没脑子”两套互不相通的应用。

### 1.2 核心护城河：对齐、教案导演与沉淀
主流实时多模态底座（豆包端到端实时音视频、Gemini Live API、OpenAI Realtime API 等）已经逐步原生提供低延迟全双工语音、低帧率视觉流、随时打断（Barge-in）、滑动窗口长会话压缩与主动说话能力。本产品不重复造“通用实时聊天机器人”，而是解决通用实时 AI 在教育场景下的三大短板：

1. **启动对齐（Alignment）**：自动装载学习者长期档案、教学策略（Tutor Profile）、场景约束与本次目标，消除每次开聊都要反复口述长规则的成本；
2. **有全局意识的教案导演（Director）**：在体系化学习场景下，提前结合视频、教案、讲义与习题集做预处理，让老师胸有成竹，在恰当节点推出**提前打磨好的高质量题目**，绝不指望 AI 临场瞎编严谨测验题；
3. **伴学收口与长期沉淀（Wrap-up）**：每次伴学结束自动形成家长可读的伴学小结，并经确定性规则沉淀可追溯的学习证据到 `Learner Model`，供下次启动对齐复用。

### 1.3 架构不变量（承接 `AGENTS.md`）
- 通用伴学框架不写死学科或年龄；差异由 `Course Profile`、`Learner Profile`、`Tutor Profile` 与场景预设配置驱动；
- 底层实时多模态模型与传统回合式 LLM 均属于可替换引擎，不绑定单一供应商；
- **模型负责自然表达与教学提议，确定性应用层（导演层）拥有播放控制、预设题目调度、持久化与最终 `Learner Model` 更新权**；
- 聊天转写是原始记录，不直接等于学习者知识状态。

---

## 2. 二维产品矩阵：备课深度 × 三大输入源

伴学场景由两个正交维度共同决定：

### 2.1 维度一：备课深度（`CompanionTeachingMode`）
- **`planned`（备课伴学 / 有计划体系教学）**
  - 挂载已预处理的 `CoursePackage`（课程结构、字幕、讲义、知识点、预设习题、判定要点、提示阶梯、精确/参考提问点）与 `SessionPlan`。
  - 老师具备全局教学意识：知道本课起承转合、知道前文铺垫与后文重点、在规划节点用预设好题检验理解。
- **`adhoc`（随心伴学 / 临时一起看）**
  - 无预处理教案，仅依赖「启动对齐包（孩子档案 + 场景预设 + 家长今日目标）」与实时音视频输入。
  - 重在自然陪看、随时答疑、启发思考与情绪陪伴，不强行编造严肃测验题。

### 2.2 维度二：三大输入源（`CompanionInputSourceKind`）

| 输入源 | 播放控制权 | 视觉输入 | 音频输入 | `planned`（备课伴学） | `adhoc`（随心伴学） |
|---|---|---|---|---|---|
| **`web_player`（网页播放器）** | **强控制**（自动暂停、精准回看、时间轴） | 直接对 `<video>` 零反光截帧 | 播放器音轨 + 麦克风 | **核心主力场景**：精确时间轴触发、黑板推预设好题、画面+字幕+教案融合 | 任意本地视频免预处理直接边看边聊 |
| **`screen_capture`（本地录屏 / 屏幕共享）** | **只读**（口头提醒暂停） | 屏幕/窗口共享帧流 | 可选系统声 + 麦克风 | *预留进阶*：看外部体系网课时挂载对应教案/题单，按进度软呼应 | 共享屏幕陪看网页课、学习软件、科普视频 |
| **`camera`（摄像头）** | **只读**（口头提醒暂停） | 摄像头帧流（支持定格拍清） | 麦克风 | *预留进阶*：拍电视体系课或配套教辅练习册，挂接对应教案/题单 | 拍电视网课/动画、拍绘本、拍作业本一起聊 |

> 开发策略：采用**先框架、后细节**。三大输入源与两种备课深度在统一入口和接口中一次设计到位；尚未打磨完成的组合通过 `readiness: 'ready' | 'experimental' | 'coming_soon'` 在界面明确标识，点入时给出清晰提示，真机实采与细节调优后置到对应阶段。

---

## 3. 总体架构：导演层 × 实时表达层

```mermaid
flowchart TB
    subgraph Prep["1. 启动对齐层（Alignment）"]
        Learner["Learner Model\n历史状态与卡点"]
        Tutor["Tutor Profile\n教学法与语气"]
        Preset["场景预设\n陪看课 / 陪做题 / 自由探索"]
        Course["可选：Course Package + Session Plan\n教案、讲义、预设好题、提问节点"]
        Goal["家长今日嘱咐（可选）"]
        AlignPack["CompanionAlignmentPack\n统一启动对齐包"]
        Learner --> AlignPack
        Tutor --> AlignPack
        Preset --> AlignPack
        Course --> AlignPack
        Goal --> AlignPack
    end

    subgraph Runtime["2. 统一伴学工作台（Companion Shell）"]
        Input["CompanionInputSource\nweb_player | screen_capture | camera"]
        Director["教案导演层（Director / 确定性控制）\n时间轴触发 · 播放控制 · 小黑板推题 · 证据规则"]
        Board["小黑板（Blackboard）\n预设好题卡 / 临时板书"]
        Engine["CompanionSessionEngine（可替换对话引擎）\nA: RealtimeMultimodalEngine（豆包/Gemini/OpenAI实时）\nB: StructuredHarnessEngine（现有 AI Harness + Memory）"]

        Input -->|画面帧 / 音频 / 进度| Director
        Input -->|画面帧 / 音频流| Engine
        AlignPack --> Director
        AlignPack --> Engine
        Director -->|播放控制（仅 web_player）| Input
        Director -->|推预设好题 / 板书| Board
        Director <-->|局部任务指令 / 结构化 Tool Call| Engine
    end

    subgraph WrapUp["3. 收口沉淀层（Wrap-up）"]
        Summary["本次伴学小结卡（家长可读）"]
        Evidence["Evidence Engine 规则校验"]
        Store["LocalDataStore（SQLite）"]
        Director --> Summary
        Engine -->|完整转写与观察| Summary
        Engine -->|候选证据| Evidence --> Store
        Summary --> Store
        Store -.->|下次自动装载| Learner
    end
```

### 双轨协同如何兼得「严谨教学」与「自然对话」
1. **平时伴学**：主画面沉浸展示，老师以实时自然语音（或低摩擦对话）陪看；孩子随时开口提问，引擎同时结合**当前画面 + 对齐包 + 本场记忆**作答。
2. **预设节点到达（`planned` 模式）**：导演层按精确时间轴（或教案节点）温和暂停播放器，将预处理好的**精品题目推上「小黑板」**，并向对话引擎下发一条局部指令（题目内容、判定要点、提示阶梯、不直接给答案）。
3. **题中连续对话**：孩子直接用自然语言回答、反问或表示卡壳，对话引擎自然承接、按提示阶梯引导并拉回原题——**前台彻底取消让孩子手选“讨论/回答原题”或反复点击确认框的工程态交互**；引擎通过结构化 Tool Call 向导演层汇报提示使用、作答结果与恢复建议，由导演层做确定性记录与证据校验。

---

## 4. 统一界面骨架与交互规范

合并 `/`、`/library.html`、`/live.html` 的割裂心智为一个统一的**伴学工作台**，包含三个核心视图：

### 4.1 视图一：启动对齐页（开始伴学）
家长/学习者 10 秒内完成启动（支持“按上次配置直接开始”）：
1. **选择输入源**：三张并列卡片——`课程视频（网页播放器）`、`共享屏幕`、`摄像头`（清晰标明 `可用 / 实验 / 完善中` 状态）。
2. **确认对齐背景（自动装配，免手写长 Prompt）**：
   - 若选择了已预处理课程 → 自动进入「备课伴学」，折叠展示教案摘要（重点数、预设好题数、自动带入的孩子历史薄弱点）；
   - 若选择未处理视频 / 录屏 / 摄像头 → 自动进入「随心伴学」，提供一键场景切换：`陪看网课`（少打扰、抓重点）、`陪做作业`（定格拍清、启发不报答案）、`自由探索`（多鼓励、多提问）。
3. **可选一句话嘱咐**：如“今天重点练进位，别让他数手指”。
4. **一键开始伴学**（网页播放器不再用全屏课前表格阻挡开课，改为进场后老师 10 秒自然语音开场）。

### 4.2 视图二：伴学主舞台（Live Stage）
- **主画面区（最大化）**：按输入源渲染播放器 / 共享屏幕预览 / 摄像头取景框（摄像头支持“定格清晰帧”）。
- **老师状态条（轻存在感）**：展示当前状态（`安静陪看中` / `在听你说` / `老师在讲` / `想插句话`），提供显式开关 **「主动开口：开 / 仅提问时答」** 与一键打断/静音、结束伴学。
- **小黑板浮层（Blackboard）**：
  - `planned` 模式到点自动浮现预处理好的题目卡（文字/算式/配图/选项），附极简保底操作：`给个提示`、`跳过继续看`；
  - `adhoc` 模式平时收起，老师讲解关键算式或圈注要点时可作为临时板书展开。
- **去工程化原则**：内部状态枚举（如 `pre_session`）、规则拒绝码、手动话题管理下拉框全部从儿童主界面移除，仅保留在折叠的「家长/调试抽屉」中。

### 4.3 视图三：伴学小结与历史档案页（Wrap-up）
每次点击「结束伴学」或视频播完，统一生成一张**伴学小结卡**：
- 本次来源与时长、关键讨论点与卡点摘要；
- 备课模式下展示预设好题完成与提示情况；
- 列出建议沉淀到 `Learner Model` 的学习证据或教学观察，供家长查看/确认；确认后自动进入下一次启动对齐。

---

## 5. 核心接口草案（冻结边界）

以下接口规划落于 `packages/contracts` 与 `packages/ai-core`，作为阶段 1 搭骨架的契约基准：

### 5.1 输入源协议（扩展现有 `MediaInputSource`）
```ts
export type CompanionInputSourceKind = "web_player" | "screen_capture" | "camera";
export type FeatureReadiness = "ready" | "experimental" | "coming_soon";

export interface InputSourceCapabilities {
  canControlPlayback: boolean;       // 仅 web_player 为 true
  hasTimeline: boolean;              // 是否提供精确播放时间戳
  visualMode: "none" | "snapshot" | "stream";
  hasSystemAudio: boolean;
  readiness: FeatureReadiness;
  readinessNote?: string;            // 界面展示的“完善中”说明
}

export interface CompanionInputSource {
  readonly kind: CompanionInputSourceKind;
  readonly capabilities: InputSourceCapabilities;
  start(): Promise<void>;
  stop(): void;
  captureFrame(): Promise<Blob | null>;
  getVideoStream(): MediaStream | null;
  getAudioStream(): MediaStream | null;
  /** 仅当 canControlPlayback 为 true 时提供 */
  playback?: {
    play(): Promise<void>;
    pause(): void;
    seek(positionMs: number): void;
    getCurrentTimeMs(): number;
    onTimeUpdate(listener: (positionMs: number) => void): () => void;
    onEnded(listener: () => void): () => void;
  };
}
```

### 5.2 启动对齐包协议（`CompanionAlignmentPack`）
```ts
export type CompanionTeachingMode = "planned" | "adhoc";
export type CompanionScenePreset = "watch_lesson" | "homework_coach" | "free_explore";

export interface CompanionAlignmentPack {
  schemaVersion: string;
  sessionId: string;
  mode: CompanionTeachingMode;
  inputKind: CompanionInputSourceKind;
  inputCapabilities: InputSourceCapabilities;
  scenePreset: CompanionScenePreset;
  proactiveSpeaking: "off" | "gentle" | "active";
  learnerBrief: {
    learnerId: string;
    profileSummary: string;
    weakConcepts: { conceptId: string; title: string; note: string }[];
    effectiveApproaches: string[];
  };
  tutorPolicy: {
    profileId: string;
    tone: string;
    pedagogyRules: string[];
    forbiddenActions: string[];      // 如：绝不直接给出习题最终答案
    hintLadder: string[];
  };
  /** 仅 mode === "planned" 时挂载，确保老师有全局教案与预设好题意识 */
  lessonContext?: {
    courseId: string;
    lessonId: string;
    title: string;
    objectives: string[];
    keyPointsSummary: string;
    preparedQuestionIds: string[];
  };
  parentNote?: string;               // 家长本次一句临时嘱咐
}
```

### 5.3 小黑板与导演指令协议（`DirectorDirective`）
```ts
export interface CompanionBlackboardCard {
  cardId: string;
  kind: "prepared_question" | "visual_note" | "summary_checkpoint";
  title?: string;
  body: string;
  options?: { id: string; label: string; text: string }[];
  imageUrl?: string;
  allowSkip: boolean;
  hintProgress?: { used: number; max: number };
}

export type DirectorDirective =
  | {
      kind: "present_prepared_question";
      questionId: string;
      card: CompanionBlackboardCard;
      assessmentCriteria: string;    // 仅给模型参考，不直接暴露给孩子
      hintLadder: string[];
    }
  | { kind: "request_prepared_hint"; questionId: string; level: number; strategy: string; fallbackText: string }
  | { kind: "update_lesson_position"; positionMs: number; conceptTitle?: string; recentSubtitle?: string }
  | { kind: "show_blackboard_note"; card: CompanionBlackboardCard }
  | { kind: "clear_blackboard" }
  | { kind: "set_proactive_mode"; mode: "off" | "gentle" | "active" };
```

### 5.4 统一伴学对话引擎协议（`CompanionSessionEngine`）
```ts
export type CompanionEngineKind = "realtime_multimodal" | "structured_harness";

export type EngineEvent =
  | { type: "status"; status: "idle" | "watching" | "listening" | "thinking" | "speaking" }
  | { type: "transcript"; role: "learner" | "tutor"; text: string; final: boolean; timestampMs: number }
  | { type: "tool_proposal"; name: "report_attempt" | "report_hint_used" | "propose_blackboard_note" | "suggest_resume"; payload: Record<string, unknown> }
  | { type: "error"; code: string; message: string; recoverable: boolean };

export interface CompanionWrapUpResult {
  sessionId: string;
  durationMs: number;
  summaryForParent: string;
  discussedTopics: string[];
  unresolvedQuestions: string[];
  proposedObservations: string[];
  candidateEvidenceIds: string[];
}

export interface CompanionSessionEngine {
  readonly kind: CompanionEngineKind;
  readonly readiness: FeatureReadiness;
  start(alignment: CompanionAlignmentPack): Promise<void>;
  sendDirective(directive: DirectorDirective): Promise<void>;
  pushVisualFrame(frame: Blob, contextNote?: string): Promise<void>;
  sendTextTurn(text: string): Promise<void>;
  interrupt(): void;
  onEvent(listener: (event: EngineEvent) => void): () => void;
  end(): Promise<CompanionWrapUpResult>;
}
```

---

## 6. 与现有代码资产的复用映射

本框架不推倒重写，而是收拢并激活已有模块：

| 现有资产 | 所在位置 | 在统一伴学框架中的角色 |
|---|---|---|
| 合同与伴学契约 | `packages/contracts/src/companion.ts` | 伴学对齐包、输入源能力、黑板卡、导演指令与引擎事件契约 |
| 媒体采集与视觉缓冲 | `packages/ai-core/src/browser-media-sources.ts`、`companion/visual-buffer.ts` | 统一三源 `CompanionInputSource`（含 `web_player` 截帧）与后台自动滚动多帧缓冲 |
| 对齐编译与指令渲染 | `packages/ai-core/src/companion/alignment.ts` | 将学习者档案、Tutor Profile、场景预设、可选教案与家长嘱咐编译为统一对齐包 |
| 实时多模态代理与引擎 | `ai-tutor/mvp/companion-realtime-proxy.ts`、`mvp/public/companion-realtime.js`、`companion-microphone.js` | 统一 `/api/companion/realtime` WebSocket 代理（OpenAI Realtime + 豆包多轮持久会话）与 `AudioWorklet` 前端引擎 |
| AI Harness 与多帧视觉兜底 | `packages/ai-core/src/ai-harness/`、`ai-tutor/mvp/live-companion.ts` | 常规多帧 + 字幕摘录问答及实时断线后的无缝降级底座 |
| 课程包、计划、状态机、记忆 | `ai-tutor/src/course-catalog/`、`session-planner/`、`tutor-runtime/`、`memory/` | 归入**启动对齐编译器**与**教案导演层（Director）** |
| 课程库与云端处理 | `ai-tutor/mvp/course-library/service.ts`、`src/course-processing/cloud-pipeline.ts` | 支持 mock 与真实云端预处理，发布后热刷新 `CourseCatalog` |
| 证据引擎与本地数据层 | `packages/learner-engine/`、`ai-tutor/src/local-data/`、`ai-tutor/mvp/companion-history.ts` | 承接长期 `Learner Model` 校验与独立伴学小结档案持久化 |
| 伴学工作台与历史页面 | `ai-tutor/mvp/public/companion.{html,css,js}` | 统一三段式工作台（启动对齐 → 主舞台与小黑板 → 伴学小结/档案）；旧 `/`、`/live.html`、`/library.html` 暂保留并挂载统一入口 |

---

## 7. 当前规划状态：共识、已完成、后续计划与否定项

### 7.1 重新达成的核心共识
1. **产品归一**：视频课堂与实时伴学是同一个产品——**统一「AI 伴学」**，由「两种备课深度（`planned` / `adhoc`）× 三大输入源（`web_player` / `screen_capture` / `camera`）」构成完整 2×3 矩阵。
2. **核心护城河定位**：自然全双工对话、持续视觉、随时打断与主动开口交由可替换的实时多模态底座（OpenAI Realtime / 豆包实时 / 未来 Gemini Live）；本产品的核心价值在于**启动对齐（免重复口述长规则与背景）+ 教案导演层（全局教学意识与打磨好的预设好题）+ 伴学收口沉淀**。
3. **推进节奏**：坚持**先框架、后细节**；真机采集与音频/反光调优后置，不阻塞统一骨架与核心链路验证。
4. **独立演进边界**：`practice-app`（刷题与错题）当前与伴学保持分离，待后续针对不同学科建立课程体系后再设计真正有教学价值的联动。
5. **工程风格约束**：信任 TypeScript 静态类型与内部模块边界，严禁内部过度防御与冗长运行时校验，保持代码精炼直白。

### 7.2 已完成部分（Stage 1–3，已合入 `main`）
- **Stage 1（统一骨架与核心契约）**
  - [x] `packages/contracts/src/companion.ts` 与 `packages/ai-core/src/companion/` 核心接口、场景预设与对齐编译器。
  - [x] 三源媒体适配（`createWebPlayerMediaSource`、`createScreenCaptureMediaSource`、`createCameraMediaSource` 及 `capabilities`）。
  - [x] `/api/companion/bootstrap`、`align`、`wrap-up` 与统一工作台 `/companion`（启动对齐页 → 主舞台与小黑板 → 伴学小结页），并在旧页面顶栏挂载入口。
- **Stage 2（去手动单帧、语音/TTS、真实课程处理与档案）**
  - [x] 后台自动滚动视觉缓冲（`createVisualContextBuffer`）与多帧 + 前后 30 秒字幕自动上下文，彻底移除“手动点按钮截一帧”的提问方式。
  - [x] `/companion` 接入自然语音提问（自动静音视频防回声，高置信直接发送、仅低置信确认）与远端 `/api/speak` 优先朗读（自动回退浏览器 TTS）。
  - [x] 独立 `companion-history.sqlite` 伴学小结持久化与家长「伴学档案」视图（`GET /api/companion/history`）。
  - [x] 课程库接入真实云端预处理（`cloud-pipeline.ts`）与 `CourseCatalog` 热刷新，发布后无需重启即可在「备课伴学」中选用。
- **Stage 3（原生实时多模态引擎与导演双轨协同）**
  - [x] 统一 `/api/companion/realtime` WebSocket 代理，支持 OpenAI Realtime（16kHz→24kHz 重采样、持续低帧率 `input_image` 画面流、对齐包与 4 项导演工具注入、三档主动开口、`server_vad` 与打断）与豆包 Seeduplex 多轮持久会话（动态对齐指令注入，不再单轮关闭）。
  - [x] 基于 `AudioWorklet` 的前端实时伴学引擎（`companion-realtime.js` / `companion-microphone.js`），支持持续音视频流、能量检测/手动即时打断，以及断线无缝回退至 Stage 2 多帧伴学。
  - [x] 导演层 × 实时引擎双轨协同：备课模式按时间轴暂停视频、亮出预设好题小黑板并同步通知实时老师引题或给一级提示，实时模型提议的板书与作答记录回传工作台与小结。
  - [x] 自动化与端到端验证：全仓构建、176 项 Node 测试、6 项 Python 测试与真实 Chromium 端到端冒烟验证均通过。

### 7.3 以后准备做、但当前暂未实施的部分（Planned / Deferred）
- **真机与真实云端模型实测调优**：iPad/桌面真机摄像头拍电视与作业本的清晰度、反光、支架摆位，蓝牙/外接麦克风与扬声器的回声消除与音频路由，以及真实 OpenAI Realtime / 豆包实时模型的延迟、音质与主动开口频次调优。
- **更多实时多模态底座适配**：按需将 Gemini Live API 等原生音视频流模型接入同一套 `/api/companion/realtime` 代理协议。
- **课中候选证据闭环与动态调课**：将小黑板预设好题的作答/提示与 `report_attempt` / `report_hint_used` 提议接通 `Evidence Engine` → 更新 `Learner Model` → 触发 `Session Planner` 的 `adjustPlan()`；完成真实 ASR 质量评测后再评估开放高权重语音证据闸门。
- **录屏 / 摄像头挂载教案（`screen_capture` / `camera` + `planned`）**：框架与接口已预留，后续补充外部网课/配套教辅的教案进度软跟踪与题单联动。
- **真实课程轻复核与旧入口收拢**：为云端预处理补充最小网页复核（修正关键数字/术语与确认精确提问点）；待 `/companion` 真机体验稳定后将其转正为默认首页并收拢旧 `/`、`/live.html` 入口。
- **分学科课程体系与刷题系统联动（远期）**：先针对不同学科建立课程体系，再将伴学沉淀的薄弱知识点与 `practice-app` 及错题体系做高质量真题联动。
- **课后题目准备与验证（预留）**：沿用 `PRODUCT_ARCHITECTURE.md` 第 17 节边界，继续延期，不阻塞当前主线。

### 7.4 明确否定 / 放弃的方向与功能点（Rejected / Non-Goals）
- **否定“手动点按钮截一帧再发问”作为伴学主交互**：不接受每次提问前手工截图的割裂体验；常规模式自动带滚动多帧与字幕，实时模式持续推低帧率画面流。
- **否定“指望 AI 实时临场编造严谨测验题”**：体系化教学必须基于视频、教案、讲义和习题集提前预处理好精品题目与判定要点，由导演层按进度推送到小黑板；随心伴学只做自然答疑与启发，不强行临场编题。
- **否定“把视频课堂和实时伴学拆成两套独立产品维护”**：不再并行演进两套割裂的前端状态和对话服务，全部收拢到统一伴学架构。
- **否定“在建立分学科课程体系前强行耦合伴学与刷题系统”**：不用机械模板题（如“学习目标匹配题”）或手动搬运 JSON 拼凑伪联动；当前让 `practice-app` 独立稳定运行。
- **否定“把后台状态机与防御控件暴露给前台学习者”**：儿童/学习者主界面不出现 `pre_session` 等内部阶段文案、手动切换“讨论/回答原题”下拉框、手动点击规则确认或工程拒绝码。
- **否定“内部代码过度防御与冗长运行时校验”**：禁止在受 TypeScript 约束的内部函数里层层写 `typeof` / `asRecord` / `Array.isArray` 判空套娃，不为纯内部契约堆砌重型运行时 schema 校验器。
