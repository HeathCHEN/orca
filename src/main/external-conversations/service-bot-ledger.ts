import { WorkerThreadRequestQueue } from '../worker-threads/worker-thread-request-queue'
import { spawnWorkerThread } from '../worker-threads/worker-thread-spawn'
import { serviceBotLedgerSource } from './service-bot-ledger-source'

export type Stage = 'claimed' | 'starting' | 'dispatched' | 'unknown'
export type StoredStatus =
  | 'done'
  | 'failed'
  | 'refused'
  | 'superseded'
  | 'result_unavailable'
  | 'timed_out'
export type ServiceBotRow = {
  requestId: string
  clientRequestId: string
  principal: string
  botId: string
  sessionKey: string
  sessionId: string
  clientMessageId: string
  fingerprint: string
  digest: string
  startBy: number
  finishBy: number
  expiresAt: number
  stage: Stage
  status: 'pending' | StoredStatus
  locked: number
  text: string | null
}

export type ServiceBotSession = { sessionId: string; createdAt: number }

type Lookup = { key: string; timestamp: number }
type Operation =
  | { kind: 'ready'; timestamp: number; keptSessions?: readonly string[] | null }
  | { kind: 'locked'; timestamp: number; keptSessions?: readonly string[] | null }
  | { kind: 'sessions'; principal: string; botId: string }
  | { kind: 'forgetSession'; principal: string; botId: string; sessionId: string }
  | {
      kind: 'claim'
      inputs: (string | number)[]
      principal: string
      clientRequestId: string
      botId: string
      sessionKey: string
      expectedSessionId: string
      candidateSessionId: string
      timestamp: number
      keptSessions?: readonly string[] | null
      /** Whether a request may join a conversation whose turn is still running. */
      steer: boolean
    }
  | ({ kind: 'client'; principal: string; keptSessions?: readonly string[] | null } & Lookup)
  | ({ kind: 'request'; keptSessions?: readonly string[] | null } & Lookup)
  | {
      kind: 'resolve'
      principal: string
      botId: string
      sessionKey: string
      sessionId: string
      timestamp: number
      keptSessions?: readonly string[] | null
    }
  | { kind: 'lapse'; timestamp: number; keptSessions?: readonly string[] | null }
  | {
      kind: 'retire'
      principal: string
      botId: string
      sessionKey: string
      sessionId: string
      timestamp: number
    }
  | { kind: 'advance'; key: string; from: Stage; to: Stage }
  | {
      kind: 'settle'
      key: string
      status: StoredStatus
      text: string | null
      unlock: boolean
      timestamp: number
      keptSessions?: readonly string[] | null
      /** Native liveness at settle time: `false` proves the mapped conversation is gone. */
      live?: boolean
    }

export function serviceBotLedger(path: string) {
  const queue = new WorkerThreadRequestQueue<
    { id: number; operation: Operation },
    { id: number; failed?: boolean; value?: unknown }
  >({
    factory: () =>
      spawnWorkerThread(serviceBotLedgerSource, {
        name: 'orca-service-bot-ledger',
        eval: true,
        execArgv: [],
        workerData: { path }
      }),
    idleTeardownMs: 120_000,
    maxConsecutiveDeaths: 2,
    queueCap: { maxQueuedCalls: 32, describeFull: () => 'Service bot ledger queue is full' },
    createUnavailableError: () => new Error('Service bot ledger is unavailable'),
    describeTimeout: () => 'Service bot ledger timed out',
    describeExit: () => 'Service bot ledger worker exited',
    describeCrashLoop: () => 'Service bot ledger worker failed',
    onUnavailable: () => {},
    awaitRetirement: true
  })
  return {
    async execute<T>(operation: Operation): Promise<T> {
      const reply = await queue.dispatch((id) => ({ id, operation }), 5000)
      if (reply.failed) {
        throw new Error('Service bot ledger operation failed')
      }
      return reply.value as T
    },
    async close() {
      queue.dispose()
      await queue.retired()
    }
  }
}
