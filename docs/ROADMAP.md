# Roadmap

## Owner-first execution, owner-directed XSP budget, conviction mode — December 8, 2026

- Chat evidence Dec 6–8: six owner directives to put $200 (later $150) into options produced zero tickets. The trader vetoed on its own hedge strike/break-even/theta analysis, treated the amount as a target price for one invented contract, and recorded the instruction as expired at each close. The gate also capped any premium at the 3% per-trade risk allowance (~$42), below every XSP contract the owner asked for.
- Mandate rewritten as one hierarchy: owner instruction first as an order, money-making second; playbooks and regime bands govern discretion only. Pending owner orders persist across sessions until filled, cancelled by the owner, or hard-blocked. Named amounts are all-in ceilings to deploy under.
- Gate: for an owner-directed buy-to-open with a verbatim-quoted owner message, the premium budget is derived server-side from the amount in that message and replaces the per-trade risk allowance (cash and $500 notional still bind); the EV hurdle and the spread cap are waived as with owner share orders — real XSP spreads (~700 bps) could never pass the 20 bps share-entry spread cap. Ticket still waits for the owner's tap. Discretionary options unchanged. Live overnight verification then found the managed facts adapter failing for every symbol: its held-position valuation demanded a ≤60s-fresh overnight book for every holding, and UNP (held) has none, so all overnight entries rejected as "facts unavailable" (SMCI/AAOI/NVTS attempts Dec 8). Held positions with stale overnight books now keep their snapshot mark in the conservative-equity calc; settled cash remains the hard bound and the entry symbol's own book stays strictly fresh-gated. Next blocker found live Dec 8: a Robinhood DRIP micro-buy (0.0018 UNP shares, ~$0.55, unconfirmed, not cancellable via agent tools) working at the broker made entryRisk refuse every overnight entry ("flat symbol" rule keyed on any working order). Facts now also return working broker buys as cash commitments: other-symbol buys reserve cash and no longer block; same-symbol working buys still block; without commitment detail the strict blanket refusal stands. Protection paths keep the strict rule. Live risk settings loosened moderately at the owner's direction (risk 3→4%/trade, entries 6→8/day, EV hurdle 2→1.5×, open quiet window 30→15 min, close 15→10, spread cap 20→25 bps, daily-loss halt 5→6%, monthly drawdown halt 8→10%); halts, caps, notional limit and stops remain — aggression bounded, not account-on-one-idea.
- Conviction mode: verified news/catalysts, asymmetric clearing setups, momentum, or owner push can trigger immediate full-size action and blunt WSB-native chat voice; execution discipline and plain journal/reports unchanged.
- After-hours gap found Dec 8: scheduled cycles carried explicit nonregular-window authorization (pre/post extended sessions and the 20:00–04:00 Robinhood overnight window, whole-share limits through the gate), but owner chat turns arrive as raw text with no window context, so in chat the trader deferred a $45 AI-adjacent buy as "trading is closed" despite a permitted post-market window. The owner section now requires checking the current window in the same turn and submitting owner orders in any verified permitted window; "regular market closed" alone never defers an owner order. Options remain regular-hours only under the gate. Live verification then exposed the managed route's blanket refusal of owner overnight buys (a $44.86 SMCI buy rejected for missing separate stop authorization); owner buys now take the managed route with protection terms (trigger/floor at the invalidation price) bound to the approval ticket, the owner's tap as authorization, engine owner waivers applied end-to-end (submit, review recheck, send recheck), and never auto-placed off-hours.
- Verification: prompt and gate regressions added; no client/wire change. Deployment pending merge; after go-live the owner-directed options instruction is re-sent through owner chat and the resulting approval ticket verified.
- Approval-latency drift Dec 11: after the $200 deposit settled, three consecutive owner XSP tickets ($640/$645/$655 puts submitted marketable at the ask) rejected at the approval recheck on `options_entry_limit` alone — the ask ticked below the limit during the wait for the tap. Owner-budget tickets now tolerate up to 20 cents of ask drift at recheck while the all-in premium still fits the owner's quoted budget and displayed ask size covers the count; discretionary tickets keep the strict at-or-below-ask rule.
- First filled XSP entry Dec 11: broker review then failed closed on the preview reply shape (no `order_checks` array live; diagnosed by response-shape logging, parser aligned to `validateReview` semantics). The next approval placed and filled at Robinhood (1× Dec 28 XSP $655 put @ $1.77), but the placement acknowledgment shape also differed, stranding the local record in `triggering`. Ack parsing now accepts a consistent broker ID in any envelope position, and reconcile can adopt a sole exact-terms row from the agent-initiated creation-window query when an uncertain send recorded no identity; identified-path invariants (broker ID / approval reference / echoed idempotency key) are unchanged.

## Extended equity sessions — December 6, 2026

- Triggered managed-buy remainder follow-up: after per-order owner confirmation,
  request cancellation only for the verified original buy, reconcile late fills and
  uncertain cancellation durably, and warn in both clients. Lifecycle tests and an
  independent review passed without test broker orders or cancellations. Live broker
  acceptance remains untested; synthetic protection remains best effort. Legacy buys
  without a pinned original receipt must be checked in Robinhood.

