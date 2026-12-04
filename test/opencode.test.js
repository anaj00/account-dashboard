import assert from "node:assert/strict"
import fsp from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { cliCommand } from "../src/commands.js"
import { loadOpenCodeRows, saveOpenCodeCurrent, switchOpenCode } from "../src/cli.js"
import { legacyOpenCodeValue, listOpenCodeCredentials, openCodeApi } from "../src/opencode.js"

async function fixture(t) {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "opencode-account-test-"))
  t.after(() => fsp.rm(root, { recursive: true, force: true }))
  const paths = { accounts: path.join(root, "accounts"), auth: path.join(root, "auth.json") }
  await fsp.mkdir(paths.accounts)
  await fsp.writeFile(paths.auth, '{"openai":{"access":"stale-file"}}')
  return paths
}

const entry = (id, active = false) => ({ id, integrationID: "openai", label: id, active, value: { type: "oauth", methodID: "chatgpt-browser", access: `access-${id}`, refresh: `refresh-${id}`, expires: 123, metadata: { accountID: id } } })
const profile = (paths, name = "work") => path.join(paths.accounts, `${name}.json`)

test("OpenCode saves a V2 credential reference, not the old auth file or secrets", async (t) => {
  const paths = await fixture(t)
  const api = async () => ({ data: [entry("old"), entry("current", true)] })
  await saveOpenCodeCurrent(paths, "work", api)
  assert.deepEqual(JSON.parse(await fsp.readFile(profile(paths), "utf8")), { credentialID: "current" })
  if (process.platform !== "win32") assert.equal((await fsp.stat(profile(paths))).mode & 0o777, 0o600)
  await assert.rejects(saveOpenCodeCurrent(paths, "work", api), /already exists/)
  await assert.rejects(saveOpenCodeCurrent(paths, "../escape", api), /Account name/)
  await assert.rejects(saveOpenCodeCurrent(paths, "empty", async () => ({ data: [] })), /No active OpenAI/)
})

test("OpenCode switches through the service and reads active state from it", async (t) => {
  const paths = await fixture(t)
  await fsp.writeFile(profile(paths), JSON.stringify({ credentialID: "work/id" }))
  const credentials = [entry("old", true), entry("work/id")]
  const calls = []
  const api = async (method, route) => {
    calls.push([method, route])
    if (method === "get") return { data: credentials }
    assert.equal(route, "/api/credential/work%2Fid/activate")
    credentials[0].active = false; credentials[1].active = true
    return null // V2 activation responds with 204, not JSON.
  }
  assert.equal((await loadOpenCodeRows(paths, api))[0].active, false)
  await switchOpenCode(paths, "work", api)
  assert.equal((await loadOpenCodeRows(paths, api))[0].active, true)
  assert.equal(calls.filter(([method]) => method === "post").length, 1)
  assert.equal(await fsp.readFile(paths.auth, "utf8"), '{"openai":{"access":"stale-file"}}')
})

test("legacy OpenCode profile reuses a matching credential despite refreshed tokens", async (t) => {
  const paths = await fixture(t)
  const saved = { type: "oauth", accountId: "work", refresh: "old-refresh", access: "old-access", expires: 1 }
  await fsp.writeFile(profile(paths), JSON.stringify(saved))
  const calls = []
  const api = async (method, route) => {
    calls.push([method, route])
    return method === "get" ? { data: [entry("work", true)] } : null
  }
  assert.equal((await loadOpenCodeRows(paths, api))[0].active, true)
  await switchOpenCode(paths, "work", api)
  assert.deepEqual(calls.at(-1), ["post", "/api/credential/work/activate"])
  assert.deepEqual(JSON.parse(await fsp.readFile(profile(paths), "utf8")), { ...saved, credentialID: "work" })
})

