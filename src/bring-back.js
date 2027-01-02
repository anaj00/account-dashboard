import { execFile } from "node:child_process"
import { createHash } from "node:crypto"
import { createReadStream } from "node:fs"
import fsp from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { createInterface } from "node:readline"
import { fileURLToPath } from "node:url"

// Codex on Windows does not tell Herdr how to reopen its chat after a shutdown, so its launcher does (OSC 7577).
const launcher = fileURLToPath(new URL("../bin/codex-account.js", import.meta.url))
const encode = (text) => Buffer.from(text).toString("base64")

export function resumeSequence(token, pid, record, now = Date.now()) {
  const what = record
    ? `argv=${record.argv.map(encode).join(",")}:cwd=${encode(record.cwd)}`
    : "clear=1"
  const body = `pid=${pid}:time=${Math.floor(now / 1000)}:${what}`
  return `\x1b]7577;${body}:mac=${createHash("sha256").update(`${body}:${token}`).digest("hex")}\x1b\\`
}

async function chatFile(codexHome, id) {
  const started = parseInt(id.replaceAll("-", "").slice(0, 12), 16)
  for (const offset of [0, -864e5, 864e5]) {
    const day = new Date(started + offset)
    const dir = path.join(codexHome, "sessions", String(day.getFullYear()),
      String(day.getMonth() + 1).padStart(2, "0"), String(day.getDate()).padStart(2, "0"))
    const name = (await fsp.readdir(dir).catch(() => [])).find((file) => file.endsWith(`${id}.jsonl`))
    if (name) return path.join(dir, name)
  }
  return null
}

// The chat's first line, when a person started it (not a helper agent's or a reviewer's).
export async function userChat(codexHome, id) {
  const file = await chatFile(codexHome, id)
  if (!file) return null
  const input = createReadStream(file)
  try {
    for await (const line of createInterface({ input })) {
      const meta = JSON.parse(line).payload
      return meta?.id === id && meta.thread_source === "user" && path.isAbsolute(meta.cwd ?? "") ? { id, cwd: meta.cwd } : null
    }
  } finally {
    input.destroy()
  }
  return null
}

// Whether Codex's own record ends inside a turn. Reads backwards, looking only at turn events.
// A turn left open before `since` belongs to an earlier process that was killed.
export async function turnOpen(codexHome, id, since) {
  const file = await chatFile(codexHome, id)
  // A lock can exist before Codex saves any session. Missing is not proof of rest.
  if (!file) return null
  const handle = await fsp.open(file, "r")
  try {
    let end = (await handle.stat()).size
    let rest = Buffer.alloc(0)
    while (end > 0) {
      const size = Math.min(end, 1 << 18)
      end -= size
      const chunk = Buffer.alloc(size)
      await handle.read(chunk, 0, size, end)
      const data = Buffer.concat([chunk, rest])
      const cut = end > 0 ? data.indexOf(10) : -1
      if (end > 0 && cut < 0) { rest = data; continue }
      rest = data.subarray(0, cut + 1)
      for (const line of data.subarray(cut + 1).toString("utf8").split("\n").reverse()) {
        if (!/"(task_started|task_complete|turn_aborted)"/.test(line)) continue
        let event
        try { event = JSON.parse(line) } catch { return true } // still being written
        if (event.type !== "event_msg") continue
        if (["task_complete", "turn_aborted"].includes(event.payload?.type)) return false
        if (event.payload?.type === "task_started") return !(Date.parse(event.timestamp) < since)
      }
    }
    return false
  } finally {
    await handle.close()
  }
}

async function openDatabase(codexHome, pattern) {
  const newest = (await fsp.readdir(codexHome)).map(file => pattern.exec(file)).filter(Boolean)
    .sort((a, b) => b[1] - a[1])[0]
  if (!newest) return null
  const { DatabaseSync } = await import("node:sqlite")
  return new DatabaseSync(path.join(codexHome, newest[0]), { readOnly: true })
}

const openLogs = home => openDatabase(home, /^logs_(\d+)\.sqlite$/)

// On Windows a resumed chat can also hold a never-used startup session.
// Only recognize the startup signature alongside the locked, saved user chat.
// Unknown schemas, new log targets and incomplete evidence keep manual exit.
export async function startupSession(home, id, main, run, now = Date.now()) {
  const created = parseInt(id.replaceAll("-", "").slice(0, 12), 16)
  if (!(created >= run.since && created <= run.since + 15000 && now - created >= 60000)) return false
  let state, logs
  try {
    state = await openDatabase(home, /^state_(\d+)\.sqlite$/)
    if (!state || !state.prepare("select 1 from threads where id = ?").get(main) ||
        state.prepare("select 1 from threads where id = ?").get(id) ||
        state.prepare("select 1 from thread_spawn_edges where child_thread_id = ? or parent_thread_id = ?").get(id, id)) return false
    logs = await openLogs(home)
    const owner = logs?.prepare("select process_uuid from logs where thread_id = ? order by id desc limit 1").get(main)?.process_uuid
    if (!owner?.startsWith("pid:" + run.pid + ":")) return false
    const events = logs.prepare("select target, level, process_uuid, ts from logs where thread_id = ? limit 4").all(id)
    return events.length === 3 && events.every(e => e.level === "INFO" && e.process_uuid === owner &&
      e.ts >= Math.floor(run.since / 1000) && e.ts <= (run.since + 15000) / 1000) &&
      events.filter(e => e.target === "codex_features::legacy").length === 2 &&
      events.some(e => e.target === "codex_core::session::mcp_refresh")
  } catch { return false }
  finally { state?.close(); logs?.close() }
}

