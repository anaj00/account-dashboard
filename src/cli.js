import { blockers, inspectTabs, switchTabs, tabName } from "./batch.js"
import crypto from "node:crypto"
import { spawn } from "node:child_process"
import fs from "node:fs"
import fsp from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import process from "node:process"
import readline from "node:readline"
import { cliCommand } from "./commands.js"
import { listSessions, resumeSavedSession, resumeSession, sessionFolder, sessionLabel } from "./sessions.js"
import { legacyOpenCodeValue, listOpenCodeCredentials, openCodeApi } from "./opencode.js"

const NAME = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/
const CODEX_OAUTH_TOKEN_URL = "https://auth.openai.com/oauth/token"
const CODEX_OAUTH_CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann"
const TOKEN_REFRESH_WINDOW_MS = 5 * 60 * 1000

export function resolvePaths(env = process.env, home = os.homedir()) {
  const codexHome = env.CODEX_HOME || path.join(home, ".codex")
  const managerHome = env.CODEX_ACCOUNT_HOME || path.join(home, ".codex-account")
  return { codexHome, auth: path.join(codexHome, "auth.json"), sessions: path.join(codexHome, "sessions"), managerHome, accounts: path.join(managerHome, "accounts") }
}

function resolveOpenCodePaths(env = process.env, home = os.homedir()) {
  const dataHome = env.XDG_DATA_HOME || path.join(home, ".local", "share")
  return {
    accounts: env.OPENCODE_ACCOUNT_HOME || path.join(dataHome, "opencode", "accounts"),
  }
}

async function privateDir(dir) {
  await fsp.mkdir(dir, { recursive: true, mode: 0o700 })
  const stat = await fsp.lstat(dir)
  if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error(`${dir} must be a regular directory`)
  await fsp.chmod(dir, 0o700).catch(() => {})
}

async function readJson(file, fallback) {
  try {
    const stat = await fsp.lstat(file)
    if (stat.isSymbolicLink() || !stat.isFile()) throw new Error(`${file} must be a regular file`)
    return JSON.parse(await fsp.readFile(file, "utf8"))
  } catch (error) {
    if (error.code === "ENOENT" && fallback !== undefined) return fallback
    if (error instanceof SyntaxError) throw new Error(`Invalid JSON in ${file}`)
    throw error
  }
}

async function atomicJson(file, value) {
  await privateDir(path.dirname(file))
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.${Date.now()}.tmp`)
  await fsp.writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`, { flag: "wx", mode: 0o600 })
  await fsp.chmod(tmp, 0o600).catch(() => {})
  try { await fsp.rename(tmp, file) }
  catch (error) { await fsp.rm(tmp, { force: true }).catch(() => {}); throw error }
  await fsp.chmod(file, 0o600).catch(() => {})
}

function accountDir(root, name) {
  if (!NAME.test(name || "")) throw new Error("Account name must use 1-64 letters, numbers, dots, dashes, or underscores")
  return path.join(root, name)
}

function validateAuth(value, source) {
  if (!value || typeof value !== "object" || Array.isArray(value) || !Object.keys(value).length) throw new Error(`Missing Codex credentials in ${source}`)
  return value
}

function fingerprint(value) {
  return crypto.createHash("sha256").update(JSON.stringify(value)).digest("hex")
}

function jwtClaims(token) {
  if (typeof token !== "string" || token.split(".").length !== 3) return null
  try { return JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString("utf8")) } catch { return null }
}

function stableIdentity(value) {
  const candidates = []
  function visit(item) {
    if (!item || typeof item !== "object") return
    for (const [key, child] of Object.entries(item)) {
      if (typeof child === "string") {
        const normalized = key.toLowerCase()
        if (["account_id", "accountid", "chatgpt_account_id", "email"].includes(normalized)) candidates.push(`${normalized}:${child}`)
        const claims = jwtClaims(child)
        if (claims) {
          for (const claim of ["chatgpt_account_id", "account_id", "email", "sub"]) if (typeof claims[claim] === "string") candidates.push(`${claim}:${claims[claim]}`)
        }
      } else visit(child)
    }
  }
  visit(value)
  return candidates.length ? fingerprint([...new Set(candidates)].sort()) : null
}

function findString(value, wanted) {
  if (!value || typeof value !== "object") return null
  for (const [key, child] of Object.entries(value)) {
    if (wanted.includes(key.toLowerCase()) && typeof child === "string") return child
    const nested = findString(child, wanted)
    if (nested) return nested
  }
  return null
}

function findClaim(value, wanted) {
  if (!value || typeof value !== "object") return null
  for (const child of Object.values(value)) {
    if (typeof child === "string") {
      const claims = jwtClaims(child)
      const match = claims ? findString(claims, wanted) : null
      if (match) return match
    } else {
      const nested = findClaim(child, wanted)
      if (nested) return nested
    }
  }
  return null
}

function findTokenRecord(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null
  if (Object.keys(value).some((key) => ["access_token", "accesstoken"].includes(key.toLowerCase()))) return value
  for (const child of Object.values(value)) {
    const nested = findTokenRecord(child)
    if (nested) return nested
  }
  return null
}

function credentialKey(record, aliases, fallback) {
  return Object.keys(record).find((key) => aliases.includes(key.toLowerCase())) || fallback
}

function authAccountId(auth) {
  return findString(auth, ["account_id", "accountid", "chatgpt_account_id"]) || findClaim(auth, ["account_id", "accountid", "chatgpt_account_id"])
}

async function refreshAccountTokens(auth, fetchImpl) {
  const tokens = findTokenRecord(auth)
  const refreshKey = tokens && credentialKey(tokens, ["refresh_token", "refreshtoken"], "refresh_token")
  const refreshToken = refreshKey ? tokens[refreshKey] : null
  if (typeof refreshToken !== "string" || !refreshToken) return false

  let response
  try {
    response = await fetchImpl(CODEX_OAUTH_TOKEN_URL, {
      method: "POST",
      headers: { Accept: "application/json", "Content-Type": "application/json" },
      body: JSON.stringify({ grant_type: "refresh_token", client_id: CODEX_OAUTH_CLIENT_ID, refresh_token: refreshToken }),
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
    })
  } catch {
    return false
  }
  if (!response.ok) return false

  let data
  try { data = await response.json() } catch { return false }
  if (!data || typeof data !== "object" || Array.isArray(data)) return false
  const accessToken = findString(data, ["access_token", "accesstoken"])
  if (!accessToken || !tokens) return false

  const previousAccountId = authAccountId(auth)
  const refreshedAccountId = authAccountId(data)
  if (previousAccountId && refreshedAccountId && previousAccountId !== refreshedAccountId) return false

  tokens[credentialKey(tokens, ["access_token", "accesstoken"], "access_token")] = accessToken
  const idToken = findString(data, ["id_token", "idtoken"])
  if (idToken) tokens[credentialKey(tokens, ["id_token", "idtoken"], "id_token")] = idToken
  const rotatedRefreshToken = findString(data, ["refresh_token", "refreshtoken"])
  if (rotatedRefreshToken) tokens[refreshKey] = rotatedRefreshToken
  auth.last_refresh = new Date().toISOString()
  return true
}

