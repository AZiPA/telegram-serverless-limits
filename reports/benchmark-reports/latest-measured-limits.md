# Telegram Serverless Resource Limits & Capacity Report

**Synthesized at:** 2026-12-29T11:00:56.833Z  
**Target Environment:** Telegram Cloud Serverless Runtime  
**Management Endpoint:** `POST /<appId>/manage/run` (plus `GET /<appId>/manage/tasks` in v0.3.0)  
**Tooling:** `@tgcloud/cli` v0.3.0, reproducible Node.js in-memory probes  
**Data Provenance:** Live measurements for heap (v0.3.0), buffers (v0.3.0), cpu (v0.3.0), storage (v0.3.0), parallel (v0.3.0), cache (v0.3.0), kv (v0.3.0), tasks (v0.3.0), sandbox (v0.3.0)

---

## Executive Summary & Capacity Matrix

The following matrix benchmarks the measured boundaries of the Telegram Serverless execution sandbox compared against the verified October 2026 baseline:

| Metric | Measured Threshold | Platform Behavior / Error Type | Baseline / Notes | Source |
| :--- | :--- | :--- | :--- | :--- |
| **JS Heap Boundary** | 125 MiB pass / 126 MiB fail | `Terminated: Memory limit exceeded` | -2 MiB vs 128 MiB | live (v0.3.0) |
| **ArrayBuffer & Wasm Memory** | 127.3 MiB fill / 127.4 MiB edge pass (127.4 MiB fail); Wasm ≥ 65,536 pages (4.0 GiB) | `CODE_RUN_FAILED: Terminated: Memory limit exceeded (0.076 s)` | Oct 9 baseline was 6.0 GiB fill / 8.0 GiB edge | live (v0.3.0) |
| **Synchronous CPU Time** | ~1005.9 ms (~1.0 s) | `Terminated: CPU timer exceeded` | Baseline ~3,002.8–3,016.5 ms (Δ -1999.7 ms) | live (v0.3.0) |
| **Wall-Clock Timer** | ~3001.3 ms (~3.0 s) | `Terminated: Wall timer exceeded` | SDK I/O (cache-get): Date.now() advances across await; fetch-delay (https://httpbun.com): ~3001.3 ms | live (v0.3.0) |
| **SQLite BLOB Storage** | 133,038,080 bytes (126.9 MiB) | `Uncaught exception: Error: Sqlite query failed (commit) [13] database or disk is full` | Baseline 520,093,696 bytes (~496.0 MiB, 64 KiB BLOBs) | live (v0.3.0) |
| **Concurrency Ceiling** | 16 concurrent CPU jobs | Median scaling 4.65× at 8× (median 1047.0 ms); noop /manage/run 429 at wave (379/384 ok, retry_after=1s) | Oct 9 baseline: 7.96× at 8× (~401 ms); 11/16 HTTP 429 (retry_after: 7) | live (v0.3.0) |
| **Volatile Cache (`sdk/cache`)** | 65,536 B (UTF-8 bytes) value; ≥ 18.0 MiB (time-cap reached; no eviction observed — lower bound) | Key 128=pass/129=fail; getMany 100=pass/101=fail; canary 3/3 | getMany payload cap hit at 31 keys (1.9 MiB — CODE_RUN_FAILED: Terminated: Wall timer exceeded (3.002 s)) | live (v0.3.0) |
| **Persistent KV (`sdk/kv`)** | 65,536 B (UTF-8 bytes) value; ≥ 36.0 MiB (time-cap reached; `kv_storage` not hit — lower bound) | consistent: 1,000/2,000 ok; list: 429 after 101 (retry_after=1s); entries: 429 after 71 (retry_after=1s) | entries(100×16.0 KiB): 100 items (1.6 MiB, cursor=null) | live (v0.3.0) |
| **Background Tasks (`tasks/`)** | 126 MiB pass / 127 MiB fail; ~1006.0 ms (~1.0 s) CPU (`Terminated: CPU timer exceeded`); ~3001.4 ms (~3.0 s) Wall (via `/manage/run`) | Payload ceiling masked by `TASK_NOT_FOUND` (deploy-free) | `GET /manage/tasks` ok (pending=0, running=0) | live (v0.3.0) |
| **Sandbox & `/manage/run`** | args 2.0 MiB pass/2.0 MiB fail; sources 1.0 MiB pass/1.0 MiB fail; return 2.0 MiB pass/2.0 MiB fail | console.log: line=1,002 chars (M), entries=128, bytes=121.3 KiB | redirects: 10 pass / 19 wall_timer_exceeded; burst clean: 0 (platform_rejection); POST body ≥ 10.0 MiB | live (v0.3.0) |

---

## Detailed Investigation & Analysis

### 1. JavaScript Heap Memory
- **Element Workload**: Non-typed JavaScript arrays holding numeric values (`Array(1024 * 1024 / 8)`).
- **Observed Ceiling**: Workload allocations up to **125 MiB** pass all integrity checks consistently.
- **Failure Trigger**: Exceeding **126 MiB** immediately terminates the isolate with `Terminated: Memory limit exceeded`.
- **Architectural Note**: This represents the usable JS element payload within the V8 isolate; runtime internal metadata and SDK objects reduce raw headroom.

### 2. Binary ArrayBuffer & WebAssembly Memory
- **Full Page Write Check (`ArrayBuffer` `fill`)**: Largest passing allocation **127.3 MiB** (133,496,832 bytes); smallest failing **127.4 MiB** (133,562,368 bytes) — error: `CODE_RUN_FAILED: Terminated: Memory limit exceeded (0.076 s)`.
- **Virtual Reservation Check (`ArrayBuffer` `edges`)**: Largest passing allocation **127.4 MiB** (133,562,368 bytes); smallest failing **127.4 MiB** (133,627,904 bytes) — error: `CODE_RUN_FAILED: Terminated: Memory limit exceeded (0.009 s)`.
- **Layout & SDK Overhead Cross-Check (`fill`)**: 1 MiB chunked at low=fail/high=fail; minimal no-SDK runtime at low=fail/high=fail.
- **Chunked `Uint8Array` (`kind: buffer`)**: **127 MiB** pass / **128 MiB** fail (`Terminated: Memory limit exceeded`).
- **`WebAssembly.Memory` (64 KiB pages)**: Largest passing **65,536 pages** (4.0 GiB), smallest failing **N/A pages** (N/A) — error: `none`. Fill at max=fail, `grow()` at max=pass/fail=fail.
- **Baseline Delta**: Oct 9 early-access baseline permitted 6.0 GiB fill / 8.0 GiB unstable edge allocation; external binary buffers now enforce the measured ceiling above.

### 3. Continuous Synchronous CPU Time & Wall-Clock Timer
- **Workload**: Deterministic PRNG (`xorshift32`) compute loops without I/O or asynchronous pauses.
- **CPU Limit Enforcement**: The server's monotonic runtime monitor forcefully terminates execution at **~1005.9 ms (~1.0 s)** with `Terminated: CPU timer exceeded`.
- **Clock Behavior**: Inside synchronous execution, `Date.now()` remains frozen and `performance.now()` is unavailable in the sandbox, confirming time slicing is enforced externally by the container supervisor.
- **Throughput (live)**: Largest passing run executed **500,000,000** `xorshift32` iterations in **724.1 ms** server time (~690.5M iters/s; extrapolated ~1,448 ms per 1B iterations).
- **Wall-Clock Timer (explicit async I/O probe)**: Endpoints `sdk-io` (`cache-get`) pass check=1501.5 ms (1,127 calls), ceiling=`Terminated: Wall timer exceeded` at **~3001.3 ms** (Date.now() advances across await). Zero-CPU `fetch-delay` (`https://httpbun.com`): 2 s=pass (2279.9 ms), 5 s=`Terminated: Wall timer exceeded` at **~3001.3 ms**.

### 4. SQLite Persistent Storage Quota & Boundaries
- **Probe Table Architecture**: Randomly generated probe table `__tg_probe_<hex>` populated with 64 KiB BLOBs via SQLite recursive CTEs.
- **Capacity Ceiling**: Successfully stores **133,038,080 bytes (126.9 MiB)** of raw binary payload.
- **Enforcement Error**: Any subsequent insert encounters:
  ```text
  Uncaught exception: Error: Sqlite query failed (commit) [13] database or disk is full
  ```
- **Database Administration**: Administrative PRAGMAs (`page_size`, `page_count`, `freelist_count`), `VACUUM`, and `SAVEPOINT` are strictly denied by SQLite authorizer hooks. Logical cleanup via `DROP TABLE` successfully reclaims logical table space.
- **Pre-Existing Non-Probe DB Accounting**: **9 tables**, **15 indexes**, **0 rows**, ~**0 B** (0 bytes; exact) — negligible (< 1 MiB — confirms ~127 MiB total quota, consistent with a 128 MiB SQLite cap).
- **`SQLITE_MAX_VARIABLE_NUMBER`**: **4,095** bind params pass / **4,096** fail (`Run error`).
- **`db.all()` Max Payload IPC**: **31 rows** (1.9 MiB, 2,031,616 bytes) pass / **32 rows** (~2.0 MiB) fail — `CODE_RUN_FAILED: Terminated: Wall timer exceeded (3.001 s)`. TEXT cross-check: 31 rows=pass, 32 rows=fail (CODE_RUN_FAILED: Terminated: Wall timer exceeded (3.002 s)).
- **`db.all()` Max Row Count**: **25,000** rows pass / **25,625** fail (`Sqlite query rows_read limit exceeded`).
- **Max Single SQLite Cell (in-memory expression)**: BLOB **127.0 MiB** pass / **128.0 MiB** fail (`Sqlite query memory limit exceeded`); TEXT **85.0 MiB** pass / **86.0 MiB** fail (`Sqlite query memory limit exceeded`).
- **Max Single SQLite Cell (stored in table)**: BLOB **62.0 MiB** pass / **63.0 MiB** fail (`Sqlite query memory limit exceeded`); TEXT **50.0 MiB** pass / **51.0 MiB** fail (`Sqlite query memory limit exceeded`).

### 5. Concurrency & Management API Rate Limits
- **CPU Parallel Scaling Summary (250M `xorshift32` iterations per job)**:

  | Concurrency | Trials (Clean/Total) | Median Wall Time | Throughput Scaling (vs 1×) | HTTP 429 | Non-429 Failures |
  | :--- | :--- | :--- | :--- | :--- | :--- |
  | 1× | 3/3 | 609.1 ms | 1.00× | 0/3 | 0/3 |
  | 2× | 3/3 | 620.6 ms | 1.96× | 0/6 | 0/6 |
  | 4× | 3/3 | 838.9 ms | 2.90× | 0/12 | 0/12 |
  | 8× | 3/3 | 1047.0 ms | 4.65× | 0/24 | 0/24 |
  | 16× | 3/3 | 745.3 ms | 13.08× | 0/48 | 0/48 |

- **Execution Failures Observed**: None across all CPU parallel trials.
- **CPU-Batch HTTP 429 Throttling**: **0** requests hit HTTP 429 across the CPU concurrency batches.
- **Lightweight `noop` Management API `/manage/run` Rate-Limit Burst**: Hit HTTP 429 (`RATE_LIMITED: Too many requests: retry after 1`, `retry_after: 1s`) after 379/384 calls (during rapid 16-call waves). Concurrent steps: 8×: 8/8 ok; 16×: 16/16 ok; 24×: 24/24 ok; 32×: 32/32 ok; 48×: 48/48 ok; 64×: 64/64 ok. Rapid waves: 187/192 ok in 7.43 s (5×429).
- **Operational Takeaway**: These measurements reflect the Management API (`/manage/run`) and worker queuing behavior under load; compare against the October 9 baseline (`7.96×` at 8×, `11/16` HTTP 429 at 16×).

### 6. Volatile Cache (`sdk/cache`)
- **Key & Value Boundaries**: 128-char key passed, 129-char key rejected (`LIMIT_EXCEEDED: Key must be at most 128 chars`). Max JSON value: **65,536 bytes** (next byte 65,537 rejected); multi-byte UTF-8 check indicates **UTF-8 bytes**.
- **TTL & Batch Limits**: TTL `2,592,000 s` passed, `2,592,001 s` rejected, `0 s` rejected. `getMany` 100 keys passed, 101 keys rejected. Atomic ops + BigInt check: **passed**.
- **Cross-Invocation Canary**: **3/3** hits across separate `/manage/run` calls (persistent across invocations).
- **`getMany` Large-Payload Probe**: Rejected at 32 keys; largest passing batch was 31 keys (2,032,515 bytes) — error: `CODE_RUN_FAILED: Terminated: Wall timer exceeded (3.002 s)`.
- **Eviction Survey (cap: 128 MiB / 240 s, TTL 900 s, untouched indices only)**: ≥ 18.0 MiB (time-cap reached; no eviction observed — lower bound). Keys written: 288 (18,874,368 value bytes in 460.57 s).
- **IPC Byte vs Key-Count Check (64 × 32 KiB)**: Hit cap at 64 keys; largest passing **63 keys** (2,066,138 bytes) — error: `CODE_RUN_FAILED: Terminated: Wall timer exceeded (3.002 s)`.
- **Normal Operation Limits (`cache.get` / `cache.set`)**: `get`: 2,000/2,000 ok (max ops reached); `set`: 2,000/2,000 ok (max ops reached).

### 7. Persistent Key-Value Store (`sdk/kv`)
- **Key & Value Boundaries**: 128-char key passed, 129-char key rejected. Max JSON value: **65,536 bytes** (next byte 65,537 rejected); multi-byte UTF-8 check indicates **UTF-8 bytes**.
- **Pagination & Batch Limits**: `getMany` 100=pass/101=fail; `list` 1000=pass/1001=fail; `entries` 100=pass/101=fail. Atomic ops + BigInt + consistent/list/entries check: **passed**.
- **`kv.entries()` Small-Value Page Probe (100 × 16.0 KiB, below 2 MiB IPC)**: Requested `limit: 100` with 100 stored keys → returned **100 entries** (1,641,190 bytes, `cursor`: null).
- **Undocumented `kv.entries()` Large-Value Page Cap (64 KiB keys)**: Requested `limit: 31` with 112 stored keys → returned **31 entries** (2,032,493 bytes, `cursor`: non-null (truncated)); failed at `limit: 32` (`CODE_RUN_FAILED: Terminated: Wall timer exceeded (3.001 s)`).
- **`getMany` Large-Payload Probe**: Rejected at 32 keys; largest passing batch was 31 keys (2,032,474 bytes) — error: `CODE_RUN_FAILED: Terminated: Wall timer exceeded (3.002 s)`.
- **`getMany` Exact 2 MiB Byte Threshold (31 × 64 KiB + variable 32nd key)**: Passed up to **2,097,719 combined bytes** (2,096,832 value bytes; 32nd key 65,216 B pass / 65,280 B fail) — error: `CODE_RUN_FAILED: Terminated: Wall timer exceeded (3.001 s)`.
- **IPC Byte vs Key-Count Check (64 × 32 KiB)**: Hit cap at 64 keys; largest passing **63 keys** (2,066,138 bytes) — error: `CODE_RUN_FAILED: Terminated: Wall timer exceeded (3.001 s)`.
- **Persistent Storage Quota (caps: 128 MiB / 600 s, safety TTL 3600 s)**: ≥ 36.0 MiB (time-cap reached; `kv_storage` not hit — lower bound). Accounting: **577 keys** (16,625 key bytes + 37,748,752 value bytes = 37,765,377 combined bytes; ambiguous batches: 0).
- **Full-Store Overwrite Behavior**: Not run (only runs when `kv_storage` limit is hit with populated keys and sentinel).
- **Rate Limits & Cross-Bucket Sharing (run after `verify-empty` cleanup)**:
  - `consistent`: **1,000/2,000** succeeded across 2 invocation(s) without `RATE_LIMITED` (stopped by 15.35 s outer time cap)
  - `list`: hit `RATE_LIMITED` after **101** calls across 1 invocation(s) (`retry_after: 1s`); immediate cross-bucket checks: consistent=ok (separate), entries=RATE_LIMITED (shared)
  - `entries`: hit `RATE_LIMITED` after **71** calls across 1 invocation(s) (`retry_after: 1s`); immediate cross-bucket checks: consistent=ok (separate), list=RATE_LIMITED (shared)
- **Normal Operation Limits (`kv.get` / `kv.set`)**: `get`: 2,000/2,000 ok (max ops reached); `set`: 2,000/2,000 ok (max ops reached).

### 8. Background Tasks & Schedules (`tasks/` & `sdk/tasks`)
- **`GET /manage/tasks` Management API**: HTTP 200 OK — `pending: 0`, `running: 0`, schedules: 0, `in_sync: true`.
- **`tasks.enqueue` Validation (via `endpoints/capacityProbe`, deploy-free)**: `nullInput`: TypeError; `arrayInput`: TypeError; `stringInput`: TypeError; `bothDelayAndAt`: TypeError; `negativeDelay`: TypeError; `atMilliseconds`: TaskError(AT_MILLISECONDS); `delayOver24h`: TaskError(TASK_NOT_FOUND); `validNonexistent`: TaskError(TASK_NOT_FOUND)
- **`tasks.enqueue` Payload Size Probe**: Masked by `TASK_NOT_FOUND` up to 1,048,576 bytes — payload ceiling cannot be measured without a deployed task.
- **`tasks/capacityProbe` Execution Boundaries (measured via `/manage/run`, deploy-free; bypasses queue)**: JS heap: **126 MiB pass / 127 MiB fail**; Continuous CPU: **~1006.0 ms (~1.0 s) CPU (`Terminated: CPU timer exceeded`)**; Wall-Clock: **~3001.4 ms (~3.0 s) Wall**.
- **Methodology Caveat**: tasks/capacityProbe CPU and heap limits are measured via /manage/run (deploy-free; bypasses the task queue). Live queued task execution limits, queue depth, task concurrency, 10-enqueue/run enforcement, and schedule caps require a deployed task and remain unmeasured.

### 9. Sandbox, `/manage/run`, Logging & Outbound `fetch` Limits
- **`/manage/run` Request `args` JSON Size**: **2.0 MiB** pass / **2.0 MiB** fail (`INVALID_JSON: Invalid JSON response (HTTP 500)`).
- **`/manage/run` Request `sources` JS Size**: **1.0 MiB** pass / **1.0 MiB** fail (`MODULE_CODE_TOO_LONG: Module code is too long (max 1048576 bytes)`).
- **`/manage/run` Return JSON Payload Size**: **2.0 MiB** pass / **2.0 MiB** fail (`CODE_RUN_FAILED: Invalid run result: cannot convert to JSValue: Max serialized size reached (0.007 s)`).
- **`console.log` Capture Limits**: Single-line: truncated via `M` wire key at **1,002 chars**; Entry count: capped at **128 entries**; Total captured bytes: capped at **121.3 KiB** (124,160 bytes).
- **Outbound `fetch` Connectivity & SSRF**: Active test target: `https://httpbun.com`. Private/loopback targets: `http://127.0.0.1/`: HTTP 403; `http://169.254.169.254/`: HTTP 403.
- **Outbound `fetch` Redirects**: Passed **10** hops; failed at **19** hops — classified as **`wall_timer_exceeded`** (`CODE_RUN_FAILED: Terminated: Wall timer exceeded (3.001 s)`).
- **Outbound `fetch` Concurrent Subrequest Burst (`https://httpbun.com/status/200`)**: 10 reqs → 0/0 ok (`platform_rejection`)
- **Outbound `fetch` Request Body Size**: Passed up to **10.0 MiB** with no rejection.

---

## Safety & Cleanup Verification
- SQLite storage state (`reports/storage-state.json`): **confirmed cleaned** (table `__tg_probe_8396e8c2aa77`).
- Persistent KV state (`reports/kv-state.json`): **confirmed cleaned (verify-empty passed)** (prefix `__tg_probe_fdd9f309bd66:`).
