import type { GraphConcept } from "./graph-protocol.js";

export const ENGLISH_GRAMMAR_LINES = [
  { lineId: "ring_core", title: "中心核心环", color: "#334155" },
  { lineId: "line_verbs", title: "东·蓝线【动词与时态线】", color: "#2563eb" },
  { lineId: "line_nouns", title: "北·绿线【名词与限定修饰线】", color: "#16a34a" },
  { lineId: "line_modals", title: "西·橙线【情态/祈使/存在线】", color: "#ea580c" },
  { lineId: "line_questions", title: "南·青线【疑问词与从句线】", color: "#0891b2" },
  { lineId: "line_prepositions", title: "东南·紫线【介词与搭配线】", color: "#7c3aed" },
] as const;

function platform(code: "A" | "B" | "C" | "D", title: string, formula: string, canonicalPrototype: string,
  matchPrototypes: string[] = [], matchRules: string[] = []) {
  return { code, title, formula, canonicalPrototype, matchPrototypes: [canonicalPrototype, ...matchPrototypes], matchRules };
}

function station(stationId: string, title: string, lineId: typeof ENGLISH_GRAMMAR_LINES[number]["lineId"],
  angleDeg: number, ring: number, relatedStationIds: string[], platforms: ReturnType<typeof platform>[]) {
  return {
    stationId, title, lineId, coords: { angleDeg, ring }, relatedStationIds,
    ...(ring < 2 ? { tier: "core", zone: 1 } as const : { tier: "extension", zone: 2 } as const),
    platforms: platforms.map(p => ({ ...p, platformId: stationId + ":" + p.code })),
  };
}

