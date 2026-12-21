#!/usr/bin/env python3
"""Decide which test segments a CI run needs from the files its change touched.

The rules file lists segments and the globs that select them:

    unit: src/core/** tests/core/**
    full: .github/** *.props
    ignore: docs/** **/*.md

A push to a branch is compared with the newest passing run of the same workflow on that branch whose commit
is an ancestor of HEAD, read from the Actions API. A branch with no such run among its newest page of runs,
such as on its first push, is compared the same way with the newest passing run on the default branch the
push event names. So a push never selects less than every change since the last run that passed: the segments
a failed or cancelled push run touched stay selected until a run passes. A schedule or dispatch run is full by
its event, so when it fails there is no change in the next diff to explain it. When such a run of this
workflow failed on the branch the base came from after the base run started, so the base run could not have
seen it, or failed on a branch with no passing run to compare with, the next push is a full run until a run
passes. The reason names the run and branch compared with. A pull request is compared three-dot with its base.

A run is full when the event or ref asks for one, when the rules cannot be read, when there is no base commit
to compare with (no passing run on the branch or the default branch, a full page of runs on the branch with
none that passed, an API error, a base the clone cannot fetch), when a schedule or dispatch run failed since
the base, when the rules file or the workflow file itself changed, when a changed file matches a `full` glob,
or when a changed file matches no rule at all, so a new folder is never silently left untested. Otherwise the
run needs the segments whose globs match a changed file. On a full run every test job runs, whatever
`segments` lists. `segments` then holds the segments the rules name, which is empty when the rules file is
missing or empty.

A caller can name the events whose passing run may be that base, since a manual run that takes inputs can
pass without testing what a push tests.

Inputs come from the environment: CI_SCOPE_RULES (the rules file path), CI_SCOPE_BASE_EVENTS (those events,
space separated, empty for push, schedule and workflow_dispatch, with merge_group allowed), CI_API_TOKEN and the runner's
GITHUB_EVENT_NAME, GITHUB_EVENT_PATH, GITHUB_REF_TYPE, GITHUB_REF_NAME, GITHUB_SHA, GITHUB_REPOSITORY,
GITHUB_WORKFLOW_REF, GITHUB_RUN_ID, GITHUB_API_URL and GITHUB_OUTPUT. Outputs are appended to GITHUB_OUTPUT
as full, segments (compact JSON), reason and changed. Python 3.8 or later, standard library only.
"""
import datetime
import functools
import json
import os
import posixpath
import re
import subprocess
import sys
import urllib.parse
from typing import Callable, Dict, List, NamedTuple, Optional, Sequence, Tuple

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), os.pardir, "_shared"))
import github_api  # noqa: E402

DEFAULT_RULES = ".github/ci-scope.txt"
FULL_EVENTS = ("schedule", "workflow_dispatch")
RESERVED = ("full", "ignore")
NO_BASE = "Full run: no base commit to compare"
# Events whose passing run tested this branch's own commit, so its commit can be a push's base. A pull
# request run tested a merge commit, which is not on the branch. A merge queue puts on the branch the very
# commit its merge group run tested.
BASE_EVENTS = ("push", "schedule", "workflow_dispatch", "merge_group")
# merge_group is opt-in: only a branch behind a merge queue has such runs, and finding them costs a lookup.
DEFAULT_BASE_EVENTS = ("push", "schedule", "workflow_dispatch")
# Conclusions of a run full by its event that keep the next push full. Cancelled and skipped runs found
# nothing red.
FAILED = ("failure", "timed_out")
RUNS_PER_PAGE = 20

_NAME = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]*")
_SHA = re.compile(r"[0-9a-f]{40}|[0-9a-f]{64}")
_CONTROL = re.compile(r"[\x00-\x1f\x7f]+")
_NEWEST = datetime.datetime.max.replace(tzinfo=datetime.timezone.utc)

# A git runner takes the arguments after `git` and returns the exit code and standard output.
GitRunner = Callable[[Sequence[str]], Tuple[int, bytes]]


class Workflow(NamedTuple):
    """The running workflow, for finding its last passing run on the branch. Empty fields are unknown."""
    repo: str
    # Repository-relative path of the workflow file, such as .github/workflows/ci.yml.
    path: str
    branch: str
    run_id: str
    # Events whose passing run may be a push's base. A caller narrows this when one of its events can pass
    # without testing what a push tests, such as a manual dispatch that takes inputs.
    base_events: Tuple[str, ...] = DEFAULT_BASE_EVENTS


