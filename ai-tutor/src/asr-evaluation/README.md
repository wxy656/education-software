# ASR evaluation baseline

This module measures speech recognition quality independently of the Speech Runtime and LLM Model Providers. It does not transcribe course or learner audio by itself and does not choose a winning supplier.

## Local dataset

Run `npm run asr:eval -- init` to create a private template below `ASR_EVAL_DATA_DIR`. Keep the completed dataset, audio, human-confirmed reference text, Provider results, and reports outside this repository.

Each sample declares a logical audio reference, a relative private audio path, mode, language, confirmed text, keywords, critical numbers, scenario tags, and an optional human-confirmed time range. Recommended coverage includes `representative_course`, `learner_question`, `learner_answer`, `math_term`, `number`, `short_utterance`, `pause`, `quiet`, `noise`, and `video_echo`.

## Provider input

The evaluator accepts either a versioned imported result set or an external command Provider. Imported results are the simplest common boundary for Whisper medium and Doubao ASR experiments:

```json
{
  "schemaVersion": "1.0.0",
  "datasetId": "local-asr-baseline",
  "providerId": "whisper-local",
  "modelRef": "faster-whisper/medium",
  "results": [
    {
      "sampleId": "course-representative-01",
      "status": "success",
      "text": "识别文本",
      "confidence": 0.82,
      "finalResultLatencyMs": 1300
    }
  ]
}
```

An external command config contains `command` and argument tokens. Tokens may use `{sampleId}`, `{mode}`, `{audioRef}`, `{audioPath}`, `{language}`, and `{keywordsJson}`. The process must print exactly one JSON result object to stdout. It is launched without a shell, and failures are recorded without exposing stderr in reports.

```json
{
  "schemaVersion": "1.0.0",
  "providerId": "whisper-local",
  "modelRef": "faster-whisper/medium",
  "command": "python3",
  "args": ["private-asr-adapters/whisper.py", "--audio", "{audioPath}", "--language", "{language}"],
  "timeoutMs": 120000
}
```

The repository includes `asr-evaluation/providers/whisper-medium.command.example.json` and `scripts/asr-eval-whisper.py` for the existing faster-whisper medium baseline. Copy the config into the private evaluation directory before changing local command or model settings. The adapter reports a missing Python dependency explicitly and never downloads or runs a model during automated tests.

Run an evaluation with:

```text
npm run asr:eval -- run --dataset ../runtime-data/asr-eval/dataset.v1.json --results ../runtime-data/asr-eval/provider-results/whisper-medium.json
npm run asr:eval -- run --dataset ../runtime-data/asr-eval/dataset.v1.json --provider-config ../runtime-data/asr-eval/doubao-command.json
```

Both Providers must use the same dataset. Reports contain character error rate, keyword recall, critical-number accuracy, timestamp deviation, latency, low-confidence error detection, recovery success, and per-sample error locations. They never contain audio paths or Provider stderr.
