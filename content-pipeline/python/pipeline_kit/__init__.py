"""Decoupled, reusable offline data-preparation & pedagogical extraction toolkit."""
from .codex_runner import ANTI_BLOAT_DIRECTIVE, CodexJob, CodexRunner
from .contracts import ContractValidator, SourceAnchor, make_asset_id, to_posix_relpath, utc_now_iso
from .doc_extractor import AssetScanner, DocumentDumper, PdfGridRenderer, repair_pdf_dropcap_spacing
from .media_asr import AudioExtractor, FasterWhisperTranscriber, SrtCleaner, format_srt_ts, parse_srt_ts
from .pedagogy import PedagogySelector

__all__ = [
    "ANTI_BLOAT_DIRECTIVE",
    "AssetScanner",
    "AudioExtractor",
    "CodexJob",
    "CodexRunner",
    "ContractValidator",
    "DocumentDumper",
    "FasterWhisperTranscriber",
    "PdfGridRenderer",
    "PedagogySelector",
    "SourceAnchor",
    "SrtCleaner",
    "format_srt_ts",
    "make_asset_id",
    "parse_srt_ts",
    "repair_pdf_dropcap_spacing",
    "to_posix_relpath",
    "utc_now_iso",
]
