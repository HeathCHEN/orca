import { createHash, randomBytes } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync
} from 'node:fs'
import { request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { startServiceBotSocket, startServiceBotSockets } from './service-bot-socket'
import type { ServiceBotBackend } from './service-bot-requests'

const png =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='

it('does not read any config, create a socket, or bind a backend by default', async () => {
  const bind = vi.fn()
  expect(await startServiceBotSocket(undefined, '/not-a-real-profile', bind)).toBeNull()
  expect(bind).not.toHaveBeenCalled()
})

describe.skipIf(process.platform !== 'linux')('private service bot socket', () => {
  function fixture() {
    const root = mkdtempSync(join(tmpdir(), 'orca-bot-'))
    const profile = join(root, 'profile')
    const directory = join(root, 'socket')
    mkdirSync(profile, { mode: 0o700 })
    mkdirSync(directory, { mode: 0o750 })
    const socket = join(directory, 'service-bot.sock')
    const configPath = join(root, 'config.json')
    const credential = randomBytes(32).toString('base64url')
    const config = {
      profilePath: profile,
      socketDirectory: directory,
      socketGid: process.getgid!(),
      botId: 'dedicated-bot',
      folderWorkspaceId: 'dedicated-folder',
      workspacePath: profile,
      sessionKey: 'authorized-private-chat',
      tokenSha256: createHash('sha256').update(credential).digest('hex')
    }
    writeFileSync(configPath, JSON.stringify(config), { mode: 0o600 })
    let available = true
    const start = vi.fn<ServiceBotBackend['start']>().mockResolvedValue(undefined)
    const backend: ServiceBotBackend = {
      fingerprint: () => 'synthetic-fingerprint',
      start,
      result: async () => ({ status: 'done', text: 'first\nsecond' })
    }
    const call = (method: string, path: string, body?: unknown, token = credential) =>
      new Promise<{ code: number | undefined; body: Record<string, unknown> }>(
        (resolve, reject) => {
          const req = request(
            {
              socketPath: socket,
              path,
              method,
              headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }
            },
            (res) => {
              const parts: Buffer[] = []
              res.on('data', (piece: Buffer) => parts.push(piece))
              res.on('error', reject)
              res.on('end', () => {
                try {
                  resolve({
                    code: res.statusCode,
                    body: JSON.parse(Buffer.concat(parts).toString())
                  })
                } catch (error) {
                  reject(error)
                }
              })
            }
          )
          req.on('error', reject)
          req.end(body === undefined ? undefined : JSON.stringify(body))
        }
      )
    return {
      config,
      configPath,
      profile,
      directory,
      socket,
      call,
      start,
      disable: () => {
        available = false
      },
      open: (profilePath = profile) =>
        startServiceBotSocket(configPath, profilePath, () => ({
          backend,
          routeAvailable: () => available
        }))
    }
  }

  it('binds a Unix socket with the configured mode, checks scope and revocation, and closes it', async () => {
    const f = fixture()
    const listener = await f.open()
    expect(listener).not.toBeNull()
    try {
      expect(lstatSync(f.socket).isSocket()).toBe(true)
      expect(lstatSync(f.socket).mode & 0o777).toBe(0o660)
      expect(lstatSync(f.socket).gid).toBe(f.config.socketGid)
      const body = {
        version: 1,
        clientRequestId: 'fixed-client-id',
        botId: f.config.botId,
        sessionKey: f.config.sessionKey,
        text: 'synthetic',
        images: [png]
      }
      expect((await f.call('POST', '/v1/requests', body, 'wrong')).code).toBe(403)
      expect((await f.call('POST', '/v1/requests', { ...body, botId: 'different' })).code).toBe(403)
      const accepted = await f.call('POST', '/v1/requests', body)
      expect(accepted.code).toBe(202)
      expect(await f.call('GET', '/v1/recovery/fixed-client-id')).toEqual(accepted)
      const url = `/v1/requests/${accepted.body.requestId}`
      expect((await f.call('GET', url)).body).toMatchObject({
        status: 'done',
        botId: f.config.botId,
        complete: true,
        text: 'first\nsecond'
      })
      expect(f.start).toHaveBeenCalledTimes(1)
      expect(f.start.mock.calls[0]?.[2]).toEqual([png])
      f.disable()
      expect((await f.call('GET', url)).code).toBe(403)
    } finally {
      await listener?.close()
    }
    expect(existsSync(f.socket)).toBe(false)
    await listener?.close()
  })

  it('rejects a nonmatching profile or a socket directory writable by other users', async () => {
    const f = fixture()
    await expect(f.open(f.directory)).rejects.toThrow('does not match this profile')
    chmodSync(f.directory, 0o770)
    await expect(f.open()).rejects.toThrow('ownership or permissions')
    expect(existsSync(f.socket)).toBe(false)
  })

  it('recovers a socket a crashed run left behind', async () => {
    const f = fixture()
    // Bind in a child, then SIGKILL it before libuv can unlink the path: a crash leaves it stale.
    spawnSync(
      process.execPath,
      [
        '-e',
        'const net = require("node:net"); const s = net.createServer(); s.listen(process.argv[1], () => process.kill(process.pid, "SIGKILL"))',
        f.socket
      ],
      { stdio: 'ignore' }
    )
    expect(lstatSync(f.socket).isSocket()).toBe(true)
    const listener = await f.open()
    expect(listener).not.toBeNull()
    await listener?.close()
  })

  it('never removes a socket a live gateway is serving', async () => {
    const f = fixture()
    const listener = await f.open()
    try {
      expect(lstatSync(f.socket).isSocket()).toBe(true)
      await expect(f.open()).rejects.toThrow('already served by a live gateway')
      // The first gateway still answers: the probe left it untouched.
      expect((await f.call('GET', '/v1/requests/not-a-request')).code).toBe(404)
    } finally {
      await listener?.close()
    }
  })

  function directoryFixture() {
    const root = mkdtempSync(join(tmpdir(), 'orca-bot-multi-'))
    const profile = join(root, 'profile')
    const configDirectory = join(root, 'config.d')
    mkdirSync(profile, { mode: 0o700 })
    mkdirSync(configDirectory, { mode: 0o700 })
    const entries = ['alpha', 'beta'].map((name) => {
      const socketDirectory = join(root, `socket-${name}`)
      mkdirSync(socketDirectory, { mode: 0o750 })
      const credential = randomBytes(32).toString('base64url')
      const config = {
        profilePath: profile,
        socketDirectory,
        socketGid: process.getgid!(),
        botId: `bot-${name}`,
        folderWorkspaceId: `folder-${name}`,
        workspacePath: profile,
        sessionKey: `key-${name}`,
        tokenSha256: createHash('sha256').update(credential).digest('hex'),
        name,
        principal: `closecat-${name}`,
        channel: name,
        // The explicit opt-ins are part of the strict config schema; alpha and beta exercise them.
        ...(name === 'alpha' ? { allowFullAccess: true } : {}),
        // Steering defaults on; beta stores the documented opt-out and must still load.
        ...(name === 'beta' ? { steer: false } : {})
      }
      writeFileSync(join(configDirectory, `${name}.json`), JSON.stringify(config), {
        mode: 0o600
      })
      return { name, socket: join(socketDirectory, 'service-bot.sock'), credential, config }
    })
    const backend: ServiceBotBackend = {
      fingerprint: () => 'synthetic-fingerprint',
      start: async () => {},
      result: async () => ({ status: 'done', text: 'ok' })
    }
    const call = (
      socketPath: string,
      credential: string,
      method: string,
      path: string,
      body?: unknown
    ) =>
      new Promise<{ code: number | undefined; body: Record<string, unknown> }>(
        (resolve, reject) => {
          const req = request(
            {
              socketPath,
              path,
              method,
              headers: { 'content-type': 'application/json', authorization: `Bearer ${credential}` }
            },
            (res) => {
              const parts: Buffer[] = []
              res.on('data', (piece: Buffer) => parts.push(piece))
              res.on('error', reject)
              res.on('end', () => {
                try {
                  resolve({
                    code: res.statusCode,
                    body: JSON.parse(Buffer.concat(parts).toString())
                  })
                } catch (error) {
                  reject(error)
                }
              })
            }
          )
          req.on('error', reject)
          req.end(body === undefined ? undefined : JSON.stringify(body))
        }
      )
    return {
      root,
      profile,
      configDirectory,
      entries,
      backend,
      call,
      bind: () => ({ backend, routeAvailable: () => true })
    }
  }

  it('starts one independent listener and state directory per bot config', async () => {
    const f = directoryFixture()
    const listener = await startServiceBotSockets(f.configDirectory, f.profile, f.bind)
    expect(listener).not.toBeNull()
    try {
      for (const entry of f.entries) {
        expect(lstatSync(entry.socket).isSocket()).toBe(true)
        expect(existsSync(join(f.profile, 'service-bot', entry.name, 'requests.sqlite'))).toBe(true)
        const accepted = await f.call(entry.socket, entry.credential, 'POST', '/v1/requests', {
          version: 1,
          clientRequestId: `request-${entry.name}`,
          botId: entry.config.botId,
          sessionKey: entry.config.sessionKey,
          text: 'synthetic'
        })
        expect(accepted.code).toBe(202)
      }
      const cross = await f.call(
        f.entries[1]!.socket,
        f.entries[1]!.credential,
        'POST',
        '/v1/requests',
        {
          version: 1,
          clientRequestId: 'cross-bot',
          botId: f.entries[0]!.config.botId,
          sessionKey: f.entries[0]!.config.sessionKey,
          text: 'synthetic'
        }
      )
      expect(cross.code).toBe(403)
    } finally {
      await listener?.close()
    }
  })

  it('refuses duplicate state names in a config directory', async () => {
    const f = directoryFixture()
    const betaPath = join(f.configDirectory, 'beta.json')
    const beta = JSON.parse(readFileSync(betaPath, 'utf8')) as { name: string }
    writeFileSync(betaPath, JSON.stringify({ ...beta, name: 'alpha' }), { mode: 0o600 })
    await expect(startServiceBotSockets(f.configDirectory, f.profile, f.bind)).rejects.toThrow(
      'duplicate state names'
    )
  })

  it('refuses an invalid concurrency limit', async () => {
    const previous = process.env.ORCA_SERVICE_BOT_MAX_CONCURRENT
    process.env.ORCA_SERVICE_BOT_MAX_CONCURRENT = '1.5'
    const f = directoryFixture()
    try {
      await expect(startServiceBotSockets(f.configDirectory, f.profile, f.bind)).rejects.toThrow(
        'non-negative integer'
      )
    } finally {
      if (previous === undefined) {
        delete process.env.ORCA_SERVICE_BOT_MAX_CONCURRENT
      } else {
        process.env.ORCA_SERVICE_BOT_MAX_CONCURRENT = previous
      }
    }
  })

  it('shares the configured concurrency admission across listeners', async () => {
    const previous = process.env.ORCA_SERVICE_BOT_MAX_CONCURRENT
    process.env.ORCA_SERVICE_BOT_MAX_CONCURRENT = '1'
    const f = directoryFixture()
    const listener = await startServiceBotSockets(f.configDirectory, f.profile, f.bind)
    expect(listener).not.toBeNull()
    try {
      const first = f.entries[0]!
      const second = f.entries[1]!
      const accepted = await f.call(first.socket, first.credential, 'POST', '/v1/requests', {
        version: 1,
        clientRequestId: 'admission-first',
        botId: first.config.botId,
        sessionKey: first.config.sessionKey,
        text: 'synthetic'
      })
      expect(accepted.code).toBe(202)
      const busy = await f.call(second.socket, second.credential, 'POST', '/v1/requests', {
        version: 1,
        clientRequestId: 'admission-second',
        botId: second.config.botId,
        sessionKey: second.config.sessionKey,
        text: 'synthetic'
      })
      expect(busy.code).toBe(429)
      const url = `/v1/requests/${accepted.body.requestId}`
      expect((await f.call(first.socket, first.credential, 'GET', url)).body).toMatchObject({
        status: 'done'
      })
      const admitted = await f.call(second.socket, second.credential, 'POST', '/v1/requests', {
        version: 1,
        clientRequestId: 'admission-third',
        botId: second.config.botId,
        sessionKey: second.config.sessionKey,
        text: 'synthetic'
      })
      expect(admitted.code).toBe(202)
    } finally {
      await listener?.close()
      if (previous === undefined) {
        delete process.env.ORCA_SERVICE_BOT_MAX_CONCURRENT
      } else {
        process.env.ORCA_SERVICE_BOT_MAX_CONCURRENT = previous
      }
    }
  })
})
