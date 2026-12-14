---
description: "Standardized ~/.worktrees path convention and immediate post-merge worktree cleanup across all repositories and agents"
mode: always
priority: 14
locked: true
# rulebook:v1 invariants: { worktree.root: "~/.worktrees/{repo}/{task}-{desc}" }
---

# Git Worktrees & Post-Merge Cleanup

Apply this rule only in projects that explicitly enable Rulebook in their own `.rules/config.json` with `initialized: true`. Skip projects with `enabled: false` or `.rulebookignore`. Leave other repositories and their worktrees untouched.

- **Canonical path:** Create every git worktree at `~/.worktrees/<repo-name>/<task-or-issue-number>-<task-description>` (kebab-case, e.g., `~/.worktrees/rulebook/42-add-worktree-rule`). Never create ad-hoc worktrees inside the repository or sibling workspace directories.
- **Mandatory post-merge cleanup:** Every agent MUST clean up its worktree (`git worktree remove <path>`, `git worktree prune`, and remove the merged local branch) after the branch/PR is merged.
- **Immediate cleanup on merge detection:** You may move on to another task while waiting for a merge; however, as soon as the merge is detected complete, immediately pause to clean up the worktree, then go back to what you were doing.
