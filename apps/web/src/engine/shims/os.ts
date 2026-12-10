export function homedir(): string {
  return "/home/spike";
}

export function tmpdir(): string {
  return "/tmp";
}

export function platform(): string {
  return "darwin";
}

export function cwd(): string {
  return "/";
}

export default { homedir, tmpdir, platform, cwd };
