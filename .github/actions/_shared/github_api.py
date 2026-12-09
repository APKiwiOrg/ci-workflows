"""The one way the CI actions read the GitHub REST API, plus the time parser both of them need.

Each action script puts this folder on sys.path from its own location. An action runs from
$GITHUB_ACTION_PATH, and the runner downloads the whole repository at the pinned commit, so this folder
always sits beside the action's own. Python 3.8 or later, standard library only.
"""
import datetime
import http.client
import json
import os
import re
import ssl
import time
import urllib.error
import urllib.request
from typing import Any, Callable, Dict, NamedTuple, Optional

DEFAULT_API_URL = "https://api.github.com"
TIMEOUT_SECONDS = 20
TOKEN_ENV = "CI_API_TOKEN"
ERROR_BODY_BYTES = 65536

_TIME = re.compile(r"(\d{4})-(\d\d)-(\d\d)T(\d\d):(\d\d):(\d\d)(?:\.\d+)?Z")
_WHOLE = re.compile(r"[0-9]{1,12}")
_SECONDARY_LIMIT = re.compile(r"secondary rate limit", re.IGNORECASE)

# A fetch takes an API path such as /repos/OWNER/NAME/actions/artifacts and returns the decoded JSON
# object, or raises ApiError.
Fetch = Callable[[str], Dict[str, Any]]


class RateLimit(NamedTuple):
    """A rate-limited answer: the seconds GitHub asked the client to wait, if it named a time, and when it came."""
    wait: Optional[float]
    at: float


class ApiError(Exception):
    """Any failure to read one API answer: HTTP status, network, timeout or a body that is not an object.
    The message never holds the token."""

    def __init__(self, message, *, retryable=False, rate_limit=None):
        super().__init__(message)
        self.retryable = retryable
        self.rate_limit = rate_limit  # type: Optional[RateLimit]


def _whole(text):
    # type: (Any) -> Optional[int]
    return int(text) if isinstance(text, str) and _WHOLE.fullmatch(text.strip()) else None


def rate_limit(status, headers, body, at):
    # type: (int, Any, Callable[[], bytes], float) -> Optional[RateLimit]
    """The rate limit a 403 or 429 answer reports, or None. The body is read only when the headers do not tell."""
    if status not in (403, 429):
        return None
    waits = []
    retry_after = _whole(headers.get("retry-after"))
    if retry_after is not None:
        waits.append(float(retry_after))
    used_up = str(headers.get("x-ratelimit-remaining") or "").strip() == "0"
    reset = _whole(headers.get("x-ratelimit-reset"))
    if used_up and reset is not None:
        # GitHub asks for the retry after the reset second, not at it.
        waits.append(max(0.0, reset - at) + 1)
    if waits:
        return RateLimit(max(waits), at)
    if used_up or status == 429 or _SECONDARY_LIMIT.search(body().decode("utf-8", "replace")):
        return RateLimit(None, at)
    return None


def _error_body(error):
    # type: (urllib.error.HTTPError) -> bytes
    try:
        return error.read(ERROR_BODY_BYTES) or b""
    except Exception:  # noqa: BLE001 Only the secondary rate limit check reads it.
        return b""


def make_fetch(token, base_url=None, open_url=urllib.request.urlopen, clock=time.time):
    # type: (str, Optional[str], Callable[..., Any], Callable[[], float]) -> Fetch
    base = (base_url or DEFAULT_API_URL).rstrip("/")

    def fetch(path):
        # type: (str) -> Dict[str, Any]
        request = urllib.request.Request(base + path, method="GET")
        request.add_header("Accept", "application/vnd.github+json")
        request.add_header("X-GitHub-Api-Version", "2022-11-28")
        if token:
            # Unredirected, so a redirect to another host never carries the token there.
            request.add_unredirected_header("Authorization", "Bearer " + token)
        try:
            with open_url(request, timeout=TIMEOUT_SECONDS) as response:
                status = getattr(response, "status", None)
                body = response.read()
        except urllib.error.HTTPError as error:
            status = error.code
            limit = rate_limit(status, error.headers or {}, lambda: _error_body(error), clock())
            error.close()
            if limit is not None:
                until = "" if limit.wait is None else " until %s" % format_time(limit.at + limit.wait)
                raise ApiError("HTTP %d rate limit for %s%s" % (status, path, until), retryable=True, rate_limit=limit)
            raise ApiError("HTTP %d for %s" % (status, path), retryable=500 <= status < 600)
        except (OSError, http.client.HTTPException) as error:
            cause = error.reason if isinstance(error, urllib.error.URLError) else error
            retryable = (isinstance(cause, (OSError, http.client.IncompleteRead))
                         and not isinstance(cause, ssl.SSLCertVerificationError))
            raise ApiError("%s for %s" % (type(error).__name__, path), retryable=retryable)
        answer_label = "answer for %s" % path
        if status is not None:
            answer_label += " (HTTP %s)" % status
        try:
            answer = json.loads(body.decode("utf-8"))
        except (ValueError, RecursionError):
            raise ApiError("%s is not JSON" % answer_label)
        if not isinstance(answer, dict):
            raise ApiError("%s is not a JSON object" % answer_label)
        return answer

    return fetch


def fetch_from_env(env=None):
    # type: (Optional[Dict[str, str]]) -> Fetch
    env = os.environ if env is None else env
    return make_fetch(env.get(TOKEN_ENV, ""), env.get("GITHUB_API_URL") or DEFAULT_API_URL)


def format_time(epoch):
    # type: (float) -> str
    """Epoch seconds as an API time such as 2026-01-19T10:00:00Z."""
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(epoch))


def parse_time(text):
    # type: (Any) -> Optional[datetime.datetime]
    """An API time such as 2026-01-19T10:00:00Z as an aware UTC datetime, or None for anything else.
    datetime.fromisoformat cannot read the trailing Z before Python 3.11."""
    if not isinstance(text, str):
        return None
    match = _TIME.fullmatch(text)
    if not match:
        return None
    try:
        return datetime.datetime(*(int(part) for part in match.groups()), tzinfo=datetime.timezone.utc)
    except ValueError:
        return None
