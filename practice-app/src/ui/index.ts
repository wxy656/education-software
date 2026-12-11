import { resourceUrl } from '../banks/index';
import {
  explanationSpeechSupported, readAiConfig, saveAiConfig, voiceSelectionSupported, type AiConfig,
} from '../ai/index';
import {
  APP_VERSION, clearLogConfig, clearRuntimeLog, logStats, logText,
  readLogConfig, saveLogConfig, uploadRuntimeLog, verifyLogToken,
} from '../log/index';
import type { BankEntry, KeyAction, Question } from '@education-software/contracts/practice';
import type { Practice, PracticeState } from '../practice/index';
import { readLanSyncConfig, saveLanSyncConfig, type LanSyncConfig } from '../sync/index';
import { renderQuestionContent } from './presentation';

interface OnlineResource {
  name: string;
  fileName: string;
  size: number;
  path: string;
}

type TokenDialogMode = 'save' | 'upload';

function element<Tag extends keyof HTMLElementTagNameMap>(tag: Tag, text: string, className?: string) {
  const node = document.createElement(tag);
  node.textContent = text;
  if (className) node.className = className;
  return node;
}

function button(text: string, onClick: (event: MouseEvent) => void, { disabled = false, className = '' } = {}) {
  const node = element('button', text, className);
  node.type = 'button';
  node.disabled = disabled;
  node.dataset.focusKey = text;
  node.addEventListener('click', onClick);
  return node;
}

function answerLabels(question: Question, ids: string[]) {
  return ids.map((id) => question.options.find((option) => option.id === id)?.label ?? id).join('、');
}

function bankName(bank: BankEntry) {
  return bank.bankId === 'sample-50' ? '上海古诗文样题' : bank.name;
}

function progressBar(value: number, max: number, label: string) {
  const bar = element('progress', '', 'progress-bar');
  bar.max = max || 1;
  bar.value = value;
  bar.setAttribute('aria-label', label);
  return bar;
}

const keyActions: [KeyAction, string][] = [
  ['optionA', '选择 A'], ['optionB', '选择 B'], ['optionC', '选择 C'],
  ['optionD', '选择 D'], ['optionE', '选择 E'], ['optionF', '选择 F'],
  ['previous', '上一题'], ['next', '下一题'], ['replay', '重读'],
  ['submit', '提交'],
  ['scrollUp', '向上阅读'], ['scrollDown', '向下阅读'],
  ['optionPrevious', '上一选项（可选）'], ['optionNext', '下一选项（可选）'],
  ['optionToggle', '勾选当前选项（可选）'],
  ['back', '返回题库'], ['redo', '重新作答'],
];

function keyName(code: string | null | undefined) {
  if (!code) return '未设置';
  return code.startsWith('Key') ? code.slice(3) : code;
}

const keypadOptions = ['replay', 'optionA', 'optionB', 'optionC', 'optionD', 'optionE', 'optionF'] as const;

function keypadAction(code: string): KeyAction | undefined {
  const digit = /^(?:Digit|Numpad)([0-6])$/.exec(code);
  if (digit) return keypadOptions[Number(digit[1])];
  if (code === 'NumpadEnter') return 'submit';
  if (code === 'Backspace') return 'back';
}

