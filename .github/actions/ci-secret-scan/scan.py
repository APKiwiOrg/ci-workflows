import hashlib
import http.client
import os
from pathlib import Path
import platform
import re
import shutil
import socket
import ssl
import subprocess
import sys
import tarfile
import tempfile
import time
import urllib.error
import urllib.request

VERSION = "8.30.1"
# Gitleaks also exits 1 on its own errors, such as an unreadable config, so findings get a code of their own.
LEAKS_FOUND = 99
# From the release's checksums file. Update the version and every checksum together.
CHECKSUMS = {
    "linux_x64": "551f6fc83ea457d62a0d98237cbad105af8d557003051f41f3e7ca7b3f2470eb",
    "linux_arm64": "e4a487ee7ccd7d3a7f7ec08657610aa3606637dab924210b3aee62570fb4b080",
}


# What gitleaks itself passes to git log when it gets no options.
HISTORY = ["--full-history", "--all"]
LOG_OPTIONS = [*HISTORY, "--diff-filter=tuxdb"]
# Gitleaks 8.30.1 writes git's errors to its log and still exits 0, so this stands in for git and keeps the exit codes
# of git log.
RECORDING_GIT = """#!/bin/sh
"$REAL_GIT" "$@"
status=$?
case " $* " in *" log "*) echo "$status" >>"$GIT_LOG_EXITS" ;; esac
exit "$status"
"""


class ScanError(Exception):
    pass


def named_types(binary_types):
    for extension in binary_types.split():
        if not re.fullmatch(r"[a-z0-9]+", extension):
            raise ScanError(f"binary-types takes lowercase file extensions without a dot, not {extension!r}.")
    return binary_types.split()


def git_lines(workspace, *args, data=None, env=None):
    result = subprocess.run(["git", *args], cwd=workspace, input=data, capture_output=True, text=True, env=env)
    if result.returncode:
        command = args[2] if args[0] == "-c" else args[0]
        raise ScanError(f"git {command} failed: {' '.join(result.stderr.split())[-300:]}")
    return result.stdout.splitlines()


def file_versions(workspace, *revisions, paths):
    """The path of every file version in the history, by its blob, deleted ones included."""
    versions = {}
    # With -c a merge lists the files that differ from all its parents, which no other commit holds.
    for line in git_lines(workspace, "log", "-c", *revisions, "--raw", "--no-abbrev", "--no-renames", "--format=", "--", *paths):
        change, _, path = line.partition("\t")
        fields = change.lstrip(":").split()
        # One colon for each parent, then a mode and a blob for each parent and for the commit itself.
        sides = len(change) - len(change.lstrip(":")) + 1
        for mode, blob in zip(fields[:sides], fields[sides:2 * sides]):
            # A submodule's commit belongs to another repository.
            if blob.strip("0") and mode != "160000":
                versions[blob] = path
    return versions


def absent_objects(workspace, names, env):
    listed = git_lines(workspace, "cat-file", "--batch-check", data="".join(f"{name}\n" for name in names), env=env)
    return [line.split()[0] for line in listed if line.endswith(" missing")]


def fetch_blobs(workspace, blobs, env):
    """Fetch in one request what a checkout with filter: blob:none left out of these."""
    absent = absent_objects(workspace, blobs, env)
    if absent:
        # Without this option git tells the server which commits it has, and the server may then leave out their files.
        git_lines(workspace, "-c", "fetch.negotiationAlgorithm=noop", "fetch", "origin", "--no-tags", "--no-write-fetch-head",
                  "--filter=blob:none", "--stdin", data="".join(f"{blob}\n" for blob in absent))
        absent = absent_objects(workspace, absent, env)
    if absent:
        raise ScanError(f"{len(absent)} file versions are missing from the checkout, so the scan would not cover them.")


