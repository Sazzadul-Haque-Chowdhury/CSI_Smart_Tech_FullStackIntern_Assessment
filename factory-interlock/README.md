# Factory Floor Traffic & Bay Interlock System

Event-driven backend and operator console that controls the signals at a shared factory junction used by forklifts, AGVs, trucks, staff vehicles and emergency vehicles.

| Layer | Tech |
|---|---|
| Transport | NestJS REST API, Server-Sent Events for live updates, Swagger at `/api/docs` |
| Domain engine | Plain TypeScript (`backend/src/domain`), no framework imports, unit-tested |
| Persistence | PostgreSQL via TypeORM (junction snapshot, append-only audit log, telemetry dedupe table) |
| Controller adapter | In-process PLC simulator (ACK / NACK / OFFLINE / delayed ACK) |
| Frontend | React + TypeScript + Tailwind CSS (Vite) |

---

## Quick start

**Requirements:** Node.js 20+ and PostgreSQL 14+ (installed locally, or run through Docker).

### 1. Database. Choose one option.

**Option A: Docker**

```bash
docker compose up -d postgres
```

**Option B: local PostgreSQL (no Docker)**

1. Install PostgreSQL. On Windows, use the EDB installer from https://www.postgresql.org/download/windows/ and keep the default port **5432** and user **postgres**. Note the password you choose.
2. Create the database user and database:

   ```bash
   # Windows (Git Bash). Adjust "16" to your installed version.
   PSQL="/c/Program Files/PostgreSQL/16/bin/psql.exe"
   # macOS / Linux: PSQL=psql

   "$PSQL" -U postgres -c "CREATE USER interlock PASSWORD 'interlock';"
   "$PSQL" -U postgres -c "CREATE DATABASE interlock OWNER interlock;"
   ```

3. Alternatively, skip creating the user and connect with the `postgres` account. The database itself must still exist:

   ```bash
   "$PSQL" -U postgres -c "CREATE DATABASE interlock;"
   export DATABASE_URL=postgres://postgres:YOUR_PASSWORD@localhost:5432/interlock
   ```

Troubleshooting:
- `password authentication failed`: the user or database from step 2 was not created.
- `ECONNREFUSED 127.0.0.1:5432`: PostgreSQL is not running. On Windows, start the `postgresql-x64-<version>` service in the Services app.

### 2. Run the application

```bash
# 2. Backend  (http://localhost:3000/api, Swagger: http://localhost:3000/api/docs)
cd backend
npm install
npm test                 # 18 domain tests, no DB or HTTP needed
npm run build && npm start   # or: npm run start:dev

# 3. Frontend (http://localhost:5173, proxies /api to :3000)
cd ../frontend
npm install
npm run dev

# 4. Optional: end-to-end smoke test against the running API (26 checks)
cd ../backend && ./scripts/smoke-test.sh
```

With no configuration, the backend connects to `postgres://interlock:interlock@localhost:5432/interlock`, which matches both database options above. To use another database, set `DATABASE_URL` (see `backend/.env.example`). On first start, `Junction A` is created automatically.

**API documentation:** interactive Swagger UI at `/api/docs`. The exported OpenAPI spec is in `docs/openapi.json` and can be imported directly into Postman or Insomnia.

### Endpoints

| Method | Path | Purpose |
|---|---|---|
| POST | `/api/telemetry/events` | `VEHICLE_ARRIVED` / `VEHICLE_CLEARED`. Idempotent by `event_id` |
| POST | `/api/junctions` | Create and configure a junction at runtime |
| GET | `/api/junctions` | List junctions |
| GET | `/api/junctions/:id` | Live state: desired vs actual signals, queues, mode, scores, pending command |
| GET | `/api/junctions/:id/stream` | SSE stream of the same view |
| POST | `/api/junctions/:id/commands` | Operator intent: `MANUAL_GREEN_REQUEST`, `RETURN_TO_AUTOMATIC` |
| GET | `/api/junctions/:id/history` | Audit log; filters `event_type` (comma list), `direction`, `mode`, `from`, `to`, `limit`, `offset` |
| POST | `/api/controller/ack` | Simulate one controller response: `ACK`, `NACK`, `OFFLINE`; `delay_ms` for a late ACK |
| POST | `/api/controller/simulation` | Set controller behaviour: `AUTO_ACK`, `MANUAL`, `NACK`, `OFFLINE` |
| GET | `/api/controller/:junctionId` | Simulator status |

