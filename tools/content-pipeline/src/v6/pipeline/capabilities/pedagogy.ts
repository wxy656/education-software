import { Type, type TProperties } from "@sinclair/typebox";
import { closed, instance, narrative, nullable, pageInstance, story, term, text, texts } from "../../step1-schema.js";
import type { AtomicCapability, MaterialInspection } from "../types.js";

const termPrompt = "prototype 用简短英文规范键，lexeme 用词典原形，chunk 用简短短语，grammar / pragmatics / phonics 用简短规则键，映射时与 taxonomyRuleId 一致，不写中文说明。"
  + "sense 仅为多义 lexeme 填有依据的英文粗义项键（如 sport_game、food、animal），其余填 null，不写中文。";

const work = { goal: "pedagogy", mergeMode: "top_level", granularity: "work", requires: [],
  resolveExecutor: () => "llm_text" as const } as const;
const visual = { ...work, resolveExecutor: () => "llm_vision" as const } as const;
const chapter = { ...visual, inputKey: "chapter_pages", requires: ["pageText"],
  applicable: (i: MaterialInspection) => i.genre === "chapter_book" };
const reader = { ...visual, inputKey: "reader_context", requires: ["pageText", "targets"],
  applicable: (i: MaterialInspection) => i.genre === "graded_reader" };
const episode = { ...visual, inputKey: "video_episode", requires: ["transcript", "compatibleVideo"],
  applicable: (i: MaterialInspection) => i.genre === "authentic_video" };
const course = { ...visual, inputKey: "course_unit",
  applicable: (i: MaterialInspection) => i.genre === "structured_textbook" };

export type TeachingCapability = AtomicCapability & { schemaFields: TProperties };

export const chapterStory = { ...chapter, id: "narrative_story_structure", produces: ["story"],
  isSatisfied: i => i.storyReady, taxonomies: ["themes", "strategies"],
  promptFragment: "结合分章插画和逐页正文梳理人物动机、问题与解决，在 events 中明确跨章因果、伏笔、反转与图文反差。"
    + "注明故事延续，1 主至多 1 次主题，勿机械贴 bugs_creatures，选 1–2 个突出阅读策略。",
  schemaFields: { ...story, discourseProfile: narrative, strategyIds: texts },
} satisfies TeachingCapability;

export const chapterLanguage = { ...chapter, id: "narrative_language_concepts", produces: ["concepts"],
  isSatisfied: i => i.conceptsReady, taxonomies: ["grammarRules", "pragmaticsFunctions"],
  promptFragment: termPrompt + "抽取高迁移叙事词块、短语动词和核心扫障词，建议 6–10 个，可少于 6 或为空。禁泛标 past_simple_narrative。"
    + "quote 为指定原页完整引文，surfaceForm 必须是quote中连续逐字的原文子串。可分短语动词如 put your boots on，prototype 为 put_on，surfaceForm 为 put your boots on，collocationTarget 为 boots。",
  schemaFields: { concepts: Type.Array(Type.Object({ ...term, ...pageInstance }, closed)) },
} satisfies TeachingCapability;

export const chapterScaffolds = { ...chapter, id: "narrative_chapter_scaffolds", produces: ["scaffolds"],
  isSatisfied: i => i.scaffoldsReady, taxonomies: [],
  promptFragment: "每章基于原文设计细节确认和因果、伏笔、反转或预测推理问答，给答案要点和口头复述句架，页码限定在本章。",
  schemaFields: { checkpoints: Type.Array(Type.Object({
    chapterNo: Type.Integer(), startPdfPage: Type.Integer(), endPdfPage: Type.Integer(),
    detailCheckQuestionEn: text, causeEffectOrInferenceQuestionEn: text, expectedKeyPointsZh: texts,
    oralRetellPromptEn: text, targetSentenceFrames: texts,
  }, closed)) },
} satisfies TeachingCapability;

export const videoScenes = { ...episode, id: "video_scene_clips", produces: ["scenes"],
  isSatisfied: i => i.scenesReady, taxonomies: ["themes", "listeningSkills"],
  promptFragment: "按场景梳理事件和笑点、延续线。1 主至多 1 次主题，不能因家人常驻就选 family_friends。"
    + "选 3–5 个完整话轮，音画强关联，首尾 cue 包含在内，每段 3000–8000ms，互不重叠。听力焦点仅据文本推断。",
  schemaFields: {
    ...story, discourseProfile: Type.Object({ kind: Type.Literal("video_episode"), scenes: texts,
      coreEvent: text, punchline: nullable }, closed),
    goldenClips: Type.Array(Type.Object({ startCueIndex: Type.Integer(), endCueIndex: Type.Integer(),
      listeningSkillId: text, listeningFocusNote: text, sceneSummary: text }, closed)),
  },
} satisfies TeachingCapability;

