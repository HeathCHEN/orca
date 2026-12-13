import type { IncomingMessage, RequestListener, ServerResponse } from 'node:http'
import {
  MAX_SERVICE_BOT_BODY_BYTES,
  type serviceBotRequests
} from './service-bot-requests'

// The text budget plus the bounded base64 images; the parser stops before auth either way.
const MAX_BODY_BYTES = MAX_SERVICE_BOT_BODY_BYTES

async function readBody(request: IncomingMessage): Promise<unknown> {
  if (
    !/^application\/json(?:\s*;\s*charset\s*=\s*(?:utf-8|"utf-8"))?$/i.test(
      request.headers['content-type'] ?? ''
    )
  ) {
    return undefined
  }
  const chunks: Buffer[] = []
  let length = 0
  // Keep the socket open to send a fixed error when the input exceeds the budget.
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    length += bytes.length
    if (length > MAX_BODY_BYTES) {
      return undefined
    }
    chunks.push(bytes)
  }
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)))
  } catch {
    return undefined
  }
}

const httpStatus: Record<string, number> = {
  accepted: 202,
  reset: 202,
  invalid: 400,
  forbidden: 403,
  unknown: 404,
  conflict: 409,
  busy: 429,
  expired: 410,
  unavailable: 503
}

function respond(response: ServerResponse, result: { status: string }) {
  const retry = result.status === 'busy' || result.status === 'unavailable' ? { 'Retry-After': '1' } : {}
  response.writeHead(httpStatus[result.status] ?? 200, {
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store',
    Connection: 'close',
    ...retry
  })
  response.end(JSON.stringify(result))
}

/** Public service contract. Mount on a private listener separate from Orca's runtime RPC. */
export function serviceBotRequestListener(
  gateway: ReturnType<typeof serviceBotRequests>
): RequestListener {
  return (request, response) => {
    const run = async () => {
      const { authorization } = request.headers
      if (request.method === 'POST' && request.url === '/v1/requests') {
        respond(response, await gateway.submit(authorization, await readBody(request)))
        return
      }
      if (request.method === 'POST' && request.url === '/v1/sessions/reset') {
        respond(response, await gateway.reset(authorization, await readBody(request)))
        return
      }
      const lookup = /^\/v1\/(requests|recovery)\/([A-Za-z0-9_-]{1,128})$/.exec(request.url ?? '')
      if (request.method !== 'GET' || !lookup) {
        respond(response, { status: 'unknown' })
        return
      }
      const id = lookup[2]!
      respond(
        response,
        lookup[1] === 'requests'
          ? await gateway.result(authorization, id)
          : await gateway.recover(authorization, id)
      )
    }
    void run().catch(() => {
      if (!response.headersSent) {
        respond(response, { status: 'unavailable' })
      } else {
        response.destroy()
      }
    })
  }
}
