import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs/promises"
import path from "node:path"
import os from "node:os"
import { randomUUID } from "node:crypto"
import { blockers, busyReason, exitChat, checkPlan, inspectTabs, isCodex, runLauncher, switchTabs, terminalDetails } from "../src/batch.js"
import { openThreads, parseLsof, startupSession, turnOpen } from "../src/bring-back.js"
import { buildSwitchDashboard, quotaBlockReason } from "../src/cli.js"

async function temporary(t) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "deck batch "))
  t.after(() => fs.rm(home, { recursive: true, force: true }))
  return home
}
const row = { tab: "t1", nonce: randomUUID(), id: randomUUID(), pid: 123, owner: process.pid,
  turn: 1, selected: true, cwd: "/tmp" }

test("only a finished turn with no approval or busy helper may be asked to exit", () => {
  const term = (state, extra) => ({ state: "live", status: { state, ...extra } })
  for (const state of ["idle", "done", "error"]) assert.equal(busyReason(term(state)), null)
  assert.match(busyReason(term("working")), /working/)
  assert.match(busyReason(term("blocked")), /answer/)
  assert.match(busyReason(term("idle", { kind: "permission" })), /answer/)
  assert.match(busyReason({ state: "live" }), /unknown/)
  assert.match(busyReason({ ...term("idle"), state: "finished" }), /closed/)
  assert.match(busyReason({ ...term("idle"), records: { child: { state: "working" } } }), /helper/)
  assert.equal(busyReason({ ...term("idle"), records: { child: { state: "done" } } }), null)
})

test("completed tabs require an empty prompt and the same finished turn at send", async () => {
  const done = { address: row.tab, state: "live", turn: row.turn, foreground: { pid: row.pid },
    status: { app: "codex", state: "done" } }
  const screen = { complete: true, how: "screen", text: "› Ask Codex to do anything\n\nWorkspace\n← for agents" }
  for (const changed of [null, { turn: 12 }, { foreground: { pid: 42 } },
    { status: { app: "codex", state: "working" } }, { status: { app: "codex", state: "blocked" } },
    { records: { helper: { state: "working" } } }]) {
    let reads = 0
    const sends = []
    const run = () => exitChat(row.tab, row, async (cmd, ...args) => {
      if (cmd === "get") return reads++ ? { ...done, ...changed } : done
      if (cmd === "read") return screen
      sends.push(args)
    })
    if (changed) await assert.rejects(run(), /changed/)
    else await run()
    assert.deepEqual(sends, changed ? [] : [[row.tab, "/exit", "--json"]])
  }
  for (const input of [{ ...screen, complete: false }, { ...screen, text: "› draft\n\nWorkspace\n← for agents" }, null])
    await assert.rejects(exitChat(row.tab, row, async cmd => cmd === "get" ? done : input), /changed/)
})

test("unknown, denied and exhausted windows block the switch", () => {
  const primary_window = { used_percent: 45 }
  const quota = other => quotaBlockReason({ limits: { rate_limit: { primary_window, ...other } } })
  assert.equal(quota({}), null)
  assert.match(quota({ allowed: false }), /not allowed/)
  assert.match(quota({ limit_reached: true }), /limit reached/)
  assert.match(quota({ secondary_window: { used_percent: 100, window_minutes: 10080 } }), /Weekly quota exhausted/)
  assert.match(quota({ primary_window: {} }), /unknown/)
  assert.match(quotaBlockReason(null), /unavailable/)
  assert.equal(quotaBlockReason({ limits: {
    rate_limit: { primary_window: { used_percent: 0 }, secondary_window: { used_percent: 0 } },
    additional_rate_limits: [{ display_name: "Other model", primary: { used_percent: 100 } }],
    rate_limit_reset_credits: { total: 0, applicable: 0 },
  } }), null)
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
    await assert.rejects(switchTabs(home, [row], assert.fail, assert.fail), /Another switch is running/)
    throw new Error("no quota")
  }, assert.fail), /no quota/)
})

