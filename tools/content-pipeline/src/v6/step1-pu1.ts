import { Type } from "@sinclair/typebox";
import { extractTextbook, primaryTextbookAtom } from "./extract-textbook.js";
import { unique, type ProfileBuilder } from "./profile.js";
import { textbookGuideIds, type TextbookSource } from "./source-data.js";
import { closed, node, nullable, setStory, story, term, text, texts, type Pipeline } from "./step1-pipeline.js";
import { checkIds, checkTerms, checkThemes, requireValid } from "./step1-validator.js";

const requirements = Type.Object({
  discourseProfile: Type.Object({ kind: Type.Literal("textbook_unit"), topic: text, objectives: texts }, closed),
  storyline: nullable, targets: Type.Array(Type.Object({ assetId: text, displayText: text, examples: texts }, closed)),
}, closed);
const normalization = Type.Object({
  ...story, concepts: Type.Array(Type.Object({ ...term, targetIndex: Type.Integer() }, closed)),
}, closed);
const attribution = Type.Object({
  links: Type.Array(Type.Object({ itemRef: text, conceptIds: texts, skillDimensionIds: texts, evidence: text }, closed)),
  traps: Type.Array(Type.Object({ itemRefs: texts, conceptIds: texts, description: text, exampleWrong: nullable,
    exampleRight: nullable, remediationGuidance: nullable }, closed)),
}, closed);

function groupBy<T>(rows: T[], key: (row: T) => string) {
  const groups = new Map<string, T[]>();
  for (const row of rows) {
    const id = key(row);
    if (!groups.has(id)) groups.set(id, []);
    groups.get(id)!.push(row);
  }
  return groups.values();
}

