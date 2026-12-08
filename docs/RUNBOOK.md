# Runbook

Runs on one machine as a systemd user service. State lives in `~/.local/share/robinhood-harness`
(`durable.sqlite` for the agent, `app.sqlite` for settings, journal, and orders,
`robinhood/oauth.json` for Robinhood tokens, mode 0600).

## Install or update

Machine-specific settings (tailnet host and origin, bind address, `HARNESS_LIVE_TRADING=1`, `SEC_CONTACT`) live in
`~/.config/robinhood-harness/env`, which the unit loads. Live trading stays off until that file sets `HARNESS_LIVE_TRADING=1`.

```sh
cd ~/Documents/robinhood-harness
git pull && bun install && bun run build:web
install -Dm644 ops/robinhood-harness.service ~/.config/systemd/user/robinhood-harness.service
systemctl --user daemon-reload
systemctl --user enable --now robinhood-harness
curl -fsS http://127.0.0.1:4520/api/status | head -c 300
```

Open http://127.0.0.1:4520 locally or http://<tailnet-ip>:4520 over the Tailnet.

## Publish a software release

From `apps/server`, create a JSON file containing `id`, `version`, `title`, `notes`, and
`publishedAt` (Unix milliseconds). IDs must be unique and use only letters, numbers,
periods, underscores, and hyphens. Then run:

```sh
node scripts/publish-release.ts /path/to/release.json /path/to/app-release.apk
# For a server-only release, omit the APK argument.
```

Set `DATA_DIR` to the server's data directory if it differs from the default. The publisher
requires `aapt` and `apksigner` on PATH. It inspects the package/version, verifies the APK
signature and, after the first release, requires the same signer as the previous APK. It
computes the size and SHA-256 and refuses a version downgrade or existing immutable file.
If there is a legacy APK, its verified signer must also match; otherwise the first APK must
be signed with the same key as installed clients. A server-only publication retains the latest Android
metadata. The publisher writes the APK before atomically replacing `downloads/release.json`;
an interrupted publication can leave an unused immutable APK. Never overwrite one to retry.
The `.publish-lock` directory prevents concurrent publishers; if a publisher is interrupted,
confirm none is running before removing that empty lock directory manually.

The server checks for new release IDs at startup and every minute, and uses the existing
web push and connected Android notification stream. Delivery is best effort, not exactly
once: disconnected Android clients or failed sends may miss it, and a crash before the
announcement marker is saved can cause a duplicate. The marker is saved after an attempt;
within one server run a failed marker write is retried without sending again.

For Android releases, increment the build number in `apps/mobile/pubspec.yaml`, then run
`scripts/publish.sh /absolute/path/to/notes.txt [title]` from `apps/mobile`. The script builds
using the ignored `hosts.local.json` and calls the same verified publisher. Keep the existing
signing certificate for in-place upgrades; this installation still uses its original debug
certificate, not a production signing setup.

Install the first updater-enabled APK manually from `/download/longbow.apk`. Subsequent
builds are detected on launch, resume and reconnect, and while the opted-in foreground
alerts service runs. Downloading is automatic, but installation always requires a tap and
Android confirmation. If blocked, use **Open install settings**, allow Longbow as an install
source, return and tap Install again. With alerts disabled and the app closed, there is no
background update check. Web Settings also shows the latest release and APK download.

## First run

1. Click **Connect Robinhood** and sign in. The agent trades only in the Robinhood MCP account.
2. Leave the mode on **Approve** until you trust it. **Auto** places risk-approved orders without you.

## XSP options

`HARNESS_XSP_OPTIONS=1` opts into the cash-settled XSP route on a service with
`HARNESS_LIVE_TRADING=1`. Leave it unset until a regular-hours, non-executing
review of an exact XSP order succeeds on the dedicated account, with no alerts
or separate approval required by Robinhood. Do not place a test order.

Eligible XSP orders follow the app's mode: Auto can send them, Approve waits for
the owner, and Off and the kill switch prevent placement. Explicitly owner-directed
orders and equity-option closes still need a tap. Nothing overrides a broker
approval requirement. Only whole, single-leg long contracts and regular-hours
day limits are supported; stock-delivery openings, spreads, and shorts are not.

An XSP entry is limited to one contract, funded with settled cash. The whole
premium plus fees is at risk. An expired contract disappearing from inventory
does not prove what it settled for. An unmatched local XSP buy blocks new
entries rather than guessing a cash credit, even after expiration or an exit
made outside Longbow. Disabling this route does not cancel existing orders.

If an option send returns no confirmed order, Longbow never retries it.
It tracks any broker approval receipt privately and waits for an exact broker
order or a matching declined/expired approval. A response lost before any
broker ID was received remains uncertain: check Robinhood directly before
attempting a replacement. Unresolved sends block new entries and closes on
the same instrument, but not separately verified reducing closes.

## Operate

