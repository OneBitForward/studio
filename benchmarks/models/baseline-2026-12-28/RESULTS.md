# Baseline: local model benchmark, 2026-12-28

Machine class: Apple M4 Max, 64 GB. All models ran 100% on the GPU through the local Ollama, one at a time. Dataset: `datasets/default` (63 passages and 50 queries; 6 source texts with 48 planted facts; 60 routing requests; 5 drafting prompts). Sampling: temperature 0, one seed, context 8192.

The JSON files in this folder are these runs converted to the current result schema (`schema: 1`). The runs used earlier ad-hoc scripts, so Ollama version and the dataset hash are `null`, and the machine class is recorded as assumed. Re-runs with `studio bench` fill these in. A re-run of `qwen3-embedding:4b` with the new command (2026-12-28) reproduced the table row exactly: R@1 1.00, R@5 1.00, MRR 1.000, 22 passages/s, 55 queries/s, 5.9 GB.

## Decision

- Prose model (summaries, routing, status drafts): `qwen3:30b-a3b-instruct-2507-q4_K_M`, thinking off. It kept the most planted facts (43 of 48), had valid strict JSON on all 60 routing requests, and runs at about 115 tokens/s with 0.7 s to the first token. It replaces `qwen3:8b` (34 facts, 0.883 routing, 77 tok/s) on facts, routing accuracy and speed.
- The plain `qwen3:30b` tag is a thinking-only model. With thinking off it produced no valid routing JSON (0 of 60) and is not usable for strict JSON. Do not use it.
- Embeddings: `qwen3-embedding:4b` (perfect on this set, 5.9 GB, 22 passages/s). Runner-up: `embeddinggemma` (MRR 0.983, six times smaller, 140 passages/s). Pick the runner-up when speed or memory matters more than the last point of quality.
- Both 30B-class models (`qwen3-coder:30b` and the prose model) fit in memory together (about 38 GB resident).

## Embeddings

"plain" sends text as is. "prefixed" adds the instruction prefixes the model's authors recommend. Throughput is the best of two batch calls; queries/s is for single short texts in one batch. GB is resident memory after loading.

| model | mode | R@1 | R@5 | MRR | passages/s | queries/s | GB |
|---|---|---|---|---|---|---|---|
| qwen3-embedding:4b | plain | 1.00 | 1.00 | 1.000 | 22 | 55 | 5.9 |
| qwen3-embedding:4b | prefixed | 1.00 | 1.00 | 1.000 | 22 | 23 | 5.9 |
| snowflake-arctic-embed2 | prefixed | 0.98 | 1.00 | 0.987 | 89 | 124 | 0.7 |
| snowflake-arctic-embed2 | plain | 0.98 | 1.00 | 0.985 | 89 | 141 | 0.7 |
| embeddinggemma | plain | 0.98 | 0.98 | 0.983 | 140 | 240 | 0.7 |
| embeddinggemma | prefixed | 0.98 | 0.98 | 0.983 | 137 | 175 | 0.7 |
| mxbai-embed-large | plain | 0.96 | 0.98 | 0.971 | 90 | 146 | 0.6 |
| mxbai-embed-large | prefixed | 0.96 | 0.98 | 0.971 | 90 | 95 | 0.6 |
| qwen3-embedding:0.6b | plain | 0.96 | 0.98 | 0.969 | 82 | 171 | 3.0 |
| qwen3-embedding:0.6b | prefixed | 0.94 | 1.00 | 0.957 | 82 | 82 | 3.0 |
| bge-m3 | plain | 0.92 | 1.00 | 0.954 | 87 | 139 | 0.7 |
| nomic-embed-text | prefixed | 0.94 | 0.96 | 0.950 | 197 | 284 | 0.3 |
| nomic-embed-text | plain | 0.92 | 0.96 | 0.940 | 200 | 320 | 0.3 |

Memory figures come from `ollama ps` and depend on each model's default context; they are not a like-for-like comparison.

