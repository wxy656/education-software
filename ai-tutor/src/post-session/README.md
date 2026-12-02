# 模块：Post-Session Coordinator（课后编排）

`PostSessionCoordinator` 是课后阶段（Phase 4.4）的纯函数编排层，与 `src/pre-session` 的协调器同构：
只产出「要做什么」的结构化结果（验证项选择、Learning Event、事实摘要），
不触碰数据库、不直接调用 AI，也不包含 Tutor Runtime 状态机——
状态推进、持久化与 AI 调用全部由 `mvp/post-session-service.ts` 调用相应模块完成。

## 职责

- **selectVerificationItems**：从 Session Plan 的 `assessmentPlan` 里按学习目标优先级
  （high → medium → low）选出少量（默认 3，最多 5）课后验证项；
- **verificationResults**：从课后事件流还原每个验证项的状态（pending / answered / skipped）、
  提示次数与证据判定结果（judgment / decision / ruleId / evidenceId）；
- **事件构造器**：`assessment.presented`、`hint.given`、`learner.response`（含跳过）、
  `ai.call_completed`、`assessment.graded`、`session.completed`，
  全部经 `validateContract("learningEvent", …)` 校验后返回，
  事件 `payload.phase` 固定为 `post_session`，并带 `eligibleForLearnerModelUpdate: false`——
  原始事件永不直接更新学习者模型；
- **composeSessionFacts**：把验证结果、状态变化与复习建议渲染为确定性中文事实摘要，
  既作为 `session_summary` AI 调用的 `userInput`，也是 AI 不可用时的兜底总结文本。

## 边界约束

与 pre-session 协调器相同：不得出现学科/学段常量（小学、儿童、孩子、数学），
不得引用 `player.play`、`applyLearnerRevision`、`saveLearningEvidence`
（见 `tests/architecture/module-boundaries.test.ts`）。