export function mountUi(root: HTMLElement, practice: Practice) {
  const isIPad = /iPad/.test(navigator.userAgent)
    || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const embedded = window.location.pathname.startsWith('/practice');
  let capturingAction: KeyAction | null = null;
  let keyFeedback = '';
  let jumpOpen = false;
  let jumpValue = '';
  let onlineDialogOpen = false;
  let onlineResources: OnlineResource[] | null = null;
  let onlineError = '';
  let logBusy = false;
  let logMessage = '';
  let logError = '';
  let tokenDialogOpen = false;
  let tokenDialogDraft = '';
  let tokenDialogError = '';
  let tokenDialogMode: TokenDialogMode = 'save';
  let logTokenSaved = Boolean(readLogConfig().token);
  let logResultUrl = '';
  let aiDraft: AiConfig | null = null;
  let aiSettingsMessage = '';
  let lanSyncDraft: LanSyncConfig | null = null;
  let lanSyncFormError = '';
  const selectedWrongIds = new Set<string>();

  // 旋钮滚动逻辑（iPad）：实机反复试错后唯一有效的方案，对应构建 2892f7998d19
  // （commit 24f89ea）。iPad 上旋钮发出的滚轮事件不可取消，Safari 只原生滚动指针
  // 正下方的元素，而指针默认停在左上角头部；Web 端无法移动系统指针，所以只能让
  // 整个 document 成为滚动容器，头部和底部用 sticky 钉住（见 style.css 的
  // .practice-document）。不要再改成只滚 .practice-content、不要做“页面滚动后把
  // 滚动量转给卡片”，也不要依赖指针或焦点位置。改这里之前必须在真实 iPad 上用
  // 旋钮完整验证，本地浏览器模拟不能代表 iPad 的行为。
  function readingScroller() {
    return isIPad ? document.scrollingElement : root.querySelector('.practice-content');
  }

  function rerender() {
    render(practice.state);
  }

  function settingsDetails(id: string, title: string) {
    const details = element('details', '', 'settings settings-disclosure');
    details.id = id;
    details.open = root.querySelector<HTMLDetailsElement>(`#${id}`)?.open ?? false;
    const summary = element('summary', title);
    summary.dataset.focusKey = id;
    details.append(summary);
    return details;
  }

  async function uploadLog() {
    if (logBusy) return;
    if (!navigator.onLine) {
      logError = '当前离线，联网后再上传。';
      logMessage = '';
      rerender();
      return;
    }
    const token = readLogConfig().token;
    if (!token) {
      openTokenDialog('upload');
      return;
    }
    logBusy = true;
    logError = '';
    logResultUrl = '';
    logMessage = '正在上传…';
    rerender();
    try {
      const result = await uploadRuntimeLog(token, practice.state.bank);
      logResultUrl = result.url;
      logMessage = `已上传到 Issue #${result.number}${result.created ? '（新建）' : '（追加评论）'}。`;
    } catch (error) {
      const { message } = error as Error;
      logError = `上传失败：${message}`;
      if (/Token|权限|仓库/.test(message)) {
        openTokenDialog('upload', `上传失败：${message}`);
      }
    } finally {
      logBusy = false;
      rerender();
    }
  }

  async function copyLog() {
    try {
      if (!navigator.clipboard?.writeText) throw new Error('当前浏览器不支持剪贴板');
      await navigator.clipboard.writeText(logText());
      logMessage = '日志已复制，可粘贴发送。';
      logError = '';
    } catch (error) {
      logError = `复制失败：${(error as Error).message}`;
    }
    rerender();
  }

  function clearLog() {
    if (!window.confirm('清除本机保存的运行日志？已上传到 Issue 的内容不受影响。')) return;
    clearRuntimeLog();
    logMessage = '本机日志已清除。';
    logError = '';
    rerender();
  }

  function openTokenDialog(mode: TokenDialogMode, error = '') {
    tokenDialogMode = mode;
    tokenDialogOpen = true;
    tokenDialogDraft = '';
    tokenDialogError = error;
    rerender();
  }

  function closeTokenDialog() {
    tokenDialogOpen = false;
    tokenDialogDraft = '';
    tokenDialogError = '';
    rerender();
  }

  async function saveTokenFromDialog() {
    const token = tokenDialogDraft.trim();
    if (!token) {
      tokenDialogError = '请粘贴 GitHub Token。';
      rerender();
      return;
    }
    logBusy = true;
    tokenDialogError = '';
    rerender();
    let saved = false;
    try {
      await verifyLogToken(token);
      saveLogConfig({ token });
      logTokenSaved = true;
      tokenDialogOpen = false;
      tokenDialogDraft = '';
      logMessage = 'Token 已验证并保存在本机。';
      logError = '';
      saved = true;
    } catch (error) {
      tokenDialogError = `Token 验证失败：${(error as Error).message}`;
    } finally {
      logBusy = false;
      rerender();
    }
    if (saved && tokenDialogMode === 'upload') await uploadLog();
  }

  function removeToken() {
    if (!window.confirm('清除本机保存的 Token？日志仍会继续保存在本机。')) return;
    clearLogConfig();
    logTokenSaved = false;
    logMessage = '已清除本机 Token，日志仍保存在本机。';
    logError = '';
    rerender();
  }

  function renderTokenDialog() {
    const dialog = element('dialog', '', 'online-resources-dialog token-dialog');
    dialog.append(element('h3', '填写 GitHub Token'));
    dialog.append(element('p', tokenDialogMode === 'upload'
      ? '日志仍会保存在本机。填好 Token 并保存后会继续上传本次日志。'
      : '日志仍会保存在本机。Token 只保存在这台设备，用于把日志上传到项目 Issue。', 'hint'));
    const input = document.createElement('input');
    input.type = 'password';
    input.autocomplete = 'off';
    input.autocapitalize = 'off';
    input.spellcheck = false;
    input.placeholder = logTokenSaved ? '已保存，输入新 Token 可替换' : '粘贴 GitHub Token';
    input.dataset.focusKey = 'github-token';
    input.setAttribute('aria-label', 'GitHub Token');
    input.value = tokenDialogDraft;
    input.disabled = logBusy;
    input.addEventListener('input', () => { tokenDialogDraft = input.value; });
    input.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        saveTokenFromDialog();
      }
    });
    dialog.append(input);
    if (tokenDialogError) dialog.append(element('p', tokenDialogError, 'error'));
    const actions = element('div', '', 'button-row');
    actions.append(button(logBusy ? '验证中…' : tokenDialogMode === 'upload' ? '保存并上传' : '保存 Token',
      saveTokenFromDialog, { disabled: logBusy }));
    actions.append(button('取消', closeTokenDialog, { disabled: logBusy }));
    dialog.append(actions);
    dialog.append(element('p', 'fine-grained token 只选择本仓库，权限勾选 Issues: Read and write。', 'hint'));
    const link = element('a', '打开 GitHub Token 创建页');
    link.href = 'https://github.com/settings/personal-access-tokens/new';
    link.target = '_blank';
    link.rel = 'noreferrer';
    dialog.append(link);
    dialog.addEventListener('close', () => {
      if (!tokenDialogOpen) return;
      tokenDialogOpen = false;
      tokenDialogDraft = '';
      rerender();
    });
    return dialog;
  }

  function renderLogTools(main: HTMLElement, state: PracticeState) {
    const stats = logStats();
    const section = settingsDetails('diagnostics-settings', '运行日志与诊断');
    section.append(element('p', `本机保存 ${stats.count} 条关键记录（约 ${Math.ceil(stats.bytes / 1024)} KB）。只记录题库、题目、判题、保存和错误等节点，不保存题干与音频内容。`, 'hint'));
    section.append(element('p', `当前版本 ${APP_VERSION}；同一版本、同一用户的上传会追加到同一个 Issue。上传内容会出现在本仓库的公开 Issue 中。`, 'hint'));
    const row = element('div', '', 'button-row');
    row.append(button(logBusy ? '上传中…' : '上传运行日志', uploadLog, {
      disabled: logBusy || state.importing || !stats.count,
    }));
    row.append(button('复制日志', copyLog, { disabled: logBusy || !stats.count }));
    row.append(button('清除日志', clearLog, { disabled: logBusy || !stats.count }));
    section.append(row);
    if (logMessage) section.append(element('p', logMessage, 'hint'));
    if (logResultUrl) {
      const link = element('a', '打开最近上传的 Issue');
      link.href = logResultUrl;
      link.target = '_blank';
      link.rel = 'noreferrer';
      section.append(link);
    }
    if (logError) section.append(element('p', logError, 'error'));
    section.append(element('p', logTokenSaved
      ? '上传 Token 已保存在本机。'
      : '尚未保存上传 Token；日志仍会正常记录，点击“上传运行日志”时再填写。', 'hint'));
    const tokenRow = element('div', '', 'button-row');
    tokenRow.append(button(logTokenSaved ? '更换 Token' : '设置 Token', () => openTokenDialog('save'), {
      disabled: logBusy,
    }));
    if (logTokenSaved) tokenRow.append(button('清除 Token', removeToken, { disabled: logBusy }));
    section.append(tokenRow);
    if (tokenDialogOpen) section.append(renderTokenDialog());
    main.append(section);
  }

  function updateAiConfig(config: AiConfig | null) {
    try {
      saveAiConfig(config);
      aiSettingsMessage = config ? 'AI 讲解设置已保存在本机。' : '已清除本机 AI 讲解设置。';
      aiDraft = null;
    } catch {
      aiSettingsMessage = '无法更新本机 AI 讲解设置。';
    }
    rerender();
  }

  function renderAiSettings(main: HTMLElement) {
    const configured = readAiConfig();
    const section = element('section', '', 'settings');
    section.append(element('h2', 'AI 错题讲解设置'));
    section.append(element('p', configured
      ? `已配置 · ${configured.mode === 'direct' ? '直连 API' : '本地代理'}`
      : embedded ? '可使用当前学习中心的同源代理。' : '可连接本地代理或直连 API。', 'hint'));
    if (aiSettingsMessage) section.append(element('p', aiSettingsMessage, 'hint'));

    const config = aiDraft;
    if (!config) {
      const actions = element('div', '', 'button-row');
      actions.append(button(configured ? '修改 AI 设置' : '配置 AI 讲解', () => {
        aiDraft = configured ?? {
          mode: embedded ? 'proxy' : 'direct', baseUrl: '', apiKey: '', model: '',
          proxyUrl: embedded ? window.location.origin : '',
        };
        aiSettingsMessage = '';
        rerender();
      }));
      if (configured) actions.append(button('清除 AI 设置', () => updateAiConfig(null)));
      section.append(actions);
    } else {
      const form = element('form', '', 'ai-config');
      const mode = document.createElement('select');
      for (const [value, label] of [['direct', '直连 API'], ['proxy', '本地代理']] as const) {
        const option = element('option', label);
        option.value = value;
        mode.append(option);
      }
      mode.value = config.mode;
      mode.dataset.focusKey = 'ai-connection';
      const modeRow = element('label', '连接方式');
      modeRow.append(mode);
      form.append(modeRow);
      const fields = [
        ['baseUrl', 'API Base URL', 'url', 'https://api.openai.com/v1'],
        ['model', '模型', 'text', 'gpt-4o-mini'],
        ['apiKey', 'API Key', 'password', ''],
        ['proxyUrl', '本地代理地址', 'url', 'http://127.0.0.1:4173'],
      ] as const;
      const syncFields = fields.map(([key, label, type, placeholder]) => {
        const row = element('label', label);
        const input = document.createElement('input');
        input.type = type;
        input.dataset.focusKey = key;
        input.required = true;
        input.autocomplete = 'off';
        input.autocapitalize = 'off';
        input.spellcheck = false;
        input.placeholder = placeholder;
        input.value = config[key];
        input.addEventListener('input', () => { config[key] = input.value; });
        input.pattern = type === 'url' ? 'https?://.+' : '.*\\S.*';
        row.append(input);
        form.append(row);
        return () => { row.hidden = input.disabled = (key === 'proxyUrl') !== (config.mode === 'proxy'); };
      });
      mode.addEventListener('change', () => {
        config.mode = mode.value === 'proxy' ? 'proxy' : 'direct';
        syncFields.forEach(sync => sync());
      });
      syncFields.forEach(sync => sync());
      const actions = element('div', '', 'button-row');
      const save = element('button', '保存 AI 设置');
      save.type = 'submit';
      actions.append(save, button('取消', () => {
        aiDraft = null;
        rerender();
      }));
      form.append(actions, element('p', '设置只保存在本机。请求讲解时，题目和作答会发送给所选服务。', 'hint'));
      form.addEventListener('submit', (event) => {
        event.preventDefault();
        updateAiConfig(config.mode === 'proxy'
          ? { mode: 'proxy', proxyUrl: config.proxyUrl.trim(), baseUrl: '', apiKey: '', model: '' }
          : { mode: 'direct', proxyUrl: '', baseUrl: config.baseUrl.trim(), apiKey: config.apiKey.trim(), model: config.model.trim() });
      });
      section.append(form);
    }
    main.append(section);
  }

  function updateLanSyncConfig(config: LanSyncConfig | null) {
    try {
      saveLanSyncConfig(config);
      lanSyncDraft = null;
      lanSyncFormError = '';
      practice.state.syncConnected = false;
      practice.state.todayBankIds = [];
      practice.state.syncMessage = practice.state.syncError = '';
    } catch (error) {
      lanSyncFormError = (error as Error).message;
    }
    rerender();
  }

  function renderLanSync(main: HTMLElement, state: PracticeState) {
    const configured = readLanSyncConfig();
    const section = element('section', '', 'settings');
    section.append(element('h2', '自动同步设置'), element('p', configured
      ? `${configured.curriculumId} · ${configured.serverUrl}`
      : '当前使用离线模式。', 'hint sync-config-summary'));
    const actions = element('div', '', 'button-row');
    const draft = lanSyncDraft;
    if (draft) {
      const form = element('form', '', 'ai-config');
      form.id = 'lan-sync-config';
      const fields = [
        ['serverUrl', '服务端地址', 'url', 'http://127.0.0.1:4173 或 https://你的电脑.local:4173'],
        ['curriculumId', '课程体系 ID', 'text', 'power_up_l1'],
        ['learnerId', '学习者 ID（选填，留空自动获取）', 'text', ''],
      ] as const;
      for (const [key, label, type, placeholder] of fields) {
        const row = element('label', label);
        const input = document.createElement('input');
        input.type = type;
        input.dataset.focusKey = key;
        input.required = key !== 'learnerId';
        input.autocapitalize = 'off';
        input.spellcheck = false;
        input.placeholder = placeholder;
        input.value = draft[key] ?? '';
        input.addEventListener('input', () => { draft[key] = input.value; });
        row.append(input);
        form.append(row);
      }
      const save = element('button', '保存同步配置');
      save.type = 'submit';
      actions.append(save, button('取消', () => {
        lanSyncDraft = null;
        lanSyncFormError = '';
        rerender();
      }));
      form.append(actions);
      form.addEventListener('submit', (event) => {
        event.preventDefault();
        updateLanSyncConfig(draft);
      });
      section.append(form);
    } else {
      const disabled = state.syncing || state.loading || state.importing;
      if (configured) actions.append(
        button('立即拉取今日题包', () => practice.pullTodayBanks(configured), { disabled }),
        button('立即回传记录', () => practice.syncAttemptsNow(configured), { disabled }),
      );
      actions.append(button(configured ? '修改同步配置' : '配置家庭同步', () => {
        lanSyncDraft = configured ?? { serverUrl: '', curriculumId: '' };
        lanSyncFormError = '';
        rerender();
        root.querySelector<HTMLInputElement>('#lan-sync-config input')?.focus();
      }, { disabled: state.syncing }));
      if (configured) actions.append(button('清除同步', () => updateLanSyncConfig(null), { disabled: state.syncing }));
      section.append(actions);
    }
    if (state.syncing || state.syncMessage) {
      const message = element('p', state.syncing ? '正在同步…' : state.syncMessage, 'hint');
      message.setAttribute('role', 'status');
      section.append(message);
    }
    if (lanSyncFormError || state.syncError) {
      const error = element('p', lanSyncFormError || state.syncError, 'error');
      error.setAttribute('role', 'alert');
      section.append(error);
    }
    main.append(section);
  }

  async function openOnlineResources() {
    onlineDialogOpen = true;
    onlineResources = null;
    onlineError = '';
    render(practice.state);
    try {
      const response = await fetch(resourceUrl('online-banks/index.json'), { cache: 'no-store' });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      onlineResources = await response.json();
    } catch (error) {
      onlineError = `无法读取线上资源：${(error as Error).message}`;
    }
    if (onlineDialogOpen) render(practice.state);
  }

  function renderDataTools(main: HTMLElement, state: PracticeState) {
    const tools = element('section', '', 'settings');
    tools.append(element('h2', '题库与离线管理'));
    const row = element('div', '', 'button-row');
    const disabled = state.importing || state.loading || state.syncing;
    row.append(button('线上资源', openOnlineResources, { disabled }));
    const bankFile = document.createElement('input');
    bankFile.type = 'file';
    bankFile.accept = '.zip,.json';
    bankFile.setAttribute('aria-label', '选择题库文件');
    bankFile.hidden = true;
    bankFile.disabled = disabled;
    bankFile.addEventListener('change', () => {
      if (bankFile.files![0]) practice.installBank(bankFile.files![0]);
    });
    row.append(button('本地导入 ZIP / JSON', () => bankFile.click(), { disabled }), bankFile);
    if (state.bank?.local) row.append(button('删除本机题库资源', practice.deleteLocalBank, { disabled }));
    tools.append(row);
    const backupRow = element('div', '', 'button-row');
    const backupFile = document.createElement('input');
    backupFile.type = 'file';
    backupFile.accept = '.json';
    backupFile.setAttribute('aria-label', '选择学习备份文件');
    backupFile.hidden = true;
    backupFile.addEventListener('change', () => {
      if (backupFile.files?.[0]) practice.importBackup(backupFile.files[0]);
    });
    backupRow.append(button('导出学习备份', async () => {
      const backup = await practice.exportBackup();
      if (!backup) return;
      const link = document.createElement('a');
      link.href = URL.createObjectURL(backup);
      link.download = `practice-backup-${new Date().toISOString().slice(0, 10)}.json`;
      link.click();
      setTimeout(() => URL.revokeObjectURL(link.href), 1000);
    }, { disabled }), button('导入学习备份', () => backupFile.click(), { disabled }), backupFile);
    tools.append(backupRow);
    if (state.importing) tools.append(element('p', `${state.importOnline ? '正在下载并导入' : '正在导入'}，已保存 ${state.importCount} 个文件…`));
    if (state.storageStatus) tools.append(element('p', state.storageStatus));
    if (state.bank) {
      const { questionReady, audioReadyCount, audioTotal, imageReadyCount, imageTotal } = state.offline;
      const complete = questionReady && audioReadyCount === audioTotal && imageReadyCount === imageTotal;
      const images = imageTotal ? ` · 图片 ${imageReadyCount}/${imageTotal} 已保存` : '';
      tools.append(element('p', `${bankName(state.bank)}：题目${questionReady ? '已保存' : '未保存'} · 音频 ${audioReadyCount}/${audioTotal} 已保存${images}${complete ? ' · 可离线使用' : ''}`, 'hint'));
      if (!state.bank.local && !state.offline.available) {
        tools.append(element('p', '离线服务尚未就绪。'));
      }
      if (state.offline.error) tools.append(element('p', state.offline.error, 'error'));
    }
    main.append(tools);

    if (onlineDialogOpen) {
      const dialog = element('dialog', '', 'online-resources-dialog');
      dialog.append(element('h3', '线上资源'));
      if (onlineError) dialog.append(element('p', onlineError, 'error'));
      else if (!onlineResources) dialog.append(element('p', '正在读取 Release 题库…'));
      else if (!onlineResources.length) dialog.append(element('p', '暂无可下载的题库。'));
      else for (const item of onlineResources) {
        const resource = element('div', '', 'online-resource');
        resource.append(element('span', `${item.name} · ${item.fileName} · ${Math.round(item.size / 1048576)} MiB`));
        resource.append(button('下载并导入', () => {
          onlineDialogOpen = false;
          render(practice.state);
          practice.installBank(resourceUrl(item.path).href);
        }, { disabled: state.importing }));
        dialog.append(resource);
      }
      dialog.append(button('关闭', () => {
        onlineDialogOpen = false;
        render(practice.state);
      }));
      dialog.addEventListener('close', () => { onlineDialogOpen = false; });
      main.append(dialog);
    }
  }

  function renderHome(main: HTMLElement, state: PracticeState) {
    const header = element('header', '', 'top-bar');
    const title = element('div', '', 'top-bar-title');
    if (embedded) {
      const back = element('a', '← 返回今日学习', 'back-link');
      back.href = '/';
      title.append(back);
    }
    title.append(element('h1', '互动练习', 'app-title'));
    const actions = element('div', '', 'top-bar-actions');
    const config = readLanSyncConfig();
    const connected = config && navigator.onLine && state.syncConnected;
    const syncLabel = connected ? '已连接本地学习中心' : config && navigator.onLine ? '已配置本地同步' : '离线模式';
    actions.append(element('span', syncLabel, `sync-pill${connected ? ' connected' : ''}`));
    if (config) actions.append(button(state.syncing ? '正在刷新…' : '刷新今日题包', () => practice.pullTodayBanks(config), {
      disabled: state.syncing || state.importing || state.loading || !navigator.onLine,
    }));
    actions.append(button('家长与设备设置', practice.openSettings, { className: 'settings-button' }));
    header.append(title, actions);
    main.append(header);
    renderNotices(main, state);

    if (!state.banks.length) {
      if (!state.loading) main.append(element('p', '暂无可用题库，可在家长与设备设置中导入。', 'hint'));
      return;
    }

    const bankBusy = state.loading || state.importing;
    const switcher = element('div', '', 'bank-switcher');
    switcher.setAttribute('role', 'group');
    switcher.setAttribute('aria-label', '选择题库');
    switcher.append(element('span', '题库', 'bank-switcher-label'));
    const bankLabel = (entry: BankEntry) => `${bankName(entry)} · ${entry.questionCount} 题${
      state.todayBankIds.includes(entry.bankId) ? ' · 今日题包' : ''}`;
    if (state.banks.length <= 4) {
      for (const entry of state.banks) {
        const active = entry.bankId === state.bank?.bankId;
        const choice = button(bankLabel(entry), () => {
          if (!active) practice.selectBank(entry.bankId);
        }, { className: 'bank-choice', disabled: bankBusy || state.syncing });
        choice.dataset.focusKey = `bank-${entry.bankId}`;
        choice.setAttribute('aria-pressed', String(active));
        switcher.append(choice);
      }
    } else {
      const selector = document.createElement('select');
      selector.setAttribute('aria-label', '选择题库');
      selector.dataset.focusKey = 'bank-selector';
      selector.disabled = bankBusy || state.syncing;
      for (const entry of state.banks) {
        const option = element('option', bankLabel(entry));
        option.value = entry.bankId;
        option.selected = entry.bankId === state.bank?.bankId;
        selector.append(option);
      }
      selector.addEventListener('change', () => practice.selectBank(selector.value));
      switcher.append(selector);
    }
    main.append(switcher);

    if (!state.bank) return;
    const bankStats = state.stats!;
    const wrongCount = practice.wrongQuestions().length;
    const mediaPending = practice.localMediaPending();
    const cannotStart = bankBusy || mediaPending || !bankStats.total;
    const card = element('section', '', 'bank-card');
    const cardHeading = element('div', '', 'bank-card-heading');
    cardHeading.append(element('h2', bankName(state.bank)));
    if (state.todayBankIds.includes(state.bank.bankId)) cardHeading.append(element('span', '今日题包', 'today-label'));
    card.append(cardHeading);
    const description = state.bank.description || (state.bank.meta?.subjectId === 'english'
      ? '英语练习 · 可离线作答' : '已保存在本机，可离线练习。');
    card.append(element('p', description, 'bank-description'));
    const progress = element('div', '', 'bank-progress');
    const progressLabel = element('div', '', 'progress-label');
    progressLabel.append(element('span', `已完成 ${bankStats.completed} / ${bankStats.total} 题`),
      element('span', `正确率 ${bankStats.accuracy}`));
    progress.append(progressLabel, progressBar(bankStats.completed, bankStats.total, '题库完成进度'));
    card.append(progress);
    const stats = element('dl', '', 'stats');
    for (const [label, value] of [
      ['总题数', bankStats.total], ['已完成', bankStats.completed],
      ['已答对', bankStats.correct], ['错题待练', wrongCount],
    ] as const) {
      const item = element('div', '', 'stat');
      item.append(element('dt', label), element('dd', String(value)));
      stats.append(item);
    }
    card.append(stats);
    const savedPosition = state.bank.positionById.get(state.savedQuestionId ?? '');
    const savedQuestion = savedPosition === undefined ? null : state.bank.questions[savedPosition];
    const practiceActions = element('div', '', 'button-row bank-actions');
    practiceActions.append(button(mediaPending ? '正在准备离线资源…' : savedQuestion
      ? `继续第 ${savedQuestion.displayNumber} 题` : '开始练习', practice.start, {
      disabled: cannotStart, className: 'primary start-practice',
    }));
    if (wrongCount) practiceActions.append(button(`错题巩固（${wrongCount} 题）`, () => {
      selectedWrongIds.clear();
      practice.openWrongBook();
    }, { disabled: bankBusy, className: 'review-action' }));
    card.append(practiceActions);

    const secondary = element('div', '', 'bank-secondary');
    secondary.append(button('重新开始本套练习', () => {
      if (window.confirm('清空当前题库的已完成、正确、错误计数，并从第一题开始？错题集会保留。')) {
        practice.resetFromStart();
      }
    }, { disabled: cannotStart, className: 'quiet-button' }));

    const jumpDetails = document.createElement('details');
    jumpDetails.open = jumpOpen;
    jumpDetails.addEventListener('toggle', () => { jumpOpen = jumpDetails.open; });
    const jumpSummary = element('summary', '跳到指定题号');
    jumpSummary.dataset.focusKey = 'jump-details';
    jumpDetails.append(jumpSummary);
    const jump = element('form', '', 'jump-form');
    const input = document.createElement('input');
    input.type = 'text';
    input.value = jumpValue;
    input.placeholder = '输入题号，如 001';
    input.setAttribute('aria-label', '指定题号');
    input.dataset.focusKey = 'jump-number';
    input.addEventListener('input', () => { jumpValue = input.value; });
    const submit = element('button', '跳转');
    submit.type = 'submit';
    submit.disabled = cannotStart;
    jump.append(input, submit);
    jump.addEventListener('submit', (event) => {
      event.preventDefault();
      practice.jumpToNumber(input.value);
      if (practice.state.screen === 'practice') {
        jumpOpen = false;
        jumpValue = '';
      }
    });
    jumpDetails.append(jump);
    secondary.prepend(jumpDetails);
    card.append(secondary);
    main.append(card);
  }

  function renderDisplaySettings(main: HTMLElement, state: PracticeState) {
    const settings = element('section', '', 'settings');
    settings.append(element('h2', '画面与朗读设置'));
    const controls = element('div', '', 'button-row');
    controls.append(
      button('字号减小', () => practice.changeFontSize(-2)),
      element('span', `${state.settings.fontSize}px`),
      button('字号增大', () => practice.changeFontSize(2)),
    );
    settings.append(controls);
    if (document.fullscreenEnabled && document.documentElement.requestFullscreen) {
      const fullscreenButton = button(document.fullscreenElement ? '退出全屏' : '进入全屏', async () => {
        try {
          if (document.fullscreenElement) await document.exitFullscreen();
          else {
            const options: FullscreenOptions & { keyboardLock: 'browser' } = { keyboardLock: 'browser' };
            await document.documentElement.requestFullscreen(isIPad ? options : undefined);
            root.tabIndex = -1;
            root.focus({ preventScroll: true });
          }
        } catch {
          fullscreenButton.after(element('p', '无法切换全屏，请通过浏览器菜单切换。', 'error'));
        }
      }, { className: 'fullscreen-toggle' });
      settings.append(fullscreenButton);
      if (isIPad) settings.append(element('p', '旧版 iPadOS（包括 16.6）在网页全屏中可能拦截字母键和 Enter；需要无导航栏并使用键盘时，请从主屏幕图标打开。', 'action-hint'));
    }
    const audioSettings = element('div', '', 'audio-settings');
    for (const [kind, label, checked] of [
      ['question', '进入题目自动朗读', state.settings.autoQuestion],
      ['explanation', '提交后自动朗读解析', state.settings.autoExplanation],
    ] as const) {
      const row = element('label', '', 'setting-row');
      const checkbox = document.createElement('input');
      checkbox.type = 'checkbox';
      checkbox.checked = checked;
      checkbox.dataset.focusKey = `auto-${kind}`;
      checkbox.addEventListener('change', () => practice.setAutoPlay(kind, checkbox.checked));
      row.append(checkbox, element('span', label));
      audioSettings.append(row);
    }
    const rateRow = element('label', '', 'setting-row');
    rateRow.append(element('span', '朗读语速'));
    const rate = document.createElement('select');
    rate.dataset.focusKey = 'audio-rate';
    for (const value of [0.75, 1, 1.25, 1.5]) {
      const option = element('option', `${value} 倍`);
      option.value = String(value);
      option.selected = value === state.settings.rate;
      rate.append(option);
    }
    rate.addEventListener('change', () => practice.changeRate(Number(rate.value)));
    rateRow.append(rate);
    audioSettings.append(rateRow);
    settings.append(audioSettings);
    main.append(settings);
  }

  function renderKeyboardSettings(main: HTMLElement, state: PracticeState) {
    const settings = settingsDetails('keyboard-settings', '电视与蓝牙小键盘按键映射');
    settings.append(element('p', '先选动作，再按一次物理键；显示收到的按键并保存到本机。'));
    const keyRows = element('div', '', 'key-rows');
    for (const [action, label] of keyActions) {
      const row = element('div', '', 'key-row');
      row.append(element('span', label), element('span', keyName(state.settings.keyMap[action])));
      const bind = button(capturingAction === action ? '请按键…' : '设置', () => {
        capturingAction = action;
        keyFeedback = '';
        render(state);
      });
      bind.dataset.focusKey = `key-${action}`;
      bind.setAttribute('aria-label', `设置${label}的按键`);
      row.append(bind);
      keyRows.append(row);
    }
    settings.append(keyRows);
    if (keyFeedback) settings.append(element('p', keyFeedback, 'hint'));
    main.append(settings);
  }

  function renderSettings(main: HTMLElement, state: PracticeState) {
    const header = element('header', '', 'top-bar');
    header.append(button('← 返回练习', () => {
      capturingAction = null;
      practice.closeSettings();
    }, { className: 'quiet-button' }), element('h1', '家长与设备设置', 'app-title'));
    main.append(header);
    renderNotices(main, state);
    const grid = element('div', '', 'settings-grid');
    renderDataTools(grid, state);
    renderLanSync(grid, state);
    renderDisplaySettings(grid, state);
    renderAiSettings(grid);
    renderKeyboardSettings(grid, state);
    renderLogTools(grid, state);
    main.append(grid);
  }

  function renderNotices(main: HTMLElement, state: PracticeState) {
    const message = state.error || state.notice || (state.loading && !state.bank ? '正在加载…' : '');
    if (message) {
      const notice = element('p', message, state.error ? 'error page-notice' : 'hint page-notice');
      notice.setAttribute('role', state.error ? 'alert' : 'status');
      main.append(notice);
    }
    if (state.screen !== 'home') return;
    if (state.syncError || state.syncMessage) {
      const notice = element('p', state.syncError || state.syncMessage, state.syncError ? 'error page-notice' : 'hint page-notice');
      notice.setAttribute('role', state.syncError ? 'alert' : 'status');
      main.append(notice);
    }
    if (state.offline.updateAvailable) {
      const update = element('div', '', 'update-notice');
      update.append(element('span', '新版本已准备好。'), button('更新应用', practice.activateUpdate));
      main.append(update);
    }
  }

  function renderWrongBook(main: HTMLElement, state: PracticeState) {
    const questions = practice.wrongQuestions();
    const header = element('header', '', 'top-bar');
    header.append(button('← 返回练习', practice.closeWrongBook, { className: 'quiet-button' }),
      element('h1', `错题巩固 · ${questions.length} 题`, 'app-title'));
    main.append(header);
    renderNotices(main, state);
    const card = element('section', '', 'bank-card');
    main.append(card);
    if (!questions.length) {
      card.append(element('p', '目前没有错题。'));
      return;
    }
    const mediaPending = practice.localMediaPending();
    card.append(button(mediaPending ? '正在准备离线资源…' : '开始练习错题', practice.startWrongReview, {
      className: 'primary', disabled: state.loading || state.importing || mediaPending,
    }));
    card.append(element('p', '勾选题目后可移出错题集；再次答错时会重新加入。', 'hint'));
    const selectAll = element('label', '', 'setting-row');
    const all = document.createElement('input');
    all.type = 'checkbox';
    all.dataset.focusKey = 'all-wrong-items';
    all.checked = questions.every((question) => selectedWrongIds.has(question.id));
    all.addEventListener('change', () => {
      for (const question of questions) {
        if (all.checked) selectedWrongIds.add(question.id);
        else selectedWrongIds.delete(question.id);
      }
      render(state);
    });
    selectAll.append(all, element('span', '全选'));
    card.append(selectAll);
    const list = element('div', '', 'wrong-list');
    for (const question of questions) {
      const row = element('label', '', 'wrong-item');
      const check = document.createElement('input');
      check.type = 'checkbox';
      check.dataset.focusKey = `wrong-${question.id}`;
      check.checked = selectedWrongIds.has(question.id);
      check.addEventListener('change', () => {
        if (check.checked) selectedWrongIds.add(question.id);
        else selectedWrongIds.delete(question.id);
        render(state);
      });
      row.append(check, element('span', `第 ${question.displayNumber} 题：${question.stem}`));
      list.append(row);
    }
    card.append(list);
    const selectedCount = questions.filter((question) => selectedWrongIds.has(question.id)).length;
    card.append(button(`移出所选（${selectedCount}）`, async () => {
      if (await practice.removeWrong([...selectedWrongIds])) {
        selectedWrongIds.clear();
        render(practice.state);
      }
    }, { disabled: !selectedCount }));
  }

  function renderPractice(main: HTMLElement, state: PracticeState) {
    const bank = state.bank!;
    const question = practice.currentQuestion();
    if (!question) return;
    const result = practice.currentResult();
    const draft = practice.currentDraft();
    const showResult = !!result;
    const { index, total, reviewing } = practice.navigation();

    const header = element('header', '', 'practice-header');
    header.append(button(reviewing ? '← 返回错题' : '← 返回题库', practice.backToBanks, { disabled: state.submitting }));
    const progress = element('div', '', 'practice-progress');
    const location = element('div', '', 'practice-location');
    location.append(element('strong', `第 ${question.displayNumber} 题 · ${question.type === 'multiple' ? '多选' : '单选'}`),
      element('span', reviewing ? '错题巩固' : bankName(bank), 'practice-bank-name'),
      element('span', `${index + 1} / ${total}`, 'practice-count'));
    progress.append(location, progressBar(index + 1, total, '当前练习位置'));
    header.append(progress);
    main.append(header);

    const content = element('section', '', `practice-content ${showResult
      ? `result-view ${result.isCorrect ? 'correct' : 'incorrect'}` : 'question-view'}`);
    content.tabIndex = 0;
    content.dataset.contentKey = `${bank.bankId}/${question.id}/${showResult ? 'result' : 'question'}`;
    content.style.fontSize = `${state.settings.fontSize}px`;
    if (showResult) {
      content.append(element('h3', result.isCorrect ? '回答正确' : '回答错误'));
      content.append(element('p', `你的答案：${answerLabels(question, result.selectedOptionIds)}`));
      content.append(element('p', `正确答案：${answerLabels(question, question.correctOptionIds)}`));
      content.append(element('p', question.explanation || '本题暂无解析', 'explanation'));
      const ai = element('div', '', 'ai-result');
      if (state.aiExplanation) {
        const speak = button(state.aiSpeaking ? '停止朗读' : '朗读 AI 讲解', practice.toggleAiSpeech, {
          disabled: !explanationSpeechSupported,
        });
        if (!explanationSpeechSupported) speak.title = '当前浏览器不支持朗读';
        ai.append(speak, element('p', state.aiExplanation, 'explanation'));
      } else {
        ai.append(button(state.aiLoading ? '正在获取讲解…' : 'AI 讲解本题', practice.explainAnswer, {
          disabled: state.aiLoading,
        }));
      }
      if (state.aiMessage) ai.append(element('p', state.aiMessage, 'hint'));
      content.append(ai);
    } else {
      renderQuestionContent(content, question, {
        selectedOptionIds: draft?.selectedOptionIds ?? [],
        optionCursor: state.optionCursor,
        submitting: state.submitting,
        onSelectOption: (id) => practice.selectOption(id),
        resolveMediaUrl: (path) => resourceUrl(path).href,
      });
    }
    const body = element('div', '', 'practice-body');
    body.append(content);
    main.append(body);
    const footer = element('footer', '', 'practice-footer');
    if (state.error) footer.append(element('p', state.error, 'error practice-message'));
    if (state.notice) footer.append(element('p', state.notice, 'hint practice-message'));
    if (!showResult && state.voiceHint) footer.append(element('p', state.voiceHint, 'hint practice-message'));

    const selected = showResult ? result.selectedOptionIds : draft?.selectedOptionIds ?? [];
    const status = element('div', '', 'practice-status');
    status.append(element('span', showResult ? '已提交' : state.submitting ? '保存中…' : '待提交'));
    status.append(element('span', `已选：${selected.length ? answerLabels(question, selected) : '无'}`));
    if (question.options.length > 6 && !showResult) {
      status.append(element('span', `当前选项：${question.options[state.optionCursor]?.label ?? ''}`));
    }
    const audioLabel = state.audio.kind === 'option' ? '选项' : state.audio.kind === 'question' ? '题目' : '解析';
    status.append(element('span', state.audio.message || (state.audio.status === 'playing'
      ? `${audioLabel}播放中`
      : state.audio.status === 'loading' ? '音频加载中' : '音频未播放')));
    footer.append(status);
    const keys = state.settings.keyMap;
    const moveKeys = keys.previous === 'ArrowLeft' && keys.next === 'ArrowRight'
      ? '← / →' : `${keyName(keys.previous)} / ${keyName(keys.next)}`;
    const shortcuts = element('p', showResult
      ? `${keyName(keys.replay)} 重读解析 · ${moveKeys} 切题 · 滚轮阅读`
      : `A–F 或小键盘 1–6 选答 · ${keyName(keys.submit)} 提交 · ${moveKeys} 切题 · ${keyName(keys.replay)} 重读`, 'action-hint');

    const actions = element('nav', '', 'practice-actions');
    actions.append(button('上一题', () => practice.move(-1), {
      disabled: state.submitting || index === 0,
    }));
    const audioKind = showResult ? 'explanation' : 'question';
    actions.append(button(question.audio?.[audioKind] ? `朗读${showResult ? '解析' : '题目'}` : `暂无${showResult ? '解析' : '题目'}音频`,
      showResult ? practice.playExplanation : practice.playQuestion, {
      disabled: !question.audio?.[audioKind],
    }));
    const voice = button(state.voiceListening ? '正在听…' : '语音选答案', practice.listenForOption, {
      disabled: !voiceSelectionSupported || state.voiceListening || state.submitting || showResult,
    });
    if (!voiceSelectionSupported) voice.title = '当前浏览器不支持语音选答案';
    else if (showResult || state.submitting) voice.title = '重新作答后可使用语音选答案';
    actions.append(voice);
    actions.append(showResult
      ? button('重新作答', practice.redo, { disabled: state.submitting })
      : button(state.submitting ? '保存中…' : '提交答案', practice.submit, {
        disabled: state.submitting || !draft?.selectedOptionIds.length, className: 'primary',
      }));
    actions.append(button(index === total - 1 ? '已到末题' : '下一题', () => practice.move(1), {
      disabled: state.submitting || index === total - 1,
    }));
    footer.append(actions, shortcuts);
    main.append(footer);
  }

  function render(state: PracticeState) {
    const previousScreen = root.firstElementChild?.getAttribute('data-screen');
    const previousContent = root.querySelector<HTMLElement>('.practice-content');
    const scrollKey = previousContent?.dataset.contentKey;
    const scrollTop = readingScroller()?.scrollTop ?? 0;
    const focusedKey = root.contains(document.activeElement) ? (document.activeElement as HTMLElement).dataset.focusKey : null;
    const main = element('main', '', 'page');
    main.dataset.screen = state.screen;
    if (state.screen === 'practice') {
      main.classList.add('practice-page');
      // iPad 走 document 原生滚动，头部和底部由 .practice-document 的 sticky 固定。
      if (isIPad) main.classList.add('practice-document');
    }
    if (state.screen === 'practice' && state.bank) renderPractice(main, state);
    else if (state.screen === 'wrongBook' && state.bank) renderWrongBook(main, state);
    else if (state.screen === 'settings') renderSettings(main, state);
    else renderHome(main, state);
    root.replaceChildren(main);
    root.querySelector<HTMLDialogElement>('.online-resources-dialog:not(.token-dialog)')?.showModal();
    root.querySelector<HTMLDialogElement>('.token-dialog')?.showModal();
    const content = root.querySelector<HTMLElement>('.practice-content');
    // 同一题内保留阅读位置；换题或提交后从题目顶部开始。
    // iPad 滚的是 document，所以位置也要存回 document.scrollingElement。
    if (content) readingScroller()!.scrollTop = content.dataset.contentKey === scrollKey ? scrollTop : 0;
    else if (previousScreen && previousScreen !== state.screen) window.scrollTo(0, 0);
    if (focusedKey) {
      const focused = [...root.querySelectorAll<HTMLElement>('[data-focus-key]')].find(item => item.dataset.focusKey === focusedKey);
      focused?.focus({ preventScroll: true });
    }
    if ((state.screen === 'practice' || capturingAction) && !root.contains(document.activeElement)) {
      if (state.screen === 'practice') content?.focus({ preventScroll: true });
      else {
        root.tabIndex = -1;
        root.focus({ preventScroll: true });
      }
    } else if (previousScreen && previousScreen !== state.screen && !root.contains(document.activeElement)) {
      const heading = main.querySelector('h1');
      if (heading) {
        heading.tabIndex = -1;
        heading.focus({ preventScroll: true });
      }
    }
  }

  window.addEventListener('keydown', (event) => {
    const code = event.code && event.code !== 'Unidentified' ? event.code : event.key;
    const keyCode = /^[a-z]$/i.test(event.key) ? `Key${event.key.toUpperCase()}` : event.key;
    if (capturingAction && practice.state.screen === 'settings') {
      if (event.repeat || ['Shift', 'Control', 'Alt', 'Meta'].includes(event.key)) return;
      event.preventDefault();
      practice.setKeyBinding(capturingAction, code);
      keyFeedback = `收到 ${event.key}（${code}），已保存。`;
      capturingAction = null;
      render(practice.state);
      return;
    }
    if (practice.state.screen !== 'practice') return;
    if (event.target instanceof Element && event.target.closest('input, textarea, select, [contenteditable="true"]')) return;
    const bindings = Object.entries(practice.state.settings.keyMap);
    const action = bindings.find(([, mapped]) => mapped === code)?.[0]
      ?? bindings.find(([, mapped]) => mapped === keyCode)?.[0]
      ?? keypadAction(code);
    if (!action) return;
    event.preventDefault();
    if (action === 'scrollUp' || action === 'scrollDown') {
      const scroller = readingScroller();
      scroller?.scrollBy({ top: (action === 'scrollDown' ? 1 : -1) * scroller.clientHeight * 0.75 });
      return;
    }
    if (event.repeat) return;
    practice.performAction(action);
  });
  function scrollReading(event: WheelEvent) {
    if (practice.state.screen !== 'practice' || event.ctrlKey || !event.deltaY) return;
    if (!event.cancelable) return;
    const content = root.querySelector('.practice-content');
    if (!content) return;
    event.preventDefault();
    content.scrollBy({ top: event.deltaY * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? content.clientHeight : 1) });
  }
  // iPad 不接管滚轮：交给 Safari 原生滚动 document，指针停在哪里都能滚。
  // 不要给 iPad 加 wheel 监听或 preventDefault，旋钮的事件不可取消，加了也拦不住，
  // 反而会让人误以为页面滚动了。桌面端仍由这里接管，只滚题目卡片。
  if (!isIPad) root.addEventListener('wheel', scrollReading, { passive: false });
  document.addEventListener('fullscreenchange', () => {
    const toggle = root.querySelector('.fullscreen-toggle');
    if (toggle) toggle.textContent = document.fullscreenElement ? '退出全屏' : '进入全屏';
  });
  window.addEventListener('online', rerender);
  window.addEventListener('offline', rerender);
  practice.subscribe(render);
  render(practice.state);
}
