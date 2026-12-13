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
  CREATE TABLE IF NOT EXISTS service_bot_sessions (
    principal TEXT NOT NULL, botId TEXT NOT NULL, sessionId TEXT NOT NULL,
    createdAt INTEGER NOT NULL,
    PRIMARY KEY (principal, botId, sessionId)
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
// Every session this listener ever opened stays here until the 5-session cap or an explicit
// delete removes it. The active conversation mapping above is only the current one.
const sessionRows = db.prepare(
  'SELECT sessionId, createdAt FROM service_bot_sessions WHERE principal = ? AND botId = ? ORDER BY createdAt ASC, sessionId ASC'
)
const conversationsForBot = db.prepare(
  'SELECT sessionId, createdAt FROM service_bot_conversations WHERE principal = ? AND botId = ?'
)
const addSession = db.prepare(
  'INSERT INTO service_bot_sessions (principal, botId, sessionId, createdAt) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING'
)
const forgetSessionRow = db.prepare(
  'DELETE FROM service_bot_sessions WHERE principal = ? AND botId = ? AND sessionId = ?'
)
const forgetSessionConversations = db.prepare(
  'DELETE FROM service_bot_conversations WHERE principal = ? AND botId = ? AND sessionId = ?'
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
const lapse = (timestamp) => {
  // Expiring a turn only releases its slot. Whether its conversation mapping is retired is the
  // liveness probe's call in settle/resolve: a live (or unknown) conversation keeps the mapping so
  // the next request steers into it instead of cold-starting a second agent.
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
    lapse(timestamp)
    return true
  },
  locked: ({ timestamp, keptSessions }) => {
    forget.run(timestamp)
    lapseUnstarted.run(timestamp)
    lapse(timestamp)
    return lockedCount.get().count
  },
  claim: ({ inputs, principal, clientRequestId, botId, sessionKey, expectedSessionId, candidateSessionId, timestamp, keptSessions, steer }) => {
    forget.run(timestamp)
    lapseUnstarted.run(timestamp)
    // A lapse in this same serialized operation may release an expired request in this
    // conversation; the mapping itself stays unless the liveness probe proves it is gone.
    lapse(timestamp)
    const conversationInserted = claimConversation.run(principal, botId, sessionKey, candidateSessionId, timestamp).changes === 1
    const finalSessionId = conversationByKey.get(principal, botId, sessionKey).sessionId
    if (conversationInserted || finalSessionId) addSession.run(principal, botId, finalSessionId, timestamp)
    if (finalSessionId !== expectedSessionId) {
      // Never insert a row that would run in a session the caller did not resolve.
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
    lapse(timestamp)
    return byClient.get(principal, key)
  },
  request: ({ key, timestamp, keptSessions }) => {
    forget.run(timestamp)
    lapseUnstarted.run(timestamp)
    lapse(timestamp)
    return byRequest.get(key)
  },
  lapse: ({ timestamp }) => {
    forget.run(timestamp)
    lapseUnstarted.run(timestamp)
    lapse(timestamp)
    return true
  },
  sessions: ({ principal, botId }) => {
    // Mappings created before service_bot_sessions existed are still live native sessions;
    // record them before counting so the cap sees the whole set.
    for (const row of conversationsForBot.all(principal, botId)) {
      addSession.run(principal, botId, row.sessionId, row.createdAt)
    }
    return sessionRows.all(principal, botId)
  },
  forgetSession: ({ principal, botId, sessionId }) => {
    forgetSessionRow.run(principal, botId, sessionId)
    forgetSessionConversations.run(principal, botId, sessionId)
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
    lapse(timestamp)
    const existed = conversationByKey.get(principal, botId, sessionKey) !== undefined
    const inserted = claimConversation.run(principal, botId, sessionKey, sessionId, timestamp).changes === 1
    const finalSessionId = conversationByKey.get(principal, botId, sessionKey).sessionId
    // Backfill the history for mappings written before this table existed, so the five-session
    // cap counts every native conversation this listener still owns.
    addSession.run(principal, botId, finalSessionId, timestamp)
    return {
      sessionId: finalSessionId,
      existed,
      locked: lockedSession.get(principal, botId, sessionKey, finalSessionId) !== undefined
    }
  },
  advance: ({ key, from, to }) => advance.run(to, key, from).changes === 1,
  settle: ({ key, status, text, unlock, timestamp, keptSessions, live }) => {
    settle.run(timestamp, text, timestamp, status, unlock ? 1 : 0, key)
    const row = byRequest.get(key)
    // A timed-out execution retires its conversation only when the liveness probe proved the
    // native conversation is gone (missing / deathEvidence). A live or unknown conversation keeps
    // its mapping, so the next request steers into the still-warm session instead of cold-starting
    // a second agent. A kept writer is the same exception it always was.
    if (
      row &&
      row.status === 'timed_out' &&
      live === false &&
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
