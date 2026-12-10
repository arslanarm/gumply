// Spike shim for `node:path`: POSIX-only, as the vault paths are.

export const sep = "/";

export function normalize(input: string): string {
  const absolute = input.startsWith("/");
  const parts: string[] = [];
  for (const segment of input.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      if (parts.length > 0) parts.pop();
      else if (!absolute) parts.push("..");
      continue;
    }
    parts.push(segment);
  }
  let out = parts.join("/");
  if (absolute) out = `/${out}`;
  if (out === "") out = absolute ? "/" : ".";
  return out;
}

export function resolve(...inputs: string[]): string {
  let joined = "";
  for (let i = inputs.length - 1; i >= 0; i -= 1) {
    const part = inputs[i];
    if (!part) continue;
    joined = joined ? `${part}/${joined}` : part;
    if (part.startsWith("/")) break;
  }
  if (!joined.startsWith("/")) joined = `/${joined}`;
  return normalize(joined);
}

export function join(...inputs: string[]): string {
  const parts = inputs.filter((part) => part !== undefined && part !== null && part !== "");
  if (parts.length === 0) return ".";
  return normalize(parts.join("/"));
}

export function dirname(input: string): string {
  const path = normalize(input);
  if (path === "/" || path === ".") return path;
  const index = path.lastIndexOf("/");
  if (index < 0) return ".";
  if (index === 0) return "/";
  return path.slice(0, index);
}

export function basename(input: string, ext?: string): string {
  let path = normalize(input);
  if (path === "/" || path === ".") return path;
  path = path.slice(path.lastIndexOf("/") + 1);
  if (ext && path.endsWith(ext)) path = path.slice(0, -ext.length);
  return path;
}

export function extname(input: string): string {
  const base = basename(input);
  const index = base.lastIndexOf(".");
  return index <= 0 ? "" : base.slice(index);
}

export function relative(from: string, to: string): string {
  const fromParts = normalize(from).split("/").filter(Boolean);
  const toParts = normalize(to).split("/").filter(Boolean);
  let i = 0;
  while (i < fromParts.length && i < toParts.length && fromParts[i] === toParts[i]) i += 1;
  const up = fromParts.slice(i).map(() => "..");
  return [...up, ...toParts.slice(i)].join("/");
}

export function parse(input: string): { root: string; dir: string; base: string; ext: string; name: string } {
  const dir = dirname(input);
  const base = basename(input);
  const ext = extname(input);
  return { root: "/", dir, base, ext, name: ext ? base.slice(0, -ext.length) : base };
}

export function isAbsolute(input: string): boolean {
  return input.startsWith("/");
}

export const posix = { sep, normalize, resolve, join, dirname, basename, extname, relative, parse, isAbsolute };
export default posix;
