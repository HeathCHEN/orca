import { createHash } from 'node:crypto'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { agentJournalSubmissionKey } from '../../shared/agent-session/journal/agent-session-journal-item-key'
import type {
  AgentJournalRenderItem,
  AgentJournalSnapshot,
  AgentJournalSubmission
} from '../../shared/agent-session/journal/agent-session-journal-types'
import { readServiceBotProgress, readServiceBotResult } from './service-bot-request-result'
import {
  serviceBotRequests,
  type ServiceBotBackend,
  type ServiceBotExecution,
  type ServiceBotGrant,
  type ServiceBotProgress
} from './service-bot-requests'

const sessionId = 'progress-session'
const clientMessageId = 'progress-send-1'
const turnItemId = 'progress-turn-1'
const providerTurnId = 'provider-turn-1'
const execution: ServiceBotExecution = {
  botId: 'test-bot',
  sessionId,
  clientMessageId,
  fingerprint: 'progress-fingerprint'
}
const clock = () => 1_800_000_000_000

function item(
  itemId: string,
  sequence: number,
  body: AgentJournalRenderItem['body'],
  turnScope: AgentJournalRenderItem['turnScope']
): AgentJournalRenderItem {
  return { itemId, sequence, revision: 1, observedAt: sequence, body, turnScope }
}

function submission(overrides: Partial<AgentJournalSubmission> = {}): AgentJournalSubmission {
  return {
    clientMessageId,
    payloadFingerprint: execution.fingerprint,
    dispatchState: 'accepted',
    providerItemId: agentJournalSubmissionKey(clientMessageId),
    reason: null,
    fence: 1,
    submittedAt: 1_799_999_999_000,
    resolvedAt: null,
    ...overrides
  }
}

type RunningJournalOptions = {
  turnState?: 'running' | 'completed'
  toolInput?: unknown
  assistant?: string
}

function runningJournal({
  turnState = 'running',
  toolInput = { command: 'pnpm test' },
  assistant
}: RunningJournalOptions = {}): AgentJournalSnapshot {
  return {
    sessionId,
    cursor: { epoch: 'progress-epoch', sequence: 4 },
    submissions: [submission()],
    items: [
      item(
        agentJournalSubmissionKey(clientMessageId),
        1,
        { kind: 'message', role: 'user', blocks: [{ type: 'text', text: 'run the tests' }] },
        { kind: 'thread' }
      ),
      item(
        turnItemId,
        2,
        {
          kind: 'turn',
          turnId: providerTurnId,
          state: turnState,
          userItemId: agentJournalSubmissionKey(clientMessageId),
          startedAt: 1_799_999_999_500,
          requestedAt: 1_799_999_999_500,
          ...(turnState === 'completed'
            ? { outcome: 'success' as const, completedAt: 1_800_000_010_000 }
            : {})
        },
        { kind: 'thread' }
      ),
      item(
        'progress-tool',
        3,
        { kind: 'tool-call', name: 'bash', input: toolInput, state: 'running' },
        { kind: 'turn', turnItemId }
      ),
      ...(assistant === undefined
        ? []
        : [
            item(
              'progress-answer',
              4,
              { kind: 'message', role: 'assistant', blocks: [{ type: 'text', text: assistant }] },
              { kind: 'turn', turnItemId }
            )
          ])
    ]
  }
}

describe('service bot progress projection', () => {
  it('reports a send that was accepted before its turn opened as queued', () => {
    const journal = { ...runningJournal(), items: [], submissions: [] }
    expect(readServiceBotProgress(execution, journal, { now: clock })).toEqual({
      phase: 'queued',
      updatedAt: clock()
    })
    expect(
      readServiceBotProgress(
        execution,
        { ...journal, submissions: [submission({ dispatchState: 'pending' })] },
        { now: clock }
      )
    ).toEqual({ phase: 'queued', startedAt: 1_799_999_999_000, updatedAt: clock() })
  })

  it('reports the running turn tool class, detail, preview and start time', () => {
    const progress = readServiceBotProgress(
      execution,
      runningJournal({ assistant: '先跑定向测试，再补 Linux 证据' }),
      { now: clock }
    )
    expect(progress).toEqual({
      phase: 'working',
      activity: { kind: 'command', detail: 'pnpm test' },
      preview: '先跑定向测试，再补 Linux 证据',
      startedAt: 1_799_999_999_500,
      updatedAt: clock()
    })
  })

  it('bounds the activity detail and drops an input that looks like a secret', () => {
    const long = readServiceBotProgress(
      execution,
      runningJournal({ toolInput: { command: 'x'.repeat(400) } }),
      { now: clock }
    )
    expect(long?.activity?.kind).toBe('command')
    expect(long?.activity?.detail?.length ?? 0).toBeLessThanOrEqual(120)
    expect(long?.activity?.detail?.endsWith('…')).toBe(true)

    const secret = readServiceBotProgress(
      execution,
      runningJournal({ toolInput: { command: 'export API_KEY=sk-abcdefgh12345678' } }),
      { now: clock }
    )
    expect(secret?.activity).toEqual({ kind: 'command' })
  })

  it('drops a quiet-marker preview and keeps a preview one line', () => {
    expect(
      readServiceBotProgress(execution, runningJournal({ assistant: 'NO_REPLY' }), { now: clock })
        ?.preview
    ).toBeUndefined()
    expect(
      readServiceBotProgress(execution, runningJournal({ assistant: 'line one\nline two' }), {
        now: clock
      })?.preview
    ).toBe('line one line two')
  })

  it('publishes no progress for a settled turn and none once the turn is no longer the request', () => {
    expect(
      readServiceBotProgress(execution, runningJournal({ turnState: 'completed' }), { now: clock })
    ).toBeNull()

    const steered = runningJournal({ assistant: 'older work' })
    steered.items.push(
      item(
        'newer-send',
        5,
        { kind: 'message', role: 'user', blocks: [{ type: 'text', text: 'newer request' }] },
        { kind: 'thread' }
      ),
      item(
        'newer-turn',
        6,
        {
          kind: 'turn',
          turnId: 'provider-turn-2',
          state: 'running',
          userItemId: 'newer-send',
          startedAt: 1_799_999_999_900
        },
        { kind: 'thread' }
      )
    )
    // The newer turn's tool/answer belong to the newer request, never to this one.
    expect(readServiceBotProgress(execution, steered, { now: clock })).toBeNull()
  })

  it('attaches progress only to pending and approval results, never to a terminal one', async () => {
    const pending = await readServiceBotResult(execution, runningJournal(), async () => null)
    expect(pending).toMatchObject({
      status: 'pending',
      progress: { phase: 'working', activity: { kind: 'command', detail: 'pnpm test' } }
    })

    const approval = await readServiceBotResult(
      execution,
      runningJournal(),
      async () => 'permission'
    )
    expect(approval).toMatchObject({
      status: 'approval_pending',
      progress: { phase: 'attention', activity: { kind: 'command' } }
    })

    const done = await readServiceBotResult(
      execution,
      runningJournal({ turnState: 'completed', assistant: 'done answer' }),
      async () => null
    )
    expect(done).toEqual({ status: 'done', text: 'done answer' })
    expect(done).not.toHaveProperty('progress')
  })
})

