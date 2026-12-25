import { createServer } from 'node:http';
import { json } from 'node:stream/consumers';
import type { createRuntimeAdapter } from '../dsh-adapter/runtime-adapter.js';

interface PrewarmRequest {
  runId: string;
  sessionId: string;
  sessionVersion: number;
  target: { learnerId: string; autonomyTier?: string; subjectId?: string; curriculumId?: string };
  genre?: string;
  checkinId?: string;
  mcpToken: string;
}

const SIDE_EFFECT_TOOLS = new Set(['show_practice_item', 'play_audio_clip', 'write_blackboard', 'record_observation']);

interface AdvisorContext {
  source?: string;
  selectedStageGroup?: string;
  focusReferenceNodeId?: string;
  focusTargetLevel?: string;
  completedSeriesId?: string;
  applyModalityShift?: boolean;
}

interface AdvisorRequest extends Pick<PrewarmRequest, 'runId' | 'target' | 'mcpToken'> {
  conversationId: string;
  actor: { role: 'guardian' | 'learner' };
  text?: string;
  clarificationResponse?: { requestId: string; answers: object };
  context?: AdvisorContext;
}

const nonempty = (value: unknown) => typeof value === 'string' && value.trim();

const ADVISOR_CONTEXT_STRING_KEYS = new Set([
  'source', 'selectedStageGroup', 'focusReferenceNodeId', 'focusTargetLevel', 'completedSeriesId',
]);

function isValidAdvisorContext(ctx: unknown): ctx is AdvisorContext {
  if (typeof ctx !== 'object' || ctx === null || Array.isArray(ctx)) return false;
  for (const [key, value] of Object.entries(ctx)) {
    if (/url$/i.test(key)) return false;
    if (value === undefined) continue;
    if (key === 'applyModalityShift') {
      if (typeof value !== 'boolean') return false;
    } else if (ADVISOR_CONTEXT_STRING_KEYS.has(key)) {
      if (!nonempty(value)) return false;
    } else {
      return false;
    }
  }
  return true;
}

function formatAdvisorContextNote(ctx?: AdvisorContext): string {
  if (!ctx) return '';
  const sourceLabels: Record<string, string> = {
    stage_catalog: '阶段选课台',
    reference_detail: '图谱参考详情卡',
    series_completed: '资料完结提示条',
  };
  const parts: string[] = [];
  if (ctx.source) parts.push(`来源：${sourceLabels[ctx.source] ?? ctx.source}`);
  if (ctx.selectedStageGroup) parts.push(`当前选中阶段：${ctx.selectedStageGroup}`);
  if (ctx.focusReferenceNodeId) {
    parts.push(`当前关注参考节点：${ctx.focusReferenceNodeId}${ctx.focusTargetLevel ? `（级别 ${ctx.focusTargetLevel}）` : ''}`);
  }
  if (ctx.completedSeriesId) parts.push(`刚学完的本地资料：${ctx.completedSeriesId}`);
  if (typeof ctx.applyModalityShift === 'boolean') {
    parts.push(`视听高半档对齐开关：${ctx.applyModalityShift ? '开启' : '关闭（按客观文本难度平齐）'}`);
  }
  return parts.length ? `\n\n[页面上下文] ${parts.join('；')}。请结合上述上下文直接回答。` : '';
}

interface TurnRequest extends Pick<PrewarmRequest, 'runId' | 'sessionId' | 'target' | 'genre' | 'mcpToken'> {
  turnId: string;
  text: string;
  imageDataUrls?: string[];
  memoryBrief?: string;
  systemExtra?: string;
}

