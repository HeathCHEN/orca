import { randomUUID, timingSafeEqual } from 'node:crypto'
import { createStructuredAgentSessionOperationId } from '../../shared/agent-session/lifecycle/operations/structured-agent-session-mutation'
import { serviceBotLedger, type ServiceBotRow } from './service-bot-ledger'
import { serviceBotSessions } from './service-bot-sessions'
import {
  SERVICE_BOT_VERSION,
  MAX_SERVICE_BOT_TEXT_BYTES,
  type ServiceBotAdmission,
  type ServiceBotGrant,
  type ServiceBotExecution,
  type ClaimAdmission,
  type ServiceBotBackend,
  TOKEN,
  SHA256,
  START_MS,
  RETENTION_MS,
  digest,
  serviceBotFinishMs,
  isRequestBody,
  isResetBody,
  sameGrant,
  observeResult,
  error,
  acceptance,
  projection
} from './service-bot-protocol'
export {
  SERVICE_BOT_VERSION,
  MAX_SERVICE_BOT_TEXT_BYTES,
  MAX_SERVICE_BOT_IMAGES,
  MAX_SERVICE_BOT_IMAGE_BYTES,
  MAX_SERVICE_BOT_BODY_BYTES,
  type ServiceBotAdmission,
  type ServiceBotGrant,
  type ServiceBotExecution,
  type ServiceBotProgressPhase,
  type ServiceBotProgressActivity,
  type ServiceBotProgress,
  type ServiceBotResult,
  type ServiceBotBackend,
  DEFAULT_SERVICE_BOT_FINISH_MS,
  serviceBotFinishMs
} from './service-bot-protocol'

