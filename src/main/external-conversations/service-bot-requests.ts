import { createHash, randomUUID, timingSafeEqual } from 'node:crypto'
import { createStructuredAgentSessionOperationId } from '../../shared/agent-session/lifecycle/operations/structured-agent-session-mutation'
import type { ConnectorActivityKind } from '../../shared/connectors/connector-turn-activity-line'
import { detectImageFileSignature } from '../../shared/file-content/image-file-signature'
import { serviceBotLedger, type ServiceBotRow } from './service-bot-ledger'

export const SERVICE_BOT_VERSION = 1
export const MAX_SERVICE_BOT_TEXT_BYTES = 16 * 1024
/** One request may carry a few images; each is base64 in JSON, so the body budget covers them. */
export const MAX_SERVICE_BOT_IMAGES = 4
export const MAX_SERVICE_BOT_IMAGE_BYTES = 8 * 1024 * 1024
export const MAX_SERVICE_BOT_BODY_BYTES =
  MAX_SERVICE_BOT_TEXT_BYTES * 6 + Math.ceil((MAX_SERVICE_BOT_IMAGE_BYTES * 4) / 3) + 64 * 1024

/** Shared admission across listeners; `busy` while the configured number of turns is in flight. */
export type ServiceBotAdmission = {
  run: <T>(work: () => Promise<T>) => Promise<{ admitted: true; value: T } | { admitted: false }>
}

export type ServiceBotGrant = {
  principal: string
  tokenSha256: string
  botId: string
  sessionKey: string
}

export type ServiceBotExecution = {
  botId: string
  sessionId: string
  clientMessageId: string
  fingerprint: string
}

type ClaimAdmission = {
  inserted: boolean
  sessionId: string
  row?: ServiceBotRow
  blocked?: string
  retry?: boolean
}

export type ServiceBotProgressPhase = 'queued' | 'working' | 'attention'

/** What the running turn is doing, in a client's own words: the connector's tool classes. */
export type ServiceBotProgressActivity = {
  kind: ConnectorActivityKind
  detail?: string
}

/**
 * Read-only progress for a pending request, made from the status projection the sidebar already
 * publishes. Never settled into the ledger and absent from every terminal response.
 */
export type ServiceBotProgress = {
  phase: ServiceBotProgressPhase
  activity?: ServiceBotProgressActivity
  /** The turn's latest assistant prose, one line. */
  preview?: string
  /** When the current phase began; a client without it uses its own claim time. */
  startedAt?: number
  /** The server's clock when this projection was built. */
  updatedAt: number
}

export type ServiceBotResult =
  | { status: 'pending' | 'approval_pending'; progress?: ServiceBotProgress }
  | { status: 'failed' | 'refused' }
  /** Its turn was cut short only to take a newer request: terminal, never a reply and never retried. */
  | { status: 'superseded' }
  | { status: 'result_unavailable'; settled?: true }
  | { status: 'done'; text: string }

export type ServiceBotBackend = {
  fingerprint(sessionId: string, text: string, images: readonly string[]): string
  start(
    execution: ServiceBotExecution,
    text: string,
    images: readonly string[],
    authorized: () => boolean
  ): Promise<'not_started' | void>
  result(execution: ServiceBotExecution, signal?: AbortSignal): Promise<ServiceBotResult>
  /** Whether a mapped native conversation can accept a new turn; absent means the layer cannot tell. */
  sessionAcceptsTurn?(sessionId: string): Promise<boolean>
  /** Sessions whose writer the host kept alive; null means the layer cannot tell (unknown). */
  keptSessions?(): Promise<readonly string[] | null>
  /** Delete the native conversation (not only its mapping); absent means this build cannot. */
  deleteSession?(sessionId: string): Promise<'deleted' | 'not-found' | 'refused'>
}

type RequestBody = {
  version: 1
  clientRequestId: string
  botId: string
  sessionKey: string
  text: string
  /** Base64 image bytes, in the order the person sent them. */
  images?: readonly string[]
}

