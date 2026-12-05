import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { formatLogLine, LOG_FILE, LogFile, redactForLog } from "../src/log-file";

const dirs: string[] = [];
const temp = () => {
  const dir = mkdtempSync(join(tmpdir(), "gumply-desktop-log-"));
  dirs.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("desktop log file (#yw65mcv9)", () => {
  it("writes timestamped, pid-tagged lines to <dir>/logs/main.log, creating the folder", () => {
    const dir = join(temp(), "logs");
    const log = new LogFile({ dir, now: () => new Date("2026-12-05T09:00:00.000Z"), pid: 4242 });
    log.write("hello");
    expect(log.file).toBe(join(dir, LOG_FILE));
    expect(readFileSync(log.file, "utf8")).toBe("2026-12-05T09:00:00.000Z [4242] hello\n");
    expect(formatLogLine(new Date("2026-12-05T09:00:00.000Z"), 7, "a\r\nb")).toBe("2026-12-05T09:00:00.000Z [7] a\nb\n");
  });

  it("rotates at the size limit, keeping the previous file and no more", () => {
    const dir = temp();
    const log = new LogFile({ dir, maxBytes: 80, pid: 1 });
    // Each line is 24 + " [1] " + message + newline = 52 bytes with a 20-byte message.
    log.write("a".repeat(20));
    log.write("b".repeat(20));
    log.write("c".repeat(20));
    log.write("d".repeat(20));
    const main = readFileSync(join(dir, LOG_FILE), "utf8");
    expect(main).toContain("d".repeat(20));
    expect(main).not.toContain("a".repeat(20));
    const previous = readFileSync(join(dir, `${LOG_FILE}.1`), "utf8");
    expect(previous).toContain("c".repeat(20));
    expect(previous).not.toContain("a".repeat(20));
    expect(previous).not.toContain("d".repeat(20));
    // Rotating again replaces `.1`, never adds `.2`.
    for (let i = 0; i < 4; i += 1) log.write("e".repeat(20));
    expect(existsSync(join(dir, `${LOG_FILE}.2`))).toBe(false);
    expect(readFileSync(join(dir, `${LOG_FILE}.1`), "utf8")).toContain("e".repeat(20));
  });

  it("keeps a single over-long line instead of losing it", () => {
    const dir = temp();
    writeFileSync(join(dir, LOG_FILE), "x");
    const log = new LogFile({ dir, maxBytes: 10, pid: 1 });
    log.write("a line that is longer than the limit");
    expect(readFileSync(log.file, "utf8")).toContain("a line that is longer than the limit");
  });

  it("a second launch (rotate: false) appends its one line without rotating", () => {
    const dir = temp();
    const first = new LogFile({ dir, maxBytes: 20, pid: 1 });
    first.write("running");
    const second = new LogFile({ dir, maxBytes: 20, pid: 2, rotate: false });
    second.write("second launch pid 2: handing over to the running instance");
    expect(existsSync(join(dir, `${LOG_FILE}.1`))).toBe(false);
    const text = readFileSync(join(dir, LOG_FILE), "utf8");
    expect(text).toContain("[1] running");
    expect(text).toContain("[2] second launch pid 2: handing over to the running instance");
  });

  it("never logs the vault's contents: a note path with spaces is cut to <vault>/…", () => {
    const vault = "/home/me/My Notes";
    const text = "could not read /home/me/My Notes/secret/My Diary.md: permission denied";
    expect(redactForLog(text, { vault })).toBe("could not read <vault>/…");
    expect(redactForLog(`opened ${vault}`, { vault })).toBe("opened <vault>");
    expect(redactForLog("nothing to hide", { vault })).toBe("nothing to hide");
    // Quoted: the closing quote stays, the note name does not.
    expect(redactForLog('open "/home/me/My Notes/Private diary.md" now', { vault })).toBe('open "<vault>/…" now');
  });

  it("redacts the app data and home folders, userData winning over home", () => {
    const home = "/home/me";
    const userData = "/home/me/.config/Gumply";
    const text = `log at ${userData}/logs/main.log, settings at ${home}/other`;
    expect(redactForLog(text, { home, userData })).toBe("log at <userData>/logs/main.log, settings at <home>/other");
  });

  it("catches a Windows spelling of the vault, including a note name with spaces", () => {
    const vault = "C:\\Users\\me\\Notes";
    expect(redactForLog("C:\\Users\\me\\Notes\\Plans for Anna.md failed", { vault })).toBe("<vault>/…");
    expect(redactForLog("C:/Users/me/Notes/a.md failed", { vault })).toBe("<vault>/…");
  });
});
