const $ = id => document.getElementById(id);
const labels = { new: '未分析', copying: '等待复制完成', missing: '文件缺失', queued: '排队中', running: '分析中', ready: '已就绪', changed: '视频已变化，需重新分析', failed: '分析失败', cancelled: '已取消' };
let current;
let busy = false;
let refreshing = false;
let revision = 0;
let previewData;
let previewGeneration = 0;
const triggered = new Set();

function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function button(text, action, disabled = false) {
  const node = element('button', text, 'text-button');
  node.disabled = disabled;
  node.onclick = action;
  return node;
}

async function request(url, body) {
  const response = await fetch(url, body === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || '请求失败');
  return result;
}

function report(error) {
  $('error').hidden = false;
  $('error').textContent = error.message;
}

function render(data) {
  current = data;
  $('processingNote').textContent = data.mode === 'real'
    ? '分析后可在统一伴学中使用备课课程。'
    : '当前为模拟分析：字幕、知识点和问题均为演示数据，与视频内容无关，不计入学习记录。';
  $('root').textContent = `课程目录：${data.root}`;
  $('warnings').replaceChildren(...data.warnings.map(text => element('p', text, 'mock-note')));
  const open = new Map([...$('tree').querySelectorAll('details')].map(node => [node.dataset.name, node.open]));
  const focused = document.activeElement?.dataset.actionKey;
  $('tree').replaceChildren();
  if (!data.series.length) $('tree').append(element('p', '还没有课程系列。在课程目录里新建文件夹并复制视频后，点击“刷新目录”。', 'empty'));
  for (const series of data.series) {
    const details = element('details', undefined, 'series');
    details.dataset.name = series.name;
    details.open = open.get(series.name) ?? true;
    details.append(element('summary', `${series.name}（${series.videos.length} 节）`));
    const toolbar = element('div', undefined, 'series-toolbar');
    const counts = {};
    for (const video of series.videos) counts[video.status] = (counts[video.status] || 0) + 1;
    toolbar.append(element('span', Object.entries(counts).map(([status, count]) => `${labels[status]} ${count}`).join(' · ') || '文件夹内还没有视频'));
    const actions = element('div', undefined, 'video-actions');
    const eligible = series.videos.some(v => ['new', 'changed', 'failed', 'cancelled'].includes(v.status)
      || (data.mode === 'real' && v.status === 'ready' && !v.courseId));
    const analyze = button('批量分析', () => mutate('analyze', { series: series.name }), busy || !eligible);
    analyze.dataset.actionKey = `analyze:${series.name}`;
    actions.append(analyze);
    if (series.videos.some(v => ['queued', 'running'].includes(v.job?.status))) actions.append(button('停止剩余任务', () => mutate('cancel', { series: series.name }), busy));
    toolbar.append(actions);
    details.append(toolbar);
    for (const video of series.videos) {
      const row = element('div', undefined, 'video-row');
      const info = element('div', undefined, 'video-info');
      info.append(element('strong', video.name, 'video-name'));
      const progress = video.status === 'running' ? ` · ${video.job.label}（${video.job.stage + 1}/${data.stages.length}）` : '';
      const content = video.status === 'ready' ? (video.courseId ? ' · 已备课' : ' · 模拟内容') : '';
      info.append(element('div', labels[video.status] + content + progress + (video.job?.error ? `：${video.job.error}` : ''), `video-status ${video.status}`));
      const actions = element('div', undefined, 'video-actions');
      if (video.playable && video.courseId) {
        const play = element('a', '开始备课伴学', 'text-button');
        play.href = `/companion?courseId=${encodeURIComponent(video.courseId)}`;
        actions.append(play);
      } else if (video.playable) {
        const play = element('a', '播放', 'text-button');
        play.href = `/?libraryVideo=${encodeURIComponent(video.id)}`;
        actions.append(play, button('预览课堂', () => openPreview(video)));
      }
      if (['running', 'queued'].includes(video.job?.status)) actions.append(button('取消', () => mutate('cancel', { videoId: video.id }), busy));
      else {
        const title = video.status === 'ready' ? '重新分析' : ['failed', 'cancelled'].includes(video.status) ? '重试分析' : '分析当前视频';
        const analyze = button(title, () => mutate('analyze', { videoId: video.id, force: video.status === 'ready' }), busy || ['missing', 'copying'].includes(video.status));
        analyze.dataset.actionKey = video.id;
        actions.append(analyze);
      }
      row.append(info, actions);
      details.append(row);
    }
    $('tree').append(details);
  }
  if (focused) [...$('tree').querySelectorAll('[data-action-key]')].find(node => node.dataset.actionKey === focused)?.focus();
}