export function createTutorServer(runtime: ReturnType<typeof createRuntimeAdapter>) {
  return createServer(async (req, res) => {
    const { pathname, searchParams } = new URL(req.url!, 'http://127.0.0.1');
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    const send = (body: unknown) => res.end(JSON.stringify(body));
    if (req.method === 'GET' && pathname === '/health') return send(runtime.getHealth());
    if (req.method === 'GET' && pathname === '/v1/skills') {
      return send({ skills: runtime.listSkills(Object.fromEntries(searchParams)) });
    }
    if (req.method === 'POST' && pathname === '/v1/advisor/chat') {
      const body = await json(req).catch(error => {
        if (error instanceof SyntaxError) return null;
        throw error;
      }) as AdvisorRequest | null;
      const answer = body?.clarificationResponse;
      if (!body || ![body.runId, body.conversationId, body.mcpToken, body.target?.learnerId, body.actor?.role].every(nonempty)
        || !['guardian', 'learner'].includes(body.actor.role)
        || (body.target.subjectId !== undefined && !nonempty(body.target.subjectId))
        || (body.context !== undefined && !isValidAdvisorContext(body.context))
        || (answer !== undefined ? !nonempty(answer?.requestId) || !answer.answers || typeof answer.answers !== 'object' : !nonempty(body.text))
        || [...Object.keys(body), ...Object.keys(body.target)].some(key => /url$/i.test(key))) {
        res.statusCode = 400;
        return send({ error: 'invalid_advisor_request' });
      }
      const { runId, conversationId, target, actor, mcpToken, context } = body;
      const subject = target.subjectId ?? 'english';
      const meta = { runId, conversationId };
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache' });
      const emit = (event: object) => res.write('data: ' + JSON.stringify(event) + '\n\n');
      emit({ type: 'meta', ...meta });
      res.once('close', () => {
        if (!res.writableEnded) runtime.cancelRun(runId);
      });
      let draftId: string | undefined;
      try {
        const result = await runtime.runTurn({
          runId, preset: 'learning-advisor', mcpToken, subject,
          audience: actor.role === 'guardian' ? 'guardian' : target.autonomyTier,
          sessionId: `advisor:${target.learnerId}:${subject}:${actor.role}:${conversationId}`,
          input: answer ? `用户对澄清请求 ${answer.requestId} 的回答：\n${JSON.stringify(answer.answers, null, 2)}` : body.text!,
          systemExtra: '信息不足时调用 ask_user_question。会话草案由后台自动保存。评估具体书单/动画/级别用 query_curriculum_alignment，按阶段选材或完结衔接用 recommend_stage_materials（若返回 modalityCalibration.viewDifferenceNote 须向家长明示与默认视图的坐标差异，isEstimated 动画须标明估算难度带）。排课前用 list_material_playlists 查看各资料的单层播放列表，用 draft_playlist_changes 汇总本地已入库系列的跨资料调整（严禁将库外参考节点 ID 传入 draft_playlist_changes），再用 preview_playlist_changes 展示差异。策略和补录用 preview_stage_plan 预览。面向用户回复时统一使用「加入在学队列」「移出队列（放回资料库）」「再刷一轮」，不要使用「挂起」。请用户确认后由用户操作，不能直接发布。' + formatAdvisorContextNote(context),
          onDelta: text => emit({ type: 'delta', text }),
          onToolCall: name => emit({ type: 'tool', name }),
          onToolResult(name, result) {
            if (result.isError || !['draft_playlist_changes', 'preview_playlist_changes', 'draft_policy_proposal', 'draft_external_progress_proposal', 'preview_stage_plan'].includes(name)) return;
            const block = result.content[0];
            if (block.type !== 'text') return;
            const proposal = JSON.parse(block.text);
            if (proposal.draftId) {
              draftId = proposal.draftId;
              emit({ type: 'proposal', tool: name, draftId, basePlanVersion: proposal.basePlanVersion });
            }
          },
        });
        if (!('text' in result)) throw new Error(result.status);
        if (result.clarification) emit({ type: 'clarification', ...meta, ...result.clarification });
        emit({ type: 'complete', ...meta, status: result.status, text: result.text, ...result.clarification, draftId });
      } catch (error) {
        emit({ type: 'error', ...meta, message: error instanceof Error ? error.message : String(error) });
      }
      return res.end();
    }
    if (req.method === 'POST' && pathname === '/v1/companion/turns') {
      const body = await json(req).catch(error => {
        if (error instanceof SyntaxError) return null;
        throw error;
      }) as TurnRequest | null;
      if (!body || ![body.runId, body.turnId, body.sessionId, body.text, body.mcpToken].every(v => typeof v === 'string' && v.trim())
        || [...Object.keys(body), ...Object.keys(body.target ?? {})].some(key => /url$/i.test(key))) {
        res.statusCode = 400;
        return send({ error: 'invalid_turn_request' });
      }
      const { runId, turnId, sessionId, target, genre, mcpToken, text, imageDataUrls, memoryBrief, systemExtra } = body;
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache' });
      res.flushHeaders();
      const emit = (event: object) => res.write('data: ' + JSON.stringify(event) + '\n\n');
      res.once('close', () => {
        if (!res.writableEnded) runtime.cancelRun(runId);
      });
      const sideEffects: string[] = [];
      let silent = false;
      let reason: unknown;
      try {
        const result = await runtime.runTurn({
          runId, preset: 'companion-deep', sessionId: 'companion:' + sessionId, genre, mcpToken,
          subject: target?.subjectId ?? 'english', audience: target?.autonomyTier ?? 'guided_child',
          input: text, imageDataUrls, memoryBrief, systemExtra,
          onDelta: text => emit({ type: 'delta', text }),
          onToolCall(name, args) {
            const sideEffect = SIDE_EFFECT_TOOLS.has(name);
            if (sideEffect) sideEffects.push(name);
            if (name === 'stay_silent') reason = args.reason;
            emit({ type: 'tool', name, sideEffect });
          },
          onToolResult(name, result) {
            if (name !== 'stay_silent' || result.isError) return;
            const block = result.content[0];
            if (block.type === 'text' && JSON.parse(block.text).silent) {
              silent = true;
              emit({ type: 'silent', reason });
            }
          },
        });
        if (result.status !== 'completed' || !('text' in result)) throw new Error(result.status);
        emit({ type: 'complete', runId, turnId, text: result.text, silent, sideEffects });
      } catch (error) {
        emit({ type: 'error', runId, turnId, message: error instanceof Error ? error.message : String(error), sideEffects });
      }
      return res.end();
    }
    if (req.method === 'POST' && pathname === '/v1/prewarm') {
      const body = await json(req).catch(error => {
        if (error instanceof SyntaxError) return null;
        throw error;
      }) as PrewarmRequest | null;
      if (!body || ![body.runId, body.sessionId, body.mcpToken].every(value => typeof value === 'string' && value.trim())
        || !Number.isInteger(body.sessionVersion) || body.sessionVersion < 1
        || [...Object.keys(body), ...Object.keys(body.target ?? {})].some(key => /url$/i.test(key))) {
        res.statusCode = 400;
        return send({ error: 'invalid_prewarm_request' });
      }
      const { runId, sessionId, sessionVersion, mcpToken, genre, checkinId, target } = body;
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
      const event = (name: string, data: object) => res.write(`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`);
      const progress = (stage: string, label: string, percent: number, etaSec?: number, error?: string) =>
        event('progress', { runId, sessionVersion, stage, label, percent, etaSec, error });
      progress('reading_context', '正在读取本节图谱与近期学情…', 15, 12);
      res.once('close', () => {
        if (!res.writableEnded) runtime.cancelRun(runId);
      });
      let drafting = false;
      let saved = false;
      const draft = () => {
        if (!drafting) progress('drafting', '正在整理开场引导与精选收口题…', 75, 4);
        drafting = true;
      };
      try {
        const result = await runtime.runTurn({
          runId, preset: 'companion-prewarm', sessionId: 'prewarm:' + sessionId, genre, mcpToken,
          subject: target?.subjectId ?? 'english', audience: target?.autonomyTier ?? 'guided_child',
          input: `先调用 get_session_brief，按需调用 load_skill / lookup_graph_or_fts，分析薄弱点与防剧透范围。
最后调用 save_prewarm_brief，带上 sessionVersion=${sessionVersion}，保存开场引导和精选收口题、音频切片。仅使用可用材料 ID。
${checkinId ? '打卡记录：' + checkinId : ''}`,
          onToolStep(step) {
            if (step === 1 && !drafting) progress('analyzing', '正在分析薄弱点与防剧透范围…', 45, 8);
            if (step === 2) draft();
          },
          onDelta: draft,
          onToolCall(name, args) {
            if (name === 'save_prewarm_brief') args.sessionVersion = sessionVersion;
          },
          onToolResult(name, result) {
            if (name === 'save_prewarm_brief' && !result.isError) saved = true;
          },
        });
        if (result.status !== 'completed') throw new Error(result.status);
        if (!saved) throw new Error('Missing save_prewarm_brief');
        progress('ready', '备课完成', 100, 0);
        event('done', { runId });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        progress('failed', '备课失败', 0, undefined, message);
        event('error', { runId, error: message });
      }
      return res.end();
    }
    const cancel = /^\/v1\/runs\/([^/]+)\/cancel$/.exec(pathname);
    if (req.method === 'POST' && cancel) {
      let runId: string;
      try {
        runId = decodeURIComponent(cancel[1]);
      } catch {
        res.statusCode = 400;
        return send({ error: 'invalid_run_id' });
      }
      return send({ cancelled: runtime.cancelRun(runId) });
    }
    res.statusCode = 404;
    send({ error: 'not_found' });
  });
}
