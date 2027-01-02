import { describe, test } from "node:test"
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { fileURLToPath, pathToFileURL } from "node:url"

// The real Deck UI and real launchers in separate processes. Only Herdr, Codex and quota are simulated.
const repo = fileURLToPath(new URL("..", import.meta.url))
const sim = path.join(repo, "test-support", "herdr-sim.mjs")
const windows = { skip: process.platform !== "win32" && "simulates the Windows npm layout", timeout: 120000 }

async function setup(t, count) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "deck e2e "))
  const world = path.join(dir, "world"), home = path.join(dir, ".codex-dashboard"), bin = path.join(dir, "bin")
  const accounts = path.join(dir, ".codex-account", "accounts")
  const pkg = path.join(bin, "node_modules", "@openai", "codex")
  for (const d of [world, home, pkg, path.join(accounts, "old"), path.join(accounts, "new")]) await fs.mkdir(d, { recursive: true })
  const auth = token => JSON.stringify({ tokens: { access_token: token } })
  await fs.writeFile(path.join(home, "auth.json"), auth("old"))
  for (const name of ["old", "new"]) await fs.writeFile(path.join(accounts, name, "auth.json"), auth(name))
  await fs.writeFile(path.join(world, "quota.json"), JSON.stringify({ old: 100, new: 5 }))
  // Same layout as npm: codex.cmd, a node wrapper, and a separate codex.exe.
  const exe = path.join(pkg, "codex.exe")
  await fs.link(process.execPath, exe).catch(() => fs.copyFile(process.execPath, exe))
  await fs.writeFile(path.join(bin, "codex.cmd"), "")
  await fs.writeFile(path.join(pkg, "package.json"), JSON.stringify({ bin: { codex: "codex.cjs" } }))
  await fs.writeFile(path.join(pkg, "codex.cjs"), `require("node:child_process").spawn(${JSON.stringify(exe)},
    ["--no-warnings", ${JSON.stringify(sim)}, "codex", ...process.argv.slice(2)], { stdio: "inherit" }).on("exit", c => process.exit(c ?? 1))`)
  const { DatabaseSync } = await import("node:sqlite")
  const db = new DatabaseSync(path.join(home, "logs_1.sqlite"))
  db.exec("create table logs (id integer primary key, ts integer, process_uuid text, thread_id text)")
  db.close()

  const system = process.env.SystemRoot
  const base = { SystemRoot: system, windir: system, TEMP: os.tmpdir(), TMP: os.tmpdir(), USERPROFILE: dir, HOME: dir, SIM_WORLD: world,
    PATH: [bin, path.join(system, "System32"), path.join(system, "System32", "WindowsPowerShell", "v1.0")].join(";") }
  const children = []
  const start = (script, env, cwd = repo, args = []) => {
    const child = spawn(process.execPath, ["--no-warnings", "--import", pathToFileURL(sim).href, path.join(repo, "bin", script), ...args],
      { env: { ...base, ...env }, cwd, stdio: ["pipe", "pipe", "pipe"], windowsHide: true })
    child.text = ""
    child.stdout.on("data", d => { child.text += d.toString().replace(/\x1b\[[\d;?]*[a-zA-Z]/g, m => m.endsWith("J") ? "\f" : "") })
    child.stderr.on("data", d => { child.text += d })
    child.done = new Promise(resolve => child.once("exit", resolve))
    children.push(child)
    return child
  }
  t.after(async () => {
    await fs.writeFile(path.join(world, "stop"), "")
    await delay(300)
    for (const child of children) child.kill()
    await Promise.all(children.map(c => c.done))
    await delay(300)
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 200 })
  })
  const until = async (check, what) => {
    for (const end = Date.now() + 40000; Date.now() < end; await delay(60)) if (await check()) return
    assert.fail("Timed out: " + what + "\n" + children.map(c => c.text.split("\f").at(-1)).join("\n----\n"))
  }
  const events = async () => (await fs.readFile(path.join(world, "events.log"), "utf8")).trim().split("\n").map(l => l.split(" "))
  const status = async tab => { try { return JSON.parse(await fs.readFile(path.join(world, tab + ".tab.json"), "utf8")).status?.state } catch { return "?" } }
  const type = async (tab, text) => fs.writeFile(path.join(world, tab + ".in"), text)
  const runs = async () => Promise.all((await fs.readdir(path.join(home, "deck-tabs")).catch(() => [])).filter(f => /^\d+\.json$/.test(f))
    .map(async f => { try { return JSON.parse(await fs.readFile(path.join(home, "deck-tabs", f), "utf8")) } catch { return {} } }))
  const launch = {}
  for (let i = 1; i <= count; i++) {
    const tab = "t" + i, folder = path.join(dir, "project " + i)
    await fs.mkdir(folder)
    await fs.writeFile(path.join(world, tab + ".tab.json"), JSON.stringify({ pid: 1, status: null, turn: 0, foreground: null }))
    launch[tab] = start("codex-isolated.js", { HC_TERMINAL_ID: tab, SIM_CWD: folder, OSC7577_TOKEN: "simulated" }, folder)
  }
  await until(async () => (await runs()).filter(r => r.pid).length === count, "launchers register codex.exe")
  const before = Object.fromEntries((await events()).filter(e => e[0] === "start").map(e => [e[1], e[2]]))
  const deck = start("codex-account.js", {})
  const screen = () => deck.text.split("\f").at(-1)
  const see = async text => until(() => text instanceof RegExp ? text.test(screen()) : screen().includes(text), "screen shows " + text)
  const press = key => deck.stdin.write(key)
  const openPicker = async () => {
    await see("No saved sessions")
    press("2")
    await see("new")
    press("k"); press("k") // "new" sorts before "old"
    press("b")
    await see("Switch to new")
  }
  const login = async () => JSON.parse(await fs.readFile(path.join(home, "auth.json"), "utf8")).tokens.access_token
  const starts = async tab => (await events()).filter(e => e[0] === "start" && e[1] === tab).map(e => ({ id: e[2], login: e[3], how: e[4], cwd: e.slice(5).join(" ") }))
  return { dir, world, home, before, deck, start, launch, screen, see, press, openPicker, login, starts, events, status, type, until, runs }
}

