#!/usr/bin/env bash
# ============================================================================
# Monitor watchdog — re-arms the chained bot-monitor run when the chain breaks.
#
# WHY THIS EXISTS
#   The monitor keeps itself alive by dispatching the next run at the end of
#   every window. That chain has a single point of failure: if the dispatched
#   run never STARTS (GitHub Actions `startup_failure` — observed on
#   2026-12-07 19:18Z during an Actions disruption), no job exists, so no
#   failure notification fires and nothing re-arms the chain. The `*/15` cron
#   is not a fallback: on this repo only 1 of the last 10 runs came from
#   `schedule` (the chained dispatch always occupies the pending slot).
#
# WHAT IT DOES
#   Runs on its own schedule in its own concurrency group. It looks at the
#   newest bot-monitor run:
#     - in_progress          -> the monitor is alive, do nothing
#     - queued-ish, fresh or with jobs -> the monitor is alive, do nothing
#     - queued-ish, no jobs, old, and no other run in progress
#                            -> stuck: cancel the dead run and dispatch a new one
#     - completed and fresh  -> the chain is about to continue, do nothing
#     - completed and stale  -> dispatch a new run
#     - no run at all        -> dispatch a run
#
# ENV
#   GH_PAT         required: GITHUB_TOKEN can never trigger workflow_dispatch
#   REPO           owner/repo (defaults to GITHUB_REPOSITORY)
#   WORKFLOW       workflow file name (default: bot-monitor.yml)
#   STALE_MINUTES  age after which a completed run means "the chain is dead"
#   STUCK_QUEUED_MINUTES  age after which a queued run with no job (and no
#                  other run in progress) is considered stuck (default: 15)
#   DRY_RUN        1 = only report the decision
#   VERIFY_SLEEP_SECONDS  pause before checking the dispatched run (default 10)
#   RUN_ID         optional: inspect this run instead of the newest one
#   GITHUB_API_URL optional: API base (default https://api.github.com)
# ============================================================================
set -euo pipefail

REPO="${REPO:-${GITHUB_REPOSITORY:-}}"
WORKFLOW="${WORKFLOW:-bot-monitor.yml}"
STALE_MINUTES="${STALE_MINUTES:-10}"
STUCK_QUEUED_MINUTES="${STUCK_QUEUED_MINUTES:-15}"
DRY_RUN="${DRY_RUN:-0}"
VERIFY_SLEEP_SECONDS="${VERIFY_SLEEP_SECONDS:-10}"
RUN_ID="${RUN_ID:-}"
API="${GITHUB_API_URL:-https://api.github.com}"

if [ -z "$REPO" ]; then
  echo "::error::REPO is not set"
  exit 1
fi

if [ -z "${GH_PAT:-}" ]; then
  echo "::error::GH_PAT is not set — GITHUB_TOKEN can never trigger workflow_dispatch, so the watchdog cannot re-arm the monitor."
  exit 1
fi

if ! command -v jq >/dev/null 2>&1; then
  echo "::error::jq is required"
  exit 1
fi

if ! [[ "$STALE_MINUTES" =~ ^[0-9]+$ ]]; then
  echo "::error::STALE_MINUTES must be a non-negative integer (got '${STALE_MINUTES}')"
  exit 1
fi

if ! [[ "$STUCK_QUEUED_MINUTES" =~ ^[0-9]+$ ]]; then
  echo "::error::STUCK_QUEUED_MINUTES must be a non-negative integer (got '${STUCK_QUEUED_MINUTES}')"
  exit 1
fi

auth=(-H "Authorization: token ${GH_PAT}" -H "Accept: application/vnd.github+json")

# ---------------------------------------------------------------- read state
if [ -n "$RUN_ID" ]; then
  run_url="${API}/repos/${REPO}/actions/runs/${RUN_ID}"
else
  # A few recent runs are fetched so a queued run waiting behind another
  # in-progress run is not mistaken for a stuck run.
  run_url="${API}/repos/${REPO}/actions/workflows/${WORKFLOW}/runs?per_page=10"
fi

if ! payload=$(curl -sfS "${auth[@]}" "$run_url"); then
  echo "::error::could not read the last run of ${WORKFLOW} from the GitHub API"
  exit 1
