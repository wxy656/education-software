import type { CanonicalKnowledgeUnit, KnowledgeGraphPackage, ResourceAsset } from '@education-software/contracts';
import { DEFAULT_ENGLISH_TAXONOMIES, writeKnowledgeGraphSqlite } from '@education-software/knowledge-graph';

// Keep the existing synthetic vocabulary fixtures while giving their source references Protocol A IDs.
export function writeUnitGraph(
  filename: string, units: CanonicalKnowledgeUnit[], assets: ResourceAsset[] = [],
  extraWorks: Array<{ work: KnowledgeGraphPackage['works'][number]; assetId: string; subjectId: string }> = [],
) {
  const pkg: KnowledgeGraphPackage = {
    schemaVersion: '1.0.0', generatedAt: '2026-12-07T00:00:00Z', taxonomies: DEFAULT_ENGLISH_TAXONOMIES,
    resourceAssets: [...assets], series: [], works: [], atoms: [], concepts: [], appearances: [], conceptAliases: [], traps: [], edges: [],
  };
  function addWork(work: KnowledgeGraphPackage['works'][number], subjectId: string) {
    if (!pkg.series.some(series => series.seriesId === work.seriesId)) {
      pkg.series.push({ seriesId: work.seriesId, subjectId, title: work.seriesId, genre: 'graded_reader' });
    }
    if (!pkg.works.some(entry => entry.workId === work.workId)) pkg.works.push(work);
  }
  for (const { work, assetId, subjectId } of extraWorks) {
    addWork(work, subjectId);
    pkg.atoms.push({
      atomId: `${work.workId}:material`, workId: work.workId, order: 0,
      atomType: 'material', origin: 'native', sourceAnchor: { assetId }, trustStatus: 'human_verified',
      ...(work.durationMs !== undefined && { durationMs: work.durationMs }),
    });
  }
  for (const unit of units) {
    const workId = unit.unitId ?? unit.unitKey;
    const existing = pkg.works.find(work => work.workId === workId);
    if (!existing) addWork({
      workId, seriesId: unit.curriculumId ?? unit.subjectId, title: workId, order: pkg.works.length,
      themeIds: [], skillDimensionIds: [], strategyIds: [],
    }, unit.subjectId);
    pkg.concepts.push({
      conceptId: unit.unitKey, language: 'en', subtype: unit.unitType, prototype: unit.displayText,
      displayText: unit.displayText, meaningBrief: unit.meaningBrief, examples: unit.canonicalExamples,
    });
    const provided = unit.sourceAnchors?.length ? unit.sourceAnchors : [{ assetId: `source:${workId}` }];
    for (const [index, sourceAnchor] of provided.entries()) {
      if (!pkg.resourceAssets.some(asset => asset.assetId === sourceAnchor.assetId)) {
        pkg.resourceAssets.push({
          assetId: sourceAnchor.assetId, collection: workId, mediaKind: 'pdf',
          localRelPath: 'fixture.pdf', trustStatus: 'human_verified',
        });
      }
      const atomId = `atom:${unit.unitKey}:${index}`;
      pkg.atoms.push({
        atomId, workId, order: pkg.atoms.length + 1, atomType: 'source_reference', origin: 'native',
        skillDimensionIds: unit.expectedSkills, sourceAnchor, trustStatus: 'human_verified',
      });
      pkg.appearances.push({
        conceptId: unit.unitKey, atomId, sourceAnchor, clarity: 1,
        pedagogicalRole: unit.tier === 'tier1_productive' ? 'systematic_teach'
          : unit.tier === 'tier2_receptive' ? 'clear_authentic_context' : 'incidental',
      });
    }
    pkg.traps.push(...unit.knownTraps.map(trap => ({
      ...trap, conceptIds: [unit.unitKey], evidenceAnchors: trap.evidenceAnchors?.length ? trap.evidenceAnchors : provided,
    })));
  }
  writeKnowledgeGraphSqlite(filename, pkg);
}
