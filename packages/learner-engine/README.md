# 模块：Evidence Engine（确定性证据引擎）

`DeterministicEvidenceEngine` 负责学习证据从
「AI 提议」走到「Learner Model 更新」之间唯一可信的确定性环节。

## 职责边界

- AI Harness 只能产生 `status: "candidate"` 的候选证据；
- 本引擎用固定规则判定候选证据是否可信（`accepted` / `rejected`），判定结果写入
  `resolution.decidedBy: "deterministic_rule"`；
- 只有 `accepted` 证据才能进入 `buildLearnerRevision`，由应用层调用
  `LocalDataStore.applyLearnerRevision` 落库；
- 引擎本身不读写数据库、不产生副作用，同一输入必然得到同一输出。

## evaluate：候选证据校验规则（按失败顺序）

1. `source-events-incomplete-v1`：候选引用的每个事件都必须真实存在于本次 Session、属于同一学习者，
   且事件 `conceptIds` 覆盖证据的 `conceptId`；
2. `evidence-type-not-accepted-v1`：证据类型必须被 Tutor Profile 的
   `masteryPolicy.acceptedEvidenceTypes` 接受（同时要求候选来自 `ai_harness`、状态为 `candidate`、
   属于当前学习者）；
3. `evidence-chain-unsupported-v1`：当前版本只评估 `assessment_result` 与 `observed_explanation`；
4. `judgment-inconclusive-v1`：`inconclusive` 判定不能改变知识状态；
5. `assessment-chain-incomplete-v1`：评估类证据必须包含同一 `assessmentId` 的
   `assessment.presented` 与更晚的 `learner.response`；
6. `explanation-source-incomplete-v1`：解释类证据必须在引用事件里包含学习者自己的话
   （`learner.question` 或 `learner.response`）；
7. `independence-inconsistent-v1`：提示次数与 `independence` 必须一致——有提示记录就不能声称
   `independent`，没有提示就不能声称 `after_hint` / `after_explanation`；解释类证据不允许
   `not_observable`；
8. 以上全部通过 → `accept-traceable-evidence-v1` 采纳。

每次判定（无论采纳或拒绝）都会产出带 `resolution` 的证据对象，应用层负责将其落库，
保证「拒绝」同样可审计。

## buildLearnerRevision：知识状态迁移策略

按概念分组处理本次被采纳的证据（按 `createdAt` / `evidenceId` 排序，保证确定性）：

- **掌握判定**：`supports_mastery` + `independent` + `confidence ≥ masteryConfidenceThreshold`
  （默认 0.8）计为一次独立成功；次数达到 `masteryPolicy.minimumIndependentSuccesses` 且满足迁移
  要求（`requireTransferTask` 时，独立成功须来自至少两个不同的 `assessmentId`）才置为 `mastered`；
- **误解优先**：只要存在 `shows_misconception` 证据，状态即置为 `unstable`（置信度 0.3），
  并把该证据的 `rationale` 追加进 `observedMisconceptions`；
- **回退**：原先 `mastered` 的概念出现 `shows_partial_understanding` 证据时降为 `review_due`；
- **其余**一律 `learning`（置信度 0.5）；
- 状态变化会写入 `lastTransition`（from/to/changedAt/驱动证据），`reviewDueAt` 仅在
  `mastered`（首次为 now + `reviewIntervalMs`，默认 7 天）与 `review_due` 时保留；
- 没有新采纳证据的概念状态原样保留；证据历史只追加不删除；`profile` 不变；
- 若没有任何可迁移的概念（例如证据全部属于状态未变化的概念），返回克隆的原始模型，
  应用层应据此跳过 `applyLearnerRevision`。

## buildReviewSuggestions：复习建议

对学习者模型中的概念状态按 稳定性 排序输出（unstable → review_due → learning → mastered →
unknown），给出确定性理由：

| 状态 | 理由 |
| --- | --- |
| unstable | `misconception_observed` |
| review_due | `review_overdue` |
| learning | `partial_understanding` |
| mastered 且 `reviewDueAt ≤ now` | `review_overdue` |
| mastered 且未到期 | `mastery_review_scheduled` |
| unknown | `not_assessed` |

v1 不在时间到期时自动翻转概念状态（那属于跨次课时的复习调度，见 TODO Phase 5）；
到期只体现在建议输出里，避免「没有新证据却修改状态」破坏可追溯性。

## 可追溯性

- 每个状态迁移的 `lastTransition.evidenceIds` 指向被采纳证据；
- 每条证据的 `eventIds` 指向原始事件（提问、回答、提示、判定）；
- 每条证据的 `resolution` 记录规则 ID 与理由。

三者构成完整证据链，满足 TODO Phase 4.4 的验收条件。

刷题应用通过 `@education-software/learner-engine/grading` 复用选择题判分。`practiceAttemptToLearningEvidence` 将作答结果及调用方提供的来源事件 ID 转为候选证据，供 Stage 5 接入。现有证据引擎的采纳规则继续处理 AI 提议的证据。