export async function fetchAccountLimits(auth, fetchImpl = globalThis.fetch, persistAuth = async () => {}) {
  let token = findString(auth, ["access_token", "accesstoken"])
  if (!token) throw new Error("No Codex OAuth access token; sign in to this profile's dedicated CODEX_HOME with 'codex-isolated login', then save the profile again")
  const tokenClaims = jwtClaims(token)
  const refreshToken = findString(auth, ["refresh_token", "refreshtoken"])
  let refreshAttempted = false
  if (refreshToken && Number.isFinite(tokenClaims?.exp) && tokenClaims.exp * 1000 <= Date.now() + TOKEN_REFRESH_WINDOW_MS) {
    refreshAttempted = true
    if (await refreshAccountTokens(auth, fetchImpl)) {
      await persistAuth(auth)
      token = findString(auth, ["access_token", "accesstoken"])
    }
  }

  const requestUsage = () => {
    const headers = { Authorization: `Bearer ${token}`, Accept: "application/json", "User-Agent": "codex-account-switcher-local/0.1" }
    const accountId = authAccountId(auth)
    if (accountId) headers["ChatGPT-Account-Id"] = accountId
    return fetchImpl("https://chatgpt.com/backend-api/wham/usage", {
      method: "GET", headers, redirect: "error", signal: AbortSignal.timeout(15_000),
    })
  }

  let response = await requestUsage()
  if (!response.ok && (response.status === 401 || response.status === 403) && !refreshAttempted && refreshToken) {
    refreshAttempted = true
    if (await refreshAccountTokens(auth, fetchImpl)) {
      await persistAuth(auth)
      token = findString(auth, ["access_token", "accesstoken"])
      response = await requestUsage()
    }
  }
  if (!response.ok) {
    if (response.status === 401 || response.status === 403) throw new Error(`Codex login expired or unauthorized (${response.status}); press L in Usage or sign in to this profile's dedicated CODEX_HOME with 'codex-isolated login' (do not log out of other profiles), then save it again with 'codex-account save <name> --force'`)
    throw new Error(`Codex usage service returned HTTP ${response.status}`)
  }
  const data = await response.json()
  if (!data || typeof data !== "object") throw new Error("Codex usage service returned an invalid response")
  return { observedAt: Date.now(), limits: data }
}

function sameAccount(a, b) {
  const left = stableIdentity(a); const right = stableIdentity(b)
  return left && right ? left === right : fingerprint(a) === fingerprint(b)
}

async function jsonlFiles(root) {
  const found = []
  async function walk(dir) {
    let entries
    try { entries = await fsp.readdir(dir, { withFileTypes: true }) } catch (error) { if (error.code === "ENOENT") return; throw error }
    for (const entry of entries) {
      const file = path.join(dir, entry.name)
      if (entry.isDirectory()) await walk(file)
      else if (entry.isFile() && entry.name.endsWith(".jsonl")) found.push({ file, mtime: (await fsp.stat(file)).mtimeMs })
    }
  }
  await walk(root)
  return found.sort((a, b) => b.mtime - a.mtime).slice(0, 50)
}

function findRateLimits(value) {
  if (!value || typeof value !== "object") return null
  if (Object.hasOwn(value, "rate_limits") && value.rate_limits && typeof value.rate_limits === "object") return value.rate_limits
  for (const child of Object.values(value)) {
    const result = findRateLimits(child)
    if (result) return result
  }
  return null
}

export async function latestLocalLimits(sessions) {
  const files = await jsonlFiles(sessions)
  let latest = null
  for (const { file, mtime } of files) {
    const input = fs.createReadStream(file, { encoding: "utf8" })
    const lines = readline.createInterface({ input, crlfDelay: Infinity })
    for await (const line of lines) {
      try {
        const record = JSON.parse(line)
        const limits = findRateLimits(record)
        if (limits) {
          const stamp = Date.parse(record.timestamp || record.time || "")
          const observedAt = Number.isFinite(stamp) ? stamp : mtime
          if (!latest || observedAt >= latest.observedAt) latest = { observedAt, limits }
        }
      } catch {}
    }
  }
  return latest
}

function usagePercent(window) {
  const used = window?.used_percent ?? window?.usedPercent ?? window?.utilization
  if (typeof used !== "number" || !Number.isFinite(used)) return null
  const normalized = used <= 1 && window?.utilization === used ? used * 100 : used
  return Math.max(0, Math.min(100, normalized))
}

function bar(used, width = 24) {
  if (used === null) return `[${"?".repeat(width)}]`
  const filled = Math.round((used / 100) * width)
  return `[${"\u2588".repeat(filled)}${"\u2591".repeat(width - filled)}]`
}

function windowLabel(fallback, window) {
  const minutes = window?.window_minutes ?? window?.windowMinutes ?? (typeof window?.limit_window_seconds === "number" ? window.limit_window_seconds / 60 : undefined)
  if (minutes === 300) return "5-hour"
  if (minutes === 10080) return "Weekly"
  if (typeof minutes === "number") {
    if (minutes % 10080 === 0) return `${minutes / 10080}-week`
    if (minutes % 1440 === 0) return `${minutes / 1440}-day`
    if (minutes % 60 === 0) return `${minutes / 60}-hour`
  }
  return fallback
}

function reset(window) {
  const raw = window?.reset_at ?? window?.resets_at ?? window?.resetAt
  if (raw === undefined || raw === null) return ""
  const date = new Date(typeof raw === "number" && raw < 1e12 ? raw * 1000 : raw)
  return Number.isNaN(date.valueOf()) ? "" : `, resets ${date.toLocaleString()}`
}

function resetCountdown(window) {
  const raw = window?.reset_at ?? window?.resets_at ?? window?.resetAt
  if (raw === undefined || raw === null) return ""
  const target = new Date(typeof raw === "number" && raw < 1e12 ? raw * 1000 : raw)
  if (Number.isNaN(target.valueOf())) return ""
  const remaining = Math.max(0, target.valueOf() - Date.now())
  if (remaining === 0) return "reset due now"
  const totalMinutes = Math.ceil(remaining / 60000)
  const days = Math.floor(totalMinutes / 1440)
  const hours = Math.floor((totalMinutes % 1440) / 60)
  const minutes = totalMinutes % 60
  if (days) return `resets in ${days}d${hours ? ` ${hours}h` : ""}`
  if (hours) return `resets in ${hours}h${minutes ? ` ${minutes}m` : ""}`
  return `resets in ${minutes}m`
}

function resetCredits(snapshot) {
  const credits = snapshot?.limits?.rate_limit_reset_credits ?? snapshot?.limits?.rate_limit?.rate_limit_reset_credits
  if (!credits || typeof credits !== "object") return null
  const total = credits.available_count
  const applicable = credits.applicable_available_count
  if (!Number.isFinite(total) && !Number.isFinite(applicable)) return null
  return { total, applicable }
}

export function formatLimits(snapshot) {
  if (!snapshot) return ["Limits unavailable: Codex has not recorded a usable local snapshot yet."]
  const age = Math.max(0, Date.now() - snapshot.observedAt)
  const mins = Math.floor(age / 60000)
  const lines = [`Recorded ${new Date(snapshot.observedAt).toLocaleString()} (${mins < 1 ? "less than a minute" : `${mins} minute(s)`} ago)`]
  const source = snapshot.limits?.rate_limit ?? snapshot.limits
  const windows = []
  const primary = source.primary_window ?? source.primary
  const secondary = source.secondary_window ?? source.secondary
  if (primary) windows.push([windowLabel("Primary", primary), primary])
  if (secondary) windows.push([windowLabel("Secondary", secondary), secondary])
  const additional = snapshot.limits?.additional_rate_limits ?? source.additional_rate_limits
  if (Array.isArray(additional)) {
    for (const item of additional) {
      const name = item.display_name || item.name || item.limit_name || "Additional"
      if (item.primary) windows.push([`${name} ${windowLabel("primary", item.primary)}`, item.primary])
      if (item.secondary) windows.push([`${name} ${windowLabel("secondary", item.secondary)}`, item.secondary])
      if (!item.primary && !item.secondary) windows.push([name, item])
    }
  }
  if (!windows.length) windows.push(["Usage", source])
  for (const [label, window] of windows) {
    const used = usagePercent(window)
    const detail = used === null ? "usage unknown" : `${Math.round(100 - used)}% left \u00b7 ${Math.round(used)}% used`
    lines.push(`${label.padEnd(12)} ${bar(used)} ${detail}${reset(window)}`)
  }
  const credits = resetCredits(snapshot)
  if (credits) {
    const total = Number.isFinite(credits.total) ? `${credits.total} banked` : "banked count unavailable"
    const applicable = Number.isFinite(credits.applicable) ? `${credits.applicable} usable now` : "usable count unavailable"
    lines.push(`Reset credits ${total} · ${applicable}`)
  }
  return lines
}

