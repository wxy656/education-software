import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { CleanSourceBundle, SeriesPlan } from "@education-software/contracts/pipeline-protocols";
import type { ResourceAsset, SourceAnchor } from "@education-software/contracts/resource-index";
import { optionalJson, readJson } from "./io.js";
import { syllabusPrototypes } from "./extract-textbook.js";
import { lockAnchor, textbookGuideIds, type RawAnchor, type SourceRef, type TextbookItem, type TextbookSource } from "./source-data.js";

type Video = TextbookSource["videos"][number] & { unitId?: string; duplicateOfAssetId?: string };
type Document = Pick<TextbookSource["documents"][number], "learningObjectives" | "homeworkTasks" | "commonTrapsAndNotes"> & {
  unitId: string; assetId: string; linkedAssetIds?: string[]; answerAssetId?: string;
  sourceAnchor: RawAnchor; originalFileTitle?: string; lessonCode?: string; documentId?: string; documentTitle?: string;
  coreVocabulary?: TextbookSource["documents"][number]["vocabulary"];
  keySentencesAndGrammar?: TextbookSource["documents"][number]["grammar"];
  phonicsPoints?: TextbookSource["documents"][number]["phonics"];
  crossCurricularPoints?: string[]; literaturePoints?: string[];
  bodyUnitConflict?: { resolution: string };
  sections?: Section[];
};
type Section = {
  sectionNo: string | number; sectionInstruction?: string; sectionTitle?: string; audioAssetId?: string;
  passageOrStimulus?: TextbookItem["passageOrStimulus"]; listeningTranscript?: string;
  items: Array<Omit<TextbookItem, "itemRef" | "sourceAnchor"> & { sourceAnchor?: RawAnchor }>;
};
type Test = {
  unitId: string; testId: string; testAssetId: string; linkedAssetIds?: string[]; answerAssetId?: string;
  transcriptAssetId?: string; audioAssetIds?: string[]; sections: Section[];
};
type Conflict = {
  conflictId: string; unitId: string; findingZh: string; handlingZh: string;
  itemRefs: string[]; sourceAnchors?: RawAnchor[];
};

function unresolvedScoring({ conflictId, findingZh, handlingZh }: Conflict, ref: string): boolean {
  // This entry describes several sections and explicitly verifies 6b and the selected items in section 2.
  if (conflictId === "u6_institution_pdf_key_recovery_and_part3") return /:(?:1|3|6a):/.test(ref);
  if (/只允许保留原图和原选项|保留原图作受控改编|经核对的原选项|已从同一试卷正文恢复/.test(handlingZh)) return false;
  return /停(?:用|止).{0,8}(?:评分|TV)|关闭自动评分|不开启自动评分|不.{0,8}(?:计入|用于|作|给).{0,12}(?:评分|计分)|(?:退出|隔离|移出|不进入).{0,12}(?:评分|计分|TV)|核分位置|暂不核对缺失键|不填写缺失键|不能用于.{0,4}评分|推迟.{0,4}评分|发布机器分数|给附加题计分/.test(handlingZh)
    || /(?:缺[少失]?|未(?:给|获|提取|配|绑定|恢复|找到)|没有).{0,13}(?:答案|配键|评分键|清洗键|逐行键|短文|刺激材料|对应关系|上下文|题面|题项正文)|缺键|键.{0,10}(?:冲突|错配|不一致|无法)|(?:错配|错位|错误|漏掉|多加|串).{0,8}键|键(?:成|多加|漏掉|为.{0,12}冲突)|人称不对应|key conflict|missing (?:answer|key|stimulus)|unverified (?:answer|key)|suspect key|wrong key/i.test(findingZh + " " + handlingZh);
}

function loadDocuments<T>(dir: string, kind: string, key: string): T[] {
  const files = [["", `u7-u8-${kind}-v2.json`]];
  const units = join(dir, "units");
  for (const file of existsSync(units) ? readdirSync(units) : []) {
    if (file.endsWith(`-${kind}.json`)) files.push(["units", file]);
  }
  for (const unit of ["pu1_u5", "pu1_u6"]) files.push([`by_unit/${unit}`, `${kind}.json`]);
  return files.sort((a, b) => a.join("/").localeCompare(b.join("/"))).flatMap(([folder, file]) =>
    optionalJson<Record<string, T[]>>(join(dir, folder, file))?.[key] ?? []);
}

