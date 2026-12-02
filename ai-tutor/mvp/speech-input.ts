import { asRecord } from '@education-software/contracts/primitives';

export function normalizeSpeechInput(value: unknown, text: string) {
  if (value == null) return undefined;
  const input = asRecord(value);
  if (input?.source !== 'live_asr' || input.confirmationStatus !== 'learner_confirmed' ||
      typeof input.originalText !== 'string' || !input.originalText.trim() || input.originalText.length > 4000) {
    throw Object.assign(new Error('语音候选必须保留原始转写并由学习者确认后才能发送'), { statusCode: 400 });
  }
  return {
    source: 'live_asr',
    providerMode: typeof input.providerMode === 'string' ? input.providerMode.slice(0, 100) : 'unknown',
    confirmationStatus: 'learner_confirmed',
    ...(typeof input.confirmedAt === 'string' && Number.isFinite(Date.parse(input.confirmedAt))
      ? { confirmedAt: input.confirmedAt } : {}),
    confidence: typeof input.confidence === 'number' && input.confidence >= 0 && input.confidence <= 1 ? input.confidence : null,
    confirmationReasons: Array.isArray(input.confirmationReasons)
      ? input.confirmationReasons.filter(reason => ['low_confidence', 'confidence_unavailable', 'critical_number_uncertain'].includes(reason)) : [],
    originalText: input.originalText,
    finalText: text,
    corrected: input.originalText !== text,
    eligibleForHighWeightEvidence: false,
    evidenceEligibilityBlockers: ['asr_quality_gate_incomplete'],
  };
}