function ansi(code, text) { return `\x1b[${code}m${text}\x1b[0m` }
export function quotaBlockReason(snapshot) {
  const limits = snapshot?.limits?.rate_limit ?? snapshot?.limits
  const primary = limits?.primary_window ?? limits?.primary
  if (!primary) return "usage unavailable"
  // Additional model-specific windows are informational for a profile switch.
  for (const [label, window] of accountWindows(limits)) {
    const used = usagePercent(window)
    if (used === null) return label + " usage unknown"
    if (used >= 100) return label + " quota exhausted"
  }
  if (limits.limit_reached) return "Codex reports the account limit reached"
  if (limits.allowed === false) return "Codex reports usage is not allowed"
  return null
}

function accountWindows(source) {
  const result = []
  const primary = source.primary_window ?? source.primary
  const secondary = source.secondary_window ?? source.secondary
  if (primary) result.push([windowLabel("Primary", primary), primary])
  if (secondary) result.push([windowLabel("Secondary", secondary), secondary])
  return result
}

function quotaWindows(snapshot) {
  if (!snapshot) return []
  const source = snapshot.limits?.rate_limit ?? snapshot.limits
  const result = accountWindows(source)
  const additional = snapshot.limits?.additional_rate_limits ?? source.additional_rate_limits
  if (Array.isArray(additional)) {
    for (const item of additional) {
      const name = item.display_name || item.name || item.limit_name || "Additional"
      if (item.primary) result.push([`${name} ${windowLabel("primary", item.primary)}`, item.primary])
      if (item.secondary) result.push([`${name} ${windowLabel("secondary", item.secondary)}`, item.secondary])
      if (!item.primary && !item.secondary) result.push([name, item])
    }
  }
  return result
}

function viewWidth(terminalWidth) {
  return Math.max(1, Math.min(112, terminalWidth - 1))
}

function clip(text, width) {
  const characters = Array.from(String(text).replace(/[\p{Cc}\p{Cf}]/gu, " "))
  if (characters.length <= width) return characters.join("")
  return width > 0 ? `${characters.slice(0, width - 1).join("")}…` : ""
}

// Messages can name tabs that need attention, so wrap them before cutting anything.
function wrap(text, width, limit) {
  const lines = [""]
  for (const word of String(text).split(" ")) {
    const line = lines.at(-1)
    if (!line) lines[lines.length - 1] = word
    else if (Array.from(line + word).length + 1 <= width || lines.length === limit) lines[lines.length - 1] += " " + word
    else lines.push(word)
  }
  return lines.map((line) => clip(line, width))
}

// Use the terminal palette for state colors and the Herdr pink for focus.
const accent = "38;2;220;140;195"
const info = "94"
const success = "32"
const warning = "33"
const failure = "31"
const selectedRow = "1;7"

const tabLabels = { sessions: "Sessions", codex: "Usage", opencode: "OpenCode" }

const tabs = Object.keys(tabLabels)

function dashboardHeader(tab, width, status) {
  const title = "Account Dashboard"
  const available = width - title.length - 2
  const identity = status.length <= available ? `  ${ansi("1", status)}` : ""
  const navigation = tabs.map((id, index) => {
    const label = ` ${index + 1} ${tabLabels[id]} `
    return id === tab ? ansi(`1;${accent}`, label) : label
  })
  return [
    ansi(`1;${accent}`, clip(title, width)) + identity,
    width >= 36 ? navigation.join(" ") : navigation[tabs.indexOf(tab)],
    ...(identity ? [] : [ansi("1", clip(status, width))]),
    ansi("2", "─".repeat(width)),
  ]
}

function dashboardFooter(width, actions, message) {
  const available = Math.max(1, width - 2)
  const lines = [ansi("2", "─".repeat(width))]
  if (message) {
    const tone = message.startsWith("Error:") ? failure : message.startsWith("Delete saved") ? warning : info
    for (const part of wrap(message, available, 3)) lines.push(`  ${ansi(`1;${tone}`, part)}`)
  }
  let line = []
  let length = 0
  for (const [key, action] of actions) {
    const item = clip(`${key} ${action}`, available)
    const itemLength = Array.from(item).length
    if (line.length && length + itemLength + 2 > available) {
      lines.push(`  ${line.join("  ")}`)
      line = []
      length = 0
    }
    const keyLength = key.length
    line.push(ansi(`1;${info}`, item.slice(0, keyLength)) + item.slice(keyLength))
    length += itemLength + (line.length > 1 ? 2 : 0)
  }
  if (line.length) lines.push(`  ${line.join("  ")}`)
  return lines
}

function drawList(rows, selected, height, render) {
  const size = Math.max(1, height)
  const start = Math.max(0, Math.min(selected - Math.floor(size / 2), rows.length - size))
  return rows.slice(start, start + size).map((row, index) => render(row, start + index === selected))
}

function listRow(name, detail, selected, width, titleTone = "", detailTone = info) {
  const available = Math.max(1, width - 4)
  const suffix = detail && available >= 28 ? clip(detail, Math.floor(available * 0.42)) : ""
  const separator = suffix ? " · " : ""
  const title = clip(name, available - Array.from(suffix).length - separator.length)
  const marker = selected ? ansi(`1;${accent}`, "›") : " "
  if (selected) {
    const line = ` ${title}${separator}${suffix} `
    const padding = " ".repeat(Math.max(0, width - 1 - Array.from(line).length))
    return marker + ansi(selectedRow, line + padding)
  }
  const label = ansi(titleTone ? `1;${titleTone}` : "1", title)
  return `${marker} ${label}${separator}${suffix ? ansi(detailTone, suffix) : ""}`
}

function quotaColor(left) {
  return left <= 15 ? failure : left <= 50 ? warning : success
}

function quotaDetails(row, width) {
  if (row.error) {
    return [
      `  ${ansi(`1;${warning}`, "Usage unavailable")}`,
      `  ${clip(row.error, width - 2)}`,
    ]
  }
  const windows = quotaWindows(row.snapshot)
  const lines = []
  const longestLabel = Math.min(20, Math.max(0, ...windows.map(([label]) => label.length)))
  for (const [label, window] of windows) {
    const used = usagePercent(window)
    const left = used === null ? null : Math.round(100 - used)
    const remaining = left === null ? "Usage unknown" : `${left}% left`
    const countdown = resetCountdown(window)
    const inlineReset = countdown && width >= 62
    const meterWidth = left !== null && width >= 36 ? (width >= 55 ? 12 : 6) : 0
    const detailWidth = remaining.length + (inlineReset ? countdown.length + 3 : 0)
    const labelWidth = Math.min(longestLabel, width - 6 - detailWidth - (meterWidth ? meterWidth + 4 : 0))
    const title = clip(label, labelWidth).padEnd(Math.max(0, labelWidth))
    const meter = meterWidth ? `  ${ansi(quotaColor(left), bar(left, meterWidth))}` : ""
    const trailing = inlineReset ? ` · ${ansi(info, countdown)}` : ""
    const amount = ansi(left === null ? "1" : `1;${quotaColor(left)}`, remaining)
    if (width >= 28) lines.push(`    ${title}${meter}  ${amount}${trailing}`)
    else lines.push(`  ${clip(`${label} ${remaining}`, width - 2)}`)
    if (countdown && !inlineReset) lines.push(`    ${ansi(info, clip(countdown, width - 4))}`)
  }
  const credits = resetCredits(row.snapshot)
  if (credits) {
    const total = Number.isFinite(credits.total) ? `${credits.total} banked` : "banked count unavailable"
    const applicable = Number.isFinite(credits.applicable) ? `${credits.applicable} usable now` : "usable count unavailable"
    lines.push(`  ${ansi(info, clip(`Reset credits: ${total} · ${applicable}`, width - 2))}`)
  }
  if (!lines.length) lines.push(`  ${ansi("2", row.loading ? "Refreshing usage…" : "Usage unavailable")}`)
  return lines
}

