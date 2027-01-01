#!/bin/sh
# Template-managed: canonical copy is game-template/scripts/tests/check-agent-instructions.test.sh.
# Exercise every instruction rule in an isolated repository, never the caller's index.
set -eu
unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_COMMON_DIR GIT_PREFIX
script=$(CDPATH='' cd -- "$(dirname -- "$0")/.." && pwd)/check-agent-instructions.sh
fixture=$(mktemp -d)
trap 'rm -rf "$fixture"' EXIT HUP INT TERM
git init -q "$fixture"
cd "$fixture"
git config core.autocrlf false
pass=0
fail() {
  printf '%s\n' "$log"
  echo "FAIL: $1 ($how)" >&2
  exit 1
}
# expect CODE MODE [TEXT...]: each TEXT must be printed, or must not be when it starts with !.
# Staged mode runs without an argument, as the hook does.
expect() {
  wanted=$1
  how=$2
  shift 2
  actual=0
  option=$how
  [ "$how" != staged ] || option=
  log=$(sh "$script" ${option:+"$option"} 2>&1) || actual=$?
  [ "$actual" -eq "$wanted" ] || fail "expected $wanted, got $actual"
  for text in "$@"; do
    case $text in
      !*) case $log in *"${text#!}"*) fail "printed: ${text#!}" ;; esac ;;
      *) case $log in *"$text"*) ;; *) fail "did not print: $text" ;; esac ;;
    esac
  done
  pass=$((pass + 1))
}
both() {
  code=$1
  shift
  expect "$code" --tree "$@"
  expect "$code" staged "$@"
}
bytes() { head -c "$1" /dev/zero | tr '\000' x; }
routed='## Routing

| Task | Go To |
| --- | --- |
| Web | https://example.com |
'

both 1 'AGENTS.md: is missing'

