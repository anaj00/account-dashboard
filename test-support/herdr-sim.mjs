// Stand-ins for Herdr, Codex and the quota service, used by test/switch-e2e.test.js.
// Loaded with --import into the real Deck and launcher, or run directly as fake Codex or hc.
// Everything lives in the temporary SIM_WORLD folder. Nothing here can reach real tabs or logins.
import childProcess from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import { randomBytes } from "node:crypto"
import { syncBuiltinESMExports } from "node:module"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"

const self = fileURLToPath(import.meta.url)
const world = process.env.SIM_WORLD
const role = process.argv[1] && path.resolve(process.argv[1]) === self ? process.argv[2] : "preload"
const tabFile = tab => path.join(world, tab + ".tab.json")
const readTab = tab => {
  for (let i = 0; ; i++) {
    try { return JSON.parse(fs.readFileSync(tabFile(tab), "utf8")) } catch (e) { if (i > 50) throw e; pause(5) }
  }
}
const pause = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
const writeTab = (tab, patch) => {
  const temp = tabFile(tab) + "." + process.pid
  fs.writeFileSync(temp, JSON.stringify({ ...readTab(tab), ...patch }))
  for (let i = 0; ; i++) {
    try { return fs.renameSync(temp, tabFile(tab)) } catch (e) { if (i > 100) throw e; pause(10) }
  }
}
const log = (...entry) => fs.appendFileSync(path.join(world, "events.log"), entry.join(" ") + "\n")

