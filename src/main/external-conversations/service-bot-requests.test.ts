import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { mkdtempSync, readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { agentJournalSubmissionKey } from '../../shared/agent-session/journal/agent-session-journal-item-key'
import type {
  AgentJournalRenderItem,
  AgentJournalSnapshot,
  AgentJournalSubmission
} from '../../shared/agent-session/journal/agent-session-journal-types'
import { serviceBotRequestListener } from './service-bot-request-http'
import { serviceBotLedger } from './service-bot-ledger'
import { nativeServiceBotBackend } from './service-bot-request-native'
import { readServiceBotResult } from './service-bot-request-result'
import {
  serviceBotRequests,
  type ServiceBotBackend,
  type ServiceBotExecution,
  type ServiceBotGrant,
  type ServiceBotResult
} from './service-bot-requests'
import { startExternalBotConversation } from '../bots/chats/bot-conversations'
import { runtimeBotChats } from '../bots/chats/bot-chat-session'
import { botMessageBody } from '../bots/runs/bot-run-message-body'
import { firstMessageActsFor } from '../bots/access/first-message-acts-for'
import { actsForOwner } from '../../shared/bots/access/bot-acts-for'
import { botOfSession } from '../bots/chats/bot-session-tabs'
import { requireStructuredHostUnlessShuttingDown } from '../bots/hosts/bot-structured-host'
import { observeStructuredSend } from '../native-chat/agent-session-wire/delivery/structured-agent-session-send-observation'

vi.mock('../bots/chats/bot-conversations', () => ({ startExternalBotConversation: vi.fn() }))
vi.mock('../bots/chats/bot-chat-session', () => ({ runtimeBotChats: vi.fn() }))
vi.mock('../bots/chats/bot-session-tabs', () => ({ botOfSession: vi.fn() }))
vi.mock('../bots/hosts/bot-structured-host', () => ({ requireStructuredHostUnlessShuttingDown: vi.fn() }))
vi.mock(
  '../native-chat/agent-session-wire/delivery/structured-agent-session-send-observation',
  () => ({
    observeStructuredSend: vi.fn()
  })
)

const token = 'a'.repeat(43)
const authorization = `Bearer ${token}`
const grant: ServiceBotGrant = {
  principal: 'test-service',
  tokenSha256: createHash('sha256').update(token).digest('hex'),
  botId: 'test-bot',
  sessionKey: 'test-scoped-session'
}
const body = {
  version: 1,
  clientRequestId: 'tg-event-1',
  botId: grant.botId,
  sessionKey: grant.sessionKey,
  text: 'synthetic question'
}
const finalText = ' first line\nsecond line '
// One 1x1 PNG: enough for the native side's real signature check.
const png =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='
const gif = 'R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7'

function fixture() {
  let policy: ServiceBotGrant | null = grant
  let time = 1_800_000_000_000
  const start = vi.fn<ServiceBotBackend['start']>().mockResolvedValue(undefined)
  const result = vi.fn<ServiceBotBackend['result']>().mockResolvedValue({ status: 'pending' })
  const fingerprint = vi
    .fn<ServiceBotBackend['fingerprint']>()
    .mockReturnValue('body-fingerprint')
  const backend: ServiceBotBackend = { start, result, fingerprint }
  return {
    make: (path: string) =>
      serviceBotRequests(
        path,
        () => policy,
        backend,
        () => time
      ),
    grant: (newGrant: ServiceBotGrant | null) => {
      policy = newGrant
    },
    advance: (ms: number) => {
      time += ms
    },
    now: () => time,
    start,
    result,
    fingerprint
  }
}
const scratchLedger = () => join(mkdtempSync(join(tmpdir(), 'orca-bot-tests-')), 'requests.sqlite')

async function acceptedId(
  api: ReturnType<typeof serviceBotRequests>,
  input: { clientRequestId: string } & Record<string, unknown> = body
) {
  const accepted = await api.submit(authorization, input)
  expect(accepted).toMatchObject({ status: 'accepted', clientRequestId: input.clientRequestId })
  if (!('requestId' in accepted)) throw new Error('expected accepted request')
  return accepted.requestId
}

describe('service bot gateway', () => {
  it('checks the credential, fixed route and strict request schema', async ({ onTestFinished }) => {
    const f = fixture()
    const api = f.make(scratchLedger())
    onTestFinished(api.close)
    expect(await api.submit(undefined, body)).toMatchObject({ status: 'forbidden' })
    expect(await api.submit(`Bearer ${'z'.repeat(43)}`, body)).toMatchObject({
      status: 'forbidden'
    })
    expect(await api.submit(authorization, { ...body, botId: 'other' })).toMatchObject({
      status: 'forbidden'
    })
    expect(await api.submit(authorization, { ...body, sessionKey: 'other' })).toMatchObject({
      status: 'forbidden'
    })
    expect(await api.submit(authorization, { ...body, principal: grant.principal })).toMatchObject({
      status: 'invalid'
    })
    f.grant(null)
    expect(await api.submit(authorization, body)).toMatchObject({ status: 'forbidden' })
    expect(f.start).not.toHaveBeenCalled()
  })

  it('deduplicates the claim and recovers its result across ledger worker restarts', async ({
    onTestFinished
  }) => {
    const path = scratchLedger()
    const f = fixture()
    const first = f.make(path)
    onTestFinished(first.close)
    const requestId = await acceptedId(first)
    expect(await first.submit(authorization, body)).toMatchObject({ requestId })
    expect(await first.submit(authorization, { ...body, text: 'different' })).toMatchObject({
      status: 'conflict'
    })
    await vi.waitFor(() => expect(f.start).toHaveBeenCalledTimes(1))
    await first.close()

    const reopened = f.make(path)
    onTestFinished(reopened.close)
    expect(await reopened.recover(authorization, 'unrecorded')).toMatchObject({ status: 'unknown' })
    expect(await reopened.recover(authorization, body.clientRequestId)).toMatchObject({ requestId })
    expect(await reopened.result(authorization, requestId)).toMatchObject({ status: 'pending' })
    f.result.mockResolvedValue({ status: 'done', text: finalText })
    expect(await reopened.result(authorization, requestId)).toMatchObject({
      version: 1,
      requestId,
      botId: grant.botId,
      sessionKey: grant.sessionKey,
      status: 'done',
      turn: 'own',
      outcome: 'success',
      complete: true,
      text: finalText
    })
    await reopened.close()

    const recorded = f.make(path)
    onTestFinished(recorded.close)
    f.result.mockRejectedValue(new Error('host unavailable'))
    expect(await recorded.result(authorization, requestId)).toMatchObject({
      status: 'done',
      text: finalText
    })
    f.grant({ ...grant, principal: 'another-service' })
    expect(await recorded.result(authorization, requestId)).toMatchObject({ status: 'unknown' })
    f.grant(grant)
    f.advance(25 * 60 * 60 * 1000)
    expect(await recorded.result(authorization, requestId)).toMatchObject({ status: 'expired' })
    expect(await recorded.submit(authorization, body)).toMatchObject({ status: 'expired' })
    expect(f.start).toHaveBeenCalledTimes(1)
  })

  it('keeps one native conversation per scoped chat across consecutive requests', async ({
    onTestFinished
  }) => {
    const f = fixture()
    const api = f.make(scratchLedger())
    onTestFinished(api.close)
    const firstId = await acceptedId(api, { ...body, clientRequestId: 'tg-round-1' })
    await vi.waitFor(() => expect(f.start).toHaveBeenCalledTimes(1))
    // The request layer admits one execution at a time; a delivered round frees the next one.
    f.result.mockResolvedValue({ status: 'done', text: 'first reply' })
    await api.result(authorization, firstId)
    await acceptedId(api, { ...body, clientRequestId: 'tg-round-2', text: 'second round' })
    await vi.waitFor(() => expect(f.start).toHaveBeenCalledTimes(2))
    const [first, second] = f.start.mock.calls
    expect(first![0].sessionId).toBe(second![0].sessionId)
    expect(first![0].clientMessageId).not.toBe(second![0].clientMessageId)
    expect(first![2]).toEqual([])
    expect(second![1]).toBe('second round')
  })

  it('carries bounded image bytes into the native start and rejects non-images', async ({
    onTestFinished
  }) => {
    const f = fixture()
    const api = f.make(scratchLedger())
    onTestFinished(api.close)
    await acceptedId(api, { ...body, clientRequestId: 'tg-photo', images: [png] })
    await vi.waitFor(() => expect(f.start).toHaveBeenCalledTimes(1))
    expect(f.start.mock.calls[0]![2]).toEqual([png])
    // The same claim with different images is not a retry.
    expect(
      await api.submit(authorization, {
        ...body,
        clientRequestId: 'tg-photo',
        images: [gif]
      })
    ).toMatchObject({ status: 'conflict' })
    expect(
      await api.submit(authorization, {
        ...body,
        clientRequestId: 'tg-not-an-image',
        images: ['AAAA']
      })
    ).toMatchObject({ status: 'invalid' })
    expect(f.start).toHaveBeenCalledTimes(1)
  })

  it('times out a claim saved before a crash without starting it after restart', async ({
    onTestFinished
  }) => {
    const path = scratchLedger()
    const f = fixture()
    const ledger = serviceBotLedger(path)
    const now = f.now()
    await ledger.execute({
      kind: 'claim',
      principal: grant.principal,
      clientRequestId: 'lost-client',
      botId: grant.botId,
      sessionKey: grant.sessionKey,
      expectedSessionId: 'session-lost',
      candidateSessionId: 'session-lost',
      timestamp: now,
      inputs: [
        'lost',
        'lost-client',
        grant.principal,
        grant.botId,
        grant.sessionKey,
        'session-lost',
        'op-lost',
        'fingerprint',
        'digest',
        now + 30_000,
        now + 120_000,
        now + 86400000
      ]
    })
    await ledger.close()
    const api = f.make(path)
    onTestFinished(api.close)
    expect(await api.result(authorization, 'lost')).toMatchObject({ status: 'pending' })
    f.advance(30_001)
    expect(await api.result(authorization, 'lost')).toMatchObject({ status: 'timed_out' })
    expect(f.start).not.toHaveBeenCalled()
    await acceptedId(api)
  })

  it('rotates the conversation when the old request expires between resolve and claim', async ({
    onTestFinished
  }) => {
    const f = fixture()
    const api = f.make(scratchLedger())
    onTestFinished(api.close)
    const firstId = await acceptedId(api, { ...body, clientRequestId: 'race-1' })
    await vi.waitFor(() => expect(f.start).toHaveBeenCalledTimes(1))
    const firstSession = f.start.mock.calls[0]![0].sessionId
    f.advance(100_000)
    // B resolves the still-live conversation, then its fingerprint work moves the clock past A's
    // finishBy, so B's claim lapses A and must retry in a new conversation instead of A's.
    let once = true
    f.fingerprint.mockImplementation((sessionId) => {
      if (once) {
        once = false
        f.advance(21_000)
      }
      return `fingerprint-${sessionId}`
    })
    await acceptedId(api, { ...body, clientRequestId: 'race-2', text: 'after expiry' })
    await vi.waitFor(() => expect(f.start).toHaveBeenCalledTimes(2))
    expect(f.start.mock.calls[1]![0].sessionId).not.toBe(firstSession)
    expect(f.start.mock.calls[1]![0].sessionId).toMatch(/^[0-9a-f-]{36}$/)
    expect(await api.result(authorization, firstId)).toMatchObject({ status: 'timed_out' })
  })

  it('re-resolves after reconcile retires the conversation it was blocked on', async ({
    onTestFinished
  }) => {
    const f = fixture()
    const api = f.make(scratchLedger())
    onTestFinished(api.close)
    await acceptedId(api, { ...body, clientRequestId: 'reconcile-1' })
    await vi.waitFor(() => expect(f.start).toHaveBeenCalledTimes(1))
    const firstSession = f.start.mock.calls[0]![0].sessionId
    f.advance(100_000)
    // Still locked at resolve time; the reconcile read moves the clock past finishBy, settles it
    // timed out and retires its conversation before the retry.
    f.result.mockImplementation(async () => {
      f.advance(21_000)
      return { status: 'pending' }
    })
    await acceptedId(api, { ...body, clientRequestId: 'reconcile-2', text: 'after reconcile' })
    await vi.waitFor(() => expect(f.start).toHaveBeenCalledTimes(2))
    expect(f.start.mock.calls[1]![0].sessionId).not.toBe(firstSession)
  })

  it('converges a crashed native start at 120s and fences the next request into a new conversation', async ({
    onTestFinished
  }) => {
    const f = fixture()
    f.start.mockRejectedValueOnce(new Error('native start failed before a chat existed'))
    const api = f.make(scratchLedger())
    onTestFinished(api.close)
    const firstId = await acceptedId(api, { ...body, clientRequestId: 'crash-1' })
    await vi.waitFor(() => expect(f.start).toHaveBeenCalledTimes(1))
    expect(await api.result(authorization, firstId)).toMatchObject({ status: 'pending' })
    f.advance(120_001)
    expect(await api.result(authorization, firstId)).toMatchObject({ status: 'timed_out' })
    // The native outcome is unknown: the same client request must never launch again.
    expect(
      await api.submit(authorization, { ...body, clientRequestId: 'crash-1' })
    ).toMatchObject({ status: 'accepted', requestId: firstId })
    expect(f.start).toHaveBeenCalledTimes(1)
    // A new request cannot join a conversation a possibly-live turn still owns.
    await acceptedId(api, { ...body, clientRequestId: 'after-crash', text: 'next' })
    await vi.waitFor(() => expect(f.start).toHaveBeenCalledTimes(2))
    expect(f.start.mock.calls[1]![0].sessionId).not.toBe(f.start.mock.calls[0]![0].sessionId)
  })

  it('stops new admission while draining and lets an in-flight read finish', async ({
    onTestFinished
  }) => {
    const f = fixture()
    const api = f.make(scratchLedger())
    onTestFinished(api.close)
    const requestId = await acceptedId(api)
    await vi.waitFor(() => expect(f.start).toHaveBeenCalledTimes(1))
    let settle: (value: ServiceBotResult) => void = () => {}
    f.result.mockReturnValue(
      new Promise((resolve) => {
        settle = resolve
      })
    )
    const reading = api.result(authorization, requestId)
    await vi.waitFor(() => expect(f.result).toHaveBeenCalledTimes(1))
    const drained = api.drain(500)
    await new Promise((resolve) => setTimeout(resolve, 60))
    expect(
      await api.submit(authorization, { ...body, clientRequestId: 'during-drain' })
    ).toMatchObject({ status: 'unavailable' })
    settle({ status: 'done', text: finalText })
    expect(await reading).toMatchObject({ status: 'done', text: finalText })
    expect(await drained).toBe(true)
  })

  it('converges a lost native start at 120s and never relays its late result', async ({
    onTestFinished
  }) => {
    const path = scratchLedger()
    const f = fixture()
    f.start.mockRejectedValueOnce(new Error('native acknowledgement lost'))
    const first = f.make(path)
    onTestFinished(first.close)
    const requestId = await acceptedId(first)
    await vi.waitFor(() => expect(f.start).toHaveBeenCalledTimes(1))
    await first.close()
    const api = f.make(path)
    onTestFinished(api.close)
    const competing = { ...body, clientRequestId: 'tg-event-2' }
    expect(await api.submit(authorization, body)).toMatchObject({ requestId })
    expect(await api.result(authorization, requestId)).toMatchObject({ status: 'pending' })
    f.advance(120_001)
    expect(await api.result(authorization, requestId)).toMatchObject({ status: 'timed_out' })
    // The slot converges after 120s; the old unknown execution itself is never retried.
    expect(await api.submit(authorization, competing)).toMatchObject({ status: 'accepted' })
    await vi.waitFor(() => expect(f.start).toHaveBeenCalledTimes(2))
    // New work still cannot open a second slot while that execution is in flight.
    expect(
      await api.submit(authorization, { ...body, clientRequestId: 'tg-event-3' })
    ).toMatchObject({ status: 'busy' })
    // A late result of the abandoned execution cannot be relayed.
    f.result.mockResolvedValue({ status: 'done', text: 'late text must not be relayed' })
    expect(await api.result(authorization, requestId)).toMatchObject({ status: 'timed_out' })
  })

  it('checks revocation again after awaiting native result evidence', async ({
    onTestFinished
  }) => {
    const f = fixture()
    const api = f.make(scratchLedger())
    onTestFinished(api.close)
    const requestId = await acceptedId(api)
    await vi.waitFor(() => expect(f.start).toHaveBeenCalledTimes(1))
    let settle: (value: ServiceBotResult) => void = () => {}
    f.result.mockReturnValue(
      new Promise((resolve) => {
        settle = resolve
      })
    )
    const waiting = api.result(authorization, requestId)
    await vi.waitFor(() => expect(f.result).toHaveBeenCalledTimes(1))
    f.grant(null)
    settle({ status: 'done', text: finalText })
    expect(await waiting).toEqual({ status: 'forbidden', version: 1 })
  })

  it('serves the explicit localhost HTTP contract with request recovery and a bound result', async ({
    onTestFinished
  }) => {
    const f = fixture()
    f.result.mockResolvedValue({ status: 'done', text: finalText })
    const gateway = f.make(scratchLedger())
    onTestFinished(gateway.close)
    const listener = createServer(serviceBotRequestListener(gateway))
    listener.listen(0, '127.0.0.1')
    onTestFinished(
      () =>
        new Promise<void>((resolve, reject) => {
          listener.close((error) => (error ? reject(error) : resolve()))
        })
    )
    await once(listener, 'listening')
    const address = listener.address()
    if (!address || typeof address === 'string') throw new Error('expected loopback address')
    const origin = `http://127.0.0.1:${address.port}`
    const sent = await fetch(origin + '/v1/requests', {
      method: 'POST',
      headers: { 'content-type': 'application/json; charset=UTF-8', authorization },
      body: JSON.stringify(body)
    })
    expect(sent.status).toBe(202)
    const accepted = await sent.json()
    const denied = await fetch(origin + '/v1/requests/' + accepted.requestId)
    expect(denied.status).toBe(403)
    const recovered = await fetch(origin + '/v1/recovery/' + body.clientRequestId, {
      headers: { authorization }
    })
    expect(await recovered.json()).toEqual(accepted)
    const result = await fetch(origin + '/v1/requests/' + accepted.requestId, {
      headers: { authorization }
    })
    expect(result.headers.get('Cache-Control')).toBe('no-store')
    expect(await result.json()).toMatchObject({ status: 'done', text: finalText })
    expect(f.start).toHaveBeenCalledTimes(1)
  })
})

const execution: ServiceBotExecution = {
  botId: grant.botId,
  sessionId: 'sample-session',
  clientMessageId: 'sample-send',
  fingerprint: 'fp'
}
const turnItemId = 'sample-turn'
function item(
  itemId: string,
  sequence: number,
  body: AgentJournalRenderItem['body'],
  turnScope: AgentJournalRenderItem['turnScope']
): AgentJournalRenderItem {
  return { itemId, sequence, revision: 1, observedAt: sequence, body, turnScope }
}
function journal(): AgentJournalSnapshot {
  const userItemId = agentJournalSubmissionKey(execution.clientMessageId)
  return {
    sessionId: execution.sessionId,
    cursor: { epoch: 'test', sequence: 5 },
    submissions: [
      {
        clientMessageId: execution.clientMessageId,
        payloadFingerprint: execution.fingerprint,
        dispatchState: 'accepted',
        providerItemId: null,
        reason: null,
        fence: 1,
        submittedAt: 1,
        resolvedAt: 2
      }
    ],
    items: [
      item(userItemId, 1, { kind: 'message', role: 'user', blocks: [] }, { kind: 'thread' }),
      item(
        turnItemId,
        2,
        {
          kind: 'turn',
          state: 'completed',
          outcome: 'success',
          turnId: 'provider-turn',
          userItemId
        },
        { kind: 'thread' }
      ),
      item(
        'reply',
        3,
        {
          kind: 'message',
          role: 'assistant',
          completedAt: 3,
          blocks: [{ type: 'text', text: finalText }]
        },
        { kind: 'turn', turnItemId }
      ),
      item(
        'unrelated-reply',
        4,
        {
          kind: 'message',
          role: 'assistant',
          blocks: [{ type: 'text', text: 'different turn' }]
        },
        { kind: 'turn', turnItemId: 'unrelated' }
      )
    ]
  }
}

function toolItem(itemId: string, sequence: number) {
  return item(
    itemId,
    sequence,
    {
      kind: 'tool-call',
      name: 'read_image',
      input: { path: '/tmp/photo.png' },
      state: 'completed',
      output: {
        head: 'SECRET TOOL OUTPUT',
        byteLength: 18,
        digest: 'tool-output-digest',
        truncated: false
      }
    },
    { kind: 'turn', turnItemId }
  )
}

function toolJournal(): AgentJournalSnapshot {
  const base = journal()
  const userItemId = agentJournalSubmissionKey(execution.clientMessageId)
  return {
    ...base,
    items: [
      item(userItemId, 1, { kind: 'message', role: 'user', blocks: [] }, { kind: 'thread' }),
      item(
        turnItemId,
        2,
        { kind: 'turn', state: 'completed', outcome: 'success', turnId: 'provider-turn', userItemId },
        { kind: 'thread' }
      ),
      toolItem('tool-1', 3),
      item(
        'intermediate',
        4,
        {
          kind: 'message',
          role: 'assistant',
          completedAt: 4,
          blocks: [{ type: 'text', text: '我先查看图片' }]
        },
        { kind: 'turn', turnItemId }
      ),
      item(
        'final',
        5,
        {
          kind: 'message',
          role: 'assistant',
          completedAt: 5,
          blocks: [{ type: 'text', text: '图的答案是 42' }]
        },
        { kind: 'turn', turnItemId }
      )
    ]
  }
}

describe('native turn evidence', () => {
  it('returns only complete root text of the proven operation and waits for open approvals', async () => {
    expect(await readServiceBotResult(execution, journal(), async () => null)).toEqual({
      status: 'done',
      text: finalText
    })
    expect(await readServiceBotResult(execution, journal(), async () => 'permission')).toEqual({
      status: 'approval_pending'
    })
  })

  it('returns only the final assistant prose of a tool-using turn, never tool output or earlier text', async () => {
    expect(await readServiceBotResult(execution, toolJournal(), async () => null)).toEqual({
      status: 'done',
      text: '图的答案是 42'
    })
    // The provider may end the message on its turn row; a completed turn is still the proof.
    const legacyEnd = toolJournal()
    const legacyFinal = legacyEnd.items[legacyEnd.items.length - 1]!
    if (legacyFinal.body.kind === 'message') delete legacyFinal.body.completedAt
    expect(await readServiceBotResult(execution, legacyEnd, async () => null)).toEqual({
      status: 'done',
      text: '图的答案是 42'
    })
    expect(await readServiceBotResult(execution, toolJournal(), async () => 'permission')).toEqual({
      status: 'approval_pending'
    })
    const endsOnTool = toolJournal()
    endsOnTool.items.push(toolItem('late-tool', 6))
    expect(await readServiceBotResult(execution, endsOnTool, async () => null)).toEqual({
      status: 'result_unavailable',
      settled: true
    })
    const noFinal = toolJournal()
    noFinal.items = noFinal.items.slice(0, 3)
    expect(await readServiceBotResult(execution, noFinal, async () => null)).toEqual({
      status: 'result_unavailable',
      settled: true
    })
    const mixed = toolJournal()
    const last = mixed.items[mixed.items.length - 1]!
    if (last.body.kind === 'message') {
      last.body.blocks = [{ type: 'image-ref', path: '/tmp/photo.png' }]
    }
    expect(await readServiceBotResult(execution, mixed, async () => null)).toEqual({
      status: 'result_unavailable',
      settled: true
    })
  })

  it('rejects a shortened reply, wrong fingerprint and another send in the same turn', async () => {
    const shortened = journal()
    shortened.items[2]!.shortened = true
    expect(await readServiceBotResult(execution, shortened, async () => null)).toEqual({
      status: 'result_unavailable',
      settled: true
    })
    const edited = journal()
    edited.submissions[0]!.payloadFingerprint = 'different'
    expect(await readServiceBotResult(execution, edited, async () => null)).toEqual({
      status: 'result_unavailable'
    })
    const shared = journal()
    const other: AgentJournalSubmission = {
      ...shared.submissions[0]!,
      clientMessageId: 'another-send',
      answeredInTurn: { turnItemId, via: 'steer' }
    }
    shared.submissions.push(other)
    expect(await readServiceBotResult(execution, shared, async () => null)).toEqual({
      status: 'result_unavailable',
      settled: true
    })
  })

  it('distinguishes a waiting queue card from an absent send and reads a legacy end from its turn', async () => {
    const unsent = { ...journal(), submissions: [] }
    expect(await readServiceBotResult(execution, unsent, async () => null, true)).toEqual({
      status: 'pending'
    })
    expect(await readServiceBotResult(execution, unsent, async () => null)).toEqual({
      status: 'result_unavailable'
    })
    // A provider may leave the message's own end out; the completed turn is still the proof.
    const legacyEnd = journal()
    const reply = legacyEnd.items[2]!.body
    if (reply.kind === 'message') delete reply.completedAt
    expect(await readServiceBotResult(execution, legacyEnd, async () => null)).toEqual({
      status: 'done',
      text: finalText
    })
    // Until that turn completes, no text is returned even if a message row is complete.
    const running = journal()
    const turn = running.items[1]!.body
    if (turn.kind === 'turn') turn.state = 'running'
    expect(await readServiceBotResult(execution, running, async () => null)).toEqual({
      status: 'pending'
    })
  })
})

it('opens one visible external conversation per scoped chat and keeps later turns in it', async () => {
  const folderWorkspaceId = 'dedicated-bot-workspace'
  const bot = { id: grant.botId, folderWorkspaceId, agent: 'dsh', paused: false }
  const runtime = {
    bots: { enabled: () => true, list: () => [bot] }
  } as unknown as Parameters<typeof nativeServiceBotBackend>[0]
  let permitted = true
  let hasChat = false
  const host = {
    deps: { store: { getConversation: () => (hasChat ? {} : undefined) } }
  } as unknown as Awaited<ReturnType<typeof requireStructuredHostUnlessShuttingDown>>
  vi.mocked(requireStructuredHostUnlessShuttingDown).mockResolvedValue(host)
  const sendToSession = vi.fn().mockResolvedValue(undefined)
  vi.mocked(runtimeBotChats).mockReturnValue({
    sendToSession
  } as unknown as ReturnType<typeof runtimeBotChats>)
  const mediaDir = join(mkdtempSync(join(tmpdir(), 'orca-bot-media-')), 'media')
  const backend = nativeServiceBotBackend(
    runtime,
    () => ({ botId: grant.botId, folderWorkspaceId }),
    async () => {},
    mediaDir
  )
  const start = vi.mocked(startExternalBotConversation).mockResolvedValue(execution.sessionId)
  await backend.start({ ...execution, botId: 'other' }, 'synthetic', [], () => permitted)
  expect(start).not.toHaveBeenCalled()
  await backend.start(execution, 'first', [png], () => permitted)
  expect(sendToSession).not.toHaveBeenCalled()
  const call = start.mock.calls[0]
  expect(call?.slice(0, 3)).toEqual([runtime, bot, [{ kind: 'unknown' }]])
  const message = call?.[3]?.message
  expect(call?.[3]).toMatchObject({
    sessionId: execution.sessionId,
    background: false,
    message: {
      text: 'External Telegram message passed by CloseCat:\n\nfirst',
      clientMessageId: execution.clientMessageId,
      run: { externalService: true, messageId: execution.clientMessageId }
    },
    refuseDuringShutdown: true
  })
  const image = message?.run?.images?.[0]
  expect(image?.path).toMatch(/\.png$/)
  expect(readFileSync(image!.path)).toEqual(Buffer.from(png, 'base64'))
  expect(call?.[3]?.beforeDelivery?.()).toBe(true)
  // The same scoped chat's next request appends to the conversation it opened.
  hasChat = true
  await backend.start(
    { ...execution, clientMessageId: 'second-send' },
    'second',
    [],
    () => permitted
  )
  expect(sendToSession).toHaveBeenCalledWith(
    grant.botId,
    execution.sessionId,
    'External Telegram message passed by CloseCat:\n\nsecond',
    expect.objectContaining({ externalService: true, messageId: 'second-send' })
  )
  permitted = false
  expect(call?.[3]?.beforeDelivery?.()).toBe(false)
})

it('verifies ownership before reading the conversation turn', async () => {
  const folderWorkspaceId = 'dedicated-bot-workspace'
  const bot = { id: grant.botId, folderWorkspaceId, agent: 'dsh', paused: false }
  const runtime = {
    bots: { enabled: () => true, list: () => [bot] }
  } as unknown as Parameters<typeof nativeServiceBotBackend>[0]
  const backend = nativeServiceBotBackend(
    runtime,
    () => ({ botId: grant.botId, folderWorkspaceId }),
    async () => {},
    join(mkdtempSync(join(tmpdir(), 'orca-bot-media-')), 'media')
  )
  const owner = vi.mocked(botOfSession)
  const read = vi.mocked(observeStructuredSend)
  const host = {
    deps: { store: { getConversation: () => ({}) } }
  } as unknown as Awaited<ReturnType<typeof requireStructuredHostUnlessShuttingDown>>
  vi.mocked(requireStructuredHostUnlessShuttingDown).mockResolvedValue(host)
  owner.mockReturnValue(null)
  expect(await backend.result(execution)).toEqual({ status: 'pending' })
  expect(read).not.toHaveBeenCalled()
  owner.mockReturnValue(bot as ReturnType<typeof botOfSession>)
  read.mockResolvedValue({ journal: journal(), asking: async () => null, card: null })
  expect(await backend.result(execution)).toEqual({ status: 'done', text: finalText })
  expect(read).toHaveBeenCalledWith(
    host,
    execution,
    { withoutToolOutput: true },
    { signal: undefined }
  )
})

it('marks the first message as external and denies owner-only authority without a conversation record', () => {
  const opener = item('first', 1, botMessageBody('synthetic', { externalService: true }), {
    kind: 'thread'
  })
  const actors = firstMessageActsFor([opener], {
    botRequestAskers: () => null,
    conversationWorkspaceId: null
  })
  expect(actors).toEqual([{ kind: 'unknown' }])
  expect(actsForOwner(actors ?? [])).toBe(false)
})
