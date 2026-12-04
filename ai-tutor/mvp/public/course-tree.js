export function createCourseTree({ root, courses, onSelect }) {
  let library = { series: [] };
  let selected;
  let refreshing = false;
  const statusLabels = { new: '未分析', copying: '复制中', missing: '文件缺失', queued: '排队中', running: '分析中', ready: '模拟内容', changed: '源文件已变化', failed: '分析失败', cancelled: '已取消' };
  const entries = () => [
    ...(courses.length ? [{ name: '已有课程', videos: courses.map(course => ({ id: course.courseId, name: course.title, playable: true })) }] : []),
    ...library.series.map(series => ({
      name: series.name, videos: series.videos.map(video => ({ ...video, id: video.courseId ?? `library:${video.id}` })),
    })),
  ];
  function render() {
    const expanded = new Map([...root.querySelectorAll('details')].map(node => [node.dataset.key, node.open]));
    const focusId = document.activeElement?.dataset.courseId;
    root.replaceChildren();
    for (const [index, series] of entries().entries()) {
      const details = document.createElement('details');
      details.dataset.key = `${index}:${series.name}`;
      details.open = expanded.get(details.dataset.key) ?? true;
      const summary = document.createElement('summary');
      summary.textContent = `${series.name}（${series.videos.length}）`;
      details.append(summary);
      for (const video of series.videos) {
        const button = document.createElement('button');
        button.className = 'course-tree-video';
        button.dataset.courseId = video.id;
        button.textContent = video.name;
        button.disabled = !video.playable;
        button.setAttribute('aria-current', String(selected === video.id));
        const status = document.createElement('small');
        status.textContent = selected === video.id ? '当前播放'
          : video.courseId && video.status === 'ready' ? '已备课' : statusLabels[video.status] || '可播放';
        button.append(status);
        button.onclick = () => onSelect(video.id);
        details.append(button);
      }
      root.append(details);
    }
    if (!root.children.length) root.textContent = '还没有视频，请前往课程库添加并分析。';
    if (focusId) [...root.querySelectorAll('button')].find(node => node.dataset.courseId === focusId)?.focus();
  }
  render();
  return {
    async refresh() {
      if (refreshing) return;
      refreshing = true;
      try {
        const response = await fetch('/api/library');
        const next = await response.json();
        if (!response.ok) throw new Error(next.error || '课程目录加载失败');
        if (JSON.stringify(next.series) !== JSON.stringify(library.series)) {
          library = next;
          render();
        }
      } finally { refreshing = false; }
    },
    select(id) { selected = id; render(); },
    find(id) { return entries().flatMap(series => series.videos).find(video => video.id === id); },
    get firstPlayable() { return entries().flatMap(series => series.videos).find(video => video.playable)?.id; },
  };
}
