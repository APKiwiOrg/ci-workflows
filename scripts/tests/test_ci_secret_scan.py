import contextlib
import gzip
import hashlib
import importlib.util
import io
import os
from pathlib import Path
import ssl
import subprocess
import tarfile
import tempfile
import unittest
from unittest.mock import Mock, patch
import http.client
import urllib.error

SCRIPT = Path(__file__).resolve().parents[2] / ".github/actions/ci-secret-scan/scan.py"
_spec = importlib.util.spec_from_file_location("ci_secret_scan", SCRIPT)
scan = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(scan)


def release_archive(binary=b"#!/bin/sh\nexit 0\n", member_type=tarfile.REGTYPE):
    data = io.BytesIO()
    with tarfile.open(fileobj=data, mode="w") as archive:
        other = tarfile.TarInfo("other")
        other.size = len(binary)
        archive.addfile(other, io.BytesIO(binary))
        if member_type == tarfile.REGTYPE:
            member = tarfile.TarInfo("gitleaks")
            member.size = len(binary)
            archive.addfile(member, io.BytesIO(binary))
        elif member_type == tarfile.SYMTYPE:
            member = tarfile.TarInfo("gitleaks")
            member.type = member_type
            member.linkname = other.name
            archive.addfile(member)
    return gzip.compress(data.getvalue(), mtime=0)


class CheckoutScanTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()
        self.runner = self.root / "runner"
        self.home = self.root / "home"
        self.workspace = self.root / "workspace"
        for folder in (self.runner, self.home, self.workspace):
            folder.mkdir()

        env = {key: value for key, value in os.environ.items() if not key.startswith("GIT_")}
        env.update({
            "HOME": str(self.home),
            "RUNNER_TEMP": str(self.runner),
            "GIT_CONFIG_GLOBAL": os.devnull,
            "GIT_CONFIG_NOSYSTEM": "1",
            "GIT_AUTHOR_DATE": "2026-01-01T00:00:00Z",
            "GIT_COMMITTER_DATE": "2026-01-01T00:00:00Z",
        })
        git_env = patch.dict(os.environ, env, clear=True)
        git_env.start()
        self.addCleanup(git_env.stop)
        self.git("init", "--quiet")
        self.git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "--quiet",
                 "--allow-empty", "-m", "Fixture")

    def git(self, *args):
        subprocess.run(["git", *args], cwd=self.workspace, check=True, capture_output=True, text=True)

    def run_scan(self, body, *, workspace=None, digest=None, download=None):
        if download is None:
            download = Mock(side_effect=lambda asset, archive: archive.write_bytes(body))
        if digest is None:
            digest = hashlib.sha256(body).hexdigest()
        errors = io.StringIO()
        with patch.object(scan.platform, "system", return_value="Linux"), \
                patch.object(scan.platform, "machine", return_value="x86_64"), contextlib.redirect_stderr(errors):
            status = scan.main(workspace or self.workspace, download=download, checksums={"linux_x64": digest})
        self.assertEqual(list(self.runner.iterdir()), [])
        return status, errors.getvalue()

    def assert_scan_refused(self, result, message):
        status, errors = result
        self.assertEqual(status, 1)
        self.assertEqual(len(errors.splitlines()), 1)
        self.assertTrue(errors.startswith("::error::"), errors)
        self.assertIn(message, errors)

    def test_shallow_clone_is_refused_before_download(self):
        full = self.root / "full"
        shallow = self.root / "shallow"
        self.git("clone", "--quiet", self.workspace.as_uri(), str(full))
        self.git("clone", "--quiet", "--depth", "1", self.workspace.as_uri(), str(shallow))
        body = release_archive()
        download = Mock(side_effect=lambda asset, archive: archive.write_bytes(body))
        self.assertEqual(self.run_scan(body, workspace=full, download=download), (0, ""))
        download.assert_called_once()
        download.reset_mock(side_effect=True)
        download.side_effect = AssertionError("a shallow checkout reached the download")
        self.assert_scan_refused(self.run_scan(body, workspace=shallow, download=download), "fetch-depth: 0")
        download.assert_not_called()

    def test_checksum_mismatch_is_refused_before_opening_archive(self):
        body = release_archive(b"#!/bin/sh\ntouch scanner-ran\n")
        actual = hashlib.sha256(body).hexdigest()
        wrong = "0" * 64
        marker = self.workspace / "scanner-ran"
        with patch.object(scan.tarfile, "open", wraps=tarfile.open) as open_archive:
            status, errors = self.run_scan(body, digest=wrong)
            self.assert_scan_refused((status, errors), f"linux_x64 checksum mismatch: expected {wrong}, got {actual}")
            open_archive.assert_not_called()
        self.assertFalse(marker.exists())
        self.assertEqual(self.run_scan(body, digest=actual), (0, ""))
        self.assertTrue(marker.is_file())

    def test_exit_zero_passes(self):
        self.assertEqual(self.run_scan(release_archive()), (0, ""))

    def test_findings_exit_explains_leak_remediation(self):
        exit_with_requested_code = (b"#!/bin/sh\nwhile [ $# -gt 0 ]; do\n"
                                    b"  if [ \"$1\" = --exit-code ]; then exit \"$2\"; fi\n  shift\ndone\nexit 0\n")
        result = self.run_scan(release_archive(exit_with_requested_code))
        self.assert_scan_refused(result, "Rotate")
        for instruction in ("gitleaks:allow", "exact historical fingerprint", ".gitleaksignore", "Never ignore a whole path"):
            self.assertIn(instruction, result[1])

    def test_gitleaks_error_exit_names_the_code(self):
        result = self.run_scan(release_archive(b"#!/bin/sh\nexit 1\n"))
        self.assert_scan_refused(result, "code 1")
        self.assertNotIn("Rotate", result[1])