export const ENGLISH_GRAMMAR_STATIONS = [
  station("be_verb", "be 动词 (am/is/are)", "ring_core", 0, 0.35, ["subject_pronouns", "there_is_are"], [
    platform("A", "介绍身份与缩写", "I’m / He’s / She’s / They’re + 名词", "be_verb_identity", ["be_verb", "introduce_others", "introducing_yourself_and_others"], ["linking_verbs"]),
    platform("B", "描述特征", "主语 + be (+ not) + 形容词", "be_description", ["adjectives_with_be_affirmative_and_negative_statements"], ["adjectives"]),
    platform("C", "be 动词否定与问答", "isn’t / aren’t · Is it …? — Yes, it is.", "negative_be", ["yes_no_question"], ["negative_sentences", "yes_no_questions"]),
  ]),
  station("subject_pronouns", "人称代词主格", "ring_core", 180, 0.35, ["possessives"], [
    platform("A", "主格与 be 搭配", "I am / you, we, they are / he, she, it is", "subject_pronouns", ["who_questions_and_he_she_pronouns"], ["pronouns", "personal_pronouns"]),
  ]),
  station("have_got", "have / has got", "line_verbs", 0, 1.05, ["there_is_are"], [
    platform("A", "拥有的肯定句", "I/they have got … / he/she/it has got …", "have_got_affirmative", ["have_got_plural", "its_got_long_ears", "possession"], ["have_got_possession"]),
    platform("B", "拥有的否定句", "主语 + haven’t / hasn’t got + 名词", "have_got_negative", ["have_got_havent_got", "it_hasnt_got_small_feet"]),
    platform("C", "询问是否拥有", "Have/Has … got …? — Yes, I have. / No, he hasn’t.", "have_got_question", ["have_got_has_got_affirmative_negative_questions_and_short_answers"]),
  ]),
  station("simple_present_like_want", "一般现在时 (like / want)", "line_verbs", 0, 1.45, ["present_continuous"], [
    platform("A", "喜好与需求的肯定句", "主语 + like(s) / want(s) + …", "like_statements", [], ["want_statements", "simple_present", "third_person_s", "verbs", "action_verbs", "subject_verb_agreement"]),
    platform("B", "喜好与需求的否定句", "主语 + don’t / doesn’t + like / want + …", "like_likes_and_dont_like_doesnt_like", ["like_negative", "want_negative"]),
    platform("C", "询问喜好与需求", "Do/Does … like/want …? — Yes, I do. / No, she doesn’t.", "like_questions", ["do_you_like", "does_like", "what_do_you_like"], ["want_questions"]),
    platform("D", "表达活动爱好", "like / enjoy + V-ing", "like_enjoy_ing", ["like_enjoy_verb_ing_agreement"]),
  ]),
  station("present_continuous", "现在进行时 (be + V-ing)", "line_verbs", 0, 1.85, ["be_verb", "simple_present_like_want"], [
    platform("A", "现在进行时肯定句", "主语 + am/is/are + V-ing", "present_continuous_statement", ["present_continuous_be_verb_ing", "present_continuous_and_clothes"], ["present_continuous"]),
    platform("B", "现在进行时一般疑问句", "Is/Are … V-ing? — Yes, I am. / No, he isn’t.", "present_continuous_yes_no", ["present_continuous_yes_no_questions_and_short_answers"]),
    platform("C", "现在进行时特殊疑问句", "What + be + 主语 + doing / wearing?", "present_continuous_wh", ["wearing", "present_continuous_clothing", "present_continuous_be_verb_ing_wh_question_forms_and_answers_by_grammatical_person"]),
    platform("D", "动词的 -ing 形式", "直接加 -ing / 去 e 加 -ing / 双写尾字母加 -ing", "verb_ing_form"),
  ]),
  station("nouns_plurals", "名词单复数 & a / an", "line_nouns", -90, 1.05, ["some_any"], [
    platform("A", "规则复数与冠词", "It is a/an + 单数名词 / They are + 复数名词", "plurals_determiners", [], ["nouns", "common_nouns", "singular_nouns", "plural_nouns", "collective_nouns", "articles", "indefinite_articles"]),
    platform("B", "单复数同形与不规则复数", "one sheep → two sheep / foot → feet", "irregular_plurals", ["sheep_plural"]),
  ]),
  station("demonstratives", "指示代词 (this/that/these/those)", "line_nouns", -90, 1.32, ["nouns_plurals"], [
    platform("A", "远近与单复数指代", "What’s this/that? / What are these/those?", "demonstratives", ["this_these_and_singular_plural_nouns"]),
    platform("B", "指示代词搭配名词", "this/that + 单数名词 / these/those + 复数名词", "imperatives_with_demonstratives", ["demonstratives_with_nouns"]),
  ]),
  station("possessives", "物主代词 & 's 所有格", "line_nouns", -90, 1.58, ["subject_pronouns", "whose_how"], [
    platform("A", "形容词性物主代词", "my/your/his/her/its/our/their + 名词", "possessive_adjectives", ["possessive_adjectives_and_possessive_s"], ["possessive_pronouns"]),
    platform("B", "名词所有格", "Jim’s bike / Jim and Jenny’s house", "possessive_s", [], ["possessive_nouns"]),
  ]),
  station("some_any", "数量限定词 (some / any)", "line_nouns", -90, 1.85, ["there_is_are", "nouns_plurals"], [
    platform("A", "some 与 any 的用法", "肯定句用 some，否定句和疑问句常用 any", "some_any", [], ["quantifiers"]),
    platform("B", "可数与不可数名词搭配", "some + 不可数或复数名词 / a(an) + 单数名词", "some_food", ["some_any_with_countable_and_uncountable_nouns"]),
  ]),
  station("there_is_are", "There is / There are", "line_modals", 180, 1.05, ["have_got", "prepositions_place"], [
    platform("A", "表达存在", "There is a … / There are …", "there_affirmative", ["there_be", "theres_a_car", "there_are_two_lorries"], ["there_is_are"]),
    platform("B", "否定存在", "There isn’t / aren’t + 名词", "there_negative", ["there_arent_any_new_animals", "there_isnt_a_train", "there_arent_any_shops"]),
    platform("C", "询问是否存在", "Is/Are there …? — Yes, there is. / No, there aren’t.", "there_question", ["are_there_any_animals", "yes_there_are_no_there_arent"], ["short_answers"]),
  ]),
  station("can_cant", "can / can't", "line_modals", 180, 1.45, ["imperatives_lets"], [
    platform("A", "表达能力", "can/can’t + 动词原形 / Can you …?", "can_ability", ["can_short_answer"]),
    platform("B", "询问许可与规则", "Can we …? — Yes, you can. / You can’t … here.", "holiday_place_phrases_and_can_cant", ["can_permission", "can_holiday"], ["permission"]),
  ]),
  station("imperatives_lets", "祈使句 & Let's", "line_modals", 180, 1.85, ["can_cant"], [
    platform("A", "祈使句", "Look at / Put / Clean / Don’t + 动词原形 …", "imperatives"),
    platform("B", "提出建议", "Let’s + 动词原形", "lets_verb", ["lets"], ["suggestions"]),
  ]),
  station("wh_basic", "特殊疑问词 (What/Who/Where)", "line_questions", 90, 1.05, ["whose_how"], [
    platform("A", "询问事物与颜色", "What’s …? / What colour + be + 主语?", "wh_questions", ["what", "question_words", "colour_wh_question", "asking_and_stating_a_name"]),
    platform("B", "询问人物", "Who’s he/she? / Who are they?", "who"),
    platform("C", "询问位置", "Where’s …? / Where are …?", "where"),
  ]),
  station("whose_how", "Whose / How old / How many", "line_questions", 90, 1.65, ["possessives", "there_is_are"], [
    platform("A", "询问归属", "Whose … is this / are these?", "whose_questions", ["whose_question", "whose_car_is_that"]),
    platform("B", "询问年龄", "How old + be + 主语?", "how_old", ["age", "asking_and_stating_age"]),
    platform("C", "询问数量", "How many … are there?", "how_many", ["age_quantity"]),
  ]),
  station("prepositions_place", "方位介词 & 特征介词", "line_prepositions", 45, 1.35, ["there_is_are"], [
    platform("A", "基础方位介词", "in / on / under / next to + 地点", "prepositions_of_place", ["where_questions_with_place_prepositions"], ["prepositions"]),
    platform("B", "进阶方位介词", "in front of / between … and … / behind", "prepositions_of_place_in_front_of_between_behind"),
    platform("C", "特征介词", "名词 + with + 特征", "with_feature"),
  ]),
  station("past_simple", "一般过去时", "line_verbs", 0, 2.35, ["simple_present_like_want"], [
    platform("A", "一般过去时", "主语 + 动词过去式（-ed 或不规则变化）", "past_simple_narrative", ["past_simple"], ["regular_past", "irregular_past"]),
  ]),
  station("future_will", "一般将来时 (will)", "line_verbs", 0, 2.65, ["simple_present_like_want"], [
    platform("A", "一般将来时", "主语 + will + 动词原形", "future_tense", ["future_will"]),
  ]),
  station("must_have_to", "must not / have to", "line_modals", 180, 2.45, ["can_cant"], [
    platform("A", "表达禁止", "must not + 动词原形", "must_not"),
    platform("B", "表达义务", "have to + 动词原形", "have_to"),
  ]),
  station("comparatives", "比较级", "line_nouns", -90, 2.45, ["be_verb"], [
    platform("A", "形容词比较级", "形容词-er / more + 形容词 + than …", "comparatives"),
  ]),
];

