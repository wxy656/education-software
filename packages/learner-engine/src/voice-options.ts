import type { Question, QuestionOption } from '@education-software/contracts/practice';

export type SpokenOptionSelection =
  | { kind: 'select'; optionIds: string[]; rawText: string }
  | { kind: 'submit'; rawText: string }
  | { kind: 'clear'; rawText: string }
  | { kind: 'ambiguous'; reason: string; rawText: string }
  | { kind: 'unknown'; rawText: string };

const normalize = (text: string) => text.normalize('NFKC').toLowerCase().replace(/\s+/g, '');
const trimPunctuation = (text: string) => text.replace(/^[,、。.!?;:]+|[,、。.!?;:]+$/g, '');
const trimPrefix = (text: string) => text.replace(
  /^(?:(?:这道题|这题|我觉得|我想|我|答案|应该|嗯|呃|是|选择|选项|选)[,、。.!?;:]*)+/,
  '',
);
const chineseDigits = '零一二三四五六七八九';

function optionPosition(text: string, count: number) {
  if (/^最后(?:一个(?:选项)?|一项)?$/.test(text)) return count - 1;
  const ordinal = /^(?:第)?(\d+|[零一二两三四五六七八九]|[二两三四五六七八九]?十[一二三四五六七八九]?)(?:个(?:选项)?|项|号)?$/.exec(text);
  if (!ordinal) return undefined;
  const number = ordinal[1]!.replace('两', '二');
  if (/^\d+$/.test(number)) return Number(number) - 1;
  const [tens, units] = number.split('十');
  return units === undefined
    ? chineseDigits.indexOf(tens!) - 1
    : (tens ? chineseDigits.indexOf(tens) : 1) * 10 + chineseDigits.indexOf(units || '零') - 1;
}

export function parseSpokenOptionSelection(
  transcript: string, options: readonly QuestionOption[], type: Question['type'],
): SpokenOptionSelection {
  const rawText = transcript;
  const text = trimPunctuation(normalize(transcript)).replace(/^(?:(?:嗯|呃)[,、。.!?;:]*)+/, '');
  if (/^(?:提交(?:答案)?|确认|确定|好了)$/.test(text)) return { kind: 'submit', rawText };
  if (/^(?:重选|重新选|清空|取消)$/.test(text)) return { kind: 'clear', rawText };

  const aliases = new Map<string, string | null>();
  for (const { id, label } of options) {
    for (const alias of [normalize(label), normalize(id)]) {
      if (alias) aliases.set(alias, aliases.has(alias) && aliases.get(alias) !== id ? null : id);
    }
  }
  const alternative = /还是|或者|或/;
  const selection = aliases.has(text) ? text : trimPrefix(text);
  const parts = aliases.has(selection) ? [selection] : selection.split(/还是|或者|或|以及|和|与|跟|及|[,、。!?;+&/]+/);
  const ids = new Set<string>();
  let unknownPart = false;
  const ambiguous = (): SpokenOptionSelection => ({ kind: 'ambiguous', reason: '选项不明确', rawText });
  for (const part of parts) {
    const token = aliases.has(part) ? part : trimPrefix(part);
    const index = optionPosition(token, options.length);
    if (index !== undefined) {
      const option = options[index];
      if (option) ids.add(option.id);
      continue;
    }
    const matches = aliases.has(token) ? [aliases.get(token)] : /^[a-z]+$/.test(token)
      ? [...token].map((letter) => aliases.get(letter)) : [];
    if (matches.includes(null)) return ambiguous();
    if (!matches.length || matches.includes(undefined)) unknownPart = true;
    else for (const id of matches) ids.add(id!);
  }
  if (!ids.size) return { kind: 'unknown', rawText };
  if (unknownPart || alternative.test(text) || (type === 'single' && ids.size > 1)) return ambiguous();
  return { kind: 'select', optionIds: [...ids], rawText };
}
