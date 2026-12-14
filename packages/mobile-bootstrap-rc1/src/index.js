// Public change history: docs/PUBLIC-CHANGES.md
import store from './bootstrap-store.cjs'
import { basename } from 'node:path'
// Public change history: docs/PUBLIC-CHANGES.md
import { createBootstrapPublisher } from './publisher.js'

export const name = 'mobile-bootstrap-rc1'
export const inject = ['runtimeInterface']

function reportBootstrapFailure(code) {
  if (/^BOOTSTRAP_[A-Z0-9_]+$/.test(code ?? '')) console.warn(`DSH_MOBILE_BOOTSTRAP_UNAVAILABLE ${code}`)
}

export function apply(ctx, { publisherOptions = {} } = {}) {
  const readEndpoint = () => {
    const endpoint = ctx.runtimeInterface?.localBootstrapEndpoint?.()
    if (!endpoint || typeof endpoint !== 'object') throw new TypeError('runtimeInterface.localBootstrapEndpoint is required')
    const port = store.portNumber(endpoint.port)
    if (typeof endpoint.authenticatedRootUrl !== 'string') throw new Error('BOOTSTRAP_INVALID_URL')
    return { port, authenticatedRootUrl: endpoint.authenticatedRootUrl }
  }
  const makeOptions = ({ port, authenticatedRootUrl }) => {
    const authAdapterSource = ctx.runtimeInterface?.localBootstrapCredentialAdapter?.()
    const options = { ...publisherOptions, profile: basename(ctx.get?.('profileContext')?.dir ?? ''), port, authenticatedRootUrl, authAdapterSource }
    if (options.onFailure === undefined) options.onFailure = reportBootstrapFailure
    return options
  }
  try {
    const options = makeOptions(readEndpoint())
    return ctx.effect(
      () => createBootstrapPublisher(options),
      'mobile-bootstrap-rc1: protected SSH bootstrap',
    )
  } catch (error) {
    if (error?.code !== 'runtime-interface/bootstrap-authentication-failed') throw error
    // On DSH 0.3.0+, host-authentication-token initializes asynchronously and registers
    // webserver/entry-url shortly after webServer binds; defer publishing until ready.
    return ctx.effect(() => {
      let disposed = false
      let stopPublisher
      let timer
      let attempts = 0
      const poll = () => {
        if (disposed) return
        try {
          const options = makeOptions(readEndpoint())
          stopPublisher = createBootstrapPublisher(options)
          return
        } catch (err) {
          if (err?.code !== 'runtime-interface/bootstrap-authentication-failed' || ++attempts >= 100) {
            reportBootstrapFailure('BOOTSTRAP_AUTH_TIMEOUT')
            return
          }
          timer = setTimeout(poll, 50)
          timer.unref?.()
        }
      }
      timer = setTimeout(poll, 25)
      timer.unref?.()
      return () => {
        disposed = true
        if (timer) clearTimeout(timer)
        if (typeof stopPublisher === 'function') stopPublisher()
      }
    }, 'mobile-bootstrap-rc1: deferred protected bootstrap')
  }
}