type Rule = Pick<GraphConcept, "prototype" | "taxonomyRuleId" | "taxonomyGroupId">;
const platforms = ENGLISH_GRAMMAR_STATIONS.flatMap(station => station.platforms.map(platform => ({ station, platform })));
const matches = new Map(platforms.flatMap(entry =>
  [...entry.platform.matchPrototypes, ...entry.platform.matchRules].map(id => [id, entry] as const)));

export function resolveEnglishGrammarStation({ prototype, taxonomyRuleId }: Rule) {
  return matches.get(prototype) ?? (taxonomyRuleId ? matches.get(taxonomyRuleId) : undefined);
}

const excluded = new Set([
  "capitalization", "capitalization_and_punctuation", "sentence_capitalization", "proper_noun_capitalization", "proper_nouns",
  "punctuation", "periods", "question_marks", "exclamation_marks", "quotation_marks", "commas", "comma_after_introductory_words",
  "commas_in_series", "apostrophes", "contractions", "dialogue", "sentence_types", "simple_sentences", "simple_subjects",
  "predicates", "complete_sentences", "declarative_sentences", "exclamatory_sentences", "interrogative_sentences",
  "compound_sentences", "recognize_question", "number_words",
]);

export function isExcludedAtlasGrammar({ prototype, taxonomyRuleId, taxonomyGroupId }: Rule) {
  return taxonomyGroupId === "mechanics" || excluded.has(prototype) || excluded.has(taxonomyRuleId ?? "");
}

