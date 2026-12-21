const $ = selector => document.querySelector(selector);
const esc = value => String(value ?? "").replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll('"', "&quot;");
const json = value => JSON.stringify(value, null, 2);
const dialog = $("dialog"), fields = $("#fields"), output = $("#output"), jobs = $("#jobs");
const status = { ready:"就绪", fallback_available:"待确认", missing_required:"缺必备", blocked_by_dep:"等待依赖",
  running:"运行中", completed:"已完成", skipped:"已跳过", failed:"失败", blocked:"等待依赖", stale:"过期", locked:"已锁定" };
const genres = { structured_textbook:"体系教材", graded_reader:"分级读本", chapter_book:"章节书", authentic_video:"原版视频" };
let key, current, tab = "logs", timer, noticeTimer, activeJobs = [];
const selected = new Set(), expanded = new Set();
let drill, pipeline, nodes;
const divider = $("#divider");
document.body.style.setProperty("--sidebar", localStorage.getItem("studio.sidebar"));
divider.onpointerdown = e => divider.setPointerCapture(e.pointerId);
divider.onpointermove = e => {
  if (divider.hasPointerCapture(e.pointerId)) document.body.style.setProperty("--sidebar", e.clientX + "px");
};
divider.onlostpointercapture = () => localStorage.setItem("studio.sidebar", $("aside").offsetWidth + "px");
const endpoint = action => "/series/" + encodeURIComponent(key) + "/" + action;
const busy = () => activeJobs.some(job => job.seriesKey === key);
const badge = (type, text) => `<b class="${type}">${esc(text)}</b>`;
const button = (act, text, id = "", disabled = false, style = "") =>
  `<button type="button" data-act="${act}" data-id="${esc(id)}" class="${style}" ${disabled ? "disabled" : ""}>${esc(text)}</button>`;

async function api(path, method = "GET", body) {
  const response = await fetch("/api/studio" + path, { method, headers: { "Content-Type":"application/json" }, body: JSON.stringify(body) });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error);
  return data;
}
function error(e) {
  if (dialog.open) return $("output").textContent = e.message;
  notice(e.message);
}
function notice(message, success = false) {
  $("#notice").classList.toggle("success", success);
  $("#notice").textContent = message;
  $("#notice").hidden = false;
  clearTimeout(noticeTimer);
  noticeTimer = setTimeout(() => $("#notice").hidden = true, 6000);
}

async function refresh(next = key) {
  const { series, canInitLegacy } = await api("/series");
  if (!series.some(s => s.seriesKey === next)) next = series[0]?.seriesKey;
  if (key !== next) { selected.clear(); expanded.clear(); drill = undefined; }
  key = next;
  $("#count").textContent = series.length;
  $('[data-act="legacy"]').hidden = !canInitLegacy;
  $("nav").innerHTML = Object.entries(Object.groupBy(series, s => s.subjectId)).map(([subject, list]) =>
    `<h3>${esc(subject)} · ${list.length}</h3>` + list.map(s => {
      const state = s.published ? badge("completed","已发布") : s.publishReady ? badge("ready","可发布")
        : s.blockFlags || s.missingRequired ? badge("failed","待补料") : badge("partial","待确认");
      return `<button data-act="choose" title="${esc(s.title)}" data-id="${esc(s.seriesKey)}" class="${key === s.seriesKey ? "active" : ""}">
        <strong>${esc(s.title)}</strong>${state}<small>${genres[s.genre]}</small>${s.historical ? "" :
        `<small>${s.completedTasks}/${s.totalTasks}</small><progress value="${s.completedTasks}" max="${s.totalTasks}"></progress>`}</button>`;
    }).join("")).join("");
  if (!key) {
    scheduler(await api("/scheduler/status"));
    $("#workspace").innerHTML = "<section>暂无系列，请初始化存量计划或接入新资料。</section>";
    return;
  }
  const open = drill;
  const [data, summary, detail] = await Promise.all([api(endpoint("board")), api(endpoint("pipeline")),
    open && api(endpoint("nodes?" + new URLSearchParams(open)))]);
  if (next !== key || open !== drill) return;
  pipeline = summary;
  nodes = detail?.nodes;
  scheduler(summary.scheduler);
  current = data;
  render();
  if (tab === "quality") quality();
}