{ printf '%s' "$routed"; bytes $((16000 - ${#routed})); } > AGENTS.md
{ printf '@AGENTS.md\n'; bytes 373; } > CLAUDE.md
git add .
both 0 '16384 / 16384 bytes'
printf x >> CLAUDE.md
expect 1 --tree '16385 bytes'
# Staged mode must judge the index, not an unstaged oversized working copy.
expect 0 staged
git add .
expect 1 staged '16385 bytes'
# Unstaged repairs cannot hide an oversized index.
printf '%s' "$routed" > AGENTS.md
expect 1 staged
expect 0 --tree
git add .
expect 0 staged
# Deleting one entry point uses the remaining staged content.
git rm -qf CLAUDE.md
both 0
bytes 16385 > AGENTS.override.md
git add .
both 1 'limit 16384'
git rm -qf AGENTS.override.md
# UTF-8 is measured in bytes, not characters.
{ printf '%s' "$routed"; awk 'BEGIN { for (i=0;i<6000;i++) printf "\303\251\303\251" }'; } > AGENTS.md
git add .
mkdir nested
cd nested
both 1 'limit 16384'
expect 2 --unknown
cd ..

# One run reports every rule. An import inside fenced code does not count.
mkdir docs docs/sub guides
printf '# Lost\n' > docs/LOST.md
printf '# Repo\n\nRules.\n' > AGENTS.md
printf 'See AGENTS.md.\n\n```\n@AGENTS.md\n```\n' > CLAUDE.md
git add .
both 1 'AGENTS.md: has no "## Routing" heading' 'CLAUDE.md: has no line "@AGENTS.md"' \
  'docs/LOST.md: is named neither'
printf '@./AGENTS.md\n' > CLAUDE.md
printf '## Routing\n\n| Work | Read |\n| --- | --- |\n| Web | Ask |\n' > AGENTS.md
git add .
both 1 'headed "Work" and "Read"' 'row "Web" has no target' '!CLAUDE.md:'
# A table under the next heading is not the Routing table.
printf '## Routing\n\n| Task | Go To |\n| --- | --- |\n\n## Next\n\n%s' "${routed#*Routing}" > AGENTS.md
git add .
both 1 'Routing table with no rows'
printf '## Routing\n\nText.\n\n# Next\n\n%s' "${routed#*Routing}" > AGENTS.md
git add .
both 1 'has no table under "## Routing"'
# Markdown draws no table when the delimiter row has another cell count.
printf '## Routing\n\n| Task | Go To |\n| --- |\n| Web | https://example.com |\n' > AGENTS.md
git add .
both 1 'has no table under "## Routing"'

# HUB names ONE and ONE names TWO, so TWO is one hop too far.
printf '[One](ONE.md)\n\n~~~\n[Lost](LOST.md)\n~~~\n' > docs/HUB.md
printf '[Two](TWO.md)\n' > docs/ONE.md
printf '# Two\n' > docs/TWO.md
printf '# Guide\n' > docs/Guide.md
printf '# Page\n' > 'docs/My Page.md'
printf '# Deep\n' > docs/sub/DEEP.md
printf '# Guides\n' > guides/README.md
cat > AGENTS.md <<'EOF'
# Repo

See [gone](docs/GONE.md#part), [hub](docs/HUB.md), [page](<docs/My Page.md>) and [guide](docs/guide.md).
<!-- [lost](docs/LOST.md)
[old](docs/OLD.md) -->

## Routing

| Task | Go To |
| --- | --- |
| Prose | Ask the owner, or run `npm test` |
| Empty | [Later]() |
| Hostless | [web](https://) or `see https://example.com` |
| Short |
| Ghost | `docs/GHOST.md` |
| Folder | `docs/` |
EOF
git add .
both 1 'link docs/GONE.md#part is not a tracked' 'link docs/guide.md is not a tracked' \
  'letter case differs from docs/Guide.md' 'Routing path docs/GHOST.md is not a tracked' \
  'row "Prose" has no target' 'row "Empty" has no target' 'row "Short" has no target' '!row "Ghost"' \
  'row "Hostless" has no target' '!docs/OLD.md' \
  'docs/LOST.md: is named neither' 'docs/TWO.md: is named neither' 'docs/Guide.md: is named neither' \
  '!docs/HUB.md' '!docs/ONE.md' '!docs/My Page.md' '!DEEP.md'

printf 'Read `LOST.md` first.\n' > docs/HUB.md
printf 'Read `docs/ONE.md`, then [two](../docs/TWO.md).\n' > guides/README.md
cat > AGENTS.md <<'EOF'
# Repo

Never recreate `docs/RETIRED.md` or write `[x](docs/FAKE.md)`. See [the
guide][guide] and [a page](docs/My%20Page.md#part "Page").

[guide]: docs/Guide.md
[guide]: docs/GONE.md
[spaced]: <docs/My Page.md> "Page"

```sh
[gone](docs/GONE.md)
```

## Routing

| task | GO TO | Notes |
| :--- | --- | --- |
| Hub | [`HUB.md`](docs/HUB.md) | `docs/NOTE.md` |
| Folder | `guides/` |
| Web | <https://example.com/a> |
| Reference | [Guide] or `docs/*.md` |
| Section | [Repo](#repo) |
| Spaced | [spaced] |
| Number | [one](docs/No%231.md#top) |
EOF
printf '# No 1\n' > 'docs/No#1.md'
git add .
both 0 ' / 16384 bytes'
for file in AGENTS.md CLAUDE.md docs/HUB.md guides/README.md; do
  awk '{ printf "%s\r\n", $0 }' "$file" > crlf.tmp
  mv crlf.tmp "$file"
done
git add .
both 0
# Each mode reads the hop from its own side.
printf '# Guides\n' > guides/README.md
expect 1 --tree 'docs/ONE.md: is named neither'
expect 0 staged
git add .
expect 1 staged 'docs/ONE.md: is named neither'
git add .
# A symlink is a target, but neither mode follows it. update-index makes one on every platform.
link=$(printf 'guides/README.md' | git hash-object -w --stdin)
printf '# Repo\n\n[hub](hub.md)\n\n%s' "$routed" > AGENTS.md
git add .
git update-index --add --cacheinfo "120000,$link,hub.md"
printf '[One](docs/ONE.md)\n' > hub.md
both 1 'docs/ONE.md: is named neither' '!hub.md is not a tracked'
echo "check-agent-instructions.test: $pass passed"
