import type { GraphConcept } from "@education-software/contracts/graph-protocol";
import type { SeriesGraph } from "@education-software/contracts/pipeline-protocols";
import { baseLexeme, chunkContent, inferLexicalFeature, normalizePrototype } from "./canonical-key.js";


export function mergeClusters(graph: SeriesGraph) {
  const groups = new Map<string, GraphConcept[]>();
  const examples = new Map(graph.concepts.map(c => [c.conceptId, c.examples?.slice(0, 2) ?? []]));
  for (const { conceptId, sourceAnchor } of graph.appearances) {
    const list = examples.get(conceptId)!;
    if (list.length < 2 && sourceAnchor.quote && !list.includes(sourceAnchor.quote)) list.push(sourceAnchor.quote);
  }
  for (const c of graph.concepts) {
    const keys = ["base:" + baseLexeme(c.prototype)];
    if (["grammar", "pragmatics", "phonics", "chunk"].includes(c.subtype)) {
      if (c.taxonomyRuleId) keys.push("rule:" + c.taxonomyRuleId);
      if (c.taxonomyGroupId) keys.push("group:" + c.taxonomyGroupId);
    }
    if (c.subtype === "chunk") {
      const words = chunkContent(c.prototype).sort();
      for (const [i, a] of words.entries()) for (const b of words.slice(i + 1)) keys.push("words:" + a + "_" + b);
    }
    for (const key of keys) {
      const id = c.language + ":" + c.subtype + ":" + key;
      const group = groups.get(id) ?? [];
      group.push(c);
      groups.set(id, group);
    }
  }
  const clusters = new Map<string, GraphConcept[]>();
  for (const group of groups.values()) for (let i = 0; i + 1 < group.length; i += 4) {
    const cluster = group.slice(i, i + 5);
    clusters.set(JSON.stringify(cluster.map(c => c.conceptId)), cluster.map(c => ({ ...c, examples: examples.get(c.conceptId) })));
  }
  return [...clusters.values()];
}

function spelling(id: string, word: string) {
  const consonant = "[bcdfghjklmnpqrstvwxyz]";
  if (/^[aeiou]_e$/.test(id)) return new RegExp(id[0] + consonant + "e$").test(word);
  if (/^short_[aeiou]$/.test(id)) return new RegExp("^" + consonant + id.at(-1) + consonant + "$").test(word);
  return /^(ee|ea|ch|sh|th|wh|ck|ng|ai|ay|oa|oo|ar|er|ir|or|ur)$/.test(id) && word.includes(id);
}

function describe({ conceptId, prototype, displayText, meaningBrief, examples, taxonomyRuleId }: GraphConcept) {
  return { conceptId, prototype, displayText, meaningBrief, example: examples?.[0], taxonomyRuleId };
}

export function combinations(concepts: GraphConcept[]) {
  return concepts.flatMap(rule => {
    const phonics = rule.subtype === "phonics";
    if (!phonics && !(rule.taxonomyRuleId && ["grammar", "pragmatics"].includes(rule.subtype))) return [];
    const examples = (rule.examples ?? []).map(text => "_" + normalizePrototype(text) + "_");
    const inExamples = (c: GraphConcept) => examples.some(text => text.includes("_" + c.prototype + "_"));
    return concepts.filter(c => phonics ? ["lexeme", "sight_word"].includes(c.subtype)
      && (inExamples(c) || spelling(rule.taxonomyRuleId ?? rule.prototype, c.prototype))
      : c.subtype === "chunk" && (rule.taxonomyRuleId === c.taxonomyRuleId || inExamples(c)))
      .sort((a, b) => Number(inExamples(b)) - Number(inExamples(a))).slice(0, 20)
      .map(target => ({ fromId: rule.conceptId, toId: target.conceptId, rule: describe(rule), target: describe(target) }));
  });
}

