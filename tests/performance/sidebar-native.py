#!/usr/bin/env python3
"""Run disposable native Sidebar search sessions and validate the timed results."""

import argparse
from contextlib import ExitStack, contextmanager, suppress
from hashlib import sha256
from http.server import BaseHTTPRequestHandler, HTTPServer
import json
import math
import os
from pathlib import Path
import plistlib
from queue import Empty, Queue
import re
import signal
from subprocess import DEVNULL, STDOUT, Popen, TimeoutExpired, check_output
import sys
from tempfile import TemporaryDirectory
from threading import Thread
from time import monotonic

IDENTIFIER = "tech.barbajoe.scratchtree.sidebarsearch.benchmark"
INSTALLED_ARCH = Path("/usr/bin/scratchtree-preview")
PHASE_TOTALS = {
    "cold": 1,
    "warmAbsent": 0,
    "warmBroad": 120,
    "original": 120,
    "nearLimit": 19_000,
    "rapid": 1,
    "editRefresh": 0,
    "afterEdit": 1,
    "incomingRefresh": 0,
    "afterIncoming": 1,
}
WARM_BUDGET_MS = 100
WARM_PHASES = ("warmAbsent", "warmBroad", "nearLimit", "rapidScheduled")


def command(*args):
    return check_output(args, stderr=STDOUT, text=True).strip()


def digest(path):
    with path.open("rb") as stream:
        return sha256(stream.read()).hexdigest()


def inspect_mac(app):
    plist = app / "Contents/Info.plist"
    with plist.open("rb") as stream:
        info = plistlib.load(stream)
    if (
        info.get("CFBundleIdentifier") != IDENTIFIER
        or info.get("CFBundleExecutable") != "scratchtree"
        or info.get("CFBundleName") != "Scratchtree Sidebar Timing"
    ):
        raise ValueError("Expected the separate Scratchtree Sidebar Timing bundle.")
    executable = app / "Contents/MacOS/scratchtree"
    command("/usr/bin/codesign", "--verify", "--deep", "--strict", str(app))
    signature = command(
        "/usr/bin/codesign", "--display", "--verbose=2", "--requirements", "-", str(app)
    )
    if not {f"Identifier={IDENTIFIER}", "Signature=adhoc"} <= set(signature.splitlines()):
        raise ValueError("Expected the disposable app's ad-hoc signature.")
    architecture = command("/usr/bin/lipo", "-archs", str(executable))
    if architecture != "arm64":
        raise ValueError(f"Expected arm64, received {architecture}.")
    return executable, {
        "platform": "Native macOS WKWebView",
        "app": str(app),
        "identifier": IDENTIFIER,
        "architecture": architecture,
        "executableSha256": digest(executable),
        "signature": signature,
        "macOS": command("/usr/bin/sw_vers"),
        "machine": [
            line.strip()
            for line in command("/usr/sbin/system_profiler", "SPHardwareDataType").splitlines()
            if re.match(r"^\s*(Model Identifier|Chip|Memory):", line)
        ],
        "webKitBuild": command(
            "/usr/bin/plutil",
            "-extract",
            "CFBundleVersion",
            "raw",
            "/System/Library/Frameworks/WebKit.framework/Resources/Info.plist",
        ),
    }


def inspect_arch():
    desktop = Path("/usr/share/applications/Scratchtree Sidebar Timing.desktop")
    command("pacman", "-Qo", str(INSTALLED_ARCH), str(desktop))
    if (
        "Name=Scratchtree Sidebar Timing" not in desktop.read_text().splitlines()
        or IDENTIFIER.encode() not in INSTALLED_ARCH.read_bytes()
    ):
        raise ValueError("Expected the installed disposable Sidebar timing package.")
    packages = command(
        "pacman", "-Q", "scratchtree-preview", "webkit2gtk-4.1", "gtk3",
        "xorg-server-xvfb", "openbox",
    )
    if command("uname", "-m") != "x86_64":
        raise ValueError("Expected Arch x86_64.")
    return INSTALLED_ARCH, {
        "platform": "Native Arch WebKitGTK under Xvfb",
        "identifier": IDENTIFIER,
        "machine": command("uname", "-a"),
        "cpu": next(
            (line.partition(":")[2].strip()
             for line in Path("/proc/cpuinfo").read_text().splitlines()
             if line.startswith("model name")),
            "unknown",
        ),
        "cores": len(os.sched_getaffinity(0)),
        "packages": packages,
        "display": command("xdotool", "getdisplaygeometry"),
        "executableSha256": digest(INSTALLED_ARCH),
        "packageSha256": {
            path.name: digest(path) for path in Path("/package").glob("*.pkg.tar.zst")
        },
    }