async function refresh() {
  if (busy || refreshing) return;
  refreshing = true;
  const generation = revision;
  $('refresh').disabled = true;
  try {
    const data = await request('/api/library');
    if (generation !== revision) return;
    if (JSON.stringify(data) !== JSON.stringify(current)) render(data);
    $('error').hidden = true;
  } catch (error) { if (generation === revision) report(error); }
  finally { refreshing = false; $('refresh').disabled = false; }
}

async function mutate(action, payload) {
  if (busy) return;
  revision++;
  busy = true;
  render(current);
  try {
    const data = await request(`/api/library/${action}`, payload);
    busy = false;
    render(data);
    $('error').hidden = true;
  } catch (error) { busy = false; render(current); report(error); }
  finally { busy = false; }
}

async function openPreview(video) {
  const generation = ++previewGeneration;
  try {
    const data = await request(`/api/library/preview?id=${encodeURIComponent(video.id)}`);
    if (generation !== previewGeneration) return;
    previewData = data;
    triggered.clear();
    $('question').hidden = true;
    $('mediaError').hidden = true;
    $('subtitle').textContent = '播放视频后显示模拟字幕。';
    $('previewTitle').textContent = `${video.name} · 模拟课堂`;
    $('video').src = `/media/library?id=${encodeURIComponent(video.id)}`;
    $('speed').value = '1';
    $('concepts').replaceChildren(...data.concepts.concepts.map(item => button(`${item.start}s · ${item.title}`, () => {
      if (Number.isFinite($('video').duration)) $('video').currentTime = Math.min(item.start, $('video').duration);
    })));
    for (const question of data.timeline.questions) {
      $('concepts').append(button(`${question.at}s · 模拟提问点`, () => {
        if (Number.isFinite($('video').duration) && question.at < $('video').duration) {
          $('video').currentTime = question.at;
          $('video').play().catch(report);
        }
      }));
    }
    $('preview').showModal();
  } catch (error) { report(error); }
}

$('video').ontimeupdate = () => {
  if (!previewData) return;
  const time = $('video').currentTime;
  const segment = previewData.transcript.segments.find(item => time >= item.start && time < item.end);
  $('subtitle').textContent = segment?.text || '此处没有模拟字幕。';
  for (const [index, question] of previewData.timeline.questions.entries()) {
    if (time < question.at || time >= question.at + 10) { triggered.delete(index); continue; }
    if (!$('video').paused && !triggered.has(index)) {
      triggered.add(index);
      $('video').pause();
      $('questionText').textContent = question.question;
      $('question').hidden = false;
    }
  }
};
$('video').onerror = () => { if ($('preview').open) $('mediaError').hidden = false; };
$('speed').onchange = () => { $('video').playbackRate = Number($('speed').value); };
$('continue').onclick = () => { $('question').hidden = true; $('video').play().catch(report); };
function closePreview() {
  previewGeneration++;
  $('video').pause();
  $('video').removeAttribute('src');
  $('video').load();
  previewData = undefined;
  $('preview').close();
}
$('closePreview').onclick = closePreview;
$('preview').oncancel = event => { event.preventDefault(); closePreview(); };
$('refresh').onclick = refresh;
await refresh();
setInterval(() => { if (!document.hidden && !$('preview').open) void refresh(); }, 2000);
