# OMP Pre-Apply Review

Preview the agent’s `edit`, `write`, and `review_patch` changes before they’re applied. Apply the whole diff, approve individual files, or reject everything.

## Install

```bash
omp plugin install github:FilipNikolovski/omp-pre-apply-review
```

For a local checkout, run `omp plugin link .` from the repo root. Restart OMP after installing or linking.

## Review controls

- `←` / `→`: switch files. `n` / `p`: jump between hunks.
- `Space`: include or exclude the current file. All files start selected.
- `a` then `Enter`: apply selected files. `Esc`: reject the proposal.

Shell and eval are available by default, but their writes aren’t previewed. Run `omp --review-strict` to block tools whose writes can’t be previewed.
