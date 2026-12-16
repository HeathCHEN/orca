/* eslint-disable max-lines -- Why: one fork-only service-bot harness covers the ledger, HTTP and reset paths together; splitting would duplicate its mocks. */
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
  DEFAULT_SERVICE_BOT_FINISH_MS,
  serviceBotFinishMs,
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
vi.mock('../bots/hosts/bot-structured-host', () => ({
  requireStructuredHostUnlessShuttingDown: vi.fn()
}))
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
  const fingerprint = vi.fn<ServiceBotBackend['fingerprint']>().mockReturnValue('body-fingerprint')
  let accepts = true
  const sessionAcceptsTurn = vi
    .fn<NonNullable<ServiceBotBackend['sessionAcceptsTurn']>>()
    .mockImplementation(async () => accepts)
  let kept: string[] = []
  const keptSessions = vi.fn(async () => kept)
  const deleteSession = vi
    .fn<NonNullable<ServiceBotBackend['deleteSession']>>()
    .mockResolvedValue('deleted')
  const backend: ServiceBotBackend = {
    start,
    result,
    fingerprint,
    sessionAcceptsTurn,
    keptSessions,
    deleteSession
  }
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
    acceptsTurn: (value: boolean) => {
      accepts = value
    },
    keepSessions: (ids: string[]) => {
      kept = ids
    },
    backend,
    start,
    result,
    fingerprint,
    sessionAcceptsTurn,
    deleteSession
  }
}
const scratchLedger = () => join(mkdtempSync(join(tmpdir(), 'orca-bot-tests-')), 'requests.sqlite')

