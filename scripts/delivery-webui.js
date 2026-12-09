'use strict'

const { loadAppConfig } = require('../lib/config/appConfig')
const { createWebUiServer } = require('../lib/webui/server')

function parseCliArgs (argv, env = process.env) {
  const cfg = loadAppConfig({ env })
  let host = cfg.webui.host
  let port = cfg.webui.port

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--host' && i + 1 < argv.length) {
      host = argv[++i]
    } else if (arg === '--port' && i + 1 < argv.length) {
      const p = Number(argv[++i])
      if (Number.isSafeInteger(p) && p >= 1 && p <= 65535) port = p
    }
  }
  return { host, port }
}

async function main () {
  const opts = parseCliArgs(process.argv.slice(2))
  const ui = createWebUiServer({ host: opts.host, port: opts.port })
  const info = await ui.listen()
  process.stdout.write(`DeliveryBot WebUI listening on ${info.url}\n`)

  const shutdown = async () => {
    process.stdout.write('\nShutting down DeliveryBot WebUI safely...\n')
    await ui.close()
    process.exit(0)
  }
  process.once('SIGINT', shutdown)
  process.once('SIGTERM', shutdown)
}

if (require.main === module) {
  main().catch(err => {
    process.stderr.write(`Failed to start DeliveryBot WebUI: ${err.message}\n`)
    process.exitCode = 1
  })
}

module.exports = { parseCliArgs }
