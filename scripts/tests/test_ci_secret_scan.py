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


# Gitleaks runs git log itself, writes git's errors to its own log and still exits 0.
CLEAN_SCANNER = b"#!/bin/sh\ngit -C . log -p -U0 >/dev/null\nexit 0\n"


def release_archive(binary=CLEAN_SCANNER, member_type=tarfile.REGTYPE):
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


class ScanCase(unittest.TestCase):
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

    def run_scan(self, body, *, workspace=None, digest=None, download=None, binary_types="", checked_at=""):
        if download is None:
            download = Mock(side_effect=lambda asset, archive: archive.write_bytes(body))
        if digest is None:
            digest = hashlib.sha256(body).hexdigest()
        errors = io.StringIO()
        with patch.object(scan.platform, "system", return_value="Linux"), \
                patch.object(scan.platform, "machine", return_value="x86_64"), contextlib.redirect_stderr(errors):
            status = scan.main(workspace or self.workspace, binary_types=binary_types, checked_at=checked_at, download=download,
                               checksums={"linux_x64": digest})
        self.assertEqual(list(self.runner.iterdir()), [])
        return status, errors.getvalue()

    def assert_scan_refused(self, result, message):
        status, errors = result
        self.assertEqual(status, 1)
        self.assertEqual(len(errors.splitlines()), 1)
        self.assertTrue(errors.startswith("::error::"), errors)
        self.assertIn(message, errors)


class CheckoutScanTests(ScanCase):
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
        body = release_archive(CLEAN_SCANNER.replace(b"exit 0", b"touch scanner-ran"))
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

    def test_history_git_could_not_read_is_refused_though_gitleaks_passes(self):
        blob = self.workspace / "notes.txt"
        blob.write_text("text\n")
        self.git("add", "--all")
        self.git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "--quiet", "-m", "Notes")
        self.assertEqual(self.run_scan(release_archive()), (0, ""))
        name = subprocess.run(["git", "rev-parse", "HEAD:notes.txt"], cwd=self.workspace, check=True, capture_output=True,
                              text=True).stdout.strip()
        (self.workspace / ".git/objects" / name[:2] / name[2:]).unlink()
        self.assert_scan_refused(self.run_scan(release_archive()), "did not read the whole history")

    def test_scanner_that_reads_no_history_is_refused(self):
        self.assert_scan_refused(self.run_scan(release_archive(b"#!/bin/sh\nexit 0\n")), "did not read the whole history")


# Stands in for gitleaks: runs the git log it would and keeps the patch.
LOG_SCANNER = b"""#!/bin/sh
options="--full-history --all --diff-filter=tuxdb"
while [ $# -gt 0 ]; do
  if [ "$1" = --log-opts ]; then options=$2; shift; fi
  shift
done
set -f
git -C . log -p -U0 $options >"$SCANNED_PATCH"
exit 0
"""