async function acceptedId(
  api: ReturnType<typeof serviceBotRequests>,
  input: { clientRequestId: string } & Record<string, unknown> = body
) {
  const accepted = await api.submit(authorization, input)
  expect(accepted).toMatchObject({ status: 'accepted', clientRequestId: input.clientRequestId })
  if (!('requestId' in accepted)) {
    throw new Error('expected accepted request')
  }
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

  it('steers a second request into the running conversation and settles the interrupted one as superseded', async ({
    onTestFinished
  }) => {
    const f = fixture()
    const api = f.make(scratchLedger())
    onTestFinished(api.close)
    const firstId = await acceptedId(api, { ...body, clientRequestId: 'steer-1' })
    await vi.waitFor(() => expect(f.start).toHaveBeenCalledTimes(1))
    const sessionId = f.start.mock.calls[0]![0].sessionId
    // The first turn is still running: the newer request is admitted now, not answered busy.
    const secondId = await acceptedId(api, {
      ...body,
      clientRequestId: 'steer-2',
      text: 'reply 456 now'
    })
    await vi.waitFor(() => expect(f.start).toHaveBeenCalledTimes(2))
    expect(f.start.mock.calls[1]![0].sessionId).toBe(sessionId)
    expect(f.start.mock.calls[1]![1]).toBe('reply 456 now')
    // The first turn was cut only to take the newer request: its terminal is never the newer reply.
    f.result.mockResolvedValue({ status: 'superseded' })
    expect(await api.result(authorization, firstId)).toMatchObject({ status: 'superseded' })
    f.result.mockResolvedValue({ status: 'done', text: '456' })
    expect(await api.result(authorization, secondId)).toMatchObject({ status: 'done', text: '456' })
  })

  it('keeps answering busy for a second request when the listener turned steering off', async ({
    onTestFinished
  }) => {
    const f = fixture()
    const api = serviceBotRequests(scratchLedger(), () => grant, f.backend, f.now, undefined, false)
    onTestFinished(api.close)
    await acceptedId(api, { ...body, clientRequestId: 'steer-off-1' })
    await vi.waitFor(() => expect(f.start).toHaveBeenCalledTimes(1))
    expect(
      await api.submit(authorization, { ...body, clientRequestId: 'steer-off-2' })
    ).toMatchObject({ status: 'busy' })
    expect(f.start).toHaveBeenCalledTimes(1)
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
      steer: true,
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

  it('rotates the conversation when the expired turn was proved dead', async ({
    onTestFinished
  }) => {
    const f = fixture()
    const api = f.make(scratchLedger())
    onTestFinished(api.close)
    const firstId = await acceptedId(api, { ...body, clientRequestId: 'race-1' })
    await vi.waitFor(() => expect(f.start).toHaveBeenCalledTimes(1))
    const firstSession = f.start.mock.calls[0]![0].sessionId
    // Only a proved-dead conversation is fenced; a live one keeps its mapping.
    f.acceptsTurn(false)
    f.advance(DEFAULT_SERVICE_BOT_FINISH_MS + 1)
    // The expired turn's native conversation is gone: the newer request opens a new conversation.
    await acceptedId(api, { ...body, clientRequestId: 'race-2', text: 'after expiry' })
    await vi.waitFor(() => expect(f.start).toHaveBeenCalledTimes(2))
    expect(f.start.mock.calls[1]![0].sessionId).not.toBe(firstSession)
    expect(f.start.mock.calls[1]![0].sessionId).toMatch(/^[0-9a-f-]{36}$/)
    expect(await api.result(authorization, firstId)).toMatchObject({ status: 'timed_out' })
  })

  it('re-resolves after a reconcile read settles the expired turn instead of steering into it', async ({
    onTestFinished
  }) => {
    const f = fixture()
    const api = f.make(scratchLedger())
    onTestFinished(api.close)
    const firstId = await acceptedId(api, { ...body, clientRequestId: 'reconcile-1' })
    await vi.waitFor(() => expect(f.start).toHaveBeenCalledTimes(1))
    const firstSession = f.start.mock.calls[0]![0].sessionId
    f.acceptsTurn(false)
    f.advance(DEFAULT_SERVICE_BOT_FINISH_MS + 1)
    // A pending reconcile read expires the execution; the next request probes the mapped
    // conversation, and only the proved-dead verdict makes it open a new one.
    f.result.mockResolvedValue({ status: 'pending' })
    expect(await api.result(authorization, firstId)).toMatchObject({ status: 'timed_out' })
    await acceptedId(api, { ...body, clientRequestId: 'reconcile-2', text: 'after reconcile' })
    await vi.waitFor(() => expect(f.start).toHaveBeenCalledTimes(2))
    expect(f.start.mock.calls[1]![0].sessionId).not.toBe(firstSession)
    expect(f.sessionAcceptsTurn).toHaveBeenCalledWith(firstSession)
  })

  it('converges a crashed native start at the turn budget and fences the next request into a new conversation', async ({
    onTestFinished
  }) => {
    const f = fixture()
    f.start.mockRejectedValueOnce(new Error('native start failed before a chat existed'))
    // A crashed start leaves no native conversation to probe as alive.
    f.acceptsTurn(false)
    const api = f.make(scratchLedger())
    onTestFinished(api.close)
    const firstId = await acceptedId(api, { ...body, clientRequestId: 'crash-1' })
    await vi.waitFor(() => expect(f.start).toHaveBeenCalledTimes(1))
    expect(await api.result(authorization, firstId)).toMatchObject({ status: 'pending' })
    f.advance(DEFAULT_SERVICE_BOT_FINISH_MS + 1)
    expect(await api.result(authorization, firstId)).toMatchObject({ status: 'timed_out' })
    // The native outcome is unknown: the same client request must never launch again.
    expect(await api.submit(authorization, { ...body, clientRequestId: 'crash-1' })).toMatchObject({
      status: 'accepted',
      requestId: firstId
    })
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

  it('converges a lost native start at the turn budget and never relays its late result', async ({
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
    f.advance(DEFAULT_SERVICE_BOT_FINISH_MS + 1)
    expect(await api.result(authorization, requestId)).toMatchObject({ status: 'timed_out' })
    // The slot converges after the turn budget; the old unknown execution itself is never retried.
    expect(await api.submit(authorization, competing)).toMatchObject({ status: 'accepted' })
    await vi.waitFor(() => expect(f.start).toHaveBeenCalledTimes(2))
    // A newer request steers into that conversation instead of opening a second slot.
    expect(
      await api.submit(authorization, { ...body, clientRequestId: 'tg-event-3' })
    ).toMatchObject({ status: 'accepted' })
    await vi.waitFor(() => expect(f.start).toHaveBeenCalledTimes(3))
    expect(f.start.mock.calls[2]![0].sessionId).toBe(f.start.mock.calls[1]![0].sessionId)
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
    if (!address || typeof address === 'string') {
      throw new Error('expected loopback address')
    }
    const origin = `http://127.0.0.1:${address.port}`
    const sent = await fetch(`${origin}/v1/requests`, {
      method: 'POST',
      headers: { 'content-type': 'application/json; charset=UTF-8', authorization },
      body: JSON.stringify(body)
    })
    expect(sent.status).toBe(202)
    const accepted = await sent.json()
    const denied = await fetch(`${origin}/v1/requests/${accepted.requestId}`)
    expect(denied.status).toBe(403)
    const recovered = await fetch(`${origin}/v1/recovery/${body.clientRequestId}`, {
      headers: { authorization }
    })
    expect(await recovered.json()).toEqual(accepted)
    const result = await fetch(`${origin}/v1/requests/${accepted.requestId}`, {
      headers: { authorization }
    })
    expect(result.headers.get('Cache-Control')).toBe('no-store')
    expect(await result.json()).toMatchObject({ status: 'done', text: finalText })
    expect(f.start).toHaveBeenCalledTimes(1)
  })

  it('fences a mapped conversation the native side reports dead before claiming it', async ({
    onTestFinished
  }) => {
    const f = fixture()
    const api = f.make(scratchLedger())
    onTestFinished(api.close)
    const firstId = await acceptedId(api, { ...body, clientRequestId: 'fence-1' })
    await vi.waitFor(() => expect(f.start).toHaveBeenCalledTimes(1))
    const firstSession = f.start.mock.calls[0]![0].sessionId
    f.result.mockResolvedValue({ status: 'done', text: 'first reply' })
    await api.result(authorization, firstId)
    f.acceptsTurn(false)
    await acceptedId(api, { ...body, clientRequestId: 'fence-2', text: 'after death' })
    await vi.waitFor(() => expect(f.start).toHaveBeenCalledTimes(2))
    expect(f.sessionAcceptsTurn).toHaveBeenCalledWith(firstSession)
    expect(f.start.mock.calls[1]![0].sessionId).not.toBe(firstSession)
  })

  it('shares a bounded admission across listeners instead of running one more agent', async ({
    onTestFinished
  }) => {
    const { serviceBotAdmission } = await import('./service-bot-socket')
    const f = fixture()
    const admission = serviceBotAdmission(1)
    const first = serviceBotRequests(scratchLedger(), () => grant, f.backend, f.now, admission)
    onTestFinished(first.close)
    admission.register(first)
    const second = serviceBotRequests(scratchLedger(), () => grant, f.backend, f.now, admission)
    onTestFinished(second.close)
    admission.register(second)
    await acceptedId(first, { ...body, clientRequestId: 'admission-1' })
    expect(
      await second.submit(authorization, { ...body, clientRequestId: 'admission-2' })
    ).toMatchObject({ status: 'busy' })
  })

  it('does not fence a conversation when the native liveness probe itself is unavailable', async ({
    onTestFinished
  }) => {
    const f = fixture()
    const api = f.make(scratchLedger())
    onTestFinished(api.close)
    const firstId = await acceptedId(api, { ...body, clientRequestId: 'probe-1' })
    await vi.waitFor(() => expect(f.start).toHaveBeenCalledTimes(1))
    const firstSession = f.start.mock.calls[0]![0].sessionId
    f.result.mockResolvedValue({ status: 'done', text: 'first reply' })
    await api.result(authorization, firstId)
    // The probe cannot tell (host unavailable): keep the conversation and let the normal
    // timeout/data path decide, rather than fencing a possibly-live session.
    f.sessionAcceptsTurn.mockRejectedValueOnce(new Error('host unavailable'))
    await acceptedId(api, { ...body, clientRequestId: 'probe-2', text: 'probe failed' })
    await vi.waitFor(() => expect(f.start).toHaveBeenCalledTimes(2))
    expect(f.start.mock.calls[1]![0].sessionId).toBe(firstSession)
  })

  it('lapses a stale locked claim before counting the shared admission', async ({
    onTestFinished
  }) => {
    const path = scratchLedger()
    const ledger = serviceBotLedger(path)
    const stale = 1_800_000_000_000
    await ledger.execute({
      kind: 'claim',
      principal: grant.principal,
      clientRequestId: 'stale-locked',
      botId: grant.botId,
      sessionKey: grant.sessionKey,
      expectedSessionId: 'stale-session',
      candidateSessionId: 'stale-session',
      timestamp: stale - 31_000,
      steer: true,
      inputs: [
        'stale-request',
        'stale-locked',
        grant.principal,
        grant.botId,
        grant.sessionKey,
        'stale-session',
        'stale-op',
        'stale-fingerprint',
        'stale-digest',
        stale,
        stale + 90_000,
        stale + 86_400_000
      ]
    })
    await ledger.close()
    const f = fixture()
    const { serviceBotAdmission } = await import('./service-bot-socket')
    const admission = serviceBotAdmission(1)
    const api = serviceBotRequests(path, () => grant, f.backend, f.now, admission)
    onTestFinished(api.close)
    admission.register(api)
    // The stale row's startBy has passed: counting admission must lapse it, not answer busy forever.
    await acceptedId(api, { ...body, clientRequestId: 'after-stale' })
    await vi.waitFor(() => expect(f.start).toHaveBeenCalledTimes(1))
  })

  it('never fences a conversation a live request still owns', async ({ onTestFinished }) => {
    const f = fixture()
    let releaseStart: () => void = () => {}
    f.start.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          releaseStart = resolve
        })
    )
    const api = f.make(scratchLedger())
    onTestFinished(api.close)
    await acceptedId(api, { ...body, clientRequestId: 'owned-1' })
    await vi.waitFor(() => expect(f.start).toHaveBeenCalledTimes(1))
    f.acceptsTurn(false)
    // B steers into A's live conversation while A is still locked; the probe must not run or retire it.
    expect(await api.submit(authorization, { ...body, clientRequestId: 'owned-2' })).toMatchObject({
      status: 'accepted'
    })
    await vi.waitFor(() => expect(f.start).toHaveBeenCalledTimes(2))
    expect(f.start.mock.calls[1]![0].sessionId).toBe(f.start.mock.calls[0]![0].sessionId)
    expect(f.sessionAcceptsTurn).not.toHaveBeenCalled()
    releaseStart()
  })

  it('lapses stale claims when the ledger becomes ready after a restart', async () => {
    const path = scratchLedger()
    const ledger = serviceBotLedger(path)
    const stale = 1_800_000_000_000
    await ledger.execute({
      kind: 'claim',
      principal: grant.principal,
      clientRequestId: 'ready-stale',
      botId: grant.botId,
      sessionKey: grant.sessionKey,
      expectedSessionId: 'ready-session',
      candidateSessionId: 'ready-session',
      timestamp: stale - 31_000,
      steer: true,
      inputs: [
        'ready-request',
        'ready-stale',
        grant.principal,
        grant.botId,
        grant.sessionKey,
        'ready-session',
        'ready-op',
        'ready-fingerprint',
        'ready-digest',
        stale,
        stale + 90_000,
        stale + 86_400_000
      ]
    })
    await ledger.close()
    const reopened = serviceBotLedger(path)
    try {
      expect(await reopened.execute({ kind: 'ready', timestamp: stale })).toBe(true)
      expect(await reopened.execute({ kind: 'locked', timestamp: stale })).toBe(0)
    } finally {
      await reopened.close()
    }
  })

  it('keeps a kept writer mapping when a timed-out settlement would retire it', async ({
    onTestFinished
  }) => {
    const f = fixture()
    const api = f.make(scratchLedger())
    onTestFinished(api.close)
    const firstId = await acceptedId(api, { ...body, clientRequestId: 'kept-timeout-1' })
    await vi.waitFor(() => expect(f.start).toHaveBeenCalledTimes(1))
    const firstSession = f.start.mock.calls[0]![0].sessionId
    f.keepSessions([firstSession])
    f.advance(DEFAULT_SERVICE_BOT_FINISH_MS + 1)
    expect(await api.result(authorization, firstId)).toMatchObject({ status: 'timed_out' })
    // The kept mapping survives the timeout; the next request queues in the same conversation.
    await acceptedId(api, {
      ...body,
      clientRequestId: 'kept-timeout-2',
      text: 'after kept timeout'
    })
    await vi.waitFor(() => expect(f.start).toHaveBeenCalledTimes(2))
    expect(f.start.mock.calls[1]![0].sessionId).toBe(firstSession)
  })

  it('keeps a live conversation mapping after a timeout and steers the next request into it', async ({
    onTestFinished
  }) => {
    const f = fixture()
    const api = f.make(scratchLedger())
    onTestFinished(api.close)
    const firstId = await acceptedId(api, { ...body, clientRequestId: 'live-timeout-1' })
    await vi.waitFor(() => expect(f.start).toHaveBeenCalledTimes(1))
    const firstSession = f.start.mock.calls[0]![0].sessionId
    // The dsh turn is still running: the timeout only expires the request, it does not retire
    // the conversation. The next request proves it alive and warms the same session instead of
    // cold-starting a second agent.
    f.advance(DEFAULT_SERVICE_BOT_FINISH_MS + 1)
    expect(await api.result(authorization, firstId)).toMatchObject({ status: 'timed_out' })
    await acceptedId(api, {
      ...body,
      clientRequestId: 'live-timeout-2',
      text: 'after live timeout'
    })
    await vi.waitFor(() => expect(f.start).toHaveBeenCalledTimes(2))
    expect(f.start.mock.calls[1]![0].sessionId).toBe(firstSession)
    expect(f.sessionAcceptsTurn).toHaveBeenCalledWith(firstSession)
  })

  it('retires a timed-out conversation only when the liveness probe proves it dead', async ({
    onTestFinished
  }) => {
    const f = fixture()
    const api = f.make(scratchLedger())
    onTestFinished(api.close)
    const firstId = await acceptedId(api, { ...body, clientRequestId: 'dead-timeout-1' })
    await vi.waitFor(() => expect(f.start).toHaveBeenCalledTimes(1))
    const firstSession = f.start.mock.calls[0]![0].sessionId
    // Missing / deathEvidence: the probe proves the native conversation is gone.
    f.acceptsTurn(false)
    f.advance(DEFAULT_SERVICE_BOT_FINISH_MS + 1)
    expect(await api.result(authorization, firstId)).toMatchObject({ status: 'timed_out' })
    await acceptedId(api, { ...body, clientRequestId: 'dead-timeout-2', text: 'after death' })
    await vi.waitFor(() => expect(f.start).toHaveBeenCalledTimes(2))
    expect(f.start.mock.calls[1]![0].sessionId).not.toBe(firstSession)
    expect(f.sessionAcceptsTurn).toHaveBeenCalledWith(firstSession)
  })

  it('defaults finishBy to 300s and honors an explicit ORCA_SERVICE_BOT_FINISH_MS', async ({
    onTestFinished
  }) => {
    const previous = process.env.ORCA_SERVICE_BOT_FINISH_MS
    try {
      delete process.env.ORCA_SERVICE_BOT_FINISH_MS
      expect(serviceBotFinishMs({})).toBe(300_000)
      const f = fixture()
      const api = f.make(scratchLedger())
      onTestFinished(api.close)
      const id = await acceptedId(api, { ...body, clientRequestId: 'budget-default' })
      await vi.waitFor(() => expect(f.start).toHaveBeenCalledTimes(1))
      f.advance(120_001)
      expect(await api.result(authorization, id)).toMatchObject({ status: 'pending' })
      f.advance(DEFAULT_SERVICE_BOT_FINISH_MS - 120_001 + 1)
      expect(await api.result(authorization, id)).toMatchObject({ status: 'timed_out' })

      // An explicit budget is honored by the next listener instance.
      process.env.ORCA_SERVICE_BOT_FINISH_MS = '40000'
      expect(serviceBotFinishMs()).toBe(40_000)
      const explicit = fixture()
      const shorter = explicit.make(scratchLedger())
      onTestFinished(shorter.close)
      const shorterId = await acceptedId(shorter, { ...body, clientRequestId: 'budget-explicit' })
      await vi.waitFor(() => expect(explicit.start).toHaveBeenCalledTimes(1))
      explicit.advance(39_999)
      expect(await shorter.result(authorization, shorterId)).toMatchObject({ status: 'pending' })
      explicit.advance(2)
      expect(await shorter.result(authorization, shorterId)).toMatchObject({ status: 'timed_out' })
    } finally {
      if (previous === undefined) {
        delete process.env.ORCA_SERVICE_BOT_FINISH_MS
      } else {
        process.env.ORCA_SERVICE_BOT_FINISH_MS = previous
      }
    }
  })

  it('rejects an invalid ORCA_SERVICE_BOT_FINISH_MS instead of silently using the default', () => {
    expect(() => serviceBotFinishMs({ ORCA_SERVICE_BOT_FINISH_MS: 'nope' })).toThrow(
      'ORCA_SERVICE_BOT_FINISH_MS'
    )
    expect(() => serviceBotFinishMs({ ORCA_SERVICE_BOT_FINISH_MS: '0' })).toThrow()
  })

  it('keeps a kept writer mapping when ready lapses an expired locked execution', async ({
    onTestFinished
  }) => {
    const path = scratchLedger()
    const ledger = serviceBotLedger(path)
    const stale = 1_800_000_000_000
    const requestId = 'kept-ready-request'
    await ledger.execute({
      kind: 'claim',
      principal: grant.principal,
      clientRequestId: 'kept-ready-client',
      botId: grant.botId,
      sessionKey: grant.sessionKey,
      expectedSessionId: 'kept-session',
      candidateSessionId: 'kept-session',
      timestamp: stale - 200_000,
      steer: true,
      inputs: [
        requestId,
        'kept-ready-client',
        grant.principal,
        grant.botId,
        grant.sessionKey,
        'kept-session',
        'kept-ready-op',
        'kept-ready-fingerprint',
        'kept-ready-digest',
        stale - 170_000,
        stale - 80_000,
        stale + 86_400_000
      ]
    })
    expect(
      await ledger.execute({ kind: 'advance', key: requestId, from: 'claimed', to: 'dispatched' })
    ).toBe(true)
    await ledger.close()
    const f = fixture()
    const api = serviceBotRequests(path, () => grant, f.backend, f.now)
    onTestFinished(api.close)
    f.keepSessions(['kept-session'])
    await api.ready()
    await acceptedId(api, { ...body, clientRequestId: 'after-kept-ready' })
    await vi.waitFor(() => expect(f.start).toHaveBeenCalledTimes(1))
    expect(f.start.mock.calls[0]![0].sessionId).toBe('kept-session')
  })

  it('does not retire a mapping when the kept set is unknown (host not ready)', async ({
    onTestFinished
  }) => {
    const path = scratchLedger()
    const ledger = serviceBotLedger(path)
    const stale = 1_800_000_000_000
    const requestId = 'unknown-kept-request'
    await ledger.execute({
      kind: 'claim',
      principal: grant.principal,
      clientRequestId: 'unknown-kept-client',
      botId: grant.botId,
      sessionKey: grant.sessionKey,
      expectedSessionId: 'unknown-kept-session',
      candidateSessionId: 'unknown-kept-session',
      timestamp: stale - 200_000,
      steer: true,
      inputs: [
        requestId,
        'unknown-kept-client',
        grant.principal,
        grant.botId,
        grant.sessionKey,
        'unknown-kept-session',
        'unknown-kept-op',
        'unknown-kept-fingerprint',
        'unknown-kept-digest',
        stale - 170_000,
        stale - 80_000,
        stale + 86_400_000
      ]
    })
    expect(
      await ledger.execute({ kind: 'advance', key: requestId, from: 'claimed', to: 'dispatched' })
    ).toBe(true)
    await ledger.close()
    const f = fixture()
    const backend: ServiceBotBackend = {
      ...f.backend,
      keptSessions: async () => {
        throw new Error('structured host not ready')
      }
    }
    const api = serviceBotRequests(path, () => grant, backend, f.now)
    onTestFinished(api.close)
    await api.ready()
    await acceptedId(api, { ...body, clientRequestId: 'after-unknown-kept' })
    await vi.waitFor(() => expect(f.start).toHaveBeenCalledTimes(1))
    expect(f.start.mock.calls[0]![0].sessionId).toBe('unknown-kept-session')
  })
})

const execution: ServiceBotExecution = {
  botId: grant.botId,
  sessionId: 'sample-session',
  clientMessageId: 'sample-send',
  fingerprint: 'fp'
}
const turnItemId = 'sample-turn'

// A production journal slice (2026-12-12 ~12:38 +08:00, session b6e5c949-…): two WeChat requests
// steered into one running turn. The ids, placements, verdicts and reply are copied from the host
// journal (the reasoning row's wording is shortened); no bot or WeChat identity is included.
// Requests: 457f6fa1 (clientRequestId 0ade74d5-…) first, 2be366ca (clientRequestId 6feced01-…)
// second.
const incidentSession = 'b6e5c949-d6b2-4d2d-a4b6-b4b91e2f454d'
// The first request's body opens its own turn. The steer's handoff submission has a host-minted id
// and carries the second request's id as its `queuedMessageId`; its item is placed in the first
// turn, while the turn that answered it is named by the handoff's own id.
const incidentFirstSend = '1797050284518-1228e961553344e6ba5e7aa4820ce2b1'
const incidentSecondSend = '1797050289463-1afa7aff97de453daca4530cd9988086'
const incidentSteerSend = '1797050324499-25993ec385c84310bcce7944a81aa686'
const incidentProviderTurn = (send: string) =>
  `p:208c5734-4ad5-4cf8-8147-dcd3c4dad010:prompt%3A${send}`
const incidentTurnItem = (send: string) =>
  `legacy:dsh:${incidentSession}:turn-lifecycle%3Ap%3A208c5734-4ad5-4cf8-8147-dcd3c4dad010%3Aprompt%253A${send}`
const incidentProviderMessage = (role: 'reasoning' | 'assistant') =>
  `legacy:dsh:${incidentSession}:item%3Ap%3A208c5734-4ad5-4cf8-8147-dcd3c4dad010%3A208c5734-4ad5-4cf8-8147-dcd3c4dad010%2Fmessage%253A%255B%2522366d95ed-5f5a-464e-8c76-165de35e6773%2522%252C%2522${role}%2522%255D`
const incidentReply = '456\n\n老板，收到啦，数字已准确报给你。喵~'
const incidentFirst: ServiceBotExecution = {
  botId: grant.botId,
  sessionId: incidentSession,
  clientMessageId: incidentFirstSend,
  fingerprint: 'f045d8f19b077bd5139554062b54fbbb2879868c639f230f367c04b36469afdd'
}
const incidentSecond: ServiceBotExecution = {
  botId: grant.botId,
  sessionId: incidentSession,
  clientMessageId: incidentSecondSend,
  fingerprint: '372db6611c05a8cf99001cc492523c3ac71aaf2184a31a9c782288f0f71d7c86'
}

function incidentJournal(): AgentJournalSnapshot {
  return {
    sessionId: incidentSession,
    cursor: { epoch: 'incident-epoch', sequence: 14 },
    submissions: [
      {
        clientMessageId: incidentFirstSend,
        fence: 2,
        payloadFingerprint: incidentFirst.fingerprint,
        dispatchState: 'accepted',
        providerItemId: agentJournalSubmissionKey(incidentFirstSend),
        reason: null,
        submittedAt: 1797050285917,
        resolvedAt: 1797050324539
      },
      {
        clientMessageId: incidentSteerSend,
        fence: 2,
        payloadFingerprint: incidentSecond.fingerprint,
        dispatchState: 'accepted',
        providerItemId: agentJournalSubmissionKey(incidentSteerSend),
        reason: null,
        submittedAt: 1797050324807,
        resolvedAt: 1797050328067,
        queuedMessageId: incidentSecondSend
      }
    ],
    items: [
      item(
        agentJournalSubmissionKey(incidentFirstSend),
        3,
        { kind: 'message', role: 'user', blocks: [{ type: 'text', text: '20秒后回复123' }] },
        { kind: 'thread' }
      ),
      item(
        incidentTurnItem(incidentFirstSend),
        4,
        {
          kind: 'turn',
          turnId: incidentProviderTurn(incidentFirstSend),
          state: 'interrupted',
          outcome: 'cancellation',
          steered: true,
          userItemId: agentJournalSubmissionKey(incidentFirstSend),
          startedAt: 1797050322665,
          requestedAt: 1797050322665,
          completedAt: 1797050326890
        },
        { kind: 'thread' }
      ),
      item(
        agentJournalSubmissionKey(incidentSteerSend),
        8,
        { kind: 'message', role: 'user', blocks: [{ type: 'text', text: '马上回复456' }] },
        { kind: 'turn', turnItemId: incidentTurnItem(incidentFirstSend) }
      ),
      item(
        incidentTurnItem(incidentSteerSend),
        10,
        {
          kind: 'turn',
          turnId: incidentProviderTurn(incidentSteerSend),
          state: 'completed',
          outcome: 'success',
          userItemId: agentJournalSubmissionKey(incidentSteerSend),
          startedAt: 1797050326121,
          requestedAt: 1797050326121,
          completedAt: 1797050329827
        },
        { kind: 'thread' }
      ),
      item(
        incidentProviderMessage('reasoning'),
        13,
        {
          kind: 'message',
          role: 'reasoning',
          blocks: [{ type: 'text', text: 'The latest message is "马上回复456". Reply "456".' }]
        },
        { kind: 'turn', turnItemId: incidentTurnItem(incidentSteerSend) }
      ),
      item(
        incidentProviderMessage('assistant'),
        14,
        { kind: 'message', role: 'assistant', blocks: [{ type: 'text', text: incidentReply }] },
        { kind: 'turn', turnItemId: incidentTurnItem(incidentSteerSend) }
      )
    ]
  }
}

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
        {
          kind: 'turn',
          state: 'completed',
          outcome: 'success',
          turnId: 'provider-turn',
          userItemId
        },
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
      status: 'approval_pending',
      progress: { phase: 'attention', updatedAt: expect.any(Number) }
    })
  })

  it('returns only the final assistant prose of a tool-using turn, never tool output or earlier text', async () => {
    expect(await readServiceBotResult(execution, toolJournal(), async () => null)).toEqual({
      status: 'done',
      text: '图的答案是 42'
    })
    // The provider may end the message on its turn row; a completed turn is still the proof.
    const legacyEnd = toolJournal()
    const legacyFinal = legacyEnd.items.at(-1)!
    if (legacyFinal.body.kind === 'message') {
      delete legacyFinal.body.completedAt
    }
    expect(await readServiceBotResult(execution, legacyEnd, async () => null)).toEqual({
      status: 'done',
      text: '图的答案是 42'
    })
    expect(await readServiceBotResult(execution, toolJournal(), async () => 'permission')).toEqual({
      status: 'approval_pending',
      progress: { phase: 'attention', updatedAt: expect.any(Number) }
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
    const last = mixed.items.at(-1)!
    if (last.body.kind === 'message') {
      last.body.blocks = [{ type: 'image-ref', path: '/tmp/photo.png' }]
    }
    expect(await readServiceBotResult(execution, mixed, async () => null)).toEqual({
      status: 'result_unavailable',
      settled: true
    })
  })

  it('rejects a shortened reply and wrong fingerprint, and attributes a shared turn to its newest send', async () => {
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
    // Two sends answered by one completed turn: only the newest owns its final text; the earlier
    // send was absorbed into it and settles terminal as superseded.
    const shared = journal()
    const other: AgentJournalSubmission = {
      ...shared.submissions[0]!,
      clientMessageId: 'another-send',
      answeredInTurn: { turnItemId, via: 'steer' }
    }
    shared.submissions.push(other)
    expect(await readServiceBotResult(execution, shared, async () => null)).toEqual({
      status: 'superseded'
    })
    const newer: ServiceBotExecution = { ...execution, clientMessageId: 'another-send' }
    expect(await readServiceBotResult(newer, shared, async () => null)).toEqual({
      status: 'done',
      text: finalText
    })
  })

  it('treats a turn cut short to take a newer request as superseded, never as a reply', async () => {
    const cancelled = journal()
    const cancelledTurn = cancelled.items[1]!.body
    if (cancelledTurn.kind === 'turn') {
      cancelledTurn.state = 'interrupted'
      cancelledTurn.outcome = 'cancellation'
      cancelledTurn.steered = true
    }
    expect(await readServiceBotResult(execution, cancelled, async () => null)).toEqual({
      status: 'superseded'
    })
    // A plain Stop or failure is not a supersede.
    const stopped = journal()
    const stoppedTurn = stopped.items[1]!.body
    if (stoppedTurn.kind === 'turn') {
      stoppedTurn.state = 'interrupted'
      stoppedTurn.outcome = 'cancellation'
    }
    expect(await readServiceBotResult(execution, stopped, async () => null)).toEqual({
      status: 'failed'
    })
  })

  it('keeps an unplaced send pending and reads a legacy end from its turn', async () => {
    // Neither a queued card nor a handoff row is visible yet: the send may still land, so it must
    // never settle as unavailable.
    const unsent = { ...journal(), submissions: [] }
    expect(await readServiceBotResult(execution, unsent, async () => null)).toEqual({
      status: 'pending',
      progress: { phase: 'queued', updatedAt: expect.any(Number) }
    })
    // A provider may leave the message's own end out; the completed turn is still the proof.
    const legacyEnd = journal()
    const reply = legacyEnd.items[2]!.body
    if (reply.kind === 'message') {
      delete reply.completedAt
    }
    expect(await readServiceBotResult(execution, legacyEnd, async () => null)).toEqual({
      status: 'done',
      text: finalText
    })
    // Until that turn completes, no text is returned even if a message row is complete.
    const running = journal()
    const turn = running.items[1]!.body
    if (turn.kind === 'turn') {
      turn.state = 'running'
    }
    expect(await readServiceBotResult(execution, running, async () => null)).toMatchObject({
      status: 'pending',
      progress: { phase: 'working', preview: 'different turn' }
    })
  })
})

