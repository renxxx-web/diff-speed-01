# diff-speed-01 — a faster makefun-diff

`solve.js` is a dependency-free ES module whose `run({ old, new })` returns exactly
the patch makefun-diff 1.0.0 returns, computed faster: the same edit-script rule
(common prefix, common suffix, then Myers's greedy search with make.fun's
tie-break) with the search's furthest-x levels held in one flat Int32Array and
lines compared as integer ids instead of path objects and strings. `main.ts` is
the harness driver: it reads `/input/cases.json`, answers each case with `run`,
and writes `/output/answers.json`.

MIT licensed (LICENSE).
