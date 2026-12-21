#!/usr/bin/env bash
# The commit a mobile release builds and signs: ios-testflight.yml and ios-build.yml (TestFlight),
# mobile-release-android.yml (Play internal testing). Bash, git and jq only, so it runs in the tooling-only jobs that
# check out nothing but scripts/release at the workflow commit.
#
#   mobile-release-target.sh resolve [--main <ref>] [--no-fetch] [--] <tag>
#       the commit to build. With a tag (@tinychat/frontend@X.Y.Z or @tinychat/frontend@X.Y.Z-beta.N): the commit the
#       tag points at. With an empty tag (a manual dispatch): GITHUB_SHA. The commit must be on freshly fetched main,
#       and its frontend/package.json must be @tinychat/frontend at a release version (the tag's version, with a tag).
#   mobile-release-target.sh verify [--main <ref>] [--no-fetch] [--] <build sha> <tag>
#       before signing: WORKFLOW_SHA and <build sha> are on freshly fetched main, the tag (when not empty) points at
#       <build sha>, and frontend/package.json at <build sha> is @tinychat/frontend at a release version (the tag's).
#
# <tag> is always passed, "" for none. Options come before the positional arguments: the first positional argument
# or -- ends them, and every argument after that is positional. Workflows pass -- before their inputs.
# Both print and, when GITHUB_OUTPUT is set, write sha, version and short-version (X.Y.Z, beta suffix dropped).
# --main <ref> checks against another ref than origin/main; --no-fetch uses the refs already present (local tests).
set -euo pipefail

PACKAGE=@tinychat/frontend
TAG_RE='^@tinychat/frontend@[0-9]+\.[0-9]+\.[0-9]+(-beta\.[0-9]+)?$'
VERSION_RE='^[0-9]+\.[0-9]+\.[0-9]+(-beta\.[0-9]+)?$'
SHA_RE='^[0-9a-f]{40}$'

main_ref=origin/main
fetch=true
prefix=

fail() { echo "::error::$prefix$1"; exit 1; }
usage() {
  echo "usage: mobile-release-target.sh resolve|verify [--main <ref>] [--no-fetch] [--] [<build sha>] <tag>" >&2
  exit 2
}

check_tag() {
  [[ $1 =~ $TAG_RE ]] || fail "tag must be $PACKAGE@X.Y.Z or $PACKAGE@X.Y.Z-beta.N, got '$1'"
}

# Fresh main (and the tag, when given) from origin.
fetch_refs() {
  local tag=$1 refs=(+refs/heads/main:refs/remotes/origin/main)
  [ "$fetch" = true ] || return 0
  [ -z "$tag" ] || refs+=("+refs/tags/$tag:refs/tags/$tag")
  git fetch --force --no-tags origin "${refs[@]}" >&2 || fail "cannot fetch main${tag:+ and $tag} from origin"
}

require_on_main() {
  local sha=$1 what=$2
  git rev-parse --verify -q "$main_ref^{commit}" >/dev/null || fail "unknown main ref $main_ref"
  git cat-file -e "$sha^{commit}" 2>/dev/null || fail "unknown $what $sha"
  git merge-base --is-ancestor "$sha" "$main_ref" || fail "$what $sha is not on main ($main_ref)"
}

# frontend/package.json at $1: @tinychat/frontend at a release version, the tag's ($2) when one is given.
read_version() {
  local sha=$1 tag=$2 json name
  json=$(git show "$sha:frontend/package.json" 2>/dev/null) || fail "$sha has no frontend/package.json"
  name=$(jq -er '.name' <<<"$json" 2>/dev/null) || fail "frontend/package.json at $sha has no name"
  version=$(jq -er '.version' <<<"$json" 2>/dev/null) || fail "frontend/package.json at $sha has no version"
  [ "$name" = "$PACKAGE" ] || fail "frontend/package.json at $sha is '$name', not $PACKAGE"
  [[ $version =~ $VERSION_RE ]] || fail "frontend/package.json at $sha has version '$version', not X.Y.Z or X.Y.Z-beta.N"
  if [ -n "$tag" ] && [ "$version" != "${tag#"$PACKAGE@"}" ]; then
    fail "frontend/package.json at $sha has version $version, not ${tag#"$PACKAGE@"} ($tag)"
  fi
}

write_outputs() {
  local sha=$1 short=${version%%-beta.*}
  printf 'sha=%s\nversion=%s\nshort-version=%s\n' "$sha" "$version" "$short"
  if [ -n "${GITHUB_OUTPUT:-}" ]; then
    printf 'sha=%s\nversion=%s\nshort-version=%s\n' "$sha" "$version" "$short" >> "$GITHUB_OUTPUT"
  fi
}

resolve() {
  local tag=$1 sha
  if [ -n "$tag" ]; then
    check_tag "$tag"
    fetch_refs "$tag"
    sha=$(git rev-parse --verify -q "refs/tags/$tag^{commit}") || fail "no tag $tag"
    require_on_main "$sha" "commit of $tag"
  else
    [[ ${GITHUB_SHA:-} =~ $SHA_RE ]] || fail "GITHUB_SHA must be a full commit SHA, got '${GITHUB_SHA:-}'"
    sha=$GITHUB_SHA
    fetch_refs ""
    require_on_main "$sha" "commit"
  fi
  read_version "$sha" "$tag"
  write_outputs "$sha"
}

verify() {
  local build=$1 tag=$2 tagged
  prefix="Refusing to sign: "
  [[ ${WORKFLOW_SHA:-} =~ $SHA_RE ]] || fail "WORKFLOW_SHA must be the workflow's full commit SHA, got '${WORKFLOW_SHA:-}'"
  [[ $build =~ $SHA_RE ]] || fail "the build ref must be a full commit SHA, got '$build'"
  [ -z "$tag" ] || check_tag "$tag"
  fetch_refs "$tag"
  require_on_main "$WORKFLOW_SHA" "workflow commit"
  require_on_main "$build" "build commit"
  if [ -n "$tag" ]; then
    tagged=$(git rev-parse --verify -q "refs/tags/$tag^{commit}") || fail "no tag $tag"
    [ "$tagged" = "$build" ] || fail "$tag points at $tagged, not the build commit $build"
  fi
  read_version "$build" "$tag"
  write_outputs "$build"
}

command=${1:-}
[ $# -eq 0 ] || shift
# Options first; the first positional argument or -- ends them.
while [ $# -gt 0 ]; do
  case "$1" in
    --main)
      [ $# -ge 2 ] && [ -n "$2" ] || usage
      main_ref=$2
      shift 2
      ;;
    --no-fetch) fetch=false; shift ;;
    --) shift; break ;;
    -*) usage ;;
    *) break ;;
  esac
done
positional=("$@")

case "$command" in
  resolve)
    [ "${#positional[@]}" -eq 1 ] || usage
    resolve "${positional[0]}"
    ;;
  verify)
    [ "${#positional[@]}" -eq 2 ] || usage
    verify "${positional[0]}" "${positional[1]}"
    ;;
  *) usage ;;
esac