export function confusions(graph: SeriesGraph) {
  const concepts = new Map(graph.concepts.map(c => [c.conceptId, c]));
  const pairs = new Map<string, { fromId: string; toId: string; channels: string[] }>();
  const add = (a: string, b: string, channel: string) => {
    if (a === b) return;
    const [fromId, toId] = [a, b].sort();
    const key = JSON.stringify([fromId, toId]);
    const pair = pairs.get(key) ?? { fromId, toId, channels: [] as string[] };
    if (!pair.channels.includes(channel)) pair.channels.push(channel);
    pairs.set(key, pair);
  };
  const buckets = new Map<string, GraphConcept[]>();
  const group = (key: string, c: GraphConcept, channel: string) => {
    const list = buckets.get(key) ?? [];
    for (const other of list) {
      if (channel === "visual" && baseLexeme(other.prototype) === baseLexeme(c.prototype)) continue;
      if (channel === "trap_or_semantic" && other.prototype === c.prototype) continue;
      add(other.conceptId, c.conceptId, channel);
    }
    list.push(c);
    buckets.set(key, list);
  };
  const words = new Map<string, GraphConcept[]>();
  const ruleBuckets = new Map<string, GraphConcept[]>();
  for (const c of graph.concepts) {
    const word = c.prototype;
    if (["lexeme", "sight_word"].includes(c.subtype)) {
      words.set(word, [...(words.get(word) ?? []), c]);
      group("letters:" + [...word].sort().join(""), c, "visual");
      if (word.length >= 3) {
        for (let i = 0; i < word.length; i++) group("edit:" + word.slice(0, i) + "*" + word.slice(i + 1), c, "visual");
        const sound = word.replace(/th$|se$/, "s").replace(/([^aeiou])e$/, "$1").replace(/[aeiou]+/g, "*");
        if (sound.includes("*")) group("sound:" + sound, c, "phonetic");
      }
    }
    if (["grammar", "pragmatics"].includes(c.subtype)) {
      if (c.taxonomyGroupId) group("structure:" + c.taxonomyGroupId, c, "structural");
      if (["can_ability", "permission", "can_permission"].includes(c.taxonomyRuleId ?? word)) group("can", c, "structural");
    }
    if (inferLexicalFeature(word, "lexeme") === "spatial_preposition" || /^(up|down|out|off|from|to)$/.test(word)) {
      group("spatial", c, "structural");
    }
    if (c.taxonomyRuleId) {
      const key = `${c.subtype}:${c.taxonomyRuleId}`;
      const list = ruleBuckets.get(key) ?? [];
      list.push(c);
      ruleBuckets.set(key, list);
    }
  }
  for (const [key, list] of ruleBuckets) {
    if (list.length <= 12) {
      for (const c of list) group("rule:" + key, c, "trap_or_semantic");
    } else {
      const byWord = new Map<string, GraphConcept[]>();
      for (const c of list) for (const token of chunkContent(c.prototype)) {
        const sub = byWord.get(token) ?? [];
        if (sub.length < 8) sub.push(c);
        byWord.set(token, sub);
      }
      for (const [token, sub] of byWord) {
        if (sub.length > 1) for (const c of sub) group(`rule:${key}:${token}`, c, "trap_or_semantic");
      }
    }
  }
  for (const [word, list] of words) for (const c of list) {
    for (let i = 0; i < word.length; i++) {
      const shorter = word.slice(0, i) + word.slice(i + 1);
      if (shorter.length >= 3) for (const other of words.get(shorter) ?? []) {
        if (baseLexeme(word) !== baseLexeme(shorter)) add(c.conceptId, other.conceptId, "visual");
      }
      if (i >= 3) for (const part of [word.slice(0, i), word.slice(-i)]) {
        for (const other of words.get(part) ?? []) {
          if (baseLexeme(word) !== baseLexeme(part)) add(c.conceptId, other.conceptId, "phonetic");
        }
      }
    }
  }
  for (const trap of graph.traps) for (const [i, a] of trap.conceptIds.entries()) {
    for (const b of trap.conceptIds.slice(i + 1)) add(a, b, "trap_or_semantic");
  }
  return [...pairs.values()].map(pair => ({ ...pair, from: describe(concepts.get(pair.fromId)!), to: describe(concepts.get(pair.toId)!) }));
}
