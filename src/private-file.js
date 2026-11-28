import fs from "node:fs";
import path from "node:path";

/**
 * Resolve an opaque upload filename only when it names a regular file directly
 * inside the private upload directory. Missing or unsafe paths fail closed.
 */
export function createPrivateFileResolver(directory) {
  const privateDir = path.resolve(directory);
  fs.mkdirSync(privateDir, { recursive: true });
  const privateDirReal = fs.realpathSync(privateDir);

  return storedName => {
    const name = String(storedName || "");
    if (!name || name === "." || name === ".." || name.includes("/") || name.includes("\\") || name.includes(String.fromCharCode(0))) return null;

    const resolved = path.resolve(privateDir, name);
    if (!resolved.startsWith(privateDir + path.sep)) return null;

    try {
      const stat = fs.lstatSync(resolved);
      if (stat.isSymbolicLink() || !stat.isFile()) return null;
      const real = fs.realpathSync(resolved);
      if (!real.startsWith(privateDirReal + path.sep)) return null;
    } catch (error) {
      if (error.code !== "ENOENT") return null;
      return null;
    }
    return resolved;
  };
}
