import type { Context } from '@deepseek-ai/cordis';
import type {} from '@deepseek-ai/dsh-agent-preset-registry';
import { readdir, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';

export const presets = {
  'companion-prewarm': {
    maxToolSteps: 4, timeoutMs: 45000, persona: '你是课前备课助手。结合本节材料与学习记录，准备简短的引导问题和提示。',
  },
  'companion-deep': {
    maxToolSteps: 6, timeoutMs: 60000, persona: '你是耐心的陪学老师。依据当前画面和孩子的回答，一次只给一个提示，留出思考空间。',
  },
  'learning-advisor': {
    maxToolSteps: 8, timeoutMs: 90000, persona: '你是课程顾问。向监护人或自主学习者解释学习证据，协商可执行的学习计划。',
  },
};
export type Preset = keyof typeof presets;

export const inject = ['agentPresets'];

export async function apply(ctx: Context) {
  for (const [id, policy] of Object.entries(presets)) {
    const unregister = await ctx.agentPresets.register({ id, description: policy.persona, plugins: [] });
    ctx.effect(() => unregister);
  }
}

export async function cleanupAttachments(dir: string, maxAgeMs: number) {
  const cutoff = Date.now() - maxAgeMs;
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) await cleanupAttachments(path, maxAgeMs);
    else if (entry.isFile() && (await stat(path)).mtimeMs < cutoff) await rm(path);
  }
}