function scheduler({ strategy, pools }) {
  $("#strategy").value = strategy;
  $("#pools").innerHTML = Object.entries(pools).map(([id,p]) =>
    `<span title="${esc(p.circuitReason)}">${esc(id)}　${p.active}/${p.limit} · 排队 ${p.queued}
    ${p.circuitOpen ? badge("failed","熔断") : ""}<progress max="${p.limit}" value="${p.active}"></progress></span>`).join("");
}
$("#strategy").onchange = async e => {
  try { scheduler(await api("/scheduler/strategy","PUT",{ strategy:e.target.value })); }
  catch (err) { error(err); scheduler(await api("/scheduler/status")); }
};
setInterval(() => {
  if (!document.hidden && !activeJobs.length && document.activeElement !== $("#strategy"))
    api("/scheduler/status").then(scheduler).catch(error);
}, 5000);

function referenceBinding() {
  const binding = current.plan.referenceTrackBinding;
  const tracks = pipeline.referenceTrackSummary;
  return binding?.nodeId || binding?.series && binding.level ? binding : tracks.find(t => t.matched)?.binding ?? binding ?? tracks[0]?.binding;
}

function referencePanel() {
  const b = referenceBinding();
  const bound = b?.nodeId || b?.series && b.level;
  const label = bound ? [b.series,b.level,b.nodeId] : [b ? "未命中" : "待匹配",
    b?.suggestedTrack && "建议轨道 " + b.suggestedTrack,b?.suggestedAnchorId];
  return `<p>参考图谱　${esc([b?.domain,...label,b?.source,b?.confidence,b?.reason].filter(Boolean).join(" · "))}
    ${button("reference","修改参考绑定","",busy())}
    ${button("confirmReference","确认并锁定","",busy() || !bound)}</p>`;
}

function workDetails() {
  return `<tr class="detail"><td colspan="11">${drill.nodeType === "step3_reference_track_align" ? referencePanel() : ""}<table>
    <thead><tr><th>作品 ID</th><th>状态</th><th>进度</th><th>最近错误</th><th>正式产物</th><th>操作</th></tr></thead>
    <tbody>${nodes.map((n,i) => `<tr><td>${esc(n.workId ?? "系列")}</td><td>${badge(n.status,status[n.status])}</td>
      <td>${n.progressTotal == null ? "—" : n.progressDone + "/" + n.progressTotal}</td><td>${esc(n.lastError)}</td>
      <td>${n.artifacts.map(a => button(a.manualLocked ? "unlock" : "lock",
        a.artifactType + (a.manualLocked ? " · 解锁" : " · 人工锁定"),a.artifactId,n.status === "running")).join("") || "—"}</td>
      <td>${button("retry","补跑",i,["blocked","running","locked"].includes(n.status))}</td></tr>`).join("")}</tbody></table></td></tr>`;
}

function modules() {
  return `<section id="pipeline"><div class="bar"><h2>模块级管道进度</h2>${button("rebuild","从磁盘重建状态库")}</div>
    <div class="scroll"><table><thead><tr>${["阶段","任务类型","执行器","总数","完成","运行中","等待","过期","失败","锁定","快捷操作"]
      .map(t => "<th>"+t+"</th>").join("")}</tr></thead><tbody>${pipeline.summaries.map((s,i) => {
      const open = nodes && drill?.nodeType === s.nodeType && drill.stage === s.stage;
      const tracks = s.nodeType === "step3_reference_track_align" ? pipeline.referenceTrackSummary.map(t =>
        `<small>${esc(t.domain)} · 挂载 ${t.matched} ${t.unmatched ? badge("partial","未命中 "+t.unmatched+"，请核对系列和级别") : ""}</small>`).join("") : "";
      return `<tr data-act="drill" data-id="${i}"><td>${s.stage}</td><td>${open ? "▾" : "▸"} ${esc(s.nodeType)}${tracks}</td>
        <td>${s.executor}</td><td>${s.total}</td><td>${s.completed}</td><td>${s.running}</td>
        <td title="就绪 ${s.ready} · 等待依赖 ${s.blocked}">${s.ready+s.blocked+s.pending}</td>
        <td>${s.stale}</td><td>${s.failed}</td><td>${s.locked}</td><td>
        ${button("readyNodes","运行就绪",i,!s.ready && !s.stale)}${button("failedNodes","补跑失败",i,!s.failed)}
        ${button("forceNodes","强制重跑",i,s.running+s.locked+s.blocked === s.total)}</td></tr>${open ? workDetails() : ""}`;
    }).join("")}</tbody></table></div></section>`;
}