class ResultHandler(BaseHTTPRequestHandler):
    def do_POST(self):
        try:
            if self.path != "/results":
                raise ValueError("Unknown timing endpoint.")
            size = int(self.headers.get("Content-Length", "0"))
            if not 0 < size <= 1_048_576:
                raise ValueError("Unexpected timing report size.")
            report = json.loads(self.rfile.read(size))
        except ValueError as error:
            self.send_error(400)
            report = {"error": str(error)}
        else:
            self.send_response(204)
            self.end_headers()
        self.server.results.put(report)

    def log_message(self, format_, *args):
        pass


@contextmanager
def child(args, log, env=None):
    with Popen(
        args, env=env, stdin=DEVNULL, stdout=log, stderr=STDOUT, start_new_session=True
    ) as process:
        try:
            yield process
        finally:
            with suppress(ProcessLookupError):
                os.killpg(process.pid, signal.SIGTERM)
            try:
                process.wait(timeout=3)
            except TimeoutExpired:
                with suppress(ProcessLookupError):
                    os.killpg(process.pid, signal.SIGKILL)
                process.wait()


@contextmanager
def profile(arch):
    if not arch:
        yield None
        return
    with TemporaryDirectory(prefix="scratchtree-sidebar-timing-") as directory:
        env = {**os.environ, "GDK_BACKEND": "x11"}
        paths = {
            "XDG_CACHE_HOME": "cache",
            "XDG_CONFIG_HOME": "config",
            "XDG_DATA_HOME": "data",
            "XDG_RUNTIME_DIR": "runtime",
            "XDG_STATE_HOME": "state",
        }
        for key, name in paths.items():
            path = Path(directory) / name
            path.mkdir(mode=0o700)
            env[key] = str(path)
        yield env


def collect_session(server, executable, arch, log, timeout):
    server.results = Queue()
    deadline = monotonic() + timeout
    with profile(arch) as env, child([str(executable)], log, env) as process:
        while monotonic() < deadline:
            try:
                return server.results.get(timeout=0.2)
            except Empty:
                if process.poll() is not None:
                    raise RuntimeError(f"App exited before reporting ({process.returncode}).")
    raise TimeoutError(f"App did not report in {timeout:g} seconds.")


def number(value):
    return type(value) in (int, float) and math.isfinite(value) and value >= 0


def validate(report, commit, fingerprint):
    if not isinstance(report, dict) or report.get("error"):
        raise ValueError(f"Native app error: {report}")
    source = report.get("source")
    if not isinstance(source, dict) or source.get("commit") != commit:
        raise ValueError("Report commit differs from the expected source commit.")
    if source.get("clean") is not True:
        raise ValueError("Native timing build inputs differed from the recorded commit.")
    sha = source.get("sha256")
    if not isinstance(sha, str) or not re.fullmatch(r"[a-f0-9]{64}", sha):
        raise ValueError("Missing timing bundle source fingerprint.")
    if fingerprint and sha != fingerprint:
        raise ValueError("Source fingerprint changed between sessions.")
    if report.get("items") != 19_500 or not 0 < report.get("fixtureBytes", 0) <= 10_485_760:
        raise ValueError("Unexpected synthetic fixture.")
    samples = report.get("samples")
    if not isinstance(samples, list) or [sample.get("phase") for sample in samples] != list(PHASE_TOTALS):
        raise ValueError("Expected one sample for each timing phase.")
    for sample in samples:
        phase = sample["phase"]
        ms, settled = sample.get("ms"), sample.get("settledMs")
        if not number(ms) or not number(settled) or not 0 <= settled <= ms:
            raise ValueError(f"Invalid elapsed times for {phase}.")
        total, ids = sample.get("total"), sample.get("ids")
        if (
            total != PHASE_TOTALS[phase] or not isinstance(ids, list)
            or len(ids) != min(20, total) or len(set(ids)) != len(ids)
            or any(not re.fullmatch(r"[a-f0-9-]{36}", item_id) for item_id in ids)
        ):
            raise ValueError(f"Invalid rendered IDs or result count for {phase}.")
        if phase == "rapid":
            scheduled, lag = sample.get("scheduledMs"), sample.get("inputLagMs")
            if not number(scheduled) or not number(lag) or not math.isclose(scheduled, ms + lag):
                raise ValueError("Invalid scheduled rapid-input time.")
    return sha


