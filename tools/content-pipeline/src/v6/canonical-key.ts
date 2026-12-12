import type { GraphConcept, GraphTaxonomies } from "@education-software/contracts/graph-protocol";
import { DEFAULT_ENGLISH_TAXONOMIES } from "@education-software/knowledge-graph";

export function normalizePrototype(text: string): string {
  return text.normalize("NFKC").toLowerCase().replace(/['’]/g, "")
    .replace(/[^\p{L}\p{N}]+/gu, "_").replace(/^_+|_+$/g, "");
}

export function canonicalKey(language: string, subtype: string, prototype: string, sense?: string): string {
  return [language, subtype, prototype, ...(sense ? [sense] : [])].map(normalizePrototype).join(":");
}

// Specific contextual evidence takes precedence over the usual beginner-course sense.
export const POLYSEMY: Record<string, ReadonlyArray<readonly [sense: string, evidence: RegExp]>> = {
  chicken: [["food", /\b(food|fried|roast|dinner|meal|meat|lunch|sandwich|cook\w*|eat chicken)\b|鸡肉/i],
    ["animal", /\b(farm|animals?|hen|birds?|eggs?|cluck\w*|chicks?)\b|小鸡|母鸡|动物|农场/i]],
  watch: [["verb", /\bwatch\w* (?:tv|television|the|me|you|out)|\bverb\b|观看/i],
    ["noun", /\b(wrist|clock|timepiece|a watch|my watch|his watch|her watch|noun)\b|手表/i]],
  play: [["music_theater", /\b(?:play\w* (?:(?:the|a) )?(?:piano|guitar|drums?|violin)|music|theat(?:er|re)|a play|instruments?)\b|弹奏|戏剧/i],
    ["sport_game", /\b(games?|sports?|tennis|soccer|football|basketball|outside|play with)\b|玩耍|运动/i]],
  can: [["permission", /\b(permission|prohibition|may i)\b|\bcan (?:i|we)\b.*\?|许可|允许/i],
    ["ability", /\b(ability|be able|can you|can (?:swim|fly|sing|do))\b|能力|会做/i],
    ["container", /\b(a can of|tin|container)\b|罐头/i]],
  fly: [["insect", /\b(insect|noun|bug|buzz|a fly|the fly|flies are|fly guy)\b|苍蝇/i],
    ["verb", /\b(verb|flown|flew|can fly|to fly|fly away|flying)\b|飞行/i]],
  bat: [["sports", /\b(baseball|cricket|hit|ball|sports?)\b|球棒/i],
    ["animal", /\b(animals?|mammal|cave|wings|nocturnal)\b|蝙蝠/i]],
  park: [["verb", /\bpark(?:ing|ed)? (?:the|my|your|a|his|her) (?:car|truck|van|bike)|\bverb\b|停车/i],
    ["place", /\b(?:in|to|at|the) (?:the )?park\b|\b(playground|garden|noun)\b|公园/i]],
  fish: [["food", /\b(fried|cook\w*|dinner|fish and chips)\b|鱼肉/i],
    ["verb", /\b(go fishing|to fish|fished|verb)\b|钓鱼/i],
    ["animal", /\b(swim\w*|gills|aquarium|fins?|animals?)\b|鱼类/i]],
  duck: [["verb", /\b(duck down|duck your head|ducked|verb)\b|低头|躲避/i],
    ["animal", /\b(pond|quack\w*|ducks?|birds?|animals?)\b|鸭/i]],
  orange: [["color", /\b(colou?r\w*|rainbow|crayon|orange (?:shirt|paint|light))\b|橙色|颜色/i],
    ["fruit", /\b(fruit|apple|juice|peel|eat|food|orange tree)\b|橙子|水果/i]],
  spring: [["season", /\b(season\w*|summer|winter|springtime|flowers?)\b|春天|春季/i],
    ["coil", /\b(coil|metal|spring mattress)\b|弹簧/i], ["verb", /\b(spring up|sprang|sprung|verb)\b|跳跃/i]],
  rock: [["music", /\b(rock music|rock band|rock song)\b|摇滚/i],
    ["verb", /\b(rock back|rock the|rocking chair|verb)\b|摇晃/i],
    ["stone", /\b(stones?|pebbles?|boulders?|cliffs?)\b|岩石|石头/i]],
  pen: [["enclosure", /\b(pigpen|pig pen|animal pen|fence|enclosure)\b|围栏/i],
    ["writing_tool", /\b(pencil|paper|ink|classroom|writ\w*)\b|钢笔|教室/i]],
  ruler: [["leader", /\b(king|queen|reign|royal|monarch)\b|统治者/i],
    ["measuring_tool", /\b(measur\w*|pencil|centimet\w*|classroom)\b|尺子|教室/i]],
  train: [["verb", /\b(train for|train(?:ing)? (?:a|the|to)|trained|coach|verb)\b|训练/i],
    ["vehicle", /\b(rail\w*|station|tracks?|transport|bus)\b|火车/i]],
  star: [["performer", /\b(movie|film|celebrity|famous|actor)\b|明星/i],
    ["celestial", /\b(sky|moon|night|space|planet\w*)\b|星星/i]],
  ring: [["verb", /\b(ring(?:ing)? (?:the|a|again)|rang|rung|verb)\b|响铃/i],
    ["jewelry", /\b(finger|wedding|gold|jewel\w*)\b|戒指/i]],
  light: [["weight", /\b(heavy|lightweight|weigh\w*)\b|轻巧/i],
    ["verb", /\b(light(?:ing)? (?:a|the) (?:candle|fire)|lit|verb)\b|点燃/i],
    ["illumination", /\b(lamp|shine|bright|dark|sunlight|switch)\b|灯|光线/i]],
  match: [["game", /\b(football|soccer|tennis|sports?|tournament)\b|比赛/i],
    ["fire", /\b(matchstick|strike a match|lit a match|fire)\b|火柴/i],
    ["verb", /\b(match (?:the|each)|matching|verb)\b|配对/i]],
};

const defaults: Record<string, string> = {
  chicken: "animal", watch: "verb", play: "sport_game", bat: "animal", park: "place", fish: "animal",
  duck: "animal", orange: "fruit", spring: "season", rock: "stone", pen: "writing_tool", ruler: "measuring_tool",
  train: "vehicle", star: "celestial", ring: "jewelry", light: "illumination",
};

const inflections: Record<string, string> = {
  feet: "foot", teeth: "tooth", children: "child", people: "person", mice: "mouse", geese: "goose",
  men: "man", women: "woman", leaves: "leaf", shelves: "shelf", knives: "knife", wolves: "wolf",
  shoes: "shoe", houses: "house", movies: "movie", cookies: "cookie", pies: "pie", ties: "tie",
  flies: "fly", flew: "fly", flown: "fly", flying: "fly", watched: "watch", watching: "watch",
  played: "play", playing: "play", parked: "park", parking: "park", buses: "bus",
  riding: "ride", rode: "ride", ridden: "ride", running: "run", ran: "run", swimming: "swim",
  swam: "swim", went: "go", gone: "go", came: "come", caught: "catch", threw: "throw",
  grabbed: "grab", grabbing: "grab", won: "win", said: "say", saw: "see", took: "take", found: "find",
  looked: "look", looking: "look", jumped: "jump", jumping: "jump", cleaned: "clean", cleaning: "clean",
  makes: "make", making: "make", made: "make", taking: "take", moving: "move", moved: "move",
  coming: "come", goes: "go", does: "do", doing: "do", did: "do", done: "do",
  gets: "get", got: "get", getting: "get", wants: "want", wanted: "want", wanting: "want",
  asked: "ask", asking: "ask", helped: "help", helping: "help", liked: "like", liking: "like",
  opened: "open", opening: "open", closed: "close", closing: "close", started: "start", starting: "start",
  stopped: "stop", stopping: "stop", clapped: "clap", clapping: "clap", hopped: "hop", hopping: "hop",
  danced: "dance", dancing: "dance", sang: "sing", sung: "sing", singing: "sing", blown: "blow", blew: "blow",
  eaten: "eat", ate: "eat", eating: "eat", brought: "bring", bought: "buy", heard: "hear", seen: "see",
  lived: "live", living: "live", smiled: "smile", smiling: "smile", used: "use", using: "use",
};
const invariant = new Set(`am is are was were has this yes as his its us news gas lens plus minus atlas oats pants shorts jeans
trousers glasses sunglasses scissors clothes maths physics series species downstairs upstairs outdoors indoors towards always
perhaps sometimes besides across afterwards forwards backwards`.split(/\s+/));

export function baseLexeme(prototype: string): string {
  if (Object.hasOwn(inflections, prototype)) return inflections[prototype];
  if (!/^[a-z]+$/.test(prototype) || invariant.has(prototype)) return prototype;
  if (/[^aeiou]ies$/.test(prototype)) return prototype.slice(0, -3) + "y";
  if (/(?:ches|shes|sses|xes|zzes|mangoes|tomatoes|potatoes)$/.test(prototype)) return prototype.slice(0, -2);
  if (prototype.length >= 4 && /[^sui]s$/.test(prototype)) return prototype.slice(0, -1);
  return prototype;
}

export function coarseSense(prototype: string, ...evidence: Array<string | undefined>): string | undefined {
  const base = baseLexeme(prototype);
  for (const field of evidence) {
    const sense = field && POLYSEMY[base]?.find(([, signal]) => signal.test(field))?.[0];
    if (sense) return sense;
  }
  return Object.hasOwn(defaults, base) ? defaults[base] : undefined;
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
  ["farm_animals", /\b(farm|barn|tractor|cows?|hens?|scaredy crow|scarecrow)\b|农场/i],
  ["food_drinks", /\b(food|drink|breakfast|lunch|dinner|hungry|fruit|apple|eats?|taste)\b|食物|饮食/i],
  ["birthday_celebrations", /\b(birthday|party|celebrat\w+|piñata)\b|生日|庆祝/i],
  ["outings_transport", /\b(bus|train|plane|boat|car|trip|travel|zoo|ship|outing)\b|交通|出游/i],
  ["sports_hobbies", /\b(sport\w*|football|soccer|tennis|baseball|race|bike|swim\w*)\b|运动/i],
  ["home_rooms", /\b(home|house|kitchen|bedroom|bathroom|living room|furniture)\b|家居|房间/i],
  ["holidays_weather", /\b(holiday|weather|rain\w*|snow\w*|windy|vacation)\b|假期|天气/i],
  ["nature_seasons", /\b(nature|season\w*|garden|forest|ocean|plants?|trees?|migrat\w*|some birds go)\b|自然|季节/i],
  ["pets_animals", /\b(animals?|pets?|dogs?|cats?|bears?|birds?|crows?|pupp\w*|bunn\w*)\b|动物|宠物/i],
  ["body_health", /\b(health\w*|body|doctor|hospital|exercise|teeth|sick)\b|健康|身体/i],
  ["daily_routines", /\b(routine\w*|using less energy|brush your teeth|get dressed|go to bed|wake up)\b|日常/i],
  ["feelings_manners", /\b(feelings?|sad|angry|sorry|manners|scared|worr\w+)\b|情绪|礼貌/i],
  ["clothes_shopping", /\b(clothes|shop\w*|dress|shoes|boots|shirt)\b|购物|衣服/i],
  ["community_jobs", /\b(firefighter|police|jobs?|community|library|librarian)\b|职业|社区/i],
  ["toys_games", /\b(toys?|games?|dolls?|hide.and.seek|puzzles?)\b|玩具|游戏/i],
  ["numbers_time", /\b(numbers?|count\w*|clock|time)\b|数字|时间/i],
  ["colors_shapes", /\b(colou?rs?|shapes?|rainbow|circle|triangle)\b|颜色|形状/i],
  ["adventure_fantasy", /\b(adventure|magic\w*|monster|dragon|pirate|treasure)\b|冒险|幻想/i],
  ["helping_sharing", /\b(help\w*|shar\w*|rescue|cooperat\w+)\b|分享|帮助/i],
  ["science_discovery", /\b(science|discover\w*|experiments?|machines?|museum|sink or float|energy|electricity|magnets?)\b|科学/i],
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
  ["requests_offers", /can_i_have|would_you_like|here_you_are|\brequests?\b|\boffers?\b/],
  ["can_permission", /can_(?:(?:cant_)?for_)?permission|permission.*can|prohibition|can_holiday|holiday_place_phrases_and_can/],
  ["can_ability", /can_(?:for_)?ability|ability.*can|can_short_answer/],
  ["likes_preferences", /(?:^|_)(?:do_you_like|does_like|likes?|want|wants|preference)(?:_|$)/],
  ["there_is_are", /there_(?:is|are|be|negative|affirmative|question|arent|isnt)|^theres(?:_|$)|(?:is|are)_there|existence/],
  ["have_got_possession", /ha(?:ve|s)_got|have_(?:statement|question)|ha(?:ve|s)_(?:[a-z]+_){1,4}got|(?:it|he|she|they|we|you|i)(?:s|ve|_hasnt|_havent)_got|possession/],
  ["present_continuous", /present_continuous|verb_ing|present_participle|^wearing$|(?:^|_)(?:am|is|are)_[a-z]+ing(?:_|$)/],
  ["prepositions_of_place", /prepositions?|in_front_of|next_to|spatial/],
  ["imperatives_suggestions", /imperative|suggestion|^lets(?:_|$)/],
  ["greetings_politeness", /greeting|politeness|thank_you|excuse_me|^sorry$|whats_your_name/],
  ["possessives_pronouns", /possessive|pronoun|whose/],
  ["wh_questions", /wh_questions?|question_words|^(?:who|where)$|where_questions?/],
  ["yes_no_questions", /yes_no_question|interrogative|question_marks|sentence_types/],
  ["past_simple_narrative", /past_simple|past_tense|quotation_marks|dialogue/],
  ["connectors_cause_sequence", /connector|conjunction/],
  ["comparatives_descriptions", /comparative|adjectives?|describing_words|be_description|with_feature|ending_er/],
  ["be_verb_identity", /be_verb|introduc\w*_(?:yourself|others)|stat\w*_(?:a_)?(?:name|age)|my_name_is|how_old|^age(?:_|$)|simple_(?:subjects|sentences)|complete_sentences|capitalization|(?:exclamation_marks|exclamatory_sentences)/],
  ["plurals_determiners", /plural|determiner|articles?|demonstratives|(?:this|these)_(?:these|that)|^am_are_blind$|some_(?:any|food)|number_agreement|nouns?/],
  ["action_verb_collocations", /action_verb_collocation|^(?:present_tense_)?verbs?(?:_|$)|^verbs_as_action_words/],
  ["daily_routine_chunks", /daily_routine/],
];

export function grammarBucket(...fields: Array<string | undefined>): string | undefined {
  for (const field of fields) {
    if (!field) continue;
    const prototype = normalizePrototype(field);
    const bucket = grammarRules.find(([, rule]) => rule.test(prototype))?.[0];
    if (bucket) return bucket;
  }
}

export function grammarSubtype(prototype: string): "pragmatics" | "grammar" {
  return /^(?:can_i_have|would_you_like|here_you_are|lets|thank_you|excuse_me|sorry|can_permission)(?:_|$)/.test(normalizePrototype(prototype))
    ? "pragmatics" : "grammar";
}

function makeConcept(
  rawSubtype: string, displayText: string,
  options: { prototype?: string; evidence?: string; fallbackEvidence?: string; meaningBrief?: string; bucket?: string; examples?: string[] } = {},
  inferSense = true,
): GraphConcept {
  let prototype = normalizePrototype(options.prototype ?? displayText);
  let subtype = rawSubtype === "lexeme"
    && /^(?:watch|ride|play|kick|bounce|catch|throw|go|take|look|put|get|have|make|clean|brush|listen|talk)_/.test(prototype)
    ? "chunk" : rawSubtype;
  if (subtype !== "phonics" && grammarSubtype(prototype) === "pragmatics") subtype = "pragmatics";
  if (subtype === "lexeme" || subtype === "sight_word") prototype = baseLexeme(prototype);
  const grammarPragmaticsBucketId = options.bucket ?? (subtype === "chunk" && /^(?:watch_(?:tv|television)|ride_a_(?:bike|bicycle)|play_(?:football|soccer))$/.test(prototype)
    ? "action_verb_collocations" : ["grammar", "pragmatics"].includes(subtype) ? grammarBucket(prototype, displayText) : undefined);
  const sense = inferSense && subtype === "lexeme"
    ? coarseSense(prototype, options.meaningBrief, options.evidence, displayText, options.fallbackEvidence)
    : undefined;
  return {
    conceptId: canonicalKey("en", subtype, prototype, sense), language: "en", subtype, prototype, sense,
    displayText, meaningBrief: options.meaningBrief, examples: options.examples, grammarPragmaticsBucketId,
  };
}

export const concept = (subtype: string, displayText: string, options?: Parameters<typeof makeConcept>[2]) =>
  makeConcept(subtype, displayText, options);

// Official source terms keep their deterministic form until the model supplies a sense.
export const sourceConcept: typeof concept = (subtype, displayText, options) =>
  makeConcept(subtype, displayText, options, false);
