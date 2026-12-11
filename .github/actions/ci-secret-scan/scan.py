import hashlib
import http.client
import os
from pathlib import Path
import platform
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


class ScanError(Exception):
    pass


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


def main(workspace=None, *, download=download_archive, checksums=CHECKSUMS):
    workspace = Path.cwd() if workspace is None else workspace.resolve()
    try:
        require_full_checkout(workspace)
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
            result = subprocess.run([str(binary), "git", "--redact", "--no-banner", "--verbose",
                                     "--exit-code", str(LEAKS_FOUND), "."], cwd=workspace)
            if result.returncode == LEAKS_FOUND:
                raise ScanError("Gitleaks found secrets. Rotate any real secret. For a proven false positive, add "
                                "gitleaks:allow inline or put its exact historical fingerprint in .gitleaksignore. "
                                "Never ignore a whole path.")
            if result.returncode != 0:
                raise ScanError(f"Gitleaks exited with code {result.returncode}. Check the scan output for the failure.")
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
    sys.exit(main())
