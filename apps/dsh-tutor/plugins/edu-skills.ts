import type { Context } from '@deepseek-ai/cordis';
import type {} from '@deepseek-ai/dsh-system-prompt';
import { defineTool } from '@deepseek-ai/dsh-tools';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';
import type { DshTutorConfig } from '../dsh-profile/config.js';

export type SkillFilter = { subject?: string; audience?: string; genre?: string; preset?: string };
type Skill = {
  name: string; description: string; whenToUse: string; subject: string;
  audience: string[]; genre: string[]; presets: string[];
};

export function loadSkills({ skillsDir, overrideSkillsDir }: Pick<DshTutorConfig, 'skillsDir' | 'overrideSkillsDir'>) {
  const skills = new Map<string, { meta: Skill; body: string }>();
  for (const dir of overrideSkillsDir ? [skillsDir, overrideSkillsDir] : [skillsDir]) {
    for (const file of readdirSync(dir).filter(file => file.endsWith('.md'))) {
      const source = readFileSync(join(dir, file), 'utf8');
      const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/.exec(source);
      if (!match) throw new Error(`Missing frontmatter in ${file}`);
      const meta: Skill = parse(match[1]);
      skills.set(meta.name, { meta, body: source.slice(match[0].length).trim() });
    }
  }
  return {
    filterSkills({ subject, audience, genre, preset }: SkillFilter = {}) {
      return Array.from(skills.values(), skill => skill.meta).filter(s =>
        (!subject || s.subject === subject) && (!audience || s.audience.includes(audience)) &&
        (!genre || s.genre.includes('all') || s.genre.includes(genre)) && (!preset || s.presets.includes(preset)));
    },
    readSkill(name: string) { return skills.get(name)?.body; },
  };
}

declare module '@deepseek-ai/cordis' {
  interface Context { eduSkills: ReturnType<typeof loadSkills> }
}

export function apply(ctx: Context, config: Parameters<typeof loadSkills>[0]) {
  ctx.provide('eduSkills', loadSkills(config));
}

export function bindSkillsToAgent(agentCtx: Context, filter: SkillFilter) {
  const catalog = agentCtx.get('eduSkills')!;
  const skills = catalog.filterSkills(filter);
  if (!skills.length) return;
  const names = skills.map(s => s.name);
  agentCtx.systemPrompt.section({
    name: 'edu-skills', order: 100, interpolate: false,
    text: '使用 load_skill 读取适用的教学方法：\n' +
      skills.map(s => `${s.name}: ${s.description}（${s.whenToUse}）`).join('\n'),
  });
  agentCtx.tools.register(defineTool({
    name: 'load_skill', description: '读取当前课程的教学方法',
    parameters: { name: { type: 'string', required: true, enum: names } },
    output: { schema: { type: 'string' }, render: (_, text) => [{ type: 'text', text }] },
    async execute({ name }) { return catalog.readSkill(name)!; },
  }));
}
