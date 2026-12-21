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

type TaxonomyKind = Exclude<keyof GraphTaxonomies, "versions">;
const { versions, ...tables } = DEFAULT_ENGLISH_TAXONOMIES;
const { phonicsRules, grammarRules, pragmaticsFunctions } = tables;
const rulesById = new Map([...phonicsRules, ...grammarRules, ...pragmaticsFunctions].map(rule => [rule.id, rule]));

export function taxonomyFields(id?: string | null) {
  const rule = id ? rulesById.get(id) : undefined;
  return { taxonomyRuleId: rule?.id, taxonomyGroupId: rule?.groupId };
}

const allowed = Object.fromEntries(Object.entries(tables)
  .map(([kind, values]) => [kind, new Set(values.map(({ id }: { id: string }) => id))])) as Record<TaxonomyKind, Set<string>>;

export function taxonomyIds(kind: TaxonomyKind, ids: readonly string[]): string[] {
  return [...new Set(ids.filter(id => allowed[kind].has(id)))];
}

export function interactionForm(id: string): string {
  if (!allowed.interactionForms.has(id)) throw new Error(`Unknown interaction form: ${id}`);
  return id;
}

const strategyRules: Array<[string, RegExp]> = [
  ["authors_purpose", /^author['’]s purpose/i], ["reality_and_fantasy", /^reality\/fantasy/i],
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

const rulePatterns: Array<[string, RegExp]> = [
  ["negative_sentences", /^negative_be$/], ["prepositions_of_place", /^(?:where_questions_with_place|holiday_place|holiday_location$)/],
  ["wh_questions", /^colour_wh_question$/],
  ["prepositions", /^with_feature$/], ["want_questions", /^want_wants_in_questions/],
  ["dialogue", /^identify_dialogue$/], ["plural_nouns", /^plurals$/],
  ["simple_present", /^present_tense_verbs$/], ["subject_pronouns", /^pronoun_she$/],
  ["proper_nouns", /^proper_nouns_names_of_people$/],
  ["how_old", /^age$|asking_and_stating_age/], ["wh_questions", /^(?:where|who|age_quantity)(?:_|$)/],
  ["be_verb_identity", /^(?:introduce_others|introducing_yourself)/], ["wh_questions", /^asking_and_stating_a_name/],
  ["be_description", /^adjectives_with_be/], ["irregular_plurals", /^sheep_plural$/],
  ["whose_questions", /^(?:ask_)?whose_/],
  ["possessive_adjectives", /^possessive_adjectives_/], ["some_any", /^some_(?:food|any)/],
  ["like_enjoy_ing", /^like_enjoy_/], ["like_questions", /^likes$/],
  ["imperatives", /^imperatives_/], ["prepositions_of_place", /^prepositions_of_place_/],
  ["demonstratives", /^this_these/], ["present_continuous", /^actions$/],
  ["requests", /can_i_have|^requests?$/],
  ["offers", /would_you_like|here_you_are|^offers?$/],
  ["permission", /can_(?:(?:cant_)?for_)?permission|permission.*can|prohibition|^can_holiday$/],
  ["can_ability", /can_(?:for_)?ability|ability.*can|can_short_answer/],
  ["suggestions", /suggestion|^lets(?:_|$)/],
  ["thanking", /^thank_you/], ["apologies", /^sorry$/],
  ["greetings_politeness", /greeting|politeness|excuse_me|whats_your_name/],
  ["like_questions", /do_you_like|does_like/],
  ["like_statements", /^like_likes/], ["want_questions", /^want_wants_questions/],
  ["there_is_are", /^there_(?:is|are|be|negative|affirmative|question|existential)|^existence$/],
  ["have_got_possession", /ha(?:ve|s)_got|ha(?:ve|s)_(?:[a-z]+_){1,4}got|possession/],
  ["present_continuous", /present_continuous|present_participle|^wearing$/],
  ["prepositions_of_place", /in_front_of|next_to|spatial/],
  ["past_simple_narrative", /past_simple|past_tense/],
  ["comparatives", /comparative|ending_er/],
  ["adjectives", /describing_words/], ["be_verb_identity", /^be_verb$/],
  ["action_verbs", /verbs_as_action_words/],
];

export function grammarRuleId(...fields: Array<string | undefined>): string | undefined {
  for (const field of fields) {
    if (!field) continue;
    const prototype = normalizePrototype(field);
    if (allowed.grammarRules.has(prototype) || allowed.pragmaticsFunctions.has(prototype)) return prototype;
    const ruleId = rulePatterns.find(([, rule]) => rule.test(prototype))?.[0];
    if (ruleId) return ruleId;
  }
}

export function grammarSubtype(prototype: string): "pragmatics" | "grammar" {
  return allowed.pragmaticsFunctions.has(grammarRuleId(prototype) ?? "") ? "pragmatics" : "grammar";
}

export function phonicsRuleId(prototype: string): string | undefined {
  if (allowed.phonicsRules.has(prototype)) return prototype;
  if (prototype === "letter_a_food") return "short_a";
  if (prototype === "silent_e_i" || prototype === "long_i") return "i_e";
  const vowel = prototype.match(/^(?:identify_|discriminate_)?short_(?:vowel_)?([aeiou])\1?(?:_|$)/);
  if (vowel) return `short_${vowel[1]}`;
  const family = prototype.match(/^(?:initial_consonant_|final_)([lnrs]_blends)$/);
  if (family) return family[1];
  if (/^word_families_/.test(prototype)) return "word_families";
  if (/^rhyme_/.test(prototype)) return "rhyming_words";
  if (/^vce_pattern_/.test(prototype)) return "vce_pattern";
  if (/^word_awareness_/.test(prototype)) return "word_awareness";
  const consonant = prototype.match(/(?:consonant|initial|final)_([a-z])\1?(?:_sound|_on_the_board|$)/);
  if (consonant) return consonant[1];
  const cluster = prototype.match(/(?:digraph_|blend_|consonant_)([a-z]{2})(?:_blend|_digraph|_sound|$)/);
  if (cluster) return cluster[1];
  return ({
    vowel_digraphs_ee_and_ea: "long_e_digraphs", discriminate_long_vowel_sounds: "long_vowel_sounds",
    vce_long_o_sound: "o_e", blend_phonemes: "phoneme_blending", segment_phonemes: "phoneme_segmentation",
    blend_onset_and_rime: "onset_and_rime", segment_onset_and_rime: "onset_and_rime", segment_syllables: "syllables",
    rhyme: "rhyming_words", produce_rhyme: "rhyming_words", long_e_vowel_digraphs: "long_e_digraphs",
    r_family_blends: "r_blends", l_family_blends: "l_blends", s_family_blends: "s_blends",
    inflectional_ending_s: "ending_s", suffix_ed: "ending_ed", suffix_s: "ending_s", alphabetizing: "alphabetical_order",
  } as Record<string, string>)[prototype];
}

export function canonicalSense(subtype: string, sense: string): string | undefined {
  const key = normalizePrototype(sense);
  return subtype === "lexeme" && /^[a-z]+(?:_[a-z]+)?$/.test(key) && !["none", "default"].includes(key) ? key : undefined;
}

export function chunkContent(prototype: string): string[] {
  return [...new Set(prototype.split("_").filter(word => inferLexicalFeature(word, "lexeme") === "content_word"
    && !/^(up|down|out|off|away|back|him|hers|ours|theirs|been|being)$/.test(word)).map(baseLexeme))];
}

export function inferLexicalFeature(prototype: string, subtype: string): GraphConcept["lexicalFeature"] {
  if (!["lexeme", "sight_word", "chunk"].includes(subtype)) return undefined;
  if (/^(in|on|at|by|above|below|behind|over|under|near|between|beside|next_to|in_front_of|into|across|through|around|inside|outside)$/.test(prototype)) return "spatial_preposition";
  if (/^(and|or|but|so|then|because|if|when|while|although|before|after|however|therefore)$/.test(prototype)) return "logical_connector";
  if (/^(can|could|may|might|must|shall|should|will|would|always|usually|often|sometimes|rarely|never)$/.test(prototype)) return "modal_frequency";
  if (/^(a|an|the|this|that|these|those|i|me|my|you|your|he|she|it|we|they|them|us|his|her|our|their|its|to|of|for|from|with|as|be|am|is|are|was|were|do|does|did|have|has|had|not|some|any|what|which|who|how|there)$/.test(prototype)) return "function_word";
  return "content_word";
}

export function canonicalConcept(subtype: string, prototype: string, displayText: string, sense?: string,
  ruleId?: string | null, meaningBrief?: string, examples?: string[]): GraphConcept {
  const lexical = subtype === "lexeme" || subtype === "sight_word";
  if (subtype === "lexeme") prototype = baseLexeme(prototype);
  return {
    conceptId: canonicalKey("en", subtype, prototype, sense), language: "en", subtype, prototype, sense,
    lexicalFeature: inferLexicalFeature(prototype, subtype), displayText, meaningBrief, examples,
    ...taxonomyFields(ruleId), ...(lexical ? { lemma: baseLexeme(prototype) } : {}),
  };
}

function makeConcept(
  rawSubtype: string, displayText: string,
  options: { prototype?: string; evidence?: string; fallbackEvidence?: string; meaningBrief?: string; ruleId?: string; examples?: string[] } = {},
  inferSense = true,
): GraphConcept {
  const prototype = normalizePrototype(options.prototype ?? displayText);
  let subtype = rawSubtype === "lexeme"
    && /^(?:watch|ride|play|kick|bounce|catch|throw|go|take|look|put|get|have|make|clean|brush|listen|talk)_/.test(prototype)
    ? "chunk" : rawSubtype;
  if (subtype === "grammar") subtype = grammarSubtype(prototype);
  const taxonomyRuleId = options.ruleId ?? (subtype === "phonics" ? phonicsRuleId(prototype)
    : subtype === "chunk" && /^(?:watch_(?:tv|television)|ride_a_(?:bike|bicycle)|play_(?:football|soccer))$/.test(prototype)
    ? "action_verb_collocations" : ["grammar", "pragmatics"].includes(subtype) ? grammarRuleId(prototype, displayText) : undefined);
  const sense = inferSense && subtype === "lexeme"
    ? coarseSense(prototype, options.meaningBrief, options.evidence, displayText, options.fallbackEvidence)
    : undefined;
  return canonicalConcept(subtype, prototype, displayText, sense, taxonomyRuleId, options.meaningBrief, options.examples);
}

export const concept = (subtype: string, displayText: string, options?: Parameters<typeof makeConcept>[2]) =>
  makeConcept(subtype, displayText, options);

// Official source terms keep their deterministic form until the model supplies a sense.
export const sourceConcept: typeof concept = (subtype, displayText, options) =>
  makeConcept(subtype, displayText, options, false);
