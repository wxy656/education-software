import { DEFAULT_PIPELINE_CONCURRENCY, runWeightedPool } from "./task-scheduler.js";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import { promisify } from "node:util";
import type { GraphWork, LearningAtom, PreparedMediaSlice } from "@education-software/contracts/graph-protocol";
import type { WorkProfile } from "@education-software/contracts/pipeline-protocols";
import { cutAudioClip, extractKeyframeWebp, isWebp, MAX_WEBP_BYTES, resolveFfmpegBinary, syntheticMedia, writeMediaAtomically } from "../atoms/media-ffmpeg.js";
import { checkContract } from "../contract.js";
import { outputPath } from "../output-path.js";
import { artifactIdOf, computeDigest, evaluateArtifact, writeArtifact } from "../pipeline/artifacts.js";
import type { PipelineStateDb } from "../pipeline/state-db.js";
import { syncArtifact } from "./step1-pipeline.js";
import { optionalJson, readJson, writeJson } from "./io.js";

export type MediaMode = "real" | "synthetic";
export interface ErrataOverlay {
  works?: Record<string, Partial<Pick<GraphWork, "errata" | "synopsis" | "conflictFlag">>>;
  atoms?: Record<string, Partial<Pick<LearningAtom,
    "conflictFlag" | "conflictNote" | "sourceAnchor" | "preparedAdaptationDraft" | "preparedMediaSlices" | "trustStatus">>>;
}

const run = promisify(execFile);
const digest = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
type Hashes = { sha256: string; keyframeSha256: string };

