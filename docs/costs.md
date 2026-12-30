# Costs

The cost ledger records what the studio and its products cost in real money: hosting, domains, databases, storage, email, payments, monitoring, sign-in services, AI APIs and tools. Everything except the Claude subscription belongs here. It is a list the Product Director keeps, not accounting. There are no invoices, no reconciliation, no bank or provider connections and no network calls.

## What an entry holds

- An id (`C-7`), given by the harness.
- `--product`: a product the studio knows (`studio product list`, or one with a planner session), or `studio` for a shared cost not tied to one product (1Password, GitHub, a domain of the studio itself).
- `--category`: `hosting`, `domain`, `database`, `storage`, `email`, `payments`, `monitoring`, `auth`, `ai-api`, `tools` or `other`.
- `--what`: what it is for, at most 100 characters. `--provider` (optional): who is paid, at most 60.
- `--amount`: a positive number with at most two decimals and a dot (`12`, `12.50`), at most 1,000,000.00. It is stored as whole cents, so every sum is exact.
- `--currency`: `EUR`, `USD`, `GBP`, `RON` or `CHF`. The default is the `STUDIO_CURRENCY` setting (EUR unless changed in Settings).
- `--cadence`: `one-off`, `monthly` or `yearly`.
- `--starts` (default today), `--renews` (the next renewal day, monthly and yearly only), `--ends` (optional). Days are `YYYY-MM-DD`.
- `--approval` (optional): the question it was approved in (`Q-12`). `--note` (optional): at most 200 characters.
- Its status: `active` or `ended`.

Text never holds secrets, card numbers, email addresses, code or markup: such text is refused. That is a hygiene check, not a guarantee, so the rule is not to write them.

## Where entries come from

1. **An approved spend question.** An agent that needs something that costs money asks with the amount:

   ```sh
   studio ask --project tally --action spend --amount 12 --cadence monthly --category hosting \
     --what "Web hosting for the API" --provider "Provider X" "Approve hosting for tally?"
   ```

   `--currency` and `--product` are optional (the product defaults to `--project` when it is a known product, else `studio`). The question then offers exactly Approve and Decline, and its card shows the cost in plain words, for example "€12.00 a month, hosting, Provider X, for tally — about €144.00 a year". When the Director approves it (in the Console or with `studio answer set`, never from Telegram, since spend is always dashboard tier), the harness writes the entry itself, with the question's ref. It writes exactly one entry per approved question, however often the answer is read again or how many processes do it: the entry is written under the ledger's lock, keyed by the question's ref. An entry that says it came from an approval counts only while the question store still shows that approval for the same cost. Otherwise the Console shows it as "Not backed by an approval" and leaves it out of every sum. A spend question asked without the amount still works. Its card says "no amount given" and its Approve records nothing.
2. **The Director, by hand.** On the Costs page ("Add a cost", then Edit and End on an entry), or at their own terminal:

   ```sh
   studio costs add --product studio --category tools --what "Password manager" --amount 8 --cadence monthly
   studio costs edit C-7 --amount 9 --renews 2027-02-01     # "" clears an optional field
   studio costs end C-7 [--on 2027-03-31] [--note "moved to another plan"]
   ```

   Add, edit and end are the Director's own: the command refuses in agent and CI sessions (`lib/agent-markers.js`). The Console's forms work from the Director's allowlisted phone over Tailscale too, like the Lessons page, and record the source `console-remote`.

Every change is a new line in the ledger: an edit or an end appends the entry's next revision, and the history keeps every earlier one. Nothing is rewritten or deleted.

## Reading them

```sh
studio costs list [--product P] [--category C] [--json]
studio costs show C-7 [--json]      # with its history
```

Agents may read the ledger. A planner session may run `studio costs list` (the only costs rule in its allowlist).

The Console's **Costs** page (in the Work group, after Lessons) shows, in this order:

- **What it costs**, one card per currency: the monthly run-rate (active monthly costs plus a twelfth of the active yearly ones, rounded half up to the cent), the yearly projection (monthly × 12 plus yearly) and the one-off costs that started this calendar year. Amounts in different currencies are never added together or converted.
- **Filters**: one count card per product (and "All") that filters the page, and a category dropdown. Both are kept in the address (`?product=…&category=…`), so a filtered page works without JavaScript and can be bookmarked.
- **Upcoming renewals**: the active recurring costs whose next renewal day is within 60 days, by date. A renewal day that has passed is marked: the entry still says it renews then, so either set its next renewal day or end it. Renewal days are never moved on by themselves.
- **Entries**: a table with each entry's status and the question it was approved in. Choosing an entry shows its history, Edit and End.

`studio doctor` (and Health in the Console) has a `cost-renewals` check in the Costs group. It warns when an active recurring cost renews within 14 days or its renewal day has passed, and is information otherwise. It never fails and never needs you.

## Files

`STUDIO_STATE_DIR/costs/` (folders 700, files 600):

- `ledger.jsonl`: one line per change, each a whole snapshot of one entry (`v: 1`, `id`, `rev`, `ts`, `source`, the fields above, `status`). The highest revision of an id is the entry now. Lines that are not valid entries (edited by hand, cut off by a crash, or of another version) are skipped and counted, and are never fatal: the Console and doctor keep working.
- `ids/C-n`: one file per id given out, created exclusively, so an id never repeats.
- `.lock`: the lock, the same kind as the question store's.

`source` is where a line came from: `director-terminal`, `console`, `console-remote`, or `approval` (the harness, for an approved spend question; only the first revision of an entry can have it).
