// Banc d'essai de vitesse, lancé à la main (pas dans la suite de tests) :
//   node test/bench/bench.mjs [--gb 5] [--engine auto|native|webcrypto|wasm] [--only pc,up,down,idle,lot]
//                             [--runtime /chemin/Electron] [--src autre/src] [--sum]
//
// Deux Flitdrop complets dans deux processus séparés (dossiers temporaires,
// ports libres), plus un téléphone simulé dans un troisième. Mesures :
//   pc   : ordinateur -> ordinateur ; up : téléphone -> PC ; down : PC -> téléphone
//   lot  : 200 photos puis 6 vidéos, une par une et ensemble (--wait : aller-retour du wifi, 8 ms)
//   idle : processeur et mémoire au repos pendant 30 s
// Pour chaque processus : temps processeur, mémoire au plus haut, blocage le
// plus long du fil principal (celui qui tient aussi la fenêtre de l'app).
// --runtime : exécutable d'Electron (ELECTRON_RUN_AS_NODE), pour mesurer avec
// BoringSSL, comme dans l'app livrée. --sum : compare les fichiers (SHA-256).
import { spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const arg = (name, def) => {
  const i = process.argv.indexOf('--' + name)
  return i < 0 ? def : (process.argv[i + 1] ?? '').startsWith('--') || process.argv[i + 1] === undefined ? true : process.argv[i + 1]
}
const gb = Number(arg('gb', 5))
const engine = String(arg('engine', 'auto'))
const only = String(arg('only', 'pc,up,down')).split(',')
const runtime = String(arg('runtime', process.execPath))
const src = path.resolve(String(arg('src', path.join(here, '..', '..', 'src'))))
const sum = arg('sum', false) === true

const esbuild = createRequire(path.join(here, '..', '..', 'package.json'))('esbuild')
const root = fs.mkdtempSync(path.join(process.env.BENCH_DIR || os.tmpdir(), 'wd-bench-'))
const children = []
const cleanup = () => {
  for (const c of children) c.kill('SIGKILL')
  fs.rmSync(root, { recursive: true, force: true })
}
process.on('exit', cleanup)
process.on('SIGINT', () => process.exit(1))

fs.mkdirSync(path.join(root, 'dist'))
const bundle = async (name) =>
  esbuild.build({
    stdin: { contents: fs.readFileSync(path.join(here, name + '.ts'), 'utf8').replaceAll('../../src/', './'), resolveDir: src, loader: 'ts', sourcefile: name + '.ts' },
    outfile: path.join(root, 'dist', name + '.cjs'),
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node20',
    external: ['bufferutil', 'utf-8-validate'],
    banner: { js: "const __import_meta_url = require('url').pathToFileURL(__filename).href;" },
    define: { 'import.meta.url': '__import_meta_url' },
    logLevel: 'warning',
  })
await bundle('side')
await bundle('phone')

function start(name, script) {
  const home = path.join(root, name)
  fs.mkdirSync(home, { recursive: true })
  const p = spawn(runtime, [path.join(root, 'dist', script)], {
    stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
    env: {
      ...process.env,
      ELECTRON_RUN_AS_NODE: '1',
      NODE_NO_WARNINGS: '1',
      FLITDROP_HOME: home,
      FLITDROP_DOWNLOADS: path.join(home, 'dl'),
      FLITDROP_NO_TELEMETRY: '1',
      ...(engine === 'auto' ? {} : { FLITDROP_AEAD: engine }),
    },
  })
  children.push(p)
  let n = 0
  const waiting = new Map()
  p.on('message', (m) => {
    const w = waiting.get(m.id)
    waiting.delete(m.id)
    if (m.error) w?.[1](new Error(`${name} : ${m.error}`))
    else w?.[0](m.out)
  })
  const call = (op, a = {}) =>
    new Promise((resolve, reject) => {
      const id = ++n
      waiting.set(id, [resolve, reject])
      p.send({ id, op, ...a })
    })
  return { name, home, dl: path.join(home, 'dl'), call }
}

/** Fichier de contenu imprévisible, écrit vite : un bloc au hasard, numéroté. */
function makeFile(file, bytes) {
  const block = randomBytes(64 * 1024 * 1024)
  const fd = fs.openSync(file, 'w')
  for (let off = 0; off < bytes; off += block.length) {
    block.writeBigUInt64LE(BigInt(off), 0)
    block.writeBigUInt64LE(BigInt(off), 33 * 1024 * 1024)
    fs.writeSync(fd, block, 0, Math.min(block.length, bytes - off))
  }
  fs.fsyncSync(fd)
  fs.closeSync(fd)
}
async function sha(file) {
  const h = createHash('sha256')
  for await (const c of fs.createReadStream(file, { highWaterMark: 8 << 20 })) h.update(c)
  return h.digest('hex')
}
const find = (dir) => path.join(dir, fs.readdirSync(dir).find((f) => f.startsWith('gros')))

const rows = []
async function run(title, sides, work) {
  for (const s of sides) await s.call('mark')
  const t0 = performance.now()
  await work()
  const sec = (performance.now() - t0) / 1000
  const row = { essai: title, 'Mo/s': Math.round((gb * 1024) / sec), 'Gbit/s': +((gb * 8.589934592) / sec).toFixed(1), s: +sec.toFixed(2) }
  for (const s of sides) {
    const m = await s.call('measure')
    row[`${s.name} CPU s`] = +m.cpu.toFixed(1)
    row[`${s.name} Mo`] = Math.round(m.rss / 1048576)
    row[`${s.name} gel ms`] = Math.round(m.freeze)
  }
  rows.push(row)
}

const a = start('A', 'side.cjs')
const b = start('B', 'side.cjs')
await Promise.all([a.call('start'), b.call('start')])
console.log(`Moteur : ${await a.call('engine')}, ${path.basename(runtime)}, ${os.cpus()[0].model}, ${gb} Go, source ${src}`)

const big = path.join(root, 'gros.bin')
if (only.some((x) => x !== 'idle' && x !== 'lot')) makeFile(big, Math.round(gb * 1024 ** 3))
const ref = sum ? await sha(big) : ''
const check = async (file) => {
  if (sum && (await sha(file)) !== ref) throw new Error('fichier différent à l’arrivée : ' + file)
  fs.rmSync(file)
}

if (only.includes('pc')) {
  const code = await b.call('code')
  await a.call('link', { host: `127.0.0.1:${await b.call('port')}`, code })
  await run('PC -> PC', [a, b], () => a.call('sendToPeer', { file: big }))
  await check(find(b.dl))
}
if (only.includes('lot')) {
  const phone = start('tel', 'phone.cjs')
  await phone.call('pair', { port: await b.call('port'), url: await b.call('pairUrl') })
  const lots = []
  for (const [count, mb] of [[200, 3], [6, 400]])
    for (const together of [false, true]) {
      const t0 = performance.now()
      await phone.call('batch', { count, bytes: mb << 20, wait: Number(arg('wait', 8)), together })
      const s = (performance.now() - t0) / 1000
      lots.push({ lot: `${count} x ${mb} Mo`, envoi: together ? 'ensemble' : 'un par un', s: +s.toFixed(2), 'Mo/s': Math.round((count * mb) / s), reçus: fs.readdirSync(b.dl).filter((f) => f.startsWith('lot')).length })
      for (const f of fs.readdirSync(b.dl)) fs.rmSync(path.join(b.dl, f), { recursive: true })
    }
  console.table(lots)
}
if (only.includes('up') || only.includes('down')) {
  const phone = start('tel', 'phone.cjs')
  await phone.call('pair', { port: await b.call('port'), url: await b.call('pairUrl') })
  if (only.includes('up')) {
    await run('tél. -> PC', [b], () => phone.call('upload', { file: big }))
    await check(find(b.dl))
  }
  if (only.includes('down')) {
    const id = await b.call('offer', { file: big })
    await run('PC -> tél.', [b], () => phone.call('download', { itemId: id }))
    if (sum) {
      const out = path.join(root, 'gros-recu.bin')
      await phone.call('download', { itemId: id, out })
      await check(out)
    }
  }
}
if (only.includes('idle')) {
  await new Promise((r) => setTimeout(r, 35_000))
  await a.call('idle')
  await new Promise((r) => setTimeout(r, 30_000))
  const m = await a.call('measure')
  console.log(`Repos 30 s : ${(m.cpu * 1000).toFixed(1)} ms de processeur (${((m.cpu / 30) * 100).toFixed(3)} %), ${Math.round(m.rssNow / 1048576)} Mo`)
}
console.table(rows)
process.exit(0)
