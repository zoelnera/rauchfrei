// BeoVision Remote: a Wi-Fi remote for the B&O BeoVision Horizon.
// Runs in the free iPhone app "Scriptable". Setup and help: see README.md.
// Everything stays on your home network: it only talks to the TV, on port 8080.

const PORT = 8080
const STORE_IP = "beovision.ip"
const STORE_SOURCES = "beovision.sources"
const STORE_LAST = "beovision.lastSource"
const POWER_WAIT_MS = 180000 // how long "On" keeps trying to reach the TV
const VOLUME_STEP = 2
const COMMON_NETWORKS = ["192.168.178", "192.168.1", "192.168.0", "192.168.2"]

// ---------------------------------------------------------------- helpers

function sleep(ms) {
  return new Promise(resolve => Timer.schedule(ms, false, resolve))
}

function load(key) {
  return Keychain.contains(key) ? Keychain.get(key) : ""
}

function parse(text) {
  try { return JSON.parse(text) } catch (e) { return null }
}

// Never throws. status 0 means that nothing answered.
async function http(ip, method, path, body, timeoutSeconds) {
  const req = new Request("http://" + ip + ":" + PORT + "/" + path)
  req.method = method
  req.timeoutInterval = timeoutSeconds || 5
  if (body !== undefined) {
    req.headers = { "Content-Type": "application/json" }
    req.body = JSON.stringify(body)
  }
  let text = ""
  try {
    text = (await req.load()).toRawString() || ""
  } catch (e) {
    // An empty reply can also end up here, so look at the status below.
  }
  const status = (req.response && req.response.statusCode) || 0
  return { status, ok: status >= 200 && status < 300, json: parse(text) }
}

// ---------------------------------------------------------------- state

const state = {
  ip: load(STORE_IP),
  message: "",
  tone: "", // "", "ok" or "bad"
  busy: false,
  sources: parse(load(STORE_SOURCES)) || [],
  found: [],
}
let cancelled = false
let closed = false

function say(message, tone) {
  state.message = message
  state.tone = tone || ""
}

const stopped = () => cancelled || closed
const tv = (method, path, body, timeout) => http(state.ip, method, path, body, timeout)

const NO_ANSWER = "The TV is not answering. In standby that is normal if " +
  "“Wake on WLAN” is off. Press On and follow the steps."

// ---------------------------------------------------------------- power

// "on", "standby", "unknown" (answers, but not with its state) or "offline"
async function powerState() {
  const r = await tv("GET", "BeoDevice/powerManagement/standby", undefined, 4)
  if (!r.status) return "offline"
  const s = r.json && r.json.standby && r.json.standby.powerState
  if (!s) return "unknown"
  return s === "on" ? "on" : "standby"
}

async function waitUntilOn(ms) {
  const end = Date.now() + ms
  while (Date.now() < end && !stopped()) {
    await sleep(1000)
    if (await powerState() === "on") return true
  }
  return false
}

async function refreshSources() {
  const r = await tv("GET", "BeoZone/Zone/Sources")
  if (!r.ok || !r.json || !Array.isArray(r.json.sources)) return
  const list = r.json.sources
    .filter(e => Array.isArray(e) && e[1] && e[1].inUse !== false)
    .map(([id, s]) => ({
      id,
      name: s.friendlyName || id,
      type: (s.sourceType && s.sourceType.type) || "",
      borrowed: !!s.borrowed, // belongs to another B&O product
    }))
  if (!list.length) return
  state.sources = list
  Keychain.set(STORE_SOURCES, JSON.stringify(list))
}

function startSource() {
  const own = state.sources.filter(s => !s.borrowed)
  const last = load(STORE_LAST)
  return own.find(s => s.id === last) ||
    own.find(s => s.type === "TV") ||
    own.find(s => s.type === "HDMI") ||
    own[0]
}

function selectSource(id) {
  return tv("POST", "BeoZone/Zone/ActiveSources", { primaryExperience: { source: { id } } })
}