function usageAccountAt(starts, offset) {
  const next = starts.findIndex((start) => start > offset)
  return next < 0 ? starts.length - 1 : next - 1
}

function accountDashboard(rows, selected, message, terminalWidth, provider, height, confirmingDelete, showHelp, scrollOffset) {
  const width = viewWidth(terminalWidth)
  const active = rows.find((row) => row.active)
  const status = active ? `Signed in as ${active.name}` : "No saved login active"
  const header = dashboardHeader(provider, width, status)
  const actions = [["↑↓", "select"], ["Enter", "switch"], ["?", "keys"], ["Q", "quit"]]
  if (provider === "codex" && rows.length) actions.splice(2, 0, ["B", "switch & resume"], ["L", "re-login"])
  if (showHelp) {
    actions.push(["Tab", "next tab"], ["O", "sign in"], ["A", "save login"])
    if (provider === "codex") actions.push(["R", "refresh"])
    actions.push(["D", "delete"])
  }
  let footer = dashboardFooter(width, confirmingDelete ? [["Y", "confirm deletion"], ["N / Esc", "cancel"]] : actions, message)
  if (!rows.length) {
    const empty = message === "Loading…" ? "" : "No saved accounts. Press O to sign in or A to save your login."
    return { screen: [...header, `  ${clip(empty, width - 2)}`, ...footer].join("\n") }
  }

  const nameOf = (row) => row.active ? `${row.name} · Active` : row.name
  if (provider === "opencode") {
    const body = drawList(rows, selected, height - header.length - footer.length, (row, highlighted) =>
      listRow(nameOf(row), "", highlighted, width, row.active ? success : ""),
    )
    return { screen: [...header, ...body, ...footer].join("\n") }
  }

  const starts = []
  const lines = []
  for (const [index, row] of rows.entries()) {
    if (index) lines.push("")
    starts.push(lines.length)
    lines.push(listRow(nameOf(row), "", index === selected, width, row.active ? success : ""), ...quotaDetails(row, width))
  }

  let pageSize = Math.max(1, height - header.length - footer.length)
  if (lines.length > pageSize && !confirmingDelete) {
    footer = dashboardFooter(width, [["PgUp/Dn", "scroll"], ...actions], message)
    pageSize = Math.max(1, height - header.length - footer.length)
  }
  const hasOverflow = lines.length > pageSize
  // Reserve space for the account heading if a page starts inside its quota details.
  const visibleLines = hasOverflow ? Math.max(1, pageSize - 1) : pageSize
  const maxOffset = Math.max(0, lines.length - visibleLines)
  const selectedStart = starts[selected] ?? 0
  const offset = Math.max(0, Math.min(maxOffset, scrollOffset ?? (selectedStart < visibleLines ? 0 : selectedStart)))
  const body = lines.slice(offset, offset + visibleLines)
  const firstAccount = usageAccountAt(starts, offset)
  if (starts[firstAccount] < offset && pageSize > visibleLines) {
    body.unshift(listRow(nameOf(rows[firstAccount]), "continued", selected === firstAccount, width, rows[firstAccount].active ? success : ""))
  }
  return {
    screen: [...header, ...body, ...footer].join("\n"),
    viewport: { starts, offset, visibleLines, maxOffset },
  }
}

export function buildDashboard(rows, selected = 0, message = "", terminalWidth = 80, provider = "codex", height = 24, confirmingDelete = false, showHelp = false, scrollOffset = null) {
  return accountDashboard(rows, selected, message, terminalWidth, provider, height, confirmingDelete, showHelp, scrollOffset).screen
}

function sessionQuotaLines(usage, width, compact) {
  if (!usage) return []
  const title = ansi("1", compact ? "Usage" : "Active usage")
  const windows = quotaWindows(usage.snapshot).slice(0, 2)
  const status = usage.loading ? "Checking…" : usage.noLogin ? "No saved login" : "Unavailable"
  if (!windows.length) {
    const statusText = ansi(usage.loading ? info : warning, clip(status, width - (compact ? 7 : 0)))
    return compact ? [`${title}  ${statusText}`] : [title, statusText]
  }
  if (compact) {
    const summary = windows.map(([label, window]) => {
      const used = usagePercent(window)
      return used === null ? `${label} unknown` : `${label} ${Math.round(100 - used)}% left`
    }).join(" · ")
    return [`${title}  ${clip(summary, width - 7)}`]
  }
  return [title, ...windows.flatMap(([label, window]) => {
    const used = usagePercent(window)
    const left = used === null ? null : Math.round(100 - used)
    const value = left === null ? "Unknown" : `${left}% left`
    const caption = `${clip(label, width - value.length - 2)}  ${ansi(left === null ? "1" : `1;${quotaColor(left)}`, value)}`
    if (left === null) return [caption]
    const meter = ansi(quotaColor(left), bar(left, 9))
    const countdown = resetCountdown(window)
    return [caption, countdown ? `${meter}  ${ansi(info, clip(countdown, width - 13))}` : meter]
  })]
}

