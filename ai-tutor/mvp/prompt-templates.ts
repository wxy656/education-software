import { existsSync, readFileSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import type { CompanionPrewarmBrief } from '@education-software/contracts/companion';

const root = resolve(import.meta.dirname, '..');
const defaults = resolve(root, basename(root) === 'dist' ? '../prompts' : 'prompts');

export function loadPromptTemplate(relativePath: string, promptsDir = process.env.TUTOR_PROMPTS_DIR): string {
  const override = promptsDir && resolve(promptsDir, relativePath);
  return readFileSync(override && existsSync(override) ? override : resolve(defaults, relativePath), 'utf8').trim();
}

export function renderPromptTemplate(relativePath: string, vars: Record<string, string | undefined>, promptsDir?: string): string {
  return loadPromptTemplate(relativePath, promptsDir).replace(/{{(\w+)}}/g, (_, key) => vars[key] ?? '');
}

export function formatPrewarmBriefInjection(brief: CompanionPrewarmBrief, promptsDir?: string) {
  return renderPromptTemplate('companion/prewarm-injection.md', {
    summary: brief.summary,
    openingPrompt: brief.openingLine,
    focusNotes: brief.blackboardNotes?.map(note => [note.title, note.body].filter(Boolean).join('：')).join('\n'),
    prioritizedCheckItemIds: brief.prioritizedCheckItemIds?.join(', '),
    prioritizedClipAtomIds: brief.prioritizedClipAtomIds?.join(', '),
  }, promptsDir);
}