export async function pu1(builder: ProfileBuilder, source: TextbookSource, { task, genre, pdf }: Pipeline) {
  extractTextbook(builder, source, false);
  const { work, atoms, concepts, traps } = builder.profile;
  const guides = source.documents.filter(d => d.kind === "guide" || d.kind === "feedback");
  const sources = new Map(atoms.filter(a => ["feedback", "home_booklet"].includes(a.atomType)
    || a.atomId === work.workId + ":student_book").map(a => [a.sourceAnchor.assetId, a]));
  const primary = primaryTextbookAtom(atoms);
  const guideIds = textbookGuideIds(source);
  if (primary) for (const id of guideIds) sources.set(id, primary);
  const sb = source.books.find(book => book.role === "student_book")?.sourceAnchor;
  const plan = await task("pu1_t1_requirements",
    "合并同单元官方教材与机构指引/反馈，提炼单元故事线。将 guides[].vocabulary 和 homePages 图解词典中的每个核心词或词块各列为一个目标，"
    + "每个语法句型、语用功能、拼读规则也分别列为独立目标。每条注明原始 assetId 和对应 examples，不把整份文档概括成一句中文。"
    + "不将练习答案、词库（wordBanks）、拼读例词作为新授要求。", requirements, [],
    { guides, books: source.books.filter(b => sources.has(b.sourceAnchor.assetId)), homePages: source.homePages }, row => {
      for (const target of row.targets) requireValid(sources.has(target.assetId), "Unknown syllabus asset " + target.assetId);
    });
  const pages = sb?.pdfPage ? Array.from({ length: (sb.endPdfPage ?? sb.pdfPage) - sb.pdfPage + 1 }, (_, i) => sb.pdfPage! + i) : [];
  const normalized = await task("pu1_t2_normalize",
    "结合 SB 核心页、目标及例句拆分规范知识点，targetIndex 为 targets 从 0 开始的下标。"
    + "映射拼读、语法和语用标尺。prototype 用简短英文规范键，grammar / pragmatics / phonics 用简短规则键（已映射则用 taxonomyRuleId），不用整句。"
    + "sense 仅为多义 lexeme 填英文粗义项键，其余填 null。meaningBrief 用中文。选 1 主至多 2 次主题。",
    normalization, ["themes", "phonicsRules", "grammarRules", "pragmaticsFunctions"], plan, (row, finalAttempt) => {
      checkThemes(genre, row, finalAttempt);
      checkTerms(genre, row.concepts, true);
      for (const c of row.concepts) requireValid(plan.targets[c.targetIndex], "Invalid targetIndex " + c.targetIndex);
    }, sb ? pdf(sb, pages) : []);
  setStory(work, normalized);
  work.discourseProfile = plan.discourseProfile;
  work.storyArcNote ??= plan.storyline ?? undefined;
  for (const c of normalized.concepts) {
    const target = plan.targets[c.targetIndex];
    const atom = sources.get(target.assetId)!;
    builder.learn({ ...node(c), examples: target.examples }, atom, atom.sourceAnchor, "systematic_teach", 1,
      { evidenceOrigin: guideIds.has(target.assetId) || atom.atomType === "feedback" ? "institution_guide" : "official_syllabus" });
  }
  const byId = new Map(concepts.map(c => [c.conceptId, c]));
  const byAtom = new Map(atoms.map(a => [a.atomId, a]));
  const videos = atoms.filter(a => a.atomType === "lecture_segment" || a.atomType === "workbook_walkthrough");
  const videoMap = videos.length && concepts.length ? await task("pu1_t2b_video_map",
    "依据 AJ 视频标题、页码和时长，将每段视频映射到本单元实际讲授的知识点。仅使用给定 ID，依据不足时留空。",
    Type.Object({ bindings: Type.Array(Type.Object({ atomId: text, conceptIds: texts }, closed)) }, closed), [], {
      videos: videos.map(({ atomId, atomType, title, sourceAnchor: { printedPage }, durationMs }) =>
        ({ atomId, atomType, title, printedPage, durationMs })),
      concepts: concepts.map(({ conceptId, subtype, displayText, meaningBrief }) => ({ conceptId, subtype, displayText, meaningBrief })),
    }, row => {
      for (const { atomId, conceptIds } of row.bindings) {
        requireValid(videos.some(a => a.atomId === atomId), "Unknown video atomId " + atomId);
        for (const id of conceptIds) requireValid(byId.has(id), "Unknown conceptId " + id);
      }
    }) : undefined;
  const groups = groupBy(source.items, item => item.itemRef.split(":").slice(0, 2).join(":"));
  const batches = [];
  for (const group of groups) for (let i = 0; i < group.length; i += 25) {
    const items = group.slice(i, i + 25).map(({ linkedUnitKeys, linkedTrapIds, ...item }) => item);
    const refs = new Map(items.map(item => [item.itemRef, item]));
    const visual = items.filter(item => item.hasVisualRequired).map(item => {
      const ref = item.originalVisualSource ?? item.stimulusAsset ?? item.sourceAnchor;
      return { ...ref, pdfPage: ref.pdfPage ?? (ref.assetId === item.sourceAnchor.assetId ? item.sourceAnchor.pdfPage : undefined) };
    });
    const images = [...groupBy(visual, a => a.assetId)].flatMap(rows =>
      pdf(rows[0], unique(rows.map(a => a.pdfPage ?? 1))));
    batches.push({ items, refs, images });
  }
  const results = await Promise.all(batches.map(({ items, refs, images }, index) =>
    task("pu1_t3_items_batch_" + (index + 1),
      "逐题给出考查的规范 conceptIds、能力维度与题面依据，无匹配用空数组。"
      + "仅从有实证的题目提炼易错点，每条易错点必须同时关联本批 itemRefs 和给定 concepts 中至少 1 个 conceptId；若题目未匹配给定 concepts 则不要生成该易错点。",
      attribution, ["skillDimensions"], { items, concepts }, row => {
        for (const link of row.links) {
          requireValid(refs.has(link.itemRef), "Unknown itemRef " + link.itemRef);
          checkIds("skillDimensions", link.skillDimensionIds);
        }
        for (const item of items) requireValid(row.links.some(l => l.itemRef === item.itemRef), "Missing " + item.itemRef);
        for (const trap of row.traps) {
          requireValid(trap.itemRefs.length && trap.itemRefs.every(ref => refs.has(ref)), "Unknown or empty trap itemRefs: " + trap.itemRefs);
          requireValid(trap.conceptIds.length > 0, "Trap must reference at least one supplied conceptId (omit trap if no concept matches): " + trap.description);
        }
        for (const link of [...row.links, ...row.traps]) for (const id of link.conceptIds) {
          requireValid(byId.has(id), "Unknown conceptId " + id);
        }
      }, images)));
  if (videoMap) for (const { atomId, conceptIds } of videoMap.bindings) {
    const atom = byAtom.get(atomId)!;
    for (const id of conceptIds) builder.learn(byId.get(id)!, atom, atom.sourceAnchor, "systematic_teach", 0.9,
      { evidenceOrigin: "llm_inferred" });
  }
  for (const [index, result] of results.entries()) {
    const { refs } = batches[index];
    const itemAtom = (ref: string) => byAtom.get(work.workId + ":" + ref)!;
    for (const link of result.links) {
      const atom = itemAtom(link.itemRef);
      atom.skillDimensionIds = unique(link.skillDimensionIds);
      for (const id of link.conceptIds) builder.learn(byId.get(id)!, atom, atom.sourceAnchor,
        refs.get(link.itemRef)!.assessment ? "unit_assessment" : "deliberate_practice", 0.9,
        { evidenceOrigin: "llm_inferred", contextBrief: link.evidence, targetSkills: atom.skillDimensionIds });
    }
    for (const trap of result.traps) traps.push({
      trapId: work.workId + ":trap:" + (traps.length + 1), conceptIds: unique(trap.conceptIds), description: trap.description,
      exampleWrong: trap.exampleWrong ?? undefined, exampleRight: trap.exampleRight ?? undefined,
      remediationGuidance: trap.remediationGuidance ?? undefined, evidenceAnchors: unique(trap.itemRefs).map(ref => itemAtom(ref).sourceAnchor),
    });
  }
}
