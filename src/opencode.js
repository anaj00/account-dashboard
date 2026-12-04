import { execFile } from "node:child_process"
import { cliCommand } from "./commands.js"

// Let OpenCode handle service discovery and authentication. Never surface its
// raw output/errors: credential responses and request bodies contain secrets.
export function openCodeApi(method, route, body, execute = execFile) {
  const { command, args: prefix } = cliCommand("opencode")
  const args = [...prefix, "api", method, route]
  if (body !== undefined) args.push("--data", JSON.stringify(body))
  return new Promise((resolve, reject) => {
    execute(command, args, { timeout: 30000, maxBuffer: 8 * 1024 * 1024 }, (error, stdout) => {
      if (error) {
        reject(new Error(error.code === "ENOENT" ? "OpenCode is not installed or is not on PATH" : "OpenCode V2 credential request failed. Check `opencode service status` and your OpenCode connection."))
        return
      }
      try { resolve(stdout.trim() ? JSON.parse(stdout) : null) }
      catch { reject(new Error("OpenCode returned an invalid API response. OpenCode V2 is required.")) }
    })
  })
}

export async function listOpenCodeCredentials(api = openCodeApi) {
  const response = await api("get", "/api/credential")
  if (!Array.isArray(response?.data)) throw new Error("OpenCode returned an invalid credential list. OpenCode V2 is required.")
  return response.data.filter((entry) => entry.integrationID === "openai")
}

export function legacyOpenCodeValue(value) {
  if (value?.type === "api" && typeof value.key === "string") return { type: "key", key: value.key }
  if (value?.type === "key" && typeof value.key === "string") return value
  if (value?.type === "oauth" && typeof value.refresh === "string" && typeof value.access === "string" && Number.isSafeInteger(value.expires)) {
    return {
      type: "oauth", methodID: value.methodID || "chatgpt-browser",
      refresh: value.refresh, access: value.access, expires: value.expires,
      ...((value.metadata || value.accountId) ? { metadata: { ...value.metadata, ...(value.accountId ? { accountID: value.accountId } : {}) } } : {}),
    }
  }
  throw new Error("Unsupported saved OpenCode credentials. Log in with O, then save the login with A.")
}
