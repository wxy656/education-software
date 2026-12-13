import type {
  GraphSeries, LearnerSnapshot, ParentDiagnosisCard, PlanValidationResult, StageInterventionRecord, WeeklyDeliveryBundle,
} from "@education-software/contracts";

const skills: Record<string, string> = {
  listening_comprehension: "听力理解", decoding_reading: "认读", oral_expression: "口语表达", written_spelling: "书面拼写",
};

export function buildParentQuickReview({ delivery, validation, snapshot, seriesList, diagnosisCards = [], interventions = [] }: {
  delivery: WeeklyDeliveryBundle; validation: PlanValidationResult; snapshot: LearnerSnapshot; seriesList: GraphSeries[];
  diagnosisCards?: ParentDiagnosisCard[]; interventions?: StageInterventionRecord[];
}) {
  const ledger = delivery.unitCoverage;
  const checklist = seriesList.flatMap(series => {
    const slots = delivery.plan.slots.filter(s => s.seriesId === series.seriesId && (s.taskTier ?? "primary") === "primary");
    if (!slots.length) return [];
    const titles = slots.filter(s => s.activityKind === "read" || s.activityKind === "teach").flatMap(s => {
      const title = delivery.lessonBriefs.find(b => b.slotId === s.slotId)?.title;
      return title && title !== s.atomId && title !== s.workId ? [title] : [];
    });
    const stage = ledger && slots.some(s => s.workId === ledger.workId) ? ledger.stageProgressLabel : "";
    return [[series.title, stage, ...titles, "共 " + slots.length + " 项"].filter(Boolean).join(" · ")];
  });
  const coverage = ledger?.cells.map(c => [
    c.displayText === c.conceptId ? "单元重点" : c.displayText, skills[c.skillDimension] ?? "综合能力",
    c.aspect === "meaning" ? "词义" : c.aspect === "decoding" ? "拼读" : "",
    { verified: "已过关", scheduled_for_check: "已安排验证", taught: "已教学，待验证" }[c.status], c.relatedBridgeHint,
  ].filter(Boolean).join(" ")) ?? [];
  const gaps = snapshot.misconceptions.filter(m => !m.resolvedAt && m.status !== "resolved").slice(0, 3).map(m => {
    const action = interventions.find(i => i.misconceptionId === m.misconceptionId);
    return [m.patternSummary, action?.newApproach ?? action?.nextLessonNote].filter(Boolean).join(" · ");
  });
  const pending = diagnosisCards.filter(c => c.status === "pending").map(c => [skills[c.weakSkillAspect],
    c.summary, ...c.suggestedParentActions].filter(Boolean).join(" · "));
  const warnings = validation.issues.filter(i => i.severity === "coverage_warning").length;
  return {
    stageChecklist: { title: "本阶段学习清单", lines: checklist },
    unitCoverage: { title: "单元掌握进度", summary: ledger?.summary, lines: coverage },
    remediationAndDiagnosis: { title: "重点补弱与家长协助", lines: [...gaps, ...pending] },
    validationSummary: { title: "确认与微调", lines: [
      validation.valid ? "可以确认学习包" : "请先处理 " + (validation.issues.length - warnings) + " 项安排冲突",
      "有 " + warnings + " 项覆盖提醒。可输入“准备单测”或“专项补弱”调整安排。",
    ] },
  };
}