test("legacy OpenCode profile is imported once before activation", async (t) => {
  const paths = await fixture(t)
  const saved = { type: "oauth", accountId: "work", refresh: "refresh", access: "access", expires: 123 }
  await fsp.writeFile(profile(paths), JSON.stringify(saved))
  const calls = []
  let imported = false
  const api = async (method, route, body) => {
    calls.push([method, route, body])
    if (method === "get") return { data: imported ? [entry("work")] : [] }
    if (route === "/api/credential") { imported = true; return { data: entry("work") } }
    return null
  }
  await switchOpenCode(paths, "work", api)
  assert.deepEqual(calls[1], ["post", "/api/credential", {
    integrationID: "openai", label: "work", activate: false,
    value: { type: "oauth", methodID: "chatgpt-browser", refresh: "refresh", access: "access", expires: 123, metadata: { accountID: "work" } },
  }])
  await switchOpenCode(paths, "work", api)
  assert.equal(calls.filter(([, route]) => route === "/api/credential").filter(([method]) => method === "post").length, 1)
})

test("deleted credentials and service failures never fall back to auth.json", async (t) => {
  const paths = await fixture(t)
  await fsp.writeFile(profile(paths), JSON.stringify({ credentialID: "removed" }))
  await assert.rejects(switchOpenCode(paths, "work", async () => ({ data: [] })), /credential was removed/)
  const unavailable = async () => { throw new Error("service unavailable") }
  await assert.rejects(loadOpenCodeRows(paths, unavailable), /service unavailable/)
  await assert.rejects(switchOpenCode(paths, "work", unavailable), /service unavailable/)
  await assert.rejects(switchOpenCode(paths, "../escape", unavailable), /Account name/)
  assert.equal(await fsp.readFile(paths.auth, "utf8"), '{"openai":{"access":"stale-file"}}')
})

test("failed activation preserves the saved profile", async (t) => {
  const paths = await fixture(t)
  const saved = { type: "api", key: "test-key" }
  await fsp.writeFile(profile(paths), JSON.stringify(saved))
  const api = async (method, route) => {
    if (method === "get") return { data: [] }
    if (route === "/api/credential") return { data: entry("work") }
    throw new Error("activation failed")
  }
  await assert.rejects(switchOpenCode(paths, "work", api), /activation failed/)
  assert.deepEqual(JSON.parse(await fsp.readFile(profile(paths), "utf8")), saved)
})

test("OpenCode credential adapter filters integrations and rejects malformed responses", async () => {
  assert.deepEqual(await listOpenCodeCredentials(async () => ({ data: [entry("work"), { integrationID: "other" }] })), [entry("work")])
  await assert.rejects(listOpenCodeCredentials(async () => ({})), /invalid credential list/)
  assert.deepEqual(legacyOpenCodeValue({ type: "api", key: "test-key" }), { type: "key", key: "test-key" })
  assert.throws(() => legacyOpenCodeValue({ type: "oauth", access: "incomplete" }), /Unsupported saved/)
})

test("OpenCode API runner handles empty success and hides secret output on errors", async () => {
  const execute = (command, args, options, callback) => {
    const launcher = cliCommand("opencode")
    assert.equal(command, launcher.command)
    assert.deepEqual(args, [...launcher.args, "api", "post", "/api/credential/work/activate"])
    assert.equal(options.timeout, 30000)
    callback(null, "")
  }
  assert.equal(await openCodeApi("post", "/api/credential/work/activate", undefined, execute), null)
  await assert.rejects(openCodeApi("get", "/api/credential", undefined, (_cmd, _args, _opts, callback) => {
    callback(new Error("secret-from-subprocess"), "secret-response")
  }), (error) => {
    assert.match(error.message, /credential request failed/)
    assert(!error.message.includes("secret"))
    return true
  })
  await assert.rejects(openCodeApi("get", "/api/credential", undefined, (_cmd, _args, _opts, callback) => {
    callback(null, "invalid-secret-response")
  }), /invalid API response/)
})