const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/

function isImages(value: unknown): value is readonly string[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_SERVICE_BOT_IMAGES) {
    return false
  }
  let total = 0
  for (const entry of value) {
    // The request budget is checked on encoded bytes, then the real format is sniffed here so a
    // request can never send the native chat a file it cannot show.
    if (typeof entry !== 'string' || entry.length === 0 || !BASE64.test(entry)) {
      return false
    }
    const bytes = Buffer.from(entry, 'base64')
    if (!detectImageFileSignature(bytes)) {
      return false
    }
    total += bytes.byteLength
    if (total > MAX_SERVICE_BOT_IMAGE_BYTES) {
      return false
    }
  }
  return true
}

const ID = /^[a-zA-Z0-9_-]{1,128}$/
const TOKEN = /^Bearer ([A-Za-z0-9_-]{43})$/
const SHA256 = /^[a-f0-9]{64}$/
const START_MS = 30_000
/** A cold dsh start can exceed two minutes on a loaded host, so the default turn budget is 300s. */
export const DEFAULT_SERVICE_BOT_FINISH_MS = 300_000
const RETENTION_MS = 24 * 60 * 60 * 1_000
const NATIVE_READ_MS = 1800
const digest = (input: string) => createHash('sha256').update(input, 'utf8').digest('hex')

/**
 * The service-bot turn budget (`finishBy = claim + this`). Operators raise it when a cold agent
 * start can take longer than the default; the listener's result read must be configured no lower.
 */
export function serviceBotFinishMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.ORCA_SERVICE_BOT_FINISH_MS
  if (raw === undefined || raw === '') {
    return DEFAULT_SERVICE_BOT_FINISH_MS
  }
  const parsed = Number(raw)
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new Error('ORCA_SERVICE_BOT_FINISH_MS must be a positive integer')
  }
  return parsed
}

function isRequestBody(value: unknown): value is RequestBody {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return false
  }
  const body = value as Partial<RequestBody>
  const keys = Object.keys(body)
  return (
    (keys.length === 5 || (keys.length === 6 && body.images !== undefined)) &&
    body.version === SERVICE_BOT_VERSION &&
    typeof body.clientRequestId === 'string' &&
    ID.test(body.clientRequestId) &&
    typeof body.botId === 'string' &&
    typeof body.sessionKey === 'string' &&
    typeof body.text === 'string' &&
    body.text.trim().length > 0 &&
    Buffer.byteLength(body.text) <= MAX_SERVICE_BOT_TEXT_BYTES &&
    (body.images === undefined || isImages(body.images))
  )
}

type ResetBody = { version: 1; botId: string }

function isResetBody(value: unknown): value is ResetBody {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return false
  }
  const body = value as Partial<ResetBody>
  return (
    Object.keys(body).length === 2 &&
    body.version === SERVICE_BOT_VERSION &&
    typeof body.botId === 'string' &&
    ID.test(body.botId)
  )
}

function sameGrant(
  left: ServiceBotGrant | null,
  right: Pick<ServiceBotGrant, 'principal' | 'botId' | 'sessionKey'>
): boolean {
  return (
    left?.principal === right.principal &&
    left.botId === right.botId &&
    left.sessionKey === right.sessionKey
  )
}

async function observeResult(backend: ServiceBotBackend, execution: ServiceBotExecution) {
  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const timeout = new Promise<null>((resolve) => {
      timer = setTimeout(() => {
        controller.abort()
        resolve(null)
      }, NATIVE_READ_MS)
    })
    return await Promise.race([backend.result(execution, controller.signal), timeout])
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}

const error = (
  status: 'forbidden' | 'invalid' | 'conflict' | 'unknown' | 'expired' | 'busy' | 'unavailable'
) => ({
  version: SERVICE_BOT_VERSION,
  status
})
const acceptance = ({ requestId, clientRequestId }: ServiceBotRow) => ({
  version: SERVICE_BOT_VERSION,
  status: 'accepted',
  requestId,
  clientRequestId
})

