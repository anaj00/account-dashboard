import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { test } from "node:test"
import { currentChat, resumeSequence } from "../src/bring-back.js"

test("resume sequence is signed and never contains the token", () => {
  const token = "t".repeat(32)
  const sequence = resumeSequence(token, 42, { argv: ["codex", "resume"], cwd: "C:\\a" }, 5000)
  const [, body, mac] = /^\x1b\]7577;(.*):mac=([0-9a-f]{64})\x1b\\$/.exec(sequence)
  assert.equal(body, "pid=42:time=5:argv=Y29kZXg=,cmVzdW1l:cwd=QzpcYQ==")
  assert.equal(mac, createHash("sha256").update(`${body}:${token}`).digest("hex"))
  assert.ok(!sequence.includes(token))
  assert.match(resumeSequence(token, 42), /^\x1b\]7577;pid=42:time=\d+:clear=1:mac=/)
})

test("the current chat is this process's latest one started by a person", async (t) => {
  const sqlite = await import("node:sqlite").catch(() => null)
  if (!sqlite) return t.skip("needs node:sqlite")
  const home = await mkdtemp(path.join(os.tmpdir(), "bring-back-"))
  t.after(() => rm(home, { recursive: true, force: true }))
  const when = new Date(2026, 11, 29, 12), stamp = when.getTime().toString(16).padStart(12, "0")
  const id = (n) => `${stamp.slice(0, 8)}-${stamp.slice(8)}-7000-8000-00000000000${n}`
  const dir = path.join(home, "sessions", "2026", "12", "29")
  await mkdir(dir, { recursive: true })
  for (const [n, source] of [[1, "user"], [2, "user"], [3, "guardian_review"], [4, "user"]]) {
    await writeFile(path.join(dir, `rollout-x-${id(n)}.jsonl`),
      JSON.stringify({ payload: { id: id(n), thread_source: source, cwd: home } }) + "\n{}\n")
  }
  const db = new sqlite.DatabaseSync(path.join(home, "logs_2.sqlite"))
  db.exec("create table logs (id integer primary key, ts integer, process_uuid text, thread_id text)")
  const add = db.prepare("insert into logs (ts, process_uuid, thread_id) values (?, ?, ?)")
  add.run(1, "pid:7:old", id(4)) // an earlier process with the same number
  for (const [pid, n] of [[7, 1], [7, 2], [7, 3], [70, 4]]) add.run(100, `pid:${pid}:u`, id(n))
  db.close()
  assert.deepEqual(await currentChat(home, 7, 50000), { id: id(2), cwd: home })
  assert.equal(await currentChat(home, 8, 50000), null)
})
