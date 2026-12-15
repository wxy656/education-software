import type {
  ConceptAtomAppearance, GraphWork, LearningAtom, WorksheetBundle, WorksheetItemMapping, WorksheetKind,
} from "@education-software/contracts/graph-protocol";
import type { ResourceAsset } from "@education-software/contracts/resource-index";
import { isTeacherOnlyAsset } from "./sanitize.js";

interface WorksheetSource {
  works: GraphWork[];
  atoms: LearningAtom[];
  appearances: ConceptAtomAppearance[];
  assets: ResourceAsset[];
}

const unique = (ids: string[]) => [...new Set(ids)];
const filename = (path?: string) => path?.split("/").at(-1) ?? "";
const imagePath = (path?: string) => /\.(?:webp|png|jpe?g|gif)$/i.test(path ?? "") ? path : undefined;

function thumbnail(atom: LearningAtom) {
  return atom.preparedAdaptationDraft?.imageRelPath
    ?? atom.preparedMediaSlices?.find(slice => slice.keyframeRelPath)?.keyframeRelPath
    ?? imagePath(atom.sourceAnchor.localRelPath);
}

function kind(type: string | undefined, text: string): WorksheetKind {
  if (/dictation|听写/i.test(text)) return "dictation";
  if (type === "unit_assessment" || /测试|(?:unit|starters)[ _-]*test/i.test(text)) return "unit_test";
  if (type === "feedback" || /课后反馈/i.test(text)) return "homework_feedback";
  return "worksheet";
}

function markers(text: string) {
  const lesson = /(?:^|[^a-z])L(?:esson)?[ _-]*(\d+)(?:\s*[-–]\s*L?(\d+))?/i.exec(text);
  const topic = /词汇|vocabulary|语法|grammar|story|故事|跨学科|cross[ -]?curricular|文学|literature/i.exec(text);
  const labels: string[] = [];
  if (lesson) labels.push("L" + lesson[1] + (lesson[2] ? "-" + lesson[2] : ""));
  if (topic) {
    const name = topic[0];
    const number = /^[\s(-]*(\d+)/.exec(text.slice(topic.index + name.length))?.[1] ?? "";
    if (/词汇|vocabulary/i.test(name)) labels.push("词汇" + number);
    else if (/语法|grammar/i.test(name)) labels.push("语法" + number);
    else if (/故事|story/i.test(name)) labels.push("Story");
    else labels.push(/文学|literature/i.test(name) ? "文学" : "跨学科");
  }
  return labels;
}

export function mapItem(atom: LearningAtom, links: ConceptAtomAppearance[]): WorksheetItemMapping {
  const { atomId, prompt, sourceAnchor: { pdfPage, printedPage, originalItemNo } } = atom;
  // Some tests encode only a test ID and a composite item number (Part2_Q4).
  const parts = atomId.split(/(?:^|:)[wt]:/).at(1)?.split(":");
  const original = originalItemNo?.trim();
  const explicitSection = parts && parts.length >= 3 ? parts.at(-2) : undefined;
  const composite = explicitSection ? null
    : /^(?:part|section)?(\w+)[_.-]q?(\d+)$/i.exec(original ?? "");
  // Test sections can restart numbering (listen_1, tf_1, e_s2_1).
  const suffix = parts?.at(-1)?.replace(parts[0] + "_", "");
  const encoded = /^(?:[a-z]_s)?([a-z0-9]+)_q?\d+$/i.exec(suffix ?? "");
  const sectionNo = explicitSection ?? composite?.[1] ?? encoded?.[1];
  const itemNo = composite?.[2] ?? (original || parts?.at(-1));
  const key = sectionNo ? sectionNo + "." + itemNo : itemNo ?? atomId;
  return {
    atomId, sectionNo, itemNo, pdfPage, printedPage, prompt,
    itemKey: pdfPage ? `p${pdfPage}#${key}` : key,
    conceptIds: unique(links.map(link => link.conceptId)),
    skillDimensionIds: unique([...(atom.skillDimensionIds ?? []), ...links.flatMap(link => link.targetSkills ?? [])]),
  };
}

export function aggregateWorksheets({ works, atoms, appearances, assets }: WorksheetSource): WorksheetBundle[] {
  const series = new Map(works.map(work => [work.workId, work.seriesId]));
  const files = new Map(assets.map(asset => [asset.assetId, asset]));
  const links = new Map<string, ConceptAtomAppearance[]>();
  const lessons = new Map<string, string>();
  const groups = new Map<string, LearningAtom[]>();
  for (const link of appearances) {
    if (isTeacherOnlyAsset(files.get(link.sourceAnchor.assetId) ?? link.sourceAnchor)) continue;
    const list = links.get(link.atomId) ?? [];
    list.push(link);
    links.set(link.atomId, list);
  }
  for (const atom of atoms) {
    const { workId, atomType, sourceAnchor } = atom;
    const file = files.get(sourceAnchor.assetId);
    if (!series.has(workId) || isTeacherOnlyAsset(file ?? sourceAnchor)) continue;
    if (atomType === "lecture_segment" || atomType === "workbook_walkthrough") {
      for (const label of markers(`${atom.title ?? ""} ${filename(file?.localRelPath ?? sourceAnchor.localRelPath)} ${atom.atomId}`)) {
        const key = workId + ":" + label;
        if (!lessons.has(key)) lessons.set(key, atom.atomId);
      }
    } else if (["paper_or_oral_item", "worksheet", "feedback", "unit_assessment"].includes(atomType)) {
      const id = workId + ":" + sourceAnchor.assetId;
      const group = groups.get(id) ?? [];
      group.push(atom);
      groups.set(id, group);
    }
  }

  const bundles: WorksheetBundle[] = [];
  for (const [worksheetId, group] of groups) {
    const { workId, sourceAnchor: { assetId } } = group[0];
    const doc = group.find(atom => atom.atomType !== "paper_or_oral_item");
    const items = group.filter(atom => atom.atomType === "paper_or_oral_item")
      .map(atom => mapItem(atom, links.get(atom.atomId) ?? []));
    const localRelPath = files.get(assetId)?.localRelPath ?? group.find(a => a.sourceAnchor.localRelPath)?.sourceAnchor.localRelPath;
    if (!items.length && !localRelPath) continue;
    const name = doc?.title?.trim();
    const title = (name && !name.startsWith(workId + "_") ? name : filename(localRelPath) || name || assetId)
      .replace(/(?:\.(?:pdf|docx?|png|jpe?g|webp))+$/i, "");
    const labels = markers(title + " " + filename(localRelPath));
    const evidence = group.flatMap(atom => links.get(atom.atomId) ?? []);
    const lessonAtomId = labels.map(label => lessons.get(workId + ":" + label)).find(Boolean);
    bundles.push({
      worksheetId, workId, seriesId: series.get(workId)!, assetId, title, localRelPath,
      worksheetKind: kind(doc?.atomType, title + " " + (localRelPath ?? "")),
      lessonLabel: labels[0], lessonAtomId,
      thumbnailRelPath: (doc && thumbnail(doc)) ?? group.map(thumbnail).find(Boolean) ?? imagePath(localRelPath),
      items, itemCount: items.length,
      conceptIds: unique(evidence.map(link => link.conceptId)),
      skillDimensionIds: unique([...group.flatMap(atom => atom.skillDimensionIds ?? []), ...evidence.flatMap(link => link.targetSkills ?? [])]),
    });
  }
  return bundles;
}
