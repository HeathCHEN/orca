import { describe, expect, it } from 'vitest'
import type { AgentJournalSnapshot } from '../../shared/agent-session/journal/agent-session-journal-types'
import { structuredAgentSessionSendTurn } from '../../shared/structured-agent-session-send-turn'
import type { ServiceBotExecution } from './service-bot-requests'
import { readServiceBotResult } from './service-bot-request-result'

// Claude records a delivered send that joined a turn as `steer`, so even a completed send that
// opened no turn of its own is placed `shared`: a real session's rows, reduced to the fields read.
const SESSION = 'session-claude'
const CLIENT = 'client-1'
const TURN_ITEM = 'legacy:claude:conversation-1:turn-lifecycle%3Aturn-1'
const ASSISTANT_ITEM = 'claude:conversation-1:block%3Amsg-1'
const FINGERPRINT = 'f'.repeat(64)

function snapshot(fingerprint = FINGERPRINT): AgentJournalSnapshot {
  return {
    sessionId: SESSION,
    cursor: { epoch: 'epoch-1', sequence: 3 },
    items: [
      {
        itemId: `orca:${CLIENT}`,
        revision: 0,
        sequence: 1,
        observedAt: 1,
        body: {
          kind: 'message',
          role: 'user',
          blocks: [{ type: 'text', text: '把这段翻成日语' }]
        },
        turnScope: { kind: 'thread' }
      },
      {
        itemId: TURN_ITEM,
        revision: 1,
        sequence: 2,
        observedAt: 2,
        body: {
          kind: 'turn',
          turnId: 'turn-1',
          state: 'completed',
          outcome: 'success',
          userItemId: TURN_ITEM,
          startedAt: 1,
          completedAt: 2
        },
        turnScope: { kind: 'thread' }
      },
      {
        itemId: ASSISTANT_ITEM,
        revision: 1,
        sequence: 3,
        observedAt: 3,
        body: {
          kind: 'message',
          role: 'assistant',
          blocks: [{ type: 'text', text: 'この段落を日本語に翻訳しました。' }]
        },
        turnScope: { kind: 'turn', turnItemId: TURN_ITEM }
      }
    ],
    submissions: [
      {
        clientMessageId: CLIENT,
        fence: 2,
        payloadFingerprint: fingerprint,
        dispatchState: 'accepted',
        providerItemId: 'claude:conversation-1:item-1',
        reason: null,
        submittedAt: 1,
        resolvedAt: 2,
        answeredInTurn: { turnItemId: TURN_ITEM, via: 'steer' }
      }
    ]
  }
}

const execution: ServiceBotExecution = {
  botId: 'bot-1',
  sessionId: SESSION,
  clientMessageId: CLIENT,
  fingerprint: FINGERPRINT
}
const asking = async () => null

describe('readServiceBotResult for a shared Claude turn', () => {
  it('reads the final text of a completed shared turn', async () => {
    const journal = snapshot()
    // The production placement: a steer-joined turn never reads as the send's own.
    expect(structuredAgentSessionSendTurn(journal, execution).kind).toBe('shared')
    await expect(readServiceBotResult(execution, journal, asking)).resolves.toEqual({
      status: 'done',
      text: 'この段落を日本語に翻訳しました。'
    })
  })

  it('never answers a send whose stored payload is not the one it submitted', async () => {
    await expect(
      readServiceBotResult(execution, snapshot('a'.repeat(64)), asking)
    ).resolves.toEqual({ status: 'result_unavailable' })
  })
})
