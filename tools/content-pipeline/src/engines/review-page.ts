import type { BankData, WeeklyPlan } from "@education-software/contracts";

import type { PaperTaskItem } from "./exercise-generator.js";
import type { PracticeBankQuality } from "./quality-gate.js";

export function renderQuickReviewHtml({
  plan, bankData, qa, paperAndOralTasks, mediaDirPrefix = "",
}: {
  plan: WeeklyPlan;
  bankData: BankData;
  qa: PracticeBankQuality;
  paperAndOralTasks: readonly PaperTaskItem[];
  mediaDirPrefix?: string;
}): string {
  const data = JSON.stringify({ plan, bankData, qa, paperAndOralTasks, mediaDirPrefix })
    .replace(/[<>&\u2028\u2029]/gu, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`);
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>家长 3 分钟快审</title>
<style>
  :root {
    color-scheme: light;
    font: 1rem/1.6 system-ui, -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif;
    color: #25342d;
    background: #f1f4ec;
    --surface: #fffdf8;
    --line: #d9ded1;
    --muted: #536358;
    --accent: #21604a;
    --selected: #e8f0e6;
    --warn: #79541b;
    --error: #912c2c;
  }
  * { box-sizing: border-box; }
  body { margin: 0; overflow-wrap: anywhere; }
  main { max-width: 68rem; margin: auto; padding: clamp(1rem, 4vw, 2.5rem); }
  header { margin-bottom: 1.25rem; }
  h1, h2, h3, p { margin: 0; }
  h1 { font-size: clamp(1.65rem, 4vw, 2.25rem); line-height: 1.2; }
  h2 { font-size: 1.15rem; }
  h3 { font-size: 1rem; }
  nav, .chips, .bar { display: flex; flex-wrap: wrap; gap: 0.5rem; }
  nav { padding-bottom: 1rem; border-bottom: 1px solid var(--line); }
  section { padding-top: 1rem; }
  .bar { justify-content: space-between; align-items: center; margin-bottom: 1rem; }
  button { min-height: 44px; border: 1px solid var(--line); border-radius: 0.55rem;
    background: var(--surface); padding: 0.55rem 0.8rem; font: inherit; color: inherit; cursor: pointer; }
  button[aria-selected="true"] { background: var(--selected); border-color: var(--accent); font-weight: 650; }
  button:hover:not(:disabled) { border-color: var(--accent); }
  .primary { background: var(--accent); color: white; border-color: var(--accent); }
  button:disabled { opacity: 0.65; cursor: default; }
  :focus-visible { outline: 3px solid var(--accent); outline-offset: 3px; }
  .stack { display: grid; gap: 0.85rem; }
  .card { display: grid; gap: 0.55rem; align-content: start; min-width: 0; padding: 1rem;
    background: var(--surface); border: 1px solid var(--line); border-radius: 0.75rem; }
  .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 17rem), 1fr)); gap: 0.75rem; }
  .chip { width: fit-content; padding: 0.15rem 0.55rem; border-radius: 0.85rem; background: var(--selected);
    color: var(--accent); font-size: 0.875rem; }
  .muted { color: var(--muted); font-size: 0.875rem; }
  .warn { color: var(--warn); }
  .error { color: var(--error); }
  .stem { white-space: pre-wrap; }
  summary { cursor: pointer; padding-block: 0.35rem; }
  ul { margin: 0; padding-inline-start: 1.25rem; }
  .options { list-style: none; padding: 0; }
  .options li { border: 1px solid var(--line); border-radius: 0.55rem; padding: 0.6rem; }
  .options .correct { background: var(--selected); }
  img { display: block; max-width: 100%; max-height: 15rem; border-radius: 0.4rem; }
  audio { display: block; width: min(100%, 25rem); }
  label { display: inline-flex; align-items: center; gap: 0.45rem; min-height: 44px; width: fit-content; cursor: pointer; }
  input { accent-color: var(--accent); width: 1.15rem; height: 1.15rem; flex: none; }
</style>
</head>
<body>
<main>
<header><h1>家长 3 分钟快审</h1><p id="week" class="muted"></p></header>
<nav role="tablist" aria-label="审定内容">
  <button type="button" id="plan-tab" role="tab" aria-controls="plan" aria-selected="true">本周课表快审</button>
  <button type="button" id="bank-tab" role="tab" aria-controls="bank" aria-selected="false" tabindex="-1">预置题包快审</button>
  <button type="button" id="paper-tab" role="tab" aria-controls="paper" aria-selected="false" tabindex="-1">纸面与口语任务卡</button>
</nav>
<section id="plan" role="tabpanel" aria-labelledby="plan-tab" tabindex="0">
  <div class="bar"><h2>计划与知识窗口</h2><button type="button" class="primary" id="approve-plan">确认锁版导出 weekly-plan.approved.json</button></div>
  <div id="schedule" class="stack"></div>
</section>
<section id="bank" role="tabpanel" aria-labelledby="bank-tab" tabindex="0" hidden>
  <div class="bar"><h2 id="bank-title">题库</h2><button type="button" class="primary" id="approve-bank">导出审定题库 bank.approved.json</button></div>
  <div id="questions" class="stack"></div>
</section>
<section id="paper" role="tabpanel" aria-labelledby="paper-tab" tabindex="0" hidden>
  <div class="bar"><h2 id="paper-title">任务清单</h2></div>
  <div id="tasks" class="stack"></div>
</section>
</main>
<script type="application/json" id="review-data">${data}</script>
<script>
"use strict";
const byId = (id) => document.getElementById(id);
const { plan, bankData, qa, paperAndOralTasks, mediaDirPrefix } = JSON.parse(byId("review-data").textContent);

function add(parent, tag, text, className) {
  const element = document.createElement(tag);
  if (text !== undefined) element.textContent = text;
  if (className) element.className = className;
  parent.append(element);
  return element;
}

function download(filename, value) {
  const url = URL.createObjectURL(new Blob([JSON.stringify(value, null, 2)], { type: "application/json" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

const tabs = [...document.querySelectorAll('[role="tab"]')];
function selectTab(index) {
  tabs.forEach((tab, position) => {
    const selected = position === index;
    tab.setAttribute("aria-selected", String(selected));
    tab.tabIndex = selected ? 0 : -1;
    byId(tab.getAttribute("aria-controls")).hidden = !selected;
  });
}
tabs.forEach((tab, index) => {
  tab.addEventListener("click", () => selectTab(index));
  tab.addEventListener("keydown", (event) => {
    const next = {
      ArrowRight: (index + 1) % tabs.length, ArrowLeft: (index + tabs.length - 1) % tabs.length,
      Home: 0, End: tabs.length - 1,
    }[event.key];
    if (typeof next !== "number") return;
    event.preventDefault();
    selectTab(next);
    tabs[next].focus();
  });
});

function chips(parent, values) {
  const row = add(parent, "div", undefined, "chips");
  values.forEach((value) => add(row, "span", value, "chip"));
}

function source(parent, anchor, itemId) {
  if (!anchor && !itemId) return;
  const parts = [anchor?.localRelPath ?? anchor?.assetId, anchor?.unitOrBookId,
    anchor?.printedPage && "印刷页 " + anchor.printedPage, anchor?.pdfPage && "PDF 第 " + anchor.pdfPage + " 页",
    anchor?.originalItemNo ? "题号 " + anchor.originalItemNo : itemId,
    anchor?.startMs !== undefined && (anchor.startMs / 1000) + " 秒",
    anchor?.endMs !== undefined && (anchor.endMs / 1000) + " 秒"];
  add(parent, "p", "来源 · " + parts.filter(Boolean).join(" · "), "muted");
}

function image(parent, path, alt) {
  if (!path) return;
  const img = add(parent, "img");
  img.src = mediaDirPrefix + path;
  img.alt = alt;
  img.loading = "lazy";
}

function audio(parent, path, label) {
  if (!path) return;
  const player = add(parent, "audio");
  player.src = mediaDirPrefix + path;
  player.setAttribute("aria-label", label);
  player.controls = true;
  player.preload = "none";
}

function checkbox(parent, text, checked) {
  const label = add(parent, "label");
  const input = add(label, "input");
  input.type = "checkbox";
  input.checked = checked;
  add(label, "span", text);
  return input;
}

byId("week").textContent = plan.weekLabel;
const schedule = byId("schedule");
const windowCard = add(schedule, "article", undefined, "card");
for (const [key, title] of Object.entries({
  tier1FocusKeys: "本周重点", tier2FreshKeys: "新知", rollingReviewKeys: "滚动复习", referenceTrapIds: "参考易错点",
})) {
  const values = plan.activeKnowledgeWindow[key];
  const group = add(windowCard, "details");
  add(group, "summary", title + "（" + values.length + "）");
  chips(group, values);
}
if (plan.scheduledItems.length === 0) add(schedule, "p", "本周暂无排课。", "muted");
for (const day of [...new Set(plan.scheduledItems.map((item) => item.dayIndex))].sort((a, b) => a - b)) {
  const group = add(schedule, "div", undefined, "stack");
  add(group, "h3", "第 " + day + " 天");
  const grid = add(group, "div", undefined, "grid");
  for (const item of plan.scheduledItems.filter((item) => item.dayIndex === day)) {
    const card = add(grid, "article", undefined, "card");
    add(card, "strong", item.cardId);
    chips(card, [item.trackId, item.activityType]);
    add(card, "p", item.rationale);
  }
}
byId("approve-plan").addEventListener("click", () =>
  download("weekly-plan.approved.json", { ...plan, status: "approved", approvedAt: new Date().toISOString() }));

const questions = byId("questions");
byId("bank-title").textContent = bankData.title || bankData.bankId;
const qaCard = add(questions, "aside", undefined, "card");
add(qaCard, "h3", qa.ok ? "质量检查通过" : "质量检查未通过", qa.ok ? undefined : "error");
const stats = qa.stats;
chips(qaCard, [stats.questionCount + " 道题", stats.imageCount + " 张图", stats.audioCount + " 段音频",
  Math.ceil(stats.totalMediaBytes / 1024) + " KB",
  ...Object.entries(stats.byMode).map(([mode, count]) => mode + " · " + count)]);
const count = add(qaCard, "p", undefined, "muted");
count.setAttribute("role", "status");
for (const [label, severity, entries] of [["错误", "error", qa.errors], ["提醒", "warn", qa.warnings]]) {
  if (!entries.length) continue;
  const details = add(qaCard, "details", undefined, severity);
  details.open = severity === "error";
  add(details, "summary", label + "（" + entries.length + "）");
  const list = add(details, "ul");
  entries.forEach((entry) => add(list, "li", entry));
}

const kept = new Set(bankData.questions.map((question) => question.id));
const approveBank = byId("approve-bank");
function updateCount() {
  count.textContent = "保留 " + kept.size + " / " + bankData.questions.length + " 道题";
  approveBank.disabled = kept.size === 0;
}
for (const question of bankData.questions) {
  const card = add(questions, "article", undefined, "card");
  add(card, "span", question.presentationMode || "text_default", "chip");
  add(card, "h3", question.displayNumber + ". " + question.stem, "stem");
  image(card, question.stemImage, "题目画面");
  audio(card, question.audio?.question, "播放题目音频");
  const options = add(card, "ul", undefined, "options grid");
  for (const option of question.options) {
    const correct = question.correctOptionIds.includes(option.id);
    const item = add(options, "li", undefined, correct ? "correct" : "");
    add(item, "p", option.label + ". " + option.text);
    if (correct) add(item, "span", "正确答案", "chip");
    image(item, option.image, option.text);
    audio(item, option.audio, "播放选项 " + option.label);
  }
  if (question.explanation) add(card, "p", question.explanation);
  audio(card, question.audio?.explanation, "播放解析音频");
  if (question.canonicalUnitKeys?.length) chips(card, question.canonicalUnitKeys);
  source(card, question.sourceAnchor);
  const keep = checkbox(card, "保留第 " + question.displayNumber + " 题", true);
  keep.addEventListener("change", () => {
    if (keep.checked) kept.add(question.id);
    else kept.delete(question.id);
    updateCount();
  });
}
updateCount();
approveBank.addEventListener("click", () => download("bank.approved.json", {
  ...bankData,
  questions: bankData.questions.filter((question) => kept.has(question.id)),
}));

const tasks = byId("tasks");
byId("paper-title").textContent = "任务清单（" + paperAndOralTasks.length + "）";
if (paperAndOralTasks.length === 0) add(tasks, "p", "本周暂无纸面或口语任务。", "muted");
for (const task of paperAndOralTasks) {
  const card = add(tasks, "article", undefined, "card");
  add(card, "span", task.interactionType, "chip");
  add(card, "p", task.promptText, "stem");
  if (task.canonicalUnitKeys.length) chips(card, task.canonicalUnitKeys);
  source(card, task.sourceAnchor, task.id);
  checkbox(card, "已核对此任务", false);
}
</script>
</body>
</html>
`;
}
