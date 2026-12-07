#!/usr/bin/env bash
# End-to-end smoke test against a running API. Usage: ./scripts/smoke-test.sh [base_url]
set -u
API=${1:-http://localhost:3000/api}
J=junction-a
PASS=0; FAIL=0
now() { date -u +%Y-%m-%dT%H:%M:%S.000Z; }
check() { if [ "$2" = "$3" ]; then echo "  PASS  $1"; PASS=$((PASS+1)); else echo "  FAIL  $1 (expected '$3', got '$2')"; FAIL=$((FAIL+1)); fi; }
post() { curl -s -o /tmp/resp.json -w '%{http_code}' -X POST "$API$1" -H 'Content-Type: application/json' -d "$2"; }
field() { node -e "const o=JSON.parse(require('fs').readFileSync('/tmp/resp.json'));console.log($1)"; }
state() { curl -s "$API/junctions/$J" > /tmp/resp.json; field "$1"; }
evt() { echo "{\"event_id\":\"$1\",\"junction_id\":\"$J\",\"event_type\":\"$2\",\"vehicle_id\":\"$3\",\"vehicle_type\":\"$4\",\"direction\":\"$5\",\"sequence_no\":$6,\"timestamp\":\"$(now)\"}"; }
R=$RANDOM

echo "1. Telemetry validation and idempotency"
check "malformed payload -> 400" "$(post /telemetry/events '{"event_id":"x","vehicle_type":"BUS"}')" 400
check "unknown field -> 400" "$(post /telemetry/events "$(evt e$R-0 VEHICLE_ARRIVED t$R TRUCK NORTH 1 | sed 's/}$/,"hack":1}/')")" 400
check "valid arrival -> 202" "$(post /telemetry/events "$(evt e$R-1 VEHICLE_ARRIVED t$R TRUCK EAST 1)")" 202
check "status APPLIED" "$(field o.status)" APPLIED
post /telemetry/events "$(evt e$R-1 VEHICLE_ARRIVED t$R TRUCK EAST 1)" >/dev/null
check "same event_id -> DUPLICATE" "$(field o.status)" DUPLICATE
check "EAST queue is 1 (not 2)" "$(state 'o.queues.EAST.count')" 1
post /telemetry/events "$(evt e$R-2 VEHICLE_CLEARED f$R FORKLIFT WEST 2)" >/dev/null
check "CLEARED before ARRIVED -> IGNORED" "$(field o.status)" IGNORED
post /telemetry/events "$(evt e$R-3 VEHICLE_ARRIVED f$R FORKLIFT WEST 1)" >/dev/null
check "late ARRIVED (older seq) -> STALE" "$(field o.status)" STALE
check "WEST queue never negative" "$(state 'o.queues.WEST.count')" 0

echo "2. Concurrency: 20 events fired in parallel"
for i in $(seq 1 20); do post /telemetry/events "$(evt c$R-$i VEHICLE_ARRIVED c$R-v$i FORKLIFT SOUTH 1)" >/dev/null & done
for i in $(seq 1 5); do post /telemetry/events "$(evt c$R-1 VEHICLE_ARRIVED c$R-v1 FORKLIFT SOUTH 1)" >/dev/null & done
wait
check "exactly 20 vehicles queued on SOUTH" "$(state 'o.queues.SOUTH.count')" 20

echo "3. Operator commands"
check "manual green without direction -> 400" "$(post /junctions/$J/commands '{"type":"MANUAL_GREEN_REQUEST","operator_id":"op"}')" 400
check "manual green EAST -> 202" "$(post /junctions/$J/commands '{"type":"MANUAL_GREEN_REQUEST","direction":"EAST","operator_id":"alice","ttl_seconds":60}')" 202
check "mode MANUAL" "$(state o.mode)" MANUAL

echo "4. Emergency preemption"
post /telemetry/events "$(evt em$R VEHICLE_ARRIVED amb$R EMERGENCY NORTH 1)" >/dev/null
check "mode EMERGENCY" "$(state o.mode)" EMERGENCY
check "manual cancelled" "$(state o.manual)" null
check "manual during emergency -> 409" "$(post /junctions/$J/commands '{"type":"MANUAL_GREEN_REQUEST","direction":"EAST","operator_id":"bob"}')" 409
sleep 8
check "NS green for the emergency" "$(state 'o.phase+":"+o.active_group')" GREEN:NS
post /telemetry/events "$(evt em$R-c VEHICLE_CLEARED amb$R EMERGENCY NORTH 2)" >/dev/null
check "back to AUTOMATIC" "$(state o.mode)" AUTOMATIC

echo "5. Controller NACK -> DEGRADED -> recovery"
post /controller/simulation "{\"junction_id\":\"$J\",\"behavior\":\"NACK\"}" >/dev/null
post /junctions/$J/commands '{"type":"MANUAL_GREEN_REQUEST","direction":"EAST","operator_id":"alice"}' >/dev/null
sleep 1
check "mode DEGRADED" "$(state o.mode)" DEGRADED
check "desired all red" "$(state 'Object.values(o.desired_signals).every(c=>c==="RED")')" true
post /controller/simulation "{\"junction_id\":\"$J\",\"behavior\":\"AUTO_ACK\"}" >/dev/null
post /junctions/$J/commands '{"type":"RETURN_TO_AUTOMATIC","operator_id":"alice"}' >/dev/null
sleep 1
check "recovered to AUTOMATIC" "$(state o.mode)" AUTOMATIC

echo "6. Audit log"
curl -s "$API/junctions/$J/history?event_type=FAIL_SAFE_ENGAGED&limit=5" > /tmp/resp.json
check "history filter returns FAIL_SAFE_ENGAGED" "$(field 'o.items[0].event_type')" FAIL_SAFE_ENGAGED
check "history bad mode -> 400" "$(curl -s -o /dev/null -w '%{http_code}' "$API/junctions/$J/history?mode=PARTY")" 400

echo "7. Dynamic junctions"
NJ="junction-$R"
check "create $NJ -> 201" "$(post /junctions "{\"id\":\"$NJ\",\"name\":\"Junction $R\",\"min_green_seconds\":8}")" 201
check "duplicate id -> 409" "$(post /junctions "{\"id\":\"$NJ\",\"name\":\"dup\"}")" 409
check "unknown junction -> 404" "$(curl -s -o /dev/null -w '%{http_code}' "$API/junctions/nope")" 404

echo
echo "Result: $PASS passed, $FAIL failed"
[ "$FAIL" = 0 ]
