import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { SeriesPlan } from "@education-software/contracts";
import { matchSeriesToReferenceTrack, ReferenceTrackRegistry } from "@education-software/knowledge-graph";
import { readSeriesPlan, writeSeriesPlan } from "../src/intake/series-registry.js";
import { planSeries } from "../src/intake/intake-planner.js";
import { readArtifact } from "../src/pipeline/artifacts.js";
import { resolvePlanReferenceTrackBinding, runReferenceTrackAlignments } from "../src/pipeline/reference-tracks.js";
import { writeJson } from "../src/v6/io.js";
import type { SemanticStageOptions } from "../src/v6/semantic-cache.js";
import { createStudioServer } from "../studio/api.js";

function temp(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "reference-tracks-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

const series = { seriesId: "series:demo", subjectId: "english", title: "淘气小苍蝇", genre: "chapter_book" } as const;
const sampleWorks = ["Hi! Fly Guy", "Super Fly Guy"];
const plan: SeriesPlan = { ...series, schemaVersion: "1.0.0", seriesKey: "demo", sourceRoots: ["淘气小苍蝇_合集(全)"],
  collections: ["books"], reviewFlags: [], materialSlots: {},
  works: sampleWorks.map((title, order) => ({ title, order, workId: "book" + order, assets: [] })) };
const decision = { matched: true, nodeId: "ip_fly_guy", confidence: "high", reason: "作品对应 Fly Guy",
  suggestedTrack: null, suggestedAnchorId: null };
const noRequests: SemanticStageOptions = { semanticMode: "llm", requestJson: async () => assert.fail("unexpected LLM call") };
const kg = new ReferenceTrackRegistry().discover().getByDomain("english_k12")!.kg;

test("苍蝇小子直接规则命中，子作品也可通过两阶段兜底匹配", async t => {
  const direct = await resolvePlanReferenceTrackBinding({ ...plan, title: "苍蝇小子" }, { llmOptions: noRequests });
  assert.equal(direct.referenceTrackBinding?.nodeId, "ip_fly_guy");
  assert.equal(direct.referenceTrackBinding.source, "rule");
  const result = await runReferenceTrackAlignments({
    seriesGraphs: [{ series: { ...series, title: "魔法师与猫咪", genre: "authentic_video" } }],
    step3Dir: temp(t), llmOptions: { semanticMode: "llm", requestJson: async ({ userPrompt }) => {
      const { catalog, nodes } = JSON.parse(userPrompt);
      if (catalog) return { candidateSeries: ["Little Fox"], reason: "系列" };
      assert.ok(nodes.every((node: { series: string }) => node.series === "Little Fox"));
      assert.ok(nodes.some((node: { id: string }) => node.id === "lf_wizard_and_cat"));
      return { ...decision, nodeId: "lf_wizard_and_cat", reason: "作品译名" };
    } },
  });
  assert.equal(result.alignments[0].parentNodeId, "lf_3");
  assert.equal(result.alignments[0].entityType, "Work");
});

test("淘气小苍蝇只发送两阶段压缩目录，正式产物复用结果和诊断", async t => {
  assert.equal(matchSeriesToReferenceTrack(series, kg), null);
  let calls = 0;
  const llmOptions: SemanticStageOptions = { semanticMode: "llm", requestJson: async ({ userPrompt }) => {
    const input = JSON.parse(userPrompt);
    assert.deepEqual(input.series.sampleWorks, sampleWorks);
    assert.deepEqual(input.series.sourceRoots, plan.sourceRoots);
    assert.doesNotMatch(userPrompt, /"resources"|"metrics"|"next_id"/);
    if (++calls === 1) {
      assert.ok(input.catalog.some((item: { series: string }) => item.series === "Work: bridge_book"));
      for (const item of input.catalog) {
        assert.deepEqual(Object.keys(item).sort(), ["aliases", "categories", "sampleLevels", "series", "track"]);
        assert.ok(item.sampleLevels.length <= 6);
      }
      return { candidateSeries: ["Work: bridge_book"], reason: "译名" };
    }
    assert.equal(input.nodes.length, kg.worksList.filter(w => w.parent_id === null && w.media_type === "bridge_book").length);
    for (const node of input.nodes) {
      assert.equal(node.series, "Work: bridge_book");
      assert.equal(node.entityType, "Work");
    }
    assert.doesNotMatch(userPrompt, /Power Up|RAZ/i);
    assert.deepEqual(input.trackBAnchors, [...kg.trackBById.keys()]);
    return { ...decision, confidence: "medium" };
  } };
  const options = { seriesGraphs: [{ series }], plans: [plan], step3Dir: temp(t) };
  const result = await runReferenceTrackAlignments({ ...options, llmOptions });
  assert.equal(calls, 2);
  assert.equal(result.alignments[0].referenceNodeId, decision.nodeId);
  assert.equal(result.alignments[0].matchSource, "llm");
  assert.equal(result.diagnostics[0].entry.reason, "reference_track_low_confidence");
  const cached = await runReferenceTrackAlignments({ ...options, llmOptions: noRequests });
  assert.deepEqual(cached.diagnostics, result.diagnostics);
  assert.equal(cached.alignments[0].matchReason, decision.reason);
});

test("接入规划显式启用兜底后固化低置信绑定，仅提示复核", async t => {
  const preparedDir = temp(t);
  writeJson(join(preparedDir, "series/demo/raw-inventory.json"), { schemaVersion: "1.0.0", scannedAt: new Date().toISOString(),
    mediaRoot: preparedDir, sourceRoots: plan.sourceRoots, assets: [] });
  await planSeries({ preparedDir, seriesKey: "demo", subjectId: "english", matchReferenceTrackWithLlm: true,
    llmConfig: { apiKey: "test", model: "mock", baseUrl: "http://localhost", timeoutMs: 5000 },
    requestJson: async ({ schemaName }) => {
      if (schemaName === "intake_decision") return { action: "finalize", title: "淘气小苍蝇 [全套] 2025版", genre: series.genre,
        collections: ["books"], materialSlots: {}, works: plan.works, reviewFlags: [] };
      if (schemaName === "reference_track_series") return { candidateSeries: ["Work: bridge_book"], reason: "译名" };
      return { ...decision, confidence: "medium" };
    } });
  const saved = readSeriesPlan(preparedDir, "demo");
  assert.equal(saved.referenceTrackBinding?.nodeId, decision.nodeId);
  assert.equal(saved.referenceTrackBinding?.source, "llm");
  assert.deepEqual(saved.reviewFlags.map(f => f.severity), ["warn"]);
});

test("Peppa Pig 仅匹配真实动画节点，纯书库拒绝误挂和虚构节点", async t => {
  const video = { ...series, genre: "authentic_video", title: "Peppa Pig" } as const;
  assert.equal(matchSeriesToReferenceTrack(video, kg)?.referenceNodeId, "ip_peppa_pig");
  assert.equal(matchSeriesToReferenceTrack({ ...video, title: "Power Up 1" }, kg), null);
  const root = temp(t);
  writeJson(join(root, "books.bundle.json"), {
    schema_meta: { domain: "books", subject: "english", track_a_standard: "course", track_b_standard: "reading" },
    track_a_anchors: [], track_b_anchors: [{ id: "R1", order: 1 }],
    resources: [{ id: "book", series: "Peppa Pig", track: "B", category: "graded_reader", anchor_id: "R1" }],
  });
  for (const nodeId of [null, "fake_id", "book"]) {
    const result = await runReferenceTrackAlignments({ seriesGraphs: [{ series: video }], extraTrackDirs: [root],
      step3Dir: join(root, String(nodeId)), overrides: { [video.seriesId]: { domain: "books" } },
      llmOptions: { semanticMode: "llm", requestJson: async ({ userPrompt }) => {
        const { catalog, nodes } = JSON.parse(userPrompt);
        if (catalog) return { candidateSeries: nodeId ? ["Peppa Pig"] : [], reason: "书库" };
        assert.equal(nodes.length, nodeId ? 1 : 0);
        return { ...decision, matched: !!nodeId, nodeId, reason: "无动画", suggestedTrack: "B", suggestedAnchorId: "R1" };
      } } });
    assert.equal(result.alignments.length, 0);
    const { reason, suggestedTrack, suggestedAnchorId, detail } = result.diagnostics[0].entry;
    assert.deepEqual([reason, suggestedTrack, suggestedAnchorId, detail], ["reference_track_unmatched", "B", "R1", "无动画"]);
  }
});

test("大家的日语初级一通过日语域目录绑定并保留 LLM 来源", async t => {
  const root = temp(t);
  writeJson(join(root, "jp.bundle.json"), {
    schema_meta: { domain: "japanese_jlpt", subject: "japanese", track_a_standard: "JLPT", track_b_standard: "reading" },
    track_a_anchors: [{ id: "N5", order: 1, label: "N5" }], track_b_anchors: [],
    resources: [{ id: "minna_1", series: "みんなの日本語", levels: ["初級 I"], track: "A", category: "course", anchor_id: "N5" }],
  });
  const jp = { ...series, subjectId: "japanese", title: "大家的日语初级一", genre: "structured_textbook" } as const;
  const extraTrackDirs = [root];
  const resolved = await resolvePlanReferenceTrackBinding({ ...plan, ...jp, works: [] }, { extraTrackDirs,
    llmOptions: { semanticMode: "llm", requestJson: async ({ userPrompt }) => {
      const { catalog, nodes } = JSON.parse(userPrompt);
      if (catalog) return { candidateSeries: [catalog[0].series], reason: "中文译名" };
      return { ...decision, nodeId: nodes[0].id, reason: "初級 I", confidence: "low" };
    } } });
  assert.equal(resolved.reviewFlag?.severity, "warn");
  const result = await runReferenceTrackAlignments({ extraTrackDirs, step3Dir: join(root, "step3"),
    seriesGraphs: [{ series: jp }], plans: [{ ...plan, ...jp, referenceTrackBinding: resolved.referenceTrackBinding }], llmOptions: noRequests });
  const [row] = result.alignments;
  assert.deepEqual([row.trackDomain, row.referenceNodeId, row.matchSource, row.confidence], ["japanese_jlpt", "minna_1", "llm", "low"]);
});

test("Studio 使用真实目录，原子保存人工绑定并锁定已有对齐产物", async t => {
  const root = temp(t), preparedDir = join(root, "prepared"), runtimeDir = join(root, "runtime");
  const step3Dir = join(runtimeDir, "studio/demo/step3");
  writeSeriesPlan(preparedDir, plan);
  await runReferenceTrackAlignments({ step3Dir, seriesGraphs: [{ series }] });
  const server = createStudioServer({ preparedDir, runtimeDir, contentRoot: join(root, "content"), mediaRoot: join(root, "media") });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.close(); });
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const base = "http://127.0.0.1:" + address.port + "/api/studio";
  const { tracks } = await (await fetch(base + "/reference-tracks?subjectId=english")).json();
  const [track] = tracks;
  assert.equal(track.domain, "english_k12");
  assert.ok(track.nodes.some((n: { id: string }) => n.id === decision.nodeId));
  const put = (nodeId: string) => fetch(base + "/series/demo/reference-track", { method: "PUT",
    body: JSON.stringify({ domain: track.domain, nodeId, lock: true }) });
  assert.equal((await put("fake_id")).status, 400);
  const response = await put(decision.nodeId);
  assert.equal(response.status, 200, await response.text());
  const saved = readSeriesPlan(preparedDir, "demo");
  assert.equal(saved.referenceTrackBinding?.source, "manual");
  assert.equal(saved.referenceTrackBinding?.nodeId, decision.nodeId);
  const artifact = readArtifact<{ referenceNodeId: string }[]>(join(step3Dir, "reference-tracks/english_k12/alignments.json"))!;
  assert.equal(artifact.manualLock?.locked, true);
  assert.equal(artifact.data[0].referenceNodeId, decision.nodeId);
  const result = await runReferenceTrackAlignments({ step3Dir: join(root, "fresh"), seriesGraphs: [{ series }],
    plans: [saved], llmOptions: noRequests });
  assert.equal(result.alignments[0].matchSource, "manual");
});
