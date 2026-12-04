# OMP Pre-Apply Review

Preview the agent’s proposed file changes in OMP before anything is written. Apply the whole diff, approve individual files, or reject everything.

## Install

```bash
omp plugin install github:FilipNikolovski/omp-pre-apply-review
```

For a local checkout, run `omp plugin link .` from the repo root. Restart OMP after installing or linking.

## Review controls

- `←` / `→`: switch files. `n` / `p`: jump between hunks.
- `Space`: include or exclude the current file. All files start selected.
- `a` then `Enter`: apply selected files. `Esc`: reject the proposal.

Agent shell and eval tools are blocked by default because their writes can’t be previewed.
