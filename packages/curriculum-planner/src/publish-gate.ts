import {
  validateContract, type EffectivePlanningPolicy, type EvidenceProtocolClient, type GraphProtocolClient,
  type PlanValidationResult, type PolicyTranslationProposal, type WeeklyDeliveryBundle,
} from "@education-software/contracts";
import { validateWeeklyDelivery } from "./plan-validator.js";

export type PublishWeeklyPlanResult =
  | { ok: false; validation: PlanValidationResult }
  | { ok: true; delivery: WeeklyDeliveryBundle; validation: PlanValidationResult };

export async function reviewAndPublishWeeklyPlan({
  learnerId, delivery, effectivePolicy, approvedProposal, publishStatus = "active", graph, evidence,
}: {
  learnerId: string;
  delivery: WeeklyDeliveryBundle;
  effectivePolicy: EffectivePlanningPolicy;
  approvedProposal?: PolicyTranslationProposal;
  publishStatus?: "approved" | "active" | "completed";
  graph: GraphProtocolClient;
  evidence: EvidenceProtocolClient;
}): Promise<PublishWeeklyPlanResult> {
  const locked = structuredClone(delivery);
  const policy = approvedProposal && structuredClone(approvedProposal);
  const snapshot = await evidence.queryLearnerSnapshot({ learnerId });
  const validation = await validateWeeklyDelivery({ delivery: locked, effectivePolicy, graph, snapshot });
  if (!validation.valid) return { ok: false, validation };

  locked.plan.status = publishStatus;
  locked.plan.publishedAt = new Date().toISOString();
  if (policy) {
    const check = validateContract("policyTranslationProposal", policy);
    const approved = policy.proposedPolicy;
    const aligned = approved && approved.curriculumId === locked.plan.curriculumId &&
      (approved.kind !== "weekly_override" || approved.weekLabel === locked.plan.weekLabel);
    if (!check.ok || !aligned || !evidence.savePlanningPublication) {
      return { ok: false, validation: {
        ...validation, valid: false,
        issues: [...validation.issues, {
          severity: "blocking_error",
          code: !check.ok || !aligned ? "INVALID_APPROVED_POLICY" : "ATOMIC_PUBLISH_UNAVAILABLE",
          message: !check.ok ? check.errors.join("; ") : !aligned ? "The approved policy must match the publication curriculum and week."
            : "The evidence client must support atomic publication of the approved policy and delivery.",
        }],
      } };
    }
    await evidence.savePlanningPublication(learnerId, approved, locked);
  } else {
    await evidence.saveWeeklyDelivery(learnerId, locked);
  }
  return { ok: true, delivery: locked, validation };
}
