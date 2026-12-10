# OMP Pre-Apply Review

An Oh-My-Pi plugin that previews the agent changes before they're applied. It allows you to look at the diff, choose which files you'd like to approve or reject, and (optionally) provide a feedback reason on each rejected file.

## Install

```bash
omp plugin install github:FilipNikolovski/omp-pre-apply-review
```

For a local checkout, run `omp plugin link .` from the repo root. Make sure to restart omp after installing the plugin. 

## Review controls

- `←` / `→`: switch files. `n` / `p`: jump between hunks.
- `Space`: include or exclude the current file. Excluding a file focuses its optional reason field in the diff. Type the reason and press `Enter` to save it. Press `r` on an excluded file to revise the reason.
- `a`: if any files are excluded, send their paths and reasons to the agent immediately and apply only the selected files. If none are selected, send feedback without changing any files. If all are selected, `Enter` confirms the full update and no feedback is sent.
- `Esc`: deny the entire proposal without sending feedback, including from a reason prompt.