Example telemetry event:

```json
{
  "event_id": "3f2b8c1e-0001",
  "junction_id": "junction-a",
  "event_type": "VEHICLE_ARRIVED",
  "vehicle_id": "TRUCK-17",
  "vehicle_type": "TRUCK",
  "direction": "EAST",
  "sequence_no": 1,
  "timestamp": "2026-12-07T10:00:00.000Z"
}
```

Response `202 { "status": "APPLIED" | "DUPLICATE" | "STALE" | "IGNORED", ... }`. Malformed payloads, unknown fields or invalid enums return `400`. An unknown junction returns `404`. A rejected operator command returns `409` with the reason.

---

## 1. Architecture & Concurrency Strategy

```
backend/src
├── domain/        Pure engine: step(state, input, now, config) -> {state, audit[], commands[], outcome}
│   ├── types.ts       State, inputs, outputs
│   ├── signals.ts     Safety invariants (no conflicts, legal transitions)
│   ├── scheduler.ts   Scoring formula, switch / next-group decisions
│   └── engine.ts      State machine, arbitration, fail-safe, recovery
├── runtime/       Per-junction actor: mailbox + timers + transactional persistence
├── controller/    ControllerSimulatorService (the PLC adapter)
├── persistence/   TypeORM entities
└── api/           NestJS controllers + class-validator DTOs (transport only)
```

**Domain separation.** The engine never reads the clock and never does I/O. Time is passed in as `now`. Side effects come back as data: audit entries and controller commands. This makes it deterministic. The test suite drives it with a fake clock, without NestJS, Postgres or a browser. That includes a 2,000-event fuzz test that checks the safety invariants after every single step. Because junction IDs and config are data, adding Junctions B to D is a `POST /api/junctions` call, not a code change.

**Clients submit intents, never signal states.** No endpoint accepts a colour. `signalsFor(phase, group)` in `signals.ts` is the only place where colours are derived.

**Concurrency strategy: one actor per junction, plus an optimistic lock.**

1. **Mailbox (serialisation).** Every message for a junction goes through that junction's `Mailbox`, which runs tasks strictly one after another: telemetry, operator commands, controller ACKs and timer ticks. Two requests arriving 1 ms apart are applied in order, and each sees the result of the previous one. Different junctions never block each other.
2. **Single transaction per message.** The new state snapshot, its audit rows and the telemetry dedupe row are written in one Postgres transaction. Controller commands are sent, timers re-armed and the UI notified only **after commit**. If the commit fails, the in-memory state is not touched, so memory and database can never disagree.
3. **Optimistic version check.** `UPDATE junctions ... WHERE id = $1 AND version = $2`. If a second backend instance (or a manual DB edit) changed the row, the write is refused instead of silently overwritten.
4. **Idempotency at the DB level.** `telemetry_events.event_id` is the primary key, and inserts use `ON CONFLICT DO NOTHING`. A duplicate changes nothing and returns `DUPLICATE`, even if two copies arrive in parallel.

This is verified by the smoke test: 20 parallel arrivals plus 5 parallel duplicates leave exactly 20 vehicles queued. The UI's **Concurrent Stress Test** button fires 7 conflicting requests in the same tick.

**Non-blocking timers.** Handlers never sleep. After each message the runtime asks the engine for `nextWakeAt(state)`: the next yellow, all-red or min-green deadline, ACK deadline, or manual expiry, with a 1 s heartbeat at most. It then arms one `setTimeout` per junction, which posts a `TICK` into the mailbox. Ticks that change nothing are not written to the database.

