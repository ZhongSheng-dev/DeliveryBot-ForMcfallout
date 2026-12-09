'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { createHash } = require('node:crypto')

const {
  listAccounts,
  resolveAccountConnection,
  acquireAccountLock,
  readActiveDeliveryLocks,
  signInMicrosoftAccount,
  removeLocalAccount
} = require('../lib/auth/accountManager')

function sha256Hex (input) {
  return createHash('sha256').update(input).digest('hex')
}

test('standalone local account login saves cache, resolves by name/fingerprint/default, and deletes cleanly', async t => {
  const runtimeRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'deliverybot-localacc-'))
  t.after(() => fs.rmSync(runtimeRoot, { recursive: true, force: true }))

  // Without external roots and before first sign-in, listAccounts is cleanly empty
  const emptyList = await listAccounts({
    externalCacheRoots: [],
    runtimeRoot
  })
  assert.deepEqual(emptyList, [])

  const prompts = []
  const uuidHex = '22222222333344445555666677778888'
  const expectedFp = sha256Hex(uuidHex)

  const signedIn = await signInMicrosoftAccount({
    runtimeRoot,
    onDevicePrompt: p => prompts.push(p),
    authFlowFactory: ({ cacheDir, codeCb }) => ({
      async getMinecraftJavaToken () {
        codeCb({
          verification_uri: 'https://www.microsoft.com/link',
          user_code: 'ABCD1234'
        })
        fs.writeFileSync(
          path.join(cacheDir, 'abc123_mca-cache.json'),
          JSON.stringify({ mcaProfile: { id: uuidHex, name: 'LocalCourier', obtainedOn: Date.now() } })
        )
        return {
          token: 'mc-token',
          profile: { id: uuidHex, name: 'LocalCourier' }
        }
      }
    })
  })

  assert.equal(prompts.length, 1)
  assert.equal(prompts[0].userCode, 'ABCD1234')
  assert.ok(prompts[0].verificationUrl.includes('microsoft.com/link'))
  assert.equal(signedIn.name, 'LocalCourier')
  assert.equal(signedIn.id, expectedFp)
  assert.equal(signedIn.source, 'local')

  const listed = await listAccounts({ externalCacheRoots: [], runtimeRoot })
  assert.equal(listed.length, 1)
  assert.equal(listed[0].name, 'LocalCourier')
  assert.equal(listed[0].cacheAvailable, true)
  assert.equal(listed[0].source, 'local')

  const byDefault = resolveAccountConnection('default', { externalCacheRoots: [], runtimeRoot })
  assert.equal(byDefault.account.id, expectedFp)

  const byName = resolveAccountConnection('localcourier', { externalCacheRoots: [], runtimeRoot })
  assert.equal(byName.account.id, expectedFp)
  assert.equal(byName.connection.username, 'deliverybot')
  assert.equal(byName.connection.profilesFolder, signedIn.profilesFolder)

  const byFp = resolveAccountConnection(expectedFp, { externalCacheRoots: [], runtimeRoot })
  assert.equal(byFp.account.name, 'LocalCourier')

  assert.throws(
    () => resolveAccountConnection('NonExistentPlayer', { externalCacheRoots: [], runtimeRoot }),
    err => err.code === 'minecraft_account_unavailable'
  )

  const removed = removeLocalAccount('LocalCourier', { runtimeRoot, externalCacheRoots: [] })
  assert.equal(removed.deleted, true)
  const afterDelete = await listAccounts({ externalCacheRoots: [], runtimeRoot })
  assert.deepEqual(afterDelete, [])
})

test('listAccounts supports optional user-configured generic external cache directories read-only', async t => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'deliverybot-extcache-'))
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }))

  const runtimeRoot = path.join(tmpDir, 'runtime')
  const extCacheDir = path.join(tmpDir, 'custom-cache')
  fs.mkdirSync(extCacheDir, { recursive: true })

  const uuidHex = 'aaaaaaaabbbbccccddddeeeeffffffff'
  const expectedFp = sha256Hex(uuidHex)
  const hashPrefix = createHash('sha1').update('deliverybot', 'binary').digest('hex').slice(0, 6)
  fs.writeFileSync(
    path.join(extCacheDir, `${hashPrefix}_mca-cache.json`),
    JSON.stringify({ mcaProfile: { id: uuidHex, name: 'ExtCourier', obtainedOn: Date.now() } })
  )

  const accounts = await listAccounts({ runtimeRoot, externalCacheRoots: [extCacheDir] })
  assert.equal(accounts.length, 1)
  assert.equal(accounts[0].name, 'ExtCourier')
  assert.equal(accounts[0].id, expectedFp)
  assert.equal(accounts[0].source, 'external')
  assert.equal(accounts[0].username, 'deliverybot')

  assert.throws(
    () => removeLocalAccount('ExtCourier', { runtimeRoot, externalCacheRoots: [extCacheDir] }),
    err => err.code === 'cannot_delete_external_account'
  )
})

