import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"

test("isolated launcher bypasses the shared daemon without changing login commands", { skip: process.platform === "win32" }, async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "codex-isolated-"))
  t.after(() => rm(dir, { recursive: true, force: true }))
  await writeFile(path.join(dir, "codex"), `#!/usr/bin/env node
const args = process.argv.slice(2)
if (args[0] === "--help") console.log(process.env.OLD_CODEX ? "Usage" : "  --no-daemon")
else console.log(JSON.stringify([process.pid, process.env.CODEX_HOME, ...args]))
`, { mode: 0o700 })
  const launcher = fileURLToPath(new URL("../bin/codex-isolated.js", import.meta.url))
  const home = path.join(dir, "home")
  const run = (args, old = "") => spawnSync(process.execPath, [launcher, ...args], {
    encoding: "utf8",
    env: { ...process.env, PATH: `${dir}${path.delimiter}${process.env.PATH}`, CODEX_HOME: home, OLD_CODEX: old },
  })
  for (const [args, expected] of [
    [[], ["--no-daemon"]],
    [["resume", "--last"], ["--no-daemon", "resume", "--last"]],
    [["--no-daemon"], ["--no-daemon"]],
    [["-C", "project", "login", "status"], ["-C", "project", "login", "status"]],
  ]) {
    const result = run(args)
    assert.equal(result.status, 0, result.stderr)
    const [pid, ...launch] = JSON.parse(result.stdout)
    assert.deepEqual(launch, [home, ...expected])
    if (expected.includes("--no-daemon") && typeof process.execve === "function") {
      assert.equal(pid, result.pid, "Codex should replace the foreground launcher")
    }
  }
  const unsupported = run([], "1")
  assert.equal(unsupported.status, 1)
  assert.match(unsupported.stderr, /Update Codex/)
  assert.equal(unsupported.stdout, "")
})
