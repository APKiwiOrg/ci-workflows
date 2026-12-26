import json
import os
from pathlib import Path
import re
import subprocess
import tempfile
import time
import unittest

ACTION = Path(__file__).resolve().parents[2] / ".github/actions/ci-chromium"
SCRIPT = ACTION / "chromium.sh"

# Each stub records its call. `packages` answers when the test says so, and node starts Chromium from the given attempt on.
NPX = """#!/bin/sh
echo "npx $*" >> "$CALLS"
case "$*" in
  *install-deps*)
    while [ ! -f "$PACKAGES_DONE" ]; do /bin/sleep 0.02; done
    echo "output of apt"
    exit "$(cat "$PACKAGES_DONE")" ;;
  *) exit "$BROWSER_EXIT" ;;
esac
"""
NODE = """#!/bin/sh
echo "node launch" >> "$CALLS"
[ "$(grep -c '^node' "$CALLS")" -ge "$STARTS_FROM" ] || { echo "no libnss3" >&2; exit 1; }
"""
# A look at the packages takes no time here. The second one finds them in, when the test asks for that.
SLEEP = """#!/bin/sh
echo "sleep $*" >> "$CALLS"
if [ -n "$PACKAGES_AFTER_SLEEP" ]; then
  echo "$PACKAGES_AFTER_SLEEP" > "$PACKAGES_DONE"
  while [ ! -f "$RUNNER_TEMP/ci-chromium/status" ]; do /bin/sleep 0.02; done
fi
"""


class ChromiumTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()
        self.calls = self.root / "calls"
        self.done = self.root / "packages-done"
        self.status = self.root / "runner/ci-chromium/status"
        self.calls.write_text("")
        for folder in ("bin", "runner", "site"):
            (self.root / folder).mkdir()
        self.addCleanup(self.end_packages)

    def end_packages(self):
        # The background install outlives the script and writes into the folder that goes with the test.
        if self.status.parent.exists():
            self.done.write_text("0")
            deadline = time.monotonic() + 30
            while not self.status.exists() and time.monotonic() < deadline:
                time.sleep(0.02)

    def run_script(self, *args, stubs=True, starts_from=1, browser_exit=0, packages_after_sleep=""):
        # Once for a test, because the install left in the background could read a stub while a second write has it empty.
        if stubs and not (self.root / "bin/npx").exists():
            for name, text in (("npx", NPX), ("node", NODE), ("sleep", SLEEP)):
                (self.root / "bin" / name).write_text(text)
                (self.root / "bin" / name).chmod(0o755)
        return subprocess.run(["sh", str(SCRIPT), *args], cwd=self.root / "site", capture_output=True, text=True, timeout=60, env={
            "PATH": "%s:%s" % (self.root / "bin", os.environ["PATH"]), "RUNNER_TEMP": str(self.root / "runner"),
            "RUNNER_OS": "Linux", "RUNNER_ARCH": "X64", "GITHUB_OUTPUT": str(self.root / "output"),
            "CALLS": str(self.calls), "PACKAGES_DONE": str(self.done), "STARTS_FROM": str(starts_from),
            "BROWSER_EXIT": str(browser_exit), "PACKAGES_AFTER_SLEEP": packages_after_sleep,
        })

    def called(self, text):
        return [line for line in self.calls.read_text().splitlines() if text in line]

    def lock(self, packages):
        (self.root / "site/package-lock.json").write_text(json.dumps({"packages": packages}))

    def test_the_cache_is_named_for_the_playwright_of_the_lockfile_and_the_machine(self):
        self.lock({"": {}, "node_modules/playwright-core": {"version": "1.65.2"}})
        # A site's package.json makes its scripts modules, and the key is read all the same.
        (self.root / "site/package.json").write_text('{"type":"module"}')
        result = self.run_script("key", stubs=False)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual((self.root / "output").read_text(), "key=chromium-shell-Linux-X64-1.65.2\n")

    def test_a_lockfile_without_a_usable_playwright_version_names_no_cache(self):
        for packages in ({}, {"node_modules/playwright-core": {}}, {"node_modules/playwright-core": {"version": "1\nkey=other"}}):
            with self.subTest(packages=packages):
                self.lock(packages)
                self.assertNotEqual(self.run_script("key", stubs=False).returncode, 0)
                self.assertFalse((self.root / "output").exists())

    def test_the_browser_is_ready_while_its_system_packages_still_go_in(self):
        result = self.run_script("start")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(len(self.called("playwright install --only-shell chromium")), 1)
        self.assertEqual(len(self.called("node launch")), 1)
        self.assertFalse(self.status.exists())
        waited = self.run_script("wait", packages_after_sleep="0")
        self.assertEqual(waited.returncode, 0, waited.stderr)
        self.assertEqual(len(self.called("playwright install-deps chromium")), 1)
        self.assertEqual(waited.stdout, "Waited 1 s for the system packages of Chromium.\n")

    def test_a_browser_that_needs_the_packages_waits_for_them_and_starts_again(self):
        result = self.run_script("start", starts_from=2, packages_after_sleep="0")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertTrue(self.status.exists())
        self.assertEqual(len(self.called("node launch")), 2)

    def test_a_browser_that_never_starts_fails_with_its_reason(self):
        result = self.run_script("start", starts_from=3, packages_after_sleep="0")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("no libnss3", result.stderr)

    def test_a_failed_download_fails_before_anything_starts(self):
        result = self.run_script("start", browser_exit=1)
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(self.called("node launch"), [])

    def test_packages_that_did_not_go_in_fail_the_wait_with_their_log(self):
        self.assertEqual(self.run_script("start").returncode, 0)
        result = self.run_script("wait", packages_after_sleep="100")
        self.assertEqual(result.returncode, 1)
        self.assertIn("output of apt", result.stderr)
        self.assertIn("could not be installed", result.stderr)

    def test_the_wait_has_an_end(self):
        self.assertEqual(self.run_script("start").returncode, 0)
        result = self.run_script("wait")
        self.assertEqual(result.returncode, 1)
        self.assertEqual(self.called("sleep"), ["sleep 1"] * 300)
        self.assertIn("were not in after 300 seconds", result.stderr)

    def test_a_wait_without_the_action_fails_at_once(self):
        result = self.run_script("wait")
        self.assertEqual(result.returncode, 1)
        self.assertEqual(self.called("sleep"), [])
        self.assertIn("has not run in this job", result.stderr)


class ManifestTests(unittest.TestCase):
    text = (ACTION / "action.yml").read_text(encoding="utf-8")

    def test_only_a_trusted_event_writes_the_cache(self):
        self.assertNotRegex(self.text, r"uses: actions/cache@")
        save = re.search(r"^    - if: (.+)\n      uses: actions/cache/save@[0-9a-f]{40} # v[\d.]+$", self.text, re.M)
        self.assertIsNotNone(save, "the save step has a condition")
        for event in ("pull_request", "pull_request_target"):
            self.assertIn("&& github.event_name != '%s'" % event, save.group(1) + " ")
        self.assertIn("steps.cache.outputs.cache-hit != 'true'", save.group(1))

    def test_no_expression_reaches_a_run_line(self):
        for run in re.findall(r"^      run: (.*(?:\n {8}.*)*)", self.text, re.M):
            self.assertNotIn("${{", run)


if __name__ == "__main__":
    unittest.main()
