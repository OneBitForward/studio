# Choosing local models

`studio bench` measures local models on small, repeatable tasks (retrieval, summaries, routing, drafting, speed, running two models at once). Re-run it when a new model is released that could replace one in `models/manifest.txt`, and again when real project documents are available (pass them with `--dataset`). It talks only to Ollama on this machine, never pulls or deletes models (it prints the `ollama pull` command when a model is missing), and refuses cloud models.

```bash
bin/studio bench embed qwen3-embedding:4b embeddinggemma
bin/studio bench prose qwen3:30b-a3b-instruct-2507-q4_K_M --think off
bin/studio bench concurrency qwen3-coder:30b qwen3:30b-a3b-instruct-2507-q4_K_M
bin/studio bench compare benchmarks/models/baseline-2026-12-28 benchmarks/results
```

Results land in `benchmarks/results/` (gitignored). Scoring, dataset format and caveats are in [benchmarks/models/README.md](../benchmarks/models/README.md); the 2026-12-28 baseline and the decision it supports are in [RESULTS.md](../benchmarks/models/baseline-2026-12-28/RESULTS.md).