export function parseLsof(output) {
  const open = []
  let pid
  for (const line of output.split("\n")) {
    if (line[0] === "p") pid = Number(line.slice(1))
    const id = /^n.*[/\\]([a-f0-9-]{36})\.lock$/.exec(line)?.[1]
    if (id && !open.some((o) => o.id === id && o.pid === pid)) open.push({ id, pid })
  }
  return open
}

// Every conversation some Codex process has open in this home, in or out of Herdr.
// Codex locks a file per open conversation, including its helpers'.
export async function openThreads(codexHome) {
  const dir = path.join(codexHome, "thread-writer-locks")
  const ids = (await fsp.readdir(dir).catch((e) => { if (e.code === "ENOENT") return []; throw e }))
    .map((file) => /^([a-f0-9-]{36})\.lock$/.exec(file)?.[1]).filter(Boolean)
  if (!ids.length) return []
  if (process.platform !== "win32") {
    // lsof exits 1 when any listed file is not open, which is the normal case here.
    const output = await new Promise((resolve, reject) => execFile("/usr/sbin/lsof",
      ["-nP", "-Fpn", "--", ...ids.map((id) => path.join(dir, `${id}.lock`))], { timeout: 10000 },
      (error, out) => error && error.code !== 1 ? reject(new Error("Could not check open conversations")) : resolve(out)))
    return parseLsof(output)
  }
  const held = []
  for (const id of ids) {
    let handle
    try {
      handle = await fsp.open(path.join(dir, `${id}.lock`), "r")
      await handle.read(Buffer.alloc(1), 0, 1, 0)
    } catch (error) {
      if (error.code === "EBUSY") held.push(id)
      else if (error.code !== "ENOENT") throw error
    } finally { await handle?.close() }
  }
  const db = held.length ? await openLogs(codexHome) : null
  try {
    const last = db?.prepare("select process_uuid p from logs where thread_id = ? order by id desc limit 1")
    return held.map((id) => ({ id, pid: Number(/^pid:(\d+):/.exec(last?.get(id)?.p ?? "")?.[1]) || null }))
  } finally { db?.close() }
}

// The chat this Codex process used last, from Codex's own log.
export async function currentChat(codexHome, pid, since) {
  const db = await openLogs(codexHome)
  if (!db) return null
  let rows
  try {
    rows = db.prepare(`select thread_id id from logs where ts >= ? and process_uuid like ? and thread_id is not null
      group by thread_id order by max(id) desc`).all(Math.floor(since / 1000), `pid:${pid}:%`)
  } finally {
    db.close()
  }
  for (const { id } of rows) {
    const chat = await userChat(codexHome, id)
    if (chat) return chat
  }
  return null
}

const pendingPids = new WeakMap()
export async function codexPid(child) {
  if (!pendingPids.has(child)) pendingPids.set(child, lookupPid(child))
  const pid = await pendingPids.get(child)
  if (!pid) pendingPids.delete(child)
  return pid
}

function lookupPid(child) {
  if (path.basename(child.spawnfile).toLowerCase() === "codex.exe") return Promise.resolve(child.pid)
  return new Promise((resolve) => execFile("powershell.exe", ["-NoProfile", "-Command",
    `(Get-CimInstance Win32_Process -Filter "ParentProcessId=${child.pid} and Name='codex.exe'").ProcessId`],
  { windowsHide: true, timeout: 15000 }, (_error, out) => resolve(Number.parseInt(out, 10) || null)))
}

export function rememberChat(child, codexHome, env = process.env, stdout = process.stdout) {
  const token = env.OSC7577_TOKEN
  // The launcher comes back with the default home, so chats of another one cannot be reopened.
  const home = path.join(os.homedir(), ".codex-dashboard")
  if (process.platform !== "win32" || !token || !stdout.isTTY || path.relative(home, codexHome)) return
  const since = Date.now() - 1000
  let pid, last, timer, ended = false
  const look = async () => {
    try {
      pid ??= await codexPid(child)
      const chat = pid && await currentChat(codexHome, pid, since)
      if (!ended && chat && chat.id !== last) {
        last = chat.id
        const argv = [process.execPath, launcher, "resume", chat.id]
        // A restored terminal can start before its normal shell environment is ready.
        if (/^t[a-z0-9]+$/.test(env.HC_TERMINAL_ID)) argv.push("--herdr-tab", env.HC_TERMINAL_ID)
        stdout.write(resumeSequence(token, process.pid, { argv, cwd: chat.cwd }))
      }
    } catch { /* Codex matters more than reopening it. */ }
    if (!ended) timer = setTimeout(look, 5000).unref()
  }
  timer = setTimeout(look, 3000).unref()
  child.once("exit", () => {
    ended = true
    clearTimeout(timer)
    if (last) stdout.write(resumeSequence(token, process.pid))
  })
}