def text_blobs(workspace, blobs, env):
    """Those that git prints as text: it calls a file binary by a zero byte in its first 8000."""
    text = []
    with tempfile.TemporaryFile() as names:
        names.write("".join(f"{blob}\n" for blob in blobs).encode())
        names.seek(0)
        with subprocess.Popen(["git", "cat-file", "--batch", "--buffer"], cwd=workspace, env=env, stdin=names,
                              stdout=subprocess.PIPE) as process:
            for blob in blobs:
                header = process.stdout.readline().split()
                if len(header) != 3 or header[1] != b"blob":
                    raise ScanError(f"git cat-file did not give file version {blob}.")
                left = int(header[2])
                head = process.stdout.read(min(left, 8000))
                left -= len(head)
                while left and (part := process.stdout.read(min(left, 1 << 20))):
                    left -= len(part)
                if left or process.stdout.read(1) != b"\n":
                    raise ScanError(f"git cat-file stopped within file version {blob}.")
                if head and b"\0" not in head:
                    text.append(blob)
        if process.returncode:
            raise ScanError(f"git cat-file exited with code {process.returncode}.")
    return text


def require_binary(workspace, types, checked_at, env):
    """Refuse a text file with the extension of a binary type, since the scan leaves its path out."""
    checked = checked_at.split()
    if not all(re.fullmatch(r"[0-9a-f]{40}", commit) for commit in checked):
        raise ScanError("binary-types-checked-at takes full commit shas.")
    # The tip of a deleted branch is gone with its history, so it leaves nothing out.
    gone = absent_objects(workspace, checked, env)
    if gone:
        print(f"Not in this checkout, so take it out of binary-types-checked-at: {', '.join(gone)}.", flush=True)
    versions = file_versions(workspace, *HISTORY, *(f"^{commit}" for commit in checked if commit not in gone),
                             paths=[f":(icase)*.{extension}" for extension in types])
    fetch_blobs(workspace, sorted(versions), env)
    text = sorted({versions[blob] for blob in text_blobs(workspace, sorted(versions), env)})
    if text:
        raise ScanError(f"The scan leaves out the type of {', '.join(text[:5])}, but the history holds a text version. Give the "
                        "file another extension and take that version out of the branch, or take the type out of binary-types.")
    print(f"Checked {len(versions)} versions of files the scan leaves out. Each is binary.", flush=True)


def require_full_checkout(workspace):
    inside = subprocess.run(["git", "rev-parse", "--is-inside-work-tree"], cwd=workspace,
                            capture_output=True, text=True)
    if inside.returncode or inside.stdout.strip() != "true":
        raise ScanError("The workspace is not a Git work tree. Check out with fetch-depth: 0.")

    shallow = subprocess.run(["git", "rev-parse", "--is-shallow-repository"], cwd=workspace,
                             capture_output=True, text=True)
    if shallow.returncode or shallow.stdout.strip() != "false":
        raise ScanError("Git history is shallow or unreadable. Check out with fetch-depth: 0.")


def platform_asset(system, machine):
    if system == "Linux":
        if machine in ("x86_64", "amd64"):
            return "linux_x64"
        if machine in ("aarch64", "arm64"):
            return "linux_arm64"
    raise ScanError(f"Unsupported gitleaks platform: {system} {machine}. Use a Linux x64 or arm64 runner.")


def download_archive(asset, archive, *, opener=urllib.request.urlopen, sleep=time.sleep):
    url = f"https://github.com/gitleaks/gitleaks/releases/download/v{VERSION}/gitleaks_{VERSION}_{asset}.tar.gz"
    for attempt in range(3):
        try:
            with opener(url, timeout=20) as response, archive.open("wb") as target:
                shutil.copyfileobj(response, target)
                expected = response.headers.get("Content-Length")
                received = target.tell()
            if not (expected or "").isdigit() or received == int(expected):
                return
            reason = f"received {received} of {expected} bytes"
        except urllib.error.HTTPError as error:
            reason = f"HTTP {error.code}"
            error.close()
            if not 500 <= error.code < 600:
                break
        except urllib.error.URLError as error:
            reason = str(error.reason)
            if isinstance(error.reason, ssl.SSLCertVerificationError):
                break
        # socket.timeout is a separate class before Python 3.10.
        except (ConnectionError, socket.timeout, TimeoutError, http.client.IncompleteRead) as error:
            reason = str(error) or type(error).__name__
        if attempt < 2:
            sleep(2)
    raise ScanError(f"Could not download gitleaks {asset} ({reason}). Check access to GitHub Releases.")


def verify_checksum(archive, asset, expected):
    digest = hashlib.sha256()
    with archive.open("rb") as source:
        for block in iter(lambda: source.read(1024 * 1024), b""):
            digest.update(block)
    actual = digest.hexdigest()
    if actual != expected:
        raise ScanError(f"Gitleaks {asset} checksum mismatch: expected {expected}, got {actual}. "
                        "Verify the release archive and its pinned checksum.")