async function powerOn() {
  // 1. Reach the TV. Keep trying, so it can be caught while it starts up.
  const start = Date.now()
  let now = "offline"
  while (!stopped()) {
    now = await powerState()
    if (now !== "offline") break
    const left = Math.ceil((POWER_WAIT_MS - (Date.now() - start)) / 1000)
    if (left <= 0) {
      return say("The TV never answered. Check that the iPhone is on the same Wi-Fi, that the " +
        "address is right, and that Scriptable is allowed under iPhone Settings > Privacy & " +
        "Security > Local Network.", "bad")
    }
    say("Trying to reach the TV (" + left + " s left). Now pull the TV’s mains plug, wait " +
      "15 seconds and plug it back in. Leave this open.")
    await sleep(1500)
  }
  if (stopped()) return
  if (now === "on") {
    await refreshSources()
    return say("The TV reports that it is already on. If the picture is black, press Off, wait " +
      "10 seconds, then On. If that fails, unplug it for 15 seconds.", "ok")
  }

  // 2. BeoVision TVs start when a source is selected.
  say("TV found. Turning it on…")
  await refreshSources()
  const source = startSource()
  if (source) {
    await selectSource(source.id)
    if (await waitUntilOn(12000)) return say("The TV is on.", "ok")
    if (stopped()) return
  }

  // 3. Fallback: the direct power command.
  say("Still in standby. Trying the power command…")
  await tv("PUT", "BeoDevice/powerManagement/standby", { standby: { powerState: "on" } })
  if (await waitUntilOn(8000)) return say("The TV is on.", "ok")
  if (stopped()) return

  // 4. Last resort: the toggle. Only if standby is certain, or it could switch the TV off.
  if (await powerState() === "standby") {
    say("Still in standby. Trying the power key…")
    await tv("POST", "BeoZone/Zone/Device/TogglePower", { toBeReleased: false })
    if (await waitUntilOn(8000)) return say("The TV is on.", "ok")
    if (stopped()) return
  }
  say("The TV answers but did not confirm that it is on. If the screen is dark, unplug it for " +
    "15 seconds and try again. If it still stays dark, the fault is probably in the TV.", "bad")
}

async function powerOff() {
  const r = await tv("PUT", "BeoDevice/powerManagement/standby", { standby: { powerState: "standby" } })
  report(r, "The TV is going to standby.")
}

// ---------------------------------------------------------------- keys

function report(r, okText) {
  if (r.ok) say(okText || "", okText ? "ok" : "")
  else if (r.status) say("The TV refused that button (error " + r.status + ").", "bad")
  else say(NO_ANSWER, "bad")
}

async function pressKey(command) {
  report(await tv("POST", "BeoZone/Zone/" + command, { toBeReleased: false }))
}

async function getVolume() {
  const r = await tv("GET", "BeoZone/Zone/Sound/Volume")
  const v = r.json && (r.json.volume || r.json)
  const speaker = v && v.speaker
  return { r, speaker: speaker && Number.isFinite(speaker.level) ? speaker : null }
}

async function oneWay(command) {
  return tv("POST", "BeoOneWay/Input", { command, timestamp: Math.floor(Date.now() / 1000) })
}

async function changeVolume(direction) {
  const { r, speaker } = await getVolume()
  if (!r.status) return report(r)
  if (!speaker) return report(await oneWay(direction > 0 ? "VOLUME_UP" : "VOLUME_DOWN"))
  const range = speaker.range || {}
  const min = Number.isFinite(range.minimum) ? range.minimum : 0
  const max = Number.isFinite(range.maximum) ? range.maximum : 90
  const level = Math.max(min, Math.min(max, speaker.level + direction * VOLUME_STEP))
  report(await tv("PUT", "BeoZone/Zone/Sound/Volume/Speaker/Level", { level }), "Volume " + level)
}