- Nasdaq's scheduled 23/5 launch and Robinhood's existing 24 Hour Market are
  distinct. The earlier #140 release provided overnight research only, not execution.
- PR #142 was merged and deployed as `1a05a18`; Android 1.0.5 (build 6) was
  published. Account-specific session and quote validation, order and protection
  lifecycle, and coordinated client status were verified locally and the live
  service, scheduled-window status and broker connection were read back.
  The owner authorized agent trading throughout the available
  sessions after disclosure of best-effort local overnight protection. No test
  trades or live-control changes.
- Finish-line checks include existing held-position exits and add-on buys, not
  just flat-symbol entries; preserve residual protection and make any broker
  reservation or unsupported route limitation explicit instead of claiming full
  coverage from the first safe slice.
- The flat-symbol implementation has passed an independent fake-broker and
  SQLite lifecycle review; full web and Android test suites have also passed.
  Protection-degradation alerts, fresh reconciliation confirmation, and
  standalone sell crash recovery passed independent fixture-based review. A
  local stop-cancellation control race was fixed and independently retested.
  Live-session broker acceptance remains untested. Existing unpinned stop
  reservations cannot safely be shared with a new order without broker-backed
  reservation or a proven exclusive-account contract. Verify live-session
  behavior through normal operation, without placing engineering test trades.
- Separate safety follow-up: a regular-hours broker placement exception after
  review is currently recorded as failed even when the broker may have accepted
  it; the regular identical-retry guard does not quarantine that case. Add
  durable ambiguous-send reconciliation and prevent a possible duplicate before
  allowing an automatic retry. Account separately for crypto and the legacy held
  stop watcher, which also have placement paths; the new 24H route has its own
  uncertainty guard.

## Slices (v1)

