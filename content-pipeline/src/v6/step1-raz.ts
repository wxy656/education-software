import { isTeacherMetaConcept } from "@education-software/knowledge-graph";
import { normalizePrototype, taxonomyIds } from "./canonical-key.js";
import { extractReader, planVocabulary, storyAnchor } from "./extract-readers.js";
import { quoteKey, type ProfileBuilder } from "./profile.js";
import { lockAnchor, type ReaderSource } from "./source-data.js";
import { InvalidSemanticJson } from "./semantic-cache.js";
import { readerTargets, readerStory, readerContext, readerAttribution } from "./pipeline/capabilities/pedagogy.js";
import { fulfilled, restoreDiagnostics, type BundleRow, node, occurrence, setStory, shortConcepts, type Pipeline } from "./step1-pipeline.js";
import { QualityReportCollector, checkPage, checkTerms, checkThemes, Validation } from "./step1-validator.js";

function stringValues(value: unknown): string[] {
  if (typeof value === "string") return [value];
  return value && typeof value === "object" ? Object.values(value).flatMap(stringValues) : [];
}

export async function raz(builder: ProfileBuilder, source: ReaderSource, tasks: Pipeline) {
  const { bundle, pdf, genre, runArtifactNode, artifactsDir } = tasks;
  extractReader(builder, source, false);
  const { work, atoms, concepts } = builder.profile;
  const [reading, ...items] = atoms;
  const { lessonPlan, uniqueStoryPages: pageText = [], book } = source;
  const planInput = { ...lessonPlan, readingStrategy: lessonPlan.readingStrategy?.split(/\s+Explain that\b/)[0] };
  const vocabulary = planVocabulary(lessonPlan.vocabulary);
  const review = (collector: QualityReportCollector, taskId: string, reason: string, detail = {}) =>
    collector.reviewQueue.push({ workId: work.workId, taskId, reason, ...detail });
  const plan = await runArtifactNode("raz_targets", { targets: readerTargets }, planInput,
    async collector => {
      const row = await bundle([readerTargets], planInput, (row, final) => {
        const errors = new Validation();
        const original = quoteKey(stringValues(planInput).join(" "));
        row.targets = row.targets.filter(target => {
          if (original.includes(quoteKey(target.sourceText))) return true;
          const reason = "Unknown plan quotation: " + target.sourceText;
          if (final) review(collector, readerTargets.id, reason);
          else errors.require(false, reason);
          return false;
        });
        for (const [words, subtype] of vocabulary) for (const word of words) {
          const phrase = subtype === "lexeme" && /\s/.test(word);
          if (row.targets.some(t => quoteKey(t.sourceText) === quoteKey(word) &&
            (phrase ? ["lexeme", "chunk", "pragmatics"].includes(t.subtype) : t.subtype === subtype))) continue;
          const reason = "Missing official " + subtype + ": " + word;
          if (!final) errors.require(false, reason);
          else {
            review(collector, readerTargets.id, reason);
            if (normalizePrototype(word)) row.targets.push({ sourceText: word, subtype, prototype: word,
              displayText: word, sense: null, meaningBrief: word, taxonomyRuleId: null });
          }
        }
        errors.check(() => checkTerms(genre, row.targets, true, final));
        errors.finish();
      }, [], undefined, planInput, undefined, collector);
      row.strategyIds = strategies(row.strategyIds, collector);
      for (const displayText of new Set(row.unmappedStrategies)) collector.unmappedTaxonomyQueue.push({
        workId: work.workId, subtype: "strategy", displayText,
      });
      return row;
    });
  function strategies(ids: string[], collector: QualityReportCollector) {
    const valid = taxonomyIds("strategies", ids);
    for (const id of ids) if (!valid.includes(id)) collector.unmappedTaxonomyQueue.push({
      workId: work.workId, subtype: "strategy", displayText: id,
    });
    return valid;
  }
  reading.strategyIds = work.strategyIds = plan.strategyIds;
  const vocabWords = new Set(vocabulary.flatMap(([words]) => words.map(quoteKey)));
  for (const target of plan.targets) {
    const heading = vocabWords.has(quoteKey(target.sourceText)) || ["lexeme", "sight_word"].includes(target.subtype)
      ? "Vocabulary" : "Build Skills";
    const concept = node(target);
    if (isTeacherMetaConcept(concept)) continue;
    builder.learn(concept, reading, storyAnchor(source, work.workId, target.sourceText, target.sourceText, heading),
      "systematic_teach", 1, { surfaceForm: target.sourceText, evidenceOrigin: "official_syllabus" });
  }
  const byId = new Map(concepts.map(c => [c.conceptId, c]));
  const { targets, resolve } = shortConcepts(concepts);
  const legacyIds = new Map((source.paperItems ?? []).filter(item => item.itemRef.startsWith(work.workId + ":"))
    .map(item => [item.itemRef, work.workId + ":" + item.itemRef]));
  const cacheItems = items.map(item => legacyIds.has(item.atomId) ? { ...item, atomId: legacyIds.get(item.atomId)! } : item);
  const input = { pageText, targets: concepts, ...(items.length && { items: cacheItems, worksheet: source.worksheet, quizFlags: source.quizFlags }) };
  const visuals = pdf(book, pageText.map(p => p.pdfPage), Object.fromEntries(pageText.map(p => [p.pdfPage, p.rotationDegrees])));
  const visual = runArtifactNode("raz_visual_analysis", { story: readerStory, context: readerContext }, { pageText, targets },
    async collector => {
      const row = await bundle([readerStory, readerContext], input, (row, final) => {
        const errors = new Validation();
        errors.check(() => checkThemes(genre, row, final));
        errors.check(() => checkTerms(genre, row.chunks, false, final));
        if (!final) for (const use of [...row.instances, ...row.chunks]) errors.check(() => checkPage(pageText, use));
        row.instances = row.instances.filter(use => {
          use.conceptId = resolve(use.conceptId);
          if (byId.has(use.conceptId)) return true;
          const reason = "Unknown target " + use.conceptId;
          if (final) review(collector, readerContext.id, reason, use);
          else errors.require(false, reason);
          return false;
        });
        errors.finish();
      }, visuals, "instances 只能引用 targets 中的 C 编号。", { pageText, targets }, undefined, collector);
      function verified(use: typeof row.instances[number] | typeof row.chunks[number]) {
        try {
          checkPage(pageText, use, true);
        } catch (error) {
          if (!(error instanceof InvalidSemanticJson)) throw error;
          review(collector, readerContext.id, error.message, { ...use, conceptId: "conceptId" in use ? use.conceptId : node(use).conceptId });
          return false;
        }
        return true;
      }
      row.instances = row.instances.filter(verified);
      row.chunks = row.chunks.filter(verified);
      return row;
    }, ["targets"], visuals);

  type Link = BundleRow<typeof readerAttribution>["attributions"][number];
  type Attribution = { byAtomId: Record<string, Link>; itemDigests: Record<string, string> };
  const question = ({ atomType, prompt, options, answerKey, correctOptionIds }: typeof items[number]) =>
    ({ atomType, prompt, options, answerKey, correctOptionIds });
  const digests = Object.fromEntries(items.map(item => [item.atomId, tasks.itemDigest("targets", [
    question(item), source.quizFlags?.[Number(item.sourceAnchor.originalItemNo)],
    item.atomType === "worksheet" && source.worksheet?.instructions,
  ], readerAttribution)]));
  function attribute(batchItems: typeof items, collector: QualityReportCollector) {
    const aliases = new Map(batchItems.map((item, i) => ["Q" + (i + 1), item.atomId]));
    const inputs = [];
    for (let i = 0; i < batchItems.length; i += 25) {
      const batch = batchItems.slice(i, i + 25);
      inputs.push({ targets, quizFlags: source.quizFlags,
        worksheet: batch.some(a => a.atomType === "worksheet") ? source.worksheet?.instructions : undefined,
        items: batch.map((item, j) => ({ atomId: "Q" + (i + j + 1), ...question(item) })) });
    }
    const evidence = artifactsDir ? { targets, items: batchItems, quizFlags: source.quizFlags } : input;
    return bundle([readerAttribution], evidence, (row, final, batch) => {
      const refs = batch === undefined ? aliases : new Map([...aliases].slice(batch * 25, (batch + 1) * 25));
      const itemIds = new Set(refs.values());
      const errors = new Validation();
      const seen = new Set<string>();
      row.attributions = row.attributions.filter(link => {
        link.atomId = aliases.get(link.atomId) ?? link.atomId;
        if (link.atomId.startsWith(work.workId + ":" + work.workId + ":")) link.atomId = link.atomId.slice(work.workId.length + 1);
        if (!itemIds.has(link.atomId) || seen.has(link.atomId)) {
          const reason = "Unknown or duplicate item " + link.atomId;
          if (final) review(collector, readerAttribution.id, reason);
          else errors.require(false, reason);
          return false;
        }
        seen.add(link.atomId);
        link.conceptIds = link.conceptIds.map(resolve).filter(id => {
          if (byId.has(id)) return true;
          if (final) review(collector, readerAttribution.id, "Unknown target " + id, { atomId: link.atomId });
          else errors.require(false, "Unknown target " + id);
          return false;
        });
        if (final) link.strategyIds = strategies(link.strategyIds, collector);
        else for (const id of link.strategyIds) errors.require(taxonomyIds("strategies", [id]).length, "Unknown strategy " + id);
        return true;
      });
      for (const [short, atomId] of refs) if (!seen.has(atomId)) {
        const item = items.find(a => a.atomId === atomId)!;
        if (!final) errors.require(false, "Missing " + short);
        else {
          review(collector, readerAttribution.id, "Missing " + short, { atomId, atomType: item.atomType });
          if (artifactsDir || item.atomType === "worksheet" || item.atomType === "paper_or_oral_item") {
            row.attributions.push({ atomId, conceptIds: [], strategyIds: [] });
          }
        }
      }
      errors.finish();
    }, artifactsDir ? [] : visuals, "本批每个 Q 编号必须返回一行，conceptIds 只用 C 编号，无依据时用空数组。",
    {}, { inputs, arrayKey: "attributions" }, collector);
  }
  const attribution = items.length ? runArtifactNode<Attribution>("raz_attributions", { attributions: readerAttribution },
    digests, async (collector, previous, save) => {
      const data: Attribution = { byAtomId: {}, itemDigests: {} };
      const pending = items.filter(({ atomId }) => {
        const saved = previous?.data.byAtomId[atomId];
        if (!saved || previous.data.itemDigests[atomId] !== digests[atomId]) return true;
        data.itemDigests[atomId] = digests[atomId];
        data.byAtomId[atomId] = saved;
        return false;
      });
      if (previous) restoreDiagnostics(collector, previous.diagnostics.filter(({ entry }) => !entry.atomId || data.itemDigests[String(entry.atomId)]));
      const size = artifactsDir ? 25 : items.length;
      for (let i = 0; i < pending.length; i += size) {
        const batch = pending.slice(i, i + size);
        const row = await attribute(batch, collector);
        for (const link of row.attributions) data.byAtomId[link.atomId] = link;
        for (const { atomId } of batch) data.itemDigests[atomId] = digests[atomId];
        if (i + size < pending.length) save(data, Object.keys(data.itemDigests));
      }
      return data;
    }, ["targets"]) : undefined;
  const [storyResult, linksResult] = await Promise.allSettled([visual, attribution]);
  const result = fulfilled(storyResult);
  const links = fulfilled(linksResult);
  setStory(work, result);
  const d = result.discourseProfile;
  work.discourseProfile = d.kind === "story" ? { ...d, problem: d.problem ?? undefined, resolution: d.resolution ?? undefined } : d;
  for (const use of [...result.instances, ...result.chunks]) {
    const concept = "conceptId" in use ? byId.get(use.conceptId)! : node(use, use.quote);
    if (isTeacherMetaConcept(concept)) continue;
    builder.learn(concept, reading, lockAnchor(book, work.workId, { pdfPage: use.pdfPage, quote: use.quote }),
      "clear_authentic_context", 0.9, occurrence(use));
  }
  for (const item of items) {
    const link = links?.byAtomId[item.atomId];
    if (!link) continue;
    item.strategyIds = link.strategyIds;
    for (const id of link.conceptIds) builder.learn(byId.get(id)!, item, item.sourceAnchor,
      item.atomType === "worksheet" ? "deliberate_practice" : "unit_assessment", 0.9, { evidenceOrigin: "llm_inferred" });
  }
}
