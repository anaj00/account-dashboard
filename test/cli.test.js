import assert from "node:assert/strict"
import { EventEmitter } from "node:events"
import { spawnSync } from "node:child_process"
import fsp from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import process from "node:process"
import { PassThrough } from "node:stream"
import { setTimeout as delay } from "node:timers/promises"
import test from "node:test"
import { fileURLToPath } from "node:url"
import { cliCommand } from "../src/commands.js"
import { buildDashboard, buildSessionDashboard, fetchAccountLimits, formatLimits, latestLocalLimits, loginCodexAccount, reloginCodexAccount, resolvePaths, run, runTui } from "../src/cli.js"

async function fixture() {
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), "codex-account-test-"))
  const env = { CODEX_HOME: path.join(home, "codex"), CODEX_ACCOUNT_HOME: path.join(home, "manager") }
  await fsp.mkdir(path.join(env.CODEX_HOME, "sessions"), { recursive: true })
  return { home, env, auth: path.join(env.CODEX_HOME, "auth.json"), sessions: path.join(env.CODEX_HOME, "sessions") }
}
const output = () => { const lines = []; return { lines, log: (x) => lines.push(x) } }
const jwt = (claims, suffix = "sig") => `header.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.${suffix}`

test("Codex dashboard login uses a dedicated home, saves and activates the account", async (t) => {
  const f = await fixture()
  t.after(() => fsp.rm(f.home, { recursive: true, force: true }))
  const paths = resolvePaths(f.env, f.home)
  const auth = { tokens: { access_token: "new-login" } }
  const spawnLogin = (command, args, options) => {
    const launcher = cliCommand("codex")
    assert.equal(command, launcher.command)
    assert.deepEqual(args, [...launcher.args, "-c", 'cli_auth_credentials_store="file"', "login"])
    assert.equal(options.env.CODEX_HOME, path.join(f.env.CODEX_HOME, "work"))
    assert.equal(options.stdio, "inherit")
    const child = new EventEmitter()
    setImmediate(async () => {
      try {
        await fsp.writeFile(path.join(options.env.CODEX_HOME, "auth.json"), JSON.stringify(auth))
        child.emit("exit", 0)
      } catch (error) { child.emit("error", error) }
    })
    return child
  }
  await loginCodexAccount(paths, "work", spawnLogin)
  assert.deepEqual(JSON.parse(await fsp.readFile(f.auth, "utf8")), auth)
  assert.deepEqual(JSON.parse(await fsp.readFile(path.join(paths.accounts, "work", "auth.json"), "utf8")), auth)
  await assert.rejects(loginCodexAccount(paths, "work", () => assert.fail("must not launch for an existing profile")), /already exists/)
  await assert.rejects(loginCodexAccount(paths, "../escape", spawnLogin), /Account name/)
})

test("failed Codex login preserves the active account and does not save a profile", async (t) => {
  const f = await fixture()
  t.after(() => fsp.rm(f.home, { recursive: true, force: true }))
  const paths = resolvePaths(f.env, f.home)
  const auth = JSON.stringify({ tokens: { access_token: "original" } })
  await fsp.writeFile(f.auth, auth)
  for (const missing of [false, true]) {
    await assert.rejects(loginCodexAccount(paths, "work", () => {
      const child = new EventEmitter()
      setImmediate(() => missing ? child.emit("error", Object.assign(new Error("missing"), { code: "ENOENT" })) : child.emit("exit", 1))
      return child
    }), missing ? /not installed or is not on PATH/ : /exited with code 1/)
    assert.equal(await fsp.readFile(f.auth, "utf8"), auth)
    await assert.rejects(fsp.access(path.join(paths.accounts, "work", "auth.json")), { code: "ENOENT" })
  }
})

test("main command defaults to an isolated Codex home", async () => {
  const f = await fixture()
  const env = { ...process.env, [process.platform === "win32" ? "USERPROFILE" : "HOME"]: f.home }
  delete env.CODEX_HOME
  delete env.CODEX_ACCOUNT_HOME
  const entry = fileURLToPath(new URL("../bin/codex-account.js", import.meta.url))
  const result = spawnSync(process.execPath, [entry, "paths"], { encoding: "utf8", env })
  assert.equal(result.status, 0, result.stderr)
  assert(result.stdout.includes(`Codex auth: ${path.join(f.home, ".codex-dashboard", "auth.json")}`))
})

