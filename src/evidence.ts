import { createHash } from "node:crypto"
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync } from "node:fs"
import { isAbsolute, join, sep } from "node:path"

// Keep only digests of tool arguments and outputs in the rolling histories.
export function digest(value: unknown): string {
  const encoded = JSON.stringify(value, (_, child) => {
    if (!child || typeof child !== "object" || Array.isArray(child)) return child
    return Object.fromEntries(Object.keys(child).sort().map(key => [key, child[key]]))
  })
  return createHash("sha256").update(encoded ?? "").digest("hex")
}

// "-" is disabled, "!" is inaccessible, and "0" is absent or empty.
export function snapshot(cwd: string, file?: string): string {
  if (file === undefined) return "-"
  if (!file || isAbsolute(file) || file.includes("\0")) return "!"
  const parts = file.split(sep).filter(part => part && part !== ".")
  if (!parts.length || parts.includes("..")) return "!"
  try {
    let path = cwd
    for (const part of parts) {
      path = join(path, part)
      const info = lstatSync(path, { throwIfNoEntry: false })
      if (!info) return "0"
      if (info.isSymbolicLink()) return "!"
    }
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const info = fstatSync(fd)
      if (!info.isFile() || info.size > 8 * 1024 * 1024) return "!"
      if (!info.size) return "0"
      return createHash("sha256").update(readFileSync(fd)).digest("hex")
    } finally {
      closeSync(fd)
    }
  } catch {
    return "!"
  }
}