fi

if [ -n "$RUN_ID" ]; then
  prefix=""
  runs_payload=""
else
  prefix=".workflow_runs[0]"
  runs_payload="$payload"
fi

status=$(printf '%s' "$payload" | jq -r "${prefix}.status")
conclusion=$(printf '%s' "$payload" | jq -r "${prefix}.conclusion")
created=$(printf '%s' "$payload" | jq -r "${prefix}.created_at")
updated=$(printf '%s' "$payload" | jq -r "${prefix}.updated_at")
latest_id=$(printf '%s' "$payload" | jq -r "${prefix}.id")

if [ "$status" = "null" ] || [ -z "$status" ]; then status="none"; fi
if [ "$conclusion" = "null" ] || [ -z "$conclusion" ]; then conclusion="-"; fi
if [ "$created" = "null" ]; then created=""; fi
if [ "$updated" = "null" ]; then updated=""; fi
if [ "$latest_id" = "null" ] || [ -z "$latest_id" ]; then latest_id="-"; fi
finished="${updated:-$created}"

echo "last run: id=${latest_id} status=${status} conclusion=${conclusion} finished=${finished:-none}"

# ---------------------------------------------------------------- decide
stuck_queued=0
case "$status" in
  in_progress)
    echo "monitor is alive (${status}) — nothing to do"
    exit 0
    ;;
  queued|requested|waiting|pending)
    # A run stuck in the queue never gets a job: GitHub Actions accepted the
    # dispatch (observed 2026-12-20, stuck for 50+ min with no jobs) but no
    # runner ever picked it up. Detect that only when ALL of these hold:
    #   - the run has no jobs at all
    #   - it has been queued for STUCK_QUEUED_MINUTES
    #   - no other run of the workflow is in progress (it may just be waiting
    #     behind an active monitor window)
    # If the jobs API cannot be read, leave the run alone rather than risk
    # cancelling a healthy monitor.
    if ! jobs_payload=$(curl -sfS "${auth[@]}" \
      "${API}/repos/${REPO}/actions/runs/${latest_id}/jobs?per_page=1"); then
      echo "::warning::could not read jobs for queued run ${latest_id} — leaving it alone"
      exit 0
    fi
    job_count=$(printf '%s' "$jobs_payload" | jq -r '(.total_count // ((.jobs // []) | length))')
    if ! [[ "$job_count" =~ ^[0-9]+$ ]]; then
      echo "::warning::unexpected jobs payload for queued run ${latest_id} — leaving it alone"
      exit 0
    fi
    if [ "$job_count" -gt 0 ]; then
      echo "monitor is alive (${status}, ${job_count} job(s)) — nothing to do"
      exit 0
    fi

    if [ -z "$runs_payload" ]; then
      if ! runs_payload=$(curl -sfS "${auth[@]}" \
        "${API}/repos/${REPO}/actions/workflows/${WORKFLOW}/runs?per_page=10"); then
        echo "::warning::could not list runs while inspecting queued run ${latest_id} — leaving it alone"
        exit 0
      fi
    fi
    if printf '%s' "$runs_payload" | jq -e --arg id "$latest_id" \
      '[.workflow_runs[]? | select((.id | tostring) != $id and .status == "in_progress")] | length > 0' >/dev/null; then
      echo "monitor is alive (another run is in_progress; queued run ${latest_id} is waiting for it) — nothing to do"
      exit 0
    fi

    queued_since="${created:-$updated}"
    if [ -z "$queued_since" ]; then
      echo "::error::queued run ${latest_id} has no created_at/updated_at timestamp"
      exit 1
    fi
    now_s=$(date -u +%s)
    if ! queued_s=$(date -u -d "$queued_since" +%s 2>/dev/null); then
      echo "::error::could not parse queued timestamp '${queued_since}'"
      exit 1
    fi
    queued_min=$(( (now_s - queued_s) / 60 ))
    if [ "$queued_min" -lt "$STUCK_QUEUED_MINUTES" ]; then
      echo "monitor is alive (${status}, no job yet, ${queued_min} min < ${STUCK_QUEUED_MINUTES} min) — nothing to do"
      exit 0
    fi
    echo "queued run ${latest_id} has no jobs after ${queued_min} min (stuck after ${STUCK_QUEUED_MINUTES} min) and no other run is in progress — re-arming"
    stuck_queued=1
    ;;
