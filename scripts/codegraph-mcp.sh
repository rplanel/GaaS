#!/usr/bin/env bash
# Serves CodeGraph's MCP tools against the MAIN checkout's index, even when
# the session lives in a linked git worktree (which has an empty `.codegraph/`
# skeleton: only `.gitignore` is tracked, never `codegraph.db`).
#
# Wired in from opencode.jsonc's mcp.servers.codegraph command. Uses
# --git-common-dir to find the main checkout from any linked worktree.

set -euo pipefail

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo_root="$(dirname "${script_dir}")"
main_git="$(git -C "${repo_root}" rev-parse --path-format=absolute --git-common-dir)"
main_root="${main_git%%/.git}"

exec codegraph serve --mcp --path "${main_root}"