test("save, switch, list and delete use isolated synthetic credentials", async () => {
  const f = await fixture(); const io = output()
  await fsp.writeFile(f.auth, JSON.stringify({ tokens: { access_token: "personal" } }))
  await run(["save", "personal"], io, f.env, f.home)
  await fsp.writeFile(f.auth, JSON.stringify({ tokens: { access_token: "work" } }))
  await run(["save", "work"], io, f.env, f.home)
  await run(["switch", "personal"], io, f.env, f.home)
  assert.equal(JSON.parse(await fsp.readFile(f.auth, "utf8")).tokens.access_token, "personal")
  await run(["list"], io, f.env, f.home)
  assert(io.lines.includes("* personal"))
  await assert.rejects(run(["delete", "work"], io, f.env, f.home), /--force/)
  await run(["delete", "work", "--force"], io, f.env, f.home)
})

test("dashboard can cancel then delete a Codex profile and keep accepting keys", { timeout: 5000 }, async (t) => {
  const f = await fixture()
  t.after(() => fsp.rm(f.home, { recursive: true, force: true }))
  const auth = JSON.stringify({ tokens: { access_token: "personal" } })
  await fsp.writeFile(f.auth, auth)
  await run(["save", "personal"], output(), f.env, f.home)

  const stdin = new PassThrough()
  const stdout = new PassThrough()
  stdin.isTTY = stdout.isTTY = true
  stdin.setRawMode = () => {}
  stdout.columns = 100
  let screen = ""
  stdout.on("data", (chunk) => { screen += chunk.toString() })
  t.after(() => { stdin.destroy(); stdout.destroy() })
  const waitFor = async (predicate) => {
    for (let attempt = 0; attempt < 100; attempt++) {
      if (predicate()) return
      await delay(10)
    }
    assert.fail(`Dashboard did not reach the expected state: ${screen}`)
  }
  const ui = runTui(resolvePaths(f.env, f.home), async () => ({ ok: true, json: async () => ({}) }), stdin, stdout, "codex")
  await waitFor(() => screen.includes("personal"))
  // The first populated frame is drawn just before the key handler is attached.
  await delay(0)
  assert(!screen.includes("save login"))
  stdin.write("?")
  await waitFor(() => screen.includes("save login"))
  stdin.write("d")
  await waitFor(() => screen.includes("Delete saved Codex profile 'personal'?"))
  stdin.write("n")
  await waitFor(() => screen.includes("Delete cancelled."))
  assert.equal(stdin.isPaused(), false, "confirmation must return keyboard input to the dashboard")
  assert.deepEqual(await fsp.readdir(path.join(f.env.CODEX_ACCOUNT_HOME, "accounts")), ["personal"])

  screen = ""
  stdin.write("d")
  await waitFor(() => screen.includes("Delete saved Codex profile 'personal'?"))
  // Navigation must not change the profile while confirmation is open.
  stdin.write("\x1b[C")
  stdin.write("y")
  await waitFor(() => screen.includes("Deleted saved profile 'personal'."))
  assert.deepEqual(await fsp.readdir(path.join(f.env.CODEX_ACCOUNT_HOME, "accounts")), [])
  assert.equal(await fsp.readFile(f.auth, "utf8"), auth)
  assert.equal(stdin.isPaused(), false)
  stdin.write("q")
  await ui
})

test("reads newest non-null nested rate limit snapshot", async () => {
  const f = await fixture()
  const file = path.join(f.sessions, "rollout.jsonl")
  await fsp.writeFile(file, [
    JSON.stringify({ timestamp: "2026-01-01T00:00:00Z", payload: { rate_limits: null } }),
    JSON.stringify({ timestamp: "2026-01-02T00:00:00Z", payload: { token_count: { rate_limits: { primary: { used_percent: 25, window_minutes: 300, reset_at: 1768000000 } } } } })
  ].join("\n"))
  const result = await latestLocalLimits(f.sessions)
  assert.equal(result.limits.primary.used_percent, 25)
  const lines = formatLimits(result)
  assert(lines.some((line) => line.includes("5-hour")))
  assert(lines.some((line) => line.includes("75% left · 25% used")))
  assert(lines.some((line) => line.includes("██████░░░░░░░░░░░░░░░░░░")))
})

