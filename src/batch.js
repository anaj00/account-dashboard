import { execFile } from "node:child_process"
import { randomUUID } from "node:crypto"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { promisify } from "node:util"
import { currentChat, openThreads, startupSession, turnOpen, userChat } from "./bring-back.js"

const address = /^t[a-z0-9]+$/
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/
const root = home => path.join(home, "deck-tabs")
const supported = home => ["win32", "darwin"].includes(process.platform) &&
  !path.relative(path.join(os.homedir(), ".codex-dashboard"), home)
const alive = pid => {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false
  try { process.kill(pid, 0); return true } catch (e) { return e.code !== "ESRCH" }
}
// Windows briefly refuses to open, or to replace, a file another process is using.
const busyFile = e => process.platform === "win32" && ["EPERM", "EACCES", "EBUSY"].includes(e.code)
async function read(file) {
  for (let i = 0; ; i++) {
    try { return JSON.parse(await fs.readFile(file, "utf8")) }
    catch (e) {
      if (e.code === "ENOENT") return null
      if (i >= 40 || !busyFile(e)) throw e
      await sleep(50)
    }
  }
}
async function write(file, data) {
  const temp = file + "." + randomUUID()
  await fs.writeFile(temp, JSON.stringify(data), { mode: 0o600, flag: "wx" })
  for (let i = 0; ; i++) {
    try { return await fs.rename(temp, file) }
    catch (e) {
      if (i >= 40 || !busyFile(e)) {
        await fs.rm(temp, { force: true })
        throw e
      }
      await sleep(50)
    }
  }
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
      const failed = await start(resume, async (pid, child) => {
        run.child = child
        run.pid = pid
        await write(file, run)
      }).then(() => null, error => error)
      const plan = await read(lock)
      const row = plan?.rows.find(r => r.nonce === run.nonce)
      if (!row) {
        if (failed) throw failed
        return
      }
      await write(file, { ...run, stopped: true })
      if (process.stdout.isTTY) process.stdout.write("Deck is switching accounts. This chat reopens here if it was selected.\r\n")
      // Close only when told to. If Deck cancels or crashes, bring the chat back.
      for (;;) {
        const state = await read(lock)
        if (state?.id !== plan.id || !alive(state.owner)) break
        if (state.ready) {
          if (!state.aborted && !row.selected) return
          break
        }
        await sleep(200)
      }
      if (!uuid.test(row.id) || !await validDir(row.cwd)) throw new Error("Cannot reopen chat " + row.id + ". Its folder is missing.")
      resume = row
    }
  } finally { await fs.rm(file, { force: true }) }
}

async function validDir(cwd) {
  return path.isAbsolute(cwd) && (await fs.stat(cwd).catch(() => null))?.isDirectory()
}

async function hc(...args) {
  try {
    const { stdout } = await promisify(execFile)("hc", args, {
      // Herdr can hold a send for 60 seconds while someone has an unsent draft.
      // Giving up sooner could let /exit arrive after Deck has moved on.
      timeout: args[0] === "send" ? 75000 : 10000, windowsHide: true, maxBuffer: 8 * 1024 * 1024,
    })
    if (args[0] === "ls") return JSON.parse(stdout).terminals
    if (args[0] === "get" || args[0] === "read") return JSON.parse(stdout)
  } catch (e) {
    let kind
    try { kind = JSON.parse(e.stderr).error.kind } catch { /* No structured reason. */ }
    if (args[0] === "send" && ["status_mismatch", "blocked", "finished", "not_found"].includes(kind))
      throw Object.assign(new Error(args[1] + " is no longer idle"), { refused: true })
    throw new Error("Herdr did not confirm " + args[0] + ". Check tabs before retrying.")
  }
}

// hc ls returns compact rows. Only hc get supplies process and child status.
export async function terminalDetails(tabs, query = hc) {
  const list = await query("ls", "--json")
  return Promise.all(list.filter(t => address.test(t.address)).map(async summary => {
    const tab = summary.address
    if (!tabs.has(tab) && !/codex/i.test(summary.agent || "")) return summary
    const detail = await query("get", tab, "--json")
    if (detail?.address !== tab) throw new Error(tab + " could not be verified")
    return { ...detail, agent: summary.agent }
  }))
}

// Why a tab must not be asked to exit, going by Herdr. Null means its turn is over.
// "error" and "done" are finished turns too, but Codex's own record must agree.
export function busyReason(term) {
  const { state, kind } = term?.status ?? {}
  if (term?.state !== "live") return "terminal closed"
  if (state === "blocked" || kind) return "waiting for your answer"
  if (state === "working") return "working"
  if (Object.values(term.records ?? {}).some(r => !["idle", "done"].includes(r.state))) return "helper still working"
  return ["idle", "done", "error"].includes(state) ? null : "status unknown"
}