export function serviceBotRequests(
  path: string,
  grantForService: () => ServiceBotGrant | null,
  backend: ServiceBotBackend,
  now = Date.now,
  turnAdmission?: ServiceBotAdmission,
  /** A request may take the place of its conversation's running turn; false restores busy. */
  steer = true
) {
  const ledger = serviceBotLedger(path)
  const finishMs = serviceBotFinishMs()
  const {
    read,
    settle,
    keptSessions,
    sessionLive,
    listSessions,
    forgetSession,
    deleteNative,
    ensureCapacityAfterCreate
  } = serviceBotSessions(ledger, backend, now)
  let closed = false
  let draining = false
  let resetting = false
  let pending = 0
  const withSlot = async <T>(work: () => Promise<T>): Promise<T> => {
    pending += 1
    try {
      return await work()
    } finally {
      pending -= 1
    }
  }
  function authenticated(authorization: string | undefined): ServiceBotGrant | null {
    const grant = closed ? null : grantForService()
    const token = authorization?.match(TOKEN)?.[1]
    if (!grant || !token || !SHA256.test(grant.tokenSha256)) {
      return null
    }
    return timingSafeEqual(Buffer.from(digest(token), 'hex'), Buffer.from(grant.tokenSha256, 'hex'))
      ? { ...grant }
      : null
  }
  function existing(row: ServiceBotRow | undefined, grant: ServiceBotGrant) {
    if (!row || !sameGrant(grant, row)) {
      return error('unknown')
    }
    return row.expiresAt <= now() ? error('expired') : acceptance(row)
  }
  async function launch(
    row: ServiceBotRow,
    execution: ServiceBotExecution,
    text: string,
    images: readonly string[],
    authorized: () => boolean
  ): Promise<void> {
    // The persisted transition is the only path to a native start. No lookup retries it.
    if (
      !(await ledger.execute<boolean>({
        kind: 'advance',
        key: row.requestId,
        from: 'claimed',
        to: 'starting'
      }))
    ) {
      return
    }
    if (!authorized()) {
      await settle(row.requestId, 'refused', true)
      return
    }
    let sent: 'dispatched' | 'unknown' = 'unknown'
    try {
      if ((await backend.start(execution, text, images, authorized)) === 'not_started') {
        await settle(row.requestId, 'refused', true)
        return
      }
      sent = 'dispatched'
    } catch {
      // A lost native outcome still owns the single execution slot until observed settled.
    }
    await ledger.execute<boolean>({
      kind: 'advance',
      key: row.requestId,
      from: 'starting',
      to: sent
    })
  }

  async function readResult(
    authorization: string | undefined,
    requestId: string,
    reconcile = false
  ) {
    const grant = authenticated(authorization)
    if (!grant) {
      return error('forbidden')
    }
    let row = await read(requestId)
    const authorized = () => sameGrant(authenticated(authorization), grant)
    if (!authorized()) {
      return error('forbidden')
    }
    if (!row || !sameGrant(grant, row)) {
      return error('unknown')
    }
    if (!reconcile && row.expiresAt <= now()) {
      return error('expired')
    }
    if (!row.locked || row.stage === 'claimed') {
      return projection(row)
    }
    if (row.status === 'pending' && now() >= row.finishBy) {
      row = await settle(requestId, 'timed_out', false, null, await sessionLive(row.sessionId))
      if (!authorized()) {
        return error('forbidden')
      }
    }
    const observed = await observeResult(backend, row)
    if (!authorized()) {
      return error('forbidden')
    }
    if (!reconcile && row.expiresAt <= now()) {
      return error('expired')
    }
    if (row.status === 'pending' && now() >= row.finishBy) {
      row = await settle(requestId, 'timed_out', false, null, await sessionLive(row.sessionId))
      if (!authorized()) {
        return error('forbidden')
      }
    }
    if (!observed) {
      return projection(row)
    }
    if (observed.status === 'pending' || observed.status === 'approval_pending') {
      return projection(
        row,
        row.status === 'pending' ? observed.status : row.status,
        observed.progress
      )
    }
    if (observed.status === 'result_unavailable' && !observed.settled) {
      // A pending send with no trustworthy end continues to consume capacity.
      return projection(row)
    }
    if (observed.status === 'done') {
      const valid =
        observed.text.trim().length > 0 &&
        Buffer.byteLength(observed.text) <= MAX_SERVICE_BOT_TEXT_BYTES
      row = await settle(
        requestId,
        valid ? 'done' : 'result_unavailable',
        true,
        valid ? observed.text : null
      )
    } else {
      row = await settle(requestId, observed.status, true)
    }
    return authorized() ? projection(row) : error('forbidden')
  }

  async function submitWork(authorization: string | undefined, body: unknown) {
    if (draining) {
      return error('unavailable')
    }
    if (resetting) {
      return error('busy')
    }
    const grant = authenticated(authorization)
    if (!grant) {
      return error('forbidden')
    }
    if (!isRequestBody(body)) {
      return error('invalid')
    }
    if (body.botId !== grant.botId || body.sessionKey !== grant.sessionKey) {
      return error('forbidden')
    }
    const { text, clientRequestId } = body
    const images = body.images ?? []
    const payloadDigest = digest(
      JSON.stringify([body.botId, body.sessionKey, text, images.map((image) => digest(image))])
    )
    const requestId = randomUUID()
    const clientMessageId = createStructuredAgentSessionOperationId(randomUUID, now())
    // Resolving the conversation and claiming the request are one guarantee: the claim's own lapse
    // can retire the conversation a moment later, so it re-checks the mapping in the same serialized
    // ledger operation and returns the final session for a bounded retry instead of inserting into
    // a retired one.
    const resolveSession = async () =>
      ledger.execute<{ sessionId: string; existed: boolean; locked: boolean }>({
        kind: 'resolve',
        principal: grant.principal,
        botId: grant.botId,
        sessionKey: body.sessionKey,
        sessionId: randomUUID(),
        timestamp: now(),
        keptSessions: await keptSessions()
      })
    const retireSession = (sessionId: string) =>
      ledger.execute<boolean>({
        kind: 'retire',
        principal: grant.principal,
        botId: grant.botId,
        sessionKey: body.sessionKey,
        sessionId,
        timestamp: now()
      })
    // Lazy fencing: a mapping whose native conversation can no longer accept a turn (for example,
    // one opened by a runtime process this one replaced) is retired before the claim, so the first
    // request after a restart does not wait out the turn budget.
    const resolveAliveSession = async (): Promise<string | null> => {
      let resolved = await resolveSession()
      if (resolved.existed && !resolved.locked && backend.sessionAcceptsTurn) {
        let alive = true
        try {
          alive = await backend.sessionAcceptsTurn(resolved.sessionId)
        } catch {
          // The probe could not tell; the normal timeout still fences a genuinely dead turn.
          alive = true
        }
        if (!alive) {
          await retireSession(resolved.sessionId)
          resolved = await resolveSession()
        }
      }
      if (!resolved.existed && !(await ensureCapacityAfterCreate(grant, resolved.sessionId))) {
        return null
      }
      return resolved.sessionId
    }
    const claimWork = async () => {
      const resolvedSessionId = await resolveAliveSession()
      if (!resolvedSessionId) {
        return { claim: undefined, execution: undefined, authorized: () => false }
      }
      let sessionId = resolvedSessionId
      let execution: ServiceBotExecution | undefined
      let authorized: () => boolean = () => false
      let claim: ClaimAdmission | undefined
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const started = now()
        const startBy = started + START_MS
        execution = {
          botId: grant.botId,
          sessionId,
          clientMessageId,
          fingerprint: backend.fingerprint(sessionId, text, images)
        }
        authorized = () => now() < startBy && sameGrant(authenticated(authorization), grant)
        claim = await ledger.execute<ClaimAdmission>({
          kind: 'claim',
          principal: grant.principal,
          clientRequestId,
          botId: grant.botId,
          sessionKey: body.sessionKey,
          expectedSessionId: sessionId,
          candidateSessionId: randomUUID(),
          timestamp: started,
          keptSessions: await keptSessions(),
          steer,
          inputs: [
            requestId,
            clientRequestId,
            grant.principal,
            grant.botId,
            grant.sessionKey,
            sessionId,
            clientMessageId,
            execution.fingerprint,
            payloadDigest,
            startBy,
            started + finishMs,
            started + RETENTION_MS
          ]
        })
        if (claim.retry) {
          sessionId = claim.sessionId
          continue
        }
        break
      }
      return { claim, execution, authorized }
    }
    // Admission is shared across listeners: counting locked turns and claiming are one serialized
    // step, so a full runtime answers `busy` (429) instead of starting another agent. A slow
    // reconcile of a blocked older turn stays outside that serialized section.
    const runClaim = async () => {
      if (!turnAdmission) {
        return { admitted: true as const, value: await claimWork() }
      }
      return turnAdmission.run(claimWork)
    }
    let claimed = await runClaim()
    for (let recheck = 0; recheck < 3; recheck += 1) {
      if (!claimed.admitted) {
        break
      }
      const { claim } = claimed.value
      if (!claim?.blocked || !sameGrant(authenticated(authorization), grant)) {
        break
      }
      // A client may stop reading after its own deadline. Reconcile the old turn, which may
      // retire its conversation, then claim again in the final session.
      await readResult(authorization, claim.blocked, true)
      if (!sameGrant(authenticated(authorization), grant)) {
        break
      }
      claimed = await runClaim()
    }
    if (!claimed.admitted) {
      return error('busy')
    }
    const { claim: admission, execution, authorized } = claimed.value
    if (!sameGrant(authenticated(authorization), grant)) {
      return error('forbidden')
    }
    if (!admission || admission.retry || !execution) {
      return error('busy')
    }
    const { inserted, row } = admission
    if (inserted && row) {
      void launch(row, execution, text, images, authorized).catch(() => {
        // The stage and deadline remain durable if the ledger stops with the host.
      })
    }
    if (!sameGrant(authenticated(authorization), grant)) {
      return error('forbidden')
    }
    if (!row) {
      return error('busy')
    }
    if (!sameGrant(grant, row)) {
      return error('unknown')
    }
    if (row.digest !== payloadDigest) {
      return error('conflict')
    }
    return existing(row, grant)
  }

  async function recoverWork(authorization: string | undefined, clientRequestId: string) {
    const grant = authenticated(authorization)
    if (!grant) {
      return error('forbidden')
    }
    const row = await ledger.execute<ServiceBotRow | undefined>({
      kind: 'client',
      principal: grant.principal,
      key: clientRequestId,
      timestamp: now(),
      keptSessions: await keptSessions()
    })
    return sameGrant(authenticated(authorization), grant)
      ? existing(row, grant)
      : error('forbidden')
  }

  async function resetWork(authorization: string | undefined, body: unknown) {
    if (draining) {
      return error('unavailable')
    }
    const grant = authenticated(authorization)
    if (!grant) {
      return error('forbidden')
    }
    if (!isResetBody(body)) {
      return error('invalid')
    }
    if (body.botId !== grant.botId) {
      return error('forbidden')
    }
    resetting = true
    try {
      const resolved = await ledger.execute<{
        sessionId: string
        existed: boolean
        locked: boolean
      }>({
        kind: 'resolve',
        principal: grant.principal,
        botId: grant.botId,
        sessionKey: grant.sessionKey,
        sessionId: randomUUID(),
        timestamp: now(),
        keptSessions: await keptSessions()
      })
      if (resolved.locked) {
        return error('conflict')
      }
      // Reset itself does not create the next session; the next message will. Keep at most four
      // so that creation still lands within the five-session cap.
      const sessions = await listSessions(grant)
      let remaining = Math.max(0, sessions.length - 4)
      let currentDeleted = false
      const ordered = [
        ...sessions.filter((session) => session.sessionId !== resolved.sessionId),
        ...sessions.filter((session) => session.sessionId === resolved.sessionId)
      ]
      let pruned = 0
      for (const session of ordered) {
        if (remaining === 0) {
          break
        }
        const outcome = await deleteNative(session.sessionId)
        if (outcome !== 'deleted' && outcome !== 'not-found') {
          // Abort without touching the current mapping; only older sessions already deleted
          // stay deleted (a legacy over-cap case, never the steady one).
          return error('conflict')
        }
        await forgetSession(grant, session.sessionId)
        if (session.sessionId === resolved.sessionId) {
          currentDeleted = true
        }
        remaining -= 1
        pruned += 1
      }
      if (resolved.existed && !currentDeleted) {
        const retired = await ledger.execute<boolean>({
          kind: 'retire',
          principal: grant.principal,
          botId: grant.botId,
          sessionKey: grant.sessionKey,
          sessionId: resolved.sessionId,
          timestamp: now()
        })
        if (!retired) {
          return error('conflict')
        }
      }
      return { version: SERVICE_BOT_VERSION, status: 'reset' as const, pruned }
    } finally {
      resetting = false
    }
  }

  return {
    ready: async () =>
      ledger.execute<boolean>({
        kind: 'ready',
        timestamp: now(),
        keptSessions: await keptSessions()
      }),
    lockedCount: async () =>
      ledger.execute<number>({
        kind: 'locked',
        timestamp: now(),
        keptSessions: await keptSessions()
      }),
    /** Refuse new work, then wait a bounded time for admitted reads/starts to finish. */
    async drain(timeoutMs = 5_000): Promise<boolean> {
      draining = true
      const deadline = Date.now() + timeoutMs
      while (pending > 0 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 25))
      }
      return pending === 0
    },
    async close() {
      closed = true
      await ledger.close()
    },
    submit: (authorization: string | undefined, body: unknown) =>
      withSlot(() => submitWork(authorization, body)),
    reset: (authorization: string | undefined, body: unknown) =>
      withSlot(() => resetWork(authorization, body)),
    recover: (authorization: string | undefined, clientRequestId: string) =>
      withSlot(() => recoverWork(authorization, clientRequestId)),
    result: (authorization: string | undefined, requestId: string) =>
      withSlot(() => readResult(authorization, requestId))
  }
}
