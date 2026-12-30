# Costs

The cost ledger records what the studio and its products cost in real money: hosting, domains, databases, storage, email, payments, monitoring, sign-in services, AI APIs and tools. Everything except the Claude subscription belongs here. It is a list the Product Director keeps, not accounting. There are no invoices, no reconciliation, no bank or provider connections and no network calls.

## What an entry holds

- An id (`C-7`), given by the harness.
- `--product`: a product the studio knows (`studio product list`, or one with a Product Lead session), or `studio` for a shared cost not tied to one product (1Password, GitHub, a domain of the studio itself).
- `--category`: `hosting`, `domain`, `database`, `storage`, `email`, `payments`, `monitoring`, `auth`, `ai-api`, `tools` or `other`.
- `--what`: what it is for, at most 100 characters. `--provider` (optional): who is paid, at most 60.
- `--amount`: a positive number with at most two decimals and a dot (`12`, `12.50`), at most 1,000,000.00. It is stored as whole cents, so every sum is exact.
- `--currency`: `EUR`, `USD`, `GBP`, `RON` or `CHF`. The default is the `STUDIO_CURRENCY` setting (EUR unless changed in Settings).
- `--cadence`: `one-off`, `monthly` or `yearly`.
- `--starts` (default today), `--renews` (the next renewal day, monthly and yearly only), `--ends` (optional, the last day). Days are `YYYY-MM-DD`. A cost that starts after today counts in no sum until that day (the page shows "Starts …"); a cost whose last day has passed counts in none and never warns about a renewal, even while it is still marked active (the page shows "Ended …").
- `--approval` (optional): a question to link (`Q-12`). It shows as "Approved in" only when that question is the Director's accepted Approve of a spend question for this exact cost; otherwise as "Linked". An entry that an approval created keeps that question's ref for good: an edit cannot change or clear it. `--note` (optional): at most 200 characters.
- Its status: `active` or `ended`.

Text never holds secrets, payment card numbers (13 to 19 digits, together or in groups of three or more, that pass the Luhn check), email addresses, code or markup: such text is refused, in a spend question's words too. That is a hygiene check, not a guarantee, so the rule is not to write them.

## Where entries come from

1. **An approved spend question.** An agent that needs something that costs money asks with the amount:

   ```sh
   studio ask --project tally --action spend --amount 12 --cadence monthly --category hosting \
     --what "Web hosting for the API" --provider "Provider X" "Approve hosting for tally?"
   ```

   `--currency` and `--product` are optional (the product defaults to `--project` when it is a known product, else `studio`). `--what` and `--provider` follow the same rules as an entry's words, checked when the question is asked. The question then offers exactly Approve and Decline. Wherever it can be answered, the structured cost comes first, under "Approve records exactly this:", for example "€12.00 a month, hosting, Provider X, for tally — about €144.00 a year (Web hosting)": on the Console's card and confirm page, in `studio questions` (a line under the question; `costLine` in `--json`), in `studio answer set` (printed before the answer is recorded) and in the Telegram message (information only). That line, not the agent's summary, is what the ledger gets. When the Director approves it (in the Console or with `studio answer set`, never from Telegram, since spend is always dashboard tier), the harness writes the entry itself, with the question's ref; it starts on the local day of the Director's answer. It writes exactly one entry per approved question, however often the answer is read again or how many processes do it: the entry is written under the ledger's lock, keyed by the question's ref. An entry that says it came from an approval counts only while the question store still shows that approval for the same cost. Otherwise the Console shows it as "Not backed by an approval" and leaves it out of every sum. A spend question asked without the amount still works. Its card says "no amount given" and its Approve records nothing.
2. **The Director, by hand.** On the Costs page ("Add a cost", then Edit and End on an entry), or at their own terminal:

   ```sh
   studio costs add --product studio --category tools --what "Password manager" --amount 8 --cadence monthly
   studio costs edit C-7 --amount 9 --renews 2027-02-01     # "" clears an optional field
   studio costs end C-7 [--on 2027-03-31] [--note "moved to another plan"]
   ```

   Add, edit and end are the Director's own: the command refuses in agent and CI sessions (`lib/agent-markers.js`). The Console's forms work from the Director's allowlisted phone over Tailscale too, like the Lessons page, and record the source `console-remote`.

Every change is a new line in the ledger: an edit or an end appends the entry's next revision, and the history keeps every earlier one. Nothing is rewritten or deleted. A revision means "from now on": the sums always use an entry's latest revision, and an earlier amount is not kept apart for the days it applied. The field name `effective` (a day) is reserved for a later version that dates a revision; version 1 accepts it when well formed and does not use it yet.

## Reading them

```sh
studio costs list [--product P] [--category C] [--json]
studio costs show C-7 [--json]      # with its history
```

Agents may read the ledger. A Product Lead session may run `studio costs list`, bare or with options (the only costs rules in its allowlist) and reads only its own product's costs: the product is filled in from the session (the kickoff worktree it works in), and another `--product` is refused, as is `studio costs show` of another product's entry. Shared `studio` costs are not shown to it.

The Console's **Costs** page (in the Work group, after Lessons) shows, in this order:

- **What it costs**, one card per currency: the monthly run-rate (active monthly costs plus a twelfth of the active yearly ones, rounded half up to the cent), the yearly projection (monthly × 12 plus yearly) and the one-off costs that started this calendar year. Amounts in different currencies are never added together or converted.
- **Filters**: one count card per product (and "All") that filters the page, and a category dropdown. Both are kept in the address (`?product=…&category=…`), so a filtered page works without JavaScript and can be bookmarked.
- If the question store cannot be read, a callout says so: costs that came from an approval cannot be confirmed then, and are left out until it can be read (doctor says the same).
- **Upcoming renewals**: the active recurring costs whose next renewal day is within 60 days, by date. A renewal day that has passed is marked: the entry still says it renews then, so either set its next renewal day or end it. Renewal days are never moved on by themselves.
- **Entries**: a table with each entry's status and the question it was approved in. Choosing an entry shows its history, Edit and End.

The Console's **Products** page shows one line on each product's card, "Costs: €48.50 a month" (the monthly run-rate from the same sums, one figure per currency joined with " + "; "No costs recorded" when there are none; "Costs unavailable" when the ledger cannot be read), linking to `/costs?product=NAME`, and a "Renews 2027-01-05: Web hosting" line for a renewal within 14 days. It only reads the ledger: unlike the Costs page it does not write approved spend questions as entries.

`studio doctor` (and Health in the Console) has a `cost-renewals` check in the Costs group. It warns when an active recurring cost renews within 14 days or its renewal day has passed, and is information otherwise. It never fails and never needs you.

## Files

`STUDIO_STATE_DIR/costs/` (folders 700, files 600):

- `ledger.jsonl`: one line per change, each a whole snapshot of one entry (`v: 1`, `id`, `rev`, `ts`, `source`, the fields above, `status`). The highest revision of an id is the entry now. Lines that are not valid entries (edited by hand, cut off by a crash, or of another version) are skipped and counted, and are never fatal: the Console and doctor keep working.
- `ids/C-n`: one file per id given out, created exclusively, so an id never repeats.
- `.lock`: the lock, the same kind as the question store's.

The category and currency lists only grow: a value is never removed or renamed, so every line written stays readable. A line with a value this version does not know (written by a newer one, or by hand) is skipped and counted like any other line that is not an entry; it is never mapped to `other`.

`source` is where a line came from: `director-terminal`, `console`, `console-remote`, or `approval` (the harness, for an approved spend question; only the first revision of an entry can have it).