export function isCodex(term) {
  const front = term.foreground
  // A status left behind by a Codex that crashed back to the shell is not a running Codex.
  if (front && front.pid === term.pid && /^-?(powershell|pwsh|cmd|nu|bash|zsh|fish|sh)(\.exe)?$/i.test(front.name)) return false
  return /codex/i.test(term.agent || "") || /codex/i.test(term.status?.app || "") || /^codex(\.exe)?$/i.test(front?.name || "") ||
    Boolean(front?.argv?.some(a => /(^|[\\/])codex-isolated(\.js)?$/i.test(a)))
}

async function findChat(term, run, home, threads) {
  if (process.platform === "win32") return currentChat(home, run.pid, run.since)
  // The process that holds a conversation's lock is the one writing it.
  const pid = term.foreground.pid
  const chats = (await Promise.all(threads.filter(t => t.pid === pid).map(t => userChat(home, t.id)))).filter(Boolean)
  if (chats.length < 2) return chats[0]
  let label
  try { label = JSON.parse(term.labels["heeler.chat"]) } catch { return null }
  return label?.pid === pid ? chats.find(c => c.id === label.session) : null
}

// A completed reply can remain "done" in hc even after the tab is read.
// Only accept the empty Codex composer, never a draft or an unfamiliar screen.
export function emptyComposer(screen) {
  if (!screen?.complete || screen.how !== "screen" || typeof screen.text !== "string") return false
  const lines = screen.text.trimEnd().split(/\r?\n/).slice(-6)
  const prompt = lines.findLastIndex(line => line.trimStart().startsWith("›"))
  return prompt >= 0 && lines[prompt].trim() === "› Ask Codex to do anything" &&
    lines[prompt + 1]?.trim() === "" && lines.at(-1).includes("for agents")
}

async function describe(term, run, home, threads, query = hc) {
  const pid = term.foreground?.pid
  const row = { tab: run.tab, nonce: run.nonce, owner: run.owner, turn: term.turn, pid, manual: term.status?.state !== "idle" }
  const codex = process.platform === "win32" ? run.pid : pid
  if (!codex || !alive(codex) || !isCodex(term)) return { ...row, problem: "Codex is still starting. If this stays, reopen the chat" }
  const chat = await findChat(term, run, home, threads)
  if (chat && uuid.test(chat.id)) Object.assign(row, { id: chat.id, cwd: chat.cwd })
  row.problem = busyReason(term)
  if (row.problem) return row
  if (!row.id) return { ...row, problem: "no saved chat found. Type /exit there" }
  if (!await validDir(row.cwd)) return { ...row, problem: "chat folder is missing" }
  if (await turnOpen(home, row.id, run.since) !== false) return { ...row, problem: "working" }
  for (const { id } of threads.filter(t => t.pid === codex && t.id !== row.id)) {
    const open = await turnOpen(home, id, run.since)
    if (open) return { ...row, problem: "helper still working" }
    if (open === null) {
      const mainLocked = threads.some(t => t.pid === codex && t.id === row.id)
      if (process.platform === "win32" && mainLocked && await startupSession(home, id, row.id, run)) continue
      // Keep checking later threads for real work even when manual exit is required.
      Object.assign(row, { manual: true, manualExit: true })
    }
  }
  if (!row.manualExit && term.status.state === "done") {
    const screen = await query("read", row.tab, "--json").catch(() => null)
    if (emptyComposer(screen)) row.manual = false
    else Object.assign(row, { manualExit: true, checkInput: true })
  }
  return row
}

