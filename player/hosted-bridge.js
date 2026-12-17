// The hosted player's events, written to the LMS (docs/lms-integration.md,
// "Hosted package"). The hosted player sits in a frame from another origin
// and cannot reach the LMS's SCORM API, so it posts what the learner is doing
// to the launch page, and this maps each event to SCORM 1.2 through a session
// from scorm.js.
//
//   started    nothing to write: the launch page marked the attempt
//              incomplete when it initialized the LMS
//   progress   where the learner is (cmi.core.lesson_location), committed at
//              most every few seconds
//   completed  the outcome, once: score when there is one, then passed,
//              failed or completed, then LMSFinish
//
// The verdict is the platform's own (it marks the module on its server); this
// page only carries it. No DOM, so `node --test` can hold it to the mapping.

export const EMBED_MESSAGE_TYPE = 'ronunest-embed';

/** Is this a message from the hosted player, in a version this page understands? */
export function isEmbedMessage(data) {
  return Boolean(data) && typeof data === 'object' && data.type === EMBED_MESSAGE_TYPE && data.version === 1 && typeof data.event === 'string';
}

/**
 * Write one event to the LMS. Returns what was done: 'progress', 'finished',
 * or null when the event writes nothing (or there is no LMS).
 */
export function bridgeEmbedEvent(session, message) {
  if (!session?.initialized || session.finished || !isEmbedMessage(message)) return null;
  if (message.event === 'progress') {
    const index = Number(message.nodeIndex);
    if (!Number.isInteger(index) || index < 0) return null;
    session.progress({ nodeId: String(index) });
    return 'progress';
  }
  if (message.event === 'completed') {
    const passed = message.passed === true ? true : message.passed === false ? false : null;
    const score = typeof message.score === 'number' && Number.isFinite(message.score) ? message.score : null;
    session.finish({ passed, score });
    return 'finished';
  }
  return null;
}
