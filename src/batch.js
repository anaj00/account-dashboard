import { execFile } from "node:child_process"
import { randomUUID } from "node:crypto"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { promisify } from "node:util"
import { currentChat, userChat } from "./bring-back.js"

const address = /^t[a-z0-9]+$/
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/
const root = home => path.join(home, "deck-tabs")
const supported = home => ["win32", "darwin"].includes(process.platform) &&
  !path.relative(path.join(os.homedir(), ".codex-dashboard"), home)
const alive = pid => {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false
  try { process.kill(pid, 0); return true } catch (e) { return e.code !== "ESRCH" }
}
async function read(file) {
  try { return JSON.parse(await fs.readFile(file, "utf8")) }
  catch (e) { if (e.code === "ENOENT") return null; throw e }
}
async function write(file, data) {
  const temp = file + "." + randomUUID()
  await fs.writeFile(temp, JSON.stringify(data), { mode: 0o600, flag: "wx" })
  await fs.rename(temp, file)
}

// The launcher stays attached to its own TTY. Only a confirmed plan matching
// this exact launch can restart it. No command strings are sent to shells.
export async function managedLaunch(home, env, start) {
  const tab = env.HC_TERMINAL_ID
  if (!supported(home) || !address.test(tab) || !process.stdin.isTTY) return start()
  return runLauncher(home, tab, start)
}

export async function runLauncher(home, tab, start) {
  const dir = root(home)
  await fs.mkdir(dir, { recursive: true, mode: 0o700 })
  const file = path.join(dir, process.pid + ".json")
  const lock = path.join(dir, "switch")
  let resume
  try {
    for (;;) {
      const run = { tab, owner: process.pid, nonce: randomUUID(), since: Date.now() - 1000 }
      await write(file, run)
      if (!resume && alive((await read(lock))?.owner)) throw new Error("Deck switch in progress. Try again after it finishes.")
      await start(resume, async (pid, child) => {
        run.child = child
        run.pid = pid
        await write(file, run)
      })
      const plan = await read(lock)
      const row = plan?.rows.find(r => r.nonce === run.nonce)
      if (!row) return
      await write(file, { ...run, stopped: true })
      if (!row.selected) return
      const deadline = Date.now() + 120000
      while (Date.now() < deadline) {
        const state = await read(lock)
        if (state?.id !== plan.id || !alive(state.owner)) return
        if (state.ready) {
          if (!uuid.test(row.id) || !await validDir(row.cwd)) throw new Error("Invalid resume target")
          resume = row
          break
        }
        await sleep(200)
      }
      if (resume !== row) return
    }
  } finally { await fs.rm(file, { force: true }) }
}

async function validDir(cwd) {
  return path.isAbsolute(cwd) && (await fs.stat(cwd).catch(() => null))?.isDirectory()
}

async function hc(...args) {
  try {
    const { stdout } = await promisify(execFile)("hc", args, {
      timeout: 6000, windowsHide: true, maxBuffer: 8 * 1024 * 1024,
    })
    if (args[0] === "ls") return JSON.parse(stdout).terminals
  } catch { throw new Error("Herdr did not confirm " + args[0] + ". Check tabs before retrying.") }
}

export function idle(term) {
  return term?.state === "live" && term.status?.state === "idle" && !term.status.kind &&
    Object.values(term.records ?? {}).every(r => ["idle", "done"].includes(r.state))
}

async function identify(term, run, home) {
  if (!idle(term)) throw new Error(run.tab + " is " + (term?.status?.state || "unverified"))
  const pid = term.foreground?.pid
  if (!pid || !alive(run.pid) || !/codex/i.test(term.status.app || term.foreground.name)) throw new Error(run.tab + " has no verified Codex process")
  let chat
  if (process.platform === "darwin") {
    const label = JSON.parse(term.labels?.["heeler.chat"] || "null")
    if (label?.pid === pid && uuid.test(label.session) && term.foreground.name === "codex") {
      const { stdout } = await promisify(execFile)("/usr/sbin/lsof", ["-p", String(pid), "-Fn"])
      if (stdout.split("\n").includes("n" + path.join(home, "thread-writer-locks", label.session + ".lock")))
        chat = await userChat(home, label.session)
    }
  } else if ([run.pid, run.owner, run.child].includes(pid)) {
    chat = await currentChat(home, run.pid, run.since)
  }
  if (!chat || !uuid.test(chat.id) || !await validDir(chat.cwd))
    throw new Error(run.tab + " cannot verify thread or folder")
  return { ...chat, tab: run.tab, nonce: run.nonce, owner: run.owner, turn: term.turn, pid }
}

