#!/usr/bin/env node
import { spawn, spawnSync } from "node:child_process"
import fsp from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import process from "node:process"
import { rememberChat } from "../src/bring-back.js"
import { launchInteractive } from "../src/sessions.js"
import { cliCommand } from "../src/commands.js"

const env = {
  ...process.env,
  CODEX_HOME: process.env.CODEX_HOME || path.join(os.homedir(), ".codex-dashboard"),
}
const { command, args: prefix } = cliCommand("codex", env)
const args = process.argv.slice(2)
const passthrough = new Set("exec e review login logout mcp plugin app-server remote-control app completion update doctor sandbox debug apply a queue archive delete migrate-rollouts migrate-nfs-db unarchive cloud exec-server features help".split(" "))
const valueOptions = new Set("-c --config --enable --disable --remote --remote-auth-token-env -m --model --local-provider -p --profile -s --sandbox -C --cd --add-dir -a --ask-for-approval".split(" "))
let interactive = true
let noDaemon = false
let remote = false
let foundPositional = false
for (let i = 0; i < args.length; i++) {
  const arg = args[i]
  if (arg === "--") break
  if (!arg.startsWith("-")) {
    if (!foundPositional && passthrough.has(arg)) {
      interactive = false
      break
    }
    foundPositional = true
    continue
  }
  const option = arg.split("=", 1)[0]
  if (["-h", "--help", "-V", "--version"].includes(option)) interactive = false
  if (option === "--no-daemon") noDaemon = true
  if (option === "--remote") remote = true
  if (arg === option && valueOptions.has(option)) i++
}
if (interactive && remote) {
  console.error("Error: codex-isolated cannot isolate a remote server. Use codex directly for --remote.")
  process.exit(1)
}
if (interactive && !noDaemon) {
  const help = spawnSync(command, [...prefix, "--help"], { env, encoding: "utf8", timeout: 5000 })
  if (help.error?.code === "ENOENT") {
    console.error("Error: Codex is not installed or is not on PATH")
    process.exit(1)
  }
  if (help.status !== 0 || !/^\s*--no-daemon\s*$/m.test(help.stdout ?? "")) {
    console.error("Error: Could not confirm Codex supports --no-daemon. Update Codex before launching an isolated session.")
    process.exit(1)
  }
}
await fsp.mkdir(env.CODEX_HOME, { recursive: true, mode: 0o700 })
await fsp.chmod(env.CODEX_HOME, 0o700).catch(() => {})
const launchArgs = [...prefix, ...(interactive && !noDaemon ? ["--no-daemon"] : []), ...args]
// Keep a launcher attached to the original Herdr terminal during a confirmed switch.
if (interactive && env.HC_TERMINAL_ID && process.stdin.isTTY && ["win32", "darwin"].includes(process.platform)) {
  try { await launchInteractive(env.CODEX_HOME, env, command, prefix, launchArgs) }
  catch (e) { console.error(e.message); process.exitCode = 1 }
  process.exit(process.exitCode || 0)
}
if (interactive && process.platform !== "win32" && typeof process.execve === "function") {
  process.execve("/usr/bin/env", ["env", command, ...launchArgs], env)
}
const child = spawn(command, launchArgs, { stdio: "inherit", env })
if (interactive) rememberChat(child, env.CODEX_HOME, env)
child.once("error", (error) => {
  console.error(error.code === "ENOENT" ? "Error: Codex is not installed or is not on PATH" : `Error: ${error.message}`)
  process.exitCode = 1
})
child.once("exit", (code, signal) => { process.exitCode = code ?? (signal ? 1 : 0) })
