#!/usr/bin/env python3
"""Deliver disposable staging input to one Arch Preview workflow attempt."""

import argparse
import base64
from dataclasses import dataclass
from datetime import datetime
import getpass
import hashlib
import io
import json
import os
from pathlib import Path
import re
import stat
import subprocess
import sys
from tempfile import TemporaryDirectory
import time
from urllib.parse import quote, urlencode
import warnings
import zipfile


WORKFLOW = "arch-preview.yml"
FIELDS = {
    "config": ("database", "accountUrl", "account", "remote-note"),
    "code": ("code",),
}
CONFIG_KEYS = ("database", "accountUrl", "identity", "remoteNote")
MAX_CONFIG_BYTES = 4096
MAX_VALUE_BYTES = 253
RSA_BYTES = 384
MAX_ARTIFACT_BYTES = 8192
RUN_NUMBER = r"[1-9][0-9]{0,19}"
TARGET = rf"{RUN_NUMBER}-{RUN_NUMBER}"
DNS_LABEL = r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?"
DNS_NAME = rf"(?:{DNS_LABEL}\.)+[a-z]{{2,63}}"


class InputError(Exception):
    """An operator-facing error that contains no input values."""


@dataclass(frozen=True)
class Run:
    repo: str
    run_id: str
    attempt: str
    ref: str
    sha: str

    def __post_init__(self):
        if not (
            re.fullmatch(r"[a-zA-Z0-9-]+/[a-zA-Z0-9_.-]+", self.repo)
            and re.fullmatch(TARGET, self.target)
            and re.fullmatch(r"[a-zA-Z0-9_./-]{1,200}", self.ref)
            and re.fullmatch(r"[a-f0-9]{40}", self.sha)
        ):
            raise InputError("Invalid workflow run coordinates.")

    @property
    def target(self):
        return f"{self.run_id}-{self.attempt}"

    @property
    def api(self):
        return f"repos/{self.repo}/actions"


def command(args, error, data=b""):
    try:
        result = subprocess.run(args, input=data, capture_output=True, timeout=25, check=True)
    except (OSError, subprocess.SubprocessError):
        raise InputError(error) from None
    return result.stdout


def api_bytes(path):
    # Only retry read requests. Dispatching input twice would create two artifacts.
    for attempt in range(3):
        try:
            result = subprocess.run(
                ["gh", "api", "--hostname", "github.com", path],
                capture_output=True, timeout=25,
            )
        except subprocess.TimeoutExpired:
            pass
        else:
            if result.returncode == 0:
                return result.stdout
            status = re.search(rb"HTTP (\d{3})", result.stderr)
            if status and int(status[1]) < 500 and int(status[1]) not in (408, 429):
                break
        if attempt < 2:
            time.sleep(2 ** attempt)
    raise InputError("GitHub API request failed.")


def api_json(path):
    return json.loads(api_bytes(path))


def private_directory(path):
    path.mkdir(mode=0o700, exist_ok=True)
    info = path.lstat()
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
        raise InputError("Use a private directory owned by the current user.")


def write_private(path, data):
    descriptor = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(descriptor, "wb") as handle:
        handle.write(data)


def create_keys(private, public):
    if private.resolve().is_relative_to(public.resolve()) or public.resolve().is_relative_to(
        private.resolve()
    ):
        raise InputError("Use separate directories for private and public keys.")
    private_directory(private)
    public.mkdir(mode=0o700, exist_ok=True)
    private_key = private / "private.pem"
    write_private(
        private_key,
        command(["openssl", "genpkey", "-algorithm", "RSA", "-pkeyopt", "rsa_keygen_bits:3072"],
                "Could not generate the ephemeral key."),
    )
    write_private(
        public / "public.pem",
        command(["openssl", "pkey", "-in", str(private_key), "-pubout"],
                "Could not export the ephemeral public key."),
    )