function projection(
  row: ServiceBotRow,
  status = row.status as ServiceBotRow['status'] | 'approval_pending',
  progress?: ServiceBotProgress
) {
  const identity = {
    version: SERVICE_BOT_VERSION,
    requestId: row.requestId,
    clientRequestId: row.clientRequestId,
    botId: row.botId,
    sessionKey: row.sessionKey
  }
  if (status === 'done' && row.text !== null) {
    return {
      ...identity,
      status: 'done' as const,
      turn: 'own' as const,
      outcome: 'success' as const,
      complete: true as const,
      text: row.text
    }
  }
  // Progress only rides a request that is still running: a settled row must never carry a stale one.
  return {
    ...identity,
    status,
    ...(progress !== undefined &&
    row.status === 'pending' &&
    (status === 'pending' || status === 'approval_pending')
      ? { progress }
      : {})
  }
}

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
  const keptSessions = async (): Promise<readonly string[] | null> => {
    try {
      return backend.keptSessions ? await backend.keptSessions() : null
    } catch {
      // Unknown: never let a failed probe turn into "no kept writers".
      return null
    }
  }
  // Liveness, not "kept across a runtime replacement": a timed-out turn whose native conversation
  // is still readable keeps its mapping so the next request steers into it instead of cold-starting.
  // Unknown (no probe / probe failed) also keeps the mapping: only proved death retires it.
  const sessionLive = async (sessionId: string): Promise<boolean | undefined> => {
    if (!backend.sessionAcceptsTurn) {
      return undefined
    }
    try {
      return await backend.sessionAcceptsTurn(sessionId)
    } catch {
      return undefined
    }
  }
  const listSessions = (grant: ServiceBotGrant) =>
    ledger.execute<{ sessionId: string; createdAt: number }[]>({
      kind: 'sessions',
      principal: grant.principal,
      botId: grant.botId
    })
  const forgetSession = (grant: ServiceBotGrant, sessionId: string) =>
    ledger.execute<boolean>({
      kind: 'forgetSession',
      principal: grant.principal,
      botId: grant.botId,
      sessionId
    })
  const deleteNative = async (sessionId: string): Promise<'deleted' | 'not-found' | 'refused'> => {
    if (!backend.deleteSession) return 'refused'
    try {
      return await backend.deleteSession(sessionId)
    } catch {
      return 'refused'
    }
  }
  /** A newly mapped session must not push this bot past its five kept sessions. */
  const ensureCapacityAfterCreate = async (
    grant: ServiceBotGrant,
    newSessionId: string
  ): Promise<boolean> => {
    const sessions = await listSessions(grant)
    let remaining = Math.max(0, sessions.length - 5)
    if (remaining === 0) return true
    const ordered = [
      ...sessions.filter((session) => session.sessionId !== newSessionId),
      ...sessions.filter((session) => session.sessionId === newSessionId)
    ]
    for (const session of ordered) {
      if (remaining === 0) break
      if (session.sessionId === newSessionId) break
      const outcome = await deleteNative(session.sessionId)
      if (outcome !== 'deleted' && outcome !== 'not-found') {
        // The new mapping was only just created; drop it so no sixth session is kept.
        await forgetSession(grant, newSessionId)
        return false
      }
      await forgetSession(grant, session.sessionId)
      remaining -= 1
    }
    if (remaining > 0) {
      await forgetSession(grant, newSessionId)
      return false
    }
    return true
  }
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
    if (!row || !sameGrant(grant, row)) return error('unknown')
    return row.expiresAt <= now() ? error('expired') : acceptance(row)
  }
  const read = async (key: string) =>
    ledger.execute<ServiceBotRow | undefined>({
      kind: 'request',
      key,
      timestamp: now(),
      keptSessions: await keptSessions()
    })
  const settle = async (
    key: string,
    status: Exclude<ServiceBotRow['status'], 'pending'>,
    unlock: boolean,
    text: string | null = null,
    live?: boolean
  ) =>
    ledger.execute<ServiceBotRow>({
      kind: 'settle',
      key,
      status,
      unlock,
      text,
      live,
      timestamp: now(),
      keptSessions: await keptSessions()
    })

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
    )
      return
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
    if (!grant) return error('forbidden')
    let row = await read(requestId)
    const authorized = () => sameGrant(authenticated(authorization), grant)
    if (!authorized()) return error('forbidden')
    if (!row || !sameGrant(grant, row)) return error('unknown')
    if (!reconcile && row.expiresAt <= now()) return error('expired')
    if (!row.locked || row.stage === 'claimed') return projection(row)
    if (row.status === 'pending' && now() >= row.finishBy) {
      row = await settle(requestId, 'timed_out', false, null, await sessionLive(row.sessionId))
      if (!authorized()) return error('forbidden')
    }
    const observed = await observeResult(backend, row)
    if (!authorized()) return error('forbidden')
    if (!reconcile && row.expiresAt <= now()) return error('expired')
    if (row.status === 'pending' && now() >= row.finishBy) {
      row = await settle(requestId, 'timed_out', false, null, await sessionLive(row.sessionId))
      if (!authorized()) return error('forbidden')
    }
    if (!observed) return projection(row)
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
    if (draining) return error('unavailable')
    if (resetting) return error('busy')
    const grant = authenticated(authorization)
    if (!grant) return error('forbidden')
    if (!isRequestBody(body)) return error('invalid')
    if (body.botId !== grant.botId || body.sessionKey !== grant.sessionKey)
      return error('forbidden')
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
      if (!turnAdmission) return { admitted: true as const, value: await claimWork() }
      return turnAdmission.run(claimWork)
    }
    let claimed = await runClaim()
    for (let recheck = 0; recheck < 3; recheck += 1) {
      if (!claimed.admitted) break
      const { claim } = claimed.value
      if (!claim?.blocked || !sameGrant(authenticated(authorization), grant)) break
      // A client may stop reading after its own deadline. Reconcile the old turn, which may
      // retire its conversation, then claim again in the final session.
      await readResult(authorization, claim.blocked, true)
      if (!sameGrant(authenticated(authorization), grant)) break
      claimed = await runClaim()
    }
    if (!claimed.admitted) return error('busy')
    const { claim: admission, execution, authorized } = claimed.value
    if (!sameGrant(authenticated(authorization), grant)) return error('forbidden')
    if (!admission || admission.retry || !execution) return error('busy')
    const { inserted, row } = admission
    if (inserted && row) {
      void launch(row, execution, text, images, authorized).catch(() => {
        // The stage and deadline remain durable if the ledger stops with the host.
      })
    }
    if (!sameGrant(authenticated(authorization), grant)) return error('forbidden')
    if (!row) return error('busy')
    if (!sameGrant(grant, row)) return error('unknown')
    if (row.digest !== payloadDigest) return error('conflict')
    return existing(row, grant)
  }

  async function recoverWork(authorization: string | undefined, clientRequestId: string) {
    const grant = authenticated(authorization)
    if (!grant) return error('forbidden')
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
    if (draining) return error('unavailable')
    const grant = authenticated(authorization)
    if (!grant) return error('forbidden')
    if (!isResetBody(body)) return error('invalid')
    if (body.botId !== grant.botId) return error('forbidden')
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
      if (resolved.locked) return error('conflict')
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
        if (remaining === 0) break
        const outcome = await deleteNative(session.sessionId)
        if (outcome !== 'deleted' && outcome !== 'not-found') {
          // Abort without touching the current mapping; only older sessions already deleted
          // stay deleted (a legacy over-cap case, never the steady one).
          return error('conflict')
        }
        await forgetSession(grant, session.sessionId)
        if (session.sessionId === resolved.sessionId) currentDeleted = true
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
        if (!retired) return error('conflict')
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
