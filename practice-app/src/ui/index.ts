import { resourceUrl } from '../banks/index';
import {
  explanationSpeechSupported, readAiConfig, saveAiConfig, voiceSelectionSupported, type AiConfig,
} from '../ai/index';
import {
  APP_VERSION, clearLogConfig, clearRuntimeLog, logStats, logText,
  readLogConfig, saveLogConfig, uploadRuntimeLog, verifyLogToken,
} from '../log/index';
import type { KeyAction, PracticeTheme, Question } from '@education-software/contracts/practice';
import type { Practice, PracticeState } from '../practice/index';
import { iconSvg, type IconName } from './icons';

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

function icon(name: IconName, className?: string) {
  const template = document.createElement('template');
  template.innerHTML = iconSvg(name, className);
  return template.content.firstElementChild!;
}

function labelWithIcon(node: HTMLElement, text: string, name: IconName) {
  node.replaceChildren(icon(name), element('span', text));
  return node;
}

function button(text: string, onClick: (event: MouseEvent) => void, {
  disabled = false, className = '', iconName, focusKey = text,
}: { disabled?: boolean; className?: string; iconName?: IconName; focusKey?: string } = {}) {
  const node = element('button', iconName ? '' : text, className);
  if (iconName) labelWithIcon(node, text, iconName);
  node.type = 'button';
  node.disabled = disabled;
  node.dataset.focusKey = focusKey;
  node.addEventListener('click', onClick);
  return node;
}

function progressTrack(value: number, label: string, key: string, className = '') {
  const track = element('div', '', `progress-track ${className}`);
  track.setAttribute('role', 'progressbar');
  track.setAttribute('aria-label', label);
  track.setAttribute('aria-valuenow', String(value));
  track.dataset.progressKey = key;
  const fill = element('div', '', 'progress-fill');
  fill.style.width = `${value}%`;
  track.append(fill);
  return track;
}

function statGrid(metrics: readonly (readonly [string, string, string?])[], className = '') {
  const stats = element('dl', '', `stats ${className}`);
  for (const [label, value, tone = ''] of metrics) {
    const item = element('div', '', `stat ${tone}`);
    item.append(element('dt', label), element('dd', value));
    stats.append(item);
  }
  return stats;
}

function shortcutLegend(items: [string, ...(string | null | undefined)[]][], showScroll = false) {
  const legend = element('ul', '', 'shortcut-legend');
  legend.setAttribute('aria-label', '快捷键');
  for (const [label, ...codes] of items) {
    const keys = codes.filter((code): code is string => Boolean(code));
    if (!keys.length) continue;
    const item = element('li', '', 'shortcut');
    item.append(...keys.map((code) => element('kbd', keyName(code))), element('span', label));
    legend.append(item);
  }
  if (showScroll) legend.append(labelWithIcon(element('li', '', 'shortcut'), '旋钮滚动', 'scroll'));
  return legend;
}

function toggle(label: string, checked: boolean, onChange: (checked: boolean) => void, description = '') {
  const row = element('label', '', 'setting-row');
  const copy = element('span', '', 'setting-copy');
  copy.append(element('span', label));
  if (description) copy.append(element('small', description, 'hint'));
  const input = document.createElement('input');
  input.type = 'checkbox';
  input.className = 'switch';
  input.checked = checked;
  input.setAttribute('role', 'switch');
  input.setAttribute('aria-label', label);
  input.dataset.focusKey = label;
  input.addEventListener('change', () => onChange(input.checked));
  row.append(copy, input);
  return row;
}

function answerLabels(question: Question, ids: string[]) {
  return ids.map((id) => question.options.find((option) => option.id === id)?.label ?? id).join('、');
}

function answerDetails(question: Question, ids: string[]) {
  return ids.map((id) => {
    const option = question.options.find((item) => item.id === id);
    return option ? `${option.label}. ${option.text}` : id;
  });
}

const keyActions: [KeyAction, string, string][] = [
  ['optionPrevious', '上一个选项', '向上切换选项焦点（结果页可向上翻阅）'],
  ['optionNext', '下一个选项', '向下切换选项焦点（结果页可向下翻阅）'],
  ['optionToggle', '勾选 / 取消选项', '单选直接选定，多选勾选或取消'],
  ['submit', '提交 / 下一题', '作答时提交；看完解析再按进入下一题'],
  ['aiAssist', 'AI 助手 / 语音', '作答时语音选答案；结果页 AI 讲解并朗读'],
  ['replay', '重读题目 / 解析', '重播当前题目或解析语音'],
  ['previous', '上一题', '回到本组上一题'],
  ['next', '下一题', '跳到本组下一题'],
  ['scrollUp', '向上阅读', '长题干或解析向上滚动（也可直接用旋钮）'],
  ['scrollDown', '向下阅读', '长题干或解析向下滚动（也可直接用旋钮）'],
  ['redo', '重新作答', '清空本题判题结果重新选择'],
  ['back', '返回首页', '退出当前练习回到首页'],
];

const THEME_CANVAS: Record<PracticeTheme, string> = {
  warm: '#f5f0e4',
  dark: '#121614',
  light: '#f4f7f9',
};

const THEME_OPTIONS: [PracticeTheme, string][] = [
  ['warm', '护眼暖纸'],
  ['dark', '深色剧场'],
  ['light', '标准浅色'],
];

const SESSION_SIZE_OPTIONS: [number, string][] = [
  [10, '10 题 / 组'],
  [15, '15 题 / 组'],
  [20, '20 题 / 组'],
  [0, '自由刷题'],
];

export function keyName(code: string | null | undefined) {
  if (!code) return '未设置';
  const map: Record<string, string> = {
    ArrowUp: '↑',
    ArrowDown: '↓',
    ArrowLeft: '←',
    ArrowRight: '→',
    Space: '空格',
    Enter: 'Enter',
    PageUp: 'PgUp',
    PageDown: 'PgDn',
    Escape: 'Esc',
  };
  if (code in map) return map[code];
  if (code.startsWith('Key')) return code.slice(3);
  if (code.startsWith('Digit')) return code.slice(5);
  if (/^Numpad\d$/.test(code)) return `小键盘 ${code.slice(6)}`;
  return code;
}

