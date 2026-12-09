'use strict'

const http = require('node:http')
const fs = require('node:fs')
const path = require('node:path')
const accountManager = require('../auth/accountManager')
const presetStore = require('../config/presetStore')
const settingsStore = require('../config/settingsStore')
const queueStore = require('../config/queueStore')
const { sendDiscordNotification } = require('../notifications/discordWebhook')
const { createBotSession } = require('../connection/shardTravel')
const { probeEnderChestOpen } = require('../inventory/enderChestProbe')
const { createDeliveryRunner } = require('../scheduler/deliveryRunner')

const DEFAULT_HOST = '127.0.0.1'
const DEFAULT_PORT = 3738
const MAX_JSON_BYTES = 1024 * 1024
const PUBLIC_DIR = path.resolve(__dirname, '../../public')
const PUBLIC_HTML_PATH = path.join(PUBLIC_DIR, 'index.html')

function sendJson (res, statusCode, payload) {
  const body = JSON.stringify(payload)
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  })
  res.end(body)
}

function sendStaticFile (res, filePath, contentType) {
  const data = fs.readFileSync(filePath, 'utf8')
  res.writeHead(200, {
    'Content-Type': `${contentType}; charset=utf-8`,
    'Cache-Control': 'no-store'
  })
  res.end(data)
}

function readJsonBody (req, maxBytes = MAX_JSON_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let total = 0
    req.on('data', chunk => {
      total += chunk.length
      if (total > maxBytes) {
        reject(Object.assign(new Error('payload_too_large'), { code: 'payload_too_large', status: 413 }))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim()
      if (!raw) return resolve({})
      try {
        resolve(JSON.parse(raw))
      } catch {
        reject(Object.assign(new Error('invalid_json'), { code: 'invalid_json', status: 400 }))
      }
    })
    req.on('error', err => reject(err))
  })
}

async function runDefaultEnderProbe ({ accountSelector = 'default', shard, home, warp, allowBlockClick = false }, { runtimeRoot }) {
  const effectiveSelector = settingsStore.resolveEffectiveAccount(accountSelector, { runtimeRoot })
  const { account, connection } = accountManager.resolveAccountConnection(effectiveSelector, { runtimeRoot })
  const lock = await accountManager.acquireAccountLock(account, {
    runtimeRoot,
    purpose: 'webui_ender_probe'
  })
  const session = createBotSession(connection)
  try {
    const bot = await session.connect()
    const initialShard = await session.waitForShard({ timeoutMs: 15000 }).catch(() => session.getShardObservation())
    if (home || warp) {
      const targetShard = shard || initialShard.shard
      if (!targetShard) throw Object.assign(new Error('shard_required'), { code: 'shard_required', status: 400 })
      await session.travelToEndpoint({
        id: 'probe',
        shard: targetShard,
        travelType: home ? 'homes' : 'warp',
        travelTarget: home || warp,
        dimension: 'overworld',
        chests: [{ x: 0, y: 0, z: 0 }]
      })
    } else if (shard) {
      await session.ensureShard(shard)
    }
    const deadline = Date.now() + 5000
    while (!session.getServerProfileObservation().ready && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 100))
    }
    const probeResult = await probeEnderChestOpen(bot, { allowBlockClick: Boolean(allowBlockClick) })
    return { accountName: account.name, shard: session.getShardObservation().shard, probeResult }
  } finally {
    await session.disconnect().catch(() => {})
    lock.release()
  }
}

