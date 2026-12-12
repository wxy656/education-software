import type { GraphTaxonomies } from "@education-software/contracts/graph-protocol";

function entries(labels: Record<string, string>): GraphTaxonomies["themes"] {
  const table = Object.entries(labels).map(([id, label]) => Object.freeze({ id, label }));
  Object.freeze(table);
  return table;
}

function rules(groups: Record<string, string>, parents: Record<string, string> = {}): GraphTaxonomies["grammarRules"] {
  const table = Object.entries(groups).flatMap(([groupId, ids]) => ids.split(/\s+/).map(id => Object.freeze({
    id, label: id.replaceAll("_", " "), groupId, ...(parents[id] && { parentId: parents[id] }),
  })));
  Object.freeze(table);
  return table;
}

const tables = {
  themes: entries({
    school_classroom: "School and the classroom",
    family_friends: "Family and friends",
    farm_animals: "Farm animals",
    food_drinks: "Food and drinks",
    birthday_celebrations: "Birthdays and celebrations",
    outings_transport: "Outings and transport",
    sports_hobbies: "Sports and hobbies",
    home_rooms: "Home and rooms",
    holidays_weather: "Holidays and weather",
    nature_seasons: "Nature and seasons",
    pets_animals: "Pets and animals",
    body_health: "Body and health",
    daily_routines: "Daily routines",
    feelings_manners: "Feelings and manners",
    clothes_shopping: "Clothes and shopping",
    community_jobs: "Community and jobs",
    toys_games: "Toys and games",
    numbers_time: "Numbers and time",
    colors_shapes: "Colors and shapes",
    adventure_fantasy: "Adventure and fantasy",
    helping_sharing: "Helping and sharing",
    science_discovery: "Science and discovery",
    music_art: "Music and art",
    bedtime_sleep: "Bedtime and sleep",
    cooking_baking: "Cooking and baking",
    parks_playgrounds: "Parks and playgrounds",
    bugs_creatures: "Bugs and small creatures",
    problem_solving: "Problem solving",
    story_humor: "Story humor",
    space_exploration: "Space exploration",
  }),
  skillDimensions: entries({
    listening_comprehension: "Listening comprehension",
    decoding_reading: "Decoding and reading",
    oral_expression: "Oral expression",
    written_spelling: "Writing and spelling",
  }),
  strategies: entries({
    authors_purpose: "Author's purpose",
    reality_and_fantasy: "Reality and fantasy",
    retell: "Retell",
    sequence: "Sequence",
    cause_and_effect: "Cause and effect",
    analyze_characters: "Analyze characters",
    compare_and_contrast: "Compare and contrast",
    main_idea_and_details: "Main idea and details",
    make_predictions: "Make predictions",
    make_inferences: "Make inferences",
    ask_and_answer_questions: "Ask and answer questions",
    visualize: "Visualize",
    connect_to_prior_knowledge: "Connect to prior knowledge",
    classify_information: "Classify information",
    identify_setting: "Identify setting",
    problem_and_solution: "Problem and solution",
    fact_or_opinion: "Fact or opinion",
    story_elements: "Story elements",
  }),
  interactionForms: entries({
    single_choice: "Single choice",
    true_false: "True or false",
    audio_picture_match: "Match audio to a picture",
    audio_scene_choice: "Listen and choose a scene",
    word_card_reorder: "Reorder word cards",
    picture_write_word: "Write a word from a picture",
    fill_in_blank: "Fill in the blank",
    match_pairs: "Match pairs",
    listen_tick_or_color: "Listen and tick or color",
    reading_comprehension_qa: "Reading comprehension questions",
    sentence_writing: "Write a sentence",
    oral_retell: "Retell aloud",
    story_read_aloud: "Read a story aloud",
    video_lesson_watch: "Watch a video lesson",
  }),
  phonicsRules: rules({
    single_consonant: "b c d f g h j k l m n p q r s t v w x y z hard_c soft_c hard_g soft_g",
    short_vowel: "short_a short_e short_i short_o short_u",
    long_vowel_magic_e: "vce_pattern a_e e_e i_e o_e u_e",
    digraph: "ch sh th th_voiced th_unvoiced wh ph ck ng qu kn wr tch dge",
    blend: "l_blends r_blends s_blends n_blends bl cl fl gl pl sl br cr dr fr gr pr tr sc sk sm sn sp st sw tw spr str scr spl nd nt mp nk ft ld lt",
    vowel_team: "long_e_digraphs ai ay ea ee ei ey ie igh oa oe ow oo oo_long oo_short ou oi oy au aw ew ue ui ea_short_e",
    r_controlled: "ar er ir or ur air ear are ore",
    phonological_awareness: "rhyming_words initial_sounds final_sounds medial_sounds syllables onset_and_rime " +
      "sound_discrimination long_vowel_sounds word_awareness phoneme_blending phoneme_segmentation blend_and_segment_phonemes phoneme_isolation phoneme_substitution phoneme_deletion alliteration",
    word_structure: "compound_words alphabetical_order antonyms synonyms onomatopoeia prefixes suffixes inflectional_endings double_consonants " +
      "silent_letters word_families open_syllables closed_syllables ending_ing ending_ed ending_s ending_es sion names_spelling k_spellings",
  }),
  grammarRules: rules({
    nouns: "nouns common_nouns proper_nouns singular_nouns plural_nouns irregular_plurals possessive_s possessive_nouns collective_nouns",
    pronouns: "pronouns subject_pronouns object_pronouns possessive_pronouns personal_pronouns possessive_adjectives",
    determiners: "articles definite_article indefinite_articles demonstratives some_any quantifiers plurals_determiners",
    verbs: "verbs action_verbs helping_verbs linking_verbs be_verb_identity be_description have_got_possession have_got_question " +
      "have_got_affirmative have_got_negative can_ability subject_verb_agreement action_verb_collocations like_enjoy_ing",
    tense_aspect: "simple_present third_person_s present_continuous present_continuous_statement present_continuous_wh " +
      "present_continuous_yes_no verb_ing_form past_simple_narrative regular_past irregular_past future_tense",
    modifiers: "adjectives adverbs prepositions frequency_adverbs comparatives superlatives prepositions_of_place prepositions_of_time",
    sentence_structure: "simple_sentences simple_subjects predicates complete_sentences compound_sentences there_is_are imperatives " +
      "negative_sentences declarative_sentences exclamatory_sentences interrogative_sentences sentence_types " +
      "like_statements like_questions want_statements want_questions",
    questions: "wh_questions yes_no_questions whose_questions short_answers how_many how_old",
    connectors: "conjunctions connectors_cause_sequence coordinating_conjunctions",
    mechanics: "capitalization capitalization_and_punctuation sentence_capitalization proper_noun_capitalization punctuation periods question_marks " +
      "exclamation_marks quotation_marks commas commas_in_series apostrophes contractions dialogue",
  }, {
    action_verbs: "verbs", prepositions_of_place: "prepositions", prepositions_of_time: "prepositions",
    have_got_question: "have_got_possession", have_got_affirmative: "have_got_possession",
    have_got_negative: "have_got_possession", present_continuous_statement: "present_continuous",
    present_continuous_wh: "present_continuous", present_continuous_yes_no: "present_continuous",
    irregular_plurals: "plural_nouns", commas_in_series: "commas", whose_questions: "wh_questions",
  }),
  pragmaticsFunctions: entries({
    greetings_politeness: "Greetings and politeness",
    requests: "Requests",
    offers: "Offers",
    permission: "Asking for and granting permission",
    suggestions: "Suggestions",
    refusal_decline: "Refusing and declining",
    likes_preferences: "Likes and preferences",
    reminders_warnings: "Reminders and warnings",
    comfort_reassurance: "Comfort and reassurance",
    apologies: "Apologies",
    thanking: "Thanking",
    asking_for_help: "Asking for help",
    sharing_turns: "Sharing and taking turns",
  }),
  listeningSkills: entries({
    connected_speech_linking: "Linking in connected speech",
    weak_forms: "Weak forms",
    sentence_stress_negation: "Sentence stress and negation",
    intonation_emotion: "Intonation and emotion",
    continuous_stream_tracking: "Tracking continuous speech",
    audio_visual_mapping: "Matching speech to visual cues",
    multi_turn_dialogue: "Following multi-turn dialogue",
  }),
};

export const DEFAULT_ENGLISH_TAXONOMIES: GraphTaxonomies = Object.freeze({
  ...tables,
  versions: Object.freeze(Object.fromEntries(Object.keys(tables).map(kind => [kind, "1.0.0"]))),
});
