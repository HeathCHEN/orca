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
  CREATE UNIQUE INDEX IF NOT EXISTS service_bot_one_locked ON service_bot_requests(locked)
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
const lockedRequest = db.prepare('SELECT requestId FROM service_bot_requests WHERE locked = 1')
const expiredLockedRows = db.prepare(\`
  SELECT principal, botId, sessionKey, sessionId FROM service_bot_requests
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
const lapse = (timestamp) => {
  // An expired execution whose native outcome is unproven must not hand its conversation to
  // the next request: retire the mapping first, so a late turn cannot join a newer one.
  for (const row of expiredLockedRows.all(timestamp)) {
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
  ready: () => true,
  claim: ({ inputs, principal, clientRequestId, botId, sessionKey, expectedSessionId, candidateSessionId, timestamp }) => {
    forget.run(timestamp)
    lapseUnstarted.run(timestamp)
    // A lapse in this same serialized operation may retire the conversation the caller resolved.
    lapse(timestamp)
    claimConversation.run(principal, botId, sessionKey, candidateSessionId, timestamp)
    const finalSessionId = conversationByKey.get(principal, botId, sessionKey).sessionId
    if (finalSessionId !== expectedSessionId) {
      // Never insert a row that would run in a session the lapse just retired.
      return { inserted: false, sessionId: finalSessionId, retry: true }
    }
    const inserted = claim.run(...inputs).changes === 1
    const row = byClient.get(principal, clientRequestId)
    return {
      inserted,
      sessionId: finalSessionId,
      row,
      blocked: row ? undefined : lockedRequest.get()?.requestId
    }
  },
  client: ({ principal, key, timestamp }) => {
    forget.run(timestamp)
    lapseUnstarted.run(timestamp)
    lapse(timestamp)
    return byClient.get(principal, key)
  },
  request: ({ key, timestamp }) => {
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
  retire: ({ principal, botId, sessionKey, sessionId, timestamp }) => {
    forget.run(timestamp)
    lapse(timestamp)
    retireConversation.run(principal, botId, sessionKey, sessionId)
    return true
  },
  resolve: ({ principal, botId, sessionKey, sessionId, timestamp }) => {
    forget.run(timestamp)
    lapseUnstarted.run(timestamp)
    lapse(timestamp)
    claimConversation.run(principal, botId, sessionKey, sessionId, timestamp)
    return conversationByKey.get(principal, botId, sessionKey).sessionId
  },
  advance: ({ key, from, to }) => advance.run(to, key, from).changes === 1,
  settle: ({ key, status, text, unlock, timestamp }) => {
    settle.run(timestamp, text, timestamp, status, unlock ? 1 : 0, key)
    const row = byRequest.get(key)
    // A timed-out execution has no trustworthy native end: fence the conversation now so no
    // later request can be placed behind a turn that may still run.
    if (row && row.status === 'timed_out') {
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
