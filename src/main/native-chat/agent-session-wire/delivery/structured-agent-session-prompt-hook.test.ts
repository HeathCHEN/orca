import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AgentJournalMessageItem } from '../../../../shared/agent-session/journal/agent-session-journal-types'
import type { AgentSessionHandoverContext } from '../host/structured-agent-session-host-types'
import { setPluginHookRunner } from '../../../plugins/hooks/plugin-hook-dispatch'
import {
  REST_TEST_CALLER,
  createRestTestRig,
  restTestSend,
  type RestTestRig
} from '../host/testing/structured-agent-session-rest-test-rig.test-fixture'
import {
  HOST_TEST_SESSION as SESSION,
  hostTestAttachParams
} from '../host/testing/structured-agent-session-host-test-data.test-fixture'
import { dispatchSafely } from './structured-agent-session-handover-dispatch'

async function foundRestTestChat(rig: RestTestRig): Promise<void> {
  const attached = await rig.host.attach(REST_TEST_CALLER, hostTestAttachParams(null))
  if (!attached.ok) {
    throw new Error(`attach refused: ${attached.refusal.code}`)
  }
  await rig.store.setSessionTabVisibility(SESSION, true)
  const sent = await rig.host.send(REST_TEST_CALLER, restTestSend('hello', attached.fence))
  if (!sent.ok) {
    throw new Error(`send refused: ${sent.refusal.code}`)
  }
  await vi.waitFor(() => expect(rig.adapter.dispatch).toHaveBeenCalled())
}

const message = (text: string): AgentJournalMessageItem => ({
  kind: 'message',
  role: 'user',
  blocks: [{ type: 'text', text }]
})

const accepted = {
  state: 'accepted' as const,
  providerIdentity: { provider: 'dsh', threadId: 'thread-1', turnId: 'turn-1', ordinal: 1 }
}

afterEach(() => {
  setPluginHookRunner(null)
})

async function send(body: AgentJournalMessageItem, own = body) {
  const dispatched: Parameters<AgentSessionHandoverContext['adapter']['dispatch']>[0][] = []
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: dispatchSafely reads only the handover fields and the adapter
  const ctx = {
    sessionId: 'session-1',
    fence: 1,
    record: () => ({ provider: 'dsh', location: { workspaceId: 'workspace-1' } }),
    turnContext: {
      plan: async () => null,
      botOfWorkspace: (workspaceId: string) => (workspaceId === 'workspace-1' ? 'bot-1' : null)
    },
    failureTextContext: { agentName: 'DSH' },
    adapter: {
      dispatch: async (input: (typeof dispatched)[number]) => {
        dispatched.push(input)
        return accepted
      }
    }
  } as unknown as AgentSessionHandoverContext
  const outcome = await dispatchSafely(
    ctx,
    { clientMessageId: 'message-1' },
    body,
    own,
    1,
    undefined,
    false,
    () => true,
    async () => own
  )
  return { outcome, dispatched }
}

