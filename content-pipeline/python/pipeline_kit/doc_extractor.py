"""Block 3 & 4: Reusable read-only AssetScanner, DOCX/PDF text dumper, drop-cap cleaner & PDF 2x2 grid renderer."""
from __future__ import annotations

import hashlib
import re
import xml.etree.ElementTree as ET
import zipfile
from collections import defaultdict
from pathlib import Path
from typing import Any

import docx
import pdfplumber
import pypdfium2 as pdfium
from PIL import Image, ImageDraw

from .contracts import make_asset_id, to_posix_relpath

SPLIT_WORD_RE = re.compile(r"\b([B-HJ-Z])\s+([a-z]{2,})\b")


def sha256_file(path: Path, chunk_size: int = 4 * 1024 * 1024) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        while chunk := f.read(chunk_size):
            h.update(chunk)
    return h.hexdigest()


def repair_pdf_dropcap_spacing(text: str) -> str:
    """Fix PDF kerning drop-cap splits like 'W hat' -> 'What' while preserving 'I', 'a', 'A'."""
    if not text:
        return text
    return SPLIT_WORD_RE.sub(r"\1\2", text)


class AssetScanner:
    """Reusable read-only scanner with smart size-grouped exact SHA-256 deduplication."""

    MEDIA_BY_EXT = {
        ".mp4": "video", ".mkv": "video", ".mov": "video", ".avi": "video",
        ".mp3": "audio", ".m4a": "audio", ".wav": "audio", ".ogg": "audio",
        ".pdf": "pdf",
        ".docx": "docx", ".doc": "docx",
        ".srt": "subtitle", ".vtt": "subtitle", ".ass": "subtitle",
        ".png": "image", ".jpg": "image", ".jpeg": "image", ".webp": "image",
    }

    def scan(
        self,
        raw_root: Path,
        full_hash_video_threshold_bytes: int = 50 * 1024 * 1024,
        exclude_top_level_files: set[str] | None = None,
    ) -> list[dict[str, Any]]:
        raw_root = raw_root.resolve()
        excluded = exclude_top_level_files or set()
        files: list[Path] = []
        by_size: dict[int, list[Path]] = defaultdict(list)

        for p in sorted(raw_root.rglob("*")):
            if not p.is_file():
                continue
            if p.name.startswith("._") or p.name == ".DS_Store":
                continue
            if p.parent == raw_root and p.name in excluded:
                continue
            files.append(p)
            by_size[p.stat().st_size].append(p)

        seen_hash_canonical: dict[str, str] = {}
        assets: list[dict[str, Any]] = []
        for p in files:
            rel = to_posix_relpath(p, raw_root)
            aid = make_asset_id(rel)
            size = p.stat().st_size
            kind = self.MEDIA_BY_EXT.get(p.suffix.lower(), "other")
            need_hash = (
                kind != "video"
                or size <= full_hash_video_threshold_bytes
                or len(by_size[size]) > 1
            )
            digest = sha256_file(p) if need_hash else None
            dup_of = None
            if digest:
                if digest in seen_hash_canonical:
                    dup_of = seen_hash_canonical[digest]
                else:
                    seen_hash_canonical[digest] = aid

            page_count = None
            if kind == "pdf":
                try:
                    doc = pdfium.PdfDocument(str(p))
                    page_count = len(doc)
                    doc.close()
                except Exception:
                    page_count = None

            assets.append({
                "assetId": aid,
                "sha256": digest,
                "hashScope": "full" if digest else "deferred_large_media",
                "mediaKind": kind,
                "localRelPath": rel,
                "sizeBytes": size,
                "pageCount": page_count,
                "duplicateOfAssetId": dup_of,
                "trustStatus": "inferred",
            })
        return assets