test("renders unknown usage without inventing percentages", () => {
  const lines = formatLimits({ observedAt: Date.now(), limits: { primary: { window_minutes: 10080 } } })
  assert(lines.some((line) => line.includes("Weekly")))
  assert(lines.some((line) => line.includes("usage unknown")))
})

test("rejects traversal names and accidental overwrite", async () => {
  const f = await fixture(); const io = output()
  await fsp.writeFile(f.auth, JSON.stringify({ tokens: { access_token: "x" } }))
  await assert.rejects(run(["save", "../bad"], io, f.env, f.home), /Account name/)
  await run(["save", "one"], io, f.env, f.home)
  await assert.rejects(run(["save", "one"], io, f.env, f.home), /already exists/)
})

test("recognizes an account after its token bytes refresh", async () => {
  const f = await fixture(); const io = output()
  await fsp.writeFile(f.auth, JSON.stringify({ tokens: { id_token: jwt({ sub: "stable-user", email: "me@example.test" }, "old") } }))
  await run(["save", "personal"], io, f.env, f.home)
  await fsp.writeFile(f.auth, JSON.stringify({ tokens: { id_token: jwt({ sub: "stable-user", email: "me@example.test" }, "new") } }))
  await run(["list"], io, f.env, f.home)
  assert(io.lines.includes("* personal"))
})

test("default limits view fetches every saved account independently", async () => {
  const f = await fixture(); const io = output()
  await fsp.writeFile(f.auth, JSON.stringify({ tokens: { access_token: "personal" } }))
  await run(["save", "personal"], io, f.env, f.home)
  await fsp.writeFile(f.auth, JSON.stringify({ tokens: { access_token: "work" } }))
  await run(["save", "work"], io, f.env, f.home)
  io.lines.length = 0
  const seen = []
  const fakeFetch = async (_url, options) => {
    seen.push(options.headers.Authorization)
    const used = options.headers.Authorization.includes("personal") ? 10 : 20
    return { ok: true, json: async () => ({ rate_limit: { primary_window: { used_percent: used, limit_window_seconds: 18000 } } }) }
  }
  await run(["limits"], io, f.env, f.home, fakeFetch)
  assert(io.lines.includes("Account: personal (fresh reading)"))
  assert(io.lines.includes("Account: work (fresh reading)"))
  assert.equal(seen.length, 2)
  assert.notEqual(seen[0], seen[1])
})

test("does not attribute an older account's quota after switching", async () => {
  const f = await fixture(); const io = output()
  await fsp.writeFile(f.auth, JSON.stringify({ tokens: { access_token: "personal" } }))
  await run(["save", "personal"], io, f.env, f.home)
  const old = new Date(Date.now() - 60_000).toISOString()
  await fsp.writeFile(path.join(f.sessions, "old.jsonl"), JSON.stringify({ timestamp: old, payload: { rate_limits: { primary: { used_percent: 7 } } } }))
  await fsp.writeFile(f.auth, JSON.stringify({ tokens: { access_token: "work" } }))
  await run(["save", "work"], io, f.env, f.home)
  io.lines.length = 0
  const fakeFetch = async () => ({ ok: true, json: async () => ({ rate_limit: { primary_window: { used_percent: 0 } } }) })
  await run(["limits"], io, f.env, f.home, fakeFetch)
  const workIndex = io.lines.indexOf("Account: work (fresh reading)")
  assert(workIndex >= 0)
  assert(io.lines.slice(workIndex).some((line) => line.includes("100% left")))
  assert(!io.lines.slice(workIndex).some((line) => line.includes("93% left")))
})

