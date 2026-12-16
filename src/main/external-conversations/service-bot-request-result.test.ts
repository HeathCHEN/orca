import { describe, expect, it } from 'vitest'
import type {
  AgentJournalRenderItem,
  AgentJournalSnapshot
} from '../../shared/agent-session/journal/agent-session-journal-types'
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

// Production journal slice (2026-12-16 14:52 +08:00, session 9f4eb218-…): two WeChat requests
// steered into the same completed Claude turn. Both submissions record answeredInTurn.via=steer;
// the second request arrived through a queued handoff whose queuedMessageId names its draft.
const incidentSession = '9f4eb218-1f4c-4859-a3d7-f1e3f37d5e81'
const incidentClient = 'e1d2fe62-398e-4736-9ebf-a2823baa3574'
const incidentTurn = `legacy:claude:${incidentClient}:turn-lifecycle%3A1fe97612-6ed3-4e46-a29e-702afc1cbc6f`
const incidentFirstSend = '1797403919298-db3e51257fe349108f4b66db78de4662'
const incidentSecondDraft = '1797403927110-4ffd9c033fe74a29bb86bca89a1c02b3'
const incidentSecondHandoff = '1797403937219-384365312b3a4b57aef8336e7c604abf'
const incidentFirstFingerprint = 'a411b3049fbec70a34313e2e271cb6794f2dfffce0a7f48623e1e48c6219cb2d'
const incidentSecondFingerprint = 'cf6b3a66cfb8c43d4fba92f637ba8b641d43ec2acb359634bb5b071a7e184e17'
const incidentReply = '嫂子，翻译完成！质检通过了。'
const incidentFirst: ServiceBotExecution = {
  botId: 'bot-1',
  sessionId: incidentSession,
  clientMessageId: incidentFirstSend,
  fingerprint: incidentFirstFingerprint
}
const incidentSecond: ServiceBotExecution = {
  botId: 'bot-1',
  sessionId: incidentSession,
  clientMessageId: incidentSecondDraft,
  fingerprint: incidentSecondFingerprint
}

function journalItem(
  itemId: string,
  sequence: number,
  body: AgentJournalRenderItem['body'],
  turnScope: AgentJournalRenderItem['turnScope']
): AgentJournalRenderItem {
  return { itemId, sequence, revision: 1, observedAt: sequence, body, turnScope }
}

function incidentJournal(completed = true): AgentJournalSnapshot {
  const turnScope = { kind: 'turn' as const, turnItemId: incidentTurn }
  return {
    sessionId: incidentSession,
    cursor: { epoch: 'incident-epoch', sequence: 12 },
    submissions: [
      {
        clientMessageId: incidentFirstSend,
        fence: 2,
        payloadFingerprint: incidentFirstFingerprint,
        dispatchState: 'accepted',
        providerItemId: `claude:${incidentClient}:040a1df2-b5b0-431e-b78e-6926cb758e3b`,
        reason: null,
        submittedAt: 1797403920239,
        resolvedAt: 1797403937163,
        submittedSequence: 71,
        answeredInTurn: { turnItemId: incidentTurn, via: 'steer' }
      },
      {
        clientMessageId: incidentSecondHandoff,
        fence: 2,
        payloadFingerprint: incidentSecondFingerprint,
        dispatchState: 'accepted',
        providerItemId: `claude:${incidentClient}:02497511-ea53-41c3-86bd-60d4cc1e13db`,
        reason: null,
        submittedAt: 1797403937618,
        resolvedAt: 1797403943755,
        submittedSequence: 82,
        queuedMessageId: incidentSecondDraft,
        answeredInTurn: { turnItemId: incidentTurn, via: 'steer' }
      }
    ],
    items: [
      journalItem(
        incidentTurn,
        73,
        {
          kind: 'turn',
          turnId: '1fe97612-6ed3-4e46-a29e-702afc1cbc6f',
          state: completed ? 'completed' : 'running',
          ...(completed ? { outcome: 'success' as const, completedAt: 1797403969184 } : {}),
          userItemId: incidentTurn,
          startedAt: 1797403925937
        },
        { kind: 'thread' }
      ),
      journalItem(
        `orca:${incidentFirstSend}`,
        78,
        { kind: 'message', role: 'user', blocks: [{ type: 'text', text: '对比我翻译的日文原文' }] },
        turnScope
      ),
      journalItem(
        `claude:${incidentClient}:block%3Amsg_first%3A1`,
        81,
        {
          kind: 'message',
          role: 'assistant',
          blocks: [{ type: 'text', text: '好嘞！我仔细对比一下' }]
        },
        turnScope
      ),
      journalItem(
        `orca:${incidentSecondHandoff}`,
        83,
        { kind: 'message', role: 'user', blocks: [{ type: 'text', text: '翻译成中文' }] },
        turnScope
      ),
      journalItem(
        `claude:${incidentClient}:block%3Amsg_second%3A1`,
        98,
        {
          kind: 'message',
          role: 'assistant',
          blocks: [{ type: 'text', text: '好嘞，我给嫂子翻译一遍：……' }]
        },
        turnScope
      ),
      journalItem(
        `orca:claude-tool%3A${incidentClient}%3Atooluse_qa`,
        101,
        {
          kind: 'tool-call',
          name: 'Bash',
          input: { command: 'bun cli.ts qa --cat WF猫' },
          state: 'completed',
          output: { head: '✅ 译后一致性检查通过', byteLength: 22, digest: 'd', truncated: false }
        },
        turnScope
      ),
      journalItem(
        `claude:${incidentClient}:block%3Amsg_second%3A2`,
        103,
        { kind: 'message', role: 'assistant', blocks: [{ type: 'text', text: incidentReply }] },
        turnScope
      )
    ]
  }
}

describe('readServiceBotResult for two Claude sends sharing one turn', () => {
  it('gives the completed reply only to the newer queued-handoff send and supersedes the older one', async () => {
    const journal = incidentJournal()
    expect(structuredAgentSessionSendTurn(journal, incidentFirst).kind).toBe('shared')
    expect(structuredAgentSessionSendTurn(journal, incidentSecond).kind).toBe('shared')
    await expect(readServiceBotResult(incidentFirst, journal, asking)).resolves.toEqual({
      status: 'superseded'
    })
    await expect(readServiceBotResult(incidentSecond, journal, asking)).resolves.toEqual({
      status: 'done',
      text: incidentReply
    })
  })

  it('still answers the sole send of a shared completed turn', async () => {
    const journal = incidentJournal()
    journal.submissions = journal.submissions.filter(
      (submission) => submission.clientMessageId === incidentSecondHandoff
    )
    await expect(readServiceBotResult(incidentSecond, journal, asking)).resolves.toEqual({
      status: 'done',
      text: incidentReply
    })
  })

  it('supersedes the older send while the shared turn is still running', async () => {
    const journal = incidentJournal(false)
    await expect(readServiceBotResult(incidentFirst, journal, asking)).resolves.toEqual({
      status: 'superseded'
    })
    await expect(readServiceBotResult(incidentSecond, journal, asking)).resolves.toMatchObject({
      status: 'pending'
    })
  })
})
