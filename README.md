# Telegram Serverless Limits

How much memory, CPU time, SQLite storage, KV/cache capacity, and background task headroom does **Telegram Serverless** give a bot? This project measures those limits, tests concurrent calls, and includes reproducible JavaScript probes you can run yourself.

Project tooling and probes target `@tgcloud/cli` **0.3.0** (including `cache`, `kv`, and `tasks` probes). The baseline table below reflects the archived **October 9, 2026** early-access snapshot; these are observations from one bot, not official Telegram quotas. See the [official Serverless documentation](https://core.telegram.org/bots/serverless) for the platform API.

## Measured limits

| Resource | What worked, and where it stopped |
| --- | --- |
| **JavaScript heap** | **127 MiB** of numeric-array payload passed 4/4 times. **128 MiB** failed 4/4 with `Memory limit exceeded`. Roughly a 128 MiB heap boundary for this workload. |
| **Binary buffers (`ArrayBuffer`)** | **6 GiB** fully written and checked page by page. **8 GiB** allocated in some runs, but identical requests also failed. No stable byte-exact limit confirmed. |
| **CPU time** | Continuous computation stopped after **3,002.8–3,016.5 ms** with `CPU timer exceeded`: about **3 seconds**. Network-waiting handlers were not timed to their limit. |
| **SQLite storage** | **496 MiB** of BLOB payload stored and counted. An additional **1 MiB** failed with `database or disk is full`. Schema and indexes affect usable space. |
| **Concurrency** | **8 simultaneous CPU calls** passed three batches, reaching about **7.96×** the single-call throughput. A 16-call batch hit HTTP 429 on the management API. |
| **Physical resources** | CPU core count, total RAM and disk capacity are not exposed. There is no filesystem access. |

JS heap and binary buffers behaved differently. An 8 GiB allocation does **not** establish an 8 GiB RAM guarantee; eight concurrent calls do **not** establish eight dedicated cores.

Methods and evidence: [CPU, memory, storage and concurrency](reports/capacity.md) · [binary buffer investigation](reports/buffer-limit.md) · [JSON summary](reports/2026-10-09/summary.json).

## Try a small diagnostic

Requires Node.js 24+ and a bot with Telegram Serverless enabled.

```bash
git clone https://github.com/DaYzTm/telegram-serverless-limits.git
cd telegram-serverless-limits
npm install --no-package-lock
npx tgcloud login
npm run diagnose
```

Get the CLI token from the [BotFather Mini App](https://t.me/BotFather?startapp): **your bot → Settings → Serverless → CLI Access → Access token**. Its format is `app<id>:<secret>`; it is separate from the Bot API token. For CI, use `TGCLOUD_TOKEN`. Local credentials in `.tgcloud/` are ignored by Git.

Run `login` directly in an interactive terminal. Wrappers such as `rtk proxy` hide the TTY and cause the “requires an interactive terminal” error.

`diagnose` runs on Telegram, allocates 4 MiB, attempts read-only SQLite metadata queries, and performs read-only availability checks for the v0.3.0 `cache`, `kv`, and `tasks` SDK services. Unavailable values remain `null`. It does not deploy modules, write keys, enqueue tasks, or change webhooks. **Do not use `tgcloud push` from this folder on an existing bot:** it can delete cloud modules absent locally.

## Run the larger probes

Follow the [reproduction instructions](reports/capacity.md#reproduce) or [buffer commands](reports/buffer-limit.md#reproduce), or run the v0.3.0 feature probes directly:

```bash
node experiments/buffer-limit.mjs discover     # ArrayBuffer edges/fill binary search + WebAssembly.Memory ceiling
npm run probe -- sqlite                        # read-only SQLite pre-probe accounting, SQLITE_MAX_VARIABLE_NUMBER, db.all() IPC & cell expr
npm run probe -- storage                       # read-only SQLite probes + single-cell stored BLOB/TEXT + SQLite storage quota & cleanup
npm run probe -- parallel                      # CPU parallel concurrency scaling (1..16)
npm run probe -- cache                         # sdk/cache boundaries, canary, unbiased LRU eviction, 2 MiB IPC check & op-limit
npm run probe -- kv                            # sdk/kv boundaries, entries page cap, 2 MiB IPC search, quota & multi-call rate limits
npm run probe -- tasks                         # GET /manage/tasks, deploy-free tasks.enqueue validation & tasks/capacityProbe CPU/heap/wall-clock
npm run probe -- sandbox                       # Wall-Clock Timer, /manage/run args/sources/return caps, console.log caps & outbound fetch limits
TGCLOUD_ALLOW_DEPLOY=1 npm run probe -- deployed  # Phase 2 opt-in deployed probes (queued tasks, enqueue limits, schedules, bundle & static limits)
npm run probe -- manage-ratelimit              # standalone lightweight noop /manage/run HTTP 429 rate-limit burst + cooldown
npm run probe -- kv-cleanup                    # recover and clean an interrupted KV probe recorded in reports/kv-state.json
npm run probe -- deployed-cleanup              # recover and restore an interrupted deployed probe recorded in reports/deployed-state.json
```

Use a disposable test bot for `storage`, `kv`, and `deployed`: `storage` and `kv` fill their respective quotas before cleaning up, and `deployed` requires explicit `TGCLOUD_ALLOW_DEPLOY=1` opt-in because it snapshots existing cloud state and temporarily deploys probe modules, schedules, and static files before restoring the bot (in GitHub Actions, `phase=all` skips `deployed` unless `include_deployed=true`).

Optional safety ceilings and endpoints can be tuned via:
- **Cache & KV**: `TGCLOUD_CACHE_MAX_MIB` (default `128`), `TGCLOUD_CACHE_MAX_SECONDS` (default `240`), `TGCLOUD_KV_MAX_MIB` (default `128`), `TGCLOUD_KV_MAX_SECONDS` (default `600`), `TGCLOUD_KV_RL_MAX_CALLS` (default `2000`), `TGCLOUD_KV_RL_MAX_SECONDS` (default `15`), and `TGCLOUD_FETCH_BASE_URL` (optional HTTPS test server for `fetch` / `fetch-delay` probes).
- **Phase 2 (`deployed`)**: `TGCLOUD_DEPLOYED_MAX_CPU_SECONDS` (default `65`), `TGCLOUD_DEPLOYED_MAX_WALL_SECONDS` (default `120`), `TGCLOUD_DEPLOYED_MAX_QUEUE_DEPTH` (default `500`), `TGCLOUD_DEPLOYED_MAX_SCHEDULES` (default `512`), `TGCLOUD_DEPLOYED_MAX_MODULES` (default `256`), `TGCLOUD_DEPLOYED_MAX_BUNDLE_MIB` (default `32`), `TGCLOUD_DEPLOYED_MAX_STATIC_FILE_MIB` (default `32`), `TGCLOUD_DEPLOYED_MAX_STATIC_FILES` (default `2000`), and `TGCLOUD_DEPLOYED_MAX_STATIC_TOTAL_MIB` (default `64`).

New results stay in ignored `reports/*.json` and `reports/*.jsonl` files. The published [October 9 snapshot](reports/2026-10-09/) stays unchanged. Run local checks with `npm test`.