def validate_values(phase, values):
    if len(values) != len(FIELDS[phase]) or any(
        not value or len(value) > MAX_VALUE_BYTES for value in values
    ):
        raise InputError("Staging input is empty or exceeds its size limit.")
    if phase == "code":
        if not re.fullmatch(rb"[a-zA-Z0-9]{6,12}", values[0]):
            raise InputError("Enter the code using 6 to 12 ASCII letters or digits.")
        return values

    database, account_url, identity, note = (value.decode("utf-8") for value in values)
    account_host = account_url.removeprefix("https://").removesuffix("/")
    if not (
        re.fullmatch(rf"https://{DNS_LABEL}\.dexie\.cloud/?", database)
        and database.rstrip("/") != "https://z9hvfxrwq.dexie.cloud"
        and re.fullmatch(rf"https://{DNS_NAME}/?", account_url)
        and account_host not in {
            "scratchtree.netlify.app",
            "app.scratchtree.barbajoe.tech",
            "scratchtree.barbajoe.tech",
        }
        and not account_host.endswith(("--scratchtree.netlify.app", ".dexie.cloud"))
    ):
        raise InputError("Use isolated HTTPS staging origins.")
    if not re.fullmatch(rf"[a-zA-Z0-9_.-]+\+[a-zA-Z0-9_.+%-]+@{DNS_NAME}", identity):
        raise InputError("Use the designated disposable plus-address.")
    if not note.strip() or not note.isprintable():
        raise InputError("Use one printable line of synthetic note text.")
    return values


def unique_object(pairs):
    result = dict(pairs)
    if len(pairs) != len(result):
        raise InputError("The staging config contains duplicate fields.")
    return result


def parse_plaintext(phase, data):
    if phase == "code":
        return validate_values(phase, (data.removesuffix(b"\n").removesuffix(b"\r"),))
    if len(data) > MAX_CONFIG_BYTES:
        raise InputError("The staging config exceeds its size limit.")
    parsed = json.loads(data, object_pairs_hook=unique_object)
    if (
        not isinstance(parsed, dict)
        or set(parsed) != set(CONFIG_KEYS)
        or not all(isinstance(value, str) for value in parsed.values())
    ):
        raise InputError("Expected database, accountUrl, identity, and remoteNote strings.")
    return validate_values(phase, tuple(parsed[key].encode() for key in CONFIG_KEYS))


def rsa(run, phase, field, key, value, encrypt):
    # OAEP labels prevent ciphertext from being replayed against another run or field.
    context = json.dumps(["arch-input-v1", run.repo.lower(), run.target, run.ref, run.sha, phase, field])
    label = hashlib.sha256(context.encode()).hexdigest()
    args = ["openssl", "pkeyutl", "-inkey", str(key)]
    args.extend(["-encrypt", "-pubin"] if encrypt else ["-decrypt"])
    return command(
        [
            *args,
            "-pkeyopt", "rsa_padding_mode:oaep",
            "-pkeyopt", "rsa_oaep_md:sha256",
            "-pkeyopt", "rsa_mgf1_md:sha256",
            "-pkeyopt", f"rsa_oaep_label:{label}",
        ],
        "Could not seal or open the input for this workflow attempt.",
        value,
    )


def ciphertext_parts(phase, sealed):
    parts = sealed.split(".")
    if len(parts) != len(FIELDS[phase]) or any(
        not re.fullmatch(r"[A-Za-z0-9+/]{512}", part) for part in parts
    ):
        raise InputError("Invalid sealed workflow input.")
    return tuple(base64.b64decode(part, validate=True) for part in parts)


def seal(run, phase, key, values):
    validate_values(phase, values)
    sealed = ".".join(
        base64.b64encode(rsa(run, phase, field, key, value, encrypt=True)).decode("ascii")
        for field, value in zip(FIELDS[phase], values)
    )
    ciphertext_parts(phase, sealed)
    return sealed


def unseal(run, phase, key, sealed):
    parts = ciphertext_parts(phase, sealed)
    return validate_values(phase, tuple(
        rsa(run, phase, field, key, part, encrypt=False)
        for field, part in zip(FIELDS[phase], parts)
    ))


def open_and_store(run, phase, private, key, sealed):
    values = unseal(run, phase, key, sealed)
    for field, value in zip(FIELDS[phase], values):
        write_private(private / field, value)


def exact_file(archive, filename, limit):
    with zipfile.ZipFile(io.BytesIO(archive)) as bundle:
        files = bundle.infolist()
        if (
            len(files) != 1
            or files[0].filename != filename
            or not 0 < files[0].file_size <= limit
        ):
            raise InputError("The workflow artifact has an invalid file or size.")
        with bundle.open(files[0]) as payload:
            result = payload.read(limit + 1)
        if not 0 < len(result) <= limit:
            raise InputError("The workflow artifact exceeds its file-size limit.")
        return result


