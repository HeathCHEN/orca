import { describe, expect, it } from 'vitest'
import type { Bot } from '../../shared/bot-types'
import { allowsServiceBot, serviceBotTarget } from './service-bot-scope'

function bot(id: string, folderWorkspaceId: string): Bot {
  return { id, folderWorkspaceId } as Bot
}

describe('service bot target selection', () => {
  it('selects exactly its configured Bot among many and never a sibling', () => {
    const target = bot('b90bc61b-253c-4d3f-87a9-692e1dd9a6fd', 'target-workspace')
    const sibling = bot('other-bot', 'sibling-workspace')
    expect(serviceBotTarget([target, sibling], target.id, 'target-workspace')).toBe(target)
    expect(serviceBotTarget([sibling], target.id, 'target-workspace')).toBeUndefined()
    expect(serviceBotTarget([target], sibling.id, 'sibling-workspace')).toBeUndefined()
    expect(serviceBotTarget([target], target.id, 'other-workspace')).toBeUndefined()
  })

  it('refuses a folder shared by another Bot', () => {
    const target = bot('b90bc61b-253c-4d3f-87a9-692e1dd9a6fd', 'shared')
    const sibling = bot('other-bot', 'shared')
    expect(serviceBotTarget([target, sibling], target.id, 'shared')).toBeUndefined()
  })
})

function botWith(overrides: Partial<Bot>): Bot {
  return {
    id: 'b',
    folderWorkspaceId: 'f',
    paused: false,
    firstRun: false,
    permissionMode: 'ask',
    members: [],
    ...overrides
  } as Bot
}

describe('service bot permission policy', () => {
  it('accepts full-access only with the explicit opt-in, and keeps firstRun/connectors strict', () => {
    const full = botWith({ permissionMode: 'full-access' })
    expect(allowsServiceBot(full)).toBe(false)
    expect(allowsServiceBot(full, { allowFullAccess: true })).toBe(true)
    expect(allowsServiceBot(botWith({ permissionMode: 'ask' }))).toBe(true)
    expect(
      allowsServiceBot(botWith({ permissionMode: 'full-access', firstRun: true }), {
        allowFullAccess: true
      })
    ).toBe(false)
    expect(
      allowsServiceBot(botWith({ permissionMode: 'full-access', slack: {} as Bot['slack'] }), {
        allowFullAccess: true
      })
    ).toBe(false)
    expect(
      allowsServiceBot(botWith({ permissionMode: 'full-access', paused: true }), {
        allowFullAccess: true
      })
    ).toBe(false)
  })
})
