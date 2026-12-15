import * as askUser from '@deepseek-ai/dsh-tool-ask-user';
import { createRequire } from 'node:module';
import { root } from '../dsh-profile/config.js';
import type { AgentSetup } from '@deepseek-ai/dsh-agent';
import { createUserMessage, type ContentBlock } from '@deepseek-ai/dsh-llm';
import type { ImageMediaType } from '@deepseek-ai/dsh-attachment';
import { existsSync } from 'node:fs';
import { SessionId } from '@deepseek-ai/dsh-session';
import { UserQuestionError, type AskUserQuestionItem } from '@deepseek-ai/dsh-user-questions';
import { randomUUID } from 'node:crypto';
import type { createEduHarness } from '../dsh-profile/harness.js';
import { bindSkillsToAgent, type SkillFilter } from '../plugins/edu-skills.js';
import { bindMcpToolsToAgent, type McpOptions } from '../plugins/edu-mcp-bridge.js';
import { cleanupAttachments, presets, type Preset } from '../plugins/edu-policy.js';

const dshVersion = createRequire(import.meta.url)(root + '/package.json').dependencies['@deepseek-ai/dsh-agent'];

export interface TurnOptions extends SkillFilter, Pick<McpOptions, 'mcpToken' | 'onToolCall' | 'onToolResult'> {
  runId: string;
  sessionId: string;
  preset: Preset;
  input: string;
  imageDataUrls?: string[];
  systemExtra?: string;
  memoryBrief?: string;
  timeoutMs?: number;
  maxToolSteps?: number;
  onToolStep?: (step: number) => void;
  onDelta?: (text: string) => void;
}

export function createRuntimeAdapter({ ctx, config, dispose }: Awaited<ReturnType<typeof createEduHarness>>) {
  const runs = new Map<string, { controller: AbortController; done: Promise<unknown> }>();

  async function execute(options: TurnOptions, controller: AbortController) {
    const { preset, subject, audience, genre, mcpToken, onToolCall, onToolResult } = options;
    const policy = presets[preset];
    const { signal } = controller;
    const sessionId = SessionId(options.sessionId);
    const agentOptions = { provider: 'edu', model: config.llm.model, maxTokens: config.llm.maxTokens };
    let text = '';
    let error: unknown;
    let steps = 0;
    let clarification: { requestId: string; questions: AskUserQuestionItem[] } | undefined;
    const setup: AgentSetup = async (agentCtx, agent) => {
      agentCtx.systemPrompt.section({ name: 'edu-persona', order: 1, text: policy.persona });
      const context = [options.systemExtra, options.memoryBrief].filter(Boolean).join('\n');
      if (context) agentCtx.systemPrompt.section({ name: 'edu-context', order: 50, interpolate: false, text: context });
      bindSkillsToAgent(agentCtx, { subject, audience, genre, preset });
      agentCtx.on('agent/assistant-stream', ({ frame }) => {
        if (frame.type === 'chunk' && frame.chunk.type === 'text-delta') {
          text += frame.chunk.text;
          options.onDelta?.(frame.chunk.text);
        }
      });
      agentCtx.on('agent/error', event => { error = event.error; });
      agentCtx.on('tools/pre-execute', async (_, next) => {
        if (++steps <= (options.maxToolSteps ?? policy.maxToolSteps)) {
          options.onToolStep?.(steps);
          return next();
        }
        controller.abort('tool_limit');
        return { kind: 'cancel' };
      });
      if (preset === 'learning-advisor') {
        agentCtx.plugin(askUser);
        agentCtx.on('user-questions/request', async request => {
          onToolCall?.('ask_user_question', { questions: request.questions });
          clarification = { requestId: request.wait?.callId ?? randomUUID(), questions: request.questions };
          agent.cancel({ kind: 'hook', reason: 'clarification-required' });
          throw new UserQuestionError('Awaiting clarification', 'TASK_CLARIFICATION_PENDING');
        });
      }
      const endpointUrl = preset === 'learning-advisor' ? config.plannerMcpUrl : config.companionMcpUrl;
      const advisorPrompt = preset === 'learning-advisor' ? [policy.persona, context].join('\n') : undefined;
      await bindMcpToolsToAgent(agentCtx, { endpointUrl, mcpToken, onToolCall, onToolResult, signal, advisorPrompt });
    };
    const common = { agentOptions, signal, setup };
    const handle = await ctx.sessionPersistence.stat(sessionId)
      ? await ctx.agents.resume({ ...common, resumeSessionId: sessionId })
      : await ctx.agents.create({ ...common, sessionId, meta: { cwd: config.dataDir } });
    const { agent } = handle;
    const cancel = () => agent.cancel({ kind: 'user' });
    signal.addEventListener('abort', cancel);
    try {
      signal.throwIfAborted();
      const content: ContentBlock[] = [{ type: 'text', text: options.input }];
      for (const url of options.imageDataUrls ?? []) {
        const match = /^data:(image\/[\w.+-]+);base64,(.+)$/.exec(url);
        if (!match) throw new Error('Invalid image data URL');
        const attachment = await ctx.get('attachments')!.saveImage({
          mediaType: match[1] as ImageMediaType, data: Buffer.from(match[2], 'base64'),
        });
        content.push({ type: 'image', attachment: { ...attachment } });
      }
      signal.throwIfAborted();
      agent.followup(createUserMessage({ content, source: { kind: 'user' } }));
      await agent.whenIdle();
      await ctx.sessions.flush(agent.session);
      if (clarification) return { status: 'waiting_clarification', clarification, text };
      signal.throwIfAborted();
      if (error) throw error;
      return { status: 'completed', text };
    } finally {
      signal.removeEventListener('abort', cancel);
      await handle.dispose();
    }
  }

  return {
    getHealth() {
      return { ok: true, service: 'dsh-tutor', dshVersion, persistence: 'jsonl+sqlite', sqlite: 'wal',
        presets: Object.keys(presets), skillCount: ctx.eduSkills.filterSkills().length };
    },
    listSkills: ctx.eduSkills.filterSkills,
    runTurn(options: TurnOptions) {
      const { runId, preset } = options;
      if (runs.has(runId)) throw new Error('Run already active');
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort('timeout'), options.timeoutMs ?? presets[preset].timeoutMs);
      const done = execute(options, controller).catch(error => {
        if (!controller.signal.aborted) throw error;
        return { status: controller.signal.reason };
      }).finally(() => {
        clearTimeout(timer);
        runs.delete(runId);
      });
      runs.set(runId, { controller, done });
      return done;
    },
    cancelRun(runId: string) {
      const run = runs.get(runId);
      if (!run) return false;
      run.controller.abort('cancelled');
      return true;
    },
    async dispose() {
      const active = [...runs.values()];
      for (const run of active) run.controller.abort('cancelled');
      await Promise.allSettled(active.map(run => run.done));
      await dispose();
      if (existsSync(config.attachmentsDir)) await cleanupAttachments(config.attachmentsDir, 24 * 60 * 60_000);
    },
  };
}
