'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const http = require('node:http')

const { createWebUiServer } = require('../lib/webui/server')

test('WebUI server serves HTML, preset CRUD, account list, status, and SSE stream', async t => {
  const runtimeRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'deliverybot-ui-'))
  t.after(() => fs.rmSync(runtimeRoot, { recursive: true, force: true }))

  const ui = createWebUiServer({
    port: 0,
    runtimeRoot,
    listAccountsFn: async () => [
      { id: 'default', name: 'PlayerOne', isDefault: true, cacheAvailable: true, conflictReason: null, source: 'local' },
      { id: '1111222233334444', name: 'PlayerTwo', isDefault: false, cacheAvailable: true, conflictReason: null, source: 'local' }
    ],
    signInAccountFn: async ({ onDevicePrompt }) => {
      onDevicePrompt({
        verificationUrl: 'https://www.microsoft.com/link',
        userCode: 'TEST9988',
        directUrl: 'https://www.microsoft.com/link?otc=TEST9988'
      })
      return { id: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', name: 'PlayerOne', source: 'local' }
    }
  })
  const { url } = await ui.listen()
  t.after(() => ui.close())

  // 1. HTML page & static split assets (4-tab accessible UI, ambient strip, login CTA, reduced motion)
  const htmlRes = await fetch(`${url}/`)
  assert.equal(htmlRes.status, 200)
  const html = await htmlRes.text()
  assert.ok(html.includes('DeliveryBot'))
  assert.ok(html.includes('塞滿目標箱'))
  assert.ok(html.includes('設為預設帳號'))
  assert.ok(html.includes('ambient-strip'))
  assert.ok(html.includes('login-account-btn'))
  assert.ok(html.includes('role="tablist"'))
  assert.ok(html.includes('https://github.com/ZhongSheng-dev/DeliveryBot-ForMcfallout/issues'))
  assert.ok(html.includes('zhongsheng_'))

  const cssRes = await fetch(`${url}/styles.css`)
  assert.equal(cssRes.status, 200)
  const css = await cssRes.text()
  assert.ok(css.includes('prefers-reduced-motion'))
  assert.ok(css.includes('ambient-sweep'))
  assert.equal(css.includes('grid-area: 1 / 1'), false)
  assert.equal(html.includes('hidden="until-found"'), false)

  const jsRes = await fetch(`${url}/app.js`)
  assert.equal(jsRes.status, 200)
  const jsText = await jsRes.text()
  assert.ok(jsText.includes('/api/queue'))

  // 2. Accounts, user default account selection, settings & status
  const accData = await (await fetch(`${url}/api/accounts`)).json()
  assert.equal(accData.ok, true)
  assert.equal(accData.defaultAccount, null)
  assert.equal(accData.accounts[0].name, 'PlayerOne')
  assert.equal(accData.accounts[1].name, 'PlayerTwo')

  const badDefaultRes = await fetch(`${url}/api/accounts/default`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ account: 'nonexistent_user' })
  })
  assert.equal(badDefaultRes.status, 400)
  const badDefaultJson = await badDefaultRes.json()
  assert.equal(badDefaultJson.error, 'account_not_found')

  const setDefaultRes = await (await fetch(`${url}/api/accounts/default`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ account: 'PlayerOne' })
  })).json()
  assert.equal(setDefaultRes.ok, true)
  assert.equal(setDefaultRes.settings.defaultAccount, 'PlayerOne')

  const accDataAfter = await (await fetch(`${url}/api/accounts`)).json()
  assert.equal(accDataAfter.defaultAccount, 'PlayerOne')
  assert.equal(accDataAfter.accounts.find(a => a.name === 'PlayerOne').isUserDefault, true)
  assert.equal(accDataAfter.accounts.find(a => a.name === 'PlayerTwo').isUserDefault, false)

  // 2b. Microsoft Device Code Login flow endpoint
  const loginRes = await (await fetch(`${url}/api/accounts/login/start`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{}'
  })).json()
  assert.equal(loginRes.ok, true)
  assert.ok(['awaiting_code', 'completed'].includes(loginRes.login.status))

  const statusData = await (await fetch(`${url}/api/status`)).json()
  assert.equal(statusData.ok, true)
  assert.equal(statusData.defaultAccount, 'PlayerOne')
  assert.equal('build3dPort' in statusData, false)

  // 3. Save preset -> find -> apply with fill_target -> delete
  const saveRes = await (await fetch(`${url}/api/presets`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: '搬運界符盒',
      config: {
        topology: 'many_to_many',
        mode: 'drain_once',
        sources: [{ shard: '10', chests: ['100 64 200', '104 64 200'] }],
        targets: [{ shard: '10', chests: ['200 70 300', '204 70 300'] }]
      }
    })
  })).json()
  assert.equal(saveRes.ok, true)

  const searchRes = await (await fetch(`${url}/api/presets?q=${encodeURIComponent('界伏盒')}`)).json()
  assert.equal(searchRes.presets.length, 1)

  const applyRes = await (await fetch(`${url}/api/presets/${encodeURIComponent(saveRes.preset.id)}/apply`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ modeOverride: 'fill_target' })
  })).json()
  assert.equal(applyRes.activeState.config.mode, 'fill_target')

  const delRes = await (await fetch(`${url}/api/presets/${encodeURIComponent(saveRes.preset.id)}`, {
    method: 'DELETE'
  })).json()
  assert.equal(delRes.deleted, true)

  // 3b. Queue CRUD, reorder, settings, and runtime settings
  const addJob1 = await (await fetch(`${url}/api/queue/jobs`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: '工作1',
      config: {
        topology: 'one_to_one',
        mode: 'drain_once',
        sources: [{ shard: '10', chests: ['100 64 200'] }],
        targets: [{ shard: '10', chests: ['200 70 300'] }]
      }
    })
  })).json()
  assert.equal(addJob1.ok, true)
  assert.equal(addJob1.queue.jobs.length, 1)

  const dupJob = await (await fetch(`${url}/api/queue/jobs/${encodeURIComponent(addJob1.job.id)}/duplicate`, {
    method: 'POST',
    body: '{}'
  })).json()
  assert.equal(dupJob.queue.jobs.length, 2)

  const reordered = await (await fetch(`${url}/api/queue/reorder`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ orderedIds: [dupJob.job.id, addJob1.job.id] })
  })).json()
  assert.equal(reordered.queue.jobs[0].id, dupJob.job.id)

  const settingsUpd = await (await fetch(`${url}/api/settings`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      autoReconnect: { enabled: true, maxRetries: 4, delaysMs: [10000, 30000, 60000] },
      skipTravelWithinBlocks: 16
    })
  })).json()
  assert.equal(settingsUpd.settings.autoReconnect.enabled, true)
  assert.equal(settingsUpd.settings.skipTravelWithinBlocks, 16)

  // 4. SSE initial state event
  const sseChunk = await new Promise((resolve, reject) => {
    const req = http.get(`${url}/api/events`, res => {
      assert.equal(res.statusCode, 200)
      res.once('data', chunk => {
        req.destroy()
        resolve(chunk.toString('utf8'))
      })
    })
    req.on('error', reject)
  })
  assert.ok(sseChunk.includes('event: state'))
})
