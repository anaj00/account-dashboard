import assert from "node:assert/strict"
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { test } from "node:test"
import { cliCommand } from "../src/commands.js"

test("Windows resolves native executables and npm shims without invoking cmd.exe", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "dashboard command "))
  t.after(() => rm(root, { recursive: true, force: true }))
  const packageDir = path.join(root, "node_modules", "@openai", "codex")
  await mkdir(path.join(packageDir, "bin"), { recursive: true })
  const script = path.join(packageDir, "bin", "codex.js")
  await writeFile(path.join(packageDir, "package.json"), '{"bin":{"codex":"bin/codex.js"}}')
  await writeFile(script, "")
  await writeFile(path.join(root, "codex.cmd"), "")
  await writeFile(path.join(root, "opencode.exe"), "")
  const env = { Path: `"${root}"` }
  assert.deepEqual(cliCommand("codex", env, "win32"), { command: process.execPath, args: [script] })
  assert.deepEqual(cliCommand("opencode", env, "win32"), {
    command: path.join(root, "opencode.exe"), args: [],
  })
})
