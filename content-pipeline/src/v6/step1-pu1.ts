import { curatePu1, extractTextbook, primaryTextbookAtom } from "./extract-textbook.js";
import { taxonomyIds } from "./canonical-key.js";
import { unique, type ProfileBuilder } from "./profile.js";
import { textbookGuideIds, type TextbookSource } from "./source-data.js";
import { courseSyllabus, courseConcepts, courseVideos, courseItems } from "./pipeline/capabilities/pedagogy.js";
import { diagnosticsOf, fulfilled, restoreDiagnostics, type BundleRow, node, setStory, shortConcepts, type Pipeline } from "./step1-pipeline.js";
import { QualityReportCollector, checkIds, checkPu1Coverage, checkTerms, checkThemes, Validation } from "./step1-validator.js";

function groupBy<T>(rows: T[], key: (row: T) => string) {
  const groups = new Map<string, T[]>();
  for (const row of rows) {
    const id = key(row);
    if (!groups.has(id)) groups.set(id, []);
    groups.get(id)!.push(row);
  }
  return groups.values();
}

export async function pu1(builder: ProfileBuilder, source: TextbookSource, tasks: Pipeline) {
  const { bundle, genre, pdf } = tasks;
  extractTextbook(builder, source, false);
  const { work, atoms } = builder.profile;
  const guides = source.documents.filter(d => d.kind === "guide" || d.kind === "feedback");
  const sources = new Map(atoms.filter(a => ["feedback", "home_booklet"].includes(a.atomType)
    || a.atomId === work.workId + ":student_book").map(a => [a.sourceAnchor.assetId, a]));
  const primary = primaryTextbookAtom(atoms);
  const guideIds = textbookGuideIds(source);
  if (primary) for (const id of guideIds) sources.set(id, primary);
  const sb = source.books.find(book => book.role === "student_book")?.sourceAnchor;
  const pages = sb?.pdfPage ? Array.from({ length: (sb.endPdfPage ?? sb.pdfPage) - sb.pdfPage + 1 }, (_, i) => sb.pdfPage! + i) : [];
  const input = { guides, pedagogyMeta: source.pedagogyMeta,
    books: source.books.filter(b => sources.has(b.sourceAnchor.assetId)), homePages: source.homePages };
  const visuals = sb ? pdf(sb, pages) : [];
  const plan = await tasks.runArtifactNode("pu_syllabus_concepts", { syllabus: courseSyllabus, concepts: courseConcepts },
    input, quality => bundle([courseSyllabus, courseConcepts], input, (row, finalAttempt) => {
      const errors = new Validation();
      errors.check(() => checkPu1Coverage(guides, row, finalAttempt ? reason =>
        quality.reviewQueue.push({ workId: work.workId, taskId: courseConcepts.id, reason }) : undefined));
      for (const target of row.targets) errors.require(sources.has(target.assetId), "Unknown syllabus asset " + target.assetId);
      errors.check(() => checkThemes(genre, row, finalAttempt));
      errors.check(() => checkTerms(genre, row.concepts, true, finalAttempt));
      for (const c of row.concepts) errors.require(row.targets[c.targetIndex], "Invalid targetIndex " + c.targetIndex);
      errors.finish();
    }, visuals, undefined, input, undefined, quality), [], visuals);
  setStory(work, plan);
  if (source.pedagogyMeta?.storyUniverse) work.storyUniverse = source.pedagogyMeta.storyUniverse;
  work.discourseProfile = plan.discourseProfile;
  work.storyArcNote ??= plan.storyline ?? undefined;
  for (const c of plan.concepts) {
    const target = plan.targets[c.targetIndex];
    const atom = sources.get(target.assetId)!;
    builder.learn({ ...node(c), examples: target.examples }, atom, atom.sourceAnchor, "systematic_teach", 1,
      { evidenceOrigin: guideIds.has(target.assetId) || atom.atomType === "feedback" ? "institution_guide" : "official_syllabus" });
  }
  curatePu1(builder.profile, source);
  await mapPu1(builder, source, tasks);
}