function details(task) {
  const columns = ["capabilityId","executor","scopeCount","cachedCount","reason"];
  const artifact = current.artifacts?.[task.taskId];
  return `<tr class="detail"><td colspan="6"><table><thead><tr>${columns.map(c => "<th>"+c+"</th>").join("")}</tr></thead>
    <tbody>${task.plannedSteps.map(step => "<tr>"+columns.map(c => "<td>"+esc(step[c])+"</td>").join("")+"</tr>").join("")
      || '<tr><td colspan="5">暂无预规划步骤</td></tr>'}</tbody></table>
    ${artifact ? `产物 · ${esc(artifact.file)} ${esc(artifact.issue)}<br>` : ""}
    上次执行 · ${task.lastRun ? esc(JSON.stringify(task.lastRun)) : "暂无记录"}</td></tr>`;
}

function row(task) {
  const { taskId:id, title, layer, dependsOn, missingMaterials, fallbackOption, required } = task;
  const existing = task.status === "completed" && !task.lastRun && current.artifacts?.[id] && !current.artifacts[id].issue;
  const republish = id === "publish_incremental" && current.publishedEntry && task.status === "ready";
  const runnable = ["ready","completed","failed"].includes(task.status) && (id !== "publish_incremental" || current.board.publishReady);
  if (!runnable) selected.delete(id);
  let actions = "";
  if (task.status === "fallback_available") {
    actions = button("accept","采用补全方案：" + fallbackOption.label,id,busy(),"partial")
      + (required ? "" : button("skip","跳过此项",id,busy()));
  } else if (runnable) actions = button("single",republish ? "重新发布" : task.status === "ready" ? "单独运行" : "重跑",id,busy());
  const open = expanded.has(id);
  return `<tr data-act="expand" data-id="${esc(id)}">
    <td><input aria-label="${esc(title)}" type="checkbox" value="${esc(id)}" ${runnable && !busy() ? "" : "disabled"} ${selected.has(id) ? "checked" : ""}></td>
    <td>${badge("", "L"+layer)}</td><td>${badge(task.status,existing ? "已完成 · 已有产物" : republish ? "可重新发布" : status[task.status])}</td>
    <td>${open ? "▾" : "▸"} ${esc(title)} ${missingMaterials.map(m => badge(m.severity === "required" ? "failed":"missing",m.label)).join(" ")}
    <small>${esc(id)}</small></td>
    <td><small>${dependsOn.map(dep => esc(current.board.tasks.find(t => t.taskId === dep).title)).join("、") || "—"}</small></td>
    <td>${actions}</td></tr>${open ? details(task) : ""}`;
}

function reviewSummary(plan) {
  const flags = plan.reviewFlags.filter(f => f.severity !== "info");
  const blocks = flags.filter(f => f.severity === "block").length;
  return flags.length ? `<details ${blocks ? "open" : ""}><summary>${badge("failed","阻断 " + blocks)}
    ${badge("partial","警告 " + (flags.length - blocks))}　查看核查项</summary>
    ${flags.map(f => `<p>${badge(f.severity === "block" ? "failed" : "partial",f.severity)} ${esc(f.workId || f.assetId)} ${esc(f.message)}</p>`).join("")}</details>` : "";
}