class PlatformTests(unittest.TestCase):
    def test_linux_assets_cover_runner_architectures(self):
        for machine, asset in (("x86_64", "linux_x64"), ("amd64", "linux_x64"),
                               ("aarch64", "linux_arm64"), ("arm64", "linux_arm64")):
            with self.subTest(machine=machine):
                self.assertEqual(scan.platform_asset("Linux", machine), asset)

    def test_unsupported_platform_names_the_os_and_machine(self):
        with self.assertRaisesRegex(scan.ScanError, "Darwin x86_64"):
            scan.platform_asset("Darwin", "x86_64")


class ArchiveTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.archive = self.root / "release.tar.gz"
        self.binary = self.root / "gitleaks"

    def test_only_the_regular_gitleaks_member_is_extracted(self):
        binary = b"#!/bin/sh\nexit 0\n"
        self.archive.write_bytes(release_archive(binary))
        scan.extract_binary(self.archive, self.binary)
        self.assertEqual(self.binary.read_bytes(), binary)
        self.assertEqual(self.binary.stat().st_mode & 0o777, 0o755)
        self.assertFalse((self.root / "other").exists())

    def test_missing_gitleaks_member_is_refused(self):
        self.archive.write_bytes(release_archive(member_type=None))
        with self.assertRaises(scan.ScanError):
            scan.extract_binary(self.archive, self.binary)
        self.assertFalse(self.binary.exists())

    def test_symlink_gitleaks_member_is_refused(self):
        self.archive.write_bytes(release_archive(member_type=tarfile.SYMTYPE))
        with self.assertRaises(scan.ScanError):
            scan.extract_binary(self.archive, self.binary)
        self.assertFalse(self.binary.exists())


class DownloadTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.archive = Path(temp.name) / "release.tar.gz"
        self.sleep = Mock()

    def test_transient_failures_are_retried(self):
        failures = {
            "HTTP 503": self.http_error(503),
            "short read": Response(b"arc", length=7),
            "incomplete read": http.client.IncompleteRead(b"arc", 4),
            "connection reset": urllib.error.URLError(ConnectionResetError("reset")),
        }
        for name, failure in failures.items():
            with self.subTest(name):
                self.sleep.reset_mock()
                opener = Mock(side_effect=[failure, Response(b"archive")])
                scan.download_archive("linux_x64", self.archive, opener=opener, sleep=self.sleep)
                self.assertEqual(self.archive.read_bytes(), b"archive")
                self.assertEqual(opener.call_count, 2)
                self.sleep.assert_called_once()

    def test_permanent_failures_are_refused_without_retry(self):
        failures = {
            "HTTP 404": self.http_error(404),
            "certificate": urllib.error.URLError(ssl.SSLCertVerificationError("certificate verify failed")),
        }
        for name, failure in failures.items():
            with self.subTest(name):
                self.sleep.reset_mock()
                opener = Mock(side_effect=[failure, Response(b"archive")])
                with self.assertRaisesRegex(scan.ScanError, "Could not download"):
                    scan.download_archive("linux_x64", self.archive, opener=opener, sleep=self.sleep)
                opener.assert_called_once()
                self.sleep.assert_not_called()

    @staticmethod
    def http_error(status):
        return urllib.error.HTTPError("https://example.test/release.tar.gz", status, "error", {}, io.BytesIO())


class Response(io.BytesIO):
    """An HTTP body whose Content-Length header can claim more bytes than it carries."""

    def __init__(self, body, length=None):
        super().__init__(body)
        self.headers = {"Content-Length": str(len(body) if length is None else length)}