export const ENGLISH_PRAGMATIC_OVERLAYS = [
  { overlayId: "introductions", title: "问候介绍", stationIds: ["be_verb", "subject_pronouns", "wh_basic", "whose_how"] },
  { overlayId: "ordering", title: "点餐请求", stationIds: ["can_cant", "some_any", "simple_present_like_want"] },
  { overlayId: "permission", title: "询问许可与规则", stationIds: ["can_cant", "imperatives_lets", "must_have_to"] },
  { overlayId: "suggestions", title: "提建议", stationIds: ["imperatives_lets", "can_cant"] },
  { overlayId: "preferences", title: "谈论爱好与需求", stationIds: ["simple_present_like_want", "have_got"] },
  { overlayId: "description", title: "描述特征与位置", stationIds: ["be_verb", "have_got", "there_is_are", "prepositions_place"] },
] as const;

const wordWork: Record<string, string> = {
  compound_words: "复合词", suffixes: "后缀", prefixes: "前缀", inflectional_endings: "屈折词尾",
  ending_ed: "过去式词尾", ending_ing: "动词词尾", ending_s: "词尾变化", ending_es: "词尾变化",
  synonyms: "同义词", antonyms: "反义词", rhyming_words: "押韵词", word_families: "同韵词族",
  silent_letters: "不发音字母", initial_sounds: "词首音", final_sounds: "词尾音", medial_sounds: "词中音",
  names_spelling: "姓名拼写", homophones: "同音异义词", syllables: "音节", open_syllables: "开音节",
  closed_syllables: "闭音节", onset_and_rime: "音节首音与韵基", double_consonants: "双写辅音",
  alliteration: "头韵", onomatopoeia: "拟声词", phoneme_isolation: "分辨音素", phoneme_substitution: "替换音素",
  phoneme_deletion: "删除音素", sion: "名词后缀",
};
const soundGroups: Record<string, string> = {
  short_vowel: "短元音", long_vowel_magic_e: "魔法 e", vowel_team: "元音组合", digraph: "辅音字母组合",
  blend: "辅音连缀", single_consonant: "单辅音", r_controlled: "r 控制元音",
};
const symbols: Record<string, string> = {
  short_a: "a → /æ/", short_e: "e → /e/", short_i: "i → /ɪ/", short_o: "o → /ɒ/", short_u: "u → /ʌ/",
  a_e: "a_e → /eɪ/", e_e: "e_e → /iː/", i_e: "i_e → /aɪ/", o_e: "o_e → /əʊ/", u_e: "u_e → /juː/ 或 /uː/",
  vce_pattern: "元音 + 辅音 + e", long_vowel_sounds: "/eɪ/ /iː/ /aɪ/ /əʊ/ /juː/", long_e_digraphs: "ee / ea → /iː/",
  ai: "ai → /eɪ/", ou: "ou → /aʊ/", ea: "ea → /iː/ 或 /e/", ee: "ee → /iː/",
  ch: "ch → /tʃ/", sh: "sh → /ʃ/", ng: "ng → /ŋ/", nk: "nk → /ŋk/", j: "j → /dʒ/",
  sion: "-sion → /ʒən/ 或 /ʃən/", k_spellings: "c / k / ck → /k/",
  l_blends: "bl / cl / fl / gl / pl / sl", r_blends: "br / cr / dr / fr / gr / pr / tr",
  s_blends: "sc / sk / sl / sm / sn / sp / st", n_blends: "nd / nk / nt",
  ending_ed: "-ed", ending_ing: "-ing", ending_s: "-s", ending_es: "-es",
  c: "c → /k/ 或 /s/", g: "g → /ɡ/ 或 /dʒ/", q: "qu → /kw/", x: "x → /ks/", y: "y → /j/",
  hard_c: "c → /k/", soft_c: "c → /s/", hard_g: "g → /ɡ/", soft_g: "g → /dʒ/",
  th_voiced: "th → /ð/", th_unvoiced: "th → /θ/", oo_long: "oo → /uː/", oo_short: "oo → /ʊ/", ea_short_e: "ea → /e/",
};
const soundAliases: Record<string, string> = {
  pr_blends: "pr", sh_blend: "sh", letter_a_food: "short_a", medial_long_vowel_sounds: "long_vowel_sounds",
};