class BinaryTypesTests(ScanCase):
    """A partial checkout scans the same text as a full one, and nothing else is left out in silence."""

    def setUp(self):
        super().setUp()
        self.patch_file = self.root / "patch"
        os.environ["SCANNED_PATCH"] = str(self.patch_file)
        identity = ("-c", "user.name=Fixture", "-c", "user.email=fixture@example.test")
        for number in range(3):
            (self.workspace / "notes.txt").write_text(f"text {number}\n")
            (self.workspace / "Package.NUPKG").write_bytes(b"PK\0" + bytes([number]) * 50)
            (self.workspace / f"part-{number}.nupkg").write_bytes(b"PK\0part" + bytes([number]) * 50)
            self.git("add", "--all")
            self.git(*identity, "commit", "--quiet", "-m", f"Change {number}")
        # Only the merge holds this version, and git log prints no merge. Git still reads it when the file goes, to see
        # whether the new file is the old one under another name.
        self.git("checkout", "--quiet", "-b", "other", "HEAD~1")
        self.git(*identity, "commit", "--quiet", "--allow-empty", "-m", "Other work")
        self.git("checkout", "--quiet", "-")
        self.git(*identity, "merge", "--quiet", "--no-commit", "--no-ff", "--strategy=ours", "other")
        (self.workspace / "notes.txt").write_text("text of the merge\n" * 5)
        self.git("add", "--all")
        self.git(*identity, "commit", "--quiet", "--allow-empty", "-m", "Merge side")
        (self.workspace / "notes.txt").unlink()
        (self.workspace / "moved.txt").write_text("text of the merge\n" * 5 + "and more text\n")
        self.git("add", "--all")
        self.git(*identity, "commit", "--quiet", "-m", "Move the notes")
        self.git("config", "uploadpack.allowFilter", "true")
        self.git("config", "uploadpack.allowAnySHA1InWant", "true")
        # GitHub answers from reachability bitmaps, and then leaves out each file of a commit the client says it has.
        self.git("repack", "-a", "-d", "-b", "--quiet")
        self.partial = self.root / "partial"
        self.git("clone", "--quiet", "--no-checkout", "--filter=blob:none", self.workspace.as_uri(), str(self.partial))

    def text_of_patch(self):
        return [line for line in self.patch_file.read_text(errors="replace").splitlines() if line[:1] in "+-" and "text" in line]

    def test_partial_checkout_scans_the_same_text_as_a_full_one(self):
        self.assertEqual(self.run_scan(release_archive(LOG_SCANNER)), (0, ""))
        full = self.text_of_patch()
        self.assertGreaterEqual(len(full), 6)
        self.assertEqual(self.run_scan(release_archive(LOG_SCANNER), workspace=self.partial, binary_types="png nupkg"), (0, ""))
        self.assertEqual(self.text_of_patch(), full)
        self.assertNotIn("nupkg", self.patch_file.read_text(errors="replace").lower())

    def rev(self, name):
        return subprocess.run(["git", "rev-parse", name], cwd=self.workspace, check=True, capture_output=True, text=True).stdout.strip()

    def commit(self, message="More"):
        self.git("add", "--all")
        self.git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "--quiet", "--allow-empty", "-m", message)

    def test_checked_history_leaves_the_binary_types_on_the_server(self):
        self.assertEqual(self.run_scan(release_archive(LOG_SCANNER), workspace=self.partial, binary_types="nupkg",
                                       checked_at=self.rev("HEAD")), (0, ""))
        here = subprocess.run(["git", "cat-file", "--batch-check", "--batch-all-objects"], cwd=self.partial, check=True,
                              capture_output=True, text=True).stdout
        self.assertEqual(sum(" blob " in line for line in here.splitlines()), 5)

    def test_text_version_of_a_binary_type_is_refused_after_its_deletion(self):
        before = self.rev("HEAD")
        (self.workspace / "Late.NuPkg").write_text("token = value\n")
        self.commit()
        (self.workspace / "Late.NuPkg").unlink()
        self.commit()
        for checked_at in ("", before):
            with self.subTest(checked_at=checked_at):
                self.assert_scan_refused(self.run_scan(release_archive(LOG_SCANNER), binary_types="nupkg", checked_at=checked_at),
                                         "Late.NuPkg")
        self.assertEqual(self.run_scan(release_archive(LOG_SCANNER), binary_types="nupkg", checked_at=self.rev("HEAD")), (0, ""))

    def test_text_version_only_a_merge_holds_is_refused(self):
        start = self.rev("HEAD")
        for sides in (1, 2):
            with self.subTest(parents=sides + 1):
                self.git("checkout", "--quiet", "-B", "trunk", start)
                names = [f"side-{number}" for number in range(sides)]
                for name in names:
                    self.git("checkout", "--quiet", "-B", name, start)
                    self.commit(name)
                self.git("checkout", "--quiet", "trunk")
                self.commit("Trunk")
                self.merge(names, lambda: (self.workspace / "merged.nupkg").write_text("token = value\n"))
                self.git("checkout", "--quiet", "-B", "side-0", "trunk")
                self.commit("Later")
                self.git("checkout", "--quiet", "trunk")
                self.merge(["side-0"], (self.workspace / "merged.nupkg").unlink)
                for name in names[1:]:
                    self.git("branch", "--quiet", "-D", name)
                for checked_at in ("", start):
                    self.assert_scan_refused(
                        self.run_scan(release_archive(LOG_SCANNER), binary_types="nupkg", checked_at=checked_at), "merged.nupkg")

    def merge(self, names, change):
        """A merge commit whose tree none of its parents holds."""
        change()
        self.git("add", "--all")
        tree = subprocess.run(["git", "write-tree"], cwd=self.workspace, check=True, capture_output=True, text=True).stdout.strip()
        parents = [part for name in ("HEAD", *names) for part in ("-p", name)]
        made = subprocess.run(["git", "-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit-tree", tree,
                               *parents, "-m", "Merge"], cwd=self.workspace, check=True, capture_output=True, text=True).stdout.strip()
        self.git("reset", "--quiet", "--hard", made)

    def test_cut_off_file_version_is_refused(self):
        fake = self.root / "fake"
        fake.mkdir()
        blob = "ab" * 20
        for name, output, code in (("within the file", f"{blob} blob 9000\\nPK\\000", 0), ("before the last line end", f"{blob} blob 3\\nPK\\000", 0),
                                   ("exit code", f"{blob} blob 3\\nPK\\000\\n", 3), ("nothing", "", 0)):
            with self.subTest(name):
                (fake / "git").write_text(f"#!/bin/sh\nprintf '{output}'\nexit {code}\n")
                (fake / "git").chmod(0o755)
                with self.assertRaisesRegex(scan.ScanError, "git cat-file"):
                    scan.text_blobs(self.workspace, [blob], {**os.environ, "PATH": f"{fake}{os.pathsep}{os.environ['PATH']}"})

    def test_symlink_of_a_binary_type_is_refused(self):
        (self.workspace / "link.nupkg").symlink_to("part-0.nupkg")
        self.commit()
        self.assert_scan_refused(self.run_scan(release_archive(LOG_SCANNER), binary_types="nupkg"), "link.nupkg")

    def test_empty_file_of_a_binary_type_passes(self):
        (self.workspace / "empty.nupkg").write_bytes(b"")
        self.commit()
        self.assertEqual(self.run_scan(release_archive(LOG_SCANNER), binary_types="nupkg"), (0, ""))

    def test_submodule_is_not_taken_for_a_file(self):
        self.git("update-index", "--add", "--cacheinfo", f"160000,{'ab' * 20},module")
        self.git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "--quiet", "-m", "Add a submodule")
        clone = self.root / "with-module"
        self.git("clone", "--quiet", "--no-checkout", "--filter=blob:none", self.workspace.as_uri(), str(clone))
        self.assertEqual(self.run_scan(release_archive(LOG_SCANNER), workspace=clone, binary_types="nupkg"), (0, ""))

    def test_each_checked_commit_leaves_out_its_own_history(self):
        start = self.rev("HEAD")
        tips = []
        for name in ("first", "second"):
            self.git("checkout", "--quiet", "-B", name, start)
            (self.workspace / f"{name}.nupkg").write_text(f"token of {name}\n")
            self.commit()
            tips.append(self.rev("HEAD"))
        for checked_at, found in ((start, "first.nupkg, second.nupkg"), (tips[0], "of second.nupkg,"), (tips[1], "of first.nupkg,")):
            with self.subTest(found=found):
                self.assert_scan_refused(self.run_scan(release_archive(LOG_SCANNER), binary_types="nupkg", checked_at=checked_at), found)
        self.assertEqual(self.run_scan(release_archive(LOG_SCANNER), binary_types="nupkg", checked_at="\n".join(tips)), (0, ""))

    def test_checked_commit_outside_the_checkout_leaves_nothing_out(self):
        (self.workspace / "late.nupkg").write_text("token = value\n")
        self.commit()
        self.assertEqual(self.run_scan(release_archive(LOG_SCANNER), binary_types="nupkg", checked_at=self.rev("HEAD")), (0, ""))
        self.assert_scan_refused(self.run_scan(release_archive(LOG_SCANNER), binary_types="nupkg", checked_at="ab" * 20), "late.nupkg")

    def test_malformed_checked_commit_is_refused(self):
        for checked_at in ("main", self.rev("HEAD")[:12], f"{self.rev('HEAD')} --all"):
            with self.subTest(checked_at=checked_at):
                self.assert_scan_refused(self.run_scan(release_archive(), binary_types="nupkg", checked_at=checked_at), "full commit shas")

    def test_partial_checkout_without_the_types_fails_and_scans_nothing(self):
        # The packages are not named, so their versions are absent and the scan's git log stops.
        self.assert_scan_refused(self.run_scan(release_archive(LOG_SCANNER), workspace=self.partial), "did not read the whole history")

    def test_blobs_the_server_does_not_give_are_refused(self):
        self.git("config", "uploadpack.allowAnySHA1InWant", "false")
        (self.partial / ".git/config").write_text((self.partial / ".git/config").read_text().replace(
            self.workspace.as_uri(), (self.root / "gone").as_uri()))
        self.assert_scan_refused(
            self.run_scan(release_archive(LOG_SCANNER), workspace=self.partial, binary_types="nupkg"), "git fetch failed")

    def test_malformed_types_are_refused(self):
        for types in ("*.nupkg", ".nupkg", "NUPKG", "nupkg --all", "a/b"):
            with self.subTest(types=types):
                self.assert_scan_refused(self.run_scan(release_archive(), binary_types=types), "binary-types")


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