class Base(NamedTuple):
    """The commit a push is compared with and the passing run on `branch` that tested it."""
    sha: str
    run: dict
    branch: str


class Rules(NamedTuple):
    segments: Dict[str, List[str]]
    full: List[str]
    ignore: List[str]
    # The full-run reason for the first malformed line, or None when every line parsed.
    error: Optional[str] = None


class Scope(NamedTuple):
    full: bool
    segments: List[str]
    reason: str
    # How many files the change touched, or None when the run went full before comparing.
    changed: Optional[int]


def parse_rules(text):
    # type: (str) -> Rules
    """Parse NAME: GLOB GLOB ... lines. A bad line is recorded and parsing carries on, so a full run
    caused by it can still list every segment the file names."""
    segments = {}  # type: Dict[str, List[str]]
    full = []  # type: List[str]
    ignore = []  # type: List[str]
    error = None
    for number, raw in enumerate(text.splitlines(), 1):
        line = raw.strip()
        if not line or line.startswith("#"):
            continue
        name, colon, rest = line.partition(":")
        name = name.strip()
        globs = rest.split()
        problem = None
        if not colon or not globs or not _NAME.fullmatch(name):
            problem = "is not NAME: GLOBS"
        elif name.lower() in RESERVED and name not in RESERVED:
            # `Full:` would otherwise be a segment no job runs, so shared files would select nothing.
            problem = "names a segment %s, which is reserved" % name
        elif any(glob.startswith("/") or glob.endswith("/") or "//" in glob for glob in globs):
            # Paths are repository-relative with no empty segment, so such a glob never matches.
            problem = "has a glob that starts or ends with / or holds //"
        if problem:
            if error is None:
                error = "Full run: rules file line %d %s" % (number, problem)
            continue
        if name == "full":
            full.extend(globs)
        elif name == "ignore":
            ignore.extend(globs)
        else:
            segments.setdefault(name, []).extend(globs)
    return Rules(segments, full, ignore, error)


@functools.lru_cache(maxsize=None)
def _compile(glob):
    """One entry per path segment: None for `**`, otherwise a regex for that segment. A glob without
    a slash matches a file of that name at any depth, the same as `**/` in front of it."""
    parts = glob.split("/") if "/" in glob else ["**", glob]
    compiled = []
    for part in parts:
        if part == "**":
            compiled.append(None)
            continue
        pattern = "".join(
            ".*" if ch == "*" else "." if ch == "?" else re.escape(ch) for ch in part)
        compiled.append(re.compile(pattern, re.DOTALL))
    return tuple(compiled)


def matches(glob, path):
    # type: (str, str) -> bool
    """True when the glob matches the whole repository-relative path. `**` matches any number of path
    segments including none, `*` any run of characters within one segment and `?` one character."""
    parts = path.split("/")
    # Indexes into parts that the pattern so far can have consumed up to.
    reached = {0}
    for segment in _compile(glob):
        if segment is None:
            reached = set(range(min(reached), len(parts) + 1))
        else:
            reached = {i + 1 for i in reached if i < len(parts) and segment.fullmatch(parts[i])}
        if not reached:
            return False
    return len(parts) in reached


def _any(globs, path):
    return any(matches(glob, path) for glob in globs)


def _count(files):
    return "1 file changed" if len(files) == 1 else "%d files changed" % len(files)


def _compared(reason, files, since):
    """A full-run reason found by comparing, followed by what the files changed since when that is named."""
    return "%s. %s%s" % (reason, _count(files), since) if since else reason


def select(rules, files, since=""):
    # type: (Rules, Sequence[str], str) -> Tuple[bool, List[str], str]
    """Pick the segments changed files need as (full, segments, reason), the reason naming what they changed since."""
    every = sorted(rules.segments)
    for path in files:
        if _any(rules.full, path):
            return True, every, _compared("Full run: %s changes shared files" % path, files, since)
    hit = set()
    for path in files:
        named = [name for name, globs in rules.segments.items() if _any(globs, path)]
        if not named and not _any(rules.ignore, path):
            return True, every, _compared("Full run: %s matches no rule" % path, files, since)
        hit.update(named)
    segments = sorted(hit)
    if segments:
        return False, segments, "%s%s. Segments: %s" % (_count(files), since, ", ".join(segments))
    return False, segments, "%s%s. No segment affected" % (_count(files), since)


def _is_sha(value):
    # Anything that is not a sha is refused before it can reach git as an argument, where a leading dash
    # would read as an option. All zeros is no commit.
    return isinstance(value, str) and bool(_SHA.fullmatch(value)) and bool(value.strip("0"))