def extract_binary(archive, binary):
    try:
        with tarfile.open(archive, "r:gz") as release:
            member = release.getmember("gitleaks")
            if not member.isfile():
                raise ScanError("The gitleaks archive member is not a regular file. Verify the pinned release archive.")
            with release.extractfile(member) as source, binary.open("wb") as target:
                shutil.copyfileobj(source, target)
    except (KeyError, tarfile.TarError, EOFError) as error:
        raise ScanError("The archive lacks a readable gitleaks binary. Verify the pinned release archive.") from error
    binary.chmod(0o755)


def main(workspace=None, *, binary_types="", checked_at="", download=download_archive, checksums=CHECKSUMS):
    workspace = Path.cwd() if workspace is None else workspace.resolve()
    try:
        require_full_checkout(workspace)
        types = named_types(binary_types)
        asset = platform_asset(platform.system(), platform.machine())
        temp_root = Path(os.environ.get("RUNNER_TEMP") or tempfile.gettempdir()).resolve()
        if temp_root == workspace or workspace in temp_root.parents:
            raise ScanError("Set RUNNER_TEMP to a temporary directory outside the workspace.")

        with tempfile.TemporaryDirectory(prefix="ci-secret-scan-", dir=temp_root) as directory:
            archive = Path(directory) / "gitleaks.tar.gz"
            binary = Path(directory) / "gitleaks"
            download(asset, archive)
            verify_checksum(archive, asset, checksums[asset])
            extract_binary(archive, binary)
            # A file version that is missing after all fails the scan, where git would fetch each one by itself.
            env = {**os.environ, "GIT_NO_LAZY_FETCH": "1"}
            exits = Path(directory) / "git-log-exits"
            recorder = Path(directory) / "bin/git"
            recorder.parent.mkdir()
            recorder.write_text(RECORDING_GIT)
            recorder.chmod(0o755)
            scan_env = {**env, "PATH": f"{recorder.parent}{os.pathsep}{env.get('PATH', os.defpath)}",
                        "REAL_GIT": shutil.which("git") or "git", "GIT_LOG_EXITS": str(exits)}
            options = []
            if types:
                require_binary(workspace, types, checked_at, env)
                # Gitleaks splits its log options at spaces, so no path holds one.
                paths = [".", *(f":(exclude,icase)*.{extension}" for extension in types)]
                # Deleted versions too: git log compares them with the new files to find renames.
                fetch_blobs(workspace, sorted(file_versions(workspace, *HISTORY, paths=paths)), env)
                options = ["--log-opts", " ".join([*LOG_OPTIONS, "--", *paths])]
            result = subprocess.run([str(binary), "git", "--redact", "--no-banner", "--verbose",
                                     "--exit-code", str(LEAKS_FOUND), *options, "."], cwd=workspace, env=scan_env)
            if result.returncode == LEAKS_FOUND:
                raise ScanError("Gitleaks found secrets. Rotate any real secret. For a proven false positive, add "
                                "gitleaks:allow inline or put its exact historical fingerprint in .gitleaksignore. "
                                "Never ignore a whole path.")
            if result.returncode != 0:
                raise ScanError(f"Gitleaks exited with code {result.returncode}. Check the scan output for the failure.")
            ended = exits.read_text().split() if exits.exists() else []
            if not ended or set(ended) != {"0"}:
                raise ScanError(f"Gitleaks did not read the whole history: git log exited with {', '.join(ended) or 'nothing'}. "
                                "Check the git errors in the scan output.")
    except OSError as error:
        return refuse(f"Could not run the secret scan ({error}). Check Git and the runner's temporary storage.")
    except ScanError as error:
        return refuse(str(error))
    return 0


def refuse(message):
    escaped = message.replace("%", "%25").replace("\r", "%0D").replace("\n", "%0A")
    print(f"::error::{escaped}", file=sys.stderr)
    return 1


if __name__ == "__main__":
    sys.exit(main(binary_types=os.environ.get("BINARY_TYPES", ""), checked_at=os.environ.get("BINARY_TYPES_CHECKED_AT", "")))
