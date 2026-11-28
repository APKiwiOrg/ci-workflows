#!/bin/sh
# check-workflows.sh - the three rules every workflow and action in this public repository keeps.
#   1. Every workflow job runs on a pinned GitHub-hosted image, never on a self-hosted runner. The repository
#      is public, so a pull request could run code on one, and the org's self-hosted runners are the dev Mac.
#      A fleet label need not say self-hosted, so this is an allowlist. The one other form reads a runner class
#      from the caller, exactly ${{ vars.CI_RUNNER_<CLASS> || '<image>' }}, and its workflow must hold the
#      Check runners step or call site-config.yml, which holds it. An action runs on its caller's runner, so
#      this reads workflows only.
#   2. Every third-party action and reusable workflow is pinned to a full commit SHA, in every workflow
#      under .github/workflows and every action.yml or action.yaml under .github/actions. In a workflow a
#      local `./` reference is exempt, since it is the same commit as the workflow.
#   3. An action.yml or action.yaml holds no local `./` or `../` reference. Inside a composite action such a
#      path is the caller's workspace, not this repository's commit, so it would run the caller's code.
# Pure POSIX sh, grep, awk and find, so it runs the same in the pre-commit hook, in CI and by hand.
fail=0

# Exits 0 when a job's runs-on is neither a pinned hosted image nor a checked class line, naming each one.
has_unhosted() {
  awk -v file="$1" '
    function refuse(why) { printf "check-workflows: %s:%d: %s: %s\n", file, NR, why, $0 > "/dev/stderr"; bad = 1 }
    BEGIN {
      image = "(ubuntu-[0-9]+\\.[0-9]+(-arm)?|windows-[0-9]+|macos-[0-9]+)"
      class = "^\\$\\{\\{ vars\\.CI_RUNNER_(LIGHT|BUILD|DATABASE|HEAVY|LONG|DEPLOY|STRESS|GPU|WINDOWS|MACOS) \\|\\| \047" image "\047 \\}\\}$"
    }
    /^[[:space:]]*-[[:space:]]+name:[[:space:]]*["\047]?Check runners["\047]?[[:space:]]*$/ { checked = 1 }
    /^[[:space:]]+uses:[[:space:]]*\.\/\.github\/workflows\/site-config\.yml[[:space:]]*$/ { checked = 1 }
    /^[[:space:]]*runs-on:/ {
      value = $0
      sub(/^[[:space:]]*runs-on:[[:space:]]*/, "", value)
      sub(/[[:space:]]+$/, "", value)
      if (value ~ ("^" image "$")) next
      if (value ~ class) { class_line = NR; next }
      refuse("not a pinned GitHub-hosted image or a runner class with a hosted fallback")
    }
    END {
      if (class_line && !checked) {
        printf "check-workflows: %s:%d: a runner class needs a Check runners step or a site-config.yml call in the same workflow\n", file, class_line > "/dev/stderr"
        bad = 1
      }
      exit !bad
    }
  ' "$1"
}

# Exits 0 when the file has a third-party `uses:` that is not pinned to a full SHA, naming each one.
has_unpinned() {
  grep -nE '^[[:space:]]*(-[[:space:]]*)?uses:[[:space:]]*[^.[:space:]]' "$1" | while IFS= read -r line; do
    case "$line" in
      *@[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]*) ;;
      *) echo "check-workflows: $1: not pinned to a full SHA: $line" >&2; echo x ;;
    esac
  done | grep -q x
}

# Exits 0 when the file has a `uses:` that is a relative path, naming each one.
has_local() {
  if grep -nE "^[[:space:]]*(-[[:space:]]*)?uses:[[:space:]]*[\"']?\." "$1" >&2; then
    echo "check-workflows: $1: a relative uses: inside an action is the caller's workspace" >&2
    return 0
  fi
  return 1
}

for f in .github/workflows/*.yml; do
  [ -f "$f" ] || continue
  has_unhosted "$f" && fail=1
  has_unpinned "$f" && fail=1
done

if [ -d .github/actions ]; then
  # One path per line, so a folder name with a space still reads as one path.
  saved_ifs=$IFS
  IFS='
'
  set -f
  for f in $(find .github/actions -type f \( -name action.yml -o -name action.yaml \) | sort); do
    has_unpinned "$f" && fail=1
    has_local "$f" && fail=1
  done
  set +f
  IFS=$saved_ifs
fi

if [ "$fail" -eq 0 ]; then
  echo "check-workflows: every workflow is hosted, every workflow and action is SHA-pinned, and no action uses a relative path"
fi
exit $fail