const renderIllustration = String.raw`
import io
import math
import posixpath
import re
import sys
import unicodedata
import zipfile
from xml.etree import ElementTree as ET
from PIL import Image, ImageOps, UnidentifiedImageError

path, page, query = sys.argv[1:]

def normalize(text):
    return " ".join(re.findall(r"\w+", unicodedata.normalize("NFKC", text).casefold()))

needles = list(filter(None, map(normalize, query.splitlines())))
image = None
if path.lower().endswith(".pdf"):
    import pypdfium2
    with pypdfium2.PdfDocument(path) as pdf:
        index = int(page) - 1 if page else 0
        if not 0 <= index < len(pdf):
            sys.exit(0)
        if not page and len(pdf) > 1:
            import pdfplumber
            phrases = [needle.split() for needle in needles]
            primary = phrases[0] if phrases else []
            primary_text = needles[0] if needles else ""
            primary_words = set(primary)
            primary_pairs = set(zip(primary, primary[1:]))
            query_words = {word for phrase in phrases for word in phrase}
            query_pairs = {pair for phrase in phrases for pair in zip(phrase, phrase[1:])}
            best_score = -1
            with pdfplumber.open(path) as text_pdf:
                for candidate, text_page in enumerate(text_pdf.pages):
                    text = normalize(text_page.extract_text() or "")
                    if not text or re.search(r"\b(blank page|centre number|candidate number|pause 00|repeat from here|marking key|audioscript|answer key)\b", text):
                        continue
                    words = text.split()
                    pairs = set(zip(words, words[1:]))
                    score = len(query_words.intersection(words)) + 2 * len(query_pairs.intersection(pairs))
                    score += 3 * len(primary_words.intersection(words)) + 4 * len(primary_pairs.intersection(pairs))
                    if len(primary_words) >= 3 and primary_text in text:
                        score += 12
                    if score > best_score:
                        index, best_score = candidate, score
        source_page = pdf[index]
        bitmap = source_page.render(scale=min(2, 2200 / max(source_page.get_size())))
        image = bitmap.to_pil().copy()
        bitmap.close()
        source_page.close()
elif path.lower().endswith(".docx"):
    with zipfile.ZipFile(path) as doc:
        names = [name for name in doc.namelist() if name.startswith("word/media/") and not name.endswith("/")]
        matched = []
        ns = {"w": "http://schemas.openxmlformats.org/wordprocessingml/2006/main",
              "a": "http://schemas.openxmlformats.org/drawingml/2006/main"}
        embed = "{http://schemas.openxmlformats.org/officeDocument/2006/relationships}embed"
        if needles and names and "word/_rels/document.xml.rels" in doc.namelist():
            targets = {r.get("Id"): posixpath.normpath(posixpath.join("word", r.get("Target")))
                       for r in ET.fromstring(doc.read("word/_rels/document.xml.rels")) if r.get("Target")}
            document = ET.fromstring(doc.read("word/document.xml"))
            paragraphs = [(normalize("".join(node.text or "" for node in p.findall(".//w:t", ns))),
                           [targets.get(node.get(embed)) for node in p.findall(".//a:blip", ns)])
                          for p in document.findall(".//w:p", ns)]
            for needle in needles:
                for index, (text, own) in enumerate(paragraphs):
                    if needle in text:
                        nearby = own or (paragraphs[index + 1][1] if index + 1 < len(paragraphs) else [])
                        if not nearby and index > 0:
                            nearby = paragraphs[index - 1][1]
                        matched = [name for name in dict.fromkeys(nearby) if name in names]
                        if matched:
                            break
                if matched:
                    break
        images = []
        for name in matched or names:
            try:
                with Image.open(io.BytesIO(doc.read(name))) as embedded:
                    images.append(ImageOps.exif_transpose(embedded).convert("RGBA"))
            except (UnidentifiedImageError, OSError):
                continue
            if not matched and len(images) == 4:
                break
        if len(images) == 1:
            image = images[0]
        elif images:
            cols = math.ceil(math.sqrt(len(images)))
            rows = math.ceil(len(images) / cols)
            tile = min(400, 1600 // max(cols, rows))
            image = Image.new("RGB", (cols * tile, rows * tile), "white")
            for index, embedded in enumerate(images):
                embedded.thumbnail((tile - 8, tile - 8), Image.Resampling.LANCZOS)
                x = index % cols * tile + (tile - embedded.width) // 2
                y = index // cols * tile + (tile - embedded.height) // 2
                image.paste(embedded, (x, y), embedded)
if image is not None:
    if image.mode == "RGBA":
        background = Image.new("RGB", image.size, "white")
        background.paste(image, mask=image.getchannel("A"))
        image = background
    image = image.convert("RGB")
    for size, quality in ((1600, 85), (1400, 72), (1200, 60), (1000, 45), (720, 36)):
        image.thumbnail((size, size), Image.Resampling.LANCZOS)
        buffer = io.BytesIO()
        image.save(buffer, format="WEBP", quality=quality)
        if buffer.tell() <= int(${MAX_WEBP_BYTES}):
            sys.stdout.buffer.write(buffer.getvalue())
            break
`;
const validImage = (bytes: Buffer) => bytes.length <= MAX_WEBP_BYTES && isWebp(bytes);

export async function renderItemIllustration(source: string, page: number | string, query: string) {
  const { stdout } = await run("python3", ["-c", renderIllustration, source, String(page), query],
    { encoding: "buffer", maxBuffer: MAX_WEBP_BYTES });
  return stdout;
}

const nonempty = async (path: string) => stat(path).then(info => info.isFile() && info.size > 0, () => false);

function relativePath(root: string, path: string): string {
  const target = resolve(root, path);
  if (path !== relative(resolve(root), target).split("\\").join("/") || path.startsWith("../") || path === "..") {
    throw new Error(`Invalid relative media path: ${path}`);
  }
  return target;
}

async function hashesOf(audio: string, image: string): Promise<Hashes | undefined> {
  const [a, i] = await Promise.all([readFile(audio), readFile(image)]).catch(error => {
    if (error.code !== "ENOENT") throw error;
    return [undefined, undefined] as const;
  });
  if (!a?.length || !i || !validImage(i)) return;
  return { sha256: digest(a), keyframeSha256: digest(i) };
}