- Account balances and positions refresh every five minutes while Robinhood is connected, including outside equity hours for 24/7 crypto fills. `account.at` is the cached snapshot time; a newer fill record does not by itself prove that snapshot has caught up.
- Overnight stock research runs in existing trader cycles, using [Robinhood's 24 Hour Market](https://robinhood.com/us/en/support/articles/24hour-market/) window of 8 p.m.–4 a.m. ET leading into a trading day. It separately labels the [Nasdaq night session](https://www.nasdaq.com/23-5-trading), 9 p.m.–3:55 a.m. ET starting December 6, 2026, before the 4 a.m. day-session handoff. `rh_overnight_equities` reports eligible symbols' bid/ask with both venue timestamps from the current night and at most two minutes old; the execution gate applies its own stricter checks. A published window does not prove that a venue is open or that Robinhood routes there.
- Outside regular hours Robinhood's agent interface accepts eligible whole-share limit orders, not fractional or broker stop orders. Longbow checks the dedicated account, session, fresh venue quotes, risk limits and broker review; an unknown capability or receipt fails closed. Existing stock stops remain regular-hours only. New local protection is best effort and can miss fills or triggers during outages, stale quotes or handoffs; a triggered limit may not fill after a gap. Never treat a submitted order or a local monitoring state as a guaranteed fill or broker-native stop.
- Overnight entries are limited to symbols with no existing position or overlapping protection. Unverified or nonempty advanced-order books and incomplete order history fail closed. Standard extended-hours-only symbols are not enabled without evidence that the broker will execute the exact ticket in that session. These restrictions can prevent an otherwise eligible trade; a displayed session is not an execution guarantee.
- An unconfirmed after-hours submission may have been accepted or filled. Do not retry or infer its identity from a similar order or a changed position; use the explicit reconciliation flow only with an owner-verified exact Robinhood order ID. A buy whose receipt is unknown may have an unprotected fill. Keep its reservations until reconciliation; do not edit the database to clear a quarantine.
- A regular-hours order that reports a broker or transport failure after review may also have reached Robinhood, even if Longbow shows it as failed. The older regular-hours path does not yet quarantine every such case automatically. Check Robinhood and reconcile manually before considering another order; never assume a failure means no order was sent.
- In the order details, reconcile only after finding the exact order in Robinhood and comparing its symbol, side, quantity, price and time. Enter its broker order ID and explicitly confirm the attribution. Longbow reads the pinned account and validates the ticket; reconciliation does not send an order. A mismatch, absent ID or unavailable broker leaves the order uncertain. Similar-looking tickets and a changed position do not establish identity, and an empty result does not prove that nothing was sent.
- Daily and weekly reports use the exact preceding and period-end regular-session closes for the SPY price benchmark. The report refreshes separately from the intraday history cache after the NYSE close, including early closes. If Nasdaq has not published either close when the report runs, the comparison is omitted, not counted as flat. Previously published reports are not automatically rewritten. Account marks are not adjusted for deposits or withdrawals.
- Logs: `journalctl --user -u robinhood-harness -f`
- Stop everything now: the kill switch in the UI, or `systemctl --user stop robinhood-harness`.
- Logs: `journalctl _SYSTEMD_USER_UNIT=robinhood-harness.service -f` (this host does not keep a user journal).
- Broker call failures log an allowlisted `operation`, error `name`/`code` and HTTP `status` when available; selected Node and Undici transport codes in up to four nested errors and the MCP request-timeout name are included. A `TypeError` alone does not identify a network cause. Tool-error responses use a fixed classification; raw broker errors and arguments remain excluded. A connected broker status is not proof that its latest read succeeded. `protective stop watcher stage failed` identifies a pre-claim failure stage; a failed quote pass checks no held stops that minute and does not change their local state. These diagnostics do not retry uncertain placements or prove protection at Robinhood.
- Roll back: first reconcile any working or uncertain after-hours orders and arrange independently verified protection. An older binary may not understand or monitor active local protection plans; do not roll back while they depend on it. Then restore the previous release, rebuild if needed, check for active work and restart as documented.
- Muse sign-in expired (agent shows "needs login"): run `muse` to sign in again; the server re-seeds from
  `~/.config/muse/auth.json` on the next start.
- Models: the main agent runs `MAIN_MODEL` (default `openai-codex/gpt-6.2-sol#xhigh`, ChatGPT sign-in) and subagents
  run `SUBAGENT_MODEL` (default `meta/muse-spark-1.3-contributor#xhigh`). Without a ChatGPT login the main agent falls
  back to the subagent model and logs a warning.
- The Sol lead starts background compaction above an estimated 262,144 tokens with the current 500,000-token model window;
  the blocking threshold and approximately 40,000 recent tokens are unchanged. This is a trigger, not a hard cap, and
  compaction itself uses model tokens. Newly created helpers keep the original threshold. Compare persisted model input and cache-read
  usage over comparable cycles before claiming savings. Native compaction requests are not in those persisted model
  totals: successful requests log `usageReported`, `inputCount`, `outputCount`, and, when provided, `cachedInputCount`
  with `native Codex compaction`. Input includes the cached subset; do not add it twice. Missing counters and failed,
  aborted, or invalid compaction responses do not establish zero usage, so logs are not a complete billing ledger.
- This installation currently overrides the main model to `openai-codex/gpt-6.2-sol#high` in the local env file as a responsiveness trial. Compare observed cycle latency and decision quality before retaining it; an initial SSE frame is not a measurement of model or browser latency. Risk settings and live-trading controls are unchanged by this trial.
- ChatGPT sign-in (missing or expired): in `apps/server`, run `node scripts/codex-login.ts`, open the URL and code it
  writes to `codex-login-status.txt` in the system temp directory, then `systemctl --user restart robinhood-harness`. It is
  the harness's own login, separate from OpenCode's, because OpenAI refresh tokens are single use.

## System One

- Env vars: `SYSTEMONE_URL` (TypeSafe default; OpenCode proxy for development), `SYSTEMONE_MODEL`
  (`jev-latest` in production, `jev-1.13-free` for the OpenCode free tier), key from `SYSTEMONE_API_KEY`
  or the file at `SYSTEMONE_KEY_FILE` (default `~/.config/opencode-v2/secrets/typesafe.env`).
- Status: `curl -s http://127.0.0.1:4520/api/status` and read the `systemOne` field for connection state.
  `rate_limited` means the quota breaker tripped (shared daily quota on the free tier); `payment` means
  a billing problem. Either way the tools report unavailable and the agent continues without Jev.
- Turn it off: `curl -X PATCH -H "x-harness: 1" -H "content-type: application/json" -d '{"systemOne":{"enabled":false}}' http://127.0.0.1:4520/api/settings`.
- Restarting the service fails running simulations; check for running sims before touching it.

## Web search (Exa)

`web_search`, `open_page`, and `find_in_page` are backed by Exa for discovery and research: they return URLs with untrusted text, not authoritative market data or risk inputs. The agent picks a scope per call (`web` default, `stocks` stock library, `filings` SEC indexed filings; `allowed_domains` pins `web` results to named domains).

The key comes from `EXA_API_KEY` or the file at `EXA_KEY_FILE` (default `~/.config/robinhood-harness/exa.key`). Keep the file at mode 0600 and never commit the key:

```sh
(umask 077; printf '%s' "$EXA_KEY" > ~/.config/robinhood-harness/exa.key)
chmod 600 ~/.config/robinhood-harness/exa.key
```

Search queries stay public: never put account holdings, order details, or other sensitive data in them.

## Hourly R&D diagnostics

`longbow-health.timer` runs a read-only probe on the hour, including while the market is closed. It reads `/api/status` and opens `app.sqlite` read-only. It does not message the trader, submit/cancel orders, change settings, or update source code. Warnings identify repeated holds, rejected reducing exits and incomplete locally recorded stop coverage; they are not buy signals. Local stop records do not verify broker-side protection, and a recent cycle start does not prove completion.

`STALE_WORKING_EXIT` distinguishes plain-limit reducing sells still locally recorded as working after 60 wall-clock minutes from protective stops. `staleWorkingExits` shows the oldest 20 candidates and the total found within the newest 5,000 order records. These orders may be intentionally resting; creation age is not time since the last fill or proof of a stale limit. Reconcile broker status before interpreting the warning. It never authorizes or triggers cancellation, repricing or a replacement sale.

At startup, cycle status restores the newest valid tagged cycle-input timestamp from up to 1,000 root-conversation entries. This preserves history, not proof of successful completion or an active run. `NO_CYCLE_RECORDED` still applies if no usable history is found or the read fails; genuinely old/future timestamps still trigger the existing stale/clock-skew checks.

```sh
cd ~/Documents/robinhood-harness
install -Dm644 ops/longbow-health.service ~/.config/systemd/user/longbow-health.service
install -Dm644 ops/longbow-health.timer ~/.config/systemd/user/longbow-health.timer
systemctl --user daemon-reload
systemctl --user enable --now longbow-health.timer
systemctl --user start longbow-health.service
systemctl --user list-timers longbow-health.timer --no-pager
journalctl _SYSTEMD_USER_UNIT=longbow-health.service -n 5 --no-pager
```

Run manually with `node scripts/health-monitor.ts` in `apps/server`. Stop future probes with `systemctl --user disable --now longbow-health.timer`; this does not stop trading. This timer is diagnostic only, not an engineering agent.

## Autonomous maintenance

The owner's checkout loads the local-only `INTERNAL_AGENTS.md` mandate through its local OpenCode configuration. Native OpenCode schedules run one daily analysis every 24 hours and brief hourly operational-health triage. Inspect those existing schedules before changing cadence or adding work; do not duplicate them or confuse them with the systemd diagnostic timer above. The daily review covers the latest day and a longer baseline; hourly triage handles actionable reliability issues without forcing trader cycles or tuning strategy from hourly noise.

The schedules authorize evidence-backed maintenance under the owner's mandate, not unrestricted brokerage actions. Keep technical changes tested and PR-first, never place test trades, and defer restarts while agent work, simulations or order protection make them unsafe. Strategy-performance claims require actual informative trades and adequate evidence, not a zero-trade suite. Keep the mandate and local loader out of Git.