test('acquireAccountLock blocks live duplicate locks and cleans up stale dead-PID locks', async t => {
  const runtimeRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'deliverybot-lock-'))
  t.after(() => fs.rmSync(runtimeRoot, { recursive: true, force: true }))

  const uuidHex = '11111111222233334444555566667777'
  const fp = sha256Hex(uuidHex)
  const account = { id: fp, name: 'CarrierLock', fingerprint: fp }

  const locksDir = path.join(runtimeRoot, 'locks')
  fs.mkdirSync(locksDir, { recursive: true })
  const stalePath = path.join(locksDir, `${fp}.lock.json`)
  fs.writeFileSync(stalePath, JSON.stringify({
    lockId: 'stale-1',
    pid: 999999,
    accountId: fp,
    fingerprint: fp
  }))

  const livePids = new Set([12345])
  const handle = await acquireAccountLock(account, {
    runtimeRoot,
    pid: 12345,
    isProcessAliveFn: pid => livePids.has(pid)
  })

  assert.equal(fs.existsSync(handle.lockPath), true)
  assert.equal(readActiveDeliveryLocks(runtimeRoot, { isProcessAliveFn: pid => livePids.has(pid) }).length, 1)

  await assert.rejects(
    () => acquireAccountLock(account, {
      runtimeRoot,
      pid: 54321,
      isProcessAliveFn: pid => livePids.has(pid)
    }),
    err => err.code === 'account_in_use_by_deliverybot'
  )

  assert.equal(handle.release(), true)
  assert.equal(fs.existsSync(handle.lockPath), false)
})

test('signInMicrosoftAccount retries Java profile fetch when prismarine-auth swallows transient error', async t => {
  const runtimeRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'deliverybot-retry-'))
  t.after(() => fs.rmSync(runtimeRoot, { recursive: true, force: true }))

  const uuidHex = '99998888777766665555444433332222'
  let retryCalls = 0
  const phases = []

  const signedIn = await signInMicrosoftAccount({
    runtimeRoot,
    profileRetryDelaysMs: [1, 1, 1],
    onProgress: ev => phases.push(ev.phase),
    authFlowFactory: ({ cacheDir }) => ({
      async getMinecraftJavaToken () {
        // Simulate prismarine-auth swallowing a transient error and returning undefined profile
        return { token: 'valid-mc-token', profile: undefined }
      },
      mca: {
        async fetchProfile (token) {
          assert.equal(token, 'valid-mc-token')
          retryCalls++
          if (retryCalls === 1) throw new Error('503 Service Unavailable')
          fs.writeFileSync(
            path.join(cacheDir, 'abc123_mca-cache.json'),
            JSON.stringify({ mcaProfile: { id: uuidHex, name: 'RetryCourier', obtainedOn: Date.now() } })
          )
          return { id: uuidHex, name: 'RetryCourier' }
        }
      }
    })
  })

  assert.equal(retryCalls, 2)
  assert.equal(signedIn.name, 'RetryCourier')
  assert.ok(phases.includes('auth_java_profile_retry'))
})

test('signInMicrosoftAccount refreshes entitlements once on 404 and reports clear HTTP 404 reason if still missing', async t => {
  const runtimeRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'deliverybot-404-'))
  t.after(() => fs.rmSync(runtimeRoot, { recursive: true, force: true }))

  // Case A: Game Pass account succeeds after entitlements check
  const uuidHex = '12341234123412341234123412341234'
  let entitlementsCalled = 0
  let profileAttempts = 0
  const recovered = await signInMicrosoftAccount({
    runtimeRoot,
    profileRetryDelaysMs: [1, 1, 1],
    authFlowFactory: () => ({
      async getMinecraftJavaToken () {
        return { token: 'gp-token', profile: undefined }
      },
      mca: {
        async fetchEntitlements () {
          entitlementsCalled++
          return { items: [] }
        },
        async fetchProfile () {
          profileAttempts++
          if (entitlementsCalled === 0) throw new Error('404 Not Found {"path":"/minecraft/profile"}')
          return { id: uuidHex, name: 'GamePassBot' }
        }
      }
    })
  })
  assert.equal(entitlementsCalled, 1)
  assert.equal(profileAttempts, 2)
  assert.equal(recovered.name, 'GamePassBot')

  // Case B: Account genuinely has no Minecraft Java profile (persistent 404)
  let persistentProfileCalls = 0
  let persistentEntitlementCalls = 0
  await assert.rejects(
    () => signInMicrosoftAccount({
      runtimeRoot,
      profileRetryDelaysMs: [1, 1, 1, 1],
      authFlowFactory: () => ({
        async getMinecraftJavaToken () {
          return { token: 'no-java-token', profile: undefined }
        },
        mca: {
          async fetchEntitlements () {
            persistentEntitlementCalls++
            return { items: [] }
          },
          async fetchProfile () {
            persistentProfileCalls++
            throw new Error('404 Not Found {"path":"/minecraft/profile"}')
          }
        }
      })
    }),
    err => {
      assert.equal(err.code, 'minecraft_java_profile_unavailable')
      assert.equal(err.httpStatus, 404)
      assert.equal(err.reason, 'java_profile_not_found')
      assert.ok(err.message.includes('HTTP 404'))
      return true
    }
  )
  assert.equal(persistentEntitlementCalls, 1)
  assert.equal(persistentProfileCalls, 2)
})

test('signInMicrosoftAccount surfaces HTTP 429 rate-limit diagnostics when all profile retries fail', async t => {
  const runtimeRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'deliverybot-429-'))
  t.after(() => fs.rmSync(runtimeRoot, { recursive: true, force: true }))

  let calls = 0
  await assert.rejects(
    () => signInMicrosoftAccount({
      runtimeRoot,
      profileRetryDelaysMs: [1, 1],
      authFlowFactory: () => ({
        async getMinecraftJavaToken () {
          return { token: 'rl-token', profile: undefined }
        },
        mca: {
          async fetchProfile () {
            calls++
            throw new Error('429 Too Many Requests')
          }
        }
      })
    }),
    err => {
      assert.equal(err.code, 'minecraft_java_profile_unavailable')
      assert.equal(err.httpStatus, 429)
      assert.equal(err.reason, 'java_profile_rate_limited')
      assert.ok(err.message.includes('HTTP 429'))
      return true
    }
  )
  assert.equal(calls, 2)
})