export const videoLanguage = { ...episode, id: "video_language_concepts", produces: ["concepts"],
  isSatisfied: i => i.conceptsReady, taxonomies: ["grammarRules", "pragmaticsFunctions"],
  promptFragment: termPrompt + "精选 5–8 个高迁移生活常用语、短语动词或实词和 0–2 个反复示范的语用或语法，可返回 []。"
    + "排除寒暄噪音和同词块碎片。节点用原型，实例 surfaceForm 必须是指定 cue中连续逐字的原文子串。可分短语动词如 put your boots on，prototype 为 put_on，surfaceForm 为 put your boots on，collocationTarget 为 boots。",
  schemaFields: {
    concepts: Type.Array(Type.Object({ ...term, ...instance, cueIndex: Type.Integer() }, closed)),
  },
} satisfies TeachingCapability;

export const readerTargets = { ...work, id: "reader_syllabus_targets", produces: ["targets"],
  inputKey: "reader_plan", applicable: reader.applicable,
  isSatisfied: i => i.conceptsReady, taxonomies: ["phonicsRules", "grammarRules", "strategies"],
  promptFragment: termPrompt + "清除策略字段混入的 PDF 残段。规范官方高频词(sight_word)、故事词/内容词(lexeme)、拼读、构词、语法标点。"
    + "每个词保留完整原词 sourceText，规则引用原文。阅读及理解策略映射到 strategies，缺项放 unmappedStrategies。",
  schemaFields: {
    targets: Type.Array(Type.Object({ ...term, sourceText: text }, closed)), strategyIds: texts, unmappedStrategies: texts,
  },
} satisfies TeachingCapability;

export const readerStory = { ...reader, id: "narrative_story_structure", produces: ["story"],
  isSatisfied: i => i.storyReady, taxonomies: ["themes"],
  promptFragment: "结合去重跨页及插画，区分故事与科普，找隐形角色延续线，1 主至多 1 次主题。",
  schemaFields: {
    ...story, discourseProfile: Type.Union([narrative, Type.Object({ kind: Type.Literal("nonfiction"),
      topic: text, mainIdea: text, supportingDetails: texts, structure: text }, closed)]),
  },
} satisfies TeachingCapability;

export const readerContext = { ...reader, id: "narrative_concept_context", produces: ["concepts"],
  isSatisfied: i => i.conceptsReady, taxonomies: ["grammarRules"],
  promptFragment: termPrompt + "逐页引用目标词真实搭配及跨页重复句型 chunks。surfaceForm 必须是 quote 中连续逐字的原文子串。无正文则不编引文。",
  schemaFields: {
    instances: Type.Array(Type.Object({ conceptId: text, ...pageInstance }, closed)),
    chunks: Type.Array(Type.Object({ ...term, subtype: Type.Literal("chunk"), ...pageInstance }, closed)),
  },
} satisfies TeachingCapability;

export const readerAttribution = { ...reader, id: "assessment_concept_attribution", produces: ["attributions"],
  applicable: i => reader.applicable(i) && i.hasAssessments,
  isSatisfied: i => i.assessmentConceptsTagged, taxonomies: ["strategies"],
  promptFragment: "对每个 Quiz、Q6、Worksheet 按 atomId 归因到给定目标 conceptId 与策略。",
  schemaFields: {
    attributions: Type.Array(Type.Object({ atomId: text, conceptIds: texts, strategyIds: texts }, closed)),
  },
} satisfies TeachingCapability;

export const courseSyllabus = { ...course, id: "course_unit_syllabus", produces: ["syllabus"],
  isSatisfied: i => i.syllabusReady, taxonomies: [],
  promptFragment: "合并同单元官方教材与机构指引/反馈，提炼单元故事线。将 guides[].vocabulary 和 homePages 图解词典中的每个核心词或词块各列为一个目标，"
    + "每个语法句型、语用功能、拼读规则也分别列为独立目标。每条注明原始 assetId 和对应 examples，不把整份文档概括成一句中文。"
    + "不将练习答案、词库（wordBanks）、拼读例词作为新授要求。",
  schemaFields: {
    discourseProfile: Type.Object({ kind: Type.Literal("textbook_unit"), topic: text, objectives: texts }, closed),
    storyline: nullable, targets: Type.Array(Type.Object({ assetId: text, displayText: text, examples: texts }, closed)),
  },
} satisfies TeachingCapability;

