import type { RawInventory, SeriesPlan, TargetTaskItem } from "@education-software/contracts";
import type { ExecutorKind } from "../v6/pipeline/types.js";
import type { BlueprintTaskDef, MaterialSlotDef, SubjectGenreBlueprint } from "./types.js";

type Steps = TargetTaskItem["plannedSteps"];

function step(capabilityId: string, executor: ExecutorKind, scopeCount: number, reason: string): Steps {
  return scopeCount > 0 ? [{ capabilityId, executor, scopeCount, cachedCount: 0, reason }] : [];
}

function slot(slot: string, label: string, required = false): MaterialSlotDef {
  return { slot, label, required };
}

function ids(plan: SeriesPlan, ...slots: string[]) {
  return new Set(slots.flatMap(key => plan.materialSlots[key]?.assetIds ?? []));
}

function missingWorks(plan: SeriesPlan, slot: string): number {
  const available = ids(plan, slot);
  return plan.works.filter(work => !work.assets.some(asset => asset.assetIds.some(id => available.has(id)))).length;
}

function pages(plan: SeriesPlan, inventory: RawInventory | undefined, ...slots: string[]): Steps {
  const files = ids(plan, ...slots);
  const pdfs = inventory?.assets.filter(a => files.has(a.assetId)) ?? [];
  const scans = pdfs.filter(a => a.pdfTextLayer === "scanned" || a.pdfTextLayer === "empty").length;
  const mixed = pdfs.filter(a => a.pdfTextLayer === "mixed").length;
  return [
    ...step("pdf_text_extract", "local_media", files.size - scans, "提取文字层并清理重复页与版权页"),
    ...step("pdf_page_render", "local_media", scans + mixed, "渲染无文字层的页面"),
    ...step("ocr_page_text", "llm_vision", scans + mixed, "视觉识别扫描页正文"),
  ];
}

function documents(plan: SeriesPlan, inventory: RawInventory | undefined, slots: string[], assessment = false): Steps {
  const files = ids(plan, ...slots);
  const docx = inventory?.assets.filter(a => files.has(a.assetId) && a.mediaKind === "docx").length ?? 0;
  const pdf = files.size - docx;
  return [
    ...step("docx_extract", "local_media", docx, "提取段落与表格"),
    ...step(assessment ? "pdf_text_extract" : "pdf_smart_read", "local_media", pdf, "提取文档内容"),
    ...(assessment ? [
      ...step("pdf_page_render", "local_media", pdf, "渲染试卷题图"),
      ...step("assessment_sheet_extract", "llm_vision", files.size, "拆题并配对答案和听力，冲突题保留纸笔作答"),
    ] : step("document_pedagogy_extract", "llm_text", files.size, "提取教研参考与目标词，不展示原件")),
  ];
}

function transcode(plan: SeriesPlan, inventory?: RawInventory): Steps {
  const videos = ids(plan, "videos");
  const count = inventory?.assets.filter(a => videos.has(a.assetId) && a.videoCompatible === false).length ?? 0;
  return step("video_compat_transcode", "local_media", count, "转码不兼容视频");
}

const confirm: BlueprintTaskDef = {
  taskId: "confirm_structure", title: "确认目录结构与作品骨架", required: true, dependsOn: [], slots: [],
  planSteps: (plan, inventory) => [
    ...step("probe_dir_tree", "local_media", plan.sourceRoots.length, "检查源目录"),
    ...step("probe_pdf_preview", "local_media", inventory?.assets.filter(a => a.mediaKind === "pdf").length ?? 0, "核对目录页"),
    ...step("intake_plan_llm", "llm_text", 1, "核对作品与材料映射"),
  ],
};

function materialize(...dependsOn: string[]): BlueprintTaskDef {
  return {
    taskId: "step0_materialize", title: "标准化底稿物化", required: true, slots: [], dependsOn: ["confirm_structure", ...dependsOn],
    planSteps: plan => step("step0_materialize", "local_media", plan.works.length, "组装并校验 CleanSourceBundle"),
  };
}