function render() {
  const { plan:p, board:b, publishedEntry, historical } = current;
  const rows = b.tasks.map(row).join("");
  $("#workspace").innerHTML = `<section><h2>${esc(p.title)} ${publishedEntry ? badge("completed","已发布") : ""}</h2>
    <p>${esc(p.seriesId)}　·　${p.genre}　·　${esc(p.sourceRoots.join(" / ") || p.legacyAdapter?.preparedRelDir)}</p>
    ${referencePanel()}${reviewSummary(p)}
    ${historical ? `<p>已发布版本 · ${publishedEntry.worksCount} 部作品 · ${publishedEntry.lessonsCount} 节课 · ${publishedEntry.exerciseSetsCount} 套练习。下方任务仅用于重新构建。</p>` : ""}
    <div class="actions">${button("all","按顺序运行全部就绪","",busy() || !b.tasks.some(t => t.status === "ready" && t.taskId !== "publish_incremental"),"primary")}
    ${button("selected","运行勾选任务","",busy() || !selected.size)}${button("edit","编辑 series-plan.json","",busy())}
    ${button("publish","一键增量发布","",busy() || !b.publishReady,"ready")}</div></section>
    <section><h2>材料角色齐备度${p.legacyAdapter ? " · 存量清单" : ""}</h2><div class="slots">${b.materialSlots.map(s => {
      const ok = s.status === "present";
      return `<button data-act="slot" data-id="${esc(s.slot)}">${esc(s.label)}<small>${s.assetCount} 个文件 · ${esc(s.note || (s.required ? "必备" : "可选"))}</small>
        ${ok ? badge("ready","● 齐备") : s.status === "partial" ? badge("partial","部分齐备") : s.required ? badge("failed","● 缺必备") : badge("missing","● 缺料")}</button>`;
    }).join("")}</div></section>
    <section><div class="bar"><h2>${historical ? "重新构建" : "目标任务"} · ${b.tasks.length}</h2><small>${esc(b.blockingReason || "已满足发布条件")}</small></div>
    <div class="scroll"><table><thead><tr><th></th><th>层级</th><th>状态</th><th>任务与缺料</th><th>前置依赖</th><th>操作</th></tr></thead>
    <tbody>${rows}</tbody></table></div></section>${modules()}`;
}

function quality() {
  const report = current?.qualityReport;
  output.textContent = report ? ["unmappedTaxonomyQueue","reviewQueue","cycleDowngrades"]
    .map(k => k + " · " + (report[k] ?? []).length + "\n" + json(report[k] ?? [])).join("\n\n") : "暂无质检报告";
}
async function logs() {
  if (!jobs.value) return output.textContent = "暂无任务记录";
  const job = await api("/jobs/" + jobs.value);
  if (tab !== "logs" || jobs.value !== job.jobId) return;
  output.textContent = job.logs.join("\n") || "正在启动…";
  if (job.status === "running") output.scrollTop = output.scrollHeight;
}
async function monitor(preferred) {
  clearTimeout(timer);
  const list = (await api("/jobs")).jobs;
  const id = preferred || jobs.value;
  jobs.innerHTML = list.map(j => `<option value="${j.jobId}">${esc(j.seriesKey)} · ${status[j.status]} · ${new Date(j.startedAt).toLocaleTimeString()}</option>`).join("");
  if (list.some(j => j.jobId === id)) jobs.value = id;
  activeJobs = list.filter(j => j.status === "running");
  await refresh();
  if (tab === "logs") await logs();
  if (activeJobs.length) timer = setTimeout(() => monitor().catch(error), 1200);
}
function switchTab(name) {
  tab = name;
  for (const el of $("#monitor").querySelectorAll("button")) el.classList.toggle("active", el.dataset.act === tab);
  jobs.hidden = tab !== "logs";
  return tab === "quality" ? quality() : logs();
}
async function run(taskIds) {
  const job = await api(endpoint("run"),"POST",taskIds ? { taskIds, force:true } : { mode:"all_ready" });
  selected.clear();
  await switchTab("logs");
  await monitor(job.jobId);
  $("#monitor").scrollIntoView({ block:"nearest" });
}

