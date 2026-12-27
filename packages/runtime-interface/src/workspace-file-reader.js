// Public change history: docs/PUBLIC-CHANGES.md
import { Readable } from 'node:stream'
import { openAsBlob } from 'node:fs'
import { adaptWorkspaceFileArgs } from './workspace-wire.js'

const readerCache = new WeakMap()

async function getSharedReader(host) {
  let cached = readerCache.get(host)
  if (cached) return cached
  cached = (async () => {
    const [{ Context }, { installConnection }] = await Promise.all([
      import('@deepseek-ai/cordis'), import('@deepseek-ai/dsh-client-connection/client'),
    ])
    const ctx = new Context()
    installConnection(ctx, { interactions: 'none', transport: {
      fetch: (endpoint, init) => host.raw('/' + endpoint, init),
    } })
    const rpc = ctx.get('connection').rpc
    return {
      async call(method, args, signal) {
        const endpoint = 'workspaceFiles/' + method
        const wireArgs = adaptWorkspaceFileArgs(endpoint, args, host.upstreamVersion)
        const result = method === 'stat'
          ? await host.call(endpoint, { args: wireArgs }, signal)
          : await rpc.call('/api', endpoint, { args: wireArgs }, signal)
        if (!result.ok) throw Object.assign(new Error(result.error.message), result.error)
        return result.value
      },
      // Shared per-host reader lives as long as host is referenced (WeakMap GC).
      close: () => {},
    }
  })()
  cached.catch(() => { if (readerCache.get(host) === cached) readerCache.delete(host) })
  readerCache.set(host, cached)
  return cached
}

export async function createWorkspaceFileReader(host) {
  return getSharedReader(host)
}

/** Keep the existing bytes-complete renderer and its original resource identity. */
export async function cachedWorkspaceResponse(entry, rpcId, extra = {}) {
  const form = new FormData()
  form.set('metadata', JSON.stringify({ type: 'server-response', rpcId,
    result: { ok: true, value: { absolutePath: entry.path, version: entry.version,
      bytes: entry.output?.bytes ?? entry.bytes, offset: 0, data: null, eof: true, ...extra } },
    attachments: [{ path: ['data'], part: 'data', codec: 'bytes' }],
  }))
  form.set('data', await openAsBlob(entry.file), 'data')
  const response = new Response(form)
  return { headers: { 'content-type': response.headers.get('content-type'), 'cache-control': 'no-store' },
    body: Readable.fromWeb(response.body) }
}
