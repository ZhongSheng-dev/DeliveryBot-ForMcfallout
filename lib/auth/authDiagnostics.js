'use strict'

const { AsyncLocalStorage } = require('node:async_hooks')
const channels = require('node:diagnostics_channel')

const authContext = new AsyncLocalStorage()
const dispatchers = new Map()
let originalFetch = null
let routedFetch = null

function routeOwnedFetch (marker, dispatcher, ownedFetch) {
  if (!dispatcher) return () => {}
  if (!routedFetch) {
    const baseFetch = globalThis.fetch
    originalFetch = baseFetch
    routedFetch = (input, init) => {
      const route = dispatchers.get(authContext.getStore())
      if (!route || init?.dispatcher) return baseFetch(input, init)
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input?.url
      return route && requestStage(url) !== 'unknown_auth_endpoint' && !init?.dispatcher
        ? (route.fetch || baseFetch)(input, { ...init, dispatcher: route.dispatcher })
        : baseFetch(input, init)
    }
    globalThis.fetch = routedFetch
  }
  dispatchers.set(marker, { dispatcher, fetch: ownedFetch })
  return () => {
    dispatchers.delete(marker)
    if (!dispatchers.size) {
      if (globalThis.fetch === routedFetch) globalThis.fetch = originalFetch
      routedFetch = null
      originalFetch = null
    }
  }
}

const REQUEST_STAGES = Object.freeze([
  'microsoft_token',
  'microsoft_device_code',
  'xbox_user_auth',
  'xbox_device_auth',
  'xbox_title_auth',
  'xbox_xsts',
  'xbox_sisu_auth',
  'minecraft_services_token',
  'minecraft_entitlements',
  'java_profile',
  'minecraft_certificates',
  'minecraft_session_join',
  'unknown_auth_endpoint'
])

const NETWORK_CODES = new Set([
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'ETIMEDOUT',
  'ECONNRESET',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EPIPE',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_SOCKET'
])

const own = (v, key) => (v && typeof v === 'object' ? Object.getOwnPropertyDescriptor(v, key)?.value : undefined)
const safeCode = value => (NETWORK_CODES.has(value) ? value : null)
const elapsed = value => (Number.isFinite(value) ? Math.max(0, Math.min(86400000, Math.floor(value))) : 0)

function requestStage (urlValue) {
  try {
    const url = new URL(urlValue)
    if (url.protocol !== 'https:') return 'unknown_auth_endpoint'
    if (url.hostname === 'login.live.com' && url.pathname.includes('oauth20_token')) return 'microsoft_token'
    if (url.hostname === 'login.live.com' && url.pathname === '/oauth20_connect.srf') return 'microsoft_device_code'
    if (url.hostname === 'user.auth.xboxlive.com') return 'xbox_user_auth'
    if (url.hostname === 'device.auth.xboxlive.com') return 'xbox_device_auth'
    if (url.hostname === 'title.auth.xboxlive.com') return 'xbox_title_auth'
    if (url.hostname === 'xsts.auth.xboxlive.com') return 'xbox_xsts'
    if (url.hostname === 'sisu.xboxlive.com') return 'xbox_sisu_auth'
    if (url.hostname === 'api.minecraftservices.com' && url.pathname === '/authentication/login_with_xbox') return 'minecraft_services_token'
    if (url.hostname === 'api.minecraftservices.com' && (url.pathname === '/entitlements/mcstore' || url.pathname === '/entitlements/license')) return 'minecraft_entitlements'
    if (url.hostname === 'api.minecraftservices.com' && url.pathname === '/minecraft/profile') return 'java_profile'
    if (url.hostname === 'api.minecraftservices.com' && url.pathname === '/player/certificates') return 'minecraft_certificates'
    if (url.hostname === 'sessionserver.mojang.com' && url.pathname === '/session/minecraft/join') return 'minecraft_session_join'
  } catch {}
  return 'unknown_auth_endpoint'
}