export function mountUi(root: HTMLElement, practice: Practice) {
  const isIPad = /iPad/.test(navigator.userAgent)
    || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const themeMeta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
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
  let lastScrolledOptionToken = 0;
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
    const title = labelWithIcon(element('h2', '', 'icon-heading'), '填写 GitHub Token', 'lock');
    title.id = 'token-dialog-title';
    dialog.setAttribute('aria-labelledby', title.id);
    dialog.append(title);
    dialog.append(element('p', tokenDialogMode === 'upload'
      ? '日志仍会保存在本机。填好 Token 并保存后会继续上传本次日志。'
      : '日志仍会保存在本机。Token 只保存在这台设备，用于把日志上传到项目 Issue。', 'hint'));
    const input = document.createElement('input');
    input.type = 'password';
    input.autocomplete = 'off';
    input.autocapitalize = 'off';
    input.spellcheck = false;
    input.setAttribute('aria-label', 'GitHub Token');
    input.placeholder = logTokenSaved ? '已保存，输入新 Token 可替换' : '粘贴 GitHub Token';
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
      saveTokenFromDialog, { disabled: logBusy, className: 'primary', iconName: 'check' }));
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
    const section = element('section', '', 'settings-card');
    section.append(element('h2', '运行日志'));
    section.append(element('p', `本机保存 ${stats.count} 条关键记录（约 ${Math.ceil(stats.bytes / 1024)} KB）。只记录题库、题目、判题、保存和错误等节点，不保存题干与音频内容。`, 'hint'));
    section.append(element('p', `当前版本 ${APP_VERSION}；同一版本、同一用户的上传会追加到同一个 Issue。上传内容会出现在本仓库的公开 Issue 中。`, 'hint'));
    const row = element('div', '', 'button-row');
    row.append(button(logBusy ? '上传中…' : '上传运行日志', uploadLog, {
      disabled: logBusy || state.importing || !stats.count, iconName: 'upload',
    }));
    row.append(button('复制日志', copyLog, { disabled: logBusy || !stats.count, iconName: 'copy' }));
    row.append(button('清除日志', clearLog, { disabled: logBusy || !stats.count, iconName: 'trash' }));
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
    const section = element('section', '', 'settings-card');
    section.append(element('h2', 'AI 讲解设置'));
    section.append(element('p', configured
      ? `已配置 · ${configured.mode === 'direct' ? '直连 API' : 'Tutor 代理'}`
      : '未配置 · 配置后结果页按 AI 键可自动讲解并朗读', 'hint'));
    if (aiSettingsMessage) section.append(element('p', aiSettingsMessage, 'hint'));

    const config = aiDraft;
    if (!config) {
      const actions = element('div', '', 'button-row');
      actions.append(button(configured ? '修改 AI 设置' : '配置 AI 讲解', () => {
        aiDraft = configured ?? { mode: 'direct', baseUrl: '', apiKey: '', model: '', proxyUrl: '' };
        aiSettingsMessage = '';
        rerender();
      }, { iconName: 'spark' }));
      if (configured) actions.append(button('清除 AI 设置', () => updateAiConfig(null)));
      section.append(actions);
    } else {
      const form = element('form', '', 'ai-config');
      const mode = document.createElement('select');
      for (const [value, label] of [['direct', '直连 API'], ['proxy', 'Tutor 代理']] as const) {
        const option = element('option', label);
        option.value = value;
        mode.append(option);
      }
      mode.value = config.mode;
      const modeRow = element('label', '连接方式');
      modeRow.append(mode);
      form.append(modeRow);
      const fields = [
        ['baseUrl', 'API Base URL', 'url', 'https://api.openai.com/v1'],
        ['model', '模型', 'text', 'gpt-4o-mini'],
        ['apiKey', 'API Key', 'password', ''],
        ['proxyUrl', 'Tutor 代理地址', 'url', 'http://127.0.0.1:4173'],
      ] as const;
      const syncFields = fields.map(([key, label, type, placeholder]) => {
        const row = element('label', label);
        const input = document.createElement('input');
        input.type = type;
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
      const save = element('button', '保存 AI 设置', 'primary');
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
    const tools = element('section', '', 'settings-card');
    tools.append(element('h2', '题库与学习数据'));
    const row = element('div', '', 'button-row');
    const disabled = state.importing || state.loading;
    row.append(button('线上资源', openOnlineResources, { disabled, iconName: 'download' }));
    const bankFile = document.createElement('input');
    bankFile.type = 'file';
    bankFile.accept = '.zip,.json';
    bankFile.setAttribute('aria-label', '选择题库文件');
    bankFile.hidden = true;
    bankFile.disabled = disabled;
    bankFile.addEventListener('change', () => {
      if (bankFile.files![0]) practice.installBank(bankFile.files![0]);
    });
    row.append(button('本地导入', () => bankFile.click(), { disabled, iconName: 'folder' }), bankFile);
    if (state.bank?.local) row.append(button('删除本机题库资源', practice.deleteLocalBank, { disabled, iconName: 'trash' }));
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
    }, { disabled, iconName: 'download' }), button('导入学习备份', () => backupFile.click(), { disabled, iconName: 'upload' }), backupFile);
    if (state.bank && state.stats?.total) {
      backupRow.append(button('从头开始当前题库', () => {
        if (window.confirm('清空当前题库的已完成、正确、错误计数，并从第一题开始？错题集会保留。')) {
          practice.resetFromStart();
        }
      }, { disabled: disabled || !state.stats.total, className: 'danger-button', iconName: 'refresh' }));
    }
    tools.append(backupRow);

    if (state.importing) tools.append(element('p', `${state.importOnline ? '正在下载并导入' : '正在导入'}，已保存 ${state.importCount} 个文件…`));
    if (state.storageStatus) tools.append(element('p', state.storageStatus, 'hint'));
    if (state.bank) {
      const complete = state.offline.questionReady && state.offline.audioReadyCount === state.offline.audioTotal;
      tools.append(element('p', `${state.bank.name}：题目${state.offline.questionReady ? '已保存' : '未保存'} · 音频 ${state.offline.audioReadyCount}/${state.offline.audioTotal} 已保存${complete ? ' · 可离线使用' : ''}`, 'hint'));
      if (!state.bank.local && !state.offline.available) {
        tools.append(element('p', '离线服务尚未就绪。', 'hint'));
      }
      if (state.offline.error) tools.append(element('p', state.offline.error, 'error'));
    }
    main.append(tools);

    if (onlineDialogOpen) {
      const dialog = element('dialog', '', 'online-resources-dialog');
      const title = labelWithIcon(element('h2', '', 'icon-heading'), '线上资源', 'download');
      title.id = 'online-resources-title';
      dialog.setAttribute('aria-labelledby', title.id);
      dialog.append(title);
      if (onlineError) dialog.append(element('p', onlineError, 'error'));
      else if (!onlineResources) dialog.append(element('p', '正在读取 Release 题库…'));
      else if (!onlineResources.length) dialog.append(element('p', '暂无可下载的题库。'));
      else for (const item of onlineResources) {
        const resource = element('div', '', 'online-resource');
        const info = element('div', '', 'resource-info');
        info.append(element('strong', item.name), element('small', `${item.fileName} · ${Math.round(item.size / 1048576)} MiB`, 'hint'));
        resource.append(info);
        resource.append(button('下载并导入', () => {
          onlineDialogOpen = false;
          render(practice.state);
          practice.installBank(resourceUrl(item.path).href);
        }, { disabled: state.importing, className: 'primary', iconName: 'download' }));
        dialog.append(resource);
      }
      const actions = element('div', '', 'button-row dialog-actions');
      actions.append(button('关闭', () => {
        onlineDialogOpen = false;
        render(practice.state);
      }, { iconName: 'cross' }));
      dialog.append(actions);
      dialog.addEventListener('close', () => { onlineDialogOpen = false; });
      main.append(dialog);
    }
  }

  function renderHome(main: HTMLElement, state: PracticeState) {
    const topbar = element('header', '', 'home-topbar');
    const brand = element('div', '', 'brand');
    const emblem = element('span', '', 'brand-emblem');
    emblem.append(icon('book'));
    brand.append(emblem, element('h1', '刷题', 'app-title'));
    topbar.append(brand);
    topbar.append(button('家长设置', () => {
      capturingAction = null;
      keyFeedback = '';
      practice.openSettings();
    }, { disabled: state.loading, className: 'settings-entry', iconName: 'settings' }));
    main.append(topbar);

    if (!state.banks.length) {
      if (!state.loading) {
        const empty = element('section', '', 'bank-card');
        empty.append(element('h2', '暂无可用题库'));
        empty.append(button('前往家长设置导入题库', practice.openSettings, { className: 'primary', iconName: 'folder' }));
        main.append(empty);
      }
      return;
    }

    if (state.banks.length > 1) {
      const bankRow = element('div', '', 'bank-picker');
      const label = element('label', '当前题库');
      const selector = document.createElement('select');
      selector.setAttribute('aria-label', '选择题库');
      selector.disabled = state.loading;
      for (const entry of state.banks) {
        const option = element('option', entry.name);
        option.value = entry.bankId;
        option.selected = entry.bankId === state.bank?.bankId;
        selector.append(option);
      }
      selector.addEventListener('change', () => practice.selectBank(selector.value));
      label.append(selector);
      bankRow.append(label);
      main.append(bankRow);
    }

    if (!state.bank) return;
    const bankStats = state.stats!;
    const wrongCount = practice.activeWrongIndices().length;
    const card = element('section', '', 'bank-card hero-card');
    const percent = bankStats.total ? Math.round((bankStats.completed / bankStats.total) * 100) : 0;
    const head = element('header', '', 'hero-head');
    const introduction = element('div', '', 'hero-introduction');
    introduction.append(element('h2', state.bank.name));
    if (state.bank.description) introduction.append(element('p', state.bank.description, 'hint'));
    const completion = element('div', '', 'completion-pill');
    completion.append(element('span', '完成进度'), element('strong', `${percent}%`));
    head.append(introduction, completion);
    card.append(head, progressTrack(percent, '题库完成进度', state.bank.bankId));
    card.append(statGrid([
      ['已完成', `${bankStats.completed}/${bankStats.total}`],
      ['正确率', bankStats.accuracy, 'stat-accent'],
      ['待攻克错题', `${wrongCount} 题`, wrongCount ? 'stat-review' : ''],
    ]));

    const groupPicker = element('div', '', 'session-picker');
    groupPicker.append(element('span', '本次目标', 'session-picker-label'));
    const pillRow = element('div', '', 'segmented-control');
    pillRow.setAttribute('role', 'group');
    pillRow.setAttribute('aria-label', '本次目标');
    for (const [size, label] of SESSION_SIZE_OPTIONS) {
      const active = state.settings.sessionSize === size;
      const pill = button(label, () => practice.setSessionSize(size), {
        disabled: state.loading,
        className: 'segment',
      });
      pill.setAttribute('aria-pressed', String(active));
      pillRow.append(pill);
    }
    groupPicker.append(pillRow);
    card.append(groupPicker);

    const primaryRow = element('div', '', 'button-row hero-actions');
    const startLabel = state.savedQuestionId ? '继续练习' : '开始练习';
    primaryRow.append(button(startLabel, practice.start, {
      disabled: state.loading || !bankStats.total,
      className: 'primary big-cta', iconName: 'play',
    }));
    if (wrongCount > 0) {
      const wrongLimit = state.settings.sessionSize > 0 ? Math.min(state.settings.sessionSize, wrongCount) : wrongCount;
      primaryRow.append(button(
        wrongLimit < wrongCount ? `错题专项（先练 ${wrongLimit} 题）` : `错题专项（${wrongCount} 题）`,
        () => practice.startWrongPractice(state.settings.sessionSize > 0 ? state.settings.sessionSize : undefined),
        { disabled: state.loading, className: 'secondary-cta', iconName: 'refresh' },
      ));
    }
    primaryRow.append(button(`管理错题（${wrongCount}）`, () => {
      selectedWrongIds.clear();
      practice.openWrongBook();
    }, { disabled: state.loading, className: 'subtle-button', iconName: 'list' }));
    card.append(primaryRow);

    const jumpDetails = document.createElement('details');
    jumpDetails.className = 'jump-details';
    jumpDetails.open = jumpOpen;
    jumpDetails.addEventListener('toggle', () => { jumpOpen = jumpDetails.open; });
    jumpDetails.append(labelWithIcon(element('summary', ''), '跳到指定题号', 'chevron'));
    const jump = element('form', '', 'jump-form');
    const input = document.createElement('input');
    input.type = 'text';
    input.value = jumpValue;
    input.placeholder = '输入题号，如 001';
    input.setAttribute('aria-label', '指定题号');
    input.addEventListener('input', () => { jumpValue = input.value; });
    const submitBtn = element('button', '', 'secondary-cta');
    labelWithIcon(submitBtn, '跳转', 'forward');
    submitBtn.type = 'submit';
    submitBtn.disabled = state.loading || !bankStats.total;
    jump.append(input, submitBtn);
    jump.addEventListener('submit', (event) => {
      event.preventDefault();
      practice.jumpToNumber(input.value);
      if (practice.state.screen === 'practice') {
        jumpOpen = false;
        jumpValue = '';
      }
    });
    jumpDetails.append(jump);
    card.append(jumpDetails);
    main.append(card);
  }

  function renderSettings(main: HTMLElement, state: PracticeState) {
    const topbar = element('header', '', 'home-topbar');
    const left = element('div', '', 'button-row');
    left.append(button('返回首页', () => {
      capturingAction = null;
      keyFeedback = '';
      practice.closeSettings();
    }, { disabled: state.importing, iconName: 'back' }));
    left.append(element('h1', '家长设置', 'app-title'));
    topbar.append(left);
    main.append(topbar);

    const displayCard = element('section', '', 'settings-card');
    displayCard.append(element('h2', '显示与护眼'));
    displayCard.append(element('p', '护眼暖纸适合电视观看，深色剧场适合低光环境。', 'hint'));
    const themeRow = element('div', '', 'theme-options');
    themeRow.setAttribute('role', 'group');
    themeRow.setAttribute('aria-label', '显示主题');
    for (const [value, label] of THEME_OPTIONS) {
      const active = state.settings.theme === value;
      const btn = button(label, () => practice.setTheme(value), {
        className: 'theme-option',
      });
      const swatch = element('span', '', 'theme-swatch');
      swatch.dataset.themePreview = value;
      swatch.style.backgroundColor = THEME_CANVAS[value];
      swatch.setAttribute('aria-hidden', 'true');
      btn.replaceChildren(swatch, element('span', label));
      btn.setAttribute('aria-pressed', String(active));
      themeRow.append(btn);
    }
    displayCard.append(themeRow);

    const controls = element('div', '', 'setting-row');
    const stepper = element('div', '', 'font-stepper');
    const decrease = button('A−', () => practice.changeFontSize(-2));
    decrease.setAttribute('aria-label', '减小题面字号');
    const increase = button('A+', () => practice.changeFontSize(2));
    increase.setAttribute('aria-label', '增大题面字号');
    stepper.append(decrease, element('output', `${state.settings.fontSize}px`), increase);
    controls.append(element('span', '题面字号'), stepper);
    displayCard.append(controls);

    displayCard.append(toggle('轻提示音效', state.settings.soundEnabled, practice.setSoundEnabled,
      '切换选项、勾选、判题和完成本组时播放'));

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
      }, { className: 'fullscreen-toggle', iconName: 'fullscreen', focusKey: 'fullscreen' });
      displayCard.append(fullscreenButton);
      if (isIPad) displayCard.append(element('p', '旧版 iPadOS（包括 16.6）在网页全屏中可能拦截字母键和 Enter；需要无导航栏并使用键盘时，请从主屏幕图标打开。', 'action-hint'));
    }

    const audioSettings = element('section', '', 'settings-card');
    audioSettings.append(element('h2', '朗读'));
    for (const [kind, label, checked] of [
      ['question', '进入题目自动朗读', state.settings.autoQuestion],
      ['explanation', '提交后自动朗读解析', state.settings.autoExplanation],
    ] as const) {
      audioSettings.append(toggle(label, checked, (enabled) => practice.setAutoPlay(kind, enabled)));
    }
    const rateRow = element('label', '', 'setting-row');
    rateRow.append(element('span', '朗读语速'));
    const rate = document.createElement('select');
    rate.dataset.focusKey = 'reading-rate';
    for (const value of [0.75, 1, 1.25, 1.5]) {
      const option = element('option', `${value} 倍`);
      option.value = String(value);
      option.selected = value === state.settings.rate;
      rate.append(option);
    }
    rate.addEventListener('change', () => practice.changeRate(Number(rate.value)));
    rateRow.append(rate);
    audioSettings.append(rateRow);
    main.append(displayCard, audioSettings);

    const keyCard = element('section', '', 'settings-card');
    const keyHead = element('div', '', 'section-head');
    keyHead.append(labelWithIcon(element('h2', '', 'icon-heading'), '小键盘按键映射', 'keyboard'));
    keyHead.append(button('恢复默认按键', () => {
      capturingAction = null;
      practice.resetKeyBindings();
      keyFeedback = '已恢复默认按键映射。';
      rerender();
    }, { className: 'subtle-button', iconName: 'refresh' }));
    keyCard.append(keyHead);
    keyCard.append(element('p', '选择题统一用「上一个选项 / 下一个选项 / 勾选」覆盖单选和多选，省出按键给 AI 与流程控制。按键名不重要，点“设置”后按小键盘任意物理键即可绑定。', 'hint'));
    const keyRows = element('div', '', 'key-rows');
    for (const [action, label, desc] of keyActions) {
      const capturing = capturingAction === action;
      const row = element('div', '', capturing ? 'key-row is-capturing' : 'key-row');
      const info = element('div', '', 'key-info');
      info.append(element('strong', label), element('span', desc, 'key-desc'));
      const controlsCol = element('div', '', 'key-controls');
      controlsCol.append(element('kbd', keyName(state.settings.keyMap[action]), 'key-badge'));
      const capture = button(capturing ? '请按键…' : '设置', () => {
        capturingAction = action;
        keyFeedback = '';
        render(state);
      }, { focusKey: `capture-${action}` });
      capture.setAttribute('aria-label', capturing ? `正在等待「${label}」的按键` : `设置「${label}」的按键`);
      capture.setAttribute('aria-pressed', String(capturing));
      controlsCol.append(capture);
      if (state.settings.keyMap[action]) {
        controlsCol.append(button('清除', () => {
          if (capturingAction === action) capturingAction = null;
          practice.clearKeyBinding(action);
          keyFeedback = `已清除「${label}」的按键绑定。`;
          rerender();
        }, { className: 'subtle-button', focusKey: `clear-${action}` }));
      }
      row.append(info, controlsCol);
      keyRows.append(row);
    }
    keyCard.append(keyRows);
    if (keyFeedback) {
      const feedback = element('p', keyFeedback, 'hint');
      feedback.setAttribute('role', 'status');
      keyCard.append(feedback);
    }
    main.append(keyCard);

    renderDataTools(main, state);
    renderAiSettings(main);
    renderLogTools(main, state);
  }

  function renderWrongBook(main: HTMLElement, state: PracticeState) {
    const questions = state.bank!.questions.filter((question) => {
      const item = state.wrong.get(question.id);
      return item?.active && item.revision === question.revision;
    });
    const topbar = element('header', '', 'home-topbar');
    const left = element('div', '', 'button-row');
    left.append(button('返回首页', practice.closeWrongBook, { iconName: 'back' }));
    left.append(element('h1', `错题集 · ${questions.length} 题`, 'app-title'));
    topbar.append(left);
    main.append(topbar);

    if (!questions.length) {
      const empty = element('section', '', 'bank-card');
      empty.append(labelWithIcon(element('p', '', 'icon-heading'), '目前没有错题，继续保持！', 'check'));
      main.append(empty);
      return;
    }

    const actionCard = element('section', '', 'bank-card');
    const practiceRow = element('div', '', 'button-row');
    practiceRow.append(button(`开始刷全部错题（${questions.length} 题）`, () => practice.startWrongPractice(), {
      className: 'primary big-cta', iconName: 'play',
    }));
    if (questions.length > 10) {
      practiceRow.append(button('先刷 10 道错题', () => practice.startWrongPractice(10), {
        className: 'secondary-cta',
      }));
    }
    actionCard.append(practiceRow);
    actionCard.append(element('p', '刷错题不会覆盖正常刷题进度；下方可勾选已掌握的错题移出错题集。', 'hint'));
    main.append(actionCard);

    const selectionBar = element('div', '', 'wrong-selection');
    const selectAll = element('label', '', 'wrong-select-all');
    const all = document.createElement('input');
    all.type = 'checkbox';
    all.dataset.focusKey = 'wrong-select-all';
    all.checked = questions.every((question) => selectedWrongIds.has(question.id));
    all.addEventListener('change', () => {
      for (const question of questions) {
        if (all.checked) selectedWrongIds.add(question.id);
        else selectedWrongIds.delete(question.id);
      }
      render(state);
    });
    selectAll.append(all, element('span', '全选'));
    selectionBar.append(selectAll);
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
      const copy = element('span', '', 'wrong-item-copy');
      copy.append(element('strong', `第 ${question.displayNumber} 题`), element('span', question.stem));
      row.append(check, copy);
      list.append(row);
    }
    const selectedCount = questions.filter((question) => selectedWrongIds.has(question.id)).length;
    all.indeterminate = selectedCount > 0 && selectedCount < questions.length;
    selectionBar.append(button(`移出所选（${selectedCount}）`, async () => {
      if (await practice.removeWrong([...selectedWrongIds])) {
        selectedWrongIds.clear();
        render(practice.state);
      }
    }, { disabled: !selectedCount, iconName: 'trash', className: 'danger-button' }));
    main.append(selectionBar, list);
  }

  function renderSummary(main: HTMLElement, state: PracticeState) {
    const bank = state.bank!;
    const answeredEntries = Object.values(state.sessionAnswers);
    const answeredTotal = answeredEntries.length;
    const correctCount = answeredEntries.filter(Boolean).length;
    const wrongIndices = practice.sessionWrongIndices();
    const accuracy = answeredTotal ? Math.round((correctCount / answeredTotal) * 100) : null;
    const hasNext = practice.hasMoreAfterGroup();

    const card = element('section', '', 'bank-card summary-card');
    const emblem = element('div', '', 'achievement-emblem');
    emblem.append(icon('trophy'));
    card.append(emblem, element('h1', state.mode === 'wrong' ? '错题专项完成！' : '本组练习完成！', 'summary-title'));
    card.append(element('p', `${bank.name} · 本组共 ${state.queue.length} 题`, 'hint'));
    card.append(statGrid([
      ['本组作答', `${answeredTotal} 题`],
      ['答对题数', `${correctCount} 题`],
      ['本组正确率', accuracy === null ? '—' : `${accuracy}%`, 'stat-accent'],
    ], 'summary-stats'));
    if (accuracy !== null) card.append(progressTrack(accuracy, '本组正确率', 'session-accuracy', 'summary-progress'));

    card.append(labelWithIcon(element('p', '', 'rest-tip'), '休息一下，看看远处，放松眼睛。', 'eye'));

    const actions = element('div', '', 'button-row hero-actions');
    if (wrongIndices.length > 0) {
      actions.append(button(`再练本组错题（${wrongIndices.length} 题）`, practice.startSessionWrongPractice, {
        className: 'secondary-cta', iconName: 'refresh',
      }));
    }
    if (hasNext) {
      actions.append(button('继续下一组', practice.continueNextGroup, { className: 'primary big-cta', iconName: 'forward' }));
    }
    actions.append(button('返回首页', practice.backToBanks, {
      className: hasNext ? 'subtle-button' : 'primary big-cta', iconName: 'back',
    }));
    card.append(actions);

    const keys = state.settings.keyMap;
    card.append(shortcutLegend([[hasNext ? '继续下一组' : '返回首页', keys.submit, keys.next], ['返回首页', keys.back]]));
    main.append(card);
  }

  function renderPractice(main: HTMLElement, state: PracticeState) {
    const bank = state.bank!;
    const question = practice.currentQuestion();
    if (!question) return;
    const result = practice.currentResult();
    const draft = practice.currentDraft();
    const showResult = !!result;
    const isLastInQueue = state.queueIndex >= state.queue.length - 1;
    const queuePercent = state.queue.length ? Math.round(((state.queueIndex + (showResult ? 1 : 0)) / state.queue.length) * 100) : 0;

    const header = element('header', '', 'practice-header');
    header.append(button('返回', practice.backToBanks, { disabled: state.submitting, iconName: 'back' }));
    const meta = element('div', '', 'practice-meta');
    const location = element('div', '', 'practice-location');
    const context = element('span', `${state.mode === 'wrong' ? '错题专项' : '本组'} ${state.queueIndex + 1}/${state.queue.length}`, 'practice-group');
    const divider = icon('chevron', 'breadcrumb-divider');
    location.append(context, divider, element('strong', `第 ${question.displayNumber} 题`));
    meta.append(location);
    header.append(meta, element('span', question.type === 'multiple' ? '多选' : '单选', 'type-pill'));
    const queueKey = `${bank.bankId}/${state.mode}/${state.queue[0]}/${state.queue.at(-1)}`;
    header.append(progressTrack(queuePercent, '本组进度', queueKey, 'practice-progress-track'));
    main.append(header);

    const content = element('section', '', `practice-content ${showResult
      ? `result-view ${result.isCorrect ? 'correct' : 'incorrect'}` : 'question-view'}`);
    content.tabIndex = 0;
    content.setAttribute('aria-label', showResult ? '作答结果' : '题目');
    content.dataset.contentKey = `${bank.bankId}/${question.id}/${showResult ? 'result' : 'question'}`;
    content.style.fontSize = `${state.settings.fontSize}px`;
    const sheet = element('div', '', 'reading-sheet');
    content.append(sheet);
    if (showResult) {
      const verdict = element('header', '', 'result-verdict');
      const badge = element('span', '', 'verdict-badge');
      badge.append(icon(result.isCorrect ? 'check' : 'cross'));
      verdict.append(badge, element('h1', result.isCorrect ? '回答正确' : '回答错误', 'result-heading'));
      sheet.append(verdict, element('p', question.stem, 'result-stem'));

      const compare = element('div', '', 'answer-compare');
      const yoursCard = element('div', '', `answer-box ${result.isCorrect ? 'is-correct' : 'is-wrong'}`);
      yoursCard.append(labelWithIcon(element('span', '', 'answer-box-label'), '你的选择', result.isCorrect ? 'check' : 'cross'));
      for (const line of answerDetails(question, result.selectedOptionIds)) {
        yoursCard.append(element('p', line, 'answer-box-text'));
      }
      compare.append(yoursCard);
      if (!result.isCorrect) {
        const rightCard = element('div', '', 'answer-box is-correct');
        rightCard.append(labelWithIcon(element('span', '', 'answer-box-label'), '正确答案', 'check'));
        for (const line of answerDetails(question, question.correctOptionIds)) {
          rightCard.append(element('p', line, 'answer-box-text'));
        }
        compare.append(rightCard);
      }
      sheet.append(compare);

      const explanation = element('section', '', 'result-explanation');
      explanation.append(element('h3', '题目解析'), element('p', question.explanation || '本题暂无解析', 'explanation'));
      sheet.append(explanation);
      const ai = element('section', '', 'ai-result');
      ai.setAttribute('aria-busy', String(state.aiLoading));
      const aiHead = element('div', '', 'section-head ai-head');
      aiHead.append(labelWithIcon(element('h3', '', 'icon-heading'), 'AI 讲解', 'spark'));
      ai.append(aiHead);
      if (state.aiExplanation) {
        const speak = button(state.aiSpeaking ? '停止朗读' : '朗读 AI 讲解', practice.toggleAiSpeech, {
          disabled: !explanationSpeechSupported,
          iconName: state.aiSpeaking ? 'stop' : 'audio',
          focusKey: 'ai-speech',
        });
        if (!explanationSpeechSupported) speak.title = '当前浏览器不支持朗读';
        aiHead.append(speak);
        ai.append(element('p', state.aiExplanation, 'explanation'));
      } else {
        aiHead.append(button(state.aiLoading ? '正在获取讲解…' : '讲解本题', () => practice.explainAnswer({ autoSpeak: true }), {
          disabled: state.aiLoading, className: state.aiLoading ? 'is-loading' : '',
          iconName: state.aiLoading ? 'refresh' : 'play', focusKey: 'ai-explanation',
        }));
      }
      if (state.aiMessage) ai.append(element('p', state.aiMessage, 'hint'));
      sheet.append(ai);
    } else {
      sheet.append(element('p', question.stem, 'question-stem'));
      const options = element('ul', '', 'question-options');
      for (const [index, option] of question.options.entries()) {
        const selected = draft?.selectedOptionIds.includes(option.id) ?? false;
        const isCursor = state.optionCursor === index;
        const choice = document.createElement('button');
        choice.type = 'button';
        choice.disabled = state.submitting;
        choice.dataset.focusKey = `option-${option.id}`;
        choice.className = `question-option ${selected ? 'selected' : ''} ${isCursor ? 'cursor' : ''}`;
        choice.setAttribute('aria-pressed', String(selected));
        choice.addEventListener('click', () => practice.selectOption(option.id));
        const badge = element('span', '', 'option-letter');
        badge.append(element('span', option.label, 'option-badge'));
        if (isCursor) badge.append(icon('cursor', 'option-cursor-marker'));
        const text = element('span', option.text, 'option-text');
        const check = element('span', '', 'option-check-slot');
        if (selected) check.append(icon('check', 'option-check'));
        choice.append(badge, text, check);
        const item = document.createElement('li');
        item.append(choice);
        options.append(item);
      }
      sheet.append(options);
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
    const submitted = showResult ? (result.isCorrect ? '已提交 · 正确' : '已提交 · 错误') : state.submitting ? '保存中…' : '作答中';
    const submission = element('span', submitted, 'status-pill');
    if (showResult) {
      labelWithIcon(submission, submitted, result.isCorrect ? 'check' : 'cross');
      submission.classList.add(result.isCorrect ? 'status-correct' : 'status-incorrect');
    }
    status.append(submission);
    const selectedText = selected.length ? `已选 ${answerLabels(question, selected)}` : '未选答案';
    const selectionChip = element('span', selectedText, 'status-pill');
    if (selected.length) {
      selectionChip.classList.add('status-selected');
      labelWithIcon(selectionChip, selectedText, 'check');
    }
    status.append(selectionChip);
    const cursorOption = question.options[state.optionCursor];
    if (!showResult && cursorOption) {
      status.append(labelWithIcon(element('span', '', 'status-pill status-cursor'), `光标 ${cursorOption.label}`, 'cursor'));
    }
    const playing = state.audio.status === 'playing';
    const audioLabel = state.audio.message || (playing
      ? state.audio.kind === 'question' ? '读题中' : '读解析中'
      : state.audio.status === 'loading' ? '音频加载中' : '音频未播放');
    status.append(labelWithIcon(element('span', '', playing ? 'status-pill status-playing' : 'status-pill'),
      audioLabel, playing || state.audio.status === 'loading' ? 'audio' : 'mute'));
    footer.append(status);

    const keys = state.settings.keyMap;
    footer.append(shortcutLegend(showResult
      ? [
        [isLastInQueue ? '完成本组' : '下一题', keys.submit, keys.next],
        ['AI 讲解', keys.aiAssist],
        ['重读', keys.replay],
        ['上一题', keys.previous],
      ]
      : [
        ['移动光标', keys.optionPrevious, keys.optionNext],
        ['勾选', keys.optionToggle],
        ['提交', keys.submit],
        ['语音选', keys.aiAssist],
        ['重读', keys.replay],
      ], true));

    const actions = element('nav', '', 'practice-actions');
    actions.setAttribute('aria-label', '练习操作');
    actions.append(button('上一题', () => practice.move(-1), {
      disabled: state.submitting || state.queueIndex === 0, iconName: 'back',
    }));
    const audioKind = showResult ? 'explanation' : 'question';
    actions.append(button(question.audio?.[audioKind] ? `重读${showResult ? '解析' : '题目'}` : `暂无音频`,
      showResult ? practice.playExplanation : practice.playQuestion, {
      disabled: !question.audio?.[audioKind], iconName: 'audio',
    }));
    if (showResult) {
      const aiLabel = state.aiLoading ? '讲解中…'
        : state.aiExplanation ? (state.aiSpeaking ? '停读 AI' : '读 AI') : 'AI 讲解';
      const aiIcon = state.aiLoading ? 'refresh' : state.aiSpeaking ? 'stop' : state.aiExplanation ? 'audio' : 'spark';
      actions.append(button(aiLabel, practice.triggerAiAssist, {
        disabled: state.aiLoading || (Boolean(state.aiExplanation) && !explanationSpeechSupported),
        iconName: aiIcon, focusKey: 'ai-assist',
      }));
      actions.append(button('重做', practice.redo, { disabled: state.submitting, iconName: 'refresh' }));
      actions.append(button(isLastInQueue ? '完成本组' : '下一题', () => practice.move(1), {
        disabled: state.submitting,
        className: 'primary', iconName: 'forward',
      }));
    } else {
      const voice = button(state.voiceListening ? '正在听…' : '语音选', practice.listenForOption, {
        disabled: !voiceSelectionSupported || state.submitting,
        iconName: 'mic', className: state.voiceListening ? 'is-listening' : '', focusKey: 'voice-select',
      });
      voice.setAttribute('aria-pressed', String(state.voiceListening));
      if (state.voiceListening) voice.setAttribute('aria-label', '停止语音收音');
      if (!voiceSelectionSupported) voice.title = '当前浏览器不支持语音选答案';
      actions.append(voice);
      actions.append(button(state.submitting ? '保存中…' : '提交答案', practice.submit, {
        disabled: state.submitting || !draft?.selectedOptionIds.length,
        className: 'primary', iconName: 'check', focusKey: 'submit',
      }));
      actions.append(button(isLastInQueue ? '末题' : '跳过', () => practice.move(1), {
        disabled: state.submitting || isLastInQueue, className: 'subtle-button', iconName: 'forward',
      }));
    }
    footer.append(actions);
    main.append(footer);
  }

  function render(state: PracticeState) {
    document.documentElement.dataset.theme = state.settings.theme;
    if (themeMeta) themeMeta.content = THEME_CANVAS[state.settings.theme];
    const previousProgress = root.querySelector<HTMLElement>('[data-progress-key]');
    const previousContent = root.querySelector<HTMLElement>('.practice-content');
    const scrollKey = previousContent?.dataset.contentKey;
    const scrollTop = readingScroller()?.scrollTop ?? 0;
    const focusedKey = root.contains(document.activeElement) ? (document.activeElement as HTMLElement).dataset.focusKey : null;
    const main = element('main', '', 'page');
    if (state.screen === 'practice') {
      main.classList.add('practice-page');
      // iPad 走 document 原生滚动，头部和底部由 .practice-document 的 sticky 固定。
      if (isIPad) main.classList.add('practice-document');
    }
    const notices: HTMLElement[] = [];
    if (state.loading) notices.push(element('p', '正在加载…', 'hint'));
    if (state.error && state.screen !== 'practice') notices.push(element('p', state.error, 'error'));
    if (state.notice && state.screen !== 'practice') notices.push(element('p', state.notice, 'hint'));
    if (state.offline.updateAvailable && (state.screen === 'home' || state.screen === 'settings')) {
      const update = element('section', '', 'update-notice');
      update.append(element('span', '新版本已准备好。'));
      update.append(button('更新应用', practice.activateUpdate, { className: 'primary', iconName: 'refresh' }));
      notices.push(update);
    }
    if (state.screen === 'practice' && state.bank) renderPractice(main, state);
    else if (state.screen === 'summary' && state.bank) renderSummary(main, state);
    else if (state.screen === 'wrongBook' && state.bank) renderWrongBook(main, state);
    else if (state.screen === 'settings') renderSettings(main, state);
    else renderHome(main, state);

    const topbar = main.querySelector('.home-topbar');
    if (topbar) topbar.after(...notices);
    else main.prepend(...notices);
    const progress = main.querySelector<HTMLElement>('[data-progress-key]');
    if (progress && previousProgress && progress.dataset.progressKey === previousProgress.dataset.progressKey) {
      const previousValue = previousProgress.getAttribute('aria-valuenow');
      if (previousValue !== progress.getAttribute('aria-valuenow')) {
        progress.classList.add('is-changing');
        progress.style.setProperty('--progress-from', `${previousValue}%`);
      }
    }
    root.replaceChildren(main);
    root.querySelector<HTMLDialogElement>('.online-resources-dialog:not(.token-dialog)')?.showModal();
    root.querySelector<HTMLDialogElement>('.token-dialog')?.showModal();
    const content = root.querySelector<HTMLElement>('.practice-content');
    // 同一题内保留阅读位置；换题或提交后从题目顶部开始。
    // iPad 滚的是 document，所以位置也要存回 document.scrollingElement。
    if (content) readingScroller()!.scrollTop = content.dataset.contentKey === scrollKey ? scrollTop : 0;
    else if (isIPad && previousContent) window.scrollTo(0, 0);

    if (state.screen === 'practice' && state.optionMoveToken !== lastScrolledOptionToken) {
      lastScrolledOptionToken = state.optionMoveToken;
      const cursor = root.querySelector<HTMLElement>('.question-option.cursor');
      if (cursor && isIPad) {
        // The document scrollport extends behind the sticky bars. Clear them during keypad navigation.
        const header = root.querySelector('.practice-header')!.getBoundingClientRect();
        const footer = root.querySelector('.practice-footer')!.getBoundingClientRect();
        cursor.style.scrollMarginTop = `${header.bottom + 6}px`;
        cursor.style.scrollMarginBottom = `${Math.max(0, document.documentElement.clientHeight - footer.top) + 6}px`;
      }
      cursor?.scrollIntoView({ block: 'nearest' });
    }

    if (focusedKey) {
      const focused = [...root.querySelectorAll<HTMLElement>('[data-focus-key]')].find((item) => item.dataset.focusKey === focusedKey);
      focused?.focus({ preventScroll: true });
    }
    if ((state.screen === 'practice' || capturingAction) && !root.contains(document.activeElement)) {
      if (state.screen === 'practice') content?.focus({ preventScroll: true });
      else {
        root.tabIndex = -1;
        root.focus({ preventScroll: true });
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
      keyFeedback = `收到 ${event.key}（${keyName(code)}），已保存。`;
      capturingAction = null;
      render(practice.state);
      return;
    }
    if (practice.state.screen !== 'practice' && practice.state.screen !== 'summary') return;
    if (event.target instanceof Element && event.target.closest('input, textarea, select, [contenteditable="true"]')) return;
    const bindings = Object.entries(practice.state.settings.keyMap) as [KeyAction, string | null | undefined][];
    const action = bindings.find(([, mapped]) => mapped === code)?.[0]
      ?? bindings.find(([, mapped]) => mapped === keyCode)?.[0];
    if (!action) return;
    event.preventDefault();
    if (practice.state.screen === 'practice' && (
      action === 'scrollUp'
      || action === 'scrollDown'
      || (Boolean(practice.currentResult()) && (action === 'optionPrevious' || action === 'optionNext'))
    )) {
      const scroller = readingScroller();
      const down = action === 'scrollDown' || action === 'optionNext';
      scroller?.scrollBy({ top: (down ? 1 : -1) * scroller.clientHeight * 0.75 });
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
    const toggle = root.querySelector<HTMLElement>('.fullscreen-toggle');
    if (toggle) labelWithIcon(toggle, document.fullscreenElement ? '退出全屏' : '进入全屏', 'fullscreen');
  });
  practice.subscribe(render);
  render(practice.state);
}
