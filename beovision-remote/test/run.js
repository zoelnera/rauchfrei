// End-to-end test: runs the real script with Scriptable's API replaced by
// Chromium (WebView) and a simulated TV. Usage: node test/run.js
const fs = require("fs"), path = require("path"), httpMod = require("http"), assert = require("assert")
const { chromium } = require("playwright")
const src = fs.readFileSync(path.join(__dirname, "..", "BeoVision Remote.js"), "utf8")
const FAST = 20 // time runs 20x faster in the tests

function makeTv(opts = {}) {
  const tv = { power: "standby", online: true, wakes: "source", level: 30, max: 60, muted: false, noVolume: false, log: [], ...opts }
  tv.server = httpMod.createServer((q, s) => {
    let b = ""
    q.on("data", d => b += d).on("end", () => {
      if (!tv.online) return q.socket.destroy()
      const body = b ? JSON.parse(b) : null, key = q.method + " " + q.url.slice(1)
      if (q.method !== "GET") tv.log.push([key, body])
      const send = (o, c = 200) => { s.writeHead(c); s.end(o ? JSON.stringify(o) : "") }
      switch (key) {
        case "GET BeoDevice": return send({ beoDevice: { productId: { productType: "BeoVision Horizon" }, productFriendlyName: { productFriendlyName: "Living room" } } })
        case "GET BeoDevice/powerManagement/standby": return send({ standby: { powerState: tv.power } })
        case "PUT BeoDevice/powerManagement/standby":
          if (body.standby.powerState === "standby" || tv.wakes === "put") tv.power = body.standby.powerState
          return send()
        case "GET BeoZone/Zone/Sources": return send({ sources: [
          ["radio:1", { friendlyName: "Radio <b>", inUse: true, borrowed: true, sourceType: { type: "RADIO" } }],
          ["hdmi:1", { friendlyName: "HDMI 1", inUse: true, borrowed: false, sourceType: { type: "HDMI" } }],
          ["tv:1", { friendlyName: "TV", inUse: true, borrowed: false, sourceType: { type: "TV" } }],
          ["x:1", { friendlyName: "Unused", inUse: false, borrowed: false, sourceType: { type: "HDMI" } }]] })
        case "POST BeoZone/Zone/ActiveSources": if (tv.wakes === "source") tv.power = "on"; return send()
        case "POST BeoZone/Zone/Device/TogglePower": if (tv.wakes !== "never") tv.power = tv.power === "on" ? "standby" : "on"; return send()
        case "GET BeoZone/Zone/Sound/Volume": return tv.noVolume ? send(null, 404) : send({ volume: { speaker: { level: tv.level, muted: tv.muted, range: { minimum: 0, maximum: tv.max } } } })
        case "PUT BeoZone/Zone/Sound/Volume/Speaker/Level": tv.level = body.level; return send()
        case "PUT BeoZone/Zone/Sound/Volume/Speaker/Muted": tv.muted = body.muted; return send()
        case "POST BeoZone/Zone/Menu/Root": return send(null, 404)
        default: return send()
      }
    })
  })
  return new Promise(r => tv.server.listen(0, "127.0.0.1", () => { tv.port = tv.server.address().port; r(tv) }))
}

async function launch(browser, tv, store = {}) {
  const page = await browser.newPage({ viewport: { width: 402, height: 874 }, deviceScaleFactor: 1 })
  const errors = []
  page.on("pageerror", e => errors.push(String(e)))
  let dismiss
  const t0 = Date.now()
  class FastDate extends Date { static now() { return t0 + (Date.now() - t0) * FAST } }
  const env = {
    Date: FastDate,
    Timer: { schedule: (ms, rep, fn) => setTimeout(fn, ms / FAST) },
    Keychain: { contains: k => k in store, get: k => { if (!(k in store)) throw Error("missing " + k); return store[k] },
      set: (k, v) => { assert.equal(typeof v, "string"); store[k] = v }, remove: k => { delete store[k] } },
    WebView: class {
      loadHTML(h) { return page.setContent(h) }
      present() { return new Promise(r => { dismiss = r }) }
      evaluateJavaScript(js) { return page.evaluate(js) }
    },
    Request: class {
      constructor(u) { this.url = u }
      load() {
        const u = new URL(this.url)
        assert.equal(u.port, "8080")
        return new Promise((ok, no) => {
          if (u.hostname !== "192.168.178.45") return setTimeout(() => no(Error("timed out")), 1)
          const q = httpMod.request({ host: "127.0.0.1", port: tv.port, path: u.pathname, method: this.method, headers: this.headers, agent: false }, s => {
            let b = ""
            s.on("data", d => b += d).on("end", () => { this.response = { statusCode: s.statusCode }
              b ? ok({ toRawString: () => b }) : no(Error("empty")) })
          })
          q.on("error", no); q.end(this.body)
        })
      }
    },
    Script: { complete() { env.done = true } },
  }
  const AsyncFunction = (async () => {}).constructor
  const names = ["Date", "Timer", "Keychain", "WebView", "Request", "Script"]
  const run = new AsyncFunction(...names, src)(...names.map(n => env[n]))
  const status = re => page.waitForFunction(r => new RegExp(r).test(document.getElementById("status").textContent), re, { timeout: 20000 })
  const tap = sel => page.click(sel)
  return { page, store, status, tap, errors, async end() { dismiss(); await run; assert(env.done); assert.deepEqual(errors, []); await page.close(); tv.server.close() } }
}

