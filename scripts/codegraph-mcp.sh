#!/usr/bin/env bash
# Serves CodeGraph's MCP tools against the MAIN checkout's index, even when
# the session lives in a linked git worktree (which has an empty `.codegraph/`
# skeleton: only `.gitignore` is tracked, never `codegraph.db`).
#
# Wired in from opencode.jsonc's and .mcp.json's codegraph servers. Uses
# --git-common-dir to find the main checkout from any linked worktree.

set -euo pipefail

script_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" >/dev/null && pwd)"
repo_root="$(dirname "${script_dir}")"
main_git="$(git -C "${repo_root}" rev-parse --path-format=absolute --git-common-dir)"
# A bare repository has no checkout to serve, and a `--separate-git-dir`
# layout answers with the git directory itself. Failing loudly beats serving
# a directory that holds no index (!256 R5). The bare test asks the git
# directory, not the checkout this runs from: a linked worktree of a bare
# repository kept in `.git` answers `false` about itself (!256 R8).
if [[ "${main_git}" != */.git ]] || [[ "$(git --git-dir="${main_git}" rev-parse --is-bare-repository)" == true ]]; then
  echo "codegraph-mcp.sh: no main checkout to serve: ${main_git}" >&2
  exit 1
fi
main_root="${main_git%%/.git}"

exec codegraph serve --mcp --path "${main_root}"