## 2. Scheduling & State Machine

### Signal groups and phases

NORTH+SOUTH form group `NS`, and EAST+WEST form group `EW`. The phase cycle is:

```
GREEN(g) ──► YELLOW(g) ──5s──► ALL_RED ──2s──► GREEN(g')
```

`assertLegalTransition` allows only these three edges, so GREEN → GREEN throws a `SafetyViolation`. `assertNoConflict` is stricter than the spec: a crossing group may not be GREEN **or YELLOW** while the other group is not red. Both checks run on every transition and again on every step's output.

**Additional rule: no GREEN before the controller confirms ALL_RED.** The engine never leaves a phase while a command is still unacknowledged. A GREEN is issued only if `actual_signals` (confirmed by the controller) are all red.

### Modes and arbitration (highest wins)

`DEGRADED` > `EMERGENCY` > `MANUAL` > `AUTOMATIC`

| Mode | Target group |
|---|---|
| EMERGENCY | Group of the earliest-arrived emergency vehicle still queued. Min-green is skipped, but yellow and all-red never are |
| MANUAL | Group of the operator's requested direction |
| AUTOMATIC | Scheduler (below) |
| DEGRADED | None. Hold ALL_RED |

### Scoring formula (AUTOMATIC)

```
score(group) = 2.0 × queue_size
             + Σ priority_weight(vehicle)        EMERGENCY=100, TRUCK=4, FORKLIFT=2, EMPLOYEE_VEHICLE=1
             + 0.5 × max_wait_seconds            oldest vehicle in the group
             + starvation_bonus                  1000 if oldest wait ≥ starvation threshold (default 60s)
```

- **Switch rule:** while group `g` is GREEN and min-green (default 10 s) has elapsed, start clearance if the other group has demand **and** either `score(other) > score(g)` or max-green (default 45 s) is reached. With no demand on the other side, the green rests where it is.
- **Next-group rule (after ALL_RED):** the group that was just served never gets two greens in a row while the other group has demand. Without this, max-green could be bypassed by re-selecting the busy group. Otherwise the higher score wins, ties go to the group with the older last green, then to `NS`. The result is fully deterministic.
- Scores are shown live in the console and in `GET /junctions/:id`.

### Desired vs actual state

Each phase change creates a controller command (`junction-a-cmd-42`) with a deadline, 3 s by default.

| Controller response | Result |
|---|---|
| ACK (for the pending command) | `actual_signals = command.signals`, status `ONLINE` |
| NACK | `DEGRADED`, status `NACKED` |
| OFFLINE | `DEGRADED`, status `OFFLINE` |
| Nothing before the deadline | `DEGRADED`, status `TIMEOUT` |
| ACK for an older or unknown command (late ACK) | Logged as `STALE_CONTROLLER_RESPONSE`, ignored |
| ACK whose signals ≠ desired | `DEGRADED` (divergence) |

**DEGRADED (fail-safe).** The engine commands ALL_RED immediately, cancels manual override and stops phase progression. This is the single deliberate exception to the yellow phase: a controller that just NACKed or went silent cannot be trusted to run a timed yellow, so the safest request is all red. The divergence stays visible, because `actual_signals` shows the last confirmed state. Recovery: the operator sends `RETURN_TO_AUTOMATIC`. The engine re-sends ALL_RED and resumes AUTOMATIC only when the controller **ACKs** it.

### Operator policies