function createWebUiServer (options = {}) {
  const host = options.host || DEFAULT_HOST
  const port = Number.isSafeInteger(options.port) ? options.port : DEFAULT_PORT
  const runtimeRoot = options.runtimeRoot || accountManager.DEFAULT_RUNTIME_ROOT
  const htmlPath = options.htmlPath || PUBLIC_HTML_PATH
  const publicDir = options.publicDir || path.dirname(htmlPath)
  const listAccountsFn = options.listAccountsFn || (opts => accountManager.listAccounts(opts))
  const signInAccountFn = options.signInAccountFn || accountManager.signInMicrosoftAccount
  const removeLocalAccountFn = options.removeLocalAccountFn || accountManager.removeLocalAccount
  const sendNotificationFn = options.sendNotificationFn || ((type, details, opts) => sendDiscordNotification(type, details, { runtimeRoot, ...opts }))
  const probeFn = options.probeFn || (params => runDefaultEnderProbe(params, { runtimeRoot }))
  const runner = options.runner || createDeliveryRunner({ runtimeRoot, sendNotificationFn })

  const sseClients = new Set()

  let activeLoginPromise = null
  let loginAbortController = null
  let loginPromptWaiters = []
  const loginState = {
    status: 'idle',
    prompt: null,
    account: null,
    error: null,
    progressPhase: null,
    startedAt: null,
    updatedAt: null
  }

  function broadcastSse (event, data) {
    const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`
    for (const res of [...sseClients]) {
      try {
        res.write(payload)
      } catch {
        sseClients.delete(res)
      }
    }
  }

  function publishQueueUpdate (queue) {
    const q = queue || queueStore.getQueue({ runtimeRoot })
    const warnings = queueStore.analyzeQueueWarnings(q)
    broadcastSse('queue', { queue: q, warnings })
    return { queue: q, warnings }
  }

  function publishLoginState (patch = {}) {
    Object.assign(loginState, patch, { updatedAt: new Date().toISOString() })
    broadcastSse('auth_login', { ...loginState })
    if (['awaiting_code', 'completed', 'error', 'cancelled'].includes(loginState.status)) {
      const list = loginPromptWaiters
      loginPromptWaiters = []
      for (const resolve of list) resolve()
    }
  }

  const onState = snap => broadcastSse('state', snap)
  const onLog = entry => broadcastSse('log', entry)
  const onQueue = payload => broadcastSse('queue', payload)
  runner.on('state', onState)
  runner.on('log', onLog)
  runner.on('queue', onQueue)

  const heartbeat = setInterval(() => {
    for (const res of [...sseClients]) {
      try {
        res.write(': heartbeat\n\n')
      } catch {
        sseClients.delete(res)
      }
    }
  }, 15000)
  heartbeat.unref?.()

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`)
      const pathname = url.pathname
      const method = (req.method || 'GET').toUpperCase()

      if (method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
        sendStaticFile(res, htmlPath, 'text/html')
        return
      }

      if (method === 'GET' && pathname === '/styles.css') {
        sendStaticFile(res, path.join(publicDir, 'styles.css'), 'text/css')
        return
      }

      if (method === 'GET' && pathname === '/app.js') {
        sendStaticFile(res, path.join(publicDir, 'app.js'), 'application/javascript')
        return
      }

      if (method === 'GET' && pathname === '/api/events') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive'
        })
        sseClients.add(res)
        res.write(`event: state\ndata: ${JSON.stringify(runner.getSnapshot())}\n\n`)
        const q = queueStore.getQueue({ runtimeRoot })
        res.write(`event: queue\ndata: ${JSON.stringify({ queue: q, warnings: queueStore.analyzeQueueWarnings(q) })}\n\n`)
        req.on('close', () => sseClients.delete(res))
        return
      }

      if (method === 'GET' && pathname === '/api/accounts') {
        const settings = settingsStore.getSettings({ runtimeRoot })
        const rawAccounts = await listAccountsFn({ runtimeRoot })
        const accounts = rawAccounts.map(acc => ({
          ...acc,
          isUserDefault: Boolean(settings.defaultAccount && (acc.name === settings.defaultAccount || acc.id === settings.defaultAccount))
        }))
        sendJson(res, 200, { ok: true, defaultAccount: settings.defaultAccount, accounts })
        return
      }

      if (method === 'GET' && pathname === '/api/accounts/login/status') {
        sendJson(res, 200, { ok: true, login: { ...loginState } })
        return
      }

      if (method === 'POST' && pathname === '/api/accounts/login/start') {
        if (!activeLoginPromise) {
          loginAbortController = new AbortController()
          const signal = loginAbortController.signal
          publishLoginState({
            status: 'pending',
            prompt: null,
            account: null,
            error: null,
            progressPhase: 'requesting_device_code',
            startedAt: new Date().toISOString()
          })

          activeLoginPromise = (async () => {
            try {
              const acc = await signInAccountFn({
                runtimeRoot,
                signal,
                onDevicePrompt: prompt => {
                  publishLoginState({ status: 'awaiting_code', prompt })
                },
                onProgress: ev => {
                  if (ev?.phase) publishLoginState({ progressPhase: ev.phase })
                }
              })
              const curSettings = settingsStore.getSettings({ runtimeRoot })
              if (!curSettings.defaultAccount && acc?.name) {
                settingsStore.setDefaultAccount(acc.name, { runtimeRoot })
              }
              publishLoginState({
                status: 'completed',
                prompt: null,
                account: { id: acc.id, name: acc.name, source: acc.source || 'local' },
                error: null,
                progressPhase: 'completed'
              })
            } catch (err) {
              if (signal.aborted || err?.code === 'login_cancelled') {
                publishLoginState({ status: 'cancelled', prompt: null, error: null, progressPhase: 'cancelled' })
              } else {
                const errPayload = {
                  code: err?.code || 'login_failed',
                  message: err?.message || 'login_failed',
                  httpStatus: Number.isInteger(err?.httpStatus) ? err.httpStatus : null,
                  reason: typeof err?.reason === 'string' ? err.reason : null,
                  networkCode: typeof err?.networkCode === 'string' ? err.networkCode : null
                }
                console.warn(`[DeliveryBot] Microsoft login failed: code=${errPayload.code} httpStatus=${errPayload.httpStatus ?? '-'} reason=${errPayload.reason ?? '-'} message=${errPayload.message}`)
                publishLoginState({
                  status: 'error',
                  prompt: null,
                  error: errPayload,
                  progressPhase: 'failed'
                })
              }
            } finally {
              activeLoginPromise = null
              loginAbortController = null
            }
          })()
        }

        if (loginState.status === 'pending') {
          let waitTimer = null
          try {
            await Promise.race([
              new Promise(resolve => loginPromptWaiters.push(resolve)),
              new Promise(resolve => { waitTimer = setTimeout(resolve, 15000) })
            ])
          } finally {
            if (waitTimer !== null) clearTimeout(waitTimer)
          }
        }
        sendJson(res, 200, { ok: true, login: { ...loginState } })
        return
      }

      if (method === 'POST' && pathname === '/api/accounts/login/cancel') {
        if (loginAbortController) {
          loginAbortController.abort()
          publishLoginState({ status: 'cancelled', prompt: null, error: null, progressPhase: 'cancelled' })
        }
        sendJson(res, 200, { ok: true, login: { ...loginState } })
        return
      }

      if (method === 'DELETE' && /^\/api\/accounts\/[^/]+$/.test(pathname)) {
        const rawId = decodeURIComponent(pathname.slice('/api/accounts/'.length))
        const result = removeLocalAccountFn(rawId, { runtimeRoot })
        if (!result.deleted) {
          sendJson(res, 404, { ok: false, error: 'account_not_found' })
          return
        }
        const curDefault = settingsStore.getSettings({ runtimeRoot }).defaultAccount
        if (curDefault && result.account && (curDefault === result.account.name || curDefault === result.account.id)) {
          settingsStore.setDefaultAccount(null, { runtimeRoot })
        }
        sendJson(res, 200, { ok: true, deleted: true, account: result.account })
        return
      }

      if (method === 'GET' && pathname === '/api/settings') {
        sendJson(res, 200, { ok: true, settings: settingsStore.getSettings({ runtimeRoot }) })
        return
      }

      if (method === 'POST' && pathname === '/api/settings') {
        const body = await readJsonBody(req)
        const settings = settingsStore.updateSettings(body, { runtimeRoot })
        sendJson(res, 200, { ok: true, settings })
        return
      }

      if (method === 'POST' && pathname === '/api/settings/webhook/test') {
        const body = await readJsonBody(req)
        const resNotif = await sendNotificationFn('test', {
          summary: 'DeliveryBot 測試通知連線成功'
        }, {
          webhookUrl: body.webhookUrl || undefined
        })
        if (!resNotif.sent) {
          sendJson(res, 400, { ok: false, error: resNotif.reason || 'webhook_failed' })
          return
        }
        sendJson(res, 200, { ok: true, result: resNotif })
        return
      }

      if (method === 'POST' && pathname === '/api/accounts/default') {
        const body = await readJsonBody(req)
        const requested = body.account
        if (requested === null || requested === undefined || requested === '') {
          const settings = settingsStore.setDefaultAccount(null, { runtimeRoot })
          sendJson(res, 200, { ok: true, settings })
          return
        }
        if (typeof requested !== 'string' || !requested.trim()) {
          sendJson(res, 400, { ok: false, error: 'invalid_default_account' })
          return
        }
        const accounts = await listAccountsFn({ runtimeRoot })
        const needle = requested.trim()
        const matched = accounts.find(a => a.name === needle || a.id === needle)
        if (!matched) {
          sendJson(res, 400, { ok: false, error: 'account_not_found' })
          return
        }
        const settings = settingsStore.setDefaultAccount(matched.name, { runtimeRoot })
        sendJson(res, 200, { ok: true, settings })
        return
      }

      if (method === 'GET' && pathname === '/api/status') {
        const q = queueStore.getQueue({ runtimeRoot })
        sendJson(res, 200, {
          ok: true,
          runner: runner.getSnapshot(),
          activeConfig: presetStore.getActiveConfig({ runtimeRoot }),
          defaultAccount: settingsStore.getSettings({ runtimeRoot }).defaultAccount,
          queueSummary: {
            total: q.jobs.length,
            enabled: q.jobs.filter(j => j.enabled !== false).length,
            loop: q.loop,
            onJobError: q.onJobError
          }
        })
        return
      }

      // --- QUEUE ENDPOINTS ---
      if (method === 'GET' && pathname === '/api/queue') {
        const queue = queueStore.getQueue({ runtimeRoot })
        sendJson(res, 200, { ok: true, queue, warnings: queueStore.analyzeQueueWarnings(queue) })
        return
      }

      if (method === 'POST' && pathname === '/api/queue/settings') {
        const body = await readJsonBody(req)
        const queue = queueStore.saveQueueSettings(body, { runtimeRoot })
        const payload = publishQueueUpdate(queue)
        sendJson(res, 200, { ok: true, ...payload })
        return
      }

      if (method === 'POST' && pathname === '/api/queue/jobs') {
        const body = await readJsonBody(req)
        const resAdd = queueStore.addJob(body, { runtimeRoot })
        const payload = publishQueueUpdate(resAdd.queue)
        sendJson(res, 200, { ok: true, job: resAdd.job, ...payload })
        return
      }

      if (method === 'POST' && pathname === '/api/queue/jobs/from-preset') {
        const body = await readJsonBody(req)
        const resAdd = queueStore.addJobFromPreset(body.presetId, body, { runtimeRoot })
        const payload = publishQueueUpdate(resAdd.queue)
        sendJson(res, 200, { ok: true, job: resAdd.job, ...payload })
        return
      }

      if (method === 'POST' && /^\/api\/queue\/jobs\/[^/]+\/duplicate$/.test(pathname)) {
        const jobId = decodeURIComponent(pathname.slice('/api/queue/jobs/'.length, -'/duplicate'.length))
        const resDup = queueStore.duplicateJob(jobId, { runtimeRoot })
        const payload = publishQueueUpdate(resDup.queue)
        sendJson(res, 200, { ok: true, job: resDup.job, ...payload })
        return
      }

      if (method === 'PUT' && /^\/api\/queue\/jobs\/[^/]+$/.test(pathname)) {
        const jobId = decodeURIComponent(pathname.slice('/api/queue/jobs/'.length))
        const body = await readJsonBody(req)
        const resUpd = queueStore.updateJob(jobId, body, { runtimeRoot })
        const payload = publishQueueUpdate(resUpd.queue)
        sendJson(res, 200, { ok: true, job: resUpd.job, ...payload })
        return
      }

      if (method === 'DELETE' && /^\/api\/queue\/jobs\/[^/]+$/.test(pathname)) {
        const jobId = decodeURIComponent(pathname.slice('/api/queue/jobs/'.length))
        const resDel = queueStore.removeJob(jobId, { runtimeRoot })
        const payload = publishQueueUpdate(resDel.queue)
        sendJson(res, 200, { ok: true, deleted: resDel.deleted, ...payload })
        return
      }

      if (method === 'POST' && pathname === '/api/queue/reorder') {
        const body = await readJsonBody(req)
        const queue = queueStore.reorderJobs(body.orderedIds, { runtimeRoot })
        const payload = publishQueueUpdate(queue)
        sendJson(res, 200, { ok: true, ...payload })
        return
      }

      if (method === 'POST' && pathname === '/api/queue/reset') {
        if (runner.isRunning()) {
          sendJson(res, 409, { ok: false, error: 'task_already_running' })
          return
        }
        const queue = queueStore.resetQueueStatuses({ runtimeRoot })
        const payload = publishQueueUpdate(queue)
        sendJson(res, 200, { ok: true, ...payload })
        return
      }

      if (method === 'POST' && pathname === '/api/queue/start') {
        const body = await readJsonBody(req)
        const snapshot = await runner.startQueue({
          account: body.account,
          resetQueue: body.resetQueue === true,
          resetProgress: body.resetProgress !== false,
          host: body.host,
          port: body.port,
          force: body.force === true
        })
        sendJson(res, 200, { ok: true, runner: snapshot })
        return
      }

      if (method === 'POST' && pathname === '/api/queue/skip') {
        sendJson(res, 200, { ok: true, runner: runner.skipCurrentJob() })
        return
      }

      if (method === 'POST' && pathname === '/api/queue/pause-after-current') {
        const body = await readJsonBody(req)
        sendJson(res, 200, { ok: true, runner: runner.setPauseAfterCurrent(body.enabled !== false) })
        return
      }

      // --- PRESET & SINGLE-TASK ENDPOINTS ---
      if (method === 'GET' && pathname === '/api/presets') {
        const q = url.searchParams.get('q') || ''
        const presets = q ? presetStore.findPresets(q, { runtimeRoot }) : presetStore.listPresets({ runtimeRoot })
        sendJson(res, 200, { ok: true, presets })
        return
      }

      if (method === 'POST' && pathname === '/api/presets') {
        const body = await readJsonBody(req)
        const preset = presetStore.savePreset(
          {
            name: body.name,
            description: body.description || '',
            tags: Array.isArray(body.tags) ? body.tags : [],
            config: body.config,
            overwrite: body.overwrite === true
          },
          { runtimeRoot }
        )
        let activeState = null
        if (body.apply) {
          activeState = presetStore.applyPreset(preset.id, { runtimeRoot }).activeState
        }
        sendJson(res, 200, { ok: true, preset, activeState })
        return
      }

      if (method === 'POST' && /^\/api\/presets\/[^/]+\/apply$/.test(pathname)) {
        const rawId = decodeURIComponent(pathname.slice('/api/presets/'.length, -'/apply'.length))
        const body = await readJsonBody(req)
        const result = presetStore.applyPreset(rawId, {
          runtimeRoot,
          modeOverride: body.modeOverride || null
        })
        sendJson(res, 200, { ok: true, ...result })
        return
      }

      if (method === 'DELETE' && /^\/api\/presets\/[^/]+$/.test(pathname)) {
        const rawId = decodeURIComponent(pathname.slice('/api/presets/'.length))
        const result = presetStore.deletePreset(rawId, { runtimeRoot })
        sendJson(res, 200, { ok: true, ...result })
        return
      }

      if (method === 'POST' && pathname === '/api/config') {
        const body = await readJsonBody(req)
        const activeState = presetStore.setActiveConfig(body.config || body, { runtimeRoot })
        sendJson(res, 200, { ok: true, activeState })
        return
      }

      if (method === 'POST' && pathname === '/api/task/start') {
        const body = await readJsonBody(req)
        let taskConfig = body.config || null
        if (taskConfig) {
          taskConfig = presetStore.setActiveConfig(taskConfig, { runtimeRoot }).config
        } else {
          taskConfig = presetStore.getActiveConfig({ runtimeRoot })?.config
        }
        if (!taskConfig) {
          sendJson(res, 400, { ok: false, error: 'no_active_config' })
          return
        }
        const snapshot = await runner.start(taskConfig, {
          resetProgress: body.resetProgress !== false,
          host: body.host,
          port: body.port,
          force: body.force === true
        })
        sendJson(res, 200, { ok: true, runner: snapshot })
        return
      }

      if (method === 'POST' && pathname === '/api/task/dry-run') {
        const body = await readJsonBody(req)
        const taskConfig = body.config || presetStore.getActiveConfig({ runtimeRoot })?.config
        if (!taskConfig) {
          sendJson(res, 400, { ok: false, error: 'no_active_config' })
          return
        }
        const report = await runner.dryRun(taskConfig, {
          host: body.host,
          port: body.port,
          force: body.force === true
        })
        sendJson(res, 200, { ok: true, report })
        return
      }

      if (method === 'POST' && pathname === '/api/task/pause') {
        sendJson(res, 200, { ok: true, runner: runner.pause() })
        return
      }

      if (method === 'POST' && pathname === '/api/task/resume') {
        sendJson(res, 200, { ok: true, runner: runner.resume() })
        return
      }

      if (method === 'POST' && pathname === '/api/task/stop-after-handoff') {
        const snapshot = await runner.stopAfterHandoff()
        sendJson(res, 200, { ok: true, runner: snapshot })
        return
      }

      if (method === 'POST' && pathname === '/api/task/stop') {
        const snapshot = await runner.safeStop()
        sendJson(res, 200, { ok: true, runner: snapshot })
        return
      }

      if (method === 'POST' && pathname === '/api/task/reset') {
        sendJson(res, 200, { ok: true, runner: runner.resetProgress() })
        return
      }

      if (method === 'POST' && pathname === '/api/probe/enderchest') {
        if (runner.isRunning()) {
          sendJson(res, 409, { ok: false, error: 'task_already_running' })
          return
        }
        const body = await readJsonBody(req)
        const result = await probeFn(body)
        sendJson(res, 200, { ok: true, ...result })
        return
      }

      sendJson(res, 404, { ok: false, error: 'not_found' })
    } catch (error) {
      const status = Number.isSafeInteger(error.status)
        ? error.status
        : (['invalid_task_config', 'invalid_endpoint', 'invalid_chest_coord', 'invalid_preset_name', 'invalid_default_account', 'invalid_webhook_url', 'queue_empty', 'endless_mode_blocks_next_job'].includes(error.code) ? 400 : 500)
      sendJson(res, status, {
        ok: false,
        error: error.code || 'internal_error',
        message: error.message,
        ...(error.reason ? { reason: error.reason } : {})
      })
    }
  })

  async function listen () {
    await new Promise((resolve, reject) => {
      server.once('error', reject)
      server.listen(port, host, () => {
        server.off('error', reject)
        resolve()
      })
    })
    const addr = server.address()
    return {
      host: addr.address,
      port: addr.port,
      url: `http://${addr.address === '0.0.0.0' ? '127.0.0.1' : addr.address}:${addr.port}`
    }
  }

  async function close () {
    clearInterval(heartbeat)
    if (loginAbortController) {
      loginAbortController.abort()
      loginAbortController = null
    }
    if (activeLoginPromise) {
      await activeLoginPromise.catch(() => {})
    }
    runner.off('state', onState)
    runner.off('log', onLog)
    runner.off('queue', onQueue)
    for (const res of [...sseClients]) {
      try { res.end() } catch {}
    }
    sseClients.clear()
    if (runner.isRunning()) {
      await runner.safeStop().catch(() => {})
    }
    await new Promise(resolve => server.close(() => resolve()))
  }

  return {
    server,
    runner,
    listen,
    close
  }
}

module.exports = {
  DEFAULT_HOST,
  DEFAULT_PORT,
  createWebUiServer
}