def full_event_reason(event_name, ref_type):
    # type: (str, str) -> Optional[str]
    """The reason when the event or ref always runs everything, otherwise None."""
    if event_name in FULL_EVENTS:
        return "Full run: " + event_name
    if ref_type == "tag":
        return "Full run: tag"
    return None


def pull_request_base(event):
    # type: (dict) -> Optional[str]
    base = ((event.get("pull_request") or {}).get("base") or {}).get("sha")
    return base if _is_sha(base) else None


def merge_group_base(event):
    # type: (dict) -> Optional[str]
    base = (event.get("merge_group") or {}).get("base_sha")
    return base if _is_sha(base) else None


def _counts(run, workflow):
    """True when the run is of this workflow on this repository's own code, by an event that tested the
    branch, and is not this run."""
    if not isinstance(run, dict):
        return False
    if run.get("path") != workflow.path or str(run.get("id")) == workflow.run_id:
        return False
    if ((run.get("repository") or {}).get("full_name") != workflow.repo
            or (run.get("head_repository") or {}).get("full_name") != workflow.repo):
        return False
    return run.get("event") in BASE_EVENTS


def _created(run):
    # Runs with no readable time sort as newest, so a failed full run among them is never passed over, and
    # any passing ancestor is a sound base whatever its place.
    return github_api.parse_time(run.get("created_at")) or _NEWEST


def _finished(run):
    # A completed run was last updated when it finished. No readable time counts as just now.
    return github_api.parse_time(run.get("updated_at")) or _NEWEST


def _failed_full(run):
    return run.get("conclusion") in FAILED and run.get("event") in FULL_EVENTS


def _run_link(run):
    url = run.get("html_url")
    return url if isinstance(url, str) and url else "run %s" % run.get("id")


def _failed_reason(branch, run):
    return "Full run: the last full run on %s failed (%s)" % (branch, _run_link(run))


def _merge_group_runs(workflow, head, fetch):
    # type: (Workflow, str, github_api.Fetch) -> List[dict]
    """The workflow's completed merge group runs on HEAD itself, which the branch query cannot list."""
    path = "/repos/%s/actions/workflows/%s/runs?event=merge_group&head_sha=%s&status=completed&per_page=%d" % (
        workflow.repo, urllib.parse.quote(posixpath.basename(workflow.path), safe=""), head, RUNS_PER_PAGE)
    try:
        runs = fetch(path).get("workflow_runs")
    except Exception:  # noqa: BLE001 The branch runs still give a base, so a failed lookup only loses this one.
        return []
    return runs if isinstance(runs, list) else []


def _first_parent(head, git):
    # type: (str, GitRunner) -> Optional[str]
    code, out = git(["rev-parse", "--verify", "--quiet", head + "^1"])
    parent = out.decode("ascii", "replace").strip() if code == 0 else ""
    return parent if _is_sha(parent) else None


def _queue_run(workflow, head, base, fetch, git):
    # type: (Workflow, str, str, github_api.Fetch, GitRunner) -> Optional[dict]
    """A passing merge group run of the workflow that tested HEAD as built on the push's own base, or None."""
    # The queue builds HEAD on its base, so HEAD's first parent is the commit the group run compared with. Any
    # other base left changes between the two untested, such as those of a push that failed.
    if _first_parent(head, git) != base:
        return None
    return next((run for run in _merge_group_runs(workflow, head, fetch)
                 if run.get("conclusion") == "success" and run.get("head_sha") == head and _counts(run, workflow)),
                None)