esac

if [ "$stuck_queued" = "0" ]; then
  if [ -z "$finished" ]; then
    echo "no previous run of ${WORKFLOW} found — arming the chain"
  else
    now_s=$(date -u +%s)
    if ! finished_s=$(date -u -d "$finished" +%s 2>/dev/null); then
      echo "::error::could not parse finished timestamp '${finished}'"
      exit 1
    fi
    age_min=$(( (now_s - finished_s) / 60 ))
    echo "last run finished ${age_min} min ago (stale after ${STALE_MINUTES} min)"
    if [ "$conclusion" = "success" ] && [ "$age_min" -lt "$STALE_MINUTES" ]; then
      echo "chain looks healthy — nothing to do"
      exit 0
    fi
    echo "chain is dead (${conclusion}, finished ${age_min} min ago) and nothing is running"
  fi
fi

# ---------------------------------------------------------------- act
if [ "$DRY_RUN" = "1" ]; then
  if [ "$stuck_queued" = "1" ]; then
    echo "DRY_RUN=1 — would cancel stuck queued run ${latest_id} and dispatch ${WORKFLOW} on main"
  else
    echo "DRY_RUN=1 — would dispatch ${WORKFLOW} on main"
  fi
  exit 0
fi

if [ "$stuck_queued" = "1" ]; then
  # Best-effort cancel so the stuck run cannot wake up later and overlap the
  # replacement. If the PAT lacks permission, still dispatch the new run.
  echo "cancelling stuck queued run ${latest_id}"
  if curl -sfS -X POST "${auth[@]}" \
    "${API}/repos/${REPO}/actions/runs/${latest_id}/cancel" >/dev/null; then
    echo "cancelled stuck queued run ${latest_id}"
  else
    echo "::warning::could not cancel stuck queued run ${latest_id} — dispatching a replacement anyway"
  fi
fi

echo "dispatching ${WORKFLOW} on main"
if ! curl -sfS -X POST "${auth[@]}" \
  "${API}/repos/${REPO}/actions/workflows/${WORKFLOW}/dispatches" \
  -d '{"ref":"main"}'; then
  echo "::error::dispatch of ${WORKFLOW} failed — the monitor stays down until the next watchdog tick"
  exit 1
fi
echo "dispatch accepted"

# ---------------------------------------------------------------- verify
# A dispatch that is accepted can still die as `startup_failure` (that is the
# exact outage this watchdog exists for). Give it a short window and report
# loudly if the new run failed to start; the next tick will try again.
for attempt in 1 2 3; do
  sleep "$VERIFY_SLEEP_SECONDS"
  if ! newest=$(curl -sfS "${auth[@]}" "${API}/repos/${REPO}/actions/workflows/${WORKFLOW}/runs?per_page=1"); then
    echo "::warning::could not verify the dispatched run (attempt ${attempt})"
    continue
  fi
  new_id=$(printf '%s' "$newest" | jq -r '.workflow_runs[0].id')
  new_status=$(printf '%s' "$newest" | jq -r '.workflow_runs[0].status')
  new_conclusion=$(printf '%s' "$newest" | jq -r '.workflow_runs[0].conclusion')
  if [ "$new_id" = "null" ] || [ -z "$new_id" ]; then new_id="-"; fi
  if [ "$new_status" = "null" ] || [ -z "$new_status" ]; then new_status="none"; fi
  if [ "$new_conclusion" = "null" ]; then new_conclusion="-"; fi
  if [ "$new_id" = "$latest_id" ]; then
    continue
  fi
  echo "new run: id=${new_id} status=${new_status} conclusion=${new_conclusion}"
  if [ "$new_status" = "completed" ] && [ "$new_conclusion" = "startup_failure" ]; then
    echo "::error::the dispatched run failed at startup — GitHub Actions refused to start it; the watchdog retries on its next tick"
    exit 1
  fi
  exit 0
done

echo "::warning::dispatch accepted but no new run appeared yet — the next watchdog tick re-checks"
