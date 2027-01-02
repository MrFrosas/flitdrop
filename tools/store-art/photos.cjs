// electron photos.cjs <dossier des captures> <sortie> <format,..> [langues] [numéros]
const { app, BrowserWindow } = require('electron'); const fs = require('fs'), path = require('path')
const [cap, out, formats, langs = 'en,fr,de', nums = '1,2,3,4,5,6'] = process.argv.slice(2)
const D = { iphone: [1320, 2868], ipad: [2064, 2752], ms: [1920, 1080] }
app.commandLine.appendSwitch('force-device-scale-factor', '1'); app.dock?.hide(); app.on('window-all-closed', () => {}); setTimeout(() => { console.log('TROP LONG'); app.exit(1) }, 55e3)
app.whenReady().then(async () => {
  const todo = formats.split(',').flatMap((f) => langs.split(',').flatMap((l) => nums.split(',').map((n) => [f, l, n])))
  await Promise.all([0, 1, 2].map(async () => { for (let j; (j = todo.shift()); ) { const [f, l, n] = j, [w, h] = D[f]
    const b = new BrowserWindow({ width: w, height: h, useContentSize: true, show: false, enableLargerThanScreen: true, webPreferences: { offscreen: true, partition: f + l + n } })
    b.webContents.on('console-message', (e) => e.level === 'error' && console.log(l, n, e.message.slice(0, 200)))
    await b.loadURL('file://' + path.join(__dirname, 'affiche.html') + '?cap=' + encodeURIComponent('file://' + path.resolve(cap)) + `#${l}-${f}-${n}`)
    for (let i = 0; i < 60 && b.getTitle() !== 'pret'; i++) await new Promise((r) => setTimeout(r, 100))
    await new Promise((r) => setTimeout(r, 350)); const i = await b.webContents.capturePage(); if (i.getSize().width !== w) console.log('taille', i.getSize())
    fs.writeFileSync(path.join(out, `${f}-${l}-${n}.png`), i.toPNG()); b.destroy() } }))
  app.exit(0) })
