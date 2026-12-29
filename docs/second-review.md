# Second review

`bin/studio review 42` reviews PR 42 of the repository in the current directory, so it also works from product repositories. It fetches the PR head from `origin`, checks it out in a temporary detached worktree (your working tree is never touched, and the worktree is always removed), runs the reviewer with the prompt in `review/prompt.md`, and posts one review with `event=COMMENT` through `gh api`. Findings on changed lines become inline comments. Other findings are listed in the review body. It never approves or requests changes.

- Codex: `codex exec --sandbox read-only --ephemeral`, plus `-m "$STUDIO_CODEX_MODEL"` when set.
- Claude: `claude -p` with the model from `STUDIO_CLAUDE_REVIEW_MODEL`, read-only tools and `git diff/log/show` only. It uses the logged-in subscription. `ANTHROPIC_API_KEY` is removed from its environment.
- `--no-post` (or `--dry-run`) prints the review and posts nothing. `STUDIO_REVIEWER=both` posts one review per reviewer. `none` exits 0.
- Exit code 0 means the review ran, whatever it found. Non-zero means it could not run or could not post.