function modal(kind, title, html) {
  $("dialog h2").textContent = title;
  $("output").textContent = "";
  fields.innerHTML = html;
  $("footer").hidden = kind === "slot";
  $('[data-act="test"]').hidden = kind !== "config";
  $("footer .primary").textContent = kind === "intake" ? "扫描并规划" : "保存";
  dialog.dataset.kind = kind;
  dialog.showModal();
}
function configForm(c) {
  const input = (name, label, value, type = "text") => `<label>${label}<input name="${name}" type="${type}" value="${esc(value)}"></label>`;
  const select = (name, label, value, options) => `<label>${label}<select name="${name}">${options.map(v =>
    `<option ${v === value ? "selected" : ""}>${v}</option>`).join("")}</select></label>`;
  return `<fieldset>${select("semanticMode","语义模式",c.semanticMode,["rule","llm"])}${input("concurrency","并发度",c.concurrency,"number")}</fieldset>`
    + ["llm","tts","asr"].map(k => {
      const s = c[k], field = (name,label,type) => input(k+"."+name,label,s[name],type);
      const fallback = k === "tts" && s.provider === "doubao" && c.asr.apiKeyEnv === "DOUBAO_ASR_API_KEY" && c.asr.hasEnvApiKey;
      return `<fieldset><legend>${{llm:"模型 / Proxy",tts:"语音合成 TTS",asr:"语音识别 ASR"}[k]}</legend>
        ${field("baseUrl","服务地址")}${field("model","模型")}
        ${k === "llm" ? field("reasoningEffort","推理强度")+field("timeoutMs","超时（毫秒）","number")
          : select(k+".provider","服务商",s.provider,k === "tts" ? ["doubao","openai","none","auto"] : ["doubao","openai"])}
        ${k === "tts" ? field("voice","音色") : ""}
        ${field("apiKeyEnv","密钥环境变量")}${field("apiKey","API Key（"+(s.hasInlineApiKey ? "已保存，留空保留" : s.hasEnvApiKey ? "使用环境变量" : fallback ? "默认尝试使用 ASR 密钥" : "未设置")+"）","password")}
      </fieldset>`;
    }).join("");
}
function configData() {
  const data = { llm:{}, tts:{}, asr:{} };
  for (const el of fields.querySelectorAll("[name]")) {
    const parts = el.name.split(".");
    const target = parts.length === 1 ? data : data[parts[0]];
    target[parts.at(-1)] = el.type === "number" ? el.valueAsNumber : el.value.trim();
  }
  return data;
}
async function save(plan) {
  await api(endpoint("plan"),"PUT",plan);
  await refresh();
}
async function click(act, id) {
  const plan = current?.plan;
  switch (act) {
    case "reference": {
      const { tracks } = await api("/reference-tracks?subjectId=" + encodeURIComponent(plan.subjectId));
      if (plan.seriesKey !== key) return;
      const binding = referenceBinding();
      const groups = tracks.map(t => `<optgroup label="${esc(t.domain + " · " + t.trackAStandard + " / " + t.trackBStandard)}">
        ${t.nodes.map(n => `<option data-domain="${esc(t.domain)}" value="${esc(n.id)}"
          ${binding?.domain === t.domain && binding.nodeId === n.id ? "selected" : ""}>
          ${esc([n.series,n.title,n.levels.join(" / "),n.track,n.anchors.join(", "),n.id].filter(Boolean).join(" · "))}</option>`).join("")}
        </optgroup>`).join("");
      return modal("reference","修改参考绑定",`<label>参考节点<select required name="nodeId">
        <option value="">${groups ? "请选择参考节点" : "此学科暂无参考图谱"}</option>${groups}</select></label>
        <label><input type="checkbox" name="lock" checked>确认并锁定</label>`);
    }
    case "confirmReference": {
      const { domain, nodeId, series, level } = referenceBinding();
      await api(endpoint("reference-track"),"PUT",{ domain,nodeId,series,level,lock:true });
      return refresh();
    }
    case "drill": {
      const { stage, nodeType } = pipeline.summaries[id];
      nodes = undefined;
      drill = drill?.nodeType === nodeType && drill.stage === stage ? undefined : { stage, nodeType };
      return refresh();
    }
    case "lock": case "unlock":
      await api(endpoint("artifacts/"+encodeURIComponent(id)+"/lock"),"PUT",{ locked:act === "lock" });
      return refresh();
    case "rebuild": {
      const { restored } = await api(endpoint("rebuild-state"),"POST");
      notice("已恢复 "+restored+" 项产物",true);
      return refresh();
    }
    case "readyNodes": case "failedNodes": case "forceNodes": case "retry": {
      const { stage, nodeType, workId } = act === "retry" ? nodes[id] : pipeline.summaries[id];
      const job = await api(endpoint("run-nodes"),"POST",{ stage,nodeType,workIds:workId ? [workId] : undefined,
        failedOnly:act === "failedNodes", force:act === "forceNodes" || act === "retry" });
      await switchTab("logs");
      return monitor(job.jobId);
    }
    case "choose": return refresh(id);
    case "legacy": await api("/series/init-legacy","POST"); return refresh();
    case "all": return run();
    case "selected": return run([...selected]);
    case "single": return run([id]);
    case "publish": return run(["publish_incremental"]);
    case "expand": expanded.has(id) ? expanded.delete(id) : expanded.add(id); return render();
    case "accept": case "skip": return save({ ...plan, fallbackSelections:{ ...plan.fallbackSelections, [id]:act } });
    case "logs": case "quality": return switchTab(act);
    case "slot": return modal("slot",id,"<pre>"+esc(json({ assetIds:current.slots[id]?.assetIds ?? [], reviewFlags:plan.reviewFlags }))+"</pre>");
    case "edit": return modal("edit","编辑 series-plan.json",`${reviewSummary(plan)}
      ${plan.reviewFlags.some(f => f.severity === "block") ? '<label><input type="checkbox" id="clearBlocks">已人工核实全部阻断项，保存时清除 block 标记</label>' : ""}
      <textarea rows="24" spellcheck="false">${esc(json(plan))}</textarea>`);
    case "config": return modal("config","模型与语音配置",configForm(await api("/config")));
    case "test": {
      $("output").textContent = "连接中…";
      const data = await api("/config/test","POST",configData());
      $("output").textContent = "连接成功 · " + data.models.join("、");
      return;
    }
    case "intake": return modal("intake","接入新资料",`<label>系列标识<input name="seriesKey" required pattern="[a-zA-Z0-9_\\-]+"></label>
      <label>学科<input name="subjectId" required value="english"></label>
      <label>源目录（每行一个）<textarea rows="5" name="sourceRoots" required></textarea></label>`);
    case "close": dialog.close();
  }
}
async function submit() {
  switch (dialog.dataset.kind) {
    case "reference": {
      const option = fields.querySelector("select").selectedOptions[0];
      await api(endpoint("reference-track"),"PUT",{ domain:option.dataset.domain,nodeId:option.value,
        lock:fields.querySelector("[name=lock]").checked });
      await refresh();
      break;
    }
    case "edit": {
      const plan = JSON.parse($("textarea").value);
      if ($("#clearBlocks")?.checked) plan.reviewFlags = plan.reviewFlags.filter(f => f.severity !== "block");
      await save(plan);
      break;
    }
    case "config": await api("/config","PUT",configData()); await refresh(); break;
    case "intake": {
      if (dialog.hasAttribute("aria-busy")) return;
      const data = Object.fromEntries(new FormData($("form")));
      data.sourceRoots = data.sourceRoots.split("\n").map(s => s.trim()).filter(Boolean);
      const submitButton = $("footer .primary"), started = Date.now();
      const update = () => submitButton.textContent = "扫描并规划中 · " + Math.floor((Date.now() - started) / 1000) + " 秒";
      dialog.setAttribute("aria-busy","true");
      for (const el of $("form").elements) el.disabled = true;
      $("output").textContent = `正在扫描目录并为 ${data.seriesKey} 生成计划，资料较多时可能需要几分钟。请勿刷新页面。`;
      update();
      const clock = setInterval(update, 1000);
      try {
        await api("/intake/scan-and-plan","POST",data);
      } catch (e) {
        throw new Error("接入失败 · " + e.message);
      } finally {
        clearInterval(clock);
        dialog.removeAttribute("aria-busy");
        for (const el of $("form").elements) el.disabled = false;
        submitButton.textContent = "扫描并规划";
      }
      dialog.close();
      notice(`已接入 ${data.seriesKey}，扫描和规划完成。`, true);
      try {
        await refresh(data.seriesKey);
        $("nav .active")?.scrollIntoView({ block:"nearest" });
      } catch (e) {
        throw new Error("接入已完成，请刷新查看系列 · " + e.message);
      }
      return;
    }
  }
  dialog.close();
}
dialog.oncancel = e => { if (dialog.hasAttribute("aria-busy")) e.preventDefault(); };
$("form").onsubmit = e => { e.preventDefault(); submit().catch(error); };
document.onclick = e => {
  const el = e.target.closest("[data-act]");
  if (el && !e.target.matches("input")) click(el.dataset.act, el.dataset.id).catch(error);
};
$("#workspace").onchange = ({ target }) => {
  target.checked ? selected.add(target.value) : selected.delete(target.value);
  $('[data-act="selected"]').disabled = !selected.size;
};
jobs.onchange = () => logs().catch(error);
api("/health").then(h => {
  $("#paths").innerHTML = ["preparedDir","contentRoot"].map(k => `<div title="${esc(h[k])}">${k} · ${esc(h[k])}</div>`).join("");
  return monitor();
}).catch(error);
