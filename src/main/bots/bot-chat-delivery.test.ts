import { describe, expect, it, vi } from 'vitest'
import type { StructuredAgentTurnHost } from '../runtime/orchestration/turn-delivery/send-agent-turn'
import type { BotChatHost } from './chats/bot-chat-session'
import { deliver } from './chats/bot-chat-delivery'

type SentMutation = Parameters<StructuredAgentTurnHost['send']>[1]

/** A host that records the mutation each send admits; a queued receipt answers immediately. */
function harness() {
  const messages: SentMutation[] = []
  const send = vi.fn(async (_caller: unknown, message: SentMutation) => {
    messages.push(message)
    const id = message.envelope.clientOperationId
    return {
      ok: true as const,
      value: {
        clientMessageId: id,
        queued: { messageId: id, position: messages.length - 1, state: 'waiting' as const }
      }
    }
  })
  const turnHost = {
    send,
    waitForSendSettlement: vi.fn(async () => ({ value: undefined }))
  } as unknown as StructuredAgentTurnHost
  const host = {
    deps: {
      store: { requireWritableRecord: () => ({ lease: { runtimeFence: 7 } }) }
    }
  } as unknown as Pick<BotChatHost, 'deps'>
  return { host, turnHost, messages }
}

describe('bot chat delivery', () => {
  it('keeps an ordinary bot send in the chat queue', async () => {
    const h = harness()
    const delivered = await deliver(h.host, h.turnHost, 'bot-1', 'session-1', 'hello')
    expect(h.messages[0]?.delivery).toBe('queue-if-active')
    expect(delivered.sessionId).toBe('session-1')
    expect(delivered.outcome.kind).toBe('queued')
  })

  it('steers an opted-in listener send without changing its body fingerprint', async () => {
    const h = harness()
    const queued = await deliver(h.host, h.turnHost, 'bot-1', 'session-1', 'hello', undefined, {
      externalService: true
    })
    const steered = await deliver(h.host, h.turnHost, 'bot-1', 'session-1', 'hello', undefined, {
      externalService: true,
      steer: true
    })
    // No delivery field means the host evaluates the send now, ahead of a running turn.
    expect(h.messages[0]?.delivery).toBe('queue-if-active')
    expect(h.messages[1]?.delivery).toBeUndefined()
    // Steering is transport intent: the body-only fingerprint a retry matches stays identical.
    expect(steered.fingerprint).toBe(queued.fingerprint)
  })

  it('sends two busy-session requests as distinct steers with images together', async () => {
    const h = harness()
    const first = await deliver(
      h.host,
      h.turnHost,
      'bot-1',
      'session-1',
      '20秒后回复123',
      undefined,
      {
        externalService: true,
        steer: true
      }
    )
    const second = await deliver(
      h.host,
      h.turnHost,
      'bot-1',
      'session-1',
      '马上回复456',
      undefined,
      {
        externalService: true,
        steer: true,
        images: [{ path: '/tmp/steer.png' }]
      }
    )
    expect(h.messages.map((message) => message.delivery)).toEqual([undefined, undefined])
    expect(h.messages[0]?.envelope.clientOperationId).not.toBe(
      h.messages[1]?.envelope.clientOperationId
    )
    expect(first.fingerprint).not.toBe(second.fingerprint)
    // The image rides the same steered body as the text, so both reach the agent in one turn.
    expect(h.messages[1]?.body.blocks).toContainEqual({
      type: 'image-ref',
      path: '/tmp/steer.png'
    })
  })

  it('keeps queueing when a listener turned steering off', async () => {
    const h = harness()
    await deliver(h.host, h.turnHost, 'bot-1', 'session-1', 'hold this', undefined, {
      externalService: true,
      steer: false
    })
    expect(h.messages[0]?.delivery).toBe('queue-if-active')
  })
})
