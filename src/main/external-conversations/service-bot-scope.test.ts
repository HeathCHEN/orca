import { describe, expect, it } from 'vitest'
import type { Bot } from '../../shared/bot-types'
import { serviceBotTarget } from './service-bot-scope'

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