export async function inspectTabs(home, partial = false) {
  if (!supported(home)) throw new Error("Use the default Deck home on Windows or Mac")
  const dir = root(home)
  const files = await fs.readdir(dir).catch(e => { if (e.code === "ENOENT") return []; throw e })
  const runs = new Map()
  const parked = new Map()
  for (const file of files.filter(f => /^\d+\.json$/.test(f))) {
    const run = await read(path.join(dir, file))
    if (!run || !alive(run.owner)) continue
    if (run.stopped) { parked.set(run.tab, run.owner); continue }
    if (runs.has(run.tab)) throw new Error("Duplicate launcher in " + run.tab)
    runs.set(run.tab, run)
  }
  const terms = (await hc("ls", "--json")).filter(t => address.test(t.address))
  for (const t of terms) {
    if (runs.has(t.address) || (parked.has(t.address) && parked.get(t.address) === t.foreground?.pid)) continue
    if (/codex/i.test(t.status?.app || "") || /^codex(\.exe)?$/i.test(t.foreground?.name || "") ||
        t.foreground?.argv?.some(a => /codex-isolated(\.js)?$/i.test(a)))
      throw new Error(t.address + " has unmanaged Codex. Close it before switching.")
  }
  const rows = []
  for (const run of runs.values()) {
    let row
    try { row = await identify(terms.find(t => t.address === run.tab), run, home) }
    catch (error) {
      if (partial) continue
      throw error
    }
    if (rows.some(r => r.id === row.id)) throw new Error("Duplicate thread in " + row.tab)
    rows.push(row)
  }
  return rows
}

export function checkPlan(expected, actual) {
  if (expected.length !== actual.length || expected.some(row => !actual.some(other =>
    ["tab", "nonce", "id", "cwd", "turn", "pid"].every(k => row[k] === other[k]))))
    throw new Error("Tabs changed. Refresh and review again.")
}

export async function switchTabs(home, rows, verify, activate, io = {}) {
  const inspect = io.inspect ?? (partial => inspectTabs(home, partial))
  const exit = io.exit ?? (tab => hc("send", tab, "/exit", "--if", "idle", "--json"))
  const dir = root(home)
  const lock = path.join(dir, "switch")
  const plan = { id: randomUUID(), owner: process.pid, rows }
  const selected = rows.filter(r => r.selected)
  if (!selected.length || rows.some(r => !address.test(r.tab) || !uuid.test(r.id)) ||
      new Set(rows.map(r => r.id)).size !== rows.length) throw new Error("Invalid selection")
  await fs.mkdir(dir, { recursive: true, mode: 0o700 })
  await fs.writeFile(lock, JSON.stringify(plan), { flag: "wx", mode: 0o600 })
    .catch(() => { throw new Error("Switch locked. Check deck-tabs/switch before retrying.") })
  let stage = "Login unchanged"
  try {
    await verify()
    checkPlan(rows, await inspect())
    await write(path.join(dir, "last.json"), { rows: rows.map(({ tab, id, cwd, selected }) =>
      ({ tab, id, cwd, selected: Boolean(selected) })) })
    let pending = [...rows]
    for (const row of rows) {
      checkPlan(pending, await inspect())
      await exit(row.tab)
      pending = pending.slice(1)
      for (let i = 0; ; i++) {
        const run = await read(path.join(dir, row.owner + ".json"))
        if (row.selected && run?.nonce !== row.nonce) throw new Error(row.tab + " launcher lost")
        if (!run || run.stopped) break
        if (i >= 24) throw new Error(row.tab + " did not exit")
        await sleep(200)
      }
    }
    await verify()
    checkPlan([], await inspect())
    for (const row of selected) {
      const run = await read(path.join(dir, row.owner + ".json"))
      if (!run?.stopped || run.nonce !== row.nonce || !alive(row.owner) || !await validDir(row.cwd))
        throw new Error(row.tab + " no longer ready")
    }
    stage = "Verify active login"
    await activate()
    stage = "Login switched"
    await write(lock, { ...plan, ready: true })
    const missing = new Set(selected.map(r => r.tab))
    for (let i = 0; i < 40; i++) {
      await sleep(500)
      const live = await inspect(true).catch(() => [])
      for (const row of selected) {
        if (live.some(r => r.tab === row.tab && r.id === row.id && r.cwd === row.cwd && r.nonce !== row.nonce))
          missing.delete(row.tab)
      }
      if (!missing.size) return "Resumed " + selected.length + " tabs"
    }
    return "Switched. Check before retrying: " + [...missing].join(", ")
  } catch (e) {
    throw new Error(stage + ". " + e.message)
  } finally { await fs.unlink(lock) }
}