def _branch_base(workflow, branch, head, fetch, git):
    # type: (Workflow, str, str, github_api.Fetch, GitRunner) -> Tuple[Optional[Base], Optional[str]]
    """The base from the workflow's runs on one branch, a full-run reason, or neither when none can be the base."""
    # Completed only, so runs still going (this one among them) do not use up the page.
    path = "/repos/%s/actions/workflows/%s/runs?branch=%s&status=completed&per_page=%d" % (
        workflow.repo, urllib.parse.quote(posixpath.basename(workflow.path), safe=""),
        urllib.parse.quote(branch, safe=""), RUNS_PER_PAGE)
    try:
        runs = fetch(path).get("workflow_runs")
        if not isinstance(runs, list):
            raise github_api.ApiError("the answer holds no run list")
    except Exception as error:  # noqa: BLE001 Any doubt about the base means a full run.
        return None, "Full run: the last passing run on %s could not be read (%s)" % (branch, error)
    counted = sorted((run for run in runs if _counts(run, workflow)), key=_created, reverse=True)
    # A failed push run needs nothing here: the change that broke it is still in the diff.
    failed = [run for run in counted if _failed_full(run)]
    for run in counted:
        if _failed_full(run):
            return None, _failed_reason(branch, run)
        sha = run.get("head_sha")
        # A commit the clone does not hold is passed over: it was force-pushed away or never fetched.
        # A passing run of an event the caller left out is passed over: it may not have tested what a push
        # tests. Its failure still counts above, since a red run is never a reason to select less.
        if (run.get("conclusion") == "success" and run.get("event") in workflow.base_events and _is_sha(sha)
                and git(["cat-file", "-e", sha + "^{commit}"])[0] == 0
                and git(["merge-base", "--is-ancestor", sha, head])[0] == 0):
            started = github_api.parse_time(run.get("created_at"))
            # The base run's own scope could not have seen a failure that ended after it started.
            late = [other for other in failed if started is None or _finished(other) >= started]
            if late:
                return None, _failed_reason(branch, late[0])
            queued = _queue_run(workflow, head, sha, fetch, git) if "merge_group" in workflow.base_events else None
            if queued is not None:
                return Base(head, queued, branch), None
            return Base(sha, run, branch), None
    if len(runs) >= RUNS_PER_PAGE:
        # A failed full run on an unread page would keep the push full, so no other branch may stand in.
        return None, "Full run: no passing run of this workflow in the newest %d on %s" % (len(runs), branch)
    return None, None


def last_passing_base(workflow, head, fetch, git, default_branch=""):
    # type: (Workflow, str, github_api.Fetch, GitRunner, str) -> Tuple[Optional[Base], str]
    """The push's base from its own branch, else from the default branch, or (None, the full-run reason)."""
    if not (workflow.repo and workflow.path and workflow.branch):
        return None, "Full run: cannot tell which workflow and branch this run belongs to"
    unknown = sorted(set(workflow.base_events) - set(BASE_EVENTS))
    if unknown:
        return None, "Full run: base-events names %s, and only %s can be a base" % (
            ", ".join(unknown), ", ".join(BASE_EVENTS))
    branches = [workflow.branch]
    # A passing ancestor on the default branch is as sound a base as one on the branch: each passing run was
    # compared with the one before it, back to a full pass. So a branch's first push need not be full.
    if default_branch and default_branch != workflow.branch:
        branches.append(default_branch)
    for branch in branches:
        base, reason = _branch_base(workflow, branch, head, fetch, git)
        if base is not None or reason:
            return base, reason or ""
    return None, "Full run: no passing run of this workflow on %s to compare with" % " or ".join(branches)


def push_default_branch(event):
    # type: (dict) -> str
    """The repository's default branch as the push event names it, or empty when it names none."""
    repository = event.get("repository")
    branch = repository.get("default_branch") if isinstance(repository, dict) else None
    return branch if isinstance(branch, str) else ""


def changed_files(base, head, three_dot, git):
    # type: (str, str, bool, GitRunner) -> Optional[List[str]]
    """The paths the change touched, or None when the base cannot be found or compared."""
    if git(["cat-file", "-e", base + "^{commit}"])[0] != 0:
        git(["fetch", "--no-tags", "--depth=1", "origin", base])
        if git(["cat-file", "-e", base + "^{commit}"])[0] != 0:
            return None
    # --no-renames lists a moved file under both its old and new path, so both sides select segments.
    spec = base + ("..." if three_dot else "..") + head
    code, out = git(["diff", "--name-only", "-z", "--no-renames", spec])
    if code != 0:
        return None
    return [name for name in out.decode("utf-8", "surrogateescape").split("\0") if name]


def _repo_path(path):
    return posixpath.normpath(path.replace("\\", "/"))


