import { createHash } from 'node:crypto'
import type { ConnectorActivityKind } from '../../shared/connectors/connector-turn-activity-line'
import { detectImageFileSignature } from '../../shared/file-content/image-file-signature'
import type { ServiceBotRow } from './service-bot-ledger'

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

export type ClaimAdmission = {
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
export const TOKEN = /^Bearer ([A-Za-z0-9_-]{43})$/
export const SHA256 = /^[a-f0-9]{64}$/
export const START_MS = 30_000
/** A cold dsh start can exceed two minutes on a loaded host, so the default turn budget is 300s. */
export const DEFAULT_SERVICE_BOT_FINISH_MS = 300_000
export const RETENTION_MS = 24 * 60 * 60 * 1_000
const NATIVE_READ_MS = 1800
export const digest = (input: string) => createHash('sha256').update(input, 'utf8').digest('hex')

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

export function isRequestBody(value: unknown): value is RequestBody {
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

export function isResetBody(value: unknown): value is ResetBody {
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

export function sameGrant(
  left: ServiceBotGrant | null,
  right: Pick<ServiceBotGrant, 'principal' | 'botId' | 'sessionKey'>
): boolean {
  return (
    left?.principal === right.principal &&
    left.botId === right.botId &&
    left.sessionKey === right.sessionKey
  )
}

export async function observeResult(backend: ServiceBotBackend, execution: ServiceBotExecution) {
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

export const error = (
  status: 'forbidden' | 'invalid' | 'conflict' | 'unknown' | 'expired' | 'busy' | 'unavailable'
) => ({
  version: SERVICE_BOT_VERSION,
  status
})
export const acceptance = ({ requestId, clientRequestId }: ServiceBotRow) => ({
  version: SERVICE_BOT_VERSION,
  status: 'accepted',
  requestId,
  clientRequestId
})

export function projection(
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
