const PROTOCOL_VERSION = '1.0.0';
const ALLOWED_ORIGINS = new Set([
  'http://127.0.0.1:4173',
  'http://localhost:4173',
]);

function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function validInvokeMessage(message) {
  return isRecord(message)
    && message.protocolVersion === PROTOCOL_VERSION
    && message.kind === 'model.invoke'
    && typeof message.requestId === 'string'
    && message.requestId.length > 0
    && isRecord(message.request)
    && message.request.taskType === 'in_session_question'
    && Array.isArray(message.request.instructions)
    && Array.isArray(message.request.requiredCapabilities)
    && message.request.outputMode === 'text'
    && Array.isArray(message.request.context)
    && Array.isArray(message.request.inputRefs)
    && Array.isArray(message.request.tools);
}

chrome.runtime.onMessageExternal.addListener((message, sender, sendResponse) => {
  let origin;
  try {
    origin = new URL(sender.url).origin;
  } catch {
    return false;
  }
  if (!ALLOWED_ORIGINS.has(origin) || !validInvokeMessage(message)) return false;

  sendResponse({
    protocolVersion: PROTOCOL_VERSION,
    kind: 'model.result',
    requestId: message.requestId,
    result: {
      ok: true,
      output: {
        content: 'Controlled Extension Bridge received the structured request.',
        actionProposals: [],
        candidateEvidence: [],
      },
    },
  });
  return false;
});