export const courseConcepts = { ...course, id: "course_concept_normalization", produces: ["concepts"],
  requires: ["syllabus"], canCoGenerateWith: ["course_unit_syllabus"],
  isSatisfied: i => i.conceptsReady, taxonomies: ["themes", "phonicsRules", "grammarRules", "pragmaticsFunctions"],
  promptFragment: termPrompt + "结合 SB 核心页、目标及例句拆分规范知识点，targetIndex 为 targets 从 0 开始的下标。"
    + "映射拼读、语法和语用标尺。prototype 用简短英文规范键，grammar / pragmatics / phonics 用简短规则键（已映射则用 taxonomyRuleId），不用整句。"
    + "sense 仅为多义 lexeme 填英文粗义项键，其余填 null。meaningBrief 用中文。选 1 主至多 2 次主题。",
  schemaFields: {
    ...story, concepts: Type.Array(Type.Object({ ...term, targetIndex: Type.Integer() }, closed)),
  },
} satisfies TeachingCapability;

export const courseVideos = { ...work, id: "course_video_mapping", produces: ["bindings"],
  inputKey: "course_videos", requires: ["concepts"], applicable: i => course.applicable(i) && i.hasVideo,
  isSatisfied: i => i.videoMappingReady, taxonomies: [],
  promptFragment: "依据视频标题、页码和时长，将每段视频映射到本单元实际讲授的知识点。仅使用给定 ID，依据不足时留空。",
  schemaFields: { bindings: Type.Array(Type.Object({ atomId: text, conceptIds: texts }, closed)) },
} satisfies TeachingCapability;

export const courseItems = { ...visual, id: "tag_assessment_concepts", produces: ["assessmentConceptsTagged"],
  granularity: "item_batch", batchSize: 25, inputKey: "course_items", requires: ["concepts"],
  applicable: i => course.applicable(i) && i.hasAssessments,
  isSatisfied: i => i.assessmentConceptsTagged, taxonomies: ["skillDimensions"],
  promptFragment: "逐题给出考查的规范 conceptIds、能力维度与题面依据，无匹配用空数组。"
    + "仅从有实证的题目提炼易错点，每条易错点必须同时关联本批 itemRefs 和给定 concepts 中至少 1 个 conceptId；若题目未匹配给定 concepts 则不要生成该易错点。",
  schemaFields: {
    links: Type.Array(Type.Object({ itemRef: text, conceptIds: texts, skillDimensionIds: texts, evidence: text }, closed)),
    traps: Type.Array(Type.Object({ itemRefs: texts, conceptIds: texts, description: text, exampleWrong: nullable,
      exampleRight: nullable, remediationGuidance: nullable }, closed)),
  },
} satisfies TeachingCapability;

const relations = [
  ["requires", "requires", "Only strictly necessary logical prerequisites, prerequisite → dependent."],
  ["extends", "extends", "Knowledge progression, base → extended, e.g. short_i → i_e, present_continuous_statement → present_continuous_wh, be_verb_identity → be_description."],
  ["combines", "combines_with", "Confirm only valid rule → instance pairs. Reject pronunciation exceptions like give or live /ɪ/ for i_e and bread for long-e ea."],
  ["confusable", "confusable_with", "Keep only genuinely learner-confusable pairs from the supplied channels."],
] as const;

export const edgeCapabilities = relations.map(([id, type, prompt]) => ({
  ...work, id: "graph_edge_" + id, goal: "knowledge_graph", inputKey: "series_concepts", granularity: "series",
  requires: ["concepts"], produces: [type],
  applicable: i => i.seriesConceptCount > 1 && (type === "confusable_with" || i.genre === "structured_textbook"
    || (type !== "requires" && i.genre === "graded_reader")),
  isSatisfied: i => i.edgeTypes.includes(type),
  promptFragment: type + ": " + prompt,
  schemaFields: { [type]: Type.Array(Type.Object({ fromId: text, toId: text }, closed)) },
} satisfies AtomicCapability));

export const pedagogyCapabilities: AtomicCapability[] = [
  chapterStory, chapterLanguage, chapterScaffolds, videoScenes, videoLanguage,
  readerTargets, readerStory, readerContext, readerAttribution,
  courseSyllabus, courseConcepts, courseVideos, ...edgeCapabilities,
];