describe('service bot steer result attribution (production journal slice)', () => {
  it('reads the older request as superseded and the steered request as its own 456 reply', async () => {
    const slice = incidentJournal()
    const first = await readServiceBotResult(incidentFirst, slice, async () => null)
    const second = await readServiceBotResult(incidentSecond, slice, async () => null)
    // The older turn was cut only to take the newer request: its terminal is never the 456 reply.
    expect(first).toEqual({ status: 'superseded' })
    // The steer's handoff submission has the host's id; the turn it opened is named by that id,
    // so the second request must claim it and return its own final prose, not time out.
    expect(second).toEqual({ status: 'done', text: incidentReply })
    expect([first.status, second.status]).not.toContain('result_unavailable')
  })

  it('settles an older send as superseded when its cancelled turn is only shared, never unavailable', async () => {
    const slice = incidentJournal()
    // Without the steer's own turn there is nothing to hand the newer send to: the older send can
    // only be placed in the shared turn, whose steered cancellation still settles as superseded.
    slice.items = slice.items.filter(
      (entry) =>
        entry.itemId !== incidentTurnItem(incidentSteerSend) &&
        !(
          entry.turnScope?.kind === 'turn' &&
          entry.turnScope.turnItemId === incidentTurnItem(incidentSteerSend)
        )
    )
    expect(await readServiceBotResult(incidentFirst, slice, async () => null)).toEqual({
      status: 'superseded'
    })
  })
})

