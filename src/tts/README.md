# Text-to-speech runtime

This module separates TTS providers from deterministic playback control.
Providers synthesize temporary audio references; an injected playback adapter
plays and releases them. Neither boundary controls the tutor state machine,
persists speech, or changes learning evidence.

The runtime publishes the text before synthesis begins, cancels an older run
when a new one starts, ignores late results, and tries providers in configured
order. If every provider or player fails, the successful terminal outcome is
`text_only`, so speech can never block an already available tutor response.
