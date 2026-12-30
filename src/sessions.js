import { spawn } from "node:child_process"
import { statSync } from "node:fs"
import path from "node:path"
import { createInterface } from "node:readline"
import { setTimeout as sleep } from "node:timers/promises"
import { managedLaunch } from "./batch.js"
import { codexPid, rememberChat } from "./bring-back.js"
import { cliCommand } from "./commands.js"

async function withAppServer(codexHome, env, use) {
  const { command, args } = cliCommand("codex", env)
  const server = spawn(command, [...args, "app-server"], {
    env: { ...env, CODEX_HOME: codexHome },
    stdio: ["pipe", "pipe", "ignore"],
  })
  const lines = createInterface({ input: server.stdout, crlfDelay: Infinity })
  const responses = lines[Symbol.asyncIterator]()
  let failure
  server.on("error", (error) => { failure = error })
  server.stdin.on("error", (error) => { failure ??= error })
  let requestId = 0

  async function request(method, params) {
    const id = ++requestId
    server.stdin.write(JSON.stringify({ id, method, params }) + "\n")
    const timeout = setTimeout(() => {
      failure = new Error(`Codex did not respond to ${method}`)
      server.kill()
    }, 15000)
    try {
      for (;;) {
        const { value, done } = await responses.next()
        if (done) throw failure ?? new Error(`Codex exited while handling ${method}`)
        const response = JSON.parse(value)
        if (response.id !== id) continue
        if (response.error) throw new Error(response.error.message)
        return response.result
      }
    } finally {
      clearTimeout(timeout)
    }
  }

  try {
    await request("initialize", { clientInfo: { name: "account-dashboard", version: "1.0.0" } })
    server.stdin.write('{"method":"initialized"}\n')
    return await use(request)
  } finally {
    lines.close()
    server.stdin.end()
    server.kill()
  }
}

async function listByArchiveStatus(request, archived) {
  const sessions = []
  const cursors = new Set()
  let cursor = null
  do {
    const page = await request("thread/list", {
      currentAccountOnly: false, archived, modelProviders: [],
      sortKey: "updated_at", limit: 100, cursor,
    })
    sessions.push(...page.data.map((thread) => ({ ...thread, archived })))
    cursor = page.nextCursor
    if (cursor && cursors.has(cursor)) throw new Error("Codex repeated a session page")
    cursors.add(cursor)
  } while (cursor)
  return sessions
}

export function listSessions(codexHome, env = process.env) {
  return withAppServer(codexHome, env, async (request) => {
    const current = await listByArchiveStatus(request, false)
    const archived = await listByArchiveStatus(request, true)
    const unique = new Map([...archived, ...current].map((thread) => [thread.id, thread]))
    return [...unique.values()].sort((a, b) => b.updatedAt - a.updatedAt)
  })
}

export async function resumeSavedSession(codexHome, session, env = process.env) {
  if (session.archived) {
    await withAppServer(codexHome, env, (request) =>
      request("thread/unarchive", { threadId: session.id }),
    )
  }
  await resumeSession(codexHome, session.id, env, session.cwd)
}

export function resumeSession(codexHome, id, env = process.env, cwd) {
  const { command, args } = cliCommand("codex", env)
  const directory = cwd && path.isAbsolute(cwd) && statSync(cwd, { throwIfNoEntry: false })?.isDirectory()
    ? ["--cd", cwd]
    : []
  const resumeArgs = [...args, "--no-daemon", "resume", ...directory, "--", id]
  return launchInteractive(codexHome, env, command, args, resumeArgs)
}

export function launchInteractive(codexHome, env, command, prefix, initial) {
  return managedLaunch(codexHome, env, async (resume, register) => {
    const resumeArgs = resume ? [...prefix, "--no-daemon", "resume", "--cd", resume.cwd, "--", resume.id] : initial
    // Give Codex its own foreground process group for Heeler. Bash returns the
    // terminal to Deck on exit. Pass all user values as positional arguments.
    const useJobControl = process.platform === "darwin" && env.HC_TERMINAL_ID && process.stdin.isTTY
    const program = useJobControl ? "/bin/bash" : command
    const launchArgs = useJobControl
      ? ["--noprofile", "--norc", "-ic", '"$@"; exit $?', "deck", command, ...resumeArgs]
      : resumeArgs
    let child
    const done = new Promise((resolve, reject) => {
      child = spawn(program, launchArgs, {
        env: { ...env, CODEX_HOME: codexHome }, stdio: "inherit",
      })
      rememberChat(child, codexHome, env)
      child.once("error", reject)
      child.once("close", (code, signal) => {
        if (code === 0) resolve()
        else reject(new Error(`Codex exited with ${signal || code}`))
      })
    })
    if (register && child.pid) {
      done.catch(() => {})
      let pid = process.platform === "win32" ? null : child.pid
      await register(pid, child.pid).catch(() => {})
      // codex.exe can appear a moment after its npm wrapper. Without its pid this tab could never be verified.
      for (let i = 0; !pid && i < 10 && child.exitCode === null; i++) {
        pid = await codexPid(child)
        if (pid) await register(pid, child.pid).catch(() => {})
        else await sleep(500)
      }
    }
    return done
  })
}

function oneLine(value) {
  return (value ?? "").replace(/[\p{Cc}\p{Cf}\s]+/gu, " ").trim()
}

export function sessionLabel(session) {
  return oneLine(session.name) || oneLine(session.preview) || "(Untitled session)"
}

export function sessionFolder(session) {
  return oneLine(session.cwd) || path.sep
}
