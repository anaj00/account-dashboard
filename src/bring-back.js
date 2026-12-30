import { execFile } from "node:child_process"
import { createHash } from "node:crypto"
import { createReadStream } from "node:fs"
import fsp from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { createInterface } from "node:readline"
import { fileURLToPath } from "node:url"

// Codex on Windows does not tell Herdr how to reopen its chat after a shutdown, so its launcher does (OSC 7577).
const launcher = fileURLToPath(new URL("../bin/codex-isolated.js", import.meta.url))
const encode = (text) => Buffer.from(text).toString("base64")

export function resumeSequence(token, pid, record, now = Date.now()) {
  const what = record
    ? `argv=${record.argv.map(encode).join(",")}:cwd=${encode(record.cwd)}`
    : "clear=1"
  const body = `pid=${pid}:time=${Math.floor(now / 1000)}:${what}`
  return `\x1b]7577;${body}:mac=${createHash("sha256").update(`${body}:${token}`).digest("hex")}\x1b\\`
}

// The chat's first line, when a person started it (not a helper agent's or a reviewer's).
export async function userChat(codexHome, id) {
  const started = parseInt(id.replaceAll("-", "").slice(0, 12), 16)
  for (const offset of [0, -864e5, 864e5]) {
    const day = new Date(started + offset)
    const dir = path.join(codexHome, "sessions", String(day.getFullYear()),
      String(day.getMonth() + 1).padStart(2, "0"), String(day.getDate()).padStart(2, "0"))
    const name = (await fsp.readdir(dir).catch(() => [])).find((file) => file.endsWith(`${id}.jsonl`))
    if (!name) continue
    const input = createReadStream(path.join(dir, name))
    try {
      for await (const line of createInterface({ input })) {
        const meta = JSON.parse(line).payload
        return meta?.id === id && meta.thread_source === "user" && path.isAbsolute(meta.cwd ?? "") ? { id, cwd: meta.cwd } : null
      }
    } finally {
      input.destroy()
    }
  }
  return null
}

// The chat this Codex process used last, from Codex's own log.
export async function currentChat(codexHome, pid, since) {
  const { DatabaseSync } = await import("node:sqlite")
  const newest = (await fsp.readdir(codexHome)).map((file) => /^logs_(\d+)\.sqlite$/.exec(file)).filter(Boolean)
    .sort((a, b) => b[1] - a[1])[0]
  if (!newest) return null
  const db = new DatabaseSync(path.join(codexHome, newest[0]), { readOnly: true })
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
        stdout.write(resumeSequence(token, process.pid, { argv: [process.execPath, launcher, "resume", chat.id], cwd: chat.cwd }))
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