async function toggleMute() {
  const { r, speaker } = await getVolume()
  if (!r.status) return report(r)
  if (!speaker) return report(await oneWay("PMUTE"))
  const muted = !speaker.muted
  report(await tv("PUT", "BeoZone/Zone/Sound/Volume/Speaker/Muted", { muted }), muted ? "Muted" : "Sound on")
}

async function chooseSource(id) {
  const source = state.sources.find(s => s.id === id)
  if (!source) return
  const r = await selectSource(id)
  if (r.ok) Keychain.set(STORE_LAST, id)
  report(r, source.name)
}

// ---------------------------------------------------------------- connection

function cleanAddress(text) {
  const ip = String(text).trim().replace(/^https?:\/\//i, "").replace(/[:\/].*$/, "").replace(/,/g, ".")
  const parts = ip.split(".")
  return parts.length === 4 && parts.every(p => /^\d{1,3}$/.test(p) && Number(p) < 256) ? ip : ""
}

async function useAddress(text) {
  const ip = cleanAddress(text)
  if (!ip) return say("That is not a valid address. It looks like 192.168.178.45.", "bad")
  if (ip !== state.ip) {
    state.sources = []
    for (const key of [STORE_SOURCES, STORE_LAST]) if (Keychain.contains(key)) Keychain.remove(key)
  }
  state.ip = ip
  state.found = []
  Keychain.set(STORE_IP, ip)
  await connect()
}

async function connect() {
  say("Connecting…")
  const now = await powerState()
  if (now === "offline") return say("Address saved. " + NO_ANSWER, "bad")
  await refreshSources()
  say(now === "on" ? "Connected. The TV is on."
    : now === "standby" ? "Connected. The TV is in standby: press On."
      : "Connected.", "ok")
}

async function identify(ip) {
  const r = await http(ip, "GET", "BeoDevice", undefined, 2)
  const d = r.json && r.json.beoDevice
  if (!d) return null
  const name = d.productFriendlyName && d.productFriendlyName.productFriendlyName
  const type = d.productId && d.productId.productType
  return { ip, name: [name, type].filter(Boolean).join(", ") || "B&O product" }
}

async function search(hint) {
  const typed = String(hint).trim().match(/^(\d{1,3}\.\d{1,3}\.\d{1,3})(\.|$)/)
  const networks = typed ? [typed[1]] : COMMON_NETWORKS
  state.found = []
  for (const net of networks) {
    for (let first = 1; first < 255 && !stopped(); first += 32) {
      say("Searching " + net + ".x (" + Math.round(first / 2.54) + " %)…")
      const batch = []
      for (let n = first; n < Math.min(255, first + 32); n++) batch.push(identify(net + "." + n))
      state.found = state.found.concat((await Promise.all(batch)).filter(Boolean))
    }
    if (state.found.length || stopped()) break
  }
  if (closed) return
  if (state.found.length) say("Found. Tap your TV below.", "ok")
  else if (!cancelled) {
    say("No TV found. It cannot be found while its network is asleep: unplug it for 15 seconds, " +
      "plug it back in, wait a minute and search again. Or enter the address from your router.", "bad")
  }
}

// ---------------------------------------------------------------- dispatch

const LONG = ["on", "search", "use"]

async function handle(msg) {
  const { action, value } = msg
  if (!state.ip && action !== "use" && action !== "search") {
    return say("First enter the TV’s address under Connection, or search for it.", "bad")
  }
  if (LONG.includes(action)) state.busy = true
  try {
    if (action === "on") await powerOn()
    else if (action === "off") await powerOff()
    else if (action === "key") await pressKey(value)
    else if (action === "digit") report(await tv("POST", "BeoZone/Zone/Digits", { digits: Number(value) }))
    else if (action === "volume") await changeVolume(Number(value))
    else if (action === "mute") await toggleMute()
    else if (action === "source") await chooseSource(value)
    else if (action === "use") await useAddress(value)
    else if (action === "search") await search(value)
  } catch (e) {
    say("Something went wrong: " + e, "bad")
  } finally {
    state.busy = false
  }
  if (cancelled && LONG.includes(action)) say("Stopped.")
  cancelled = false
}

// ---------------------------------------------------------------- page

const HTML = `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, viewport-fit=cover">
<style>
:root { color-scheme: dark; }
* { box-sizing: border-box; -webkit-tap-highlight-color: transparent; }
body { margin: 0; background: #141414; color: #f2f0ec; font: 17px -apple-system, system-ui, sans-serif;
  -webkit-user-select: none; user-select: none; }
main { max-width: 430px; margin: 0 auto; padding: 16px 16px calc(32px + env(safe-area-inset-bottom)); }
button { font: inherit; color: inherit; background: #2a2a2a; border: 0; border-radius: 14px; min-height: 54px;
  padding: 6px; touch-action: manipulation; }
button:active { background: #555; }
button:disabled { opacity: .35; }
.row { display: grid; gap: 10px; margin-top: 10px; }
.c2 { grid-template-columns: 1fr 1fr; } .c3 { grid-template-columns: repeat(3, 1fr); }
.c4 { grid-template-columns: repeat(4, 1fr); }
.power { grid-template-columns: 2fr 1fr; margin-top: 0; }
#on { background: #f2f0ec; color: #141414; font-size: 21px; font-weight: 600; min-height: 72px; }
#on:active { background: #c9c5bd; }
#status { min-height: 66px; margin: 14px 2px 4px; line-height: 1.35; font-size: 16px; color: #c9c5bd; }
#status.ok { color: #8fd3a0; } #status.bad { color: #ffab91; }
#stop { width: 100%; margin-bottom: 6px; }
.big { font-size: 24px; }
.colour::before { content: ""; display: block; height: 8px; border-radius: 4px; margin: 0 12px; background: var(--c); }
h2 { font-size: 15px; font-weight: 600; color: #a8a49c; margin: 26px 2px 0; }
input { width: 100%; font: inherit; color: inherit; background: #1f1f1f; border: 1px solid #555; border-radius: 14px;
  padding: 14px; margin-top: 10px; -webkit-user-select: text; user-select: text; }
[hidden] { display: none !important; }
</style></head><body><main>
<div class="row power"><button id="on" data-a="on">On</button><button data-a="off">Off</button></div>
<div id="status" role="status"></div>
<button id="stop" data-a="cancel" hidden>Stop</button>

<div class="row c3">
  <button data-a="volume" data-v="1">Vol +</button>
  <button data-a="mute">Mute</button>
  <button data-a="key" data-v="List/StepUp">P +</button>
  <button data-a="volume" data-v="-1">Vol −</button>
  <button data-a="key" data-v="Device/Information">Info</button>
  <button data-a="key" data-v="List/StepDown">P −</button>
</div>

<div class="row c3" style="margin-top:22px">
  <button data-a="key" data-v="Menu/Root">Menu</button>
  <button class="big" aria-label="Up" data-a="key" data-v="Cursor/Up">↑</button>
  <button data-a="key" data-v="Menu/ElectronicProgramGuide">Guide</button>
  <button class="big" aria-label="Left" data-a="key" data-v="Cursor/Left">←</button>
  <button data-a="key" data-v="Cursor/Select">OK</button>
  <button class="big" aria-label="Right" data-a="key" data-v="Cursor/Right">→</button>
  <button data-a="key" data-v="Cursor/Back">Back</button>
  <button class="big" aria-label="Down" data-a="key" data-v="Cursor/Down">↓</button>
  <button data-a="key" data-v="Cursor/Exit">Exit</button>
</div>

<h2>Numbers and PIN</h2>
<div class="row c3" id="digits"></div>

<div class="row c4" style="margin-top:22px">
  <button class="colour" aria-label="Red" style="--c:#e0483e" data-a="key" data-v="Generic/Red"></button>
  <button class="colour" aria-label="Green" style="--c:#3fa45b" data-a="key" data-v="Generic/Green"></button>
  <button class="colour" aria-label="Yellow" style="--c:#e8c33c" data-a="key" data-v="Generic/Yellow"></button>
  <button class="colour" aria-label="Blue" style="--c:#4a7fd6" data-a="key" data-v="Generic/Blue"></button>
</div>
<div class="row c4">
  <button data-a="key" data-v="Stream/Rewind">Rew</button>
  <button data-a="key" data-v="Stream/Play">Play</button>
  <button data-a="key" data-v="Stream/Pause">Pause</button>
  <button data-a="key" data-v="Stream/Wind">Fwd</button>
</div>

<div id="sourceBox" hidden><h2>Sources</h2><div class="row c2" id="sources"></div></div>

<h2>Connection</h2>
<input id="ip" type="text" inputmode="decimal" autocomplete="off" aria-label="TV address" placeholder="TV address, e.g. 192.168.178.45">
<div class="row c2"><button data-a="use">Save address</button><button data-a="search">Search for TV</button></div>
<div class="row" id="found"></div>
</main>
<script>
var queue = [], last = "";
function el(id) { return document.getElementById(id); }
function make(parent, label, action, value) {
  var b = document.createElement("button");
  b.textContent = label; b.dataset.a = action; b.dataset.v = value;
  parent.appendChild(b);
}
["1","2","3","4","5","6","7","8","9","0"].forEach(function (d) { make(el("digits"), d, "digit", d); });
el("digits").lastChild.style.gridColumn = "2";
document.addEventListener("click", function (e) {
  var b = e.target.closest("button");
  if (!b || b.disabled) return;
  var a = b.dataset.a, v = b.dataset.v || "";
  if (a === "use" || a === "search") {
    if (b.dataset.v) el("ip").value = v; else v = el("ip").value;
    el("ip").blur();
    window.scrollTo(0, 0);
  }
  queue.push({ action: a, value: v });
});
// Called by Scriptable several times a second: shows the state, returns the taps.
function sync(s) {
  var text = JSON.stringify(s);
  if (text !== last) {
    if (!last) el("ip").value = s.ip;
    last = text;
    el("status").textContent = s.message;
    el("status").className = s.tone;
    el("stop").hidden = !s.busy;
    document.querySelectorAll("button").forEach(function (b) { b.disabled = s.busy && b.id !== "stop"; });
    el("sourceBox").hidden = !s.sources.length;
    el("sources").textContent = "";
    s.sources.forEach(function (x) { make(el("sources"), x.name, "source", x.id); });
    el("found").textContent = "";
    s.found.forEach(function (x) { make(el("found"), x.name + " (" + x.ip + ")", "use", x.ip); });
    if (s.busy) document.querySelectorAll("#sources button, #found button").forEach(function (b) { b.disabled = true; });
  }
  return JSON.stringify(queue.splice(0));
}
</script></body></html>`

// ---------------------------------------------------------------- main

async function main() {
  const view = new WebView()
  await view.loadHTML(HTML)
  view.present(true).then(() => { closed = true }, () => { closed = true })

  // Taps are handled one after the other. Stop skips the line.
  let work = Promise.resolve()
  if (state.ip) work = work.then(connect)
  else say("Welcome. Enter the TV’s address under Connection below, or search for it.")

  let failures = 0
  while (!closed) {
    try {
      const taps = JSON.parse(await view.evaluateJavaScript("sync(" + JSON.stringify(state) + ")"))
      failures = 0
      for (const tap of taps) {
        if (tap.action === "cancel") cancelled = state.busy
        else work = work.then(() => handle(tap))
      }
    } catch (e) {
      if (++failures > 50) throw e
    }
    await sleep(120)
  }
}

await main()
Script.complete()