export async function mapPu1(builder: ProfileBuilder, source: TextbookSource, tasks: Pipeline) {
  const { bundle, pdf, runArtifactNode, artifactsDir } = tasks;
  const { work, atoms, concepts, traps } = builder.profile;
  const byId = new Map(concepts.map(c => [c.conceptId, c]));
  const byAtom = new Map(atoms.map(a => [a.atomId, a]));
  const videos = atoms.filter(a => a.atomType === "lecture_segment" || a.atomType === "workbook_walkthrough");
  const { targets, resolve } = shortConcepts(concepts);
  const videoInput = videos.map(({ atomId, atomType, title, sourceAnchor: { printedPage }, durationMs }) =>
    ({ atomId, atomType, title, printedPage, durationMs }));
  const aliases = new Map(videos.map((video, i) => ["V" + (i + 1), video.atomId]));
  const videoIds = new Set(aliases.values());
  const mapping = {
    videos: videoInput,
    concepts: concepts.map(({ conceptId, subtype, displayText, meaningBrief }) => ({ conceptId, subtype, displayText, meaningBrief })),
  };
  const video = videos.length && concepts.length ? runArtifactNode("pu_video_mapping", { "video-bindings": courseVideos },
    mapping, quality => bundle([courseVideos], mapping, (row, final) => {
      const errors = new Validation();
      row.bindings = row.bindings.filter(link => {
        link.atomId = aliases.get(link.atomId) ?? link.atomId;
        const review = (reason: string) => {
          if (final) quality.reviewQueue.push({ workId: work.workId, taskId: courseVideos.id, atomId: link.atomId, reason });
          else errors.require(false, reason);
        };
        if (!videoIds.has(link.atomId)) {
          review("Unknown video atomId " + link.atomId);
          return false;
        }
        link.conceptIds = link.conceptIds.map(resolve).filter(id => {
          if (byId.has(id)) return true;
          review("Unknown conceptId " + id);
          return false;
        });
        return true;
      });
      errors.finish();
    }, [], "atomId 只用 V 编号，conceptIds 只用 C 编号。", {
      videos: videoInput.map((video, i) => ({ ...video, atomId: "V" + (i + 1) })), concepts: targets,
    }, undefined, quality), ["concepts"]) : undefined;
  const questions = source.items.map(({ linkedUnitKeys, linkedTrapIds, ...item }) => item);
  type Row = BundleRow<typeof courseItems>;
  type Tags = { items: Record<string, { itemDigest: string; link?: Row["links"][number] }>; traps: Row["traps"] };
  function tag(items: typeof questions, quality: QualityReportCollector) {
    const refs = new Set(items.map(item => item.itemRef));
    const visual = items.filter(item => item.hasVisualRequired).map(item => {
      const ref = item.originalVisualSource ?? item.stimulusAsset ?? item.sourceAnchor;
      return { ...ref, pdfPage: ref.pdfPage ?? (ref.assetId === item.sourceAnchor.assetId ? item.sourceAnchor.pdfPage : undefined) };
    });
    const images = [...groupBy(visual, a => a.assetId)].flatMap(rows =>
      pdf(rows[0], unique(rows.map(a => a.pdfPage ?? 1))));
    const aliases = new Map(items.map((item, i) => ["Q" + (i + 1), item.itemRef]));
    const resolveRef = (ref: string) => aliases.get(ref) ?? ref;
    const requestItems = items.map(({ itemId, sourceAnchor, ...item }, i) => ({ ...item, itemRef: "Q" + (i + 1) }));
    return bundle([courseItems], { items, concepts }, (row, final) => {
      const errors = new Validation();
      const review = (reason: string, itemRefs: string[]) => {
        if (final) quality.reviewQueue.push({ workId: work.workId, taskId: courseItems.id, reason, itemRefs });
        else errors.require(false, reason);
      };
      const validConcepts = (ids: string[], itemRefs: string[]) => ids.map(resolve).filter(id => {
        if (byId.has(id)) return true;
        review("Unknown conceptId " + id, itemRefs);
        return false;
      });
      row.links = row.links.filter(link => {
        link.itemRef = resolveRef(link.itemRef);
        if (!refs.has(link.itemRef)) {
          review("Unknown itemRef " + link.itemRef, [link.itemRef]);
          return false;
        }
        if (final) {
          const valid = taxonomyIds("skillDimensions", link.skillDimensionIds);
          for (const id of link.skillDimensionIds) if (!valid.includes(id)) review("Invalid skillDimensions ID: " + id, [link.itemRef]);
          link.skillDimensionIds = valid;
        } else errors.check(() => checkIds("skillDimensions", link.skillDimensionIds));
        link.conceptIds = validConcepts(link.conceptIds, [link.itemRef]);
        return true;
      });
      for (const [short, ref] of aliases) if (!row.links.some(l => l.itemRef === ref)) {
        review("Missing " + short, [ref]);
      }
      row.traps = row.traps.filter(trap => {
        trap.itemRefs = trap.itemRefs.map(resolveRef);
        trap.conceptIds = validConcepts(trap.conceptIds, trap.itemRefs);
        if (!trap.itemRefs.length || !trap.itemRefs.every(ref => refs.has(ref))) {
          review("Unknown or empty trap itemRefs", trap.itemRefs);
          return false;
        }
        if (!trap.conceptIds.length) {
          review("Trap must reference at least one supplied conceptId: " + trap.description, trap.itemRefs);
          return false;
        }
        return true;
      });
      errors.finish();
    }, images, "itemRef 和 itemRefs 只用本批 Q 编号，conceptIds 只用 C 编号。", { items: requestItems, concepts: targets }, undefined, quality);
  }

  async function tagItems() {
    const digests: Record<string, string> = {};
    if (artifactsDir) await Promise.all(questions.map(async ({ itemId, ...item }) => {
      const visual = item.originalVisualSource ?? item.stimulusAsset ?? (item.hasVisualRequired && item.sourceAnchor);
      const audio = item.audioAsset && tasks.path(item.audioAsset);
      const image = visual && tasks.path(visual)?.replace(/\.docx$/i, ".pdf");
      const media = await Promise.all([audio && tasks.fingerprint(audio), image && tasks.fingerprint(image)]);
      digests[item.itemRef] = tasks.itemDigest("concepts", [item, media, targets], courseItems);
    }));
    return runArtifactNode<Tags>("pu_item_tagging", { "item-tags": courseItems }, digests,
      async (collector, previous, save) => {
        const items: Tags["items"] = {};
        const pending = questions.filter(({ itemRef }) => {
          const saved = previous?.data.items[itemRef];
          if (!saved || saved.itemDigest !== digests[itemRef]) return true;
          items[itemRef] = saved;
          return false;
        });
        const retained = (refs: string[]) => refs.every(ref => items[ref]);
        const traps = previous?.data.traps.filter(trap => retained(trap.itemRefs)) ?? [];
        if (previous) restoreDiagnostics(collector, previous.diagnostics.filter(({ entry }) => !Array.isArray(entry.itemRefs) || retained(entry.itemRefs)));
        const groups = groupBy(pending, item => item.itemRef.split(":").slice(0, 2).join(":"));
        const batches = [];
        for (const group of groups) for (let i = 0; i < group.length; i += courseItems.batchSize) {
          batches.push(group.slice(i, i + courseItems.batchSize));
        }
        const order = new Map(questions.map((item, i) => [item.itemRef, i]));
        const data = { items, traps };
        let completed = 0;
        const settled = await Promise.allSettled(batches.map(async batch => {
          const quality = new QualityReportCollector();
          const row = await tag(batch, quality);
          restoreDiagnostics(collector, diagnosticsOf(quality));
          const links = new Map(row.links.map(link => [link.itemRef, link]));
          for (const { itemRef } of batch) items[itemRef] = { itemDigest: digests[itemRef], link: links.get(itemRef) };
          traps.push(...row.traps);
          traps.sort((a, b) => order.get(a.itemRefs[0])! - order.get(b.itemRefs[0])!);
          if (++completed < batches.length) save(data, Object.keys(items));
        }));
        settled.forEach(fulfilled);
        return data;
      }, ["concepts"]);
  }
  const [videoResult, itemResult] = await Promise.allSettled([video, tagItems()]);
  const videoMap = fulfilled(videoResult);
  const tags = fulfilled(itemResult);
  if (videoMap) for (const { atomId, conceptIds } of videoMap.bindings) {
    const atom = byAtom.get(atomId)!;
    for (const id of conceptIds) builder.learn(byId.get(id)!, atom, atom.sourceAnchor, "systematic_teach", 0.9,
      { evidenceOrigin: "llm_inferred" });
  }
  const itemAtom = (ref: string) => byAtom.get(work.workId + ":" + ref)!;
  for (const { itemRef, assessment } of source.items) {
    const link = tags.items[itemRef]?.link;
    if (!link) continue;
    const atom = itemAtom(itemRef);
    atom.skillDimensionIds = unique(link.skillDimensionIds);
    for (const id of link.conceptIds) builder.learn(byId.get(id)!, atom, atom.sourceAnchor,
      assessment ? "unit_assessment" : "deliberate_practice", 0.9,
      { evidenceOrigin: "llm_inferred", contextBrief: link.evidence, targetSkills: atom.skillDimensionIds });
  }
  for (const trap of tags.traps) traps.push({
    trapId: work.workId + ":trap:" + (traps.length + 1), conceptIds: unique(trap.conceptIds), description: trap.description,
    exampleWrong: trap.exampleWrong ?? undefined, exampleRight: trap.exampleRight ?? undefined,
    remediationGuidance: trap.remediationGuidance ?? undefined, evidenceAnchors: unique(trap.itemRefs).map(ref => itemAtom(ref).sourceAnchor),
  });
}