const token = 'a'.repeat(43)
const grant: ServiceBotGrant = {
  principal: 'progress-service',
  tokenSha256: createHash('sha256').update(token).digest('hex'),
  botId: 'test-bot',
  sessionKey: 'progress-scoped-session'
}
const authorization = `Bearer ${token}`
const requestBody = {
  version: 1,
  clientRequestId: 'progress-request-1',
  botId: grant.botId,
  sessionKey: grant.sessionKey,
  text: 'synthetic question'
}
const progress: ServiceBotProgress = {
  phase: 'working',
  activity: { kind: 'command', detail: 'pnpm test' },
  preview: '先跑定向测试',
  startedAt: 1_799_999_999_500,
  updatedAt: 1_800_000_000_000
}

function gatewayFixture() {
  const policy: ServiceBotGrant = grant
  const time = 1_800_000_000_000
  const start = vi.fn<ServiceBotBackend['start']>().mockResolvedValue(undefined)
  const result = vi.fn<ServiceBotBackend['result']>().mockResolvedValue({ status: 'pending' })
  const backend: ServiceBotBackend = {
    start,
    result,
    fingerprint: () => 'progress-fingerprint',
    sessionAcceptsTurn: async () => true,
    keptSessions: async () => [],
    deleteSession: async () => 'deleted' as const
  }
  return {
    api: () =>
      serviceBotRequests(
        join(mkdtempSync(join(tmpdir(), 'orca-progress-')), 'requests.sqlite'),
        () => policy,
        backend,
        () => time
      ),
    start,
    result
  }
}

describe('service bot progress response', () => {
  it('adds progress to a pending response and leaves the old shape byte-identical without it', async ({
    onTestFinished
  }) => {
    const f = gatewayFixture()
    const api = f.api()
    onTestFinished(api.close)
    const accepted = await api.submit(authorization, requestBody)
    if (!('requestId' in accepted)) {
      throw new Error('expected an accepted request')
    }
    const requestId = accepted.requestId
    await vi.waitFor(() => expect(f.start).toHaveBeenCalledTimes(1))

    expect(await api.result(authorization, requestId)).toEqual({
      version: 1,
      requestId,
      clientRequestId: requestBody.clientRequestId,
      botId: grant.botId,
      sessionKey: grant.sessionKey,
      status: 'pending'
    })

    f.result.mockResolvedValue({ status: 'pending', progress })
    expect(await api.result(authorization, requestId)).toEqual({
      version: 1,
      requestId,
      clientRequestId: requestBody.clientRequestId,
      botId: grant.botId,
      sessionKey: grant.sessionKey,
      status: 'pending',
      progress
    })
  })

  it('never exposes progress once the request settles', async ({ onTestFinished }) => {
    const f = gatewayFixture()
    const api = f.api()
    onTestFinished(api.close)
    const accepted = await api.submit(authorization, requestBody)
    if (!('requestId' in accepted)) {
      throw new Error('expected an accepted request')
    }
    const requestId = accepted.requestId
    await vi.waitFor(() => expect(f.start).toHaveBeenCalledTimes(1))
    f.result.mockResolvedValue({ status: 'done', text: 'final answer' })
    const done = await api.result(authorization, requestId)
    expect(done).toMatchObject({ status: 'done', text: 'final answer' })
    expect(done).not.toHaveProperty('progress')
    // A stale progress from the backend cannot resurrect on a settled row either.
    f.result.mockResolvedValue({ status: 'pending', progress })
    expect(await api.result(authorization, requestId)).not.toHaveProperty('progress')
  })
})