function classifyHttpResult (stage, status) {
  if (status >= 200 && status < 300) return 'completed'
  if (stage === 'microsoft_token') return 'microsoft_token_error'
  if (stage === 'microsoft_device_code') return 'microsoft_auth_failed'
  if (stage.startsWith('xbox_')) return 'xbox_auth_error'
  if (stage === 'minecraft_services_token') return 'minecraft_services_token_error'
  if (stage === 'minecraft_entitlements') return 'minecraft_entitlements_http_error'
  if (stage === 'java_profile') {
    return status === 401
      ? 'minecraft_java_token_rejected'
      : status === 403
        ? 'java_profile_forbidden'
        : status === 404
          ? 'java_profile_not_found'
          : 'minecraft_profile_http_error'
  }
  if (stage === 'minecraft_session_join') {
    return [401, 403].includes(status) ? 'minecraft_session_rejected' : 'minecraft_session_http_error'
  }
  if (stage === 'minecraft_certificates') return 'minecraft_certificates_http_error'
  return 'minecraft_profile_http_error'
}

function failureForRequest (entry) {
  if (entry?.safeCode) return 'network_error'
  const classified = classifyHttpResult(entry?.stage || 'unknown_auth_endpoint', entry?.status || 0)
  if (classified !== 'completed') return classified
  if (entry?.stage === 'microsoft_token') return 'microsoft_token_error'
  if (entry?.stage === 'microsoft_device_code') return 'microsoft_auth_failed'
  if (typeof entry?.stage === 'string' && entry.stage.startsWith('xbox_')) return 'xbox_auth_error'
  if (entry?.stage === 'minecraft_services_token') return 'minecraft_services_token_error'
  if (entry?.stage === 'java_profile') return 'java_profile_query_error'
  return 'unexpected_error'
}

function retryAfterMs (header, now) {
  if (typeof header !== 'string' || header.length > 100) return null
  const value = header.trim()
  const ms = /^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value) - now
  return Number.isSafeInteger(ms) ? Math.max(0, ms) : null
}

function undiciRetryAfter (headers) {
  if (!Array.isArray(headers)) return null
  for (let i = 0; i + 1 < headers.length; i += 2) {
    if (String(headers[i]).toLowerCase() === 'retry-after') return String(headers[i + 1])
  }
  return null
}

function normalizeAuthentication (input = {}) {
  const values = own(input, 'requests')
  const requests = Array.isArray(values)
    ? values
      .slice(0, 32)
      .filter(v => REQUEST_STAGES.includes(own(v, 'stage')))
      .map(v => ({
        stage: v.stage,
        status: Number.isInteger(own(v, 'status')) && v.status >= 100 && v.status <= 599 ? v.status : null,
        outcome: ['started', 'completed', 'http_error', 'network_error'].includes(own(v, 'outcome')) ? v.outcome : 'started',
        safeCode: safeCode(own(v, 'safeCode')),
        elapsedMs: elapsed(own(v, 'elapsedMs')),
        ...(v.status === 429 && Number.isSafeInteger(own(v, 'rateLimitedAtMs'))
          ? {
              rateLimitedAtMs: v.rateLimitedAtMs,
              retryAfterMs: Number.isSafeInteger(own(v, 'retryAfterMs')) && v.retryAfterMs >= 0 ? v.retryAfterMs : null
            }
          : {})
      }))
    : []
  const microsoftTokenCompleted = requests.some(r => r.stage === 'microsoft_token' && r.outcome === 'completed')
  const last = [...requests]
    .reverse()
    .find(r => {
      if (r.outcome !== 'http_error' && r.outcome !== 'network_error') return false
      if (microsoftTokenCompleted && r.stage === 'microsoft_token' && r.status === 400) return false
      return true
    })
  return {
    requests,
    droppedRequestCount: Number.isSafeInteger(own(input, 'droppedRequestCount')) && input.droppedRequestCount >= 0 ? input.droppedRequestCount : 0,
    lastFailureCategory: last ? failureForRequest(last) : null,
    microsoftTokenRequestObserved: requests.some(r => r.stage === 'microsoft_token'),
    javaTokenRequestObserved: requests.some(r => r.stage === 'minecraft_services_token'),
    javaProfileRequestObserved: requests.some(r => r.stage === 'java_profile')
  }
}