it('opens one visible external conversation per scoped chat and keeps later turns in it', async () => {
  const folderWorkspaceId = 'dedicated-bot-workspace'
  const bot = { id: grant.botId, folderWorkspaceId, agent: 'dsh', paused: false }
  const runtime = {
    parts: { bots: { records: { enabled: () => true, list: () => [bot] } } }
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
      text: 'first',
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
    'second',
    expect.objectContaining({ externalService: true, messageId: 'second-send', steer: true })
  )
  // A listener that turned steering off keeps the queue-only delivery, images included.
  const queueOnly = nativeServiceBotBackend(
    runtime,
    () => ({ botId: grant.botId, folderWorkspaceId }),
    async () => {},
    join(mkdtempSync(join(tmpdir(), 'orca-bot-media-')), 'media'),
    'WeChat',
    false
  )
  await queueOnly.start(
    { ...execution, clientMessageId: 'third-send' },
    'third',
    [png],
    () => permitted
  )
  const third = sendToSession.mock.calls.at(-1)
  expect(third?.[3]).toMatchObject({
    externalService: true,
    messageId: 'third-send',
    steer: false
  })
  expect(third?.[3]?.images?.[0]?.path).toMatch(/\.png$/)
  permitted = false
  expect(call?.[3]?.beforeDelivery?.()).toBe(false)
})

