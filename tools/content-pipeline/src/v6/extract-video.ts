import type { LearningAtom } from "@education-software/contracts/graph-protocol";
import { baseLexeme, concept, normalizePrototype, taxonomyIds, themesFor } from "./canonical-key.js";
import { detectNames, type ProfileBuilder, quoteKey, wordsIn } from "./profile.js";
import { lockAnchor, type Cue, type EpisodeSource } from "./source-data.js";

const characters = ["Peppa", "George", "Mummy Pig", "Daddy Pig", "Granny Pig", "Grandpa Pig", "Suzy Sheep", "Rebecca Rabbit",
  "Miss Rabbit", "Danny Dog", "Pedro Pony", "Candy Cat", "Zoe Zebra", "Emily Elephant", "Freddy Fox", "Madame Gazelle",
  "Granddad Dog", "Mr Bull", "Mr Potato", "Ginger", "Richard Rabbit", "Edmond Elephant", "Chloe", "Polly Parrot"];
const actionChunks = [
  /\b(?:watch(?:ing)? (?:TV|television)|rid(?:e|ing) a (?:bike|bicycle)|play(?:ing)? (?:soccer|football))\b/gi,
  /\b(?:jump(?:ing)? (?:up and down|in (?:the )?muddy puddles)|look(?:ing)? for|look after|look at (?:this|that)|go(?:ing)? to bed)\b/gi,
  /\b(?:put (?:on|away) (?:your |the )?\w+|pick(?:ing)? up|turn(?:ing)? (?:on|off)|take(?:s|n)? (?:off|turns)|come (?:on|here|back|along))\b/gi,
  /\b(?:wait a minute|just a moment|here we go|there you are|well done|of course|good idea|don't worry|that's right|thank you(?: very much)?)\b/gi,
  /\b(?:let me \w+|(?:have|has) a (?:go|look|rest)|(?:have|having) fun|ready to \w+|time (?:for|to) \w+)\b/gi,
  /\b(?:can (?:i|we) \w+|would you like(?: to)?|do you (?:want|like)|what are you doing|are you all right|how about \w+)\b/gi,
  /\b(?:up and down|over and over|all the way|at the moment|in front of|on the way|in a minute|for a while|a little bit)\b/gi,
];
const topicWords = /\b(puddle|bubble|boots?|rain|garden|mud|pig|toy|teddy|bike|bicycle|castle|birthday|school|swim|bath|bathroom|kitchen|ball|dinosaur|picnic|duck|boat|train|snow|wind|tree|beach|zoo|chicken|watch|play|park|fly|bat)\b/gi;