test("usage request sends only the selected bearer token", async () => {
  const secret = "secret-access-token"
  let request
  const fakeFetch = async (url, options) => {
    request = { url, options }
    return { ok: true, json: async () => ({ rate_limit: { primary_window: { used_percent: 4 } } }) }
  }
  const result = await fetchAccountLimits({ tokens: { access_token: secret } }, fakeFetch)
  assert.equal(request.url, "https://chatgpt.com/backend-api/wham/usage")
  assert.equal(request.options.headers.Authorization, `Bearer ${secret}`)
  assert.equal(request.options.redirect, "error")
  assert.equal(result.limits.rate_limit.primary_window.used_percent, 4)
  assert(!JSON.stringify(result).includes(secret))
})

test("refreshes and persists a rotated OAuth token after a usage 401", async () => {
  const accountId = "account-12m"
  const auth = {
    tokens: {
      access_token: "expired-access-token",
      refresh_token: "old-refresh-token",
      id_token: jwt({ chatgpt_account_id: accountId }),
      account_id: accountId,
    },
  }
  const requests = []
  let persisted
  const fakeFetch = async (url, options) => {
    requests.push({ url, options })
    if (url === "https://chatgpt.com/backend-api/wham/usage") {
      if (options.headers.Authorization === "Bearer expired-access-token") return { ok: false, status: 401 }
      return { ok: true, json: async () => ({ rate_limit: { primary_window: { used_percent: 20 } } }) }
    }
    assert.equal(url, "https://auth.openai.com/oauth/token")
    assert.equal(options.headers["Content-Type"], "application/json")
    assert.deepEqual(JSON.parse(options.body), {
      grant_type: "refresh_token",
      client_id: "app_EMoamEEZ73f0CkXaXp7hrann",
      refresh_token: "old-refresh-token",
    })
    return {
      ok: true,
      json: async () => ({
        access_token: "fresh-access-token",
        refresh_token: "rotated-refresh-token",
        id_token: jwt({ chatgpt_account_id: accountId }, "new-signature"),
      }),
    }
  }

  const result = await fetchAccountLimits(auth, fakeFetch, async (updated) => { persisted = structuredClone(updated) })
  assert.equal(requests.length, 3)
  assert.equal(requests[2].options.headers.Authorization, "Bearer fresh-access-token")
  assert.equal(requests[2].options.headers["ChatGPT-Account-Id"], accountId)
  assert.equal(auth.tokens.access_token, "fresh-access-token")
  assert.equal(auth.tokens.refresh_token, "rotated-refresh-token")
  assert.equal(Number.isNaN(Date.parse(auth.last_refresh)), false)
  assert.deepEqual(persisted, auth)
  assert.equal(result.limits.rate_limit.primary_window.used_percent, 20)
})

test("limits command writes rotated credentials back to the saved profile", async () => {
  const f = await fixture(); const io = output()
  const accountId = "account-12m"
  await fsp.writeFile(f.auth, JSON.stringify({ tokens: {
    access_token: "expired-access-token",
    refresh_token: "old-refresh-token",
    id_token: jwt({ chatgpt_account_id: accountId }),
    account_id: accountId,
  } }))
  await run(["save", "12m"], io, f.env, f.home)

  const fakeFetch = async (url, options) => {
    if (url === "https://chatgpt.com/backend-api/wham/usage") {
      if (options.headers.Authorization === "Bearer expired-access-token") return { ok: false, status: 401 }
      return { ok: true, json: async () => ({ rate_limit: { primary_window: { used_percent: 20 } } }) }
    }
    assert.equal(url, "https://auth.openai.com/oauth/token")
    return { ok: true, json: async () => ({ access_token: "fresh-access-token", refresh_token: "rotated-refresh-token" }) }
  }
  await run(["limits", "12m"], io, f.env, f.home, fakeFetch)

  const saved = JSON.parse(await fsp.readFile(path.join(f.env.CODEX_ACCOUNT_HOME, "accounts", "12m", "auth.json"), "utf8"))
  assert.equal(saved.tokens.access_token, "fresh-access-token")
  assert.equal(saved.tokens.refresh_token, "rotated-refresh-token")
  assert(io.lines.some((line) => line.includes("80% left")))
})

