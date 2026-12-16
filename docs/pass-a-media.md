# Pass A media pipeline

| Input or task | Processing |
| --- | --- |
| Known book text and original narration | Align once inside `extract-readers` with local faster-whisper (`small.en`, CPU int8) and monotonic word-to-sentence dynamic programming. No API calls. |
| Text without narration | Use remote Doubao Seed-TTS or OpenAI TTS and measure each synthesized segment directly. |
| Uncaptioned, open-ended speech | Prefer the configured remote ASR service. Use local faster-whisper only when no remote service is configured. |
| Translation, contextual word and phrase glosses, digitization | Use the configured LLM or Vision API. |

Real-media `run-all` packs the graph, extracts graded and chapter books into `reader-packs`, enriches them when an LLM is configured, digitizes available textbook and assessment material in the packed graph, then fills `video-cache`. Synthetic builds skip these steps.

Run individual stages with `npm --workspace=tools/content-pipeline run graph-cli --` followed by one of these commands. Use the same output and cache directories for repeat runs.

```sh
extract-readers --graph-db "$OUT/knowledge-graph.sqlite" --media-root "$MEDIA" --out-dir "$OUT/reader-packs" --prepared-dir "$PREP" --cache-dir "$OUT/.cache" --series raz_f,flyguy
enrich-readers --reader-packs "$OUT/reader-packs" --cache-dir "$OUT/.cache" --llm-base-url "$URL" --llm-model "$MODEL"
digitize-v23 --graph-db "$OUT/knowledge-graph.sqlite" --media-root "$MEDIA" --out-dir "$OUT" --llm-cache-dir "$OUT/llm-cache"
prepare-videos --graph-db "$OUT/knowledge-graph.sqlite" --media-root "$MEDIA" --out-dir "$OUT/video-cache" --concurrency 2
```

Install Pillow and pypdfium2 for rendering. Install faster-whisper and cache the model locally before extraction. The pipeline never downloads weights. It reuses fingerprinted transcripts in `whisper-words` and falls back to silence and word counts when transcription is unavailable. Use `--align-mode silence` to skip Whisper explicitly.

Cover page 0 precedes story pages 1 through N. Fly Guy uses prepared `05-flyguy/books/<workId>.json` page text and speech bubbles, falling back to chapter passages. Filter extraction with `--work-ids` or `--series` to retain other index entries. Re-extraction retains matching translations and page glosses. Use `--force` on enrichment or video preparation to refresh cached output.