## Prose

Facts: planted facts kept in six summaries (48 possible). Routing: accuracy over 60 requests. JSON: share of routing answers that were exactly `{"category": ...}`. Len ok / musts: of 5 drafts, how many stayed within the word limit / contained all required details. tok/s and time to first token are averages over the summaries.

| model | think | facts | routing | JSON ok | len ok | musts | tok/s | ttft s | GB |
|---|---|---|---|---|---|---|---|---|---|
| qwen3:30b-a3b-instruct-2507-q4_K_M | off | 43/48 | 0.933 | 1.00 | 5/5 | 4/5 | 115.4 | 0.71 | 19.0 |
| mistral-small3.2 | n/a | 39/48 | 0.950 | 1.00 | 5/5 | 4/5 | 31.6 | 4.08 | unknown |
| qwen3:30b (thinking-only tag) | off | 38/48 | 0.000 | 0.00 | 0/5 | 5/5 | 115.0 | 0.71 | 19.0 |
| qwen3-coder:30b | n/a | 36/48 | 0.967 | 1.00 | 5/5 | 4/5 | 110.1 | 0.71 | 19.0 |
| qwen3:8b | on | 36/48 | 0.867 | 1.00 | 5/5 | 5/5 | 75.9 | 1.34 | 5.2 |
| gemma3:12b | n/a | 35/48 | 0.950 | 1.00 | 5/5 | 4/5 | 48.9 | 2.19 | 7.2 |
| qwen3:14b | off | 34/48 | 0.983 | 1.00 | 5/5 | 4/5 | 46.4 | 2.48 | 9.2 |
| qwen3:8b | off | 34/48 | 0.883 | 1.00 | 5/5 | 4/5 | 77.0 | 1.31 | 5.2 |
| gemma3:27b | n/a | 33/48 | 0.967 | 1.00 | 5/5 | 3/5 | 25.2 | 5.00 | 16.0 |
| gpt-oss:20b | low | 33/48 | 0.900 | 1.00 | 5/5 | 5/5 | 99.2 | 0.73 | 12.0 |

"n/a" means the model has no thinking switch. `gpt-oss` cannot turn thinking off, so it ran at its lowest level. The old script chose what to send by model name, not by what the model supports; `studio bench prose` now asks Ollama and records what it sent.

## Concurrency

`qwen3-coder:30b` (A) and the prose model (B), 400-token generation, tokens per second.

| | A alone | B alone | A simultaneous | B simultaneous |
|---|---|---|---|---|
| tok/s | 113.6 | 118.4 | 82.7 | 90.5 |

Both stay loaded (about 38 GB, all on the GPU). When both generate at the same moment each runs at roughly 70 to 75 percent of its solo speed. Run one after the other, each returned to full speed (111.9 and 116.6 tok/s).

## Caveats

- Small, home-made sets. One point of retrieval recall is half a query. Differences of 0.01 to 0.02 are noise.
- The retrieval set is nearly saturated: three models score 0.98 or better, so it cannot separate the top group. Real project documents would.
- Facts are scored with keywords and regular expressions. That favours longer summaries: the winner wrote about 191 words on average against a 150-word target, `qwen3-coder:30b` about 150. Read the summaries before trusting a small gap.
- One seed, temperature 0, one run per model. No spread is measured.
- Routing labels are debatable for some requests (a few are both a bug and a billing issue). Treat 0.90 to 0.98 as equivalent.
- The six source texts are under 1,000 words each, so long-document behaviour is untested.
- Memory numbers for `mistral-small3.2` in the original run were implausible and are left unknown.

## What was not kept

The raw per-model outputs (full summary texts, every routing answer, draft texts, about 28 KB to 68 KB per model) and run logs were dropped. Each file here keeps the scores, per-document counts, missed facts, routing errors and draft checks. The three scripts live on as `lib/bench.js`; the datasets are in `datasets/default`.
