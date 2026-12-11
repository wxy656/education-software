import type { GraphConcept, GraphTaxonomies } from "@education-software/contracts/graph-protocol";
import { DEFAULT_ENGLISH_TAXONOMIES } from "@education-software/knowledge-graph";

export function normalizePrototype(text: string): string {
  return text.normalize("NFKC").toLowerCase().replace(/['’]/g, "")
    .replace(/[^\p{L}\p{N}]+/gu, "_").replace(/^_+|_+$/g, "");
}

export function canonicalKey(language: string, subtype: string, prototype: string, sense?: string): string {
  return [language, subtype, prototype, ...(sense ? [sense] : [])].map(normalizePrototype).join(":");
}

// Signals are ordered from the most specific to the least specific sense.
export const POLYSEMY: Record<string, ReadonlyArray<readonly [sense: string, evidence: RegExp]>> = {
  chicken: [["food", /\b(eat|food|cook|cooked|fried|roast|dinner|meal|meat|lunch|sandwich)\b|鸡肉/i],
    ["animal", /\b(farm|animal|hen|bird|egg|cluck|live|chicks?)\b|小鸡|母鸡|动物/i]],
  watch: [["noun", /\b(wrist|clock|timepiece|a watch|my watch|his watch|her watch|noun)\b|手表/i],
    ["verb", /\b(watch(?:ing)? (?:tv|television|the|me|you)|look|view|verb)\b|观看/i]],
  play: [["music_theater", /\b(music|piano|guitar|drum|theat(?:er|re)|a play|instrument)\b|弹奏|戏剧/i],
    ["sport_game", /\b(game|sport|tennis|soccer|football|basketball|outside|with)\b|玩|运动/i]],
  can: [["permission", /\b(permission|prohibition|may i|can (?:i|we)\b.*\?)|许可|允许/i],
    ["ability", /\b(ability|be able|can you|can (?:swim|fly|sing|do))\b|能力|会做/i]],
  fly: [["insect", /\b(insect|noun|bug|buzz|a fly|the fly|flies are)\b|苍蝇/i],
    ["verb", /\b(verb|flown|flew|can fly|to fly|fly away|flying)\b|飞行/i]],
  bat: [["sports", /\b(baseball|cricket|hit|ball|sport)\b|球棒/i],
    ["animal", /\b(animal|mammal|cave|wings|nocturnal)\b|蝙蝠/i]],
  park: [["verb", /\b(park(?:ing|ed)? (?:the|my|your|a|his|her) (?:car|truck|van|bike)|verb)\b|停车/i],
    ["place", /\b(in|to|at|playground|garden|noun)\b|公园/i]],
};

const inflections: Record<string, string> = {
  flies: "fly", flew: "fly", flown: "fly", flying: "fly", watched: "watch", watching: "watch",
  watches: "watch", chickens: "chicken", plays: "play", played: "play", playing: "play",
  bats: "bat", parked: "park", parking: "park", parks: "park",
  riding: "ride", rode: "ride", ridden: "ride", running: "run", ran: "run", swimming: "swim",
  swam: "swim", went: "go", gone: "go", came: "come", caught: "catch", threw: "throw",
  grabbed: "grab", grabbing: "grab", won: "win", said: "say", saw: "see", took: "take", found: "find",
  looked: "look", looking: "look", jumped: "jump", jumping: "jump", cleaned: "clean", cleaning: "clean",
};

export const baseLexeme = (prototype: string) => inflections[prototype] ?? prototype;

export function coarseSense(prototype: string, evidence: string): string | undefined {
  return POLYSEMY[baseLexeme(prototype)]?.find(([, signal]) => signal.test(evidence))?.[0];
}

type TaxonomyKind = keyof GraphTaxonomies;
const allowed = Object.fromEntries(Object.entries(DEFAULT_ENGLISH_TAXONOMIES)
  .map(([kind, values]) => [kind, new Set(values.map(({ id }: { id: string }) => id))])) as Record<TaxonomyKind, Set<string>>;

export function taxonomyIds(kind: TaxonomyKind, ids: readonly string[]): string[] {
  return [...new Set(ids.filter(id => allowed[kind].has(id)))];
}

export function interactionForm(id: string): string {
  if (!allowed.interactionForms.has(id)) throw new Error(`Unknown interaction form: ${id}`);
  return id;
}

const strategyRules: Array<[string, RegExp]> = [
  ["retell", /^retell/i], ["sequence", /\bsequence\b/i], ["cause_and_effect", /cause.and.effect/i],
  ["analyze_characters", /analy[sz]e characters|^identify characters\s*$/i],
  ["compare_and_contrast", /compare.and.contrast/i], ["main_idea_and_details", /main idea/i],
  ["make_predictions", /predict/i], ["make_inferences", /infer|draw conclusions/i],
  ["ask_and_answer_questions", /ask and answer questions/i], ["visualize", /^visuali[sz]e/i],
  ["connect_to_prior_knowledge", /prior knowledge/i], ["classify_information", /classify|categori[sz]e/i],
  ["identify_setting", /^identify setting/i], ["problem_and_solution", /problem and solution/i],
  ["fact_or_opinion", /fact or opinion/i], ["story_elements", /story elements|characters,? setting/i],
];

export function strategiesFor(...fields: Array<string | undefined>): string[] {
  return taxonomyIds("strategies", fields.flatMap(field => field
    ? [normalizePrototype(field), ...strategyRules.filter(([, rule]) => rule.test(field)).map(([id]) => id)]
    : []));
}

const themeRules: Array<[string, RegExp]> = [
  ["school_classroom", /\b(school|classroom|teacher|lesson)\b|学校|课堂/i],
  ["family_friends", /\b(family|friends?|mum(?:my)?|parents|brother|sister|cousin)\b|朋友|家人/i],
  ["farm_animals", /\b(farm|barn|tractor|cow|hen)\b|农场/i],
  ["food_drinks", /\b(food|drink|breakfast|lunch|dinner|hungry|fruit|apple|eats?|taste)\b|食物|饮食/i],
  ["birthday_celebrations", /\b(birthday|party|celebrat\w+|piñata)\b|生日|庆祝/i],
  ["outings_transport", /\b(bus|train|plane|boat|car|trip|travel|zoo|ship|outing)\b|交通|出游/i],
  ["sports_hobbies", /\b(sport\w*|football|soccer|tennis|baseball|race|bike|swim\w*)\b|运动/i],
  ["home_rooms", /\b(home|house|kitchen|bedroom|bathroom|living room|furniture)\b|家居|房间/i],
  ["holidays_weather", /\b(holiday|weather|rain\w*|snow\w*|windy|vacation)\b|假期|天气/i],
  ["nature_seasons", /\b(nature|season\w*|garden|forest|ocean|plants?|trees?)\b|自然|季节/i],
  ["pets_animals", /\b(animals?|pets?|dogs?|cats?|bears?|pupp\w*|bunn\w*)\b|动物|宠物/i],
  ["body_health", /\b(health\w*|body|doctor|hospital|exercise|teeth|sick)\b|健康|身体/i],
  ["daily_routines", /\b(routine\w*|brush your teeth|get dressed|go to bed|wake up)\b|日常/i],
  ["feelings_manners", /\b(feelings?|sad|angry|sorry|manners|scared|worr\w+)\b|情绪|礼貌/i],
  ["clothes_shopping", /\b(clothes|shop\w*|dress|shoes|boots|shirt)\b|购物|衣服/i],
  ["community_jobs", /\b(firefighter|police|jobs?|community|library|librarian)\b|职业|社区/i],
  ["toys_games", /\b(toys?|games?|dolls?|hide.and.seek|puzzles?)\b|玩具|游戏/i],
  ["numbers_time", /\b(numbers?|count\w*|clock|time)\b|数字|时间/i],
  ["colors_shapes", /\b(colou?rs?|shapes?|rainbow|circle|triangle)\b|颜色|形状/i],
  ["adventure_fantasy", /\b(adventure|magic\w*|monster|dragon|pirate|treasure)\b|冒险|幻想/i],
  ["helping_sharing", /\b(help\w*|shar\w*|rescue|cooperat\w+)\b|分享|帮助/i],
  ["science_discovery", /\b(science|discover\w*|experiment|machine|museum)\b|科学/i],
  ["music_art", /\b(music|songs?|sing\w*|art|paint\w*|instruments?)\b|音乐|艺术/i],
  ["bedtime_sleep", /\b(bedtime|sleep\w*|dream\w*)\b|睡眠/i],
  ["cooking_baking", /\b(cook\w*|bake\w*|baking|recipe|cake)\b|烹饪/i],
  ["parks_playgrounds", /\b(park|playground|swing|seesaw|slide|puddles?)\b|公园/i],
  ["bugs_creatures", /\b(bugs?|insects?|fly guy|butterfl\w*|spiders?|worms?)\b|昆虫/i],
  ["problem_solving", /\b(solve\w*|problem\w*|lost|missing|search\w*)\b|解决问题/i],
  ["story_humor", /\b(funny|humou?r|joke\w*|silly)\b|幽默/i],
  ["space_exploration", /\b(astronaut|moon|space|planet\w*|rocket)\b|太空/i],
];

export function themesFor(...fields: Array<string | undefined>): string[] {
  const source = fields.filter(Boolean).join(" ");
  return taxonomyIds("themes", themeRules.filter(([, rule]) => rule.test(source)).map(([id]) => id));
}

const grammarRules: Array<[string, RegExp]> = [
  ["can_permission", /can.permission|permission.*can|prohibition/i],
  ["can_ability", /can.ability|ability.*can|can.short.answer/i],
  ["present_continuous", /present.continuous|verb.ing|present participle/i],
  ["there_is_are", /there.(?:is|are|negative|affirmative)|existence/i],
  ["have_got_possession", /ha(?:ve|s).got|possession with have/i],
  ["be_verb_identity", /be.verb|introduc\w* (?:yourself|others)|stat\w* (?:a name|age)|my name is|how old/i],
  ["prepositions_of_place", /preposition\w* of place|\bin front of\b|\bnext to\b|spatial/i],
  ["imperatives_suggestions", /imperative|suggestion|let.s \+/i],
  ["wh_questions", /wh.question|question words/i], ["yes_no_questions", /yes.no.question/i],
  ["past_simple_narrative", /past.simple|past.tense/i], ["connectors_cause_sequence", /connector|conjunction/i],
  ["possessives_pronouns", /possessive|pronoun/i], ["plurals_determiners", /plural|determiner|articles?\b/i],
  ["likes_preferences", /preference|likes? and dislikes/i], ["greetings_politeness", /greeting|politeness/i],
  ["requests_offers", /request|offer/i], ["comparatives_descriptions", /comparative|adjective/i],
  ["action_verb_collocations", /action.verb.collocation/i], ["daily_routine_chunks", /daily.routine/i],
];

export function grammarBucket(...fields: Array<string | undefined>): string | undefined {
  const source = fields.filter(Boolean).join(" ");
  return grammarRules.find(([id, rule]) => allowed.grammarPragmaticsBuckets.has(id) && rule.test(source))?.[0];
}

export function concept(
  rawSubtype: string, displayText: string,
  options: { prototype?: string; evidence?: string; meaningBrief?: string; bucket?: string; examples?: string[] } = {},
): GraphConcept {
  const prototype = normalizePrototype(options.prototype ?? displayText);
  const subtype = rawSubtype === "lexeme"
    && /^(?:watch|ride|play|kick|bounce|catch|throw|go|take|look|put|get|have|make|clean|brush|listen|talk)_/.test(prototype)
    ? "chunk" : rawSubtype;
  const grammarPragmaticsBucketId = options.bucket ?? (subtype === "chunk" && /^(?:watch_(?:tv|television)|ride_a_(?:bike|bicycle)|play_(?:football|soccer))$/.test(prototype)
    ? "action_verb_collocations" : grammarBucket(prototype));
  const sense = subtype === "lexeme"
    ? coarseSense(prototype, [displayText, options.evidence, options.meaningBrief].filter(Boolean).join(" "))
    : undefined;
  return {
    conceptId: canonicalKey("en", subtype, prototype, sense), language: "en", subtype, prototype, sense,
    displayText, meaningBrief: options.meaningBrief, examples: options.examples, grammarPragmaticsBucketId,
  };
}