for (const mode of ["manual error", "idle", "unverified session"]) test("launcher resumes once after " + mode + " exit", { timeout: 6000 }, async t => {
  const manual = mode !== "idle"
  const manualExit = mode === "unverified session"
  const home = await temporary(t)
  const file = path.join(home, "deck-tabs", process.pid + ".json")
  let stop, ready, current, activated = 0, launches = 0, checks = 0
  const started = new Promise(resolve => { ready = resolve })
  const launcher = runLauncher(home, row.tab, async (resume, register) => {
    launches++
    await register(process.pid)
    const run = JSON.parse(await fs.readFile(file, "utf8"))
    current = { ...row, manualExit: manualExit && !resume, manual: manual && !resume, cwd: home, nonce: run.nonce }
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
      { inspect: async () => current ? [current] : [], exit: manual ? assert.fail : async () => stop(),
        progress: text => { if (manual && text.includes(manualExit ? "type /exit in t1" : "Click into t1")) stop() } })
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
  let requests = 0
  const ui = runTui(paths, async () => ({ ok: true, json: async () => ({
    rate_limit: { primary_window: { used_percent: ++requests === 1 ? 100 : 0 } },
  }) }), input, output, "codex", async () => [{ ...row, selected: false }, { ...row, tab: "t2", selected: false }])
  await expect("other")
  assert.ok(screen.includes("B switch & resume"))
  input.write("b")
  await expect("Switch to other")
  assert.equal(requests, 2)
  input.write(" ")
  await expect("[x] t1")
  input.write("\r")
  await expect("Y switch and reopen 1")
  input.emit("keypress", "", { name: "escape" })
  await expect("Space check")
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
    limits: { back: 100 },
  }), /Login unchanged.*quota lost.*Not confirmed: t1, t2/)
  assert.equal(pending.length, 0)
  const map = JSON.parse(await fs.readFile(path.join(dir, "last.json"), "utf8"))
  assert.deepEqual(map.rows, rows.map(({ tab, id, cwd, selected }) => ({ tab, id, cwd, selected })))
  await assert.rejects(fs.stat(path.join(dir, "switch")), { code: "ENOENT" })
})

test("compact Herdr summaries are replaced by detailed status for local Codex tabs only", async () => {
  const calls = []
  const query = async (cmd, tab) => {
    if (cmd === "ls") return [
      { address: "t8w", state: "live", status: "idle", agent: "codex" },
      { address: "mac/t8w", agent: "codex" }, { address: "t2", agent: "shell" },
    ]
    calls.push([cmd, tab])
    return { address: tab, state: "live", status: { state: "working", app: "codex" }, foreground: { pid: 42 } }
  }
  const [busy] = await terminalDetails(new Set(), query)
  assert.deepEqual(calls, [["get", "t8w"]])
  assert.equal(busyReason(busy), "working")
})

test("a status left behind at a shell prompt is not a running Codex", () => {
  const status = { state: "idle", app: "codex" }
  assert.ok(!isCodex({ pid: 5, status, foreground: { pid: 5, name: "powershell.exe" } }))
  assert.ok(isCodex({ pid: 5, status, foreground: { pid: 6, name: "node.exe" } }))
  assert.ok(isCodex({ pid: 5, foreground: { pid: 6, name: "node", argv: ["node", "/x/codex-isolated.js"] } }))
  assert.ok(!isCodex({ pid: 5, foreground: { pid: 6, name: "claude", argv: ["claude", "fix codex-isolated.js"] } }))
})

