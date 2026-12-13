import type {
  CrossSubtypeLemmaLink, GraphConcept, GraphWorkDetail, LearnerSnapshot, NeutralAssessmentItem, OfflineTaskCard, UnitCoverageCell, UnitCoverageLedger,
} from "@education-software/contracts";
import { isVerificationFormAllowed } from "@education-software/learner-engine";

type Mastery = LearnerSnapshot["mastery"][number];

export function gateConceptByPurpose({ concept, mastery, purpose, reviewDueBy }: {
  concept?: Pick<GraphConcept, "lexicalFeature">;
  mastery?: Pick<Mastery, "status" | "repetition">;
  purpose: "teach" | "verify" | "review" | "scaffold";
  reviewDueBy?: string;
}) {
  const mastered = mastery?.status === "mastered";
  if (purpose === "scaffold") return { allow: true, priorityBoost: mastered ? 2 : 0 };
  if (purpose !== "review") return { allow: true, priorityBoost: 0 };
  const next = mastery?.repetition.nextReviewAt;
  const due = next && reviewDueBy && Date.parse(next) <= Date.parse(reviewDueBy);
  const allow = concept?.lexicalFeature !== "function_word" && (!mastered || !!due);
  return { allow, priorityBoost: allow && (due || mastery?.status === "review_due") ? 1 : 0 };
}

export function computeUnitCoverageLedger({
  workDetail: { work, appearances }, snapshot, assessmentItems, offlineTaskCards, stageProgressLabel, labels, bridges = [],
}: {
  workDetail: GraphWorkDetail;
  snapshot: LearnerSnapshot;
  assessmentItems: NeutralAssessmentItem[];
  offlineTaskCards: OfflineTaskCard[];
  stageProgressLabel?: string;
  labels?: ReadonlyMap<string, string>;
  bridges?: readonly CrossSubtypeLemmaLink[];
}): UnitCoverageLedger {
  const skills = work.skillDimensionIds.length ? work.skillDimensionIds :
    ["listening_comprehension", "decoding_reading", "oral_expression", "written_spelling"];
  const syllabus = appearances.filter(a => a.pedagogicalRole === "systematic_teach");
  const checks = [...assessmentItems, ...offlineTaskCards].filter(item => item.taskTier !== "reserve");
  const mastered = new Set(snapshot.mastery.filter(m => m.status === "mastered").map(m => m.conceptId));
  const related = new Set<string>();
  for (const { sightWordConceptId, lexemeConceptId } of bridges) {
    if (mastered.has(sightWordConceptId)) related.add(lexemeConceptId);
    if (mastered.has(lexemeConceptId)) related.add(sightWordConceptId);
  }
  const cells: UnitCoverageCell[] = [];
  for (const conceptId of new Set(syllabus.map(a => a.conceptId))) {
    const entries = syllabus.filter(a => a.conceptId === conceptId);
    const displayText = labels?.get(conceptId) ?? entries.find(a => a.surfaceForm)?.surfaceForm ?? conceptId;
    for (const skillDimension of skills) {
      const state = snapshot.mastery.find(m => m.conceptId === conceptId && m.skillDimension === skillDimension);
      const split = skillDimension === "decoding_reading" && (state?.aspectStates ||
        entries.some(a => a.targetSkills?.some(skill => ["decoding", "meaning"].includes(skill))));
      for (const aspect of split ? ["decoding", "meaning"] : [undefined]) {
        const verified = state?.status === "mastered" && (!aspect || state.aspectStates?.[aspect]?.status === "mastered");
        const scheduled = checks.some(item => item.skillDimension === skillDimension && item.conceptIds.includes(conceptId) &&
          item.interactionFormId && (!aspect || ("verificationAspect" in item && item.verificationAspect === aspect)) &&
          isVerificationFormAllowed(skillDimension, item.interactionFormId, aspect ?? ("verificationAspect" in item ? item.verificationAspect : undefined)));
        cells.push({ conceptId, displayText, skillDimension, ...(aspect && { aspect }),
          ...(!verified && related.has(conceptId) && { relatedBridgeHint: "关联词形已掌握（仅供参考，不替代本维验证）" }),
          status: verified ? "verified" : scheduled ? "scheduled_for_check" : "taught" });
      }
    }
  }
  const count = (status: UnitCoverageCell["status"]) => cells.filter(cell => cell.status === status).length;
  return { workId: work.workId, unitTitle: work.title, stageProgressLabel, cells,
    summary: { total: cells.length, taught: count("taught"), scheduledForCheck: count("scheduled_for_check"), verified: count("verified") } };
}
