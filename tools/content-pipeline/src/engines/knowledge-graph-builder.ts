import type { CanonicalKnowledgeUnit, MaterialCard } from "@education-software/contracts";

export interface BuildKnowledgeGraphInput<Card extends MaterialCard = MaterialCard> {
  backboneUnits: readonly CanonicalKnowledgeUnit[];
  materialCards: readonly Card[];
  maxTier2PerCard?: number;
  defaultSubjectId?: string;
}

export function buildKnowledgeGraph<Card extends MaterialCard>({
  backboneUnits, materialCards, maxTier2PerCard = 5, defaultSubjectId,
}: BuildKnowledgeGraphInput<Card>) {
  const backbone = new Map(backboneUnits.map((unit) => [unit.unitKey, unit]));
  const units = new Map(backbone);
  const subjectId = defaultSubjectId ?? backboneUnits[0]?.subjectId ?? "general";
  const stats = {
    backboneCount: backbone.size,
    tier2AddedCount: 0,
    reinforcementEdgeCount: 0,
    droppedDanglingRefCount: 0,
  };

  const cards = materialCards.map((card) => {
    const matchedUnitRefs = card.matchedUnitRefs.filter(({ unitKey }) => backbone.has(unitKey));
    stats.reinforcementEdgeCount += matchedUnitRefs.length;
    stats.droppedDanglingRefCount += card.matchedUnitRefs.length - matchedUnitRefs.length;
    const seen = new Set<string>();
    const extractedTier2Units = card.extractedTier2Units.filter(({ unitKey }) => {
      if (seen.has(unitKey)) return false;
      seen.add(unitKey);
      return true;
    }).slice(0, Math.max(0, maxTier2PerCard));

    for (const { unitKey, displayText, anchor } of extractedTier2Units) {
      if (units.has(unitKey)) continue;
      units.set(unitKey, {
        unitKey, subjectId, displayText, unitType: "material_extract", tier: "tier2_receptive",
        expectedSkills: ["listening_comprehension"], knownTraps: [], sourceAnchors: [anchor],
      });
      stats.tier2AddedCount++;
    }

    return { ...card, matchedUnitRefs, extractedTier2Units };
  });

  return { knowledgeUnits: [...units.values()], materialCards: cards, stats };
}
