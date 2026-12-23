# Architecture

How Fintrack is put together, and the few invariants every change must keep.

## System context

```mermaid
flowchart LR
  subgraph Device
    PWA["React PWA<br/>service worker · offline write queue"]
  end
  subgraph Vercel
    Static["static build (dist/)"]
    Rewrite["/api/* rewrite"]
  end
  subgraph Render
    API["FastAPI app"]
  end
  DB[("Neon Postgres")]
  Sched["external scheduler"]
  Plaid["Plaid"]
  Anthropic["Anthropic API"]
  Resend["Resend (email)"]
  Push["Web Push services"]
  Sentry["Sentry (optional)"]

  PWA -->|HTTPS, same origin| Static
  PWA -->|/api/...| Rewrite --> API
  API --> DB
  Sched -->|"POST /cron/* + X-Cron-Secret"| API
  Plaid -->|webhook| API
  API --> Plaid
  API --> Anthropic
  API --> Resend
  API --> Push
  API -.-> Sentry
  PWA -.-> Sentry
```

The browser only ever talks to its own origin: Vercel serves the build and forwards `/api/*` to Render, so the session lives in HttpOnly cookies and there is no cross-site credential handling.

## Request path (backend)

```mermaid
flowchart TB
  R[request] --> SH[SecurityHeaders] --> RID["RequestId<br/>(logged on every line)"] --> BO["BrowserOrigin<br/>(cookie writes need an allowed Origin)"]
  BO --> IK["Idempotency-Key<br/>(claims the key, replays a success for 24 h)"] --> CORS --> RL["rate limits (slowapi)"]
  RL --> Router --> Auth["get_current_user<br/>JWT cookie · session_version · email-verification gate"]
  Auth --> Service["services/*"] --> ORM[(SQLAlchemy session)]
```

- Every router scopes its queries to `current_user.id`; `tests/test_tenant_isolation.py` and `test_tenant_isolation_jobs.py` prove it route by route and for cron, jobs, push and assistant tools.
- Every response is `no-store`: nothing between the API and the app may keep a copy of someone's money. `GET /transactions` still carries an ETag, a hash of the exact rows, and the client asks with it whether the copy it holds is current (`utils/etag.py`).
- An `Idempotency-Key` is claimed before the write runs. A repeat while the first try is running gets 425 and waits. Only successes are stored, so a repeat after a 5xx runs again. A claim whose try died gets 409, "check before adding it again".
- New transactions are queued on the device and sent with the same key until the server answers (`frontend/src/utils/mutationQueue.ts`). No answer, 5xx, 408, 425 and 429 wait and try again; any other 4xx is kept with its reason for the user to correct or discard. "Saved" is only said after the server confirms.

## The ledger

Every transaction write goes through `LedgerService.stage_transaction`: manual entry, the assistant, recurring posting, savings spends and CSV import. It checks ownership, runs enrichment, and moves the balance with a SQL expression (`balance = balance + delta`), so concurrent writers never overwrite each other.

Category precedence, decided in one place (`services/transaction_enrichment.py`):

```mermaid
flowchart LR
  A{category given?} -->|yes| U["keep it<br/>source = user"]
  A -->|no| B{a rule matches?}
  B -->|yes| RU["rule's category<br/>source = rule"]
  B -->|no| C{auto-categorize on?}
  C -->|no| N[uncategorized]
  C -->|yes| D{merchant history decisive?}
  D -->|yes| H[history]
  D -->|no| E{Plaid category maps?}
  E -->|yes| P[plaid_pfc]
  E -->|no| N
```

**Splits** (`services/splits.py`) never move money. Lines add up exactly to the parent, and the parent keeps the largest line's category. Budgets, the assistant's category totals and the analytics category views read the lines. An amount change, recategorizing the whole transaction, or a bank revision drops the split.

**Whose balance it is** (`services/bank_balance.py`). A bank-linked account's balance is the bank's own figure, replaced whole on every sync (`accounts.bank_balance_at` says when). An entry may be taken out of a balance only if it is in it:

| Entry | On an account no bank has set | On an account with a bank figure |
|---|---|---|
| Imported by the bank | counts (it was moved there by hand) | never moves the balance: add, edit, move or delete |
| Typed, posted by a bill, or a transfer | counts | counts until the bank's next figure replaces it; after that, editing or undoing it changes nothing |
| From a CSV file | counts | as typed, and only if dated after the bank's figure: older rows are history the bank already counted |

Moving a row between accounts applies the rule to each side. Undoing an import or a transfer applies it to each row and each side. After a disconnect the last bank figure is the starting point, and what is typed from then on counts.

**Edits to an imported row survive the bank.** The bank's own date and amount are kept beside the user's (`bank_date`, `bank_amount`), and a typed description is marked. A later Plaid `modified` never overwrites an edited description or date; an edited amount holds until the bank changes its own amount.

## Money definitions

Each figure has one definition on the server and, where the screens compute it too, one mirror in `frontend/src/features`. Tests pin the same cases on both sides.

| Figure | Server | Frontend mirror |
|---|---|---|
| What a transaction counts as (income, expense, refund, card payment, investment, **transfer**) | `services/classification.py` | `features/analytics/calculations/transactions.ts` |
| **Net worth** = account balances (cards negative, investment-type accounts left out, capital accounts at what was put in) + holdings at current value | `services/net_worth.py` | `features/portfolio/calculations/wealth.ts` |
| **Capital accounts** (Roth IRA, 401(k)): put in = balance; positions = recorded buys and sales in dollars; cash = put in − positions; IRA yearly limit per tax year | `services/investment_accounts.py` | worded only, in `features/investments/calculations.ts` |
| A holding's current value: metal (weight × purity × metal price), market (ticker price × quantity), or recorded | `services/valuation.py` | the server's valuation is passed in (`GET /assets/valuations`) |
| Available to spend, emergency cash (goal money and cash held for a card left out) | `services/cash_position.py` | `features/accounts/calculations/totals.ts` |
| **Goal progress**: target = used + set aside + still to save. An emergency fund counts only what is set aside | `services/goal_spending.py` | `features/overview/calculations/goals.ts` (`goalMoney`) |
| **Held for a card**: goal money a credit card purchase used, less payments to that card since, oldest purchase first | `services/goal_spending.py` (`card_holds`) | the server's `held_for_cards` on each account is passed in |
| Goal plan: goals funded in priority order, paycheck lines first | `services/goal_plan.py` | `features/portfolio/calculations/goalPlan.ts`, built only by `goalPlanData.ts` |
| **One-offs**: spending of $1,000+ that does not repeat (or marked by the user), left out of the usual month | `services/one_offs.py` | `features/analytics/calculations/oneOffs.ts` (the usual month itself is in `usualMonth.ts`) |
| **Recurring dates**: stepped by period and clamped to short months from the bill's `anchor_day`, never from the last clamped date | `services/recurring_schedule.py` | `features/recurring/schedule.ts` |
| **Paychecks**: payers on a 1–5 week rhythm; typical pay = median of the last 90 days, same-day deposits summed | `services/paycheck_plan.py` (`suggest_sources`) | `features/analytics/calculations/paychecks.ts` |