type Window = { startMs: number; endMs: number; quote: string; first: number; last: number; score: number };
const overlap = (a: Window, b: Window) => a.startMs < b.endMs && b.startMs < a.endMs;
const terminal = /[.!?][”"'’)]*$/;
const intro = /^(?:i'm peppa pig|this is my little brother|this is mummy pig|and this is daddy pig|peppa pig)[.!?]?/i;
const badEnd = /(?:[,;:–—-]|\b(?:and|or|the|a|to|with|but|because|of))$/i;

function goldenWindows(cues: readonly Cue[], duration: number): Window[] {
  const candidates: Window[] = [];
  for (let first = 0; first < cues.length; first++) {
    const start = cues[first];
    if (start.startMs < 0 || intro.test(start.text.trim()) || /^\s*[[♪(]/.test(start.text)) continue;
    if (first > 0 && !terminal.test(cues[first - 1].text.trim())
      && !/^[A-Z“"‘']/.test(start.text.trim())) continue;
    for (let last = first; last < cues.length; last++) {
      const end = cues[last];
      const length = end.endMs - start.startMs;
      if (length > 8000 || end.endMs > duration || last > first && end.startMs - cues[last - 1].endMs > 1000) break;
      if (length < 3000 || badEnd.test(end.text.trim())) continue;
      const quote = cues.slice(first, last + 1).map(cue => cue.text).join("\n");
      const count = wordsIn(quote).length;
      const endsUtterance = terminal.test(end.text.trim()) || !cues[last + 1]
        || cues[last + 1].startMs - end.endMs > 450 && /^[A-Z“"‘']/.test(cues[last + 1].text.trim());
      if (count < 5 || !endsUtterance || length / 1000 / count > 1.3) continue;
      const rich = actionChunks.reduce((score, rule) => score + [...quote.matchAll(rule)].length, 0);
      if (/\b(?:peppa pig\.|this is mummy pig|this is daddy pig)\b/i.test(quote) && start.startMs < 22000) continue;
      candidates.push({
        startMs: start.startMs, endMs: end.endMs, quote, first, last,
        score: Math.min(count, 18) + 4 * rich + (quote.includes("?") ? 4 : 0) + (terminal.test(end.text.trim()) ? 3 : 0)
          - (last - first) - Math.abs(length - 5200) / 1000,
      });
    }
  }
  const chosen: Window[] = [];
  for (const candidate of candidates.sort((a, b) => b.score - a.score || a.startMs - b.startMs)) {
    if (chosen.length === 5) break;
    if (!chosen.some(window => overlap(window, candidate) || quoteKey(window.quote) === quoteKey(candidate.quote))) chosen.push(candidate);
  }
  if (chosen.length < 3) throw new Error(`Only ${chosen.length} complete 3–8 second utterances were found`);
  return chosen.sort((a, b) => a.startMs - b.startMs);
}

function chunkPrototype(surface: string): string {
  return surface.replace(/^watching /i, "watch ").replace(/^riding /i, "ride ").replace(/^playing /i, "play ")
    .replace(/^jumping /i, "jump ").replace(/^looking /i, "look ").replace(/^going /i, "go ");
}

function episodeSynopsis(source: EpisodeSource): string | undefined {
  if (source.synopsis) return source.synopsis;
  const body = source.cleanedCues.filter(cue => cue.startMs >= 15000);
  const action = body.find(cue => /^(?:peppa|george|mummy pig|daddy pig|granny pig|grandpa pig|today|it is)\b/i.test(cue.text)
    && wordsIn(cue.text).length >= 5 && terminal.test(cue.text.trim()));
  return action?.text ?? body.find(cue => wordsIn(cue.text).length >= 6 && terminal.test(cue.text.trim()))?.text;
}

export function extractVideo(builder: ProfileBuilder, source: EpisodeSource): void {
  const { profile, atom, asset, learn } = builder;
  const { work } = profile;
  const cues = source.cleanedCues;
  const text = source.fullText ?? cues.map(cue => cue.text).join("\n");
  const duration = asset(source.video.assetId).durationMs;
  if (!duration) throw new Error(`Missing video duration: ${work.workId}`);
  work.durationMs = duration;
  work.wordCount = source.wordCount ?? wordsIn(text).length;
  work.mediaStatus = "ready";
  work.storyUniverse = "Peppa Pig";
  work.characters = detectNames(text, characters);
  work.synopsis = episodeSynopsis(source);
  work.themeIds = themesFor(work.title, work.synopsis, text);
  work.skillDimensionIds = taxonomyIds("skillDimensions", ["listening_comprehension", "oral_expression"]);
  const episode = atom("episode_full", "episode_full", "video_lesson_watch", lockAnchor(source.video, work.workId,
    { startMs: 0, endMs: duration }), { title: work.title, wordCount: work.wordCount, durationMs: duration, mediaStatus: "ready" });
  const anchors = (ref: EpisodeSource["video"], startMs: number, endMs: number, quote: string, locator: string) =>
    lockAnchor(ref, work.workId, { startMs, endMs, quote, originalItemNo: locator });
  const clips: Array<{ window: Window; atom: LearningAtom }> = [];
  for (const [index, window] of goldenWindows(cues, duration).entries()) {
    const clipId = `${work.workId}_golden_${index + 1}`;
    const folder = `prepared-media/peppa/${work.seriesId.replace(/^series:/, "")}/${clipId}`;
    const locator = `cue ${cues[window.first].index}–${cues[window.last].index}`;
    const sourceAnchor = anchors(source.video, window.startMs, window.endMs, window.quote, locator);
    clips.push({ window, atom: atom(clipId, "golden_audio_clip", "audio_scene_choice", sourceAnchor, {
      title: `Original audio ${index + 1}`, origin: "ai_derived", durationMs: window.endMs - window.startMs,
      wordCount: wordsIn(window.quote).length, mediaStatus: "unverified",
      preparedMediaSlices: [{ sourceAnchor, startMs: window.startMs, endMs: window.endMs,
        audioRelPath: `${folder}.mp3`, keyframeRelPath: `${folder}.webp`, audioSyncStatus: source.audioSyncStatus }],
    }) });
  }
  const cueAtom = (cue: Cue) => clips.find(({ window }) => cue.startMs >= window.startMs && cue.endMs <= window.endMs)?.atom ?? episode;
  const cueAnchor = (cue: Cue) => anchors(source.transcript, cue.startMs, cue.endMs, cue.text, `cue ${cue.index}`);
  const use = (subtype: string, display: string, cue: Cue, prototype?: string, bucket?: string) =>
    learn(concept(subtype, display, { prototype, bucket, evidence: cue.text, examples: [cue.text] }),
      cueAtom(cue), cueAnchor(cue), "clear_authentic_context");

  const candidates = new Map<string, { display: string; cue: Cue; score: number }>();
  for (const cue of cues.filter(cue => cue.startMs >= 14000 && cue.endMs <= duration)) {
    const matched = actionChunks.flatMap(regex => [...quoteKey(cue.text).matchAll(regex)].map(match => match[0]));
    for (const display of matched) {
      const key = normalizePrototype(chunkPrototype(display));
      if (!candidates.has(key)) candidates.set(key, { display, cue, score: 20 + wordsIn(display).length });
    }
    for (const sentence of cue.text.match(/[^.!?]+[.!?]+/g) ?? []) {
      const display = sentence.trim();
      const length = wordsIn(display).length;
      if (length < 2 || length > 7 || /^\s*[[♪(]/.test(display)) continue;
      const key = normalizePrototype(display);
      if (!candidates.has(key)) candidates.set(key, { display, cue, score: 9 - Math.abs(length - 4) + (display.includes("?") ? 1 : 0) });
    }
  }
  const chosen = [...candidates.values()].sort((a, b) => b.score - a.score || a.cue.startMs - b.cue.startMs).slice(0, 8);
  for (const { display, cue } of chosen) {
    const bucket = /^(?:watch|rid(?:e|ing)|play)/i.test(display) ? "action_verb_collocations" : undefined;
    use("chunk", display, cue, chunkPrototype(display), bucket);
  }

  const lexemes = new Set<string>();
  const live = new Set<string>();
  const grammar = [
    ["pragmatics", "can_permission", "can_permission", /\bcan (?:i|we)\b[^?.!]*\?/i],
    ["grammar", "can_ability", "can_ability", /\b(?:can you|(?:he|she|they|i|we) can(?:not|['’]t)?)\s+(?:swim|fly|sing|see|do|hear|ride|run|jump)\b/i],
    ["grammar", "present_continuous_statement", "present_continuous", /(?:\b(?:am|is|are)|['’](?:m|s|re))\s+\w+ing\b/i],
    ["grammar", "there_is_are", "there_is_are", /\bthere (?:is|are)\b|\bthere['’]s\b/i],
    ["grammar", "past_simple_narrative", "past_simple_narrative", /\b(?:went|had|saw|said|found|made|thought|took|was|were)\b/i],
    ["pragmatics", "lets_suggestion", "imperatives_suggestions", /\blet['’]s\s+\w+/i],
    ["pragmatics", "would_you_like", "requests_offers", /\bwould you like\b/i],
    ["pragmatics", "thank_you", "greetings_politeness", /\bthank you\b/i],
  ] as const;
  for (const cue of cues.filter(cue => cue.startMs >= 14000 && cue.endMs <= duration)) {
    for (const match of cue.text.matchAll(topicWords)) {
      const prototype = baseLexeme(normalizePrototype(match[0]));
      const found = concept("lexeme", match[0], { prototype, evidence: cue.text });
      if (lexemes.size < 12 && !lexemes.has(found.conceptId)) {
        lexemes.add(found.conceptId);
        use("lexeme", match[0], cue, prototype);
      }
    }
    for (const [subtype, prototype, bucket, rule] of grammar) {
      const hit = cue.text.match(rule)?.[0];
      if (hit && !live.has(prototype)) {
        live.add(prototype);
        use(subtype, hit, cue, prototype, bucket);
      }
    }
  }
  if (lexemes.size < 3) {
    for (const { cue } of chosen) {
      const word = wordsIn(work.title).find(word => word.length >= 4 && wordsIn(cue.text.toLowerCase()).some(token => token === word.toLowerCase()));
      if (word && !lexemes.has(word)) {
        lexemes.add(word);
        use("lexeme", word, cue);
      }
    }
  }
}
