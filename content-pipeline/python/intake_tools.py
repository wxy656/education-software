import json
import re
import subprocess
import sys
import zipfile
from collections import Counter
from pathlib import Path

import pypdfium2 as pdfium
from PIL import Image

from pipeline_kit.contracts import make_asset_id, to_posix_relpath, utc_now_iso
from pipeline_kit.doc_extractor import AssetScanner, DocumentDumper, sha256_file
from pipeline_kit.media_asr import SrtCleaner, parse_srt_ts


KINDS = {**AssetScanner.MEDIA_BY_EXT, ".webm": "video", ".m4v": "video", ".wmv": "video",
         ".flac": "audio", ".aac": "audio", ".opus": "audio", ".gif": "image",
         **dict.fromkeys((".zip", ".rar", ".7z", ".tar", ".gz"), "archive")}


def pdf_info(path):
    with pdfium.PdfDocument(path) as doc:
        count = len(doc)
        indices = range(count) if count <= 30 else [round(i * (count - 1) / 29) for i in range(30)]
        chars = rotation = 0
        layers = set()
        for i in indices:
            page = doc[i]
            rotation = rotation or page.get_rotation()
            text = page.get_textpage().get_text_bounded().strip()
            chars += len(text)
            if text:
                layers.add("text")
            elif any(page.get_objects()):
                layers.add("scanned")
            page.close()
        layer = "mixed" if len(layers) > 1 else next(iter(layers), "empty")
        return dict(pageCount=count, pdfTextLayer=layer, pdfTextChars=chars, rotationDegrees=rotation)


def faststart(path):
    with path.open("rb") as stream:
        while header := stream.read(8):
            size = int.from_bytes(header[:4], "big")
            if header[4:] in (b"moov", b"mdat"):
                return header[4:] == b"moov"
            if size == 1:
                size = int.from_bytes(stream.read(8), "big") - 8
            if size < 8:
                return False
            stream.seek(size - 8, 1)
    return False


def media_info(path, kind):
    probe = subprocess.run(["ffprobe", "-v", "error", "-show_entries",
                            "format=duration:stream=codec_type,codec_name", "-of", "json", str(path)],
                           capture_output=True, text=True)
    if probe.returncode:
        raise ValueError(probe.stderr.strip() or "ffprobe failed")
    data = json.loads(probe.stdout)
    codecs = {s["codec_type"]: s.get("codec_name") for s in data["streams"]}
    if kind not in codecs:
        raise ValueError(f"No {kind} stream")
    info = dict(durationMs=round(float(data["format"]["duration"]) * 1000),
                hasEmbeddedSubtitles="subtitle" in codecs)
    if kind == "video":
        info["videoCompatible"] = codecs["video"] == "h264" and codecs.get("audio") == "aac" and faststart(path)
    return info


def scan(mediaRoot, sourceRoots):
    root = Path(mediaRoot).resolve()
    files = {}
    for source in sourceRoots:
        directory = (root / source).resolve(strict=True)
        directory.relative_to(root)
        for path in directory.rglob("*") if directory.is_dir() else [directory]:
            if path.is_file() and not path.name.startswith("._") and path.name != ".DS_Store":
                files[to_posix_relpath(path, root)] = path.stat().st_size
    sizes = Counter(files.values())
    subtitles = {rel.lower(): rel for rel in files if rel.lower().endswith((".srt", ".vtt", ".ass"))}
    seen = {}
    assets = []
    for rel, size in sorted(files.items()):
        path = root / rel
        kind = KINDS.get(path.suffix.lower(), "other")
        aid = make_asset_id(rel)
        asset = dict(assetId=aid, localRelPath=rel, mediaKind=kind, sizeBytes=size)
        assets.append(asset)
        if kind == "video" and size > 50 * 1024 * 1024 and sizes[size] == 1:
            asset["hashScope"] = "deferred_large_media"
        else:
            digest = sha256_file(path)
            asset.update(sha256=digest, hashScope="full")
            if digest in seen:
                asset["duplicateOfAssetId"] = seen[digest]
            else:
                seen[digest] = aid
        if not size:
            asset["warning"] = "0 bytes"
            continue
        try:
            if kind == "pdf":
                asset.update(pdf_info(path))
            elif kind in ("video", "audio"):
                for ext in (".srt", ".vtt", ".ass"):
                    sibling = subtitles.get(str(Path(rel).with_suffix(ext)).lower())
                    if sibling:
                        asset["siblingSubtitleRelPath"] = sibling
                        break
                asset.update(media_info(path, kind))
            elif path.suffix.lower() == ".docx":
                with zipfile.ZipFile(path) as doc:
                    doc.getinfo("word/document.xml")
            elif kind == "image":
                with Image.open(path) as image:
                    image.verify()
        except (pdfium.PdfiumError, ValueError, KeyError, zipfile.BadZipFile, OSError, SyntaxError) as error:
            asset["warning"] = str(error)
    return dict(schemaVersion="1.0.0", scannedAt=utc_now_iso(), mediaRoot=str(root),
                sourceRoots=sourceRoots, assets=assets)