test("401 recovery instructions use the isolated Codex login", async () => {
  await assert.rejects(
    fetchAccountLimits({ tokens: { access_token: "expired-access-token" } }, async () => ({ ok: false, status: 401 })),
    /codex-isolated login.*codex-account save <name> --force/,
  )
})

test("terminal dashboard renders accounts, state, bars, and controls", () => {
  const rows = [
    { name: "personal", active: true, snapshot: { observedAt: Date.now(), limits: { rate_limit: { primary_window: { used_percent: 25, limit_window_seconds: 18000 } } } } },
    { name: "work", active: false, error: "login expired" },
  ]
  const view = buildDashboard(rows, 0, "Ready")
  assert(view.includes("Account Dashboard"))
  assert(view.includes("\x1b[1;38;2;220;140;195m 2 Usage "))
  assert(view.includes("\x1b[1;7m personal · Active"))
  assert(view.includes("\x1b[1;94m"))
  assert(view.includes("\x1b[1;32m75% left"))
  assert(view.includes("\x1b[1;33mUsage unavailable"))
  assert(view.includes("2 Usage"))
  assert(view.includes("OpenCode"))
  assert(view.includes("personal"))
  assert(view.includes("Signed in as personal"))
  assert(view.includes("75% left"))
  assert(view.includes("work"))
  assert(view.includes("Usage unavailable"))
  assert(buildDashboard(rows, 1).includes("login expired"))
  assert(view.includes("switch"))
  assert(!view.includes("access_token"))
})