// Every tab that shares this login, plus anything that must be closed first.
// Rows with a problem block the switch. They are listed together, never one at a time.
export async function inspectTabs(home, io = {}) {
  if (!supported(home)) throw new Error("Use the default Deck home on Windows or Mac")
  const dir = root(home)
  const files = await fs.readdir(dir).catch(e => { if (e.code === "ENOENT") return []; throw e })
  const runs = []
  for (const file of files.filter(f => /^\d+\.json$/.test(f))) {
    const run = await read(path.join(dir, file))
    if (run && alive(run.owner)) runs.push(run)
  }
  const terms = await terminalDetails(new Set(runs.map(r => r.tab)), io.query)
  const threads = await (io.threads ?? openThreads)(home)
  const rows = []
  const known = new Set()
  for (const term of terms) {
    const pid = term.foreground?.pid
    // A closed tab's record can outlive it, and Windows reuses process numbers.
    // The tab's foreground process says which record is real.
    const mine = runs.filter(r => r.tab === term.address &&
      (process.platform === "win32" ? [r.owner, r.child, r.pid].includes(pid) : !r.stopped || r.owner === pid))
    if (mine.length === 1 && mine[0].stopped) continue
    if (mine.length === 1) {
      const codex = process.platform === "win32" ? mine[0].pid : pid
      if (codex) known.add(codex)
      if (process.platform === "win32" || isCodex(term) || pid !== term.pid) rows.push(await describe(term, mine[0], home, threads, io.query))
    } else if (mine.length || isCodex(term)) {
      if (pid) known.add(pid)
      rows.push({ tab: term.address, problem: "opened outside this Deck. /exit, quit Deck there, reopen" })
    }
  }
  // The name shown in Herdr. Commands and checks still use the address, which never changes.
  const names = new Map(terms.map(t => [t.address, (t.labels?.where || t.name || "").replace(/[\p{Cc}\p{Cf}\s]+/gu, " ").trim()]))
  for (const row of rows) {
    const name = names.get(row.tab)
    if (name) row.name = rows.some(r => r !== row && names.get(r.tab) === name) ? name + " (" + row.tab + ")" : name
  }
  for (const row of rows)
    if (!row.problem && rows.some(r => r !== row && r.id === row.id)) row.problem = "same chat is open in another tab"
  for (const pid of new Set(threads.filter(t => !known.has(t.pid)).map(t => t.pid)))
    rows.push({ tab: "other", problem: "Codex " + (pid ? "process " + pid : "elsewhere") + " uses this login. Close it" })
  return rows
}

export const tabName = row => row.name || row.tab

export function blockers(rows) {
  return rows.filter(r => r.problem).map(r => tabName(r) + " " + r.problem).join("; ")
}

export function checkPlan(expected, actual) {
  const blocked = blockers(actual)
  if (blocked) throw new Error(blocked)
  if (expected.length !== actual.length || expected.some(row => !actual.some(other =>
    ["tab", "nonce", "id", "cwd", "turn", "pid", "manual", "manualExit"].every(k => row[k] === other[k]))))
    throw new Error("Tabs changed. Refresh and review again.")
}

// Taking the lock is a single step, so launchers never read a half-written plan.
async function takeLock(lock, plan) {
  const temp = lock + "." + plan.id
  await fs.writeFile(temp, JSON.stringify(plan), { flag: "wx", mode: 0o600 })
  try {
    const old = await read(lock).catch(() => ({ owner: process.pid }))
    if (old && !alive(old.owner)) await fs.rm(lock, { force: true })
    await fs.link(temp, lock)
  } catch {
    throw new Error("Another switch is running. Check deck-tabs/switch before retrying.")
  } finally { await fs.rm(temp, { force: true }) }
}

// hc has no --if done. Recheck the exact process, turn and composer immediately
// before a normal send. Never force a send or submit a second Enter.
export async function exitChat(tab, row, query = hc) {
  const term = await query("get", tab, "--json")
  const sameTurn = t => t.address === tab && t.foreground?.pid === row.pid &&
    t.turn === row.turn && !busyReason(t) && isCodex(t)
  const refuse = () => { throw Object.assign(new Error(tab + " changed. Refresh and review again."), { refused: true }) }
  if (!sameTurn(term)) refuse()
  if (term.status.state === "idle") return query("send", tab, "/exit", "--if", "idle", "--json")
  if (term.status.state !== "done" || !emptyComposer(await query("read", tab, "--json"))) refuse()
  const latest = await query("get", tab, "--json")
  if (!sameTurn(latest) || latest.status.state !== "done") refuse()
  return query("send", tab, "/exit", "--json")
}

