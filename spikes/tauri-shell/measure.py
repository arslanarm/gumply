#!/usr/bin/env python3
"""#kfi4da3e: run a desktop app for a while and report the memory of its whole process tree.

    python3 measure.py <label> <seconds-to-sample-at> -- <command...>

Prints one JSON line: the label, the samples (RSS and PSS in MB over every process under the
started one, by process name), and the app's own stdout lines (the Tauri spike prints
`page_loaded_ms` and `probe`). Linux only (/proc). Used the same way for the Tauri shell and for
the Electron desktop app, on the same runner.
"""
import json
import os
import subprocess
import sys
import threading
import time


def tree(root):
    children = {}
    for name in os.listdir("/proc"):
        if not name.isdigit():
            continue
        try:
            with open(f"/proc/{name}/stat") as f:
                stat = f.read()
            ppid = int(stat[stat.rindex(")") + 2:].split()[1])
            children.setdefault(ppid, []).append(int(name))
        except OSError:
            pass
    found, todo = [], [root]
    while todo:
        pid = todo.pop()
        found.append(pid)
        todo.extend(children.get(pid, []))
    total = {"rss": 0, "pss": 0}
    by_name = {}
    for pid in found:
        try:
            with open(f"/proc/{pid}/smaps_rollup") as f:
                text = f.read()
            with open(f"/proc/{pid}/comm") as f:
                comm = f.read().strip()
        except OSError:
            continue
        values = {}
        for line in text.splitlines():
            key, _, rest = line.partition(":")
            if key in ("Rss", "Pss"):
                values[key.lower()] = int(rest.split()[0])
        for key in ("rss", "pss"):
            total[key] += values.get(key, 0)
        entry = by_name.setdefault(comm, {"count": 0, "rssMB": 0})
        entry["count"] += 1
        entry["rssMB"] += round(values.get("rss", 0) / 1024)
    return {"processes": len(found), "rssMB": round(total["rss"] / 1024), "pssMB": round(total["pss"] / 1024), "byName": by_name}


def main():
    label = sys.argv[1]
    at = [float(value) for value in sys.argv[2].split(",")]
    command = sys.argv[sys.argv.index("--") + 1:]
    started = time.time()
    process = subprocess.Popen(command, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
    lines = []

    def read():
        for line in process.stdout:
            lines.append([round(time.time() - started, 2), line.rstrip()[:2000]])

    reader = threading.Thread(target=read, daemon=True)
    reader.start()
    samples = []
    for moment in at:
        time.sleep(max(0, started + moment - time.time()))
        if process.poll() is not None:
            break
        samples.append({"at": moment, **tree(process.pid)})
    if process.poll() is None:
        process.terminate()
        try:
            process.wait(10)
        except subprocess.TimeoutExpired:
            process.kill()
    reader.join(5)
    wanted = [line for line in lines if line[1].startswith(("page_loaded_ms", "probe", "launch "))]
    print(json.dumps({"label": label, "samples": samples, "lines": wanted or lines[-40:]}))


if __name__ == "__main__":
    main()