describe('agent.prompt.before on structured session dispatch', () => {
  it('gives a plugin agent, session, workspace, bot and prompt and applies its rewrite', async () => {
    const seen: unknown[] = []
    setPluginHookRunner({
      wants: (event) => event === 'agent.prompt.before',
      run: async (_event, payload) => {
        seen.push(payload)
        const current = payload as { prompt: string }
        return {
          kind: 'continue',
          payload: { ...current, prompt: `【自动预取线索】\n${current.prompt}\n\n` }
        }
      }
    })
    const body = message('打开空调')
    const { dispatched } = await send(body)
    expect(seen[0]).toMatchObject({
      agent: 'dsh',
      sessionId: 'session-1',
      workspaceId: 'workspace-1',
      botId: 'bot-1',
      prompt: '打开空调',
      inputKind: 'driving'
    })
    expect(dispatched[0]?.body.blocks).toEqual([
      { type: 'text', text: '【自动预取线索】\n打开空调\n\n' }
    ])
  })

  it('leaves Orca context blocks and prependedContext intact when rewriting the own prompt', async () => {
    setPluginHookRunner({
      wants: (event) => event === 'agent.prompt.before',
      run: async (_event, payload) => {
        const current = payload as { prompt: string }
        return { kind: 'continue', payload: { ...current, prompt: `PREFIX ${current.prompt}` } }
      }
    })
    const own = message('打开空调')
    const body: AgentJournalMessageItem = {
      ...own,
      blocks: [{ type: 'text', text: 'Orca context' }, ...own.blocks]
    }
    const { dispatched } = await send(body, own)
    expect(dispatched[0]?.prependedContext).toEqual({ blocks: 1 })
    expect(dispatched[0]?.body.blocks).toEqual([
      { type: 'text', text: 'Orca context' },
      { type: 'text', text: 'PREFIX 打开空调' }
    ])
  })

  it('marks a message from another agent as orchestration and leaves unchanged prompts alone', async () => {
    let inputKind = ''
    setPluginHookRunner({
      wants: (event) => event === 'agent.prompt.before',
      run: async (_event, payload) => {
        inputKind = (payload as { inputKind: string }).inputKind
        return { kind: 'continue', payload }
      }
    })
    const own = {
      ...message('来自协调者'),
      from: { kind: 'agent' as const, senders: [], orchestration: null }
    }
    const { dispatched } = await send(own)
    expect(inputKind).toBe('orchestration')
    expect(dispatched[0]?.body).toBe(own)
    expect(dispatched[0]?.body.blocks).toEqual([{ type: 'text', text: '来自协调者' }])
  })

  it('skips slash commands and image-only messages', async () => {
    let called = 0
    setPluginHookRunner({
      wants: (event) => event === 'agent.prompt.before',
      run: async (_event, payload) => {
        called += 1
        return { kind: 'continue', payload }
      }
    })
    await send(message('/compact'))
    const imageOnly: AgentJournalMessageItem = {
      kind: 'message',
      role: 'user',
      blocks: [{ type: 'image-ref', path: 'C:\\tmp\\a.png' }]
    }
    await send(imageOnly)
    expect(called).toBe(0)
  })

  it('turns a plugin denial into a rejected, never-delivered send without calling the adapter', async () => {
    setPluginHookRunner({
      wants: (event) => event === 'agent.prompt.before',
      run: async () => ({ kind: 'deny', pluginKey: 'local.guard', reason: 'not allowed' })
    })
    const { outcome, dispatched } = await send(message('打开空调'))
    expect(dispatched).toEqual([])
    expect(outcome).toMatchObject({ state: 'rejected' })
    if (outcome.state === 'rejected') {
      expect(outcome.rejection.kind).toBe('notDelivered')
    }
  })

  it('runs through the real host chat send path with session, workspace and bot identity', async () => {
    const rig = await createRestTestRig({
      turnContext: {
        plan: async () => null,
        botOfWorkspace: (workspaceId: string) => (workspaceId === 'workspace-1' ? 'bot-1' : null)
      }
    })
    try {
      const seen: unknown[] = []
      setPluginHookRunner({
        wants: (event) => event === 'agent.prompt.before',
        run: async (_event, payload) => {
          seen.push(payload)
          const current = payload as { prompt: string }
          return { kind: 'continue', payload: { ...current, prompt: `HOOK:${current.prompt}` } }
        }
      })
      await foundRestTestChat(rig)
      expect(rig.adapter.dispatch).toHaveBeenCalledTimes(1)
      const dispatched = rig.adapter.dispatch.mock.calls[0][0]
      expect(seen[0]).toMatchObject({
        agent: 'codex',
        sessionId: 'session-alpha',
        workspaceId: 'workspace-1',
        botId: 'bot-1',
        prompt: 'hello',
        inputKind: 'driving'
      })
      expect(dispatched.body.blocks).toEqual([{ type: 'text', text: 'HOOK:hello' }])
    } finally {
      setPluginHookRunner(null)
      await rig.dispose()
    }
  })
})