def decide(event_name, event, ref_type, rules_text, head, git, fetch, workflow, rules_path=DEFAULT_RULES):
    # type: (str, dict, str, Optional[str], str, GitRunner, github_api.Fetch, Workflow, str) -> Scope
    """Apply the selection rules in order. rules_text is None when the rules file cannot be read. On a full
    run `segments` lists every segment the rules name, which may be none."""
    rules = parse_rules(rules_text) if rules_text is not None else None
    every = sorted(rules.segments) if rules is not None else []
    reason = full_event_reason(event_name, ref_type)
    if reason:
        return Scope(True, every, reason, None)
    if rules is None:
        return Scope(True, every, "Full run: no rules file", None)
    if rules.error:
        return Scope(True, every, rules.error, None)
    since = ""
    three_dot = False
    if event_name == "push":
        found, reason = last_passing_base(workflow, head, fetch, git, push_default_branch(event))
        if found is None:
            return Scope(True, every, reason, None)
        base = found.sha
        since = " since passing run %s on %s (%s)" % (found.run.get("id"), found.branch, base[:7])
    elif event_name == "pull_request":
        base, three_dot = pull_request_base(event), True
    elif event_name == "merge_group":
        # The queue builds the group's head on its base, so two dots give exactly the queued changes.
        base = merge_group_base(event)
    else:
        base = None
    files = changed_files(base, head, three_dot, git) if base else None
    if files is None:
        return Scope(True, every, NO_BASE, None)
    if _repo_path(rules_path) in files:
        # New rules must not decide how much of their own change is tested.
        reason = "Full run: %s changes the rules" % _repo_path(rules_path)
        return Scope(True, every, _compared(reason, files, since), len(files))
    if workflow.path and workflow.path in files:
        # Nor may a new workflow, whose pins and gates decide what every job runs.
        reason = "Full run: %s changes the workflow" % workflow.path
        return Scope(True, every, _compared(reason, files, since), len(files))
    full, segments, reason = select(rules, files, since)
    return Scope(full, segments, reason, len(files))


def _one_line(text):
    # File names can hold control characters or bytes that are not UTF-8. An output value is one line.
    text = text.encode("utf-8", "surrogateescape").decode("utf-8", "replace")
    return _CONTROL.sub(" ", text)


def output_lines(result):
    # type: (Scope) -> List[str]
    return [
        "full=" + ("true" if result.full else "false"),
        "segments=" + json.dumps(result.segments, separators=(",", ":")),
        "reason=" + _one_line(result.reason),
        "changed=" + ("" if result.changed is None else str(result.changed)),
    ]


def run_git(args):
    # type: (Sequence[str]) -> Tuple[int, bytes]
    proc = subprocess.run(["git"] + list(args), stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    # cat-file -e and merge-base --is-ancestor failing is an answer, not an error. Other failures go to the
    # log for diagnosis.
    if proc.returncode != 0 and args[0] not in ("cat-file", "merge-base"):
        sys.stderr.write(proc.stderr.decode("utf-8", "replace"))
    return proc.returncode, proc.stdout


def _read_text(path):
    try:
        with open(path, encoding="utf-8") as handle:
            return handle.read()
    except (OSError, UnicodeDecodeError):
        return None


def _read_event(path):
    text = _read_text(path) if path else None
    try:
        event = json.loads(text) if text else {}
    except ValueError:
        return {}
    return event if isinstance(event, dict) else {}


def workflow_from_env(env):
    # type: (Dict[str, str]) -> Workflow
    """GITHUB_WORKFLOW_REF reads OWNER/NAME/.github/workflows/FILE@REF. A ref of another repository leaves
    the path empty, so the run goes full rather than comparing with the wrong workflow."""
    repo = env.get("GITHUB_REPOSITORY", "")
    ref = env.get("GITHUB_WORKFLOW_REF", "")
    path = ""
    if repo and ref.startswith(repo + "/"):
        path = ref[len(repo) + 1:].split("@", 1)[0]
    # An empty input keeps every event that can be a base. Names are checked where the base is chosen.
    base_events = tuple(dict.fromkeys(env.get("CI_SCOPE_BASE_EVENTS", "").split())) or DEFAULT_BASE_EVENTS
    return Workflow(repo, path, env.get("GITHUB_REF_NAME", ""), env.get("GITHUB_RUN_ID", ""), base_events)


def main():
    # type: () -> int
    env = os.environ
    head = env.get("GITHUB_SHA", "")
    if not _SHA.fullmatch(head):
        head = "HEAD"
    rules_path = env.get("CI_SCOPE_RULES") or DEFAULT_RULES
    result = decide(
        env.get("GITHUB_EVENT_NAME", ""),
        _read_event(env.get("GITHUB_EVENT_PATH")),
        env.get("GITHUB_REF_TYPE", ""),
        _read_text(rules_path),
        head,
        run_git,
        github_api.fetch_from_env(env),
        workflow_from_env(env),
        rules_path,
    )
    lines = output_lines(result)
    for line in lines:
        print(line)
    output = env.get("GITHUB_OUTPUT")
    if output:
        with open(output, "a", encoding="utf-8") as handle:
            handle.write("".join(line + "\n" for line in lines))
    return 0


if __name__ == "__main__":
    sys.exit(main())