async function audibleClip(ffmpegPath: string, path: string, duration: number): Promise<boolean> {
  const { stdout } = await run(ffmpegPath, [
    "-hide_banner", "-loglevel", "error", "-nostdin", "-i", path, "-f", "s16le", "-ac", "1", "-ar", "16000", "-",
  ], { encoding: "buffer", maxBuffer: 512 * 1024 });
  if (Math.abs(stdout.length / 32 - duration) > 120) return false;
  let signalSamples = 0;
  for (let offset = 0; offset + 1 < stdout.length; offset += 2) {
    if (Math.abs(stdout.readInt16LE(offset)) >= 100) signalSamples++;
  }
  return signalSamples >= 160; // At least 10 ms of decoded signal above approximately -50 dBFS.
}

export async function prepareOfflineMedia(
  profiles: readonly WorkProfile[],
  options: {
    mediaRoot: string; outDir: string; mediaMode?: MediaMode; errataOverlayPath?: string;
    concurrency?: number; readonlyRoots?: readonly string[];
    artifactsDir?: string; stateDb?: PipelineStateDb; force?: boolean; overrideLocked?: boolean;
  },
): Promise<WorkProfile[]> {
  const { mediaRoot, outDir, mediaMode = "real", errataOverlayPath, concurrency = DEFAULT_PIPELINE_CONCURRENCY,
    readonlyRoots = [], artifactsDir, stateDb } = options;
  const protectedInputs = [mediaRoot, ...readonlyRoots];
  outputPath(outDir, protectedInputs);
  const overlay = errataOverlayPath ? readJson<ErrataOverlay>(errataOverlayPath) : undefined;
  const result: WorkProfile[] = structuredClone([...profiles]);
  const saves: Array<() => void> = [];
  const todo = result.filter((profile, index) => {
    if (!artifactsDir) return true;
    const { workId, seriesId } = profile.work;
    const path = join(artifactsDir, "profiles", encodeURIComponent(workId) + ".json");
    const dependencies = { profile: computeDigest(profile) };
    const inputDigest = computeDigest([dependencies, mediaMode, overlay?.works?.[workId],
      profile.atoms.map(atom => overlay?.atoms?.[atom.atomId])]);
    const { status, envelope } = evaluateArtifact<WorkProfile>(path, inputDigest, options);
    if (status === "ready" || status === "locked") {
      syncArtifact(stateDb, path, envelope!);
      result[index] = envelope!.data;
      return false;
    }
    saves.push(() => syncArtifact(stateDb, path, writeArtifact(path, {
      artifactId: artifactIdOf("prep_media", "profiles", workId), stage: "prep_media", artifactType: "profiles",
      seriesKey: seriesId.replace(/^series:/, ""), workId, producerNode: "prep_media", producerVersion: "1",
      inputDigest, dependencies, diagnostics: [], data: profile,
    }, protectedInputs)));
    return true;
  });
  if (artifactsDir && !todo.length) return result;
  const cachePath = outputPath(join(outDir, "prepared-media-cache.json"), protectedInputs);
  const cache = optionalJson<Record<string, Hashes | { imageSha256: string }>>(cachePath) ?? {};
  const needsClips = todo.some(profile => profile.atoms.some(atom => atom.atomType === "golden_audio_clip"));
  const ffmpeg = mediaMode === "real" && needsClips ? resolveFfmpegBinary() : undefined;
  if (needsClips && mediaMode === "real" && !ffmpeg) throw new Error("ffmpeg is required to prepare real clips");
  const pending: Array<{ weight: number; run: () => Promise<void> }> = [];
  const sourceHashes = new Map<string, Promise<string>>();
  const illustrations = new Map<string, Promise<Buffer>>();
  const hashSource = (path: string) => {
    let hash = sourceHashes.get(path);
    if (!hash) {
      hash = readFile(path).then(digest);
      sourceHashes.set(path, hash);
    }
    return hash;
  };

  async function materializeIllustration(atom: LearningAtom, profile: WorkProfile): Promise<string | undefined> {
    const draft = atom.preparedAdaptationDraft!;
    const ref = draft.sourceAnchor;
    const relPath = profile.resourceAssets.find(asset => asset.assetId === ref.assetId)?.localRelPath ?? ref.localRelPath;
    const seriesKey = profile.work.seriesId.replace(/^series:/, "");
    const imageRelPath = `prepared-media/${seriesKey}/${atom.atomId.replace(/[^a-zA-Z0-9_-]+/g, "_")}.webp`;
    const output = outputPath(relativePath(outDir, imageRelPath), protectedInputs);
    let source = "";
    if (mediaMode === "real") {
      if (!relPath || !/\.(?:docx|pdf)$/i.test(relPath)) return;
      source = relativePath(mediaRoot, relPath);
      const companion = source.replace(/\.docx$/i, ".pdf");
      if (companion !== source && await nonempty(companion)) source = companion;
      else if (!await nonempty(source)) return;
    }
    const page = ref.pdfPage ?? "";
    const query = [...new Set([ref.quote, atom.sourceAnchor.quote, draft.prompt, draft.passage]
      .map(text => text?.replace(/\buse the original illustration at the source anchor\.?/gi, "")
        .replace(/\s+/g, " ").trim()).filter(Boolean))].join("\n");
    const key = digest(JSON.stringify(["pu1-illustration-v3", mediaMode, page, query,
      source ? await hashSource(source) : ""]));
    const recorded = cache[key];
    if (recorded && "imageSha256" in recorded && await nonempty(output)) {
      const existing = await readFile(output);
      if (validImage(existing) && digest(existing) === recorded.imageSha256) return imageRelPath;
    }
    let bytes = syntheticMedia.get(".webp")!;
    if (mediaMode === "real") {
      let rendering = illustrations.get(key);
      if (!rendering) {
        rendering = renderItemIllustration(source, page, query);
        illustrations.set(key, rendering);
      }
      bytes = await rendering;
    }
    if (!validImage(bytes)) return;
    await mkdir(dirname(output), { recursive: true });
    await writeMediaAtomically(output, "illustration.webp", path => writeFile(path, bytes));
    cache[key] = { imageSha256: digest(bytes) };
    return imageRelPath;
  }

  async function materialize(
    atom: LearningAtom, profile: WorkProfile, slice: PreparedMediaSlice,
  ): Promise<{ slice: PreparedMediaSlice; status: NonNullable<LearningAtom["mediaStatus"]> }> {
    const start = slice.startMs ?? slice.sourceAnchor.startMs;
    const end = slice.endMs ?? slice.sourceAnchor.endMs;
    const asset = profile.resourceAssets.find(asset => asset.assetId === slice.sourceAnchor.assetId);
    const reset = { ...slice, sha256: undefined, keyframeSha256: undefined };
    if (!asset?.durationMs || start === undefined || end === undefined || start < 0 || end - start < 3000
      || end - start > 8000 || end > asset.durationMs || !slice.keyframeRelPath) {
      return { slice: { ...reset, audioSyncStatus: "unverified" }, status: "unverified" };
    }
    const audio = outputPath(relativePath(outDir, slice.audioRelPath), protectedInputs);
    const image = outputPath(relativePath(outDir, slice.keyframeRelPath), protectedInputs);
    const source = relativePath(mediaRoot, asset.localRelPath);
    const key = digest(JSON.stringify([mediaMode === "synthetic" ? "synthetic-fixtures" : mediaMode, "crop-0.16", slice.audioRelPath, slice.keyframeRelPath,
      asset.assetId, asset.localRelPath, asset.sha256, asset.sizeBytes, start, end]));
    await Promise.all([mkdir(dirname(audio), { recursive: true }), mkdir(dirname(image), { recursive: true })]);
    let hashes = await hashesOf(audio, image);
    const recorded = cache[key];
    if (!hashes || !recorded || !("sha256" in recorded) || recorded.sha256 !== hashes.sha256
      || recorded.keyframeSha256 !== hashes.keyframeSha256) {
      if (ffmpeg) {
        await cutAudioClip({ ffmpegPath: ffmpeg, inputPath: source, outputPath: audio, startMs: start, endMs: end });
        await extractKeyframeWebp({ ffmpegPath: ffmpeg, inputPath: source, outputPath: image,
          timestampMs: Math.floor((start + end) / 2), cropBottomRatio: 0.16 });
        if (!await audibleClip(ffmpeg, audio, end - start)) {
          atom.conflictNote ??= "The extracted source clip did not pass the audio duration and signal check.";
          return { slice: { ...reset, audioSyncStatus: "unverified" }, status: "unverified" };
        }
      } else {
        await writeMediaAtomically(audio, "clip.mp3", async file => writeFile(file, syntheticMedia.get(".mp3")!));
        await writeMediaAtomically(image, "frame.webp", async file => writeFile(file, syntheticMedia.get(".webp")!));
      }
      hashes = await hashesOf(audio, image);
      if (!hashes) return { slice: { ...reset, audioSyncStatus: "unverified" }, status: "missing" };
      cache[key] = hashes;
    }
    // Decodable in-bounds audio verifies the asset. S1 subtitle alignment needs separate editorial evidence.
    const audioSyncStatus = profile.work.seriesId === "series:peppa_s2" ? "aligned" : slice.audioSyncStatus ?? "unverified";
    return { slice: { ...slice, ...hashes, audioSyncStatus }, status: "ready" };
  }

  for (const profile of todo) {
    const workPatch = overlay?.works?.[profile.work.workId];
    if (workPatch) {
      const { errata, ...patch } = workPatch;
      Object.assign(profile.work, patch);
      if (errata) profile.work.errata = [...(profile.work.errata ?? []), ...errata.filter(entry =>
        !profile.work.errata?.some(existing => JSON.stringify(existing) === JSON.stringify(entry)))];
    }
    for (const atom of profile.atoms) {
      const patch = overlay?.atoms?.[atom.atomId];
      if (patch) {
        Object.assign(atom, patch);
        if (patch.conflictFlag === false && !patch.conflictNote) delete atom.conflictNote;
      }
      if (atom.preparedAdaptationDraft) {
        pending.push({ weight: 2, run: async () => {
          const draft = atom.preparedAdaptationDraft!;
          const choices = new Set(draft.options.map(opt => opt.optionId));
          if (!draft.prompt.trim() || choices.size !== draft.options.length || !draft.correctOptionIds.length
            || draft.correctOptionIds.some(id => !choices.has(id))) {
            throw new Error(`Invalid controlled adaptation: ${atom.atomId}`);
          }
          if (draft.audioRelPath && !await nonempty(relativePath(mediaRoot, draft.audioRelPath))) delete draft.audioRelPath;
          const needsIllustration = /\b(?:illustrations?|pictures?|figures?)\b|插图|原图|配图/.test(draft.passage?.toLowerCase() ?? "");
          if (needsIllustration && !draft.imageRelPath) draft.imageRelPath = await materializeIllustration(atom, profile);
          atom.mediaStatus = needsIllustration && !draft.imageRelPath ? "missing" : "ready";
        } });
      }
      if (atom.atomType === "golden_audio_clip") {
        pending.push({ weight: 4, run: async () => {
          const slices = await Promise.all((atom.preparedMediaSlices ?? []).map(slice => materialize(atom, profile, slice)));
          atom.preparedMediaSlices = slices.map(result => result.slice);
          atom.mediaStatus = !slices.length || slices.some(result => result.status === "missing") ? "missing"
            : slices.every(result => result.status === "ready") ? "ready" : "unverified";
        } });
      }
    }
    if (workPatch?.conflictFlag === undefined && profile.atoms.some(atom => overlay?.atoms?.[atom.atomId]?.conflictFlag !== undefined)) {
      profile.work.conflictFlag = profile.atoms.some(atom => atom.conflictFlag) || undefined;
    }
  }
  await runWeightedPool(pending, { concurrency, weight: task => task.weight, worker: task => task.run() });
  if (Object.keys(cache).length) writeJson(cachePath, cache, protectedInputs);
  for (const profile of todo) checkContract("workProfile", profile, profile.work.workId);
  for (const save of saves) save();
  return result;
}
