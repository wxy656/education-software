# Live Learner ASR

This module owns the provider-neutral live recognition lifecycle and the
deterministic confirmation gate. Streaming ASR providers may emit interim and
endpoint updates, but they cannot write chat, Learning Evidence, or Learner
Model state.

Every final recognition result remains in `awaiting_confirmation` until the
learner confirms or corrects it. That transition is necessary but not
sufficient for `eligibleForHighWeightEvidence`: the separate real-ASR quality
gate must also be enabled. Neither gate creates or accepts Learning Evidence.

A buffered remote transcription endpoint can implement the provider contract
with `audioChunks: false`, `intermediateResults: false`, and
`endpointDetection: false`. Those capability flags must not claim that a
one-shot upload is a true streaming transport.