def probe_pdf(pdfPath, pages=None, maxPages=10, maxCharsPerPage=1200, renderDir=None):
    with pdfium.PdfDocument(pdfPath) as doc:
        outline = []
        for bookmark in doc.get_toc():
            dest = bookmark.get_dest()
            outline.append(dict(title=bookmark.get_title(), pageNumber=dest.get_index() + 1 if dest else None))
            if len(outline) == 40:
                break
        previews = []
        for n in (pages or range(1, len(doc) + 1))[:maxPages]:
            if not 1 <= n <= len(doc):
                raise ValueError(f"Page {n} outside 1..{len(doc)}")
            page = doc[n - 1]
            text = page.get_textpage().get_text_bounded().strip()
            preview = dict(pageNumber=n, text=text[:maxCharsPerPage])
            if renderDir and len(text) < 20:
                path = Path(renderDir) / f"page-{n}.jpg"
                path.parent.mkdir(parents=True, exist_ok=True)
                image = page.render(scale=min(2, 1200 / page.get_width())).to_pil().convert("RGB")
                image.thumbnail((1200, image.height))
                image.save(path, quality=78, optimize=True)
                preview["imagePath"] = str(path)
            previews.append(preview)
            page.close()
        return dict(pageCount=len(doc), outline=outline, pages=previews)


def extract_docx(docxPath):
    return DocumentDumper.dump_docx(Path(docxPath))


def probe_docx(docxPath, maxParagraphs=10):
    doc = extract_docx(docxPath)
    paragraphs = doc["paragraphs"]
    return dict(title=paragraphs[0] if paragraphs else Path(docxPath).stem, paragraphs=paragraphs[:maxParagraphs],
                tableCount=len(doc["tables"]), tableHeaders=[t["rows"][0] for t in doc["tables"][:3]])


def clean_srt(srtPath):
    def timestamp(value):
        return parse_srt_ts("00:" + value if value.count(":") == 1 else value)

    raw = []
    try:
        source = Path(srtPath).read_text(encoding="utf-8-sig")
    except UnicodeDecodeError:
        source = Path(srtPath).read_text(encoding="gb18030")
    for block in re.split(r"\n[ \t]*\n+", source.strip()):
        lines = block.splitlines()
        for i, line in enumerate(lines):
            match = re.match(r"(\S+)\s*-->\s*(\S+)", line)
            if match:
                raw.append(dict(startMs=timestamp(match[1]), endMs=timestamp(match[2]), text=" ".join(lines[i+1:])))
                break
    cues, _ = SrtCleaner.clean_cues(raw)
    text = "\n".join(c["text"] for c in cues)
    return dict(cues=cues, fullText=text, wordCount=len(text.split()))


if __name__ == "__main__":
    command = {"scan": scan, "probe-pdf": probe_pdf, "probe-docx": probe_docx,
               "extract-docx": extract_docx, "clean-srt": clean_srt}[sys.argv[1]]
    json.dump(command(**json.load(sys.stdin)), sys.stdout, ensure_ascii=False)