test("Usage stacks all accounts and their limits, with paging in short terminals", () => {
  const makeAccount = (name, used, active = false) => ({
    name, active, snapshot: { limits: { rate_limit: {
      primary_window: { used_percent: used, window_minutes: 300, reset_at: Math.floor(Date.now() / 1000) + 3600 },
      secondary_window: { used_percent: used + 10, window_minutes: 10080 },
    } } },
  })
  const rows = [makeAccount("personal", 25, true), makeAccount("studio", 45), makeAccount("work", 65)]
  const strip = (view) => view.replace(/\x1b\[[0-9;]*m/g, "")
  const full = strip(buildDashboard(rows, 0, "", 100))
  assert.match(full, /personal · Active[\s\S]*75% left[\s\S]*65% left[\s\S]*studio[\s\S]*55% left[\s\S]*45% left[\s\S]*work[\s\S]*35% left[\s\S]*25% left/)
  assert.match(full, /65% left\n\n +studio/)
  assert.match(full, /45% left\n\n +work/)
  assert.match(full, /resets in (59m|1h)/)
  assert(!full.includes("PgUp/Dn"))
  const first = strip(buildDashboard(rows, 0, "", 48, "codex", 11))
  assert(first.includes("PgUp/Dn"))
  assert(first.split("\n").length <= 11)
  const last = strip(buildDashboard(rows, 2, "", 48, "codex", 11, false, false, 100))
  assert(last.includes("work"))
  assert(last.includes("25% left"))
  assert(last.split("\n").length <= 11)
})

test("wide OpenCode dashboard keeps status separate from quota", () => {
  const view = buildDashboard([{ name: "work", active: true }], 0, "", 100, "opencode")
  const plain = view.replace(/\x1b\[[0-9;]*m/g, "")
  assert(plain.includes("OpenCode"))
  assert(plain.includes("Signed in as work"))
  assert(!plain.includes("Usage for"))
})

test("terminal dashboard fits a narrow terminal", () => {
  const view = buildDashboard([
    { name: "personal-account-with-a-long-name", active: true, snapshot: { observedAt: Date.now(), limits: { rate_limit: { primary_window: { used_percent: 25, limit_window_seconds: 18000 } } } } },
  ], 0, "A deliberately long status message that should be clipped", 50)
  const plain = view.replace(/\x1b\[[0-9;]*m/g, "")
  for (const line of plain.split("\n")) assert(line.length <= 49, `line too wide: ${line}`)
  assert(plain.includes("75% left"))
})

test("terminal dashboard shows quota reset countdown", () => {
  const resetAt = Math.floor((Date.now() + 2 * 60 * 60 * 1000) / 1000)
  const view = buildDashboard([
    { name: "personal", active: true, snapshot: { observedAt: Date.now(), limits: { rate_limit: { primary_window: { used_percent: 25, limit_window_seconds: 18000, reset_at: resetAt } } } } },
  ])
  const plain = view.replace(/\x1b\[[0-9;]*m/g, "")
  assert.match(plain, /resets in (1h 59m|2h)/)
})

test("terminal dashboard shows every Codex rate limit", () => {
  const view = buildDashboard([{
    name: "personal",
    active: true,
    snapshot: {
      observedAt: Date.now(),
      limits: {
        rate_limit: { primary_window: { used_percent: 25, limit_window_seconds: 18000 } },
        additional_rate_limits: [{
          display_name: "GPT-5.4",
          primary: { used_percent: 50, window_minutes: 10080 },
        }],
      },
    },
  }])
  const plain = view.replace(/\x1b\[[0-9;]*m/g, "")
  assert(plain.includes("5-hour"))
  assert(plain.includes("GPT-5.4 Weekly"))
  assert(plain.includes("50% left"))
})

test("terminal dashboard shows banked reset credits", () => {
  const view = buildDashboard([{
    name: "personal",
    active: true,
    snapshot: {
      observedAt: Date.now(),
      limits: {
        rate_limit: { primary_window: { used_percent: 25, limit_window_seconds: 18000 } },
        rate_limit_reset_credits: { available_count: 3, applicable_available_count: 1 },
      },
    },
  }])
  const plain = view.replace(/\x1b\[[0-9;]*m/g, "")
  assert(plain.includes("Reset credits: 3 banked · 1 usable now"))
})

test("Sessions keeps the selected result and controls visible in a small pane", () => {
  const folder = path.join(path.sep, "projects", "platform")
  const rows = Array.from({ length: 20 }, (_, index) => ({
    name: `Session ${index}`,
    cwd: folder,
  }))
  const plain = buildSessionDashboard(rows, 18, "", "platform", 45, 12, "personal")
    .replace(/\x1b\[[0-9;]*m/g, "")
  assert(plain.includes("Resume as personal"))
  assert(plain.includes("20 sessions · Search “platform”\n\n"))
  assert.match(plain, /› Session 18/)
  assert(plain.includes(`\n\n  Folder ${folder}`))
  assert(plain.includes("Enter resume"))
  assert(!plain.includes("Enter switch"))
  assert(plain.split("\n").length <= 12)
  assert(plain.split("\n").every((line) => line.length <= 44))

  const archived = buildSessionDashboard([{ ...rows[0], archived: true }], 0, "", "", 60, 14, "personal", true)
    .replace(/\x1b\[[0-9;]*m/g, "")
  assert(archived.includes("1 Sessions"))
  assert(archived.includes("[Archived] Session 0"))
  assert(archived.includes("Enter restore & resume"))
  assert(archived.includes("R refresh"))
})

test("Sessions shows active usage beside the list and below it in narrow panes", () => {
  const rows = [{ name: "Inspect deployment", cwd: path.join(path.sep, "work", "platform") }]
  const usage = { snapshot: { limits: { rate_limit: {
    primary_window: { used_percent: 25, window_minutes: 300 },
    secondary_window: { used_percent: 60, window_minutes: 10080 },
  } } } }
  const render = (width) => buildSessionDashboard(rows, 0, "", "", width, 16, "personal", false, usage)
    .replace(/\x1b\[[0-9;]*m/g, "").split("\n")
  const wide = render(88)
  assert.match(wide[1], /1 Sessions\s+2 Usage\s+3 OpenCode/)
  assert(wide.some((line) => line.includes("1 session") && line.includes("│ Active usage")))
  const summary = wide.findIndex((line) => line.includes("1 session"))
  const [gap, firstRow] = wide.slice(summary + 1, summary + 3)
  assert.equal(gap.split("│")[0].trim(), "")
  assert(firstRow.includes("Inspect deployment"))
  assert(wide.some((line) => line.includes("75% left")))
  assert(wide.some((line) => line.includes("Weekly") && line.includes("40% left")))
  const narrow = render(48)
  assert(narrow.some((line) => line.includes("Usage") && line.includes("5-hour 75% left") && line.includes("Weekly 40% left")))
  assert(narrow.every((line) => line.length < 48))
})

test("switching accounts keeps credentials refreshed by the outgoing Codex session", async (t) => {
  const f = await fixture()
  t.after(() => fsp.rm(f.home, { recursive: true, force: true }))
  const io = output()
  const writeAuth = async (account_id, access_token, last_refresh) =>
    fsp.writeFile(f.auth, JSON.stringify({ tokens: { account_id, access_token }, last_refresh }))
  await writeAuth("work", "work-token", "2026-01-01T00:00:00Z")
  await run(["save", "work"], io, f.env, f.home)
  await writeAuth("personal", "old-token", "2026-01-01T00:00:00Z")
  await run(["save", "personal"], io, f.env, f.home)
  await writeAuth("personal", "new-token", "2026-01-02T00:00:00Z")

  await run(["switch", "work"], io, f.env, f.home)
  await run(["switch", "personal"], io, f.env, f.home)
  const active = JSON.parse(await fsp.readFile(f.auth, "utf8"))
  assert.equal(active.tokens.access_token, "new-token")
})

test("shared resource initialization preserves existing instructions", async (t) => {
  const f = await fixture()
  t.after(() => fsp.rm(f.home, { recursive: true, force: true }))
  const io = output()
  const instructions = path.join(f.env.CODEX_HOME, "AGENTS.md")
  await fsp.writeFile(instructions, "Existing instructions")
  await run(["resources", "init"], io, f.env, f.home)
  assert.equal(await fsp.readFile(instructions, "utf8"), "Existing instructions")
  assert((await fsp.stat(path.join(f.home, ".agents", "skills"))).isDirectory())
  assert((await fsp.stat(path.join(f.env.CODEX_HOME, "skills"))).isDirectory())
})

test("Usage re-login replaces only matching credentials and cleans up after cancellation", async (t) => {
  const f = await fixture()
  t.after(() => fsp.rm(f.home, { recursive: true, force: true }))
  const paths = resolvePaths(f.env)
  const dir = path.join(paths.accounts, "work")
  await fsp.mkdir(dir, { recursive: true })
  const file = path.join(dir, "auth.json")
  const auth = (account_id, access_token) => ({ tokens: { account_id, access_token } })
  const old = auth("work", "expired")
  const other = auth("personal", "other")
  const fresh = auth("work", "fresh")
  const read = async file => JSON.parse(await fsp.readFile(file, "utf8"))
  const login = (value, code = 0) => reloginCodexAccount(paths, "work", (_, args, options) => {
    const child = new EventEmitter()
    const home = options.env.CODEX_HOME
    assert.notEqual(home, paths.codexHome)
    setImmediate(async () => {
      try {
        await fsp.writeFile(path.join(home, "auth.json"), JSON.stringify(value))
        child.emit("exit", code)
      } catch (error) { child.emit("error", error) }
    })
    return child
  })
  await fsp.writeFile(file, JSON.stringify(old))
  await fsp.writeFile(paths.auth, JSON.stringify(other))
  await assert.rejects(login(other), /same Codex account/)
  await assert.rejects(login(fresh, 1), /exited/)
  await assert.rejects(login(auth("work", "")), /same Codex account/)
  assert.deepEqual(await read(file), old)
  assert.equal(await login(fresh), false)
  assert.deepEqual(await read(file), fresh)
  assert.deepEqual(await read(paths.auth), other)
  await fsp.writeFile(paths.auth, JSON.stringify(fresh))
  const renewed = auth("work", "renewed")
  assert.equal(await login(renewed), true)
  assert.deepEqual(await read(paths.auth), renewed)
  assert.deepEqual(await read(file), renewed)
  assert.equal((await fsp.readdir(paths.codexHome)).some(n => n.startsWith(".relogin-")), false)
  assert.match(buildDashboard([{ name: "work", active: true }], 0), /re-login/)
})