class DocumentDumper:
    """Extracts complete faithful text + tables from DOCX and page-by-page text from PDF."""

    @staticmethod
    def _dump_docx_xml_fallback(path: Path) -> dict[str, Any]:
        """Fallback XML parser for WPS-generated DOCX files with broken NULL relationships."""
        ns = {"w": "http://schemas.openxmlformats.org/wordprocessingml/2006/main"}
        with zipfile.ZipFile(str(path), "r") as zf:
            xml_bytes = zf.read("word/document.xml")
            image_count = sum(1 for n in zf.namelist() if n.startswith("word/media/"))
        root = ET.fromstring(xml_bytes)
        body = root.find("w:body", ns)
        paragraphs: list[str] = []
        tables: list[dict[str, Any]] = []
        if body is not None:
            for child in body:
                tag = child.tag.rsplit("}", 1)[-1]
                if tag == "p":
                    txt = "".join(t.text or "" for t in child.findall(".//w:t", ns)).strip()
                    if txt:
                        paragraphs.append(txt)
                elif tag == "tbl":
                    rows = []
                    for tr in child.findall("w:tr", ns):
                        cells = []
                        for tc in tr.findall("w:tc", ns):
                            ctext = " / ".join(
                                ptxt for p in tc.findall(".//w:p", ns)
                                if (ptxt := "".join(t.text or "" for t in p.findall(".//w:t", ns)).strip())
                            )
                            cells.append(ctext)
                        if any(cells):
                            rows.append(cells)
                    if rows:
                        tables.append({"tableIndex": len(tables) + 1, "rows": rows})
        return {
            "kind": "docx",
            "parserFallback": "zip_xml_wps_repair",
            "paragraphs": paragraphs,
            "tables": tables,
            "embeddedImageCount": image_count,
        }

    @staticmethod
    def dump_docx(path: Path) -> dict[str, Any]:
        try:
            doc = docx.Document(str(path))
            paragraphs = [p.text.strip() for p in doc.paragraphs if p.text and p.text.strip()]
            tables = []
            for t_idx, table in enumerate(doc.tables, start=1):
                rows = []
                for row in table.rows:
                    cells = [c.text.strip().replace("\n", " / ") for c in row.cells]
                    if any(cells):
                        rows.append(cells)
                if rows:
                    tables.append({"tableIndex": t_idx, "rows": rows})
            image_count = sum(1 for rel in doc.part.rels.values() if "image" in rel.reltype)
            return {
                "kind": "docx",
                "paragraphs": paragraphs,
                "tables": tables,
                "embeddedImageCount": image_count,
            }
        except KeyError:
            return DocumentDumper._dump_docx_xml_fallback(path)

    @staticmethod
    def dump_pdf_text(path: Path, clean_dropcap: bool = True) -> dict[str, Any]:
        pages = []
        total_chars = 0
        with pdfplumber.open(str(path)) as pdf:
            for idx, page in enumerate(pdf.pages, start=1):
                txt = page.extract_text() or ""
                if clean_dropcap:
                    txt = repair_pdf_dropcap_spacing(txt)
                total_chars += len(txt.strip())
                pages.append({
                    "pdfPage": idx,
                    "width": round(float(page.width), 1),
                    "height": round(float(page.height), 1),
                    "charCount": len(txt.strip()),
                    "text": txt,
                })
        return {
            "kind": "pdf",
            "pageCount": len(pages),
            "totalChars": total_chars,
            "pages": pages,
        }


class PdfGridRenderer:
    """Renders PDF pages into labeled PNGs or 2x2 contact grids ready for multimodal Codex vision OCR."""

    @staticmethod
    def render_pages(pdf_path: Path, out_dir: Path, scale: float = 1.6, pages: list[int] | None = None) -> list[Path]:
        out_dir.mkdir(parents=True, exist_ok=True)
        doc = pdfium.PdfDocument(str(pdf_path))
        rendered: list[Path] = []
        try:
            page_indices = [p - 1 for p in pages] if pages else list(range(len(doc)))
            for idx in page_indices:
                if idx < 0 or idx >= len(doc):
                    continue
                img = doc[idx].render(scale=scale).to_pil()
                out_file = out_dir / f"p{idx + 1:02d}.png"
                img.save(out_file)
                rendered.append(out_file)
        finally:
            doc.close()
        return rendered

    @staticmethod
    def render_2x2_grids(pdf_path: Path, out_dir: Path, tile_w: int = 860, tile_h: int = 1060) -> list[Path]:
        out_dir.mkdir(parents=True, exist_ok=True)
        doc = pdfium.PdfDocument(str(pdf_path))
        grids: list[Path] = []
        try:
            n = len(doc)
            for start in range(0, n, 4):
                canvas = Image.new("RGB", (tile_w * 2 + 30, tile_h * 2 + 50), "white")
                draw = ImageDraw.Draw(canvas)
                for slot in range(4):
                    idx = start + slot
                    if idx >= n:
                        break
                    pil = doc[idx].render(scale=1.5).to_pil().convert("RGB")
                    pil.thumbnail((tile_w, tile_h - 24))
                    col, row = slot % 2, slot // 2
                    x = 10 + col * (tile_w + 10)
                    y = 25 + row * (tile_h + 15)
                    draw.text((x + 6, y - 18), f"p{idx + 1:02d}", fill="black")
                    canvas.paste(pil, (x, y))
                grid_path = out_dir / f"grid_{start // 4 + 1:02d}.png"
                canvas.save(grid_path)
                grids.append(grid_path)
        finally:
            doc.close()
        return grids