export async function switchTabs(home, rows, verify, activate, io = {}) {
  const inspect = io.inspect ?? (() => inspectTabs(home))
  const exit = io.exit ?? exitChat
  const limits = { manual: 60000, exit: 15000, back: 45000, ...io.limits }
  const dir = root(home)
  const lock = path.join(dir, "switch")
  const plan = { id: randomUUID(), owner: process.pid, rows }
  const selected = rows.filter(r => r.selected)
  if (!selected.length || rows.some(r => r.problem || !address.test(r.tab) || !uuid.test(r.id)) ||
      new Set(rows.map(r => r.id)).size !== rows.length) throw new Error("Invalid selection")
  const runOf = row => read(path.join(dir, row.owner + ".json"))
  const exited = async row => {
    const run = await runOf(row)
    if (run ? run.nonce !== row.nonce : row.selected) throw new Error(tabName(row) + " launcher lost")
    return !run || Boolean(run.stopped)
  }
  await fs.mkdir(dir, { recursive: true, mode: 0o700 })
  await takeLock(lock, plan)
  let stage = "Login unchanged"
  let failure
  const asked = new Set()
  try {
    await verify()
    checkPlan(rows, await inspect())
    await write(path.join(dir, "last.json"), { rows: rows.map(({ tab, name, id, cwd, selected }) =>
      ({ tab, name, id, cwd, selected: Boolean(selected) })) })
    // Wait for explicit exits on uncertain sessions. Errors may return to idle.
    let manual = rows.filter(r => r.manual)
    for (const row of manual) asked.add(row)
    const deadline = Date.now() + limits.manual
    let shown
    while (manual.length) {
      const left = Math.max(0, Math.ceil((deadline - Date.now()) / 1000))
      const uncertain = manual.filter(r => r.manualExit)
      const prompt = uncertain.length
        ? "Check for work, then type /exit in " + uncertain.map(tabName).join(", ") + " (" + left + "s)"
        : "Click into " + manual.map(tabName).join(", ") + ". If it stays open, type /exit there. (" + left + "s)"
      if (prompt !== shown) io.progress?.(prompt)
      shown = prompt
      await sleep(250)
      const done = await Promise.all(manual.map(exited))
      manual = manual.filter((_, i) => !done[i])
      const live = await inspect().catch(() => [])
      for (const row of manual) {
        if (row.manualExit) continue
        if (!live.some(r => !r.problem && !r.manual && ["tab", "nonce", "id", "turn"].every(k => r[k] === row[k]))) continue
        row.manual = false
        asked.delete(row)
      }
      manual = manual.filter(r => r.manual)
      if (manual.length && Date.now() >= deadline)
        throw new Error("Still open: " + manual.map(tabName).join(", "))
    }
    let pending = rows.filter(r => !r.manual)
    for (const row of pending) {
      io.progress?.("Closing " + tabName(row) + ". Leave the tabs alone.")
      checkPlan(pending, await inspect())
      asked.add(row)
      try { await exit(row.tab, row) } catch (e) {
        if (!e.refused) throw e
        // The person may have typed /exit first.
        await sleep(1000)
        if (await exited(row)) {
          pending = pending.slice(1)
          continue
        }
        asked.delete(row)
        throw new Error(tabName(row) + " is no longer idle")
      }
      pending = pending.slice(1)
      for (const end = Date.now() + limits.exit; !await exited(row); await sleep(200))
        if (Date.now() >= end) throw new Error(tabName(row) + " did not exit")
    }
    await verify()
    checkPlan([], await inspect())
    for (const row of selected) {
      if (!await exited(row) || !alive(row.owner) || !await validDir(row.cwd))
        throw new Error(tabName(row) + " no longer ready")
    }
    stage = "Check which login is active"
    await activate()
    stage = "Login switched"
  } catch (e) { failure = e }

  // Success or not, every chat Deck closed is told what to do before the lock goes.
  const back = [], waiting = new Set(failure ? asked : selected)
  try {
    await write(lock, { ...plan, ready: true, aborted: Boolean(failure) })
    if (waiting.size) io.progress?.(failure ? "Stopped. Reopening closed tabs..." : "Login switched. Reopening tabs...")
    const closing = failure ? [] : rows.filter(r => !r.selected)
    for (const end = Date.now() + limits.back; Date.now() < end;) {
      const live = waiting.size ? await inspect().catch(() => []) : []
      for (const row of waiting) {
        if (live.some(r => r.tab === row.tab && r.id === row.id && r.cwd === row.cwd && r.nonce !== row.nonce)) {
          back.push(tabName(row))
          waiting.delete(row)
        }
      }
      const parked = await Promise.all(closing.map(async r => (await runOf(r))?.nonce === r.nonce))
      // After a cancelled switch, a tab that never closed is simply still open.
      const open = failure ? await Promise.all([...waiting].map(async r => {
        const run = await runOf(r)
        return run?.nonce === r.nonce && !run.stopped && r.manual
      })) : [false]
      if (!parked.some(Boolean) && (!waiting.size || open.length && open.every(Boolean))) break
      await sleep(500)
    }
    for (const row of failure ? waiting : []) {
      const run = await runOf(row)
      if (run?.nonce === row.nonce && !run.stopped) waiting.delete(row)
    }
  } catch (e) {
    failure ??= e
  } finally { await fs.rm(lock, { force: true }) }

  const missing = [...waiting].map(tabName).join(", ")
  const check = missing ? " Not confirmed: " + missing + ". Check those tabs before retrying." : ""
  if (failure) throw new Error(stage + ". " + failure.message + "." + (back.length ? " Reopened " + back.join(", ") + "." : "") + check)
  return "Resumed " + back.length + " of " + selected.length + (selected.length === 1 ? " tab." : " tabs.") + check
}