it('verifies ownership before reading the conversation turn', async () => {
  const folderWorkspaceId = 'dedicated-bot-workspace'
  const bot = { id: grant.botId, folderWorkspaceId, agent: 'dsh', paused: false }
  const runtime = {
    parts: { bots: { records: { enabled: () => true, list: () => [bot] } } }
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

it('treats a kept writer as alive even with prior death evidence, and a missing or replaced one as dead', async () => {
  const folderWorkspaceId = 'dedicated-bot-workspace'
  const bot = { id: grant.botId, folderWorkspaceId, agent: 'dsh', paused: false }
  const runtime = {
    parts: { bots: { records: { enabled: () => true, list: () => [bot] } } }
  } as unknown as Parameters<typeof nativeServiceBotBackend>[0]
  const mediaDir = join(mkdtempSync(join(tmpdir(), 'orca-bot-probe-')), 'media')
  const backend = nativeServiceBotBackend(
    runtime,
    () => ({ botId: grant.botId, folderWorkspaceId }),
    async () => {},
    mediaDir
  )
  const host = (store: unknown) =>
    ({ deps: { store } }) as unknown as Awaited<
      ReturnType<typeof requireStructuredHostUnlessShuttingDown>
    >
  const probe = async (store: unknown) => {
    vi.mocked(requireStructuredHostUnlessShuttingDown).mockResolvedValueOnce(host(store))
    return backend.sessionAcceptsTurn!.call(backend, 'probe-session')
  }
  const death = { kind: 'release', at: 1 }
  expect(
    await probe({
      getConversation: () => ({ ownerObservation: { deathEvidence: death } }),
      replacedRuntime: () => ({ fence: 2, kept: true })
    })
  ).toBe(true)
  expect(await probe({ getConversation: () => undefined, replacedRuntime: () => undefined })).toBe(
    false
  )
  expect(
    await probe({
      getConversation: () => ({ ownerObservation: { deathEvidence: null } }),
      replacedRuntime: () => ({ fence: 2 })
    })
  ).toBe(false)
  expect(
    await probe({
      getConversation: () => ({ ownerObservation: { deathEvidence: death } }),
      replacedRuntime: () => ({ fence: 2 })
    })
  ).toBe(false)
  expect(
    await probe({
      getConversation: () => ({ ownerObservation: {} }),
      replacedRuntime: () => undefined
    })
  ).toBe(true)
  vi.mocked(requireStructuredHostUnlessShuttingDown).mockRejectedValueOnce(
    new Error('structured_sessions_shutting_down')
  )
  expect(await backend.sessionAcceptsTurn!('probe-session')).toBe(true)
})

it('reads the kept set fresh on every call so a late kept attach is not cached away', async () => {
  const folderWorkspaceId = 'dedicated-bot-workspace'
  const bot = { id: grant.botId, folderWorkspaceId, agent: 'dsh', paused: false }
  const runtime = {
    parts: { bots: { records: { enabled: () => true, list: () => [bot] } } }
  } as unknown as Parameters<typeof nativeServiceBotBackend>[0]
  const mediaDir = join(mkdtempSync(join(tmpdir(), 'orca-bot-kept-')), 'media')
  let kept = false
  const store = {
    listRecords: () => [{ sessionId: 'late-kept' }],
    replacedRuntime: () => (kept ? { fence: 1, kept: true } : undefined)
  }
  vi.mocked(requireStructuredHostUnlessShuttingDown).mockResolvedValue({
    deps: { store }
  } as unknown as Awaited<ReturnType<typeof requireStructuredHostUnlessShuttingDown>>)
  const backend = nativeServiceBotBackend(
    runtime,
    () => ({ botId: grant.botId, folderWorkspaceId }),
    async () => {},
    mediaDir
  )
  expect(await backend.keptSessions!()).toEqual([])
  kept = true
  expect(await backend.keptSessions!()).toEqual(['late-kept'])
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

describe('session reset', () => {
  const resetBody = { version: 1 as const, botId: grant.botId }

  async function submitAndSettle(
    api: ReturnType<typeof serviceBotRequests>,
    f: ReturnType<typeof fixture>,
    input: Record<string, unknown>
  ): Promise<string> {
    const accepted = await api.submit(authorization, input)
    expect(accepted).toMatchObject({ status: 'accepted' })
    if (!('requestId' in accepted)) {
      throw new Error('expected accepted request')
    }
    f.result.mockResolvedValue({ status: 'done', text: 'ok' })
    expect(await api.result(authorization, accepted.requestId)).toMatchObject({ status: 'done' })
    return accepted.requestId
  }

  it('rotates the mapping, keeps the old native session, and resets idempotently', async ({
    onTestFinished
  }) => {
    const path = scratchLedger()
    const f = fixture()
    const api = f.make(path)
    onTestFinished(api.close)
    expect(await api.reset(authorization, resetBody)).toMatchObject({ status: 'reset', pruned: 0 })
    await submitAndSettle(api, f, body)
    await vi.waitFor(() => expect(f.start).toHaveBeenCalledTimes(1))
    const firstSession = f.start.mock.calls[0]![0].sessionId
    expect(await api.reset(authorization, resetBody)).toMatchObject({ status: 'reset' })
    await submitAndSettle(api, f, { ...body, clientRequestId: 'tg-event-2' })
    await vi.waitFor(() => expect(f.start).toHaveBeenCalledTimes(2))
    expect(f.start.mock.calls[1]![0].sessionId).not.toBe(firstSession)
    expect(await api.reset(undefined, resetBody)).toMatchObject({ status: 'forbidden' })
    expect(await api.reset(authorization, { ...resetBody, botId: 'other' })).toMatchObject({
      status: 'forbidden'
    })
    expect(await api.reset(authorization, { version: 1 })).toMatchObject({ status: 'invalid' })
  })

  it('prunes the oldest session before a sixth one can be opened', async ({ onTestFinished }) => {
    const path = scratchLedger()
    const f = fixture()
    const api = f.make(path)
    onTestFinished(api.close)
    const ledger = serviceBotLedger(path)
    onTestFinished(ledger.close)
    for (let index = 0; index < 5; index += 1) {
      if (index > 0) {
        expect(await api.reset(authorization, resetBody)).toMatchObject({ status: 'reset' })
      }
      await submitAndSettle(api, f, { ...body, clientRequestId: `tg-event-${index}` })
      await vi.waitFor(() => expect(f.start).toHaveBeenCalledTimes(index + 1))
      f.advance(1000)
    }
    const before = await ledger.execute<{ sessionId: string }[]>({
      kind: 'sessions',
      principal: grant.principal,
      botId: grant.botId
    })
    expect(before).toHaveLength(5)
    expect(await api.reset(authorization, resetBody)).toMatchObject({ status: 'reset', pruned: 1 })
    expect(f.deleteSession).toHaveBeenCalledTimes(1)
    expect(f.deleteSession.mock.calls[0]![0]).toBe(before[0]!.sessionId)
    const after = await ledger.execute<{ sessionId: string }[]>({
      kind: 'sessions',
      principal: grant.principal,
      botId: grant.botId
    })
    expect(after).toHaveLength(4)
    await submitAndSettle(api, f, { ...body, clientRequestId: 'tg-event-6' })
    await vi.waitFor(() => expect(f.start).toHaveBeenCalledTimes(6))
    const final = await ledger.execute<{ sessionId: string }[]>({
      kind: 'sessions',
      principal: grant.principal,
      botId: grant.botId
    })
    expect(final).toHaveLength(5)
  })

  it('aborts the reset when deleting the oldest native session is refused', async ({
    onTestFinished
  }) => {
    const path = scratchLedger()
    const f = fixture()
    const api = f.make(path)
    onTestFinished(api.close)
    const ledger = serviceBotLedger(path)
    onTestFinished(ledger.close)
    for (let index = 0; index < 5; index += 1) {
      if (index > 0) {
        await api.reset(authorization, resetBody)
      }
      await submitAndSettle(api, f, { ...body, clientRequestId: `tg-refused-${index}` })
      await vi.waitFor(() => expect(f.start).toHaveBeenCalledTimes(index + 1))
    }
    f.deleteSession.mockResolvedValue('refused')
    expect(await api.reset(authorization, resetBody)).toMatchObject({ status: 'conflict' })
    const sessions = await ledger.execute<{ sessionId: string }[]>({
      kind: 'sessions',
      principal: grant.principal,
      botId: grant.botId
    })
    expect(sessions).toHaveLength(5)
  })

  it('returns conflict while the current conversation still owns a turn', async ({
    onTestFinished
  }) => {
    const path = scratchLedger()
    const f = fixture()
    const api = f.make(path)
    onTestFinished(api.close)
    expect(await api.submit(authorization, body)).toMatchObject({ status: 'accepted' })
    expect(await api.reset(authorization, resetBody)).toMatchObject({ status: 'conflict' })
    expect(f.deleteSession).not.toHaveBeenCalled()
  })
})
