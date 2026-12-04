# OMP Pre-Apply Review

Preview the agent’s `edit`, `write`, and `review_patch` changes before they’re applied. Apply the whole diff, approve individual files, or reject everything.

## Install

```bash
omp plugin install github:FilipNikolovski/omp-pre-apply-review
```

For a local checkout, run `omp plugin link .` from the repo root. Restart OMP after installing or linking.

## Review controls

- `←` / `→`: switch files. `n` / `p`: jump between hunks.
- `Space`: include or exclude the current file. All files start selected. Excluding a file focuses its optional reason field in the diff, even at `0/1` selected. Type the reason and press `Enter` to save it. Linked files stay selected or excluded together, but each has its own reason. Press `r` on an excluded file to revise the reason.
- `a`: if any files are excluded, send their paths and reasons to the agent immediately and apply only the selected files. If none are selected, send feedback without changing any files. If all are selected, `Enter` confirms the full update and no feedback is sent.
- `Esc`: deny the entire proposal without sending feedback, including from a reason prompt.