describe("Switch & Resume end to end", { concurrency: 3 }, () => {
test("unsaved secondary lock waits for a manual exit and resumes the saved chat", windows, async t => {
  const s = await setup(t, 1)
  const [run] = await s.runs()
  const extra = s.before.t1.slice(0, -1) + (s.before.t1.endsWith("0") ? "1" : "0")
  const dir = path.join(s.home, "thread-writer-locks")
  await fs.mkdir(dir, { recursive: true })
  const { DatabaseSync } = await import("node:sqlite")
  const db = new DatabaseSync(path.join(s.home, "logs_1.sqlite"))
  db.prepare("insert into logs (ts, process_uuid, thread_id) values (?, ?, ?)").run(
    Math.floor(Date.now() / 1000), "pid:" + run.pid + ":sim", extra)
  db.close()
  const holder = spawn("powershell.exe", ["-NoProfile", "-Command",
    "$f=[IO.File]::Open($env:LOCK_FILE,'OpenOrCreate','ReadWrite','ReadWrite,Delete'); $f.Lock(0,[long]::MaxValue); 'ready'; [Console]::In.ReadLine()"],
    { env: { ...process.env, LOCK_FILE: path.join(dir, extra + ".lock") }, stdio: ["pipe","pipe","ignore"], windowsHide: true })
  const closed = new Promise(resolve => holder.once("exit", resolve))
  try {
    await new Promise(resolve => holder.stdout.once("data", resolve))
    await s.openPicker()
    await s.see("/exit after Y")
    s.press("\r")
    await s.see("Y switch and reopen 1")
    s.press("y")
    await s.see("type /exit in t1")
    assert.equal(await s.login(), "old")
    holder.stdin.end("\n")
    await closed
    // Even if the lock disappears, the user's manual-exit decision must stick.
    await delay(900)
    assert.equal((await s.events()).some(e => e[0] === "send"), false)
    await s.type("t1", "/exit")
    await s.see("Resumed 1 of 1")
    assert.equal(await s.login(), "new")
    assert.equal((await s.starts("t1"))[1].id, s.before.t1)
  } finally {
    if (!holder.stdin.writableEnded) holder.stdin.end("\n")
    await closed
  }
})

test("Windows reboot replays the saved Deck command and can switch the restored tab", windows, async t => {
  const s = await setup(t, 1)
  const record = /:argv=([^:]+):cwd=([^:]+):mac=/
  await s.until(() => record.test(s.launch.t1.text), "Herdr receives the restore command")
  const [, args, dir] = record.exec(s.launch.t1.text)
  const decode = value => Buffer.from(value, "base64").toString()
  const [node, script, ...argv] = args.split(",").map(decode)
  assert.equal(node, process.execPath)
  assert.equal(script, path.join(repo, "bin", "codex-account.js"))
  assert.deepEqual(argv, ["resume", s.before.t1, "--herdr-tab", "t1"])
  const cwd = decode(dir)
  assert.equal(cwd, path.join(s.dir, "project 1"))
  const [old] = await s.runs()
  await s.type("t1", "/exit")
  await s.launch.t1.done
  // A shutdown can leave the previous launcher's file behind.
  await fs.writeFile(path.join(s.home, "deck-tabs", old.owner + ".json"), JSON.stringify(old))
  const wrongTab = s.start(path.basename(script), { HC_TERMINAL_ID: "t2" }, cwd, argv)
  assert.equal(await wrongTab.done, 1)
  assert.match(wrongTab.text, /restore tab changed/)
  const restored = s.start(path.basename(script), { OSC7577_TOKEN: "simulated" }, cwd, argv)
  await s.until(async () => (await s.runs()).some(r => r.owner === restored.pid && r.pid), "Deck registers restored tab")
  await s.until(() => record.test(restored.text), "restored tab saves the next restart command")
  await s.openPicker()
  await s.see(/project 1 \u00b7 ready/)
  s.press("\r")
  await s.see("Y switch and reopen 1")
  s.press("y")
  await s.see("Resumed 1 of 1")
  const starts = await s.starts("t1")
  assert.deepEqual(starts.map(r => r.login), ["old", "old", "new"])
  assert.ok(starts.every(r => r.cwd === cwd && r.id === s.before.t1))
})

test("B, Enter, Y switches once and reopens only the checked chats, in place", windows, async t => {
  const s = await setup(t, 3)
  await s.openPicker()
  assert.equal(s.screen().match(/\[x\] t\d  project \d · ready/g).length, 3, s.screen())
  s.press("\x1b[B"); await s.see(/› +\[x\] t2/); s.press(" ") // leave t2 closed
  await s.see("[ ] t2")
  s.press("\r")
  await s.see("Y switch and reopen 2")
  assert.equal((await s.events()).filter(e => e[0] === "send").length, 0, "nothing is sent before Y")
  s.press("y")
  await s.see("Resumed 2 of 2 tabs")
  assert.equal(await s.login(), "new")
  for (const tab of ["t1", "t3"]) assert.deepEqual(await s.starts(tab), [
    { id: s.before[tab], login: "old", how: "new", cwd: path.join(s.dir, "project " + tab[1]) },
    { id: s.before[tab], login: "new", how: "resumed", cwd: path.join(s.dir, "project " + tab[1]) },
  ])
  assert.equal((await s.starts("t2")).length, 1)
  assert.equal(await s.launch.t2.done, 0)
  assert.equal(s.launch.t1.exitCode, null, "same launcher, same terminal")
  assert.deepEqual((await fs.readdir(path.join(s.home, "deck-tabs"))).filter(f => f.startsWith("switch")), [])
})

test("busy tabs are all listed, nothing is touched, and Enter works once they finish", windows, async t => {
  const s = await setup(t, 3)
  await s.type("t1", "work"); await s.type("t3", "work")
  await s.until(async () => await s.status("t1") === "working" && await s.status("t3") === "working", "work starts")
  await s.openPicker()
  assert.match(s.screen(), /t1  project 1 · not ready/)
  assert.match(s.screen(), /t3  project 3 · not ready/)
  s.press("\r")
  await s.see("Not ready: t1, t3")
  await s.type("t1", "finish")
  // An error word while Codex's own record still has the turn open is not idle.
  await s.type("t3", "retrying")
  await s.until(async () => await s.status("t1") === "idle" && await s.status("t3") === "error", "states change")
  s.press("\r")
  await s.see(/Not ready: t3\./)
  assert.equal((await s.events()).filter(e => ["send", "exit"].includes(e[0])).length, 0)
  await s.type("t3", "finish")
  await s.until(async () => await s.status("t3") === "idle", "t3 finishes")
  s.press("\r")
  await s.see("Y switch and reopen 3")
  s.press("y")
  await s.see("Resumed 3 of 3 tabs")
  assert.equal(await s.login(), "new")
})

test("one done and two idle chats switch after Y without a visit or manual exit", windows, async t => {
  const s = await setup(t, 3)
  await s.type("t1", "done")
  await s.until(async () => await s.status("t1") === "done", "unread reply")
  await s.openPicker()
  assert.doesNotMatch(s.screen(), /click after Y|exit after Y|not ready/)
  s.press("\r")
  await s.see("Y switch and reopen 3")
  s.press("y")
  await s.see("Resumed 3 of 3 tabs")
  for (const tab of ["t1", "t2", "t3"]) {
    const starts = await s.starts(tab)
    assert.equal(starts.length, 2)
    assert.equal(starts[1].id, s.before[tab])
    assert.equal(starts[1].login, "new")
  }
})

test("done tabs close automatically while errors still require manual action", windows, async t => {
  const s = await setup(t, 3)
  for (const [tab, end, state] of [["t1", "fail", "error"], ["t2", "done", "done"]]) {
    await s.type(tab, "work")
    await s.until(async () => await s.status(tab) === "working", "work starts")
    await s.type(tab, end)
    await s.until(async () => await s.status(tab) === state, state)
  }
  await s.openPicker()
  assert.match(s.screen(), /\[x\] t1  project 1 · click after Y/)
  s.press("\r"); await s.see("Y switch"); s.press("y")
  await s.see("Click into t1.")
  assert.match(s.screen(), /t2  project 2 · ready/)
  assert.equal((await s.events()).filter(e => e[0] === "send").length, 0, "nothing is sent until the person has acted")
  assert.equal(await s.status("t2"), "done")
  await s.type("t1", "/exit")
  await s.see("Resumed 3 of 3 tabs")
  assert.deepEqual((await s.events()).filter(e => e[0] === "send").map(e => e[1]), ["t2", "t3"])
  for (const tab of ["t1", "t2", "t3"]) assert.equal((await s.starts(tab)).at(-1).login, "new")
})

test("if a tab starts working mid-switch it is left alone and closed tabs come back on the old login", windows, async t => {
  const s = await setup(t, 3)
  await s.openPicker()
  s.press("\x1b[B"); await s.see(/› +\[x\] t2/); s.press(" ") // t2 unchecked: a cancelled switch must still bring it back
  await s.see("[ ] t2")
  s.press("\r"); await s.see("Y switch"); s.press("y")
  await s.until(async () => (await s.events()).some(e => e[0] === "exit" && e[1] === "t1"), "t1 exits")
  await s.type("t3", "work")
  await s.see(/Login unchanged\. t3 (working|is no longer idle)[^]*Reopened\s+t1/)
  assert.equal(await s.login(), "old")
  assert.equal((await s.starts("t3")).length, 1, "the working tab was never closed")
  assert.equal(await s.status("t3"), "working")
  for (const tab of ["t1", "t2"]) {
    const all = await s.starts(tab)
    assert.equal(all.at(-1).id, s.before[tab])
    assert.ok(all.every(x => x.login === "old"))
    assert.equal(s.launch[tab].exitCode, null)
  }
})

test("if Deck dies mid-switch, launchers reopen their chats and the next switch works", windows, async t => {
  const s = await setup(t, 2)
  await fs.writeFile(path.join(s.world, "t2.stubborn"), "")
  await s.openPicker()
  s.press("\r"); await s.see("Y switch"); s.press("y")
  await s.until(async () => (await s.events()).some(e => e[0] === "send" && e[1] === "t2"), "t2 is asked")
  s.deck.kill()
  await s.until(async () => (await s.starts("t1")).length === 2, "t1 comes back")
  assert.equal((await s.starts("t1"))[1].login, "old")
  assert.equal(await s.login(), "old")
  const lock = JSON.parse(await fs.readFile(path.join(s.home, "deck-tabs", "switch"), "utf8"))
  const { switchTabs } = await import("../src/batch.js")
  await assert.rejects(switchTabs(s.home, lock.rows, async () => { throw new Error("lock taken over") }, assert.fail), /lock taken over/)
})
})