export function itemKeys(ref: string, assetId: string): string[] {
  const parts = ref.split(":");
  if (parts[0] === "t" && parts.length === 4) return [ref, [parts[0], parts[1], parts[3]].join(":")];
  if (parts[0] === "w" && parts.length === 4) return [ref, [parts[0], parts[1], assetId, ...parts.slice(2)].join(":")];
  return [ref];
}

export function plannedTextbookBundles(plan: SeriesPlan, getAssets: (ids: Iterable<string>) => ResourceAsset[],
  selected: (id: string) => boolean): CleanSourceBundle[] {
  return plan.works.filter(work => selected(work.workId)).map(({ workId, title, order, assets }) => {
    const source: TextbookSource = { books: [], videos: [], documents: [], items: [], conflicts: {} };
    const resourceAssets = getAssets(assets.flatMap(slot => slot.assetIds));
    const byId = new Map(resourceAssets.map(asset => [asset.assetId, asset]));
    const sourceAnchors: SourceAnchor[] = [];
    for (const { role, assetIds, pageRange, options } of assets) for (const id of assetIds) {
      const asset = byId.get(id)!;
      const sourceAnchor = lockAnchor(asset, workId, pageRange && { pdfPage: pageRange[0], endPdfPage: pageRange[1] });
      sourceAnchors.push(sourceAnchor);
      if (asset.mediaKind === "video") {
        source.videos.push({ assetId: id, localRelPath: asset.localRelPath, ajIndex: source.videos.length + 1,
          title, lessonRole: "teaching", ...options });
      } else if (["student_book", "activity_book", "teacher_book", "home_booklet"].includes(role)) {
        source.books.push({ role, sourceAnchor });
      } else if (["guides", "assessments", "worksheet", "unit_assessment"].includes(role)) {
        const kind = role === "guides" ? "guide" : role === "worksheet" ? role : "unit_assessment";
        source.documents.push({ assetId: id, title, kind, sourceAnchor, ...options });
      }
    }
    return { work: { workId, title, order, seriesId: plan.seriesId }, genre: plan.genre,
      resourceAssets, sourceAnchors, metadata: { ...source } };
  });
}