def artifact_bytes(run, artifact, filename, limit):
    if not 0 < artifact["size_in_bytes"] <= MAX_ARTIFACT_BYTES:
        raise InputError("The workflow artifact exceeds its archive-size limit.")
    artifact_id = str(artifact["id"])
    if not re.fullmatch(RUN_NUMBER, artifact_id):
        raise InputError("Invalid workflow artifact identifier.")
    archive = api_bytes(f"{run.api}/artifacts/{artifact_id}/zip")
    if len(archive) > MAX_ARTIFACT_BYTES or (
        artifact["digest"] != "sha256:" + hashlib.sha256(archive).hexdigest()
    ):
        raise InputError("The workflow artifact failed its digest or size check.")
    return exact_file(archive, filename, limit)


def timestamp(value):
    return datetime.fromisoformat(value.replace("Z", "+00:00"))


def same_workflow(run, metadata, workflow_id, actor, repo_id):
    return (
        metadata["workflow_id"] == workflow_id
        and str(metadata["actor"]["id"]) == actor
        and str(metadata["triggering_actor"]["id"]) == actor
        and metadata["head_branch"] == run.ref
        and metadata["head_sha"] == run.sha
        and metadata["repository"]["id"] == repo_id
        and metadata["head_repository"]["id"] == repo_id
        and metadata["event"] == "workflow_dispatch"
    )


def active_run(run, actor):
    workflow_id = api_json(f"{run.api}/workflows/{WORKFLOW}")["id"]
    metadata = api_json(f"{run.api}/runs/{run.run_id}")
    repo_id = metadata["repository"]["id"]
    if (
        metadata["repository"]["full_name"].lower() != run.repo.lower()
        or not same_workflow(run, metadata, workflow_id, actor, repo_id)
        or str(metadata["id"]) != run.run_id
        or str(metadata["run_attempt"]) != run.attempt
        or metadata["status"] != "in_progress"
    ):
        raise InputError("The exact workflow attempt is not active for this operator and commit.")
    return workflow_id, repo_id, timestamp(metadata["run_started_at"])


def matching_artifacts(run, name, repo_id, since, run_id=None):
    route = f"/runs/{run_id}" if run_id else ""
    query = urlencode({"name": name, "per_page": 100})
    listing = api_json(f"{run.api}{route}/artifacts?{query}")
    if listing["total_count"] > 100:
        raise InputError("Too many matching workflow artifacts.")
    for artifact in listing["artifacts"]:
        source = artifact["workflow_run"]
        if (
            artifact["name"] == name and not artifact["expired"] and source
            and source["repository_id"] == repo_id and source["head_repository_id"] == repo_id
            and source["head_branch"] == run.ref and source["head_sha"] == run.sha
            and (run_id is None or str(source["id"]) == run_id)
            and timestamp(artifact["created_at"]) >= since
        ):
            yield artifact