const IP = { "beovision.ip": "192.168.178.45" }
const paths = tv => tv.log.map(l => l[0])
const btn = v => `button[data-v="${v}"]`
const tests = {
  async "on: selects the TV source, no toggle"(b) {
    const tv = await makeTv(), a = await launch(b, tv, { ...IP })
    await a.status("in standby"); await a.tap("#on"); await a.status("The TV is on")
    assert.deepEqual(tv.log, [["POST BeoZone/Zone/ActiveSources", { primaryExperience: { source: { id: "tv:1" } } }]])
    await a.end()
  },
  async "on: falls back to the power command, then the toggle"(b) {
    for (const wakes of ["put", "toggle"]) {
      const tv = await makeTv({ wakes }), a = await launch(b, tv, { ...IP })
      await a.status("in standby"); await a.tap("#on"); await a.status("The TV is on")
      assert.equal(tv.power, "on"); assert.equal(paths(tv).some(p => /Toggle/.test(p)), wakes === "toggle")
      await a.end()
    }
  },
  async "on: honest when the TV never wakes"(b) {
    const tv = await makeTv({ wakes: "never" }), a = await launch(b, tv, { ...IP })
    await a.status("in standby"); await a.tap("#on"); await a.status("did not confirm"); await a.end()
  },
  async "on: does not switch off a TV that is already on"(b) {
    const tv = await makeTv({ power: "on" }), a = await launch(b, tv, { ...IP })
    await a.status("TV is on"); await a.tap("#on"); await a.status("already on")
    assert.deepEqual(tv.log, []); await a.end()
  },
  async "on: catches the TV when it comes back after unplugging"(b) {
    const tv = await makeTv({ online: false }), a = await launch(b, tv, { ...IP })
    await a.status("not answering"); await a.tap("#on"); await a.status("pull the TV")
    if (process.env.SHOT) await a.page.screenshot({ path: process.env.SHOT + "/wait.png", fullPage: true })
    tv.online = true; await a.status("The TV is on"); await a.end()
  },
  async "on: gives up after the time limit, and Stop works"(b) {
    const tv = await makeTv({ online: false }), a = await launch(b, tv, { ...IP })
    await a.status("not answering"); await a.tap("#on"); await a.status("never answered")
    await a.tap("#on"); await a.status("pull the TV"); await a.tap("#stop"); await a.status("Stopped")
    assert(await a.page.isEnabled("#on"))
    tv.online = true; await a.tap(btn("1")); await a.status("Volume 32"); await a.tap("#on"); await a.status("The TV is on"); await a.end()
  },
  async "keys, digits, volume, mute, sources, off"(b) {
    const tv = await makeTv({ power: "on", level: 57 }), a = await launch(b, tv, { ...IP })
    await a.status("TV is on")
    if (process.env.SHOT) await a.page.screenshot({ path: process.env.SHOT + "/main.png", fullPage: true })
    await a.tap(btn("Cursor/Up")); await a.tap(btn("Cursor/Select"))
    for (const d of "1230") await a.tap(`button[data-a=digit][data-v="${d}"]`)
    await a.tap(btn("1")); await a.status("Volume 59"); await a.tap(btn("1")); await a.status("Volume 60")
    await a.tap(btn("-1")); await a.status("Volume 58")
    await a.tap("button[data-a=mute]"); await a.status("Muted"); await a.tap("button[data-a=mute]"); await a.status("Sound on")
    await a.tap(btn("Menu/Root")); await a.status("error 404")
    await a.tap(btn("hdmi:1")); await a.status("HDMI 1"); assert.equal(a.store["beovision.lastSource"], "hdmi:1")
    assert.equal(await a.page.locator("#sources button").count(), 3)
    await a.tap("button[data-a=off]"); await a.status("going to standby"); assert.equal(tv.power, "standby")
    assert.deepEqual(tv.log.slice(0, 6), [["POST BeoZone/Zone/Cursor/Up", { toBeReleased: false }], ["POST BeoZone/Zone/Cursor/Select", { toBeReleased: false }],
      ...[1, 2, 3, 0].map(digits => ["POST BeoZone/Zone/Digits", { digits }])])
    await a.end()
  },
  async "volume falls back when the level cannot be read"(b) {
    const tv = await makeTv({ power: "on", noVolume: true }), a = await launch(b, tv, { ...IP })
    await a.status("TV is on"); await a.tap(btn("1")); await a.page.waitForTimeout(400)
    assert.equal(tv.log[0][0], "POST BeoOneWay/Input"); assert.equal(tv.log[0][1].command, "VOLUME_UP"); await a.end()
  },
  async "first start: search, pick, remember; bad address rejected"(b) {
    const tv = await makeTv(), a = await launch(b, tv)
    await a.status("Welcome"); await a.tap("#on"); await a.status("First enter")
    await a.page.fill("#ip", "hello"); await a.tap("button[data-a=use]"); await a.status("not a valid")
    await a.page.fill("#ip", ""); await a.tap("button[data-a=search]"); await a.status("Tap your TV")
    await a.tap("#found button"); await a.status("in standby")
    assert.equal(a.store["beovision.ip"], "192.168.178.45")
    assert.equal(await a.page.inputValue("#ip"), "192.168.178.45"); await a.end()
  },
}
;(async () => {
  const browser = await chromium.launch()
  let failed = 0
  for (const [name, fn] of Object.entries(tests)) {
    try { await fn(browser); console.log("ok   " + name) } catch (e) { failed++; console.log("FAIL " + name + "\n" + e.stack) }
  }
  await browser.close()
  process.exit(failed ? 1 : 0)
})()
