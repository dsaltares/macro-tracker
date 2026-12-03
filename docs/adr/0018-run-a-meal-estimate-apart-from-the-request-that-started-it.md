# 0018 — Run a meal estimate apart from the request that started it

- **Status:** Accepted
- **Date:** 2026-12-03
- **Related:** [ADR 0001](0001-one-container-sqlite-on-a-volume.md), [ADR 0016](0016-estimate-meals-with-an-agent-over-the-users-own-search.md)

## Context

A meal estimate takes from a few seconds to well over a minute (ADR 0016), and `POST
/api/meal-estimate` streamed it over the request that sent the photos. A phone is the app's
device, and someone who waits a minute switches app. On Android Chrome a tab in the background is
frozen and its connections are dropped: the browser saw an error and showed *The photos could not
be sent*, and the server, seeing the stream cancelled, aborted the model. The photos had been sent,
the estimate was half done, and both were thrown away.

## Decision

The estimate is a **run** that outlives the request. `mealEstimateRuns()`
(`lib/meal-estimate/runs.ts`) keeps each run in the server process: its owner, the lines it has
streamed so far and its answer, kept 15 minutes after it finishes. `POST /api/meal-estimate`
starts one and streams `{ run }` first, then the run's lines; a dropped connection stops only
that stream. `GET /api/meal-estimate/<run>?after=<n>` streams the same run again for its owner,
from the line after the first `n`, so the browser picks up where it was.

`requestMealEstimate` follows the run again when its connection fails, ends without an answer or
says nothing for 25 seconds, once the page is visible, and gives up after five tries in a row
that bring nothing.

## Alternatives considered

- **Keep the stream and ask for a wake lock or a service worker.** Neither keeps a background
  tab's connection alive on Android, and the app has no service worker (ADR 0014).
- **Store runs in SQLite.** Survives a restart, at the cost of a table and a writer for something
  that lives a minute; a run lost to a deploy is a *Try again*.
- **Poll a job endpoint instead of streaming.** Loses the live progress the estimate shows, and
  the stream already has to exist for the proxy's 100 s timeout.

## Consequences

- Leaving the app mid-estimate costs nothing: coming back shows the progress and the draft.
- A run the browser never comes back to still finishes and is billed; nothing cancels one.
- Runs are memory in one process (ADR 0001). A restart loses the ones in flight, answered as
  `404` `RUN_NOT_FOUND`, and a second instance would need them in shared storage.

## Revisit trigger

The app runs as more than one process or instance, or estimates abandoned before they finish show
up as a noticeable share of `llm_calls` cost.