| Situation | Policy |
|---|---|
| Two operators request different directions | **Latest wins** (`MANUAL_SUPERSEDED` is logged with both operator IDs). The switch still goes through yellow and all-red |
| Same direction requested again | TTL is refreshed |
| Manual request during a transition | Accepted by the API and applied after the current clearance. The UI disables the buttons during transitions to avoid confusion |
| Manual override expiry | Default TTL 120 s (10–3600 s per request). On expiry → `MANUAL_EXPIRED`, back to AUTOMATIC |
| EMERGENCY arrives during MANUAL | Emergency wins. Manual is **cancelled, not resumed** (`MANUAL_CANCELLED`). After the emergency clears, the junction returns to AUTOMATIC. Resuming a stale manual order could surprise the operator |
| Manual request during EMERGENCY | `409 REJECTED` |
| `RETURN_TO_AUTOMATIC` during EMERGENCY | `409 REJECTED`. The emergency ends when the vehicle clears |
| Manual request in DEGRADED | `409 REJECTED`. Recover first |
| Several emergencies | First come, first served. The next one is served as soon as the current one clears |
| Emergency in DEGRADED | Logged as `EMERGENCY_BLOCKED_FAIL_SAFE`. Signals stay ALL_RED, because a green cannot be guaranteed on a faulty controller (a physical marshal is needed) |

### Telemetry rules

- Deduplicated by `event_id` (DB primary key).
- `sequence_no` is tracked per `vehicle_id`. An event with `sequence_no ≤` the last seen value is `STALE` and changes nothing.
- `VEHICLE_CLEARED` for a vehicle that is not queued is `IGNORED`. Queues are lists of vehicles, so they cannot go below 0.
- A second `VEHICLE_ARRIVED` for a vehicle already queued is `IGNORED`.
- Every outcome is written to `telemetry_events.outcome` and to the audit log.

## 3. Crash Recovery Protocol

**What is persisted.** Each junction row holds a JSONB snapshot of the full aggregate: mode, phase, phase timers, desired and actual signals, pending command, queues with arrival times, per-vehicle sequence numbers, manual override with expiry, and a command counter. It is written in the same transaction as its audit rows, after every state-changing message. `audit_log` is **append-only at the database level**: a trigger raises an exception on any `UPDATE` or `DELETE`.

**On startup** every junction goes through the engine's `RECOVER` input:

1. Load the snapshot. Queues, mode and manual override are restored. An expired manual override is dropped on the first tick.
2. **Do not trust the previous phase.** After a crash we don't know what the physical lamps show, or whether the last command was executed. Even if the process died mid-GREEN or mid-YELLOW, the engine:
   - discards the old pending command (a late ACK for it is ignored as stale),
   - commands **ALL_RED** with an **extended clearance of yellow + all-red (7 s)** to cover any vehicle that was in the yellow interval,
   - waits for the controller to ACK that ALL_RED before any GREEN is possible.
3. Normal scheduling resumes. A `RECOVERY_STARTED` audit entry records the state it recovered from.
4. If the controller doesn't answer, the ACK timeout moves the junction to DEGRADED, which is the same fail-safe as at runtime.

Tested: `kill -9` during `GREEN EW` with 20 queued vehicles → restart → `ALL_RED`, 20 vehicles still queued, `RECOVERY_STARTED: previous state AUTOMATIC/GREEN EW`.

**Why this is safe at any crash point.** State is committed *before* any controller command is sent. If the process dies before the commit, the command was never sent and the old state is still consistent. If it dies after the commit but before sending, recovery re-asserts ALL_RED anyway.

**Production hardening (not built).** Run a controller-side watchdog, so the PLC falls back to flashing red on its own when the heartbeat stops. Query the controller's real lamp state on boot instead of assuming it.

## 4. Assumptions / Questions / Requirement Issues

