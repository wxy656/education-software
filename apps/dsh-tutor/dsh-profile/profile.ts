import { composeEntries, loadProfileDirectory } from '@deepseek-ai/dsh-app-boot';
import { dirname, join } from 'node:path';
import { root, type DshTutorConfig } from './config.js';

export const directory = join(root, 'dsh-profile');
export function loadEduProfile(config: DshTutorConfig) {
  const profile = loadProfileDirectory('dsh-tutor', directory, join(root, 'package.json'));
  const { model, contextWindow, maxTokens, baseUrl, apiKeyEnv } = config.llm;
  const patches = [
    ...profile.layers.flatMap(layer => layer.patches),
    ...profile.patches,
    { id: 'credentials-local', config: { path: config.credentialsPath, watch: false } },
    { id: 'llm-pi-ai', config: { providers: { edu: {
      api: 'openai-completions', baseURL: baseUrl, apiKeyEnv,
      compat: { supportsDeveloperRole: false, maxTokensField: 'max_tokens' },
      models: [{ id: model, contextWindow, maxTokens, input: ['text', 'image'] }],
    } } } },
    { id: 'attachment-local', config: { dshHome: dirname(config.attachmentsDir) } },
    { id: 'storage-json', config: { root: config.storageDir } },
    { id: 'session-persistence-jsonl', config: { root: config.sessionsDir, compression: 'none' } },
    { id: 'session-query-sqlite', config: { path: config.sqlitePath, journalMode: 'wal' } },
    { id: 'edu-skills',
      config: { skillsDir: config.skillsDir, overrideSkillsDir: config.overrideSkillsDir } },
  ];
  for (const patch of profile.patches) {
    for (const plugin of patch.insert ?? []) {
      if (plugin.id?.startsWith('edu-')) plugin.name = new URL(`../plugins/${plugin.id}.js`, import.meta.url).href;
    }
  }
  const entries = composeEntries([patches], message => { throw new Error(message); });
  return { patches, entries };
}