| # | Slice | Owner | Status |
|---|-------|-------|--------|
| 1 | Scaffold, shared contract, ports | coordinator | done |
| 2 | Server core: config, store, Harness + Muse, scheduler, HTTP + SSE | minion | done |
| 3 | Robinhood MCP: OAuth, token store, read-tool extension, broker | engineer | done |
| 4 | Risk engine, NYSE calendar, order gate, submit_order tool | minion | done |
| 5 | Websearch extension, journal tool, system prompt | minion | done |
| 6 | Web UI | frontend | done |
| 7 | Market data: Nasdaq bars, indicators, earnings, VIX, yields, SEC | minion | done |
| 8 | Skills loader and notes workspace; skills content | minion x2 | done |
| 9 | Subagents (`delegate`) | minion | done |
| 10 | Code Mode wiring, earnings and liquidity in the risk engine, prompt update | coordinator | done |
| 11 | UI: code mode calls, subagent transcripts, price charts, skills and notes | frontend | done |
| 12 | Small account and full auto: defaults, fractional sizing, self-clearing drawdown halt, prompt and skills | coordinator + minions | done |
| 13 | Point-in-time market data | minion | done |
| 14 | Simulation engine, paper broker, metrics, sim_start/sim_results | engineer | done |
| 15 | Web push notifications | minion | done |
| 16 | UI pass 3: installable PWA, push opt-in, simulation lab | frontend | done |
| 17 | Agent UI on the shadcn Trace component; resting protective stops | frontend-minion + coordinator | done |
| 18 | Integration, systemd service, live simulation test, QA, PR | coordinator | done |
| 19 | Live Robinhood sign-in and real tool-schema mapping, harness-held fractional stops, live-trading lock | coordinator + engineer | done |
| 20 | Main agent on ChatGPT gpt-6.2-sol xhigh, subagents on Muse xhigh, long-running background subagents | coordinator + minion | done |
| 21 | Longbow redesign: logo, dithered charts, Portfolio, Markets, Performance, control room, decision cards; analytics endpoints; helper reports in the feed | frontend + minions + coordinator | done |
| 22 | Sector cap fed by SEC industry codes (Robinhood reports no sector) | coordinator | done |
| 23 | Daily, weekly and trade reports: agent narrative, server figures, push, report view with print | minion + frontend-minion + coordinator | done |
| 24 | Simulation upgrade: historical, blind and bootstrap environments, realistic execution, scenario library, suites with A/B comparison, richer metrics | minions + coordinator | done |
| 25 | Quant tools (screen, backtest, portfolio risk, sizing) and the full-auto system prompt | minion + coordinator | done |
| 26 | Lab UI for scenarios, suites and the new metrics | frontend-minion + coordinator | done |
| 27 | Go-live: live trading on, auto mode, 24/7 service on 0.0.0.0 with tailnet-only peers | coordinator | done (2026-10-25) |
| 28 | Android app: Flutter shell around the live UI, native bridge (alerts, print, haptics, copy), APK at /download/longbow.apk | frontend-minion + coordinator | built; awaiting on-device check |
| 29 | Local-timezone timestamps; chat messages steer a running cycle instead of queueing behind it | coordinator | done (2026-10-26) |
| 30 | Native Flutter Android app replacing the WebView shell: models, data layer, design system, all screens | frontend + frontend-minions + minions + coordinator | done |
| 31 | System One (Jev) decision layer: typed client, agent tools, entry second opinion, prompt and skill, settings and status chip, on web and Android | minions + frontend-minion + coordinator | done (PR #3); agent seen calling jev_* live |
| 32 | Native Codex remote compaction, gated to openai-codex/gpt-6.2-sol; Muse and subagents keep text compaction | engineer + coordinator | in progress |
| 33 | Crypto sleeve: capped BTC/ETH skill, gate rules, prompt and docs | minions + coordinator | in progress |

## Follow-ups

- Current R&D (2026-10-28): controlled deployments lost in-memory cycle history and caused false NO_CYCLE_RECORDED alerts. Startup now restores only the latest valid tagged cycle input's original timestamp/kind from at most 1,000 entries, without marking it active or changing execution. Root typecheck, 672 server tests and safety review passed. Deployed at 22:06 MST while idle/no simulations; live status exactly matched persisted 21:00:01.007 MST, not deployment time, with settings/next 01:00 MST run unchanged. The real health probe immediately returned HEALTHY.
- Current owner mandate: later in-app instructions prohibit new index-fund buys and request migration of existing funds after a decent profit, with risk exits still taking priority. The trader recognized these instructions; the earlier conditional ETF allowance is not permission to override them.
- Pacing follow-up: pre-open baseline was about 62 minutes; first post-guidance intraday cycle finished in about 33 minutes but still skipped the 10:45 ET run. One observation does not prove a latency improvement. Continue measuring cycle duration/overlaps; clarify the diversified-ETF policy universe before extending it to leveraged, inverse or thematic funds.
- Shipped R&D (PRs #10–20): reducing-exit entry-cap exemption; owner/strategy instruction priority; persisted message/helper timestamps; early fractional marketability check without repricing; held-stop restoration only on definite local refusal; read-only hourly diagnostics and older working-exit warnings; five-minute account refresh outside equity hours; overnight cadence before pre-open; pacing guidance; narrow owner-directed ETF cost-basis clarification without relaxing binding controls.
- Live verification: the BTC exit filled and a fresh account confirmed no BTC; after-hours snapshots advance without agent cycles; corrected 01:00 and 05:00 MST overnight runs both finished before the normal pre-open run. Timestamp API checks matched persisted times across reload, with web/Android regressions and phone QA. More frequent after-hours reads also increase existing equity-mark frequency; baseline calibration remains a follow-up.
- The hourly health timer is read-only; user-requested 60-minute background waits drive further R&D while this engineering session is active. No separate unattended coding runner is installed.
- R&D follow-ups: derive the current lot rather than earliest historical buy; fix minimum-hold trading-day counting and stop lookup beyond seven days; surface loss halts from a fresh account snapshot. Current live minimum hold is zero, so those hold defects did not cause the observed inactivity.
- Review protection gaps after ambiguous exit placement, pre-placement quote-read failures and native-stop replacement, plus exit spread policy separately. The typed fractional-refusal fix does not cover them; stop restoration also depends on local persistence/event publication succeeding.
- Health warnings are recorded in journald, not pushed to an unattended engineering runner. Locally recorded stop coverage is not broker verification, and the bounded 5,000-order scan can miss older still-resting protection.
- Simulation comparability: fractional equity limit intents now need a marketable ask/bid at the shared gate, rather than parking patient fractional limits. Earlier simulation returns are not directly comparable; paper-broker resting-fill physics remains a separate limitation.
- Join entry reviews to realized P&L to measure Jev's calibration on our own trades.
- First live `system_one` order check (advise and block) is still unseen; watch the first entry the agent proposes.
- Free OpenCode Jev tier is quota-limited by IP or pool; production uses TypeSafe direct.
- Fractional stops are protected only while the harness runs during regular hours.
- Background helper stop cannot abort a child turn already running (no abort API on the tool context).
- Simulations run without background helpers; reports between cycles would break the fixed clock.
- Wash-sale lot tracking.
- Settings changes are logged but not journaled; the live mode was found off once with no record of who changed it.
- Push delivery, install, badge, and safe areas on a real phone are untested.
- The native `generate_image` tool fails with "Session project changed" in this project; the logo is a hand-built SVG until it works.
- Phone Markets index table clips its trend column; it should scroll or drop a column.
- SIC-based sectors are coarse; widely held names are overridden in apps/server/src/market/sectors.ts.
- Suite strip chart over-scales its dot with one run per variant; a suite whose runs all failed to start is kept as an empty failed suite.
- Sim agents retried an identical risk-rejected order four times; the prompt forbids it, so watch whether it recurs after the stop-rounding fix.
- Run a full blind suite (several scenarios plus bootstrap markets) to set a baseline for the new prompt before go-live.
- Fee schedule in apps/server/src/fees.ts: FINRA's TAF pause ends 2026-12-31 and the SEC resets the Section 31 rate each spring; update the table when either changes.
