import { describe, expect, it } from 'vitest'
import type { Bot } from '../../shared/bot-types'
import type { Project } from '../../shared/project/project-types'
import { allowsServiceBot, serviceBotPolicyRejection, serviceBotTarget } from './service-bot-scope'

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

describe('service bot bound project policy', () => {
  const closeBotId = 'github:heathchen/closebot'
  const project = (config?: Project['config']): Project => ({
    id: closeBotId,
    displayName: 'CloseBot',
    badgeColor: '#000000',
    kind: 'git',
    ...(config ? { config } : {}),
    sourceRepoIds: [],
    createdAt: 0,
    updatedAt: 0
  })
  const store = (projects: readonly Project[]) => ({ getProjects: () => projects })

  it('accepts a Bot bound to a plain Project and fails closed on an unresolvable binding', () => {
    const bound = botWith({ projectId: closeBotId })
    expect(allowsServiceBot(bound, { store: store([project()]) })).toBe(true)
    expect(allowsServiceBot(bound)).toBe(false)
    expect(allowsServiceBot(bound, { store: store([]) })).toBe(false)
  })

  it('still rejects project secret grants on a plain bound Project', () => {
    expect(
      allowsServiceBot(botWith({ projectId: closeBotId, projectSecretGrants: ['API_KEY'] }), {
        store: store([project()])
      })
    ).toBe(false)
  })

  it('rejects a bound Project that configures MCP servers, secrets, connectors, or env vars', () => {
    const configs: [string, Project['config']][] = [
      ['MCP servers', { mcpServers: { private: true } }],
      ['secret declarations', { secretDeclarations: [{ name: 'API_KEY' }] }],
      ['secret connectors', { secretConnectors: { onepassword: { enabled: true } } }],
      ['environment variables', { envVars: { API_TOKEN: 'secret' } }]
    ]
    for (const [label, config] of configs) {
      const rejection = serviceBotPolicyRejection(botWith({ projectId: closeBotId }), {
        store: store([project(config)])
      })
      expect(rejection).toContain(label)
      expect(
        allowsServiceBot(botWith({ projectId: closeBotId }), { store: store([project(config)]) })
      ).toBe(false)
    }
  })

  it('keeps every existing connector, sharing, and host-access rejection strict', () => {
    const rejections: Partial<Bot>[] = [
      { projectSecretGrants: ['API_KEY'] },
      { slack: { appId: 'A', teamId: 'T' } },
      { slackApps: [{ appId: 'A', teamId: 'T' }] },
      { linear: { workspaceId: 'W', workspaceName: 'W' } },
      { linearWorkspaces: [{ workspaceId: 'W', workspaceName: 'W' }] },
      { github: {} },
      { discordServers: [{ guildId: '1', guildName: 'G' }] },
      { google: true },
      { hostMcpServers: true },
      { skillProjects: ['repo:1'] },
      { members: [{ id: 'U', name: 'User' }] },
      { shares: [] },
      { handedPairedWorkspaces: [{ environmentId: 'env', worktreeId: 'wt' }] }
    ]
    for (const overrides of rejections) {
      expect(
        allowsServiceBot(botWith({ ...overrides, projectId: closeBotId }), {
          store: store([project()])
        })
      ).toBe(false)
    }
  })
})
