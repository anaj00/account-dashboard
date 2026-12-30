import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs/promises"
import path from "node:path"
import os from "node:os"
import { randomUUID } from "node:crypto"
import { idle, checkPlan, runLauncher, switchTabs } from "../src/batch.js"
import { availableQuota } from "../src/cli.js"

async function temporary(t) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "deck batch "))
  t.after(() => fs.rm(home, { recursive: true, force: true }))
  return home
}
const row = { tab: "t1", nonce: randomUUID(), id: randomUUID(), pid: 123, owner: process.pid,
  turn: 1, selected: true, cwd: "/tmp" }

test("requires explicit idle with no pending approval or busy children", () => {
  const term = { state: "live", status: { state: "idle" } }
  assert.ok(idle(term))
  for (const state of ["working", "blocked", "error", "done", undefined])
    assert.ok(!idle({ ...term, status: { state } }))
  assert.ok(!idle({ ...term, records: { helper: { state: "working" } } }))
  assert.ok(!idle({ ...term, status: { state: "idle", kind: "permission" } }))
  assert.ok(!idle({ ...term, state: "finished" }))
})

test("unknown, denied and exhausted windows block the switch", () => {
  const primary_window = { used_percent: 45 }
  const quota = other => availableQuota({ limits: { rate_limit: { primary_window, ...other } } })
  assert.equal(quota({}), true)
  assert.equal(quota({ allowed: false }), false)
  assert.equal(quota({ secondary_window: { used_percent: 100 } }), false)
  assert.equal(quota({ primary_window: {} }), false)
  assert.equal(availableQuota(null), false)
})

test("changed tab, process, turn, folder, thread or launcher invalidates confirmation", () => {
  for (const field of ["tab", "pid", "turn", "cwd", "id", "nonce"])
    assert.throws(() => checkPlan([row], [{ ...row, [field]: "different" }]))
  assert.throws(() => checkPlan([row], []))
})

test("new work between checks aborts before exit or activation", async t => {
  const home = await temporary(t)
  let calls = 0
  await assert.rejects(switchTabs(home, [row], async () => {}, assert.fail, {
    inspect: async () => ++calls === 1 ? [row] : [], exit: assert.fail,
  }), /Tabs changed/)
  await assert.rejects(fs.stat(path.join(home, "deck-tabs", "switch")), { code: "ENOENT" })
})

test("reject duplicate threads, concurrent batches and lost quota", async t => {
  const home = await temporary(t)
  await assert.rejects(switchTabs(home, [row, { ...row, tab: "t2" }], assert.fail, assert.fail), /Invalid selection/)
  await assert.rejects(switchTabs(home, [row], async () => {
    await assert.rejects(switchTabs(home, [row], assert.fail, assert.fail), /locked/)
    throw new Error("no quota")
  }, assert.fail), /no quota/)
})

test("real launcher handshake with simulated Codex resumes once after activation", { timeout: 6000 }, async t => {
  const home = await temporary(t)
  const file = path.join(home, "deck-tabs", process.pid + ".json")
  let stop, ready, current, activated = 0, launches = 0, checks = 0
  const started = new Promise(resolve => { ready = resolve })
  const launcher = runLauncher(home, row.tab, async (resume, register) => {
    launches++
    await register(process.pid)
    const run = JSON.parse(await fs.readFile(file, "utf8"))
    current = { ...row, cwd: home, nonce: run.nonce }
    if (resume) {
      assert.equal(activated, 1)
      assert.equal(resume.id, row.id)
      assert.equal(resume.cwd, home)
    }
    ready()
    await new Promise(resolve => { stop = resolve })
    current = null
  })
  await started
  try {
    const result = await switchTabs(home, [current], async () => { checks++ },
      async () => { assert.equal(current, null); activated++ },
      { inspect: async () => current ? [current] : [], exit: async () => stop() })
    assert.match(result, /Resumed 1/)
    assert.equal(checks, 2)
    assert.equal(launches, 2)
  } finally { stop(); await launcher }
})

test("Usage keyboard flow selects a subset, reviews and cancels without switching", { timeout: 5000 }, async t => {
  const { runTui, resolvePaths } = await import("../src/cli.js")
  const { PassThrough } = await import("node:stream")
  const { setTimeout: delay } = await import("node:timers/promises")
  const home = await temporary(t)
  const paths = resolvePaths({}, home)
  await fs.mkdir(paths.codexHome)
  await fs.mkdir(path.join(paths.accounts, "other"), { recursive: true })
  const fake = label => JSON.stringify({ tokens: { access_token: label } })
  await fs.writeFile(paths.auth, fake("before"))
  await fs.writeFile(path.join(paths.accounts, "other", "auth.json"), fake("other"))
  const input = new PassThrough(), output = new PassThrough()
  input.isTTY = output.isTTY = true
  input.setRawMode = () => {}
  output.columns = 72
  output.rows = 15
  let screen = ""
  output.on("data", data => { screen = data.toString().replace(/\x1b\[[\d;]*m/g, "") })
  const expect = async text => {
    for (let i = 0; i < 80 && !screen.includes(text); i++) await delay(10)
    assert.ok(screen.includes(text), screen)
    await delay(1)
  }
  const ui = runTui(paths, async () => ({ ok: true, json: async () => ({
    rate_limit: { primary_window: { used_percent: 20 } },
  }) }), input, output, "codex", async () => [{ ...row, selected: false }, { ...row, tab: "t2", selected: false }])
  await expect("other")
  assert.ok(screen.includes("B switch & resume"))
  input.write("b")
  await expect("Exit all 2")
  input.write(" ")
  await expect("[x] t1")
  input.write("\r")
  await expect("Y confirm switch and resume 1")
  input.emit("keypress", "", { name: "escape" })
  await expect("Space toggle")
  input.emit("keypress", "", { name: "escape" })
  await expect("B switch & resume")
  input.write("q")
  await ui
  assert.equal(await fs.readFile(paths.auth, "utf8"), fake("before"))
  input.destroy()
  output.destroy()
})

test("quota lost after exit leaves login unchanged and a recovery map", async t => {
  const home = await temporary(t)
  const dir = path.join(home, "deck-tabs")
  const rows = [{ ...row, cwd: home }, {
    ...row, id: randomUUID(), tab: "t2", nonce: randomUUID(), owner: 789, selected: false,
  }]
  const pending = [...rows]
  await assert.rejects(switchTabs(home, rows, async () => {
    if (!pending.length) throw new Error("quota lost")
  }, assert.fail, {
    inspect: async () => pending,
    exit: async tab => {
      assert.equal(pending.shift().tab, tab)
      if (tab === row.tab) await fs.writeFile(path.join(dir, process.pid + ".json"),
        JSON.stringify({ nonce: row.nonce, stopped: true }))
    },
  }), /Login unchanged.*quota lost/)
  assert.equal(pending.length, 0)
  const map = JSON.parse(await fs.readFile(path.join(dir, "last.json"), "utf8"))
  assert.deepEqual(map.rows, rows.map(({ tab, id, cwd, selected }) => ({ tab, id, cwd, selected })))
  await assert.rejects(fs.stat(path.join(dir, "switch")), { code: "ENOENT" })
})
