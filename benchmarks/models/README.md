# Local model benchmark

`studio bench` measures local Ollama models on small, repeatable tasks so a model choice rests on numbers and can be repeated when a new model appears. The runner is `lib/bench.js`. The first results are in [baseline-2026-12-28](baseline-2026-12-28/RESULTS.md).

## Commands

```bash
bin/studio bench list
bin/studio bench embed qwen3-embedding:4b embeddinggemma
bin/studio bench prose qwen3:30b-a3b-instruct-2507-q4_K_M --think off
bin/studio bench concurrency qwen3-coder:30b qwen3:30b-a3b-instruct-2507-q4_K_M
bin/studio bench compare benchmarks/models/baseline-2026-12-28 benchmarks/results
bin/studio bench compare --json
```

Options: `--allow-baseline` (only to write a new baseline), `--out DIR`, `--dataset DIR`, `--think on|off` (prose), `--seed N` (default 42), `--ctx N` (default 8192), `--dry-run`.

- Results go to `benchmarks/results/` (gitignored) unless `--out` says otherwise. One JSON file per task and model, named `<task>_<model>_<UTC time>.json`. Files are created exclusively (never overwritten), with owner-only permissions, and `--out` may not contain a symbolic link (links directly under `/`, such as macOS `/tmp`, are allowed) or resolve to a place inside inside `benchmarks/models/` unless you pass `--allow-baseline`. Commit a result set only on purpose, as a dated folder like the baseline. **Results produced from real documents contain their content (summaries, requests, drafts, misses) and must never be committed.**
- Safety: the runner talks only to Ollama on this machine. It uses `node:http` with its own agent (no proxy, no redirects), refuses any other `OLLAMA_HOST`, checks that each connection really lands on a loopback address, and refuses to run when Node is set to use an environment proxy (`bin/studio` also starts Node without proxy variables). It refuses models that Ollama marks as remote, even under a local-looking name. It refuses cloud models (names ending in `-cloud` or containing `:cloud`). It never pulls or deletes models: a missing model gets a message with the `ollama pull` command to run yourself. It unloads (does not delete) the models it used when it finishes.
- Every result records the model digest and size, the Ollama version, the date, the options, the dataset hash and the machine class (CPU, cores, RAM; no host name). The `schema` field is the result format version (now 1), so old and new runs stay comparable.

## Tasks and scoring

**embed** (retrieval). For each of 50 queries, rank 63 passages by cosine similarity and find where the right passage lands. Reported: R@1 (right passage first), R@5 (in the top five), MRR (mean of 1/rank). It runs each model plain and, for models with known prefixes, with their recommended query and passage prefixes. Speed is the best of two batch calls (passages/s and queries/s). Memory is the resident size after loading.

**prose** (chat models), run with temperature 0:
- Summaries: six source texts (design note, pull request, incident report, meeting notes, specification, changelog) with eight planted facts each. A fact counts as kept when its pattern in `facts.json` matches the summary (case-insensitive regular expression). The score is kept facts out of 48. Numbers in the summary that are not in the source are listed as unsupported.
- Routing: 60 requests labelled with one of six categories. The model must answer with only `{"category": "..."}`. Accuracy counts the right category. JSON validity is strict (exactly that object) and lenient (an object found inside other text).
- Drafting: five short status messages. Each is checked against its word limit and a list of required details (patterns), and for emoji.
- Speed: generation tokens per second, time to first token, prompt tokens per second, cold load time.
- Thinking: models that support thinking get `think` set by `--think` (default off). `gpt-oss` cannot switch it off, so it gets the lowest level. Models without thinking get no `think` parameter. The result records what was requested and what was sent.

**concurrency** (two models). Generates 400 tokens with model A alone, with B alone while A is loaded, with both at the same moment, and once more in sequence. Shows how much each slows when both work at once and how much memory both take.

## Datasets

A dataset is a folder (default `datasets/default`), all parts optional but each task needs its own:

- `embed.json`: `{"passages": [text...], "queries": [[passageIndex, text]...]}`
- `routing.json`: `{"categories": [...], "items": [[text, category]...]}`
- `drafting.json`: `[{"prompt", "maxw", "must": [pattern...]}]`
- `docs/*.txt` with `facts.json`: `{"file.txt": {"kind": "design note", "facts": [[name, pattern]...]}}`
- `embed_prefixes.json` (optional): `{"model-base-name": {"q": "query prefix", "p": "passage prefix"}}`

Use `--dataset DIR` to run the same tasks on real project documents. Dataset files are limited in size (5 MB per JSON file, 200 KB per document, 200 documents) and patterns to 200 characters without nested quantifiers; patterns run in a worker thread with a 2-second limit, and a pattern that exceeds it makes the dataset invalid (exit 2). Responses from Ollama are capped at 20 MB. Keep such a folder outside the repository when the content is private; the default dataset is synthetic and public. The dataset hash in each result tells you whether two runs used the same data.

## Caveats

- The sets are small and home-made. A difference of one or two points is noise.
- The retrieval set is nearly saturated: several models score 0.98 or better, so it cannot rank the top group.
- Fact and detail scoring uses keywords and patterns. This favours longer summaries. Read the summaries when scores are close.
- One seed, one run per model, no spread.
- Routing labels are debatable for some requests.
- The source texts are under 1,000 words each. Long-document behaviour is not tested.
- Speed depends on what else the machine is doing. Compare only runs from the same machine class.
