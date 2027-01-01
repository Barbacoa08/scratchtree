#!/usr/bin/env python3
"""Exercise the installed Arch Preview against a synthetic paid staging account.

Run as a disposable, unprivileged user inside a private X11 and D-Bus session.
The operator supplies account, remote-note, and code as private files in /dev/shm/probe.
"""

import os
import re
import stat
import subprocess
import tempfile
import time
import traceback
from contextlib import contextmanager
from pathlib import Path


PROBE = Path("/dev/shm/probe")
DESKTOP = "/usr/share/applications/Scratchtree Preview.desktop"
BINARY = "/usr/bin/scratchtree-preview"
NULL = subprocess.DEVNULL


def command(*args, **kwargs):
    return subprocess.run(args, stdout=subprocess.PIPE, stderr=NULL, timeout=5, **kwargs)


def wait_for(check, seconds=45):
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        result = check()
        if result:
            return result
        time.sleep(0.2)
    raise TimeoutError


def private_input(name):
    path = PROBE / name
    try:
        descriptor = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except FileNotFoundError:
        return None
    with os.fdopen(descriptor, "rb") as stream:
        info = os.fstat(stream.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_mode & 0o077:
            raise ValueError
        data = stream.read(513)
    value = data.decode("utf-8").rstrip("\r\n")
    if not value or len(data) > 512 or not value.isprintable():
        raise ValueError
    return value


def mark(name):
    with (PROBE / name).open("x"):
        pass


def report(phase):
    print(f"PHASE: {phase}", flush=True)


def keyboard(*keys):
    command("xdotool", "key", "--clearmodifiers", *keys, check=True)


@contextmanager
def paste(value):
    # Credentials travel only through stdin and the private X server clipboard.
    clip = subprocess.Popen(
        ["xclip", "-selection", "clipboard", "-in", "-quiet"],
        stdin=subprocess.PIPE,
        stdout=NULL,
        stderr=NULL,
    )
    try:
        data = value.encode("utf-8")
        clip.stdin.write(data)
        clip.stdin.close()

        def clipboard_ready():
            try:
                return command("xclip", "-selection", "clipboard", "-out").stdout == data
            except subprocess.TimeoutExpired:
                return False

        wait_for(clipboard_ready, 5)
        keyboard("ctrl+a", "ctrl+v")
        # The clipboard owner has to serve the WebKit process's asynchronous paste.
        yield
    finally:
        clip.terminate()
        clip.wait(timeout=5)


def launch(previous_pid=None):
    # The launched app can keep the launcher's stdout open for its entire session.
    subprocess.run(["gio", "launch", DESKTOP], stdout=NULL, stderr=NULL, timeout=10, check=True)

    def installed_window():
        windows = command("xdotool", "search", "--onlyvisible", "--name", "^Scratchtree$")
        for window in windows.stdout.decode("ascii").splitlines():
            result = command("xdotool", "getwindowpid", window)
            if result.returncode != 0:
                continue
            pid = int(result.stdout)
            if pid != previous_pid and Path(f"/proc/{pid}/exe").resolve() == Path(BINARY):
                command("xdotool", "windowactivate", "--sync", window, check=True)
                return pid
        return None

    return wait_for(installed_window)


def close(pid):
    keyboard("alt+F4")
    # A zombie has already exited but its launcher may not have reaped it yet.
    wait_for(lambda: not Path(f"/proc/{pid}/exe").exists())


class Desktop:
    def __init__(self):
        import gi

        gi.require_version("Atspi", "2.0")
        from gi.repository import Atspi, GLib

        self.api = Atspi
        self.glib_error = GLib.Error
        Atspi.init()
        Atspi.set_timeout(1_000, 3_000)
        self.desktop = Atspi.get_desktop(0)
        self.pid = None

    @staticmethod
    def children(node):
        for index in range(node.get_child_count()):
            child = node.get_child_at_index(index)
            if child is not None:
                yield child

    def find(self, predicate, root=None):
        """Look through only the launched app. The tree can change between calls."""
        if root is None:
            try:
                root = next(
                    node for node in self.children(self.desktop)
                    if node.get_process_id() == self.pid
                )
            except (StopIteration, self.glib_error):
                return None
        pending = [root]
        while pending:
            node = pending.pop()
            try:
                if predicate(node):
                    return node
                pending.extend(reversed(list(self.children(node))))
            except self.glib_error:
                continue
        return None

    def states(self, node, *names):
        states = node.get_state_set()
        return all(states.contains(getattr(self.api.StateType, name)) for name in names)

    @staticmethod
    def name(node):
        return (node.get_name() or "").strip()

    def value(self, node):
        iface = node.get_text_iface()
        if not iface:
            return ""
        # Accessible.get_text and Text.get_text have different signatures in GI.
        text = self.api.Text
        return (text.get_text(iface, 0, text.get_character_count(iface)) or "").strip()

    def control(self, name, *, button=False, editable=False, showing=False, root=None):
        return self.find(
            lambda node: self.name(node) == name
            and (
                not button
                or node.get_role() in (self.api.Role.PUSH_BUTTON, self.api.Role.TOGGLE_BUTTON)
            )
            and self.states(node, "VISIBLE", "ENABLED", "SENSITIVE")
            and (not showing or self.states(node, "SHOWING"))
            and (not editable or self.states(node, "EDITABLE")),
            root,
        )

    def press(self, name, root=None, *, button=True):
        node = wait_for(lambda: self.control(name, button=button, root=root))
        component = node.get_component_iface()
        if not self.states(node, "SHOWING"):
            component.scroll_to(self.api.ScrollType.ANYWHERE)
        action = node.get_action_iface()
        if action and action.get_n_actions() and action.do_action(0):
            return
        if not component.grab_focus():
            raise RuntimeError
        keyboard("Return")

    def fill(self, name, value, root=None):
        def field():
            return self.control(name, editable=True, root=root)

        node = wait_for(field)
        if not self.states(node, "FOCUSED") and not node.get_component_iface().grab_focus():
            raise RuntimeError
        wait_for(lambda: (node := field()) and self.states(node, "FOCUSED"))
        with paste(value):
            wait_for(lambda: (node := field()) and self.value(node) == value, 5)

    def text(self, exact, root=None):
        return self.find(
            lambda node: self.states(node, "VISIBLE")
            and (self.name(node) == exact or self.value(node) == exact),
            root,
        )

    def dialog(self, name):
        return self.find(
            lambda node: node.get_role() == self.api.Role.DIALOG
            and self.name(node) == name
            and self.states(node, "VISIBLE", "SHOWING"),
        )

    def paid(self, account):
        if self.control("Show Help & support", button=True):
            self.press("Show Help & support")
        trigger = wait_for(lambda: self.control("Account & plan", button=True))
        if not trigger.get_component_iface().grab_focus():
            raise RuntimeError
        wait_for(lambda: self.states(trigger, "FOCUSED"))
        keyboard("space")
        # WebKitGTK can expose a modal's contents without a named dialog node.
        # Both controls are unique within this installed application's window.
        wait_for(lambda: self.control("Close", button=True))
        wait_for(lambda: self.text(account) and self.text("Subscription active"), 90)
        self.press("Close")
        wait_for(lambda: not self.control("Close", button=True))

    def status(self):
        return self.find(
            lambda node: self.name(node) == "Editor status"
            and self.states(node, "VISIBLE"),
        )

    def synced(self):
        return (status := self.status()) and self.text("Up to date", status)

    def confirmation(self):
        status = self.status()
        if status is None:
            return None

        def confirmed(node):
            return (
                node.get_role() == self.api.Role.PARAGRAPH
                and self.states(node, "VISIBLE")
                and self.value(node).startswith("Last confirmed")
            )

        paragraph = self.find(confirmed, status)
        if paragraph is None:
            return None
        # WebKit may represent the nested time as embedded text or a child.
        timestamp = re.compile(r"\b\d\d:\d\d:\d\d\b")
        match = self.find(lambda node: bool(timestamp.search(self.value(node))), paragraph)
        return timestamp.search(self.value(match)).group() if match else None

    def note(self, value):
        stream = self.find(lambda node: self.name(node) == "Note stream")
        return stream and self.text(value, stream)


def verify_environment():
    if os.geteuid() == 0 or os.uname().machine != "x86_64":
        raise RuntimeError
    for path in (DESKTOP, BINARY):
        package = command("pacman", "-Qoq", path, check=True).stdout
        if package.strip() != b"scratchtree-preview":
            raise RuntimeError
    # Refuse an old handoff that could replay the previous operator's code.
    if any((PROBE / name).exists() for name in ("need-code", "code", "done")):
        raise RuntimeError
    if not PROBE.is_dir() or PROBE.stat().st_mode & 0o077:
        raise RuntimeError


def run():
    phase = "environment"
    try:
        report(phase)
        verify_environment()
        marker = os.environ["ARCH_PROBE_MARKER"]
        if not re.fullmatch(r"Arch staging sync [0-9]+-[0-9]+", marker):
            raise ValueError
        account = wait_for(lambda: private_input("account"), 90)
        remote_note = wait_for(lambda: private_input("remote-note"), 90)
        if "@" not in account or remote_note == marker:
            raise ValueError
        with tempfile.TemporaryDirectory(prefix="scratchtree-arch-paid-") as profile:
            os.environ["GDK_BACKEND"] = "x11"
            os.environ.pop("NO_AT_BRIDGE", None)
            for key in ("CACHE", "CONFIG", "DATA", "RUNTIME", "STATE"):
                path = Path(profile, key.lower())
                path.mkdir(mode=0o700)
                os.environ[f"XDG_{key}_{'DIR' if key == 'RUNTIME' else 'HOME'}"] = str(path)
            command(
                "gdbus", "call", "--session", "--dest", "org.a11y.Bus", "--object-path",
                "/org/a11y/bus", "--method", "org.freedesktop.DBus.Properties.Set",
                "org.a11y.Status", "IsEnabled", "<true>", check=True,
            )
            wm = subprocess.Popen(["openbox"], stdout=NULL, stderr=NULL)
            try:
                ui = Desktop()
                phase = "installed-desktop-launch"
                report(phase)
                ui.pid = launch()
                ui.press("Sign in / sign up")
                phase = "app-code-request"
                report(phase)
                dialog = wait_for(lambda: ui.dialog("Sign in to sync"))
                ui.fill("Email address", account, dialog)
                ui.press("Send code", dialog)
                wait_for(
                    lambda: ui.control("Email code", editable=True, showing=True, root=dialog),
                    90,
                )
                mark("need-code")
                report("code-field-ready")

                phase = "operator-code-handoff"
                code = wait_for(lambda: private_input("code"), 600)
                (PROBE / "code").unlink()
                phase = "sign-in"
                report(phase)
                ui.fill("Email code", code, dialog)
                del code
                ui.press("Verify code", dialog)
                wait_for(lambda: not ui.dialog("Sign in to sync"), 120)
                wait_for(lambda: ui.control("Sign out", button=True), 90)
                report("signed-in")

                phase = "initial-sync-and-remote-note"
                report(phase)
                if ui.control("Show Details", button=True):
                    ui.press("Show Details")
                wait_for(ui.synced, 120)
                wait_for(lambda: ui.note(remote_note), 60)
                if ui.note(marker):
                    raise RuntimeError
                report("remote-note-pulled")

                phase = "capture-and-server-confirmation"
                report(phase)
                ui.press("Sync details", ui.status(), button=False)
                baseline = wait_for(ui.confirmation)
                # The status timestamp is displayed with seconds precision.
                time.sleep(1.1)
                ui.fill("New note Markdown", marker)
                keyboard("Return")
                wait_for(lambda: ui.note(marker), 60)
                wait_for(
                    lambda: ui.synced()
                    and (current := ui.confirmation()) is not None
                    and current != baseline,
                    120,
                )
                report("new-note-confirmed-by-sync")

                phase = "paid-account"
                ui.paid(account)
                report("paid-subscription-verified")
                phase = "close-and-relaunch"
                report(phase)
                close(ui.pid)
                ui.pid = launch(previous_pid=ui.pid)
                wait_for(lambda: ui.control("Sign out", button=True), 90)
                if ui.dialog("Sign in to sync"):
                    raise RuntimeError
                phase = "persisted-paid-session-and-notes"
                report(phase)
                ui.paid(account)
                wait_for(ui.synced, 120)
                wait_for(lambda: ui.note(remote_note) and ui.note(marker), 60)
                close(ui.pid)
                mark("done")
                report("relaunched-with-paid-session-and-both-notes")
            finally:
                wm.terminate()
                wm.wait(timeout=5)
    except Exception as error:
        # The original error can contain names, note text, or other private input.
        frames = traceback.extract_tb(error.__traceback__)
        lines = [str(frame.lineno) for frame in frames if frame.filename == __file__]
        print("DRIVER:", " ".join(lines[-8:]), flush=True)
        report(f"failed-{phase}")
        return 1
    return 0


if __name__ == "__main__":
    os.umask(0o077)
    with open(os.devnull, "wb") as silent:
        os.dup2(silent.fileno(), 2)
        raise SystemExit(run())
