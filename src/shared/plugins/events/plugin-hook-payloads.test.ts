import { describe, expect, it } from 'vitest'
import { PLUGIN_HOOK_SPECS } from './plugin-hook-payloads'

const schema = PLUGIN_HOOK_SPECS['agent.prompt.before'].payload

describe('agent.prompt.before payload', () => {
  it('accepts a terminal prompt payload', () => {
    const parsed = schema.safeParse({
      agent: 'claude',
      terminalId: 'term-1',
      prompt: 'run the tests',
      inputKind: 'driving'
    })
    expect(parsed.success).toBe(true)
  })

  it('accepts a native chat / ACP / bot session payload', () => {
    const parsed = schema.safeParse({
      agent: 'dsh',
      sessionId: 'session-1',
      workspaceId: 'workspace-1',
      botId: 'bot-1',
      prompt: '打开空调',
      inputKind: 'orchestration'
    })
    expect(parsed.success).toBe(true)
    if (!parsed.success) {
      return
    }
    expect(parsed.data).toMatchObject({
      agent: 'dsh',
      sessionId: 'session-1',
      workspaceId: 'workspace-1',
      botId: 'bot-1',
      prompt: '打开空调',
      inputKind: 'orchestration'
    })
    expect('terminalId' in parsed.data).toBe(false)
  })

  it('rejects a payload with no prompt', () => {
    expect(schema.safeParse({ agent: null, sessionId: 's1', inputKind: 'driving' }).success).toBe(
      false
    )
  })
})