def operator_data(phase, file):
    if file is not None:
        if phase != "config":
            raise InputError("Enter the code through standard input.")
        descriptor = os.open(file, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        with os.fdopen(descriptor, "rb") as handle:
            info = os.fstat(handle.fileno())
            if (
                not stat.S_ISREG(info.st_mode)
                or info.st_uid != os.getuid()
                or info.st_mode & 0o077
            ):
                raise InputError("Use a private config file owned by the current user.")
            return parse_plaintext(phase, handle.read(MAX_CONFIG_BYTES + 1))
    if phase == "code" and sys.stdin.isatty():
        with warnings.catch_warnings():
            warnings.simplefilter("error", getpass.GetPassWarning)
            return parse_plaintext(phase, getpass.getpass("Dexie code (hidden): ").encode())
    return parse_plaintext(phase, sys.stdin.buffer.read(MAX_CONFIG_BYTES + 1))


def send(run, phase, file):
    actor = str(api_json("user")["id"])
    _, repo_id, started = active_run(run, actor)
    name = f"arch-input-key-{run.target}"
    artifacts = list(matching_artifacts(run, name, repo_id, started, run_id=run.run_id))
    if len(artifacts) != 1:
        raise InputError("The public key for this exact workflow attempt is unavailable.")
    public_key = artifact_bytes(run, artifacts[0], "public.pem", 1024)
    values = operator_data(phase, file)
    with TemporaryDirectory() as directory:
        key = Path(directory) / "public.pem"
        write_private(key, public_key)
        sealed = seal(run, phase, key, values)
    active_run(run, actor)
    branch = quote(run.ref, safe="/")
    head = api_json(f"repos/{run.repo}/git/ref/heads/{branch}")
    if head["object"]["sha"] != run.sha:
        raise InputError("The branch advanced after the exact workflow attempt started.")
    command(
        ["gh", "workflow", "run", WORKFLOW, "--repo", f"github.com/{run.repo}", "--ref", run.ref,
         "--json"],
        "GitHub could not dispatch the sealed input.",
        json.dumps({
            "arch_input_target": run.target,
            "arch_input_phase": phase,
            "arch_input_ciphertext": sealed,
        }).encode(),
    )
    print(f"Sent sealed {phase} input to workflow attempt {run.target}.")


def relay(directory):
    target = os.environ["ARCH_INPUT_TARGET"]
    phase = os.environ["ARCH_INPUT_PHASE"]
    sealed = os.environ["ARCH_INPUT_CIPHERTEXT"]
    if not re.fullmatch(TARGET, target) or phase not in FIELDS:
        raise InputError("Invalid target workflow attempt or input phase.")
    ciphertext_parts(phase, sealed)
    directory.mkdir(mode=0o700, exist_ok=True)
    write_private(directory / "sealed.txt", sealed.encode("ascii"))


def receive(run, phase, directory, timeout):
    private_directory(directory)
    actor = os.environ["GITHUB_ACTOR_ID"]
    workflow_id, repo_id, started = active_run(run, actor)
    deadline = time.monotonic() + timeout
    name = f"arch-input-{run.target}-{phase}"
    while time.monotonic() < deadline:
        artifacts = matching_artifacts(run, name, repo_id, started)
        for artifact in sorted(artifacts, key=lambda entry: entry["id"], reverse=True):
            source_id = str(artifact["workflow_run"]["id"])
            if source_id == run.run_id or not re.fullmatch(RUN_NUMBER, source_id):
                continue
            source = api_json(f"{run.api}/runs/{source_id}")
            if (
                same_workflow(run, source, workflow_id, actor, repo_id)
                and source["conclusion"] == "success"
                and source["run_attempt"] == 1
                and timestamp(source["created_at"]) >= started
            ):
                sealed = artifact_bytes(run, artifact, "sealed.txt", 2048 + 3)
                open_and_store(run, phase, directory, directory / "private.pem", sealed.decode("ascii"))
                print(f"Received sealed {phase} input.")
                return
        time.sleep(min(10, max(0, deadline - time.monotonic())))
    raise InputError(f"Timed out waiting for sealed {phase} input.")


def main():
    root = argparse.ArgumentParser(description=__doc__)
    subcommands = root.add_subparsers(dest="mode", required=True)
    key = subcommands.add_parser("key")
    key.add_argument("private", type=Path)
    key.add_argument("public", type=Path)
    relay_cli = subcommands.add_parser("relay")
    relay_cli.add_argument("directory", type=Path)
    receive_cli = subcommands.add_parser("receive")
    receive_cli.add_argument("phase", choices=FIELDS)
    receive_cli.add_argument("directory", type=Path)
    receive_cli.add_argument("--timeout", type=int, required=True)
    send_cli = subcommands.add_parser("send")
    send_cli.add_argument("phase", choices=FIELDS)
    for argument in ("repo", "run-id", "attempt", "ref", "sha"):
        send_cli.add_argument(f"--{argument}", required=True)
    send_cli.add_argument("--file", type=Path)
    args = root.parse_args()
    if args.mode == "key":
        create_keys(args.private, args.public)
    elif args.mode == "relay":
        relay(args.directory)
    elif args.mode == "receive":
        if not 1 <= args.timeout <= 1800:
            raise InputError("Set an input timeout between 1 and 1800 seconds.")
        receive(
            Run(*(os.environ[f"GITHUB_{key}"] for key in
                  ("REPOSITORY", "RUN_ID", "RUN_ATTEMPT", "REF_NAME", "SHA"))),
            args.phase, args.directory, args.timeout,
        )
    else:
        send(Run(args.repo, args.run_id, args.attempt, args.ref, args.sha), args.phase, args.file)


if __name__ == "__main__":
    try:
        main()
    except InputError as error:
        sys.exit(str(error))
    except (OSError, ValueError, KeyError, TypeError, EOFError, AttributeError, zipfile.BadZipFile,
            getpass.GetPassWarning):
        sys.exit("Could not use staging input or workflow metadata.")
