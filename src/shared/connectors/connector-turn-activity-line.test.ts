import { describe, expect, it } from 'vitest'
import {
  connectorTurnActivityLine,
  connectorTurnActivityParts
} from './connector-turn-activity-line'

describe('connector turn activity', () => {
  it('keeps the line readers already see while publishing the same tool as parts', () => {
    expect(connectorTurnActivityLine('bash', 'pnpm test')).toBe('Running pnpm test')
    expect(connectorTurnActivityLine('view_image', '/tmp/photo.png')).toBe(
      'Looking at /tmp/photo.png'
    )
    expect(connectorTurnActivityLine('mcp__slack__post_message', 'hello')).toBe(
      'Using slack (post message)'
    )
    expect(connectorTurnActivityLine('todo_write', '[]')).toBe('Updating the plan')
    // An input that looks like a secret is left out, keeping only the verb.
    expect(connectorTurnActivityLine('bash', 'Authorization: Bearer abcdef')).toBe(
      'Running a command'
    )
    expect(connectorTurnActivityLine(undefined, 'x')).toBeUndefined()

    expect(connectorTurnActivityParts('view_image', '/tmp/photo.png')).toEqual({
      kind: 'read',
      detail: '/tmp/photo.png'
    })
    expect(connectorTurnActivityParts('web_search', 'orca telegram')).toEqual({
      kind: 'web',
      detail: 'orca telegram'
    })
    expect(connectorTurnActivityParts('mcp__slack__post_message', 'hello')).toEqual({
      kind: 'tool',
      detail: 'slack'
    })
    expect(connectorTurnActivityParts('todo_write', '[]')).toEqual({ kind: 'plan' })
    expect(connectorTurnActivityParts('bash', 'Authorization: Bearer abcdef')).toEqual({
      kind: 'command'
    })
    expect(connectorTurnActivityParts(undefined, 'x')).toBeUndefined()
  })
})
