import { existsSync, readFileSync } from "node:fs"
import path from "node:path"

export function cliCommand(name, env = process.env, platform = process.platform) {
  if (platform !== "win32") return { command: name, args: [] }

  const packageName = name === "codex" ? "@openai/codex" : "opencode-ai"
  const searchPath = Object.entries(env).find(([key]) => key.toLowerCase() === "path")?.[1] || ""
  for (const entry of searchPath.split(";")) {
    const directory = entry.replace(/^"(.*)"$/, "$1")
    if (!directory) continue

    const native = path.join(directory, name + ".exe")
    if (existsSync(native)) return { command: native, args: [] }

    if (!existsSync(path.join(directory, name + ".cmd"))) continue
    for (const modules of [path.join(directory, "node_modules"), path.dirname(directory)]) {
      const packageDir = path.join(modules, packageName)
      try {
        const { bin } = JSON.parse(readFileSync(path.join(packageDir, "package.json"), "utf8"))
        const script = path.join(packageDir, typeof bin === "string" ? bin : bin[name])
        if (existsSync(script)) return { command: process.execPath, args: [script] }
      } catch (error) {
        if (error.code !== "ENOENT") throw error
      }
    }
  }

  return { command: name + ".exe", args: [] }
}
