import { boot } from '@deepseek-ai/dsh-app-boot';
import { SessionId } from '@deepseek-ai/dsh-session';
import type {} from '@deepseek-ai/dsh-session-persistence';
import type {} from '@deepseek-ai/dsh-session-query';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadDshTutorConfig, root } from './config.js';
import { directory, loadEduProfile } from './profile.js';

export async function createEduHarness(config = loadDshTutorConfig()) {
  await mkdir(config.dataDir, { recursive: true });
  const { patches } = loadEduProfile(config);
  const ctx = await boot('dsh-tutor', join(directory, 'cordis.yml'), patches, rootCtx => {
    rootCtx.logger.exporter({ levels: { default: 2 }, export: ({ args }) => console.error(...args) });
  }, pathToFileURL(join(root, 'package.json')).href);
  const dispose = () => ctx.fiber.dispose();
  try {
    await ctx.sessionPersistence.stat(SessionId('edu-readiness'));
    if (!ctx.sessionQuery) throw new Error('Session query index unavailable');
    return { ctx, config, dispose };
  } catch (error) {
    await dispose();
    throw error;
  }
}