export function loadTextbookBundles(
  preparedDir: string, getAssets: (ids: Iterable<string>) => ResourceAsset[], selected: (id: string) => boolean, useCurated: boolean,
): CleanSourceBundle[] {
  type Phase = {
    ajVideos?: Array<SourceRef & { ajIndex: number }>;
    studentBookPages?: { pdf?: number[]; printed?: number[] };
    activityBookPages?: { pdf?: number[]; printed?: number[] };
  };
  type Catalog = {
    ajLessonVideos: Video[];
    corePdfs: Array<SourceRef & { role: string; title: string }>;
    shortVideosByUnit?: Record<string, Record<string, SourceRef[]>>;
  };
  type Pedagogy = {
    units: Array<{ unitId: string; unitTitle: string; tier1KnowledgeUnits: NonNullable<TextbookSource["legacyKnowledge"]>;
      knownTraps: TextbookSource["legacyTraps"]; curatedQuestionPool: Record<string, TextbookItem[]> }>;
    sourceConflicts?: Conflict[];
    ajAndTextbookBridge?: Record<string, Phase[]>;
  };
  const directory = join(preparedDir, "02-powerup");
  const catalog = readJson<Catalog>(join(directory, "pu1-catalog.json"));
  const data = readJson<Pedagogy>(join(preparedDir, "06-selection-and-extraction/pu1-full-pedagogy.json"));
  const guides = loadDocuments<Document>(directory, "guides", "documents");
  const worksheets = loadDocuments<Document>(directory, "worksheets", "documents");
  const tests = loadDocuments<Test>(directory, "tests", "tests");
  const crossref = optionalJson<{ filenameConflicts: Array<{ unitId: string; sourceAnchor: RawAnchor; filename: string }> }>(
    join(directory, "u7-u8-crossref.json"),
  );
  const bridgeUnits = new Map<number, string>();
  for (const { unitId } of data.units) {
    for (const phase of data.ajAndTextbookBridge?.[unitId] ?? []) {
      for (const video of phase.ajVideos ?? []) bridgeUnits.set(video.ajIndex, unitId);
    }
  }
  const byId = new Map(catalog.ajLessonVideos.map(video => [video.assetId, video]));
  const videoUnit = (video: Video) => video.unitId ?? bridgeUnits.get(video.ajIndex)
    ?? (video.duplicateOfAssetId && byId.get(video.duplicateOfAssetId)
      ? bridgeUnits.get(byId.get(video.duplicateOfAssetId)!.ajIndex) : undefined);

  return data.units.filter(unit => selected(unit.unitId)).map(unit => {
    const workId = unit.unitId;
    const order = workId === "pu1_prea1" ? 10 : Number(workId.match(/\d+$/)?.[0]);
    const conflicts = (data.sourceConflicts ?? []).filter(entry => entry.unitId === workId
      || entry.itemRefs.some(ref => ref.startsWith(`t:${workId}_`)));
    const quarantined = new Set(conflicts.filter(entry => ["u6_story_filename_body_unit", "u7_l6_body_is_u6"].includes(entry.conflictId))
      .flatMap(entry => (entry.sourceAnchors ?? []).map(anchor => anchor.assetId)));
    const resolutions = new Map<string, NonNullable<CleanSourceBundle["misfiledResolutions"]>[number]>();
    const record = (originalRef: string, reason: string) => resolutions.set(originalRef, { originalRef, resolvedWorkId: workId, reason });
    for (const conflict of conflicts.filter(entry => /filename|body_is|header/.test(entry.conflictId))) {
      for (const anchor of conflict.sourceAnchors ?? []) record(anchor.localRelPath ?? anchor.assetId, conflict.handlingZh);
    }
    for (const entry of crossref?.filenameConflicts ?? []) {
      if (entry.unitId === workId && !resolutions.has(entry.sourceAnchor.localRelPath ?? entry.filename)) {
        const content = entry.sourceAnchor.quote ?? "";
        record(entry.sourceAnchor.localRelPath ?? entry.filename,
          content.match(/\bU6\b|Unit 6/i) ? "Quarantined source with inconsistent body unit." : "Grouped using the verified document body.");
      }
    }
    const phases = data.ajAndTextbookBridge?.[workId] ?? [];
    const books = catalog.corePdfs.filter(book => ["student_book", "activity_book", "teacher_book"].includes(book.role)
      || book.role === "home_booklet" && order >= 1 && order <= 9)
      .flatMap(book => {
        const pageRanges = phases.flatMap(phase => {
          const pages = book.role === "student_book" ? phase.studentBookPages : book.role === "activity_book"
            ? phase.activityBookPages : undefined;
          return pages?.pdf?.length ? [pages.pdf] : [];
        });
        return [{ role: book.role, sourceAnchor: lockAnchor(book, workId, pageRanges.length
          ? { pdfPage: pageRanges[0][0], endPdfPage: pageRanges.at(-1)!.at(-1) } : {}) }];
      });
    const videos = catalog.ajLessonVideos.filter(video => videoUnit(video) === workId && video.lessonRole !== "non_teaching")
      .sort((a, b) => a.ajIndex - b.ajIndex);
    const documents: TextbookSource["documents"] = [];
    const studentBooks = books.filter(book => book.role !== "teacher_book");
    const ids = new Set([...studentBooks.map(book => book.sourceAnchor.assetId), ...videos.map(video => video.assetId)]);
    const knownItems = new Map<string, TextbookItem>();
    const addDocument = (source: Document, kind: TextbookSource["documents"][number]["kind"]) => {
      const anchor = lockAnchor(source.sourceAnchor, workId);
      const ref = anchor.localRelPath ?? source.assetId;
      if (source.bodyUnitConflict?.resolution && !resolutions.has(ref)) record(ref, source.bodyUnitConflict.resolution);
      if (quarantined.has(source.assetId)) return;
      if (kind !== "guide") for (const id of [source.assetId, ...(source.linkedAssetIds ?? []), source.answerAssetId]) if (id) ids.add(id);
      documents.push({
        assetId: source.assetId, title: source.originalFileTitle ?? source.documentTitle ?? source.lessonCode ?? source.assetId,
        kind, sourceAnchor: anchor, vocabulary: source.coreVocabulary, grammar: source.keySentencesAndGrammar,
        learningObjectives: source.learningObjectives, homeworkTasks: source.homeworkTasks,
        commonTrapsAndNotes: source.commonTrapsAndNotes,
        phonics: source.phonicsPoints, context: [...(source.crossCurricularPoints ?? []), ...(source.literaturePoints ?? [])],
      });
    };
    const addItems = (sections: Section[], ref: (section: Section, item: Section["items"][number]) => string,
      anchor: RawAnchor, assessment: boolean) => {
      for (const section of sections) {
        const audioAsset = section.audioAssetId ? getAssets([section.audioAssetId])[0] : undefined;
        if (audioAsset) ids.add(audioAsset.assetId);
        const answerBank = /^matching$/i.test(section.sectionTitle ?? "")
          ? [...new Set(section.items.flatMap(item => typeof item.answerKey === "string" && /\s/.test(item.answerKey)
            ? [item.answerKey] : []))] : [];
        for (const item of section.items) {
          const itemRef = ref(section, item);
          const raw = item.sourceAnchor ?? anchor;
          const sourceAnchor = lockAnchor(raw, workId, {
            originalItemNo: raw.originalItemNo ?? item.originalItemNo ?? String(item.itemNo ?? item.itemId),
            quote: raw === anchor ? item.promptText || raw.quote || undefined : raw.quote ?? item.promptText,
          });
          knownItems.set(itemRef, { ...item, itemRef, assessment, sourceAnchor, audioAsset, category: "source",
            options: item.options?.length ? item.options : answerBank.length > 1 ? answerBank : undefined,
            sectionNo: section.sectionNo, sectionInstruction: section.sectionInstruction ?? section.sectionTitle,
            passageOrStimulus: section.passageOrStimulus, listeningTranscript: section.listeningTranscript });
        }
      }
    };
    for (const guide of guides.filter(row => row.unitId === workId)) {
      addDocument(guide, /课后反馈|feedback/i.test(guide.originalFileTitle ?? "") ? "feedback" : "guide");
    }
    for (const worksheet of worksheets.filter(row => row.unitId === workId)) {
      addDocument(worksheet, /课后反馈|feedback/i.test(worksheet.documentTitle ?? "") ? "feedback" : "worksheet");
      if (!quarantined.has(worksheet.assetId)) addItems(worksheet.sections ?? [], (section, item) =>
        `w:${worksheet.documentId}:${worksheet.assetId}:${section.sectionNo}:${item.itemNo}`, worksheet.sourceAnchor, false);
    }
    for (const test of tests.filter(row => row.unitId === workId)) {
      if (quarantined.has(test.testAssetId)) continue;
      const sourceAnchor = lockAnchor(getAssets([test.testAssetId])[0], workId);
      addDocument({ ...test, assetId: test.testAssetId, originalFileTitle: test.testId, sourceAnchor }, "unit_assessment");
      for (const id of [...(test.audioAssetIds ?? []), test.transcriptAssetId]) if (id) ids.add(id);
      addItems(test.sections, (_, item) => `t:${test.testId}:${item.itemId}`, sourceAnchor, true);
    }
    const conflictNotes: Record<string, string> = {};
    for (const entry of conflicts) for (const ref of entry.itemRefs) {
      if (!unresolvedScoring(entry, ref)) continue;
      for (const key of itemKeys(ref, "")) {
        conflictNotes[key] = [conflictNotes[key], entry.findingZh, entry.handlingZh].filter(Boolean).join(" ");
      }
    }
    const items: TextbookItem[] = [];
    for (const [sourceKey, category] of [
      ["readyForTvPractice", "objective"], ["recommendedControlledAdaptations", "adaptation"], ["paperAndOralChecklist", "paper"],
    ] as const) {
      if (!useCurated && category !== "adaptation") continue;
      for (const item of unit.curatedQuestionPool[sourceKey] ?? []) {
        const keys = itemKeys(item.itemRef, item.sourceAnchor.assetId);
        const sourceKey = keys.find(key => knownItems.has(key));
        const source = sourceKey ? knownItems.get(sourceKey) : undefined;
        if (sourceKey) knownItems.delete(sourceKey);
        const { itemRef, itemNo, itemId, sectionNo, promptText, displayPrompt, originalInteractionType,
          sourceAnchor, trustStatus, options, answerKey, linkedUnitKeys, linkedTrapIds,
          sectionInstruction, originalSectionInstruction, passageOrStimulus, stimulusText, listeningTranscript,
          wordBank, letterTiles, tokens, sourceTokens, responseSteps, adaptationDesign, audioAsset,
          originalVisualSource, stimulusAsset, sourceFigure, numericCues, verificationGuidanceZh, hasVisualRequired, visualContextNote } = item;
        const locked = lockAnchor(sourceAnchor, workId, {
          originalItemNo: sourceAnchor.originalItemNo ?? source?.sourceAnchor.originalItemNo ?? String(itemNo ?? itemId ?? itemRef),
          pdfPage: sourceAnchor.pdfPage ?? source?.sourceAnchor.pdfPage ?? undefined,
        });
        for (const ref of [sourceAnchor, audioAsset ?? source?.audioAsset, originalVisualSource, stimulusAsset]) {
          if (ref) ids.add(ref.assetId);
        }
        items.push({
          ...source, itemRef, itemNo, itemId, sectionNo, promptText: promptText ?? source?.promptText, displayPrompt,
          originalInteractionType, sourceAnchor: locked, trustStatus, options: options?.length ? options : source?.options,
          answerKey: answerKey ?? source?.answerKey, linkedUnitKeys: useCurated ? linkedUnitKeys : undefined,
          linkedTrapIds: useCurated ? linkedTrapIds : undefined, category,
          assessment: itemRef.startsWith("t:"), sectionInstruction: sectionInstruction ?? source?.sectionInstruction,
          originalSectionInstruction, passageOrStimulus: passageOrStimulus ?? source?.passageOrStimulus,
          stimulusText, listeningTranscript: listeningTranscript ?? source?.listeningTranscript, wordBank: wordBank ?? source?.wordBank,
          letterTiles, tokens, sourceTokens, responseSteps, adaptationDesign: adaptationDesign && { verificationZh: adaptationDesign.verificationZh },
          audioAsset: audioAsset ?? source?.audioAsset,
          originalVisualSource: originalVisualSource ?? source?.originalVisualSource,
          stimulusAsset: stimulusAsset ?? source?.stimulusAsset, sourceFigure: sourceFigure ?? source?.sourceFigure,
          hasVisualRequired: hasVisualRequired ?? source?.hasVisualRequired, visualContextNote: visualContextNote ?? source?.visualContextNote,
          numericCues, verificationGuidanceZh,
        });
        const note = keys.map(key => conflictNotes[key]).find(Boolean);
        if (note) conflictNotes[itemRef] = note;
      }
    }
    items.push(...knownItems.values());
    // Some conflict lists use the short worksheet reference, while the clean index includes the asset ID.
    for (const item of items) {
      ids.add(item.sourceAnchor.assetId);
      const short = item.itemRef.replace(/:asset_[^:]+:/, ":");
      if (conflictNotes[short]) conflictNotes[item.itemRef] = conflictNotes[short];
    }
    const metadata: TextbookSource = { videos, books, documents, items,
      ...(useCurated ? { legacyKnowledge: unit.tier1KnowledgeUnits, legacyTraps: unit.knownTraps }
        : { syllabusPrototypes: syllabusPrototypes(unit.tier1KnowledgeUnits) }), conflicts: conflictNotes };
    const offline = textbookGuideIds(metadata);
    for (const knowledge of metadata.legacyKnowledge ?? []) {
      for (const anchor of knowledge.sourceAnchors) if (!offline.has(anchor.assetId)) ids.add(anchor.assetId);
    }
    const sourceAnchors: SourceAnchor[] = [
      ...studentBooks.map(book => book.sourceAnchor), ...documents.filter(doc => doc.kind !== "guide").map(doc => doc.sourceAnchor),
      ...videos.map(video => lockAnchor(video, workId, { printedPage: video.pageMarker?.toString() })),
    ];
    return {
      work: { workId, seriesId: "series:pu1", title: unit.unitTitle, order,
        errata: conflicts.map(conflict => ({
          note: `${conflict.findingZh} ${conflict.handlingZh}`,
          sourceAnchor: conflict.sourceAnchors?.[0] && !quarantined.has(conflict.sourceAnchors[0].assetId)
            && ids.has(conflict.sourceAnchors[0].assetId) ? lockAnchor(conflict.sourceAnchors[0], workId) : undefined,
        })) },
      genre: "structured_textbook", resourceAssets: getAssets(ids), sourceAnchors, metadata: { ...metadata },
      misfiledResolutions: [...resolutions.values()],
    };
  });
}
