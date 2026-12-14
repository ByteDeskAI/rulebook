---
provider: claude
topic: worktrees
title: "Claude Code worktree creation and removal"
summary: "WorktreeCreate replaces native checkout creation. PreToolUse checks Bash commands. WorktreeRemove handles cleanup."
tags: [claude, hooks, WorktreeCreate, WorktreeRemove, git]
verified: "2026-12-13"
sources:
  - "https://code.claude.com/docs/en/hooks#worktreecreate"
  - "https://code.claude.com/docs/en/hooks#worktreeremove"
  - "https://code.claude.com/docs/en/cli-reference"
---

# Claude Code worktrees

Claude passes the current working directory and a supplied or generated name to WorktreeCreate for isolated sessions, EnterWorktree and isolated agents. A command hook creates the checkout and prints the absolute path on the last nonempty stdout line. Send diagnostics to stderr. A failure stops creation. The hook replaces native setup, including .worktreeinclude processing.

Pair creation with WorktreeRemove. Check worktree_path against Git's registered worktrees before cleanup and preserve work that still needs review. Use a Bash PreToolUse guard for shell commands. Provide creation settings at launch to cover --worktree with --tmux, which runs before plugin loading.

Rulebook generates session-specific settings only for an explicitly initialized project with a supported locked worktree.root and a registered worktree lifecycle provider. Run rulebook worktree claude-settings from that project.