test("Codex's own record shows whether a turn is open", async t => {
  const home = await temporary(t)
  const when = new Date(2026, 11, 29, 12), stamp = when.getTime().toString(16).padStart(12, "0")
  const id = stamp.slice(0, 8) + "-" + stamp.slice(8) + "-7000-8000-000000000001"
  const dir = path.join(home, "sessions", "2026", "12", "29")
  await fs.mkdir(dir, { recursive: true })
  const event = (type, at = when) => JSON.stringify({ timestamp: at.toISOString(), type: "event_msg", payload: { type } })
  const quoted = JSON.stringify({ type: "response_item", payload: { type: "message", text: '"task_started"' } })
  const long = JSON.stringify({ type: "response_item", payload: { text: "é".repeat(400000) } })
  const open = async (...lines) => {
    await fs.writeFile(path.join(dir, "rollout-" + id + ".jsonl"), lines.join("\n") + "\n")
    return turnOpen(home, id, when.getTime() - 1000)
  }
  assert.equal(await open(event("task_started"), event("task_complete"), quoted), false)
  assert.equal(await open(event("task_started"), event("turn_aborted")), false)
  assert.equal(await open(event("task_complete"), event("task_started"), quoted, long), true)
  assert.equal(await open(event("task_complete"), long, quoted), false)
  assert.equal(await open(event("task_started", new Date(when - 60000))), false, "left by a process that was killed")
  assert.equal(await open(quoted), false)
  assert.equal(await turnOpen(home, id.replace(/1$/, "2"), 0), null, "missing record is not proof of rest")
})

test("only an unused startup session from the same launch qualifies for automatic exit", async t => {
  const home = await temporary(t)
  const { DatabaseSync } = await import("node:sqlite")
  const run = { pid: 77, since: Date.now() - 120000 }
  const stamp = (run.since + 5000).toString(16).padStart(12, "0")
  const extra = stamp.slice(0, 8) + "-" + stamp.slice(8) + "-7000-8000-000000000001"
  const main = randomUUID()
  const eligible = () => startupSession(home, extra, main, run)
  assert.equal(await eligible(), false)
  const state = new DatabaseSync(path.join(home, "state_1.sqlite"))
  const logs = new DatabaseSync(path.join(home, "logs_1.sqlite"))
  try {
    state.exec("create table threads (id text); create table thread_spawn_edges (child_thread_id text, parent_thread_id text)")
    state.prepare("insert into threads values (?)").run(main)
    logs.exec("create table logs (id integer primary key, thread_id text, ts integer, target text, process_uuid text, level text)")
    const log = (id, target) => logs.prepare("insert into logs values (null, ?, ?, ?, 'pid:77:test', 'INFO')").run(
      id, Math.floor(run.since / 1000) + 6, target)
    log(main, "resume")
    log(extra, "codex_features::legacy")
    log(extra, "codex_features::legacy")
    assert.equal(await eligible(), false)
    log(extra, "codex_core::session::mcp_refresh")
    assert.equal(await eligible(), true)
    assert.equal(await startupSession(home, extra, main, run, run.since + 7000), false)
    assert.equal(await startupSession(home, extra, main, { ...run, pid: 78 }), false)
    state.prepare("insert into thread_spawn_edges values (?, ?)").run(extra, main)
    assert.equal(await eligible(), false)
    state.exec("delete from thread_spawn_edges")
    state.prepare("insert into threads values (?)").run(extra)
    assert.equal(await eligible(), false)
    state.prepare("delete from threads where id = ?").run(extra)
    log(extra, "work")
    assert.equal(await eligible(), false)
  } finally { logs.close(); state.close() }
})

test("manual exit is explicit before confirmation and cannot silently replace a regular exit", () => {
  const tab = { ...row, manual: true, manualExit: true }
  assert.throws(() => checkPlan([{ ...row, manual: true }], [tab]), /Tabs changed/)
  const screen = buildSwitchDashboard({ tabs: [tab], index: 0, name: "other" }, "", 90, 24)
  assert.match(screen, /\/exit after Y/)
  assert.match(screen, /Extra session has no saved record/)
})

test("lsof output maps open conversations to processes", () => {
  const id = randomUUID()
  assert.deepEqual(parseLsof("p12\nf7\nn/Users/a b/.codex-dashboard/thread-writer-locks/" + id + ".lock\nf8\nn/tmp/x\np13\n"), [{ id, pid: 12 }])
  assert.deepEqual(parseLsof(""), [])
})