if (role === "preload") {
  for (const stream of [process.stdin, process.stdout]) Object.defineProperty(stream, "isTTY", { value: true })
  process.stdin.setRawMode = on => { process.stdin.isRaw = on }
  process.stdout.columns = 110
  process.stdout.rows = 30
  if (process.env.HC_TERMINAL_ID || process.argv.includes("--herdr-tab")) process.env.SIM_OWNER = String(process.pid)
  const real = childProcess.execFile
  const execFile = (file, args, options, done) => file === "hc"
    ? real(process.execPath, [self, "hc", ...args], options, done) : real(file, args, options, done)
  execFile[promisify.custom] = (file, args, options) => new Promise((resolve, reject) =>
    execFile(file, args, options, (error, stdout, stderr) =>
      error ? reject(Object.assign(error, { stdout, stderr })) : resolve({ stdout, stderr })))
  childProcess.execFile = execFile
  syncBuiltinESMExports()
  globalThis.fetch = async (_url, { headers }) => {
    const token = headers.Authorization.replace("Bearer ", "")
    const used_percent = JSON.parse(fs.readFileSync(path.join(world, "quota.json"), "utf8"))[token]
    return { ok: true, json: async () => ({ rate_limit: { primary_window: { used_percent } } }) }
  }
} else if (role === "hc") {
  const [command, tab, ...rest] = process.argv.slice(3)
  const tabs = () => fs.readdirSync(world).filter(f => f.endsWith(".tab.json")).map(f => f.split(".")[0])
  if (command === "ls") {
    console.log(JSON.stringify({ terminals: [...tabs().map(address => {
      const t = readTab(address)
      return { address, state: "live", agent: t.status ? "codex" : "powershell.exe", status: t.status?.state }
    }), { address: "mac/t9", state: "live", agent: "codex", status: "working" }] }))
  } else if (command === "get") {
    console.log(JSON.stringify({ address: tab, state: "live", ...readTab(tab) }))
  } else if (command === "read") {
    console.log(JSON.stringify({ complete: true, how: "screen", text: "› Ask Codex to do anything\n\n  Workspace\n  ← for agents" }))
  } else if (command === "send") {
    const { status } = readTab(tab)
    const expected = status?.state === "done" ? "/exit --json" : "/exit --if idle --json"
    if (rest.join(" ") !== expected) throw new Error("Unexpected send: " + rest)
    log("send", tab, status?.state)
    if (!["idle", "done"].includes(status?.state)) {
      console.error(JSON.stringify({ error: { kind: "status_mismatch", message: "no" } }))
      process.exit(10)
    }
    fs.writeFileSync(path.join(world, tab + ".in"), "/exit")
    console.log("{}")
  } else throw new Error("Unexpected hc " + command)
} else if (role === "codex") {
  const args = process.argv.slice(3)
  if (args[0] === "--help") { console.log("  --no-daemon"); process.exit(0) }
  if (args.includes("app-server")) {
    const { createInterface } = await import("node:readline")
    for await (const line of createInterface({ input: process.stdin })) {
      const { id } = JSON.parse(line)
      if (id) console.log(JSON.stringify({ id, result: { data: [], nextCursor: null } }))
    }
    process.exit(0)
  }
  const { DatabaseSync } = await import("node:sqlite")
  const home = process.env.CODEX_HOME, tab = process.env.HC_TERMINAL_ID
  const now = new Date(), stamp = now.getTime().toString(16).padStart(12, "0")
  const resumed = args.includes("resume") ? args.at(-1) : null
  const cwd = resumed ? args[args.indexOf("--cd") + 1] : process.env.SIM_CWD
  const id = resumed ?? stamp.slice(0, 8) + "-" + stamp.slice(8) + "-7000-8000-" + randomBytes(6).toString("hex")
  const login = JSON.parse(fs.readFileSync(path.join(home, "auth.json"), "utf8")).tokens.access_token
  log("start", tab, id, login, resumed ? "resumed" : "new", cwd)
  const dir = path.join(home, "sessions", String(now.getFullYear()), String(now.getMonth() + 1).padStart(2, "0"), String(now.getDate()).padStart(2, "0"))
  const file = path.join(dir, "rollout-" + id + ".jsonl")
  const record = (type, payload) => fs.appendFileSync(file, JSON.stringify({ timestamp: new Date().toISOString(), type, payload }) + "\n")
  fs.mkdirSync(dir, { recursive: true })
  if (!resumed) {
    record("session_meta", { id, thread_source: "user", cwd })
    record("event_msg", { type: "task_started", turn_id: "1" })
    record("event_msg", { type: "task_complete", turn_id: "1" })
  }
  const db = new DatabaseSync(path.join(home, "logs_1.sqlite"), { timeout: 5000 })
  db.prepare("insert into logs (ts, process_uuid, thread_id) values (?, ?, ?)").run(Math.floor(Date.now() / 1000), "pid:" + process.pid + ":sim", id)
  db.close()
  let turn = 1
  const status = state => writeTab(tab, { status: { state, app: "codex" }, turn, foreground: { pid: Number(process.env.SIM_OWNER), name: "node.exe", argv: [] } })
  status("idle")
  const input = path.join(world, tab + ".in"), born = Date.now()
  for (;;) {
    await new Promise(r => setTimeout(r, 40))
    if (fs.existsSync(path.join(world, "stop")) || Date.now() - born > 120000) process.exit(0)
    let text
    try {
      text = fs.readFileSync(input, "utf8")
      if (!text) continue // created but not written yet
      fs.rmSync(input)
    } catch { continue }
    if (text === "/exit") {
      if (fs.existsSync(path.join(world, tab + ".stubborn"))) continue
      const t = readTab(tab)
      writeTab(tab, { status: null, foreground: { ...t.foreground } })
      log("exit", tab, id)
      process.exit(0)
    }
    if (text === "work") { record("event_msg", { type: "task_started", turn_id: "2" }); status("working") }
    if (text === "finish") { turn++; record("event_msg", { type: "task_complete", turn_id: "2" }); status("idle") }
    if (text === "fail") { turn++; record("event_msg", { type: "task_complete", turn_id: "2" }); status("error") }
    if (text === "done") { turn++; record("event_msg", { type: "task_complete", turn_id: "2" }); status("done") }
    if (text === "open") status("idle") // a person looked at the finished tab
    if (text === "retrying") { turn++; status("error") } // error on screen, turn still open
  }
}