function pedagogy(...capabilities: string[]): BlueprintTaskDef {
  return {
    taskId: "step1_pedagogy", title: "单作品教研与知识提取", required: true, slots: [], dependsOn: ["step0_materialize"],
    planSteps: plan => capabilities.flatMap(id => step(id, "llm_vision", plan.works.length, "按作品提取教研信息")),
  };
}

function delivery(...extra: string[]): BlueprintTaskDef[] {
  return [
    {
      taskId: "step2_series_graph", title: "构建系列知识图谱", required: true, slots: [], dependsOn: ["step1_pedagogy"],
      planSteps: plan => {
        const relations = plan.genre === "structured_textbook" ? ["requires", "extends", "combines", "confusable"]
          : plan.genre === "graded_reader" ? ["extends", "combines", "confusable"] : ["confusable"];
        return relations.flatMap(id => step("graph_edge_" + id, "llm_text", 1, "构建系列概念关系"));
      },
    },
    {
      taskId: "step3_shelf_bridge", title: "跨系列图谱桥接与质检", required: true, slots: [], dependsOn: ["step2_series_graph"],
      planSteps: () => step("step3_shelf_bridge", "local_media", 1, "桥接全部系列并生成质检报告"),
    },
    {
      taskId: "publish_incremental", title: "增量发布系列切片", required: true, slots: [], dependsOn: ["step3_shelf_bridge", ...extra],
      planSteps: () => step("publish_incremental", "local_media", 1, "校验切片并增量发布"),
    },
  ];
}

const textbook: SubjectGenreBlueprint = {
  subjectId: "english", genre: "structured_textbook",
  materialSlots: [
    slot("student_book", "学生书 SB", true), slot("activity_book", "活动书 AB"), slot("home_booklet", "Home Booklet"),
    slot("teacher_book", "教师书 TB"), slot("guides", "指引单与反馈"), slot("assessments", "作业纸与测试卷"),
    slot("answer_keys", "答案册"), slot("listening_audio", "听力音频"), slot("videos", "讲解视频"),
  ],
  tasks: [
    confirm,
    {
      taskId: "extract_core_books", title: "提取核心书本正文", required: true, dependsOn: [],
      slots: ["student_book", "activity_book", "home_booklet"],
      fallbackOption: { id: "available_books", label: "跳过缺失的配套册，仅提取现有书本" },
      planSteps: (plan, inventory) => pages(plan, inventory, "student_book", "activity_book", "home_booklet"),
    },
    {
      taskId: "extract_guides", title: "解析教研指引", required: false, dependsOn: [], slots: ["guides"],
      fallbackOption: { id: "use_books", label: "仅参考现有书本或跳过指引解析" },
      planSteps: (plan, inventory) => documents(plan, inventory, ["teacher_book", "guides"]),
    },
    {
      taskId: "extract_assessments", title: "拆题与答案配对", required: false, dependsOn: [], slots: ["assessments", "answer_keys"],
      fallbackOption: { id: "paper_only", label: "缺答案的题保留纸笔作答，无试卷可跳过" },
      planSteps: (plan, inventory) => documents(plan, inventory, ["assessments", "answer_keys"], true),
    },
    {
      taskId: "prepare_videos", title: "处理讲解视频", required: false, dependsOn: [], slots: ["videos"],
      fallbackOption: { id: "no_video", label: "跳过缺失的视频课" },
      planSteps: (plan, inventory) => [
        ...transcode(plan, inventory), ...step("course_video_mapping", "llm_text", ids(plan, "videos").size, "按页码与标题关联单元"),
      ],
    },
    materialize("extract_core_books", "extract_guides", "extract_assessments"),
    pedagogy("course_unit_syllabus", "course_concept_normalization"),
    {
      taskId: "digitize_assessments", title: "习题数字化与听力补音", required: false, dependsOn: ["step2_series_graph"],
      slots: ["assessments", "listening_audio"], fallbackOption: { id: "tts_listening", label: "豆包 TTS 补齐缺失听力，无试卷可跳过" },
      planSteps: (plan, _, context) => {
        const count = ids(plan, "assessments").size;
        return [
          ...step("digitize_assessment_items", "llm_vision", count, "数字化试题并裁切题图"),
          ...(context?.fallbackAccepted ? step("audio_tts_synthesize", "remote_tts", count, "补齐缺失听力") : []),
        ];
      },
    },
    ...delivery("digitize_assessments", "prepare_videos"),
  ],
};