def summarize(reports):
    timings = {phase: [] for phase in PHASE_TOTALS}
    timings["rapidScheduled"] = []
    for report in reports:
        for sample in report["samples"]:
            timings[sample["phase"]].append(sample["ms"])
            if sample["phase"] == "rapid":
                timings["rapidScheduled"].append(sample["scheduledMs"])
    summary = {}
    for phase, times in timings.items():
        times.sort()
        summary[phase] = {
            f"p{p}": round(times[math.ceil(p / 100 * len(times)) - 1], 2)
            for p in (50, 95)
        }
        summary[phase]["n"] = len(times)
    return summary


def write_json(path, value):
    path.write_text(json.dumps(value, indent=2, allow_nan=False) + "\n")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("platform", choices=("mac", "arch"))
    parser.add_argument("--app", type=Path)
    parser.add_argument("--commit", required=True)
    parser.add_argument("--out", required=True, type=Path)
    parser.add_argument("--sessions", type=int, default=20)
    parser.add_argument("--timeout", type=float, default=40)
    args = parser.parse_args()
    arch = args.platform == "arch"
    if (not arch and args.app is None) or (arch and args.app is not None):
        parser.error("Supply --app only for the Mac bundle.")
    if not re.fullmatch(r"[a-f0-9]{40}", args.commit) or args.sessions < 1 or args.timeout <= 0:
        parser.error("Expected a source commit, positive session count, and positive timeout.")
    executable, machine = inspect_arch() if arch else inspect_mac(args.app.resolve(strict=True))
    args.out.mkdir(parents=True, exist_ok=True)
    write_json(args.out / "platform.json", machine)

    reports = []
    fingerprint = None
    with ExitStack() as resources:
        if arch:
            desktop_log = resources.enter_context((args.out / "openbox.log").open("x"))
            resources.enter_context(child(["openbox"], desktop_log))
        server = resources.enter_context(HTTPServer(("127.0.0.1", 4613), ResultHandler))
        thread = Thread(target=server.serve_forever)
        thread.start()
        try:
            for index in range(args.sessions):
                stem = args.out / f"session-{index + 1:02}"
                with stem.with_suffix(".log").open("x") as log:
                    report = collect_session(server, executable, arch, log, args.timeout)
                write_json(stem.with_suffix(".json"), report)
                fingerprint = validate(report, args.commit, fingerprint)
                reports.append(report)
                print(f"Session {index + 1}: {len(report['samples'])} validated phases", flush=True)
        finally:
            server.shutdown()
            thread.join()

    summary = summarize(reports)
    write_json(args.out / "summary.json", summary)
    for phase, values in summary.items():
        print(f"{phase:16} p50 {values['p50']:7.2f} ms p95 {values['p95']:7.2f} ms")
    missed = [phase for phase in WARM_PHASES if summary[phase]["p95"] > WARM_BUDGET_MS]
    if missed and args.sessions >= 20:
        print(f"p95 exceeded {WARM_BUDGET_MS} ms: {', '.join(missed)}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