function joinSessionColumns(list, usage, listWidth) {
  return Array.from({ length: Math.max(list.length, usage.length) }, (_, index) => {
    const line = list[index] ?? ""
    const visible = line.replace(/\x1b\[[0-9;]*m/g, "")
    const gap = " ".repeat(Math.max(0, listWidth - Array.from(visible).length))
    return `${line}${gap} ${ansi("2", "│")} ${usage[index] ?? ""}`.trimEnd()
  })
}

export function buildSessionDashboard(rows, selected, message, search, terminalWidth, height, activeName, showHelp = false, usage = null) {
  const width = viewWidth(terminalWidth)
  const count = `${rows.length} ${rows.length === 1 ? "session" : "sessions"}`
  const status = activeName ? `Resume as ${activeName}` : "Resume with current Codex login"
  const header = dashboardHeader("sessions", width, status)
  const row = rows[selected]
  const actions = [
    ["↑↓", "select"], ["Enter", row?.archived ? "restore & resume" : "resume"],
    ["S", "search"], ["?", "keys"], ["Q", "quit"],
  ]
  if (showHelp) actions.push(["Tab", "next tab"], ["R", "refresh"])
  const footer = dashboardFooter(width, actions, message)
  const sideWidth = usage && width >= 76 ? 29 : 0
  const listWidth = sideWidth ? width - sideWidth - 3 : width
  const quota = sessionQuotaLines(usage, sideWidth || width - 2, !sideWidth)
  const summary = search ? `${count} · Search “${search}”` : count
  const body = [`  ${clip(summary, listWidth - 2)}`]
  const bodyHeight = height - header.length - footer.length
  if (row && bodyHeight >= 3) body.push("")
  const showFooterQuota = !sideWidth && quota.length && bodyHeight > body.length + 1
  const showFolder = row && bodyHeight >= body.length + (showFooterQuota ? 4 : 3)
  const listHeight = bodyHeight - body.length - (showFolder ? 2 : 0) - (showFooterQuota ? 1 : 0)
  body.push(...drawList(rows, selected, listHeight, (session, highlighted) => {
    const folder = path.basename(sessionFolder(session)) || sessionFolder(session)
    const title = session.archived ? `[Archived] ${sessionLabel(session)}` : sessionLabel(session)
    return listRow(title, folder, highlighted, listWidth, session.archived ? warning : "")
  }))
  if (showFolder) body.push("", `  ${ansi(`1;${info}`, "Folder")} ${clip(sessionFolder(row), listWidth - 9)}`)
  else if (!row && message !== "Loading…") body.push(`  ${clip(search ? "No matching sessions." : "No saved sessions.", listWidth - 2)}`)
  if (showFooterQuota) body.push(`  ${quota[0]}`)
  const content = sideWidth ? joinSessionColumns(body, quota.slice(0, Math.max(1, bodyHeight)), listWidth) : body
  return [...header, ...content, ...footer].join("\n")
}

export function buildSwitchDashboard({ tabs: rows, index, name, review, running }, message, terminalWidth, height) {
  const width = viewWidth(terminalWidth)
  const header = dashboardHeader("codex", width, `Switch to ${name}`)
  const chosen = rows.filter((row) => row.selected).length
  const actions = running ? [] : review
    ? [["Y", `switch and reopen ${chosen}`], ["Esc", "back"]]
    : [["↑↓", "select"], ["Space", "check"], ["A", "all"], ["R", "refresh"], ["Enter", "review"], ["Esc", "cancel"]]
  const footer = dashboardFooter(width, actions, message)
  const waiting = rows.filter((row) => row.problem).length
  const closing = rows.length - chosen
  const [tone, summary] = running ? [info, "Switching. Leave these tabs alone."]
    : waiting ? [warning, `${waiting} of ${rows.length} tabs not ready. Nothing has been closed.`]
      : rows.some(row => row.manualExit) ? [warning, "After Y, check marked tabs for work before typing /exit."]
      : rows.some((row) => row.manual) ? [warning, "After Y, click into the tabs marked “click after Y”."]
        : [info, `Reopens ${chosen} ${chosen === 1 ? "chat" : "chats"} on ${name}.${closing ? ` ${closing} will close and stay closed.` : " Save drafts first."}`]
  const current = rows[index]
  const detail = current?.problem ? [ansi(`1;${warning}`, "Why"), current.problem, 4]
    : current?.checkInput ? [ansi(`1;${warning}`, "Why"), "Check the input and save any draft before exiting.", 4]
    : current?.manualExit ? [ansi(`1;${warning}`, "Why"), "Extra session has no saved record. Check for work first.", 4]
    : current?.cwd ? [ansi(`1;${info}`, "Folder"), current.cwd, 7] : null
  const space = height - header.length - footer.length
  const roomy = space >= rows.length + 4
  const showDetail = detail && space >= 4
  const body = [`  ${ansi(`1;${tone}`, clip(summary, width - 2))}`]
  if (roomy) body.push("")
  body.push(...drawList(rows, index, space - body.length - (showDetail ? 1 : 0) - (roomy ? 1 : 0), (row, highlighted) => {
    const box = row.id ? row.selected ? "[x] " : "[ ] " : "    "
    const folder = row.cwd ? path.basename(row.cwd) || row.cwd : ""
    const [state, stateTone] = row.problem ? ["not ready", warning] : row.manualExit ? ["/exit after Y", warning] : row.manual ? ["click after Y", warning] : ["ready", success]
    // Emoji take two columns, so leave room for them in the highlighted row.
    const wide = (row.name?.match(/\p{Emoji_Presentation}/gu) ?? []).length
    return listRow(`${box}${row.name || row.tab + (folder ? `  ${folder}` : "")}`, state, highlighted, width - wide, "", stateTone)
  }))
  if (roomy && showDetail) body.push("")
  if (showDetail) body.push(`  ${detail[0]} ${clip(detail[1], width - 2 - detail[2])}`)
  return [...header, ...body, ...footer].join("\n")
}

async function promptLine(question, stdin, stdout) {
  if (stdin.isTTY) stdin.setRawMode(false)
  stdout.write(`\x1b[?25h\n${question}`)
  const reader = readline.createInterface({ input: stdin, output: stdout })
  const answer = await new Promise((resolve) => reader.question("", resolve))
  reader.close()
  if (stdin.isTTY) stdin.setRawMode(true)
  // Closing readline pauses its input; hand it back to the dashboard's key handler.
  stdin.resume()
  stdout.write("\x1b[?25l")
  return answer.trim()
}

async function signInCodex(codexHome, name, spawnImpl) {
  const { command, args } = cliCommand("codex")
  await new Promise((resolve, reject) => {
    const child = spawnImpl(command, [...args, "-c", 'cli_auth_credentials_store="file"', "login"], {
      stdio: "inherit", env: { ...process.env, CODEX_HOME: codexHome },
    })
    child.once("error", (error) => reject(error.code === "ENOENT" ? new Error("Codex is not installed or is not on PATH") : error))
    child.once("exit", (code, signal) => code === 0 ? resolve() : reject(new Error(`Codex login ${signal ? `interrupted (${signal})` : `exited with code ${code}`}`)))
  })
  return validateAuth(await readJson(path.join(codexHome, "auth.json")), `Codex login '${name}'`)
}

export async function reloginCodexAccount(paths, name, spawnImpl = spawn) {
  const file = path.join(accountDir(paths.accounts, name), "auth.json")
  const saved = validateAuth(await readJson(file), file)
  // Never let a cancelled login reuse an old auth.json.
  await privateDir(paths.codexHome)
  const staging = await fsp.mkdtemp(path.join(paths.codexHome, ".relogin-"))
  let fresh
  try {
    fresh = await signInCodex(staging, name, spawnImpl)
  } finally {
    await fsp.rm(staging, { recursive: true, force: true })
  }
  if (typeof fresh.tokens?.access_token !== "string" || !fresh.tokens.access_token.trim() ||
      !stableIdentity(saved) || !sameAccount(saved, fresh)) {
    throw new Error("Could not verify the same Codex account. Saved login unchanged.")
  }
  if (fingerprint(await readJson(file)) !== fingerprint(saved)) {
    throw new Error("Profile changed during login. Refresh and retry.")
  }
  const active = await readJson(paths.auth, null)
  const isActive = active && sameAccount(saved, active)
  await atomicJson(file, fresh)
  if (isActive) {
    try { await atomicJson(paths.auth, fresh) }
    catch (error) { await atomicJson(file, saved); throw error }
  }
  return Boolean(isActive)
}

export async function loginCodexAccount(paths, name, spawnImpl = spawn) {
  const dir = accountDir(paths.accounts, name)
  const file = path.join(dir, "auth.json")
  try { await fsp.lstat(file); throw new Error(`Account '${name}' already exists`) }
  catch (error) { if (error.code !== "ENOENT") throw error }
  const codexHome = path.join(paths.codexHome, name)
  await privateDir(codexHome)
  const auth = await signInCodex(codexHome, name, spawnImpl)
  await atomicJson(file, auth)
  await switchCodex(paths, name)
}

async function withLoginTerminal(stdin, stdout, login) {
  stdin.setRawMode(false)
  stdin.pause()
  stdout.write("\x1b[?25h\x1b[?1049l")
  try {
    return await login()
  } finally {
    stdout.write("\x1b[?1049h\x1b[?25l")
    stdin.setRawMode(true)
    stdin.resume()
  }
}

async function runOpenCodeLogin(stdin, stdout) {
  await withLoginTerminal(stdin, stdout, () => new Promise((resolve, reject) => {
    const { command, args } = cliCommand("opencode")
    const child = spawn(command, [...args, "auth", "login"], { stdio: "inherit" })
    child.once("error", (error) => reject(error.code === "ENOENT" ? new Error("OpenCode is not installed or is not on PATH") : error))
    child.once("exit", (code) => code === 0 ? resolve() : reject(new Error(`OpenCode login exited with code ${code}`)))
  }))
}

export async function runTui(paths, fetchImpl = globalThis.fetch, stdin = process.stdin, stdout = process.stdout, initialTab = "sessions", discover = inspectTabs) {
  if (!stdin.isTTY || !stdout.isTTY) throw new Error("The terminal UI requires an interactive terminal")
  readline.emitKeypressEvents(stdin)
  stdin.setRawMode(true)
  stdin.resume()
  stdout.write("\x1b[?1049h\x1b[?25l")
  const openCodePaths = resolveOpenCodePaths(process.env, os.homedir())
  let selected = 0; let rows = []; let message = ""; let provider = initialTab
  let pendingDelete = null
  let search = ""
  let sessions = []
  let sessionLogin
  let sessionUsage = { loading: true }
  let usageVersion = 0
  const pendingUsage = new Map()
  let showHelp = false
  let usageScroll = null
  let batch
  const batchView = () => buildSwitchDashboard(batch, message, stdout.columns || 80, stdout.rows || 24)
  // Checked by default: leaving a chat closed should be a choice.
  const batchTabs = async (previous = []) => (await discover(paths.codexHome)).map(row => ({ ...row,
    selected: Boolean(row.id) && (previous.find(r => r.tab === row.tab && r.id === row.id)?.selected ?? row.selected ?? true) }))
  const batchKey = async key => {
    if (!batch) {
      const target = rows[selected]
      if (!target) throw new Error("Select a saved login")
      if (target.active) throw new Error(target.name + " is already active")
      const file = path.join(accountDir(paths.accounts, target.name), "auth.json")
      const identity = validateAuth(await readJson(file), file)
      const refreshTarget = async saved => {
        try {
          target.snapshot = await fetchUsage(file, saved)
          delete target.error
        } catch (error) {
          delete target.snapshot
          target.error = error.message
          throw new Error(target.name + " - " + error.message)
        }
        const reason = quotaBlockReason(target.snapshot)
        if (reason) throw new Error(target.name + " - " + reason)
      }
      if (quotaBlockReason(target.snapshot)) await refreshTarget(identity)
      const tabs = await batchTabs()
      if (!tabs.length) throw new Error("No managed tabs. Start codex-isolated in Herdr.")
      const source = await readJson(paths.auth)
      const verify = async () => {
        const saved = validateAuth(await readJson(file), file)
        if (!sameAccount(identity, saved) || sameAccount(source, saved) ||
            !sameAccount(source, await readJson(paths.auth))) throw new Error("Login changed")
        await refreshTarget(saved)
      }
      batch = { name: target.name, tabs, index: 0, verify, review: false }
      message = ""
      return
    }
    const { tabs, index, name, verify, review } = batch
    message = ""
    if (key === "escape") {
      if (review) batch.review = false
      else batch = null
    } else if (review && key !== "up" && key !== "down") {
      if (key !== "y") return
      batch.running = true
      message = "Checking tabs…"
      draw()
      try {
        message = await switchTabs(paths.codexHome, tabs, verify, () => switchCodex(paths, name), {
          progress(text) { message = text; draw() },
        })
      } finally {
        batch = null
        await load()
      }
    } else if (key === "up") batch.index = Math.max(0, index - 1)
    else if (key === "down") batch.index = Math.min(tabs.length - 1, index + 1)
    else if (key === "space") tabs[index].selected = Boolean(tabs[index].id) && !tabs[index].selected
    else if (key === "a") {
      const all = tabs.filter(r => r.id).every(r => r.selected)
      for (const row of tabs) row.selected = Boolean(row.id) && !all
    } else if (key === "return" || key === "r") {
      const fresh = await batchTabs(tabs)
      if (!fresh.length) {
        batch = null
        throw new Error("No managed tabs left")
      }
      batch.tabs = fresh
      batch.index = Math.min(index, fresh.length - 1)
      if (key === "r") return
      if (blockers(fresh)) message = "Not ready: " + fresh.filter(r => r.problem).map(tabName).join(", ") + ". Fix, then press Enter."
      else if (fresh.some(r => r.selected)) batch.review = true
      else message = "Choose at least one tab"
    }
  }
  let viewport
  const filterSessions = () => sessions.filter((session) =>
    `${sessionLabel(session)} ${sessionFolder(session)} ${session.id}`.toLowerCase().includes(search.toLowerCase()),
  )
  const draw = () => {
    if (batch) return stdout.write(`\x1b[H\x1b[2J${batchView()}`)
    const width = stdout.columns || 80
    const height = stdout.rows || 24
    if (provider === "sessions") {
      const screen = buildSessionDashboard(rows, selected, message, search, width, height, sessionLogin, showHelp, sessionUsage)
      stdout.write(`\x1b[H\x1b[2J${screen}`)
    } else {
      const view = accountDashboard(rows, selected, message, width, provider, height, Boolean(pendingDelete), showHelp, usageScroll)
      viewport = view.viewport
      stdout.write(`\x1b[H\x1b[2J${view.screen}`)
    }
  }
  const fetchUsage = (authFile, auth) => {
    if (!pendingUsage.has(authFile)) {
      pendingUsage.set(authFile, fetchAccountLimits(auth, fetchImpl, () => atomicJson(authFile, auth))
        .finally(() => pendingUsage.delete(authFile)))
    }
    return pendingUsage.get(authFile)
  }
  const refreshSessionUsage = async (name) => {
    const version = ++usageVersion
    let usage = { noLogin: true }
    if (name) {
      const authFile = path.join(accountDir(paths.accounts, name), "auth.json")
      try {
        const saved = validateAuth(await readJson(authFile), authFile)
        usage = { snapshot: await fetchUsage(authFile, saved) }
      } catch {
        usage = {}
      }
    }
    if (version !== usageVersion || provider !== "sessions") return
    sessionUsage = usage
    if (stdin.isRaw) draw()
  }
  const load = async () => {
    if (provider === "sessions") {
      sessions = await listSessions(paths.codexHome)
      const active = await readJson(paths.auth, null).catch(() => null)
      const name = active ? await currentName(paths, active).catch(() => null) : null
      if (name !== sessionLogin) sessionUsage = { loading: true }
      sessionLogin = name
      rows = filterSessions()
      void refreshSessionUsage(name)
    } else if (provider === "opencode") rows = await loadOpenCodeRows(openCodePaths)
    else {
      const activeAuth = await readJson(paths.auth, null)
      const all = await names(paths.accounts)
      rows = await Promise.all(all.map(async (name) => {
        const authFile = path.join(accountDir(paths.accounts, name), "auth.json")
        const auth = validateAuth(await readJson(authFile), `account '${name}'`)
        const active = activeAuth ? sameAccount(auth, activeAuth) : false
        try { return { name, active, snapshot: await fetchUsage(authFile, auth), provider: "codex" } }
        catch (error) { return { name, active, error: error.message, provider: "codex" } }
      }))
    }
    selected = Math.max(0, Math.min(selected, rows.length - 1))
    draw()
  }
  const redraw = () => { if (stdin.isRaw) draw() }
  const cleanup = () => {
    usageVersion++
    stdout.off("resize", redraw)
    stdin.setRawMode(false); stdin.pause(); stdout.write("\x1b[?25h\x1b[?1049l")
  }
  try {
    stdout.on("resize", redraw)
    message = "Loading…"
    draw()
    message = ""
    await load()
    await new Promise((resolve, reject) => {
      let busy = false
      const handle = async (_text, key) => {
        if (busy) return
        try {
          if (key.name === "q" || (key.ctrl && key.name === "c")) { stdin.off("keypress", handle); resolve(); return }
          if (pendingDelete) {
            const { name, provider: deleteProvider } = pendingDelete
            if (key.name === "y") {
              busy = true
              pendingDelete = null
              if (deleteProvider === "opencode") await fsp.unlink(path.join(openCodePaths.accounts, `${name}.json`))
              else await fsp.rm(accountDir(paths.accounts, name), { recursive: true })
              message = `Deleted saved profile '${name}'. Active login unchanged.`
              await load()
              busy = false
            } else if (key.name === "n" || key.name === "escape") {
              pendingDelete = null
              message = "Delete cancelled."
            }
            draw()
            return
          }
          if (batch || (provider === "codex" && key.name === "b" && !key.ctrl)) {
            busy = true
            try { await batchKey(key.ctrl || key.meta ? "" : key.name) } finally { busy = false }
            draw()
            return
          }
          const directTab = /^[1-3]$/.test(key.name) ? tabs[Number(key.name) - 1] : null
          if (_text === "?") {
            showHelp = !showHelp
          } else if (directTab || ["tab", "left", "right"].includes(key.name)) {
            const direction = key.name === "left" || key.shift ? -1 : 1
            const next = directTab || tabs[(tabs.indexOf(provider) + tabs.length + direction) % tabs.length]
            if (next === provider) return
            busy = true
            provider = next
            usageScroll = null
            selected = 0
            rows = []
            message = "Loading…"
            draw()
            message = ""
            await load()
            busy = false
          } else if (["up", "k", "down", "j"].includes(key.name)) {
            message = ""
            const direction = ["up", "k"].includes(key.name) ? -1 : 1
            selected = Math.max(0, Math.min(rows.length - 1, selected + direction))
            usageScroll = null
          } else if (provider === "codex" && viewport && ["pageup", "pagedown"].includes(key.name)) {
            message = ""
            const { offset, visibleLines, starts, maxOffset } = viewport
            const shift = Math.max(1, visibleLines - 1) * (key.name === "pageup" ? -1 : 1)
            usageScroll = Math.max(0, Math.min(maxOffset, offset + shift))
            selected = usageAccountAt(starts, usageScroll)
          } else if (key.name === "r") {
            busy = true
            message = "Refreshing…"
            draw()
            message = ""
            await load()
            busy = false
          } else if (provider === "sessions") {
            busy = true
            if (key.name === "s") {
              search = await promptLine("Search sessions (blank for all): ", stdin, stdout)
              selected = 0
              rows = filterSessions()
            } else if (key.name === "return" && rows[selected]) {
              const session = rows[selected]
              await withLoginTerminal(stdin, stdout, () => resumeSavedSession(paths.codexHome, session))
              await load()
            }
            busy = false
          } else if (provider === "codex" && key.name === "l" && !key.ctrl && rows[selected]) {
            busy = true
            const name = rows[selected].name
            const active = await withLoginTerminal(stdin, stdout, () => reloginCodexAccount(paths, name))
            message = "Refreshed '" + name + "'." + (active ? " Restart codex-isolated." : " Active account unchanged.")
            await load()
            busy = false
          } else if (key.name === "o") {
            busy = true
            if (provider === "opencode") {
              await runOpenCodeLogin(stdin, stdout)
              message = "OpenCode login finished. Press A to save this login."
            } else {
              const name = await promptLine("Log in to Codex as (new account name, blank to cancel): ", stdin, stdout)
              if (name) {
                await withLoginTerminal(stdin, stdout, () => loginCodexAccount(paths, name))
                message = `Codex login saved as '${name}' and activated. Restart codex-isolated.`
              } else message = "Login cancelled."
            }
            await load()
            busy = false
          }
          else if (key.name === "return" && rows[selected]) {
            busy = true
            const name = rows[selected].name
            if (provider === "opencode") { await switchOpenCode(openCodePaths, name); message = `OpenCode switched to ${name}.` }
            else {
              await switchCodex(paths, name); message = `Codex switched to ${name}. Completely restart Codex.`
            }
            await load(); busy = false
          } else if (key.name === "a") {
            busy = true
            const name = await promptLine(`Save current ${provider === "codex" ? "Codex" : "OpenCode"} login as: `, stdin, stdout)
            if (name) {
              if (provider === "opencode") await saveOpenCodeCurrent(openCodePaths, name)
              else {
                const dir = accountDir(paths.accounts, name); const file = path.join(dir, "auth.json")
                try { await fsp.lstat(file); throw new Error(`Account '${name}' already exists`) }
                catch (error) {
                  if (error.code !== "ENOENT") throw error
                  const auth = validateAuth(await readJson(paths.auth), paths.auth)
                  await privateDir(dir); await atomicJson(file, auth); await activate(paths, name)
                }
              }
              message = `Saved '${name}'.`
              await load()
            }
            busy = false
          } else if (key.name === "d" && rows[selected]) {
            const name = rows[selected].name
            pendingDelete = { name, provider }
            message = `Delete saved ${provider === "codex" ? "Codex" : "OpenCode"} profile '${name}'? Y delete · N / Esc cancel`
          }
          draw()
        } catch (error) { busy = false; message = `Error: ${error.message}`; draw() }
      }
      stdin.on("keypress", handle)
    })
  } finally { cleanup() }
}

async function activationTime(paths, name) {
  if (!name) return null
  const meta = await readJson(path.join(accountDir(paths.accounts, name), "meta.json"), null)
  return typeof meta?.activatedAt === "number" ? meta.activatedAt : null
}

async function eligibleLimits(paths, name) {
  const activatedAt = await activationTime(paths, name)
  if (activatedAt === null) return null
  const snapshot = await latestLocalLimits(paths.sessions)
  return snapshot && snapshot.observedAt >= activatedAt ? snapshot : null
}

async function activate(paths, name) {
  const dir = accountDir(paths.accounts, name)
  const metaFile = path.join(dir, "meta.json")
  const previous = await readJson(metaFile, {})
  if (previous.attributionVersion !== 2) await fsp.rm(path.join(dir, "limits.json"), { force: true })
  await atomicJson(metaFile, { attributionVersion: 2, activatedAt: Date.now() })
}

async function capture(paths, name) {
  if (!name) return
  const snapshot = await eligibleLimits(paths, name)
  if (snapshot) await atomicJson(path.join(accountDir(paths.accounts, name), "limits.json"), snapshot)
}

async function names(root) {
  const entries = await fsp.readdir(root, { withFileTypes: true })
  return entries.filter((e) => e.isDirectory() && NAME.test(e.name)).map((e) => e.name).sort()
}

async function openCodeNames(root) {
  let entries
  try { entries = await fsp.readdir(root, { withFileTypes: true }) }
  catch (error) { if (error.code === "ENOENT") return []; throw error }
  return entries.filter((entry) => entry.isFile() && entry.name.endsWith(".json"))
    .map((entry) => entry.name.slice(0, -5)).filter((name) => NAME.test(name)).sort()
}

function matchingOpenCodeCredential(saved, credentials) {
  if (saved.credentialID) return credentials.find((entry) => entry.id === saved.credentialID)
  return credentials.find((entry) => {
    const left = authAccountId(saved); const right = authAccountId(entry.value)
    if (left && right) return left === right
    if (saved.refresh && saved.refresh === entry.value.refresh) return true
    if (saved.access && saved.access === entry.value.access) return true
    return saved.key && saved.key === entry.value.key
  })
}

export async function loadOpenCodeRows(paths, api = openCodeApi) {
  const credentials = await listOpenCodeCredentials(api)
  return Promise.all((await openCodeNames(paths.accounts)).map(async (name) => {
    const saved = await readJson(path.join(paths.accounts, `${name}.json`))
    const credential = matchingOpenCodeCredential(saved, credentials)
    return { name, active: Boolean(credential?.active), provider: "opencode" }
  }))
}

export async function switchOpenCode(paths, name, api = openCodeApi) {
  accountDir(paths.accounts, name)
  const file = path.join(paths.accounts, `${name}.json`)
  const saved = await readJson(file)
  let credential = matchingOpenCodeCredential(saved, await listOpenCodeCredentials(api))
  if (!credential) {
    if (saved.credentialID) throw new Error("This OpenCode credential was removed. Log in with O, then save a new profile with A.")
    const response = await api("post", "/api/credential", { integrationID: "openai", label: name, value: legacyOpenCodeValue(saved), activate: false })
    credential = response?.data
    if (typeof credential?.id !== "string") throw new Error("OpenCode returned an invalid credential response")
  }
  await api("post", `/api/credential/${encodeURIComponent(credential.id)}/activate`)
  // Keep the original legacy backup. The ID lets us use refreshed service
  // credentials on subsequent switches instead of reimporting stale tokens.
  if (saved.credentialID !== credential.id) await atomicJson(file, { ...saved, credentialID: credential.id })
}

export async function saveOpenCodeCurrent(paths, name, api = openCodeApi) {
  accountDir(paths.accounts, name)
  const file = path.join(paths.accounts, `${name}.json`)
  try { await fsp.lstat(file); throw new Error(`Account '${name}' already exists`) }
  catch (error) { if (error.code !== "ENOENT") throw error }
  const credential = (await listOpenCodeCredentials(api)).find((entry) => entry.active)
  if (!credential) throw new Error("No active OpenAI login in OpenCode. Press O to log in first.")
  await atomicJson(file, { credentialID: credential.id })
}

async function currentName(paths, auth) {
  for (const name of await names(paths.accounts)) {
    const saved = await readJson(path.join(accountDir(paths.accounts, name), "auth.json"), null)
    if (saved && sameAccount(saved, auth)) return name
  }
  return null
}

async function switchCodex(paths, name) {
  const active = await readJson(paths.auth, null)
  const selectedFile = path.join(accountDir(paths.accounts, name), "auth.json")
  let selected = validateAuth(await readJson(selectedFile), `account '${name}'`)
  if (active) {
    const previousName = await currentName(paths, active)
    if (previousName) {
      const previousFile = path.join(accountDir(paths.accounts, previousName), "auth.json")
      const saved = validateAuth(await readJson(previousFile), previousFile)
      const savedAt = Date.parse(saved.last_refresh) || 0
      const activeAt = Date.parse(active.last_refresh) || 0
      if (activeAt >= savedAt && fingerprint(active) !== fingerprint(saved)) {
        await atomicJson(previousFile, active)
        if (previousFile === selectedFile) selected = active
      }
    }
  }
  await atomicJson(paths.auth, selected)
  await activate(paths, name)
}

export async function run(argv, io = console, env = process.env, home = os.homedir(), fetchImpl = globalThis.fetch) {
  const [command, name, ...flags] = argv
  const paths = resolvePaths(env, home)
  if (!command || ["help", "--help", "-h"].includes(command)) {
    io.log("Usage: codex-account <ui|list|save|switch|delete|limits|paths|resources|resume> [name] [--force]")
    return 0
  }
  if (command === "paths") {
    io.log(`Codex auth: ${paths.auth}`); io.log(`Saved accounts: ${paths.accounts}`); return 0
  }
  if (command === "resources") {
    const skills = path.join(home, ".agents", "skills")
    const homeSkills = path.join(paths.codexHome, "skills")
    const agents = path.join(paths.codexHome, "AGENTS.md")
    if (name === "init") {
      await fsp.mkdir(skills, { recursive: true })
      await fsp.mkdir(homeSkills, { recursive: true })
      try { await fsp.writeFile(agents, "", { flag: "wx", mode: 0o600 }) }
      catch (error) { if (error.code !== "EEXIST") throw error }
    } else if (name) throw new Error("Usage: account-dashboard resources [init]")
    io.log(`User skills: ${skills}`)
    io.log(`Codex home skills: ${homeSkills}`)
    io.log(`Global instructions: ${agents}`)
    return 0
  }
  if (command === "resume") {
    if (name && flags[0] === "--herdr-tab") {
      const tab = flags[1]
      if (!/^t[a-z0-9]+$/.test(tab) || (env.HC_TERMINAL_ID && env.HC_TERMINAL_ID !== tab))
        throw new Error("Herdr restore tab changed. Reopen this chat from Deck.")
      if (!process.stdin.isTTY || path.relative(path.join(home, ".codex-dashboard"), paths.codexHome))
        throw new Error("Herdr restore requires an interactive terminal and the default Deck home")
      // Herdr starts this command in the directory saved with the resume record.
      await resumeSession(paths.codexHome, name, { ...env, HC_TERMINAL_ID: tab }, process.cwd())
    } else if (name) await resumeSession(paths.codexHome, name, env)
    else await runTui(paths, fetchImpl)
    return 0
  }
  await privateDir(paths.accounts)
  if (command === "ui") return runTui(paths, fetchImpl)
  if (command === "save") {
    const dir = accountDir(paths.accounts, name); const file = path.join(dir, "auth.json")
    if (!flags.includes("--force")) {
      try { await fsp.lstat(file); throw new Error(`Account '${name}' already exists; use --force to replace it`) }
      catch (error) { if (error.code !== "ENOENT") throw error }
    }
    const auth = validateAuth(await readJson(paths.auth), paths.auth)
    await privateDir(dir); await atomicJson(file, auth)
    await activate(paths, name)
    io.log(`Saved Codex account '${name}' locally.`); return 0
  }
  if (command === "switch") {
    await switchCodex(paths, name)
    io.log(`Switched Codex login to '${name}'. Completely restart Codex before using it.`); return 0
  }
  if (command === "delete") {
    if (!flags.includes("--force")) throw new Error("Delete requires --force")
    await fsp.rm(accountDir(paths.accounts, name), { recursive: true })
    io.log(`Deleted saved Codex account '${name}'. The active Codex login was not changed.`); return 0
  }
  if (command === "list") {
    const auth = await readJson(paths.auth, null); const active = auth ? await currentName(paths, auth) : null
    const all = await names(paths.accounts)
    if (!all.length) io.log("No saved Codex accounts.")
    for (const item of all) io.log(`${item === active ? "*" : " "} ${item}`)
    return 0
  }
  if (command === "limits") {
    if (name && name !== "--all") {
      const authFile = path.join(accountDir(paths.accounts, name), "auth.json")
      const savedAuth = validateAuth(await readJson(authFile), `account '${name}'`)
      io.log(`Account: ${name} (fresh reading)`)
      try { for (const line of formatLimits(await fetchAccountLimits(savedAuth, fetchImpl, () => atomicJson(authFile, savedAuth)))) io.log(line) }
      catch (error) { io.log(`Limits unavailable: ${error.message}`) }
      return 0
    }
    const all = await names(paths.accounts)
    if (!all.length) {
      io.log("No saved Codex accounts.")
      return 0
    }
    for (let index = 0; index < all.length; index++) {
      const account = all[index]
      if (index) io.log("")
      io.log(`Account: ${account} (fresh reading)`)
      const authFile = path.join(accountDir(paths.accounts, account), "auth.json")
      const savedAuth = validateAuth(await readJson(authFile), `account '${account}'`)
      try { for (const line of formatLimits(await fetchAccountLimits(savedAuth, fetchImpl, () => atomicJson(authFile, savedAuth)))) io.log(line) }
      catch (error) { io.log(`Limits unavailable: ${error.message}`) }
    }
    io.log("")
    io.log("Fresh results from Codex's usage service; credentials were not printed or logged.")
    return 0
  }
  throw new Error(`Unknown command '${command}'`)
}

export async function main(argv) { process.exitCode = await run(argv.length ? argv : ["ui"]) }
