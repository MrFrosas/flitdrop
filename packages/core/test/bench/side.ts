// Un Flitdrop complet pour le banc d'essai (voir bench.mjs), piloté par messages.
import { startServer, type RunningServer } from '../../src/server.js'
import { aeadEngine } from '../../src/crypto.js'

let srv: RunningServer
let cpu0 = process.cpuUsage()
let peak = 0
let freeze = 0
let last = performance.now()
let probe: ReturnType<typeof setInterval> | null = null
const admin = async (p: string, body?: unknown): Promise<any> => {
  const r = await fetch(`http://127.0.0.1:${srv.port}/api/admin${p}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { 'content-type': 'application/json', 'x-admin-token': srv.adminToken },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  return r.json()
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

const ops: Record<string, (m: any) => Promise<unknown>> = {
  start: async () => {
    srv = await startServer({ port: 0, home: process.env.FLITDROP_HOME, quiet: true, manualClipboardPoll: true, clipboardText: { read: async () => '', write: async () => {} } })
  },
  port: async () => srv.port,
  engine: async () => aeadEngine(),
  code: async () => (await admin('/pair/new', {})).code,
  pairUrl: async () => (await admin('/pair/new', {})).url,
  link: async (m) => admin('/peer/pair', { host: m.host, code: m.code }),
  sendToPeer: async (m) => {
    const pc = srv.sendTargets().find((t) => t.computer)
    await srv.addLocalFiles([m.file], pc!.id)
    for (;;) {
      const h = (await admin('/state')).history[0]
      if (h.status === 'ok') return
      if (h.status === 'error') throw new Error(h.error)
      await sleep(50)
    }
  },
  offer: async (m) => {
    const phone = srv.sendTargets().find((t) => !t.computer)
    await srv.addLocalFiles([m.file], phone!.id)
    return (await admin('/state')).outbox[0].id
  },
  mark: async () => {
    cpu0 = process.cpuUsage()
    peak = freeze = 0
    last = performance.now()
    if (probe) clearInterval(probe)
    probe = setInterval(() => {
      const now = performance.now()
      freeze = Math.max(freeze, now - last - 20)
      last = now
      peak = Math.max(peak, process.memoryUsage.rss())
    }, 20)
  },
  measure: async () => {
    if (probe) clearInterval(probe)
    probe = null
    const c = process.cpuUsage(cpu0)
    return { cpu: (c.user + c.system) / 1e6, rss: peak, rssNow: process.memoryUsage.rss(), freeze }
  },
  // repos : aucune sonde, pour ne pas se mesurer soi-même
  idle: async () => {
    cpu0 = process.cpuUsage()
  },
}
process.on('message', (m: any) => {
  void ops[m.op]!(m).then(
    (out) => process.send!({ id: m.id, out }),
    (e) => process.send!({ id: m.id, error: String((e as Error).stack ?? e) })
  )
})