export function classifyEnglishPhonics({ prototype, taxonomyRuleId, taxonomyGroupId }: Rule) {
  const ruleId = soundAliases[prototype] ?? taxonomyRuleId ?? prototype.replace(/^initial_([a-z])$/, "$1");
  const word = wordWork[ruleId];
  const group = word ? "word_work" : "phonics_sound";
  let groupId = taxonomyGroupId;
  if (word) groupId = "word_structure";
  else if (ruleId.startsWith("short_")) groupId = "short_vowel";
  else if (/^[aeiou]_e$|^vce_pattern$/.test(ruleId)) groupId = "long_vowel_magic_e";
  else if (/^[a-z]$|^k_spellings$|^(hard|soft)_[cg]$/.test(ruleId)) groupId = "single_consonant";
  else if (/^(ch|sh|th|th_voiced|th_unvoiced|wh|ph|ck|ng|qu|kn|wr|tch|dge)$/.test(ruleId)) groupId = "digraph";
  else if (/^(ar|er|ir|or|ur|air|ear|are|ore)$/.test(ruleId)) groupId = "r_controlled";
  else if (/^[bcdfghjklmnpqrstvwxyz]{2,3}$|_blends$/.test(ruleId)) groupId = "blend";
  else if (!groupId || ruleId === "long_vowel_sounds") groupId = "vowel_team";
  const title = word ?? (ruleId === "long_vowel_sounds" ? "长元音" : soundGroups[groupId]);
  const symbol = symbols[ruleId] ?? (groupId === "single_consonant" && ruleId.length === 1 ? ruleId + " → /" + ruleId + "/" : ruleId.replaceAll("_", " "));
  return { group, groupId, ruleId, title, symbol, displayText: title + " · " + symbol } as const;
}

export const ENGLISH_CORE_VOCAB_THEMES = [
  { clusterId: "numbers_colors", title: "数字与颜色", themeIds: ["numbers_time", "colors_shapes"] },
  { clusterId: "school_classroom", title: "校园学习", themeIds: ["school_classroom"] },
  { clusterId: "family_body", title: "家庭与身体", themeIds: ["family_friends", "body_health"] },
  { clusterId: "farm_animals", title: "农场与动物", themeIds: ["farm_animals", "pets_animals"] },
  { clusterId: "food_drinks", title: "食物与饮料", themeIds: ["food_drinks", "cooking_baking"] },
  { clusterId: "toys_birthday", title: "玩具与生日", themeIds: ["toys_games", "birthday_celebrations"] },
  { clusterId: "outings_transport", title: "出行与交通", themeIds: ["outings_transport"] },
  { clusterId: "sports_actions", title: "运动与动作", themeIds: ["sports_hobbies", "music_art", "parks_playgrounds"] },
  { clusterId: "home_rooms", title: "家居与房间", themeIds: ["home_rooms"] },
  { clusterId: "clothes_holidays", title: "衣物与假期", themeIds: ["holidays_weather", "clothes_shopping", "nature_seasons"] },
];

export function mapThemeToCoreCluster(themeId: string) {
  return ENGLISH_CORE_VOCAB_THEMES.find(c => c.clusterId === themeId || c.themeIds.includes(themeId))?.clusterId;
}

export const PU1_WORK_CORE_CLUSTER = Object.fromEntries(ENGLISH_CORE_VOCAB_THEMES.map((c, i) => ["pu1_u" + i, c.clusterId]));

export const ENGLISH_EXTENSION_THEME_LABELS: Record<string, string> = {
  daily_routines: "日常作息", feelings_manners: "情绪与礼仪", community_jobs: "社区与职业", adventure_fantasy: "冒险与幻想",
  helping_sharing: "互助与分享", science_discovery: "科学探索", bedtime_sleep: "睡前与睡眠", bugs_creatures: "昆虫与小生物",
  problem_solving: "解决问题", story_humor: "趣味故事", space_exploration: "太空探索",
};
