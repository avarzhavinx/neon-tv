const DECODE_ERROR = /decod(?:e|ing|er)|invalid data found when processing input|corrupt(?:ed)? (?:frame|(?:input )?packet)|incomplete(?:\s+(?:ac-?3\s+)?)frame|header missing|ac-tex damaged|illegal dc vlc/i;

export function classifyIntegrityResult(result, { tailSeconds = 5 } = {}) {
  if (result.status !== 'damaged') return result;

  const { atSeconds, durationSeconds, error = '' } = result;
  const remaining = durationSeconds - atSeconds;
  const isKnownTailDecodeError = DECODE_ERROR.test(error)
    && Number.isFinite(atSeconds)
    && atSeconds >= 0
    && Number.isFinite(durationSeconds)
    && durationSeconds > 0
    && remaining >= 0
    && remaining <= tailSeconds;

  return isKnownTailDecodeError
    ? { ...result, status: 'warning' }
    : result;
}