1. **Telemetry needs `junction_id` and `direction`.** The spec's field list omits both, but routing and queueing are impossible without them. `direction` is required for ARRIVED and optional for CLEARED, because the vehicle is looked up by ID.
2. **`sequence_no` is assumed monotonic per vehicle.** Per-sensor or per-gateway sequencing would be a small change to the key.
3. **Wait time uses server receive time.** The event `timestamp` is validated and stored for audit, but not trusted for scheduling (clock skew between gateways).
4. **Fail-safe skips yellow.** Entering DEGRADED commands ALL_RED directly. This is documented above as the one exception to the clearance sequence. If the plant prefers "attempt yellow, then all red", it's a small change in `enterDegraded`.
5. **Yellow (5 s) and all-red (2 s) are fixed.** They are not configurable per junction, because the spec states them as safety constants. Min/max green, ACK timeout, manual TTL and the starvation threshold are configurable.
6. **"Never GREEN simultaneously" is enforced more strictly.** NS and EW may never be non-red at the same time, so YELLOW also conflicts.
7. **OFFLINE semantics.** The adapter reports OFFLINE immediately, as when a connection is refused. A controller that is silent instead is covered by the ACK timeout.
8. **Junction geometry.** Every junction is assumed to be a 4-way crossing with two non-conflicting groups. T-junctions or protected turns would need configurable signal groups.
9. **Single backend instance.** The mailbox serialises per process. The optimistic lock stops a second instance from corrupting data, but routing a junction to one owner instance (or using a Postgres advisory lock per junction) would be needed to scale out.
10. **Emergency end condition.** Emergency mode ends when the emergency vehicle's `VEHICLE_CLEARED` arrives. If that event is lost, an operator cannot override it. A maximum emergency duration plus an operator acknowledgement would be the next safeguard. *Question for the product owner: should there be one?*
11. **The `vehicleSeq` map grows without bound.** Fine for an assessment. In production, prune entries for vehicles cleared more than N minutes ago.
12. **Schema via `synchronize: true`.** Fine for an assessment. Production would use TypeORM migrations.

## 5. Implementation Status & Next Steps

**Completed**
- Framework-agnostic engine with all four hard invariants, emergency preemption, manual override with TTL, arbitration policies, fail-safe and recovery.
- 18 domain unit tests (clearance timings, illegal transitions, ACK gating, emergency, manual, NACK, timeout, late ACK, recovery, scheduler, starvation) plus a 2,000-event fuzz test.
- REST API with validation, idempotent telemetry, out-of-order handling, dynamic junctions, filterable immutable audit log, controller simulation, SSE stream and Swagger.
- PostgreSQL persistence with transactional snapshot + audit, optimistic locking and a DB-enforced append-only audit log. Crash recovery was tested with `kill -9`.
- End-to-end smoke script (`backend/scripts/smoke-test.sh`, 26 checks).
- Operator console: live intersection with desired vs actual lamps, queues, mode and controller status, live countdowns, telemetry, emergency, manual and controller controls, a one-click concurrent stress test, a filterable audit log, a junction switcher and a create form, loading states, disabled states during transitions, error toasts and an offline banner with automatic SSE reconnect.

**Partially implemented / not implemented**
- MQTT transport (bonus): not implemented. The `ControllerSimulatorService` interface is the seam where an MQTT or OPC-UA adapter would plug in.
- No HTTP-level integration tests in Jest. End-to-end coverage is the shell smoke test.
- No authentication or authorisation for operators. `operator_id` is trusted.

**Next steps**
1. Postgres advisory lock or leader election per junction for multi-instance deployment.
2. MQTT adapter for telemetry ingestion and controller commands.
3. Max emergency duration and operator acknowledgement (see assumption 10).
4. Operator authentication and role-based command permissions.
5. Configurable signal groups per junction (T-junctions, protected turns).
6. Jest + Supertest integration tests against a test database, and TypeORM migrations.

## 6. AI / Tool Usage

> **Edit this section so it accurately describes how you worked.** Evaluators expect an honest account and will likely ask about any part of the code.

- **Claude (Anthropic):** used to *[e.g. discuss the architecture, draft the domain engine and tests, scaffold the NestJS and React code, and draft this README]*. I reviewed, ran and *[describe what you changed or verified yourself]*.
- **Other tools:** NestJS, TypeORM, Swagger, Vite, Tailwind.
