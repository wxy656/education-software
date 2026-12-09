export function textTokens(text: string): string[] {
  return text.normalize("NFKC").toLowerCase().replace(/['’‘]/gu, "")
    .match(/[\p{L}\p{M}\p{N}]+/gu) ?? [];
}

// Keep lightweight Latin-script inflection handling separate from the engines.
export function wordForms(word: string): ReadonlySet<string> {
  const forms = new Set([word]);
  if (word.length < 4 || !/^[a-z]+$/.test(word)) return forms;

  if (/(?:ies|ied)$/.test(word)) {
    forms.add(word.slice(0, -3) + "y");
  } else if (word.endsWith("ing") || word.endsWith("ed")) {
    const stem = word.slice(0, word.endsWith("ing") ? -3 : -2);
    if (stem.length >= 2) {
      forms.add(stem);
      forms.add(stem + "e");
      if (/([^aeiou])\1$/.test(stem)) forms.add(stem.slice(0, -1));
    }
  } else if (word.endsWith("s") && !/(?:ss|us|is)$/.test(word)) {
    forms.add(word.slice(0, -1));
    if (/(?:ch|sh|ss|x|z|o)es$/.test(word)) forms.add(word.slice(0, -2));
  }
  return forms;
}

export function matchingTokens(text: string): ReadonlySet<string>[] {
  return textTokens(text).map(wordForms);
}

export function countMatches(
  tokens: readonly ReadonlySet<string>[],
  patterns: readonly (readonly ReadonlySet<string>[])[],
): number {
  let count = 0;
  for (let offset = 0; offset < tokens.length;) {
    const hit = patterns.find((pattern) => pattern.length > 0 && pattern.length <= tokens.length - offset &&
      pattern.every((forms, index) => [...forms].some((form) => tokens[offset + index].has(form))));
    if (hit) count++;
    offset += hit?.length ?? 1;
  }
  return count;
}
