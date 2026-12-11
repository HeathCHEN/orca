// Constant source, as for the journal checkpoint worker. Only the worker opens SQLite.
export const serviceBotLedgerSource = `
const { parentPort, workerData } = require('node:worker_threads')
const { DatabaseSync } = require('node:sqlite')
const db = new DatabaseSync(workerData.path)
db.exec(\`
  PRAGMA busy_timeout = 1000;
  PRAGMA synchronous = FULL;
  PRAGMA secure_delete = ON;
  CREATE TABLE IF NOT EXISTS service_bot_requests (
    requestId TEXT PRIMARY KEY, clientRequestId TEXT NOT NULL,
    principal TEXT NOT NULL, botId TEXT NOT NULL, sessionKey TEXT NOT NULL,
    sessionId TEXT NOT NULL, clientMessageId TEXT NOT NULL UNIQUE,
    fingerprint TEXT NOT NULL, digest TEXT NOT NULL,
    startBy INTEGER NOT NULL, finishBy INTEGER NOT NULL, expiresAt INTEGER NOT NULL,
    stage TEXT NOT NULL, status TEXT NOT NULL, locked INTEGER NOT NULL, text TEXT,
    UNIQUE (principal, clientRequestId)
  ) STRICT;
  DROP INDEX IF EXISTS service_bot_one_locked;
  CREATE INDEX IF NOT EXISTS service_bot_locked ON service_bot_requests(locked)
    WHERE locked = 1;
  CREATE INDEX IF NOT EXISTS service_bot_expiry ON service_bot_requests(expiresAt)
    WHERE text IS NOT NULL;
  CREATE TABLE IF NOT EXISTS service_bot_conversations (
    principal TEXT NOT NULL, botId TEXT NOT NULL, sessionKey TEXT NOT NULL,
    sessionId TEXT NOT NULL, createdAt INTEGER NOT NULL,
    PRIMARY KEY (principal, botId, sessionKey)
  ) STRICT;
\`)
const claim = db.prepare(\`
  INSERT INTO service_bot_requests
    (requestId, clientRequestId, principal, botId, sessionKey, sessionId, clientMessageId,
     fingerprint, digest, startBy, finishBy, expiresAt, stage, status, locked)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'claimed', 'pending', 1)
    ON CONFLICT DO NOTHING
\`)
const byClient = db.prepare('SELECT * FROM service_bot_requests WHERE principal = ? AND clientRequestId = ?')
const byRequest = db.prepare('SELECT * FROM service_bot_requests WHERE requestId = ?')
const conversationByKey = db.prepare(
  'SELECT sessionId FROM service_bot_conversations WHERE principal = ? AND botId = ? AND sessionKey = ?'
)
const claimConversation = db.prepare(
  'INSERT INTO service_bot_conversations (principal, botId, sessionKey, sessionId, createdAt) VALUES (?, ?, ?, ?, ?) ON CONFLICT DO NOTHING'
)
// Admission counts conversations, not requests: a steer joins one conversation's turn instead
// of starting another agent, so two requests in that conversation are still one running turn.
const lockedCount = db.prepare('SELECT COUNT(DISTINCT sessionId) AS count FROM service_bot_requests WHERE locked = 1')
const lockedSession = db.prepare(
  'SELECT requestId FROM service_bot_requests WHERE locked = 1 AND principal = ? AND botId = ? AND sessionKey = ? AND sessionId = ?'
)
const otherLockedSession = db.prepare(
  'SELECT requestId FROM service_bot_requests WHERE locked = 1 AND sessionId = ? AND requestId <> ?'
)
const otherLiveLocked = db.prepare(
  'SELECT requestId FROM service_bot_requests WHERE locked = 1 AND sessionId = ? AND requestId <> ? AND finishBy > ?'
)
const expiredLockedRows = db.prepare(\`
  SELECT requestId, principal, botId, sessionKey, sessionId FROM service_bot_requests
    WHERE locked = 1 AND finishBy <= ?
\`)
const retireConversation = db.prepare(\`
  DELETE FROM service_bot_conversations
    WHERE principal = ? AND botId = ? AND sessionKey = ? AND sessionId = ?
\`)
const lapseUnstarted = db.prepare(\`
  UPDATE service_bot_requests SET locked = 0, status = 'timed_out'
    WHERE locked = 1 AND stage = 'claimed' AND startBy <= ?
\`)
const lapseExpired = db.prepare(\`
  UPDATE service_bot_requests SET locked = 0, status = 'timed_out'
    WHERE locked = 1 AND finishBy <= ?
\`)
const lapse = (timestamp, keptSessions) => {
  // An expired execution whose native outcome is unproven must not hand its conversation to
  // the next request: retire the mapping first, so a late turn cannot join a newer one. A writer
  // the terminal host kept alive is the exception: it is still running its turn, so its mapping
  // stays and the next request queues in the same conversation instead of starting a second agent.
  // An unknown kept set (the host is not ready yet) is treated like "may be kept" and only
  // unlocks the expired rows: retiring then could delete a live writer's mapping.
  const kept =
    keptSessions !== undefined && keptSessions !== null ? new Set(keptSessions) : null
  for (const row of expiredLockedRows.all(timestamp)) {
    if (!kept || kept.has(row.sessionId)) continue
    // A newer request steering into this conversation still owns it: its live turn keeps the mapping.
    if (otherLiveLocked.get(row.sessionId, row.requestId, timestamp)) continue
    retireConversation.run(row.principal, row.botId, row.sessionKey, row.sessionId)
  }
  lapseExpired.run(timestamp)
}
const advance = db.prepare(\`
  UPDATE service_bot_requests SET stage = ? WHERE requestId = ? AND stage = ? AND locked = 1
\`)
const settle = db.prepare(\`
  UPDATE service_bot_requests SET
    text = CASE WHEN status = 'pending' AND finishBy > ? THEN ? ELSE text END,
    status = CASE WHEN status = 'pending' THEN
      CASE WHEN finishBy <= ? THEN 'timed_out' ELSE ? END ELSE status END,
    locked = CASE WHEN ? = 1 THEN 0 ELSE locked END
  WHERE requestId = ?
\`)
const forget = db.prepare('UPDATE service_bot_requests SET text = NULL WHERE expiresAt <= ? AND text IS NOT NULL')
const operations = {
  ready: ({ timestamp, keptSessions }) => {
    forget.run(timestamp)
    lapseUnstarted.run(timestamp)
    lapse(timestamp, keptSessions)
    return true
  },
  locked: ({ timestamp, keptSessions }) => {
    forget.run(timestamp)
    lapseUnstarted.run(timestamp)
    lapse(timestamp, keptSessions)
    return lockedCount.get().count
  },
  claim: ({ inputs, principal, clientRequestId, botId, sessionKey, expectedSessionId, candidateSessionId, timestamp, keptSessions, steer }) => {
    forget.run(timestamp)
    lapseUnstarted.run(timestamp)
    // A lapse in this same serialized operation may retire the conversation the caller resolved.
    lapse(timestamp, keptSessions)
    claimConversation.run(principal, botId, sessionKey, candidateSessionId, timestamp)
    const finalSessionId = conversationByKey.get(principal, botId, sessionKey).sessionId
    if (finalSessionId !== expectedSessionId) {
      // Never insert a row that would run in a session the lapse just retired.
      return { inserted: false, sessionId: finalSessionId, retry: true }
    }
    const existing = byClient.get(principal, clientRequestId)
    if (!existing && steer === false) {
      // Steering off keeps the old rule: a request already running in this conversation answers busy.
      const locked = lockedSession.get(principal, botId, sessionKey, finalSessionId)
      if (locked) {
        return { inserted: false, sessionId: finalSessionId, blocked: locked.requestId }
      }
    }
    const inserted = existing ? false : claim.run(...inputs).changes === 1
    const row = byClient.get(principal, clientRequestId)
    return {
      inserted,
      sessionId: finalSessionId,
      row,
      blocked:
        row || steer !== false
          ? undefined
          : lockedSession.get(principal, botId, sessionKey, finalSessionId)?.requestId
    }
  },
  client: ({ principal, key, timestamp, keptSessions }) => {
    forget.run(timestamp)
    lapseUnstarted.run(timestamp)
    lapse(timestamp, keptSessions)
    return byClient.get(principal, key)
  },
  request: ({ key, timestamp, keptSessions }) => {
    forget.run(timestamp)
    lapseUnstarted.run(timestamp)
    lapse(timestamp, keptSessions)
    return byRequest.get(key)
  },
  lapse: ({ timestamp, keptSessions }) => {
    forget.run(timestamp)
    lapseUnstarted.run(timestamp)
    lapse(timestamp, keptSessions)
    return true
  },
  retire: ({ principal, botId, sessionKey, sessionId, timestamp }) => {
    forget.run(timestamp)
    lapse(timestamp)
    // A conversation a live request still owns is never retired out from under it.
    if (lockedSession.get(principal, botId, sessionKey, sessionId)) return false
    retireConversation.run(principal, botId, sessionKey, sessionId)
    return true
  },
  resolve: ({ principal, botId, sessionKey, sessionId, timestamp, keptSessions }) => {
    forget.run(timestamp)
    lapseUnstarted.run(timestamp)
    lapse(timestamp, keptSessions)
    const existed = conversationByKey.get(principal, botId, sessionKey) !== undefined
    claimConversation.run(principal, botId, sessionKey, sessionId, timestamp)
    const finalSessionId = conversationByKey.get(principal, botId, sessionKey).sessionId
    return {
      sessionId: finalSessionId,
      existed,
      locked: lockedSession.get(principal, botId, sessionKey, finalSessionId) !== undefined
    }
  },
  advance: ({ key, from, to }) => advance.run(to, key, from).changes === 1,
  settle: ({ key, status, text, unlock, timestamp, keptSessions }) => {
    settle.run(timestamp, text, timestamp, status, unlock ? 1 : 0, key)
    const row = byRequest.get(key)
    // A timed-out execution has no trustworthy native end: fence the conversation now so no
    // later request can be placed behind a turn that may still run. A kept writer is still
    // running that turn, so its mapping stays and a later request queues in the same session.
    // Unknown (undefined/null) also keeps the mapping.
    if (
      row &&
      row.status === 'timed_out' &&
      keptSessions !== undefined &&
      keptSessions !== null &&
      !keptSessions.includes(row.sessionId) &&
      // Another locked turn still steering in this conversation holds the mapping.
      !otherLockedSession.get(row.sessionId, row.requestId)
    ) {
      retireConversation.run(row.principal, row.botId, row.sessionKey, row.sessionId)
    }
    return row
  }
}
parentPort.on('message', ({ id, operation }) => {
  try {
    const apply = operations[operation.kind]
    if (!apply || !Object.hasOwn(operations, operation.kind)) throw new Error('Invalid ledger operation')
    parentPort.postMessage({ id, value: apply(operation) })
  } catch {
    parentPort.postMessage({ id, failed: true })
  }
})
`
