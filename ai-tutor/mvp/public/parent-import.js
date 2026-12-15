import { byId as $, el, get, post } from './workspace-ui.js';

const api = '/api/pipeline';
const modeNames = { llm: 'LLM 模式', rule: '规则模式' };

export async function setupImports(refreshOverview) {
  const form = $('pipelineConfigForm');
  const configStatus = $('pipelineConfigStatus');
  const configFields = form.querySelectorAll('input, select');
  const save = $('savePipelineConfig');
  const test = $('testPipelineConfig');
  const start = $('startPipelineImport');
  const choices = $('importSeriesCheckboxes');
  const status = $('importJobStatus');
  const banner = $('importJobError');
  const log = $('importJobLog');
  let configBusy = true;
  let importBusy = false;
  let hasSources = false;

  function updateControls() {
    for (const field of configFields) field.disabled = configBusy;
    save.disabled = configBusy || importBusy;
    test.disabled = configBusy;
    start.disabled = importBusy || !hasSources;
  }

  const ttsDefaults = {
    ttsBaseUrl: { doubao: 'https://voice.cn-beijing.volces.com/api/v3', openai: 'https://api.openai.com/v1' },
    ttsModel: { doubao: 'doubao-seed-tts-3.0', openai: 'gpt-4o-mini-tts' },
    ttsVoice: { doubao: 'multi_female_tuanzi_v3_uranus_bigtts', openai: 'alloy' },
  };
  $('ttsProvider').addEventListener('change', ({ target }) => {
    for (const [id, defaults] of Object.entries(ttsDefaults)) {
      const field = $(id);
      const value = field.value.trim();
      if (!value || Object.values(defaults).includes(value)) field.value = defaults[target.value] ?? '';
    }
  });

  function renderConfig({ semanticMode, llm, tts, concurrency }) {
    $('pipelineConcurrency').value = $('importConcurrency').value = concurrency;
    $('semanticMode').value = semanticMode;
    $('ttsMode').value = tts.mode;
    $('ttsProvider').value = tts.provider;
    $('ttsBaseUrl').value = tts.baseUrl;
    $('ttsModel').value = tts.model;
    $('ttsVoice').value = tts.voice;
    $('ttsApiKey').value = '';
    $('ttsApiKeyStatus').textContent = tts.hasInlineApiKey ? '已保存 TTS API Key'
      : tts.hasEnvApiKey ? '已从环境变量读取 TTS API Key' : '尚未配置 TTS API Key，将使用浏览器朗读';
    $('llmBaseUrl').value = llm.baseUrl;
    $('llmModel').value = llm.model;
    $('llmApiKey').value = '';
    $('llmApiKeyEnv').value = llm.apiKeyEnv;
    $('llmTimeoutMs').value = llm.timeoutMs;
    $('llmApiKeyStatus').textContent = llm.hasInlineApiKey ? '已保存 API Key'
      : llm.hasEnvApiKey ? '已从环境变量读取 API Key' : '尚未配置 API Key';
  }

  function configInput() {
    const key = $('llmApiKey').value.trim();
    const ttsKey = $('ttsApiKey').value.trim();
    const timeout = $('llmTimeoutMs').valueAsNumber;
    return {
      semanticMode: $('semanticMode').value,
      concurrency: $('pipelineConcurrency').valueAsNumber || undefined,
      tts: {
        mode: $('ttsMode').value, provider: $('ttsProvider').value,
        baseUrl: $('ttsBaseUrl').value.trim(),
        model: $('ttsModel').value.trim(), voice: $('ttsVoice').value.trim(),
        ...(ttsKey && { apiKey: ttsKey }),
      },
      llm: {
        baseUrl: $('llmBaseUrl').value.trim(), model: $('llmModel').value.trim(),
        apiKeyEnv: $('llmApiKeyEnv').value.trim(),
        ...(key && { apiKey: key }),
        ...(Number.isFinite(timeout) && { timeoutMs: timeout }),
      },
    };
  }

  async function configAction(message, action) {
    configBusy = true;
    updateControls();
    configStatus.textContent = message;
    try { configStatus.textContent = await action(); }
    catch (error) { configStatus.textContent = error.message; }
    finally {
      configBusy = false;
      updateControls();
    }
  }

  function showError(message = '') {
    banner.textContent = message;
    banner.hidden = !message;
  }

  async function loadSeries() {
    $('mountedSeriesList').setAttribute('aria-busy', 'true');
    try {
      const { mountedSeries, importableSeries, buildMeta, jobs } = await get(api + '/series');
      const mounted = mountedSeries.length
        ? el('ul', 'ws-list ws-lines ws-small', ...mountedSeries.map(({ title, workCount }) =>
          el('li', 'ws-row ws-between', el('strong', '', title), el('span', 'ws-meta', `${workCount} 项作品`))))
        : el('p', 'ws-small ws-muted', '书架还没有挂载系列。');
      const summary = buildMeta ? [
        new Date(buildMeta.builtAt).toLocaleString('zh-CN'), modeNames[buildMeta.semanticMode], buildMeta.llmModel,
        `${buildMeta.workCount} 项作品`, `${buildMeta.atomCount} 个学习活动`, `${buildMeta.conceptCount} 个知识点`,
      ].filter(Boolean).join(' · ') : '';
      $('mountedSeriesList').replaceChildren(mounted, ...(summary ? [el('p', 'ws-meta', `上次构建 · ${summary}`)] : []));
      const checked = new Set([...choices.querySelectorAll('input:checked')].map(input => input.value));
      hasSources = importableSeries.length > 0;
      choices.replaceChildren(...(hasSources ? importableSeries.map(({ seriesId, title }) =>
        el('label', 'ws-row ws-small', Object.assign(el('input'), {
          type: 'checkbox', value: seriesId, checked: checked.has(seriesId),
        }), title)) : [el('p', 'ws-small ws-muted', '没有发现可导入的预处理资料。')]));
      return jobs;
    } finally {
      $('mountedSeriesList').removeAttribute('aria-busy');
      updateControls();
    }
  }

  function renderJob(job) {
    const label = { running: '正在解析并构建图谱…', completed: '图谱已构建并挂载', failed: '图谱导入失败' }[job.status];
    const message = [label, modeNames[job.semanticMode], job.model, `并行 ${job.concurrency} 任务`].filter(Boolean).join(' · ');
    if (status.textContent !== message) status.textContent = message;
    if (log.textContent !== job.logs) log.textContent = job.logs;
    log.hidden = !job.logs;
    showError(job.error);
  }

  async function followJob(job) {
    renderJob(job);
    while (job.status === 'running') {
      await new Promise(resolve => setTimeout(resolve, 1000));
      ({ job } = await get(`${api}/jobs/${job.jobId}`));
      renderJob(job);
    }
    if (job.status === 'completed') await Promise.all([loadSeries(), refreshOverview()]);
  }

  async function trackImport(action) {
    importBusy = true;
    updateControls();
    showError();
    try { await action(); }
    catch (error) {
      showError(error.message);
      status.textContent = '';
    } finally {
      importBusy = false;
      updateControls();
    }
  }

  form.addEventListener('submit', event => {
    event.preventDefault();
    const body = configInput();
    void configAction('正在保存设置…', async () => {
      const result = await post(api + '/config', body);
      renderConfig(result);
      return `已保存设置。当前使用${modeNames[result.semanticMode]}。`;
    });
  });
  test.addEventListener('click', () => {
    if (!form.reportValidity()) return;
    const body = configInput();
    void configAction('正在测试模型连接…', async () => {
      const { models } = await post(api + '/config/test', body);
      return `连接成功，接口返回 ${models.length} 个模型。`;
    });
  });
  start.addEventListener('click', () => void trackImport(async () => {
    if (!$('importConcurrency').reportValidity()) return;
    status.textContent = '正在启动导入…';
    log.hidden = true;
    const { job } = await post(api + '/import', {
      concurrency: $('importConcurrency').valueAsNumber,
      slice: $('importSlice').value, mediaMode: $('importMediaMode').value,
      seriesIds: [...choices.querySelectorAll('input:checked')].map(input => input.value),
    });
    await followJob(job);
  }));

  await Promise.all([
    configAction('正在读取语义配置…', async () => {
      renderConfig(await get(api + '/config'));
      return '';
    }),
    trackImport(async () => {
      const [latest] = await loadSeries();
      if (latest?.status === 'running') await followJob(latest);
      else if (latest) renderJob(latest);
    }),
  ]);
}