function alignment(chapter: boolean): BlueprintTaskDef {
  const audio = chapter ? "chapter_audio" : "reader_audio";
  return {
    taskId: chapter ? "align_chapter_audio" : "align_reader_audio", title: chapter ? "整本长音频对齐" : "读本朗读音频对齐",
    required: false, slots: [audio], dependsOn: [chapter ? "extract_chapters" : "extract_reader_pages"],
    fallbackOption: { id: "tts_narration", label: "豆包 TTS 合成朗读音频或跳过，仅保留图文" },
    planSteps: (plan, _, context) => {
      const available = ids(plan, audio).size;
      const synthesize = context?.fallbackAccepted ? missingWorks(plan, audio) : 0;
      return [
        ...step("extract_readers", "local_media", plan.works.length, "组装正文与页图"),
        ...step("audio_tts_synthesize", "remote_tts", synthesize, "豆包合成缺失的朗读音频"),
        ...step("audio_align_known_text", "local_align", available + synthesize, "按正文强制对齐逐句时间戳"),
      ];
    },
  };
}

function enrichReader(...dependsOn: string[]): BlueprintTaskDef {
  return {
    taskId: "enrich_reader_pack", title: "逐句翻译与词组释义", required: true,
    dependsOn, slots: [],
    planSteps: plan => [
      ...step("translate_sentences", "llm_text", plan.works.length, "逐句翻译"),
      ...step("extract_word_phrase_gloss", "llm_text", plan.works.length, "提取词与短语释义"),
    ],
  };
}

const reader: SubjectGenreBlueprint = {
  subjectId: "english", genre: "graded_reader",
  materialSlots: [
    slot("reader_pdf", "读本正文 PDF", true), slot("lesson_plans", "教案"), slot("reader_quizzes", "官方 Quiz"),
    slot("reader_audio", "朗读音频"), slot("worksheets", "练习纸"),
  ],
  tasks: [
    confirm,
    {
      taskId: "extract_reader_pages", title: "提取读本正文与页图", required: true, dependsOn: [], slots: ["reader_pdf"],
      planSteps: (plan, inventory) => pages(plan, inventory, "reader_pdf"),
    },
    {
      taskId: "extract_lesson_plans", title: "提取教案目标词", required: false, dependsOn: [], slots: ["lesson_plans"],
      fallbackOption: { id: "targets_from_text", label: "从正文抽取核心词" },
      planSteps: (plan, inventory, context) => [
        ...documents(plan, inventory, ["lesson_plans"]),
        ...(context?.fallbackAccepted ? step("reader_syllabus_targets", "llm_text",
          missingWorks(plan, "lesson_plans"), "从正文抽取核心词") : []),
      ],
    },
    {
      taskId: "extract_reader_quizzes", title: "提取读本测验", required: false, dependsOn: [], slots: ["reader_quizzes"],
      fallbackOption: { id: "quiz_from_text", label: "从正文生成 5 题填空测验" },
      planSteps: (plan, inventory, context) => [
        ...documents(plan, inventory, ["reader_quizzes", "worksheets"], true),
        ...(context?.fallbackAccepted ? step("generate_reader_quiz", "llm_text",
          missingWorks(plan, "reader_quizzes"), "从正文生成 5 题填空测验") : []),
      ],
    },
    materialize("extract_reader_pages", "extract_lesson_plans", "extract_reader_quizzes"),
    alignment(false),
    pedagogy("narrative_story_structure", "narrative_concept_context"),
    enrichReader("extract_reader_pages", "align_reader_audio"),
    ...delivery("enrich_reader_pack"),
  ],
};