- **Market prices** live in `market_prices`, one row per symbol (`stock:GLD`, `crypto:BTC`, `metal:XAU`), shared by every user. A reader serves the stored price and refreshes an old one in the background; a price never fetched is fetched inline. A failed lookup keeps the last good price. The assistant never waits on a provider (`refresh="never"`).
- **Net-worth history** (`/history/net-worth`): past months are each account's month-end balance plus every holding acquired by then at its recorded value; the current month is today's balances and today's valuation, never a stored snapshot.
- **Past balances** walk back from today's balance through `balance_movements()` (`services/balance_snapshots.py`): transactions plus transfers, and 401(k) payroll contributions. On a bank-linked account the bank's own row wins, and a recorded transfer counts only when no transaction of the same amount sits within five days of it.
- **Transfers** between the user's own accounts are either rows in `transfers` or imported rows filed under a `transfer` category. Review suggests the second kind (`services/transfer_suggestions.py`); nothing is filed without a tap.
- **Net-worth history** starts at the month of the first transaction or transfer; earlier months would only repeat the opening balance. With no transactions or transfers at all, it is not trimmed.
- **Usual month**: the goal plan, the goal cards and the assistant fund goals from average monthly saving with one-offs, and the part of purchases goals paid for, added back; Analytics shows it beside the plain average. Every comparison with a usual or typical month (Dashboard pace and brief, category warnings, Analytics) takes both sides from `everydaySpending` in `oneOffs.ts`, and says what it does not count; totals, budgets, the month-end projection and month against month stay complete. The emergency fund is measured in months of usual spending, and its deadline is ignored everywhere (`goalDeadline`).
- **Paying from a goal** (`services/goal_spending.py`, the only writer of `goal_spends`): a link between a goal and a purchase already in the ledger. It moves no balance, and the purchase keeps its month, category and budget. Two facts are stored: what the purchase was for (`goal_spends.amount`, "used") and which set-aside money it used up (`goal_spend_sources`), so a $2,500 flight on a goal holding $2,000 is $2,500 used and $2,000 covered. By default the paying account's own set-aside money goes first, then the largest. Undo, a matched refund and a purchase that got smaller put money back in the accounts it came from, never more than each has free; what does not fit is reported. A purchase that changed so the link may be wrong is marked `needs_review`, never altered in silence. Refunds and collection purchases are only suggested. Matching a deposit filed under no spending category files all of it with the purchase, so a partial match is refused until it is filed or split; the category it had is kept on the refund and put back when the match goes, unless the user has filed it since.
- **Goal locks**: every operation takes the user's row first, then transactions, accounts, goals and allocations, each by id. One goal pays for one purchase once (unique constraint); several goals can share a purchase up to its amount.
- **Archived goals** keep what they paid for. Archiving frees what is set aside and drops the goal's paycheck lines; restoring brings the goal back at the end of the order with nothing set aside. A goal that never paid for anything can be deleted instead.
- **One finish date per goal**: the Dashboard and the Savings page both build the plan with `buildGoalPlan`. Both copies of the plan run the cases in `backend/tests/data/goal_plan_cases.json`. Paycheck lines into a retirement account come out of monthly saving first, because no goal can use that money. A `SavingChange` replaces what is kept from a month on; only "What would it take?" (`features/goals/calculations/planner.ts`) uses it, and it saves nothing.
- **Month-end outlook** (`forecast.ts`): income is what has landed, scheduled income, and paychecks still due at their typical size, with a range from the lowest to the highest recent paycheck. Every schedule counts once for each time it falls due before the month ends, and an overdue bill that has not posted is still owed. A stable monthly income fills the rest of the month only when no paycheck rhythm is found.
- **Late and early pay** (`paychecks.ts`): a payday stays expected for three days after it was due, and one deposit moved by a holiday does not shift the paydays after it. A recurring income entry with the same rhythm, size and dates stands for the payer even under another name, so pay is never counted twice.
- **A period in progress** is compared with the same stretch of the one before (`sameStretchEnd` in `features/analytics/period.ts`, used by Analytics and the Dashboard): December 1–22 with November 1–22. Its first five days get no verdict, and it is never measured against a whole typical month.
- **A year** (`resolveYear` in `period.ts`) serves the Analytics periods "This year" and "Last year" and the page at `/year/:year`, so all three add up the same days. It starts at the first recorded month ("Since March 2026") and is compared with the year before only when the records reach back over that whole stretch.
- **Your year** (`features/year/calculations/yearReport.ts`) defines no money of its own: it calls the Analytics calculations, and a test holds the two to the cent. A refund counts in the year it arrives. "Into retirement" counts deposits by the day they were made; net worth runs from the December before, or from the first recorded month end.
- **Tax folder** (`features/year/calculations/taxFolder.ts`, `/year/:year/taxes`) is an organiser, not advice. The client finds suggestions in the ledger (IRA deposits by the year they count for); `tax_folder_choices` holds only what the person changed, one row per answer, read and written by `GET`/`PATCH /tax-folder/{year}`. Pay deposits are never totalled, because take-home pay is not W-2 wages.
- **Anchor day** (`recurring_transactions.anchor_day`, 1–31): the day of the month a bill is meant to fall on, so the 31st comes back after February 28. Null when it cannot be known (an older bill whose next date is the last day of a short month); such a bill steps from its date until it is edited or its day is seen.
- **Cash calendar** (`features/recurring/calendar.ts`, `cardPayments.ts`): starts from available to spend, so goal money is kept apart. Pay that is not set up comes from the paycheck rhythms. A card payment is estimated only from three or more past payments about a month apart, within four days of one usual day; purchases on that card then leave day-to-day spending. Both are labelled as estimates with their recent range.
- **Today** on an open page comes from `hooks/useToday.ts`, which turns over at local midnight and when the app is shown again.
- **Missing bank rows** (`routers/plaid_router/missing.py`): a read-only `/transactions/sync` from the beginning finds transfer-like posted rows the ledger lacks; restoring re-fetches them and files them under Transfer without touching balances.
- **No database work on the event loop**: dependencies and routes that take a session are plain functions; async middleware hands its queries to the threadpool (`tests/test_event_loop_safety.py`).
- **Capital accounts** (`services/investment_accounts.py`, account type `capital`): a Roth IRA, 401(k), traditional IRA or brokerage tracked by **what was put in, never market value**. Deposits are transfers in, withdrawals transfers out, so the ledger, history and net worth need no special case. Positions are `investment_trades` in dollars (a buy positive, a sale negative, never more than was put into that fund); cash is what is left. Counted in net worth; outside available to spend, emergency cash, the goal plan and the paycheck plan because every one of those lists its account types. Adding a bank withdrawal (`POST /investments/accounts/{id}/deposits`) records a transfer with `source_transaction_id` set, moves only the capital account (the bank row already moved the bank's), and files the row under Transfer. A bank row that matches a transfer typed by hand is treated as already counted. IRA kinds share one yearly limit (`IRA_LIMITS`; a missing year uses the latest, flagged as an estimate); a deposit counts for its own year, or, until April 15, the year before (`transfers.contribution_year`). What counts is the day it was sent: the bank's `authorized_date` when it gives one, else a posted date up to 7 days after April 15; moves between the user's own IRAs and withdrawals never change the room. The nightly `check-balances` also sends "cash not invested yet" once per deposit that sits for 7 days with $10 or more. Money put into a 401(k) straight from pay, or matched by the employer, is a `payroll_contributions` row (`own` or `employer`): it raises the balance, net worth and past balances, and is never a transaction, a transfer, income, spending or part of the IRA limit. Undo takes it back, and an account that has any cannot be deleted.
- **Paycheck plan** (`services/paycheck_plan.py`): a payday starts on the date a chosen payer deposited; a deposit from a different payer within three days joins it, while a second one from the same payer is a payday of its own. Pay moved up to three days by a holiday does not shift the payday after it. Its split is bills due before the next payday, bills still unpaid from before it (marked overdue, each counted once), a fixed line per goal or retirement account, and what is free. Ticking a goal line can set its amount aside for the goal if the line's account holds that much unassigned; the payday keeps the amount it was ticked for when the plan is edited later. A line names exactly one goal or one `capital` account other than a 401(k) (`ck_paycheck_line_one_target`). A retirement line is never ticked: it is done when the transfers into that account sent on or after the payday reach its amount, so undoing the deposit reopens it, and a deposit belongs only to the latest payday on or before it. Free is the paycheck less bills less every line, done or not, so money that has left is not subtracted again. Its suggested amount (`plan_targets`) is the room left in each open tax year over the paydays before the deadline.
- **New and quiet payers** (`new_payers`, `quiet_payers`): once a plan exists, a payer with two regular deposits is asked about ("Is this a paycheck?") and a source silent for 45 days is offered for removal. Nothing changes without an answer; "Not a paycheck" is kept in `paycheck_ignored_payers`, "Keep it" in `paycheck_sources.kept_on`.
- **Payday card** (`features/paycheck/calculations/payday.ts`): the Savings page's card on the Dashboard for the day a paycheck lands and four more, until every line is done or it is hidden (`paycheck_plans.dismissed_payday`). While it shows, the brief leaves out that deposit.

## Bank sync

```mermaid
sequenceDiagram
  participant P as Plaid
  participant W as /plaid/webhook
  participant S as sync (background)
  participant DB as Postgres
  P->>W: SYNC_UPDATES_AVAILABLE
  W->>S: schedule sync(item)
  loop each page (cursor committed per page)
    S->>P: /transactions/sync
    S->>DB: added → enrich → INSERT … ON CONFLICT DO NOTHING (pending skipped)
    S->>DB: modified → update; amount revised ⇒ drop split lines
    S->>DB: removed → delete
  end
  S->>DB: reconcile recurring bills
  S->>DB: budget + low-balance checks (once per month / once per dip)
  S-->>P: (next page)
```

Sync health for each item (last source, counts, errors) is recorded and shown in Settings → Connections. Plaid sends errors as HTTP 4xx with a JSON body, so `_plaid_post` reads the `error_code` before judging the status.

**When a connection breaks** (`routers/plaid_router/attention.py`): an ITEM webhook, a sync that fails with a sign-in error, or three days without a successful sync opens one *episode* on the item (`attention_reason`, `_since`, `_notified_at`). It is pushed once, shown on the Dashboard and in Connections, and ends with a successful sync, `LOGIN_REPAIRED`, or the user finishing Reconnect (`POST /plaid/items/{id}/reconnected`). A coming disconnect is not ended by a sync, since syncs still work until it happens. `POST /cron/sync-banks` retries every night whatever has not synced for about a day.

**No row without a home**: every sync creates accounts it has not seen, with the same rules as the first connect (`account_links.attach_accounts`). An empty account the user deleted stays deleted until the bank sends a transaction for it. A balance the bank leaves null keeps the last figure.

**Connecting a bank again** (`routers/plaid_router/account_links.py`): a new connection gives every account and transaction a new id. Removing a connection keeps each account's bank and last digits and marks its imported rows `relink_pending`. A reconnect adopts an old account when exactly one fits (same bank, same last digits plus name or type; or same name and type when digits are missing). Its transactions then claim the waiting rows one for one by account, amount and the bank's date, so categories, splits, notes and links stay. Two equal purchases stay two. Any unclear case is left as a visible duplicate.

After a sync that imported anything, a paycheck from a paycheck-plan payer within the last six days sends one "Payday" push with the split, in place of the generic "Bank sync complete" push (`_notify_payday` in `routers/plaid_router/sync.py`).

## Alerts and scheduled jobs

- **Push** (`utils/push_sender.py`): returns how many devices took it, `None` when there is nobody to send to, `0` when there were devices and none got it. A once-only alert marks itself sent first and takes the mark back on `0`. Devices answering 404 or 410 are removed. The app posts its current subscription again at start.
- **Cron heartbeat** (`services/cron_runs.py`): every `/cron/*` route goes through `_run`, which records the start and the outcome in `cron_runs`. Users are handled one by one; if any failed, the rest still run and the route answers 500. A bank waiting for a sign-in is not a failure. Settings → Admin lists the jobs and which are late. Stored errors are counts or exception type names, never their text.

## Assistant

```mermaid
sequenceDiagram
  participant U as user
  participant C as /assistant/chat
  participant M as model
  participant X as /assistant/execute
  U->>C: message + idempotency key
  C->>C: caps check (turns, cost) · route tier
  C->>M: cached persona + memories + tools, live figures last
  M->>C: read tool call → runs, result wrapped as untrusted data
  M->>C: write tool call → propose() checks it and writes the preview
  C->>U: card (rows, before → after, warning) + one-time token (stored hashed)
  U->>X: confirm (token)
  X->>X: one transaction: consume token → execute() checks again → ledger/services → store the outcome
```

- **Changes** (`routers/assistant/writes.py`): the model never writes anything. `WRITES` holds every change as two functions. `propose` only reads: it resolves names to the user's rows, and what it returns is what the person confirms. `execute` checks ownership again and refuses with 409 when a row, budget or bill is no longer what the card showed; money limits, such as what is free for a goal, are checked again. Several rows change together or not at all (at most 100). The token, the change and its recorded outcome are one transaction: a second tap gets the recorded outcome, and a refused change leaves the card usable. A new kind of change is one entry there, a schema and a label.
- **Figures**: read tools use the same services as the screens (`classification`, `cash_position`, `one_offs`, `net_worth`, `paycheck_plan`), and `tests/test_assistant_figures.py` compares them on one ledger. Spending is net of refunds and follows splits. A surplus is quoted twice: the usual month without one-offs, and the plain average. A purchase is measured against cash available to spend; what it would take from savings or goals is named, and cash held for a card payment is never counted.
- **Goal money**: Fin sets money aside and pays from a goal only through `goal_spending`. A pay card is made by really paying inside a savepoint and taking it back, so it shows that service's own result; confirming it is refused with 409 when the purchase, the goal's set-aside money, what it used or its name changed since.
- **Time** (`turn.py`): the hosting proxy drops a request after about 120 seconds, so a turn ends within 100. At 70 seconds with nothing written, the model gets one last call without tools to answer from what it has; a request still silent by then is cut off first, and no tool runs in the time kept for writing. The browser keeps the idempotency key of its question: Retry repeats the same request, and after a dropped line it first looks for the saved answer (`features/assistant/recovery.ts`).
- **Models** (`model_specs.py`): each tier's model comes from `ASSISTANT_MODEL_QUICK`, `_STANDARD` and `_DEEP`. The file holds what each model accepts and costs; a name it does not know falls back to the default.
- **Cost** (`services/assistant_usage.py`): per person and day, turns and dollars; and dollars for everyone together (`ASSISTANT_GLOBAL_DAILY_COST_CAP_USD`). Web searches and turns that fail count. The shared cap follows one UTC day.
- **Cache**: exactly four breakpoints, the most the API allows. Clock and balances stay at the end of the messages, never in the system prompt.
- **Suggested questions** (`suggestions.py`) come from the day's figures, without a model call.

## Sign-in

- A password alone creates the session (access and refresh JWTs in HttpOnly cookies, bound to `session_version`).
- If 2FA is on, the password returns a 5-minute challenge instead. `/auth/login/2fa` accepts a TOTP code or a recovery code.
- Failed passwords and failed codes each have a database-backed lockout.
- Enabling 2FA or resetting the password bumps `session_version`, which signs out every other session.

## Schema and boot

```mermaid
flowchart TB
  B[process start] --> Q{alembic_version?}
  Q -->|no tables| I[upgrade head]
  Q -->|stamped| UP[upgrade head]
  Q -->|tables but unstamped| L["legacy repairs<br/>+ warning: stamp 20260916_000013"]
  I --> G[schema check: models vs database]
  UP --> G
  L --> G
  G -->|columns missing| H503["/healthz 503<br/>(Render keeps the previous release)"]
  G -->|complete| OK[serve]
```

- Revisions are additive and guarded, so each one is correct on a database built by the chain and on one built from the models (production's history).
- CI builds the chain on Postgres and fails on any difference from the models (`scripts/check_schema_drift.py`).

## Frontend

- `src/pages/*` hold routes; everything except sign-in and the dashboard is lazy-loaded.
- `src/features/<area>/calculations` hold pure, unit-tested money logic with coverage floors in CI; components and hooks sit beside them.
- `src/utils/api.ts` is the only place that calls the backend. It adds idempotency keys, refreshes on 401 (never for sign-in attempts), and raises the verification gate.
- `src/utils/readCache.ts` holds the last answer to each shared read. `afterWrite` in `api.ts` decides what a write makes untrustworthy: an edited row is replaced in place, what could depend on it is fetched again, and an unknown or failed write drops everything. A new write endpoint needs nothing unless it should keep more.
- Pages read through `src/hooks/useSources.ts` (`src/utils/sources.ts` lists the reads). Each source settles alone, the last answer shows at once, and returning after five minutes refreshes. A figure that depends on a source that did not load is a dash, never a number without it.
- `src/utils/deviceCopy.ts` keeps the Overview's reads in IndexedDB so the app opens on the last figures. The copy belongs to one user id and is erased on sign-out, a rejected session, account deletion or another user signing in. It never holds tokens or assistant chats.
- Only a 401 means signed out. Any other failure of `/auth/me` keeps the user where they are and retries with backoff (`AuthContext`).
- The service worker takes HTML from the network and keeps one copy for when there is no network at all. It caches static assets, handles push, and shows a "new version" prompt with one reload on a stale chunk.
- Design tokens live in `src/index.css` and are documented in `DESIGN.md`. `e2e/a11y.spec.ts` enforces WCAG 2.2 AA on every page and sheet.
