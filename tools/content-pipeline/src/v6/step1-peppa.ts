import { Type } from "@sinclair/typebox";
import { addEpisodeAtom, addGoldenClip, setSceneOptions } from "./extract-video.js";
import { quoteKey, type ProfileBuilder } from "./profile.js";
import { lockAnchor, type EpisodeSource } from "./source-data.js";
import { closed, instance, node, nullable, occurrence, setStory, story, term, text, texts, type Pipeline } from "./step1-pipeline.js";
import { checkClips, checkTerms, checkThemes, requireValid } from "./step1-validator.js";

const scenes = Type.Object({
  ...story, discourseProfile: Type.Object({ kind: Type.Literal("video_episode"), scenes: texts,
    coreEvent: text, punchline: nullable }, closed),
  goldenClips: Type.Array(Type.Object({ startCueIndex: Type.Integer(), endCueIndex: Type.Integer(),
    listeningSkillId: text, listeningFocusNote: text, sceneSummary: text }, closed)),
}, closed);
const language = Type.Object({
  concepts: Type.Array(Type.Object({ ...term, ...instance, cueIndex: Type.Integer() }, closed)),
}, closed);

export async function peppa(builder: ProfileBuilder, source: EpisodeSource, { task, path, genre }: Pipeline) {
  const episode = addEpisodeAtom(builder, source);
  const { work } = builder.profile;
  const durationMs = episode.durationMs!;
  const cues = source.cleanedCues.filter(c => !c.isIntro);
  const dialogue = cues.map(({ index, startMs, endMs, text }) => ({ cueIndex: index, startMs, endMs, text }));
  const videoPath = path(source.video);
  const result = await task("peppa_t1_scenes",
    "按场景梳理事件和笑点、延续线。1 主至多 1 次主题，不能因家人常驻就选 family_friends。"
    + "选 3–5 个完整话轮，音画强关联，首尾 cue 包含在内，每段 3000–8000ms，互不重叠。听力焦点仅据文本推断。",
    scenes, ["themes", "listeningSkills"], { dialogue, wordsPerMinute: source.wordsPerMinute }, (row, finalAttempt) => {
      checkThemes(genre, row, finalAttempt);
      checkClips(cues, durationMs, row.goldenClips, finalAttempt);
    }, videoPath ? [{ kind: "video", assetId: source.video.assetId, videoPath, durationMs, cues }] : []);
  setStory(work, result);
  work.discourseProfile = { ...result.discourseProfile, punchline: result.discourseProfile.punchline ?? undefined };
  const clips = result.goldenClips.map((clip, i) => {
    const start = cues.findIndex(c => c.index === clip.startCueIndex);
    const end = cues.findIndex(c => c.index === clip.endCueIndex);
    const atom = addGoldenClip(builder, source, { startMs: cues[start].startMs, endMs: cues[end].endMs,
      quote: cues.slice(start, end + 1).map(c => c.text).join("\n"), focus: clip.listeningFocusNote },
    `cue ${clip.startCueIndex}–${clip.endCueIndex}`, i);
    atom.listeningSkillId = clip.listeningSkillId;
    atom.listeningFocusNote = clip.listeningFocusNote;
    atom.sceneSummary = clip.sceneSummary;
    return atom;
  });
  setSceneOptions(clips);
  const { concepts } = await task("peppa_t2_language",
    "精选 5–8 个高迁移生活常用语、短语动词或实词和 0–2 个反复示范的语用或语法，可返回 []。"
    + "排除寒暄噪音和同词块碎片。节点用原型，实例 surfaceForm 必须是指定 cue中连续逐字的原文子串。可分短语动词如 put your boots on，prototype 为 put_on，surfaceForm 为 put your boots on，collocationTarget 为 boots。",
    language, ["grammarRules", "pragmaticsFunctions"], { dialogue, scenes: result.discourseProfile.scenes,
      clips: result.goldenClips.map(({ startCueIndex, endCueIndex }) => [startCueIndex, endCueIndex]) }, (row, finalAttempt) => {
      checkTerms(genre, row.concepts, false, finalAttempt);
      for (const use of row.concepts) {
        const cue = cues.find(c => c.index === use.cueIndex);
        requireValid(cue && quoteKey(cue.text).includes(quoteKey(use.surfaceForm)), "Invalid cueIndex or surfaceForm: " + use.cueIndex);
      }
    });
  for (const use of concepts) {
    const cue = cues.find(c => c.index === use.cueIndex)!;
    const context = clips.find(({ sourceAnchor: a }) => a.startMs! <= cue.startMs && a.endMs! >= cue.endMs) ?? episode;
    builder.learn(node(use, cue.text), context, lockAnchor(source.transcript, work.workId,
      { startMs: cue.startMs, endMs: cue.endMs, quote: cue.text, originalItemNo: "cue " + cue.index }),
    "clear_authentic_context", 0.9, occurrence(use));
  }
}