test("finds conversations another Windows process has locked", { skip: process.platform !== "win32" }, async t => {
  const { spawn } = await import("node:child_process")
  const home = await temporary(t)
  const dir = path.join(home, "thread-writer-locks"), id = randomUUID()
  await fs.mkdir(dir)
  await fs.writeFile(path.join(dir, randomUUID() + ".lock"), "")
  const file = path.join(dir, id + ".lock")
  const holder = spawn("powershell.exe", ["-NoProfile", "-Command",
    "$f=[IO.File]::Open($env:LOCK_FILE,'OpenOrCreate','ReadWrite','ReadWrite,Delete'); $f.Lock(0,[long]::MaxValue); 'ready'; [Console]::In.ReadLine()"],
  { env: { ...process.env, LOCK_FILE: file }, stdio: ["pipe", "pipe", "ignore"], windowsHide: true })
  const closed = new Promise(resolve => holder.once("exit", resolve))
  try {
    await new Promise(resolve => holder.stdout.once("data", resolve))
    assert.deepEqual(await openThreads(home), [{ id, pid: null }])
  } finally { holder.stdin.end("\n"); await closed }
  assert.deepEqual(await openThreads(home), [])
})

test("lists every blocker at once and ignores stale records", { skip: !["win32", "darwin"].includes(process.platform) }, async t => {
  const user = await temporary(t)
  const saved = [process.env.USERPROFILE, process.env.HOME]
  process.env.USERPROFILE = process.env.HOME = user
  t.after(() => {
    for (const [i, key] of ["USERPROFILE", "HOME"].entries())
      if (saved[i] === undefined) delete process.env[key]; else process.env[key] = saved[i]
  })
  const home = path.join(user, ".codex-dashboard"), dir = path.join(home, "deck-tabs")
  await fs.mkdir(dir, { recursive: true })
  // t1 is a closed tab whose process number was reused by this live test process.
  await fs.writeFile(path.join(dir, process.pid + ".json"), JSON.stringify({ tab: "t1", owner: process.pid, nonce: "x", since: 1 }))
  let where
  const front = pid => ({ pid, name: "node.exe", argv: [] })
  const query = async (cmd, tab) => cmd === "ls"
    ? ["t2", "t3"].map(address => ({ address, agent: "codex" }))
    : { address: tab, state: "live", labels: { where }, status: { state: "idle", app: "codex" }, foreground: front(tab === "t2" ? 21 : 31) }
  const rows = await inspectTabs(home, { query, threads: async () => [{ id: randomUUID(), pid: 99 }, { id: randomUUID(), pid: 21 }] })
  assert.deepEqual(rows.map(r => r.tab), ["t2", "t3", "other"])
  assert.match(blockers(rows), /t2 opened outside.*t3 opened outside.*process 99/)
  assert.throws(() => checkPlan([], rows), /process 99/)
  where = "Work / Orchestrator"
  const named = await inspectTabs(home, { query, threads: async () => [] })
  assert.deepEqual(named.map(r => [r.tab, r.name]), [["t2", "Work / Orchestrator (t2)"], ["t3", "Work / Orchestrator (t3)"]])
  assert.match(blockers(named), /^Work \/ Orchestrator \(t2\) opened outside/)
})

test("the switch screen fits its pane and keeps the selected tab, keys and full failure visible", async () => {
  const { buildSwitchDashboard } = await import("../src/cli.js")
  const rows = Array.from({ length: 9 }, (_, i) => ({ ...row, tab: "t" + (i + 1), cwd: "/work/project-" + i, selected: true }))
  rows[8] = { tab: "t9", problem: "opened outside this Deck" }
  for (const [width, height] of [[110, 30], [72, 15], [40, 14], [30, 12]]) {
    const lines = buildSwitchDashboard({ tabs: rows, index: 8, name: "other" }, "Not ready: t9.", width, height)
      .replace(/\x1b\[[\d;]*m/g, "").split("\n")
    assert.ok(lines.length <= height, width + "x" + height + " used " + lines.length)
    assert.ok(lines.every(line => Array.from(line).length < width))
    assert.ok(lines.some(line => line.includes("t9") && line.startsWith("›")))
    assert.ok(lines.some(line => line.includes("Esc cancel")))
  }
})