function createAuthRequestObserver (options = {}) {
  const marker = {}
  const pending = new WeakMap()
  const requests = []
  const subscriptions = []
  const releaseFetch = routeOwnedFetch(marker, options.dispatcher, options.fetch)
  const now = options.now || (() => require('node:perf_hooks').performance.now())
  const started = now()
  let closed = false
  let droppedRequestCount = 0

  const report = row => {
    try {
      options.onProgress?.({
        phase: `auth_${row.stage}`,
        elapsedMs: elapsed(now() - started),
        status: row.outcome === 'started' ? 'started' : row.outcome === 'completed' ? 'completed' : 'failed'
      })
    } catch {}
  }

  const recordRateLimit = (row, header) => {
    row.rateLimitedAtMs = Date.now()
    row.retryAfterMs = retryAfterMs(header, row.rateLimitedAtMs)
  }

  const subscribe = (name, handler) => {
    const listener = value => {
      if (closed) return
      try {
        handler(value)
      } catch {}
    }
    channels.subscribe(name, listener)
    subscriptions.push([name, listener])
  }

  subscribe('undici:request:create', ({ request }) => {
    if (authContext.getStore() !== marker || !request || typeof request !== 'object') return
    const stage = requestStage(String(request.origin) + request.path)
    if (stage === 'unknown_auth_endpoint') return
    const prev = requests[requests.length - 1]
    if (stage === 'microsoft_token' && prev && prev.stage === 'microsoft_token' && prev.outcome === 'http_error' && prev.status === 400) {
      prev.status = null
      prev.outcome = 'started'
      prev.safeCode = null
      prev.elapsedMs = 0
      pending.set(request, { row: prev, started: now() })
      report(prev)
      return
    }
    if (requests.length >= 32) {
      droppedRequestCount++
      return
    }
    const row = { stage, status: null, outcome: 'started', safeCode: null, elapsedMs: 0 }
    requests.push(row)
    pending.set(request, { row, started: now() })
    report(row)
  })

  subscribe('undici:request:headers', ({ request, response }) => {
    const value = pending.get(request)
    if (!value) return
    const status = response?.statusCode
    value.row.status = Number.isInteger(status) && status >= 100 && status <= 599 ? status : null
    value.row.outcome = status >= 200 && status < 300 ? 'completed' : 'http_error'
    if (status === 429) recordRateLimit(value.row, undiciRetryAfter(response.headers))
    value.row.elapsedMs = elapsed(now() - value.started)
    report(value.row)
  })

  subscribe('undici:request:error', ({ request, error }) => {
    const value = pending.get(request)
    if (!value) return
    value.row.outcome = 'network_error'
    value.row.safeCode = safeCode(own(error, 'code') || own(own(error, 'cause'), 'code'))
    value.row.elapsedMs = elapsed(now() - value.started)
    report(value.row)
  })

  subscribe('http.client.request.start', ({ request }) => {
    if (authContext.getStore() !== marker || !request || typeof request !== 'object') return
    const stage = requestStage(`https://${request.host}${request.path}`)
    if (stage !== 'minecraft_session_join') return
    if (requests.length >= 32) {
      droppedRequestCount++
      return
    }
    const row = { stage, status: null, outcome: 'started', safeCode: null, elapsedMs: 0 }
    requests.push(row)
    pending.set(request, { row, started: now() })
    report(row)
  })

  subscribe('http.client.response.finish', ({ request, response }) => {
    const value = pending.get(request)
    if (!value) return
    const status = response?.statusCode
    value.row.status = Number.isInteger(status) && status >= 100 && status <= 599 ? status : null
    value.row.outcome = status >= 200 && status < 300 ? 'completed' : 'http_error'
    if (status === 429) recordRateLimit(value.row, response.headers?.['retry-after'])
    value.row.elapsedMs = elapsed(now() - value.started)
    report(value.row)
  })

  subscribe('http.client.request.error', ({ request, error }) => {
    const value = pending.get(request)
    if (!value) return
    value.row.outcome = 'network_error'
    value.row.safeCode = safeCode(own(error, 'code'))
    value.row.elapsedMs = elapsed(now() - value.started)
    report(value.row)
  })

  return {
    run: operation => authContext.run(marker, operation),
    snapshot: () => normalizeAuthentication({ requests, droppedRequestCount }),
    close () {
      if (closed) return
      closed = true
      releaseFetch()
      for (const [name, listener] of subscriptions) channels.unsubscribe(name, listener)
    }
  }
}

module.exports = {
  REQUEST_STAGES,
  NETWORK_CODES,
  requestStage,
  classifyHttpResult,
  failureForRequest,
  normalizeAuthentication,
  createAuthRequestObserver
}
