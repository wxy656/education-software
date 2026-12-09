import type { CanonicalKnowledgeUnit, MaterialCard, SourceAnchor } from "@education-software/contracts";

import { countMatches, matchingTokens } from "../text-matching.js";

export interface ProfileMaterialInput extends Pick<MaterialCard,
  "cardId" | "assetId" | "trackId" | "trackStrategy" | "title" |
  "difficultyBand" | "estimatedMinutes" | "topics" | "trustStatus"> {
  segments: readonly { text: string; anchor: SourceAnchor }[];
  backboneUnits: readonly CanonicalKnowledgeUnit[];
  preMatchedRefs?: MaterialCard["matchedUnitRefs"];
  tier2Candidates?: MaterialCard["extractedTier2Units"];
  maxTier2PerCard?: number;
}

function firstAnchors(anchors: readonly SourceAnchor[]): SourceAnchor[] {
  const seen = new Set<string>();
  return anchors.filter((anchor) => {
    const key = JSON.stringify([
      anchor.assetId, anchor.localRelPath, anchor.unitOrBookId, anchor.printedPage, anchor.pdfPage,
      anchor.startMs, anchor.endMs, anchor.originalItemNo, anchor.quote,
    ]);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  }).slice(0, 3);
}

export function profileMaterial({
  segments, backboneUnits, preMatchedRefs = [], tier2Candidates = [], maxTier2PerCard = 5, ...card
}: ProfileMaterialInput): MaterialCard {
  const matches = new Map<string, MaterialCard["matchedUnitRefs"][number]>();
  const tokenizedSegments = segments.map(({ text, anchor }) => ({
    tokens: matchingTokens(text), anchor,
  }));

  for (const unit of backboneUnits) {
    const patterns = [...unit.displayText.split(/[()]/u), ...(unit.canonicalExamples ?? [])]
      .map((text) => matchingTokens(text))
      .filter(({ length }) => length > 0)
      .sort((a, b) => b.length - a.length);
    let hitCount = 0;
    const anchors: SourceAnchor[] = [];
    for (const { tokens, anchor } of tokenizedSegments) {
      const segmentHits = countMatches(tokens, patterns);
      if (segmentHits) {
        hitCount += segmentHits;
        anchors.push(anchor);
      }
    }
    if (hitCount) matches.set(unit.unitKey, {
      unitKey: unit.unitKey, hitCount, sampleAnchors: firstAnchors(anchors),
    });
  }

  for (const ref of preMatchedRefs) {
    const prior = matches.get(ref.unitKey);
    const anchors = prior && prior.hitCount > ref.hitCount
      ? [...prior.sampleAnchors, ...ref.sampleAnchors]
      : [...ref.sampleAnchors, ...(prior?.sampleAnchors ?? [])];
    matches.set(ref.unitKey, {
      unitKey: ref.unitKey,
      hitCount: Math.max(prior?.hitCount ?? 0, ref.hitCount),
      sampleAnchors: firstAnchors(anchors),
    });
  }

  const tier2 = new Map<string, MaterialCard["extractedTier2Units"][number]>();
  for (const candidate of tier2Candidates) {
    if (!tier2.has(candidate.unitKey)) tier2.set(candidate.unitKey, candidate);
  }
  return {
    ...card,
    matchedUnitRefs: [...matches.values()],
    extractedTier2Units: [...tier2.values()].slice(0, Math.max(0, maxTier2PerCard)),
  };
}