const chapter: SubjectGenreBlueprint = {
  subjectId: "english", genre: "chapter_book",
  materialSlots: [slot("chapter_pdf", "章节书正文 PDF", true), slot("chapter_audio", "整本音频")],
  tasks: [
    confirm,
    {
      taskId: "extract_chapters", title: "提取正文并切分章节", required: true, dependsOn: [], slots: ["chapter_pdf"],
      planSteps: (plan, inventory) => [
        ...pages(plan, inventory, "chapter_pdf"),
        ...step("split_chapters", "llm_text", plan.works.length, "按目录和章标题确定章节起止页"),
      ],
    },
    materialize("extract_chapters"), alignment(true),
    pedagogy("narrative_story_structure", "narrative_language_concepts", "narrative_chapter_scaffolds"),
    enrichReader("extract_chapters", "align_chapter_audio"),
    ...delivery("enrich_reader_pack"),
  ],
};

function subtitleSources(plan: SeriesPlan, inventory?: RawInventory) {
  const videos = ids(plan, "videos");
  const subtitles = ids(plan, "subtitles");
  const matched = new Set<string>();
  for (const work of plan.works) {
    if (work.assets.some(a => a.assetIds.some(id => subtitles.has(id)))) {
      for (const asset of work.assets) for (const id of asset.assetIds) if (videos.has(id)) matched.add(id);
    }
  }
  const embedded: string[] = [];
  for (const asset of inventory?.assets ?? []) {
    if (!videos.has(asset.assetId) || matched.has(asset.assetId)) continue;
    if (asset.siblingSubtitleRelPath) matched.add(asset.assetId);
    else if (asset.hasEmbeddedSubtitles) embedded.push(asset.assetId);
  }
  const external = Math.max(subtitles.size, matched.size);
  return { external, embedded, matched, missing: Math.max(0, videos.size - external - embedded.length) };
}

const video: SubjectGenreBlueprint = {
  subjectId: "english", genre: "authentic_video",
  materialSlots: [slot("videos", "剧集视频", true), slot("subtitles", "英文字幕")],
  resolveSlots(plan, inventory) {
    const { matched, embedded, missing } = subtitleSources(plan, inventory);
    if (!matched.size && !embedded.length) return plan.materialSlots;
    return { ...plan.materialSlots, subtitles: {
      status: missing ? "partial" : "present", assetIds: [...matched, ...embedded], note: plan.materialSlots.subtitles?.note,
    } };
  },
  tasks: [
    confirm,
    {
      taskId: "prepare_videos", title: "检查剧集兼容性", required: true, dependsOn: [], slots: ["videos"],
      planSteps: transcode,
    },
    {
      taskId: "prepare_subtitles", title: "字幕清洗与集号核对", required: true, dependsOn: [], slots: ["videos", "subtitles"],
      fallbackOption: { id: "asr", label: "使用豆包或 Whisper ASR 转录无字幕剧集" },
      planSteps: (plan, inventory, context) => {
        const { external, embedded, missing } = subtitleSources(plan, inventory);
        return [
          ...step("extract_embedded_subtitles", "local_media", embedded.length, "抽取内嵌字幕轨"),
          ...step("srt_clean", "local_media", external + embedded.length, "清洗字幕并交叉核对集号"),
          ...(context?.fallbackAccepted ? step("audio_asr_transcribe", "remote_asr", missing, "转录无字幕剧集") : []),
        ];
      },
    },
    materialize("prepare_videos", "prepare_subtitles"), pedagogy("video_scene_clips", "video_language_concepts"),
    ...delivery(),
  ],
};

export const englishBlueprints = [textbook, reader, chapter, video];
