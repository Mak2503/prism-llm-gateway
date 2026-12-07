# Prism Capstone Milestones

Prism is a unified API gateway for large language models. It selects a model based on the prompt, requested capabilities, and routing policy, then normalizes the provider response. The initial release uses provider-agnostic adapters backed by OpenRouter. It uses a semantic cache to reuse routing decisions and supports both complete and streamed responses. [Prism One Page Doc](../Prism%20-%20One%20Page%20Doc.pdf)

Native provider integrations, semantic response caching, and adaptive routing based on observed model performance remain future enhancements. Short-lived storage of an operation’s exact result and stream events supports its retries and reconnects. Prism executes each new logical generation even when its routing decision comes from the semantic cache.

Deliver a working capstone demo with a generation API and a web dashboard for the invited evaluation cohort. Use synthetic prompts. Build authentication and routing alongside request durability, then use the durable operation contract for streaming. Verify each milestone against the capstone workload. Keep scale-out options in the architecture for a future deployment.

## M0 Scope and architecture

- [x] Define the versioned generation API, operation status and cancellation, stream events, error schema, usage reporting, and client retry contract. Specify supported prompt and configuration fields, required capabilities, and behavior for unsupported features. Normalize content, model identity, finish reason, token usage, and whether usage was estimated. Publish OpenAPI, event schemas, and examples for complete, streamed, retried, and canceled requests. [V1 contract](technical-architecture.md#v1-generation-contract) · [Schemas and examples](technical-architecture.md#openapi-and-event-schemas)
- [x] Define tenants, users, service accounts, API keys, routing policies, model registry entries, operations, attempts, usage reservations, and stream events. Document each owner, identifier, storage location, retention policy, and required consistency. [Data model](technical-architecture.md#data-ownership-retention-and-consistency)
- [x] Document the request path. Authenticate and validate, resolve the idempotency key, enforce admission and reserve budget for new work, durably accept the operation, select a route, execute through an adapter, persist the outcome, and deliver the result. Status, result, and stream endpoints use the same ownership checks. [Request path and state machine](technical-architecture.md#request-path-and-state-machine)
- [x] Define the capstone environment, data-handling rules, supported features and candidate models, resource limits, fault scope, and recovery targets. The demo uses local fixtures or a single-region hosted environment with synthetic prompts. Live OpenRouter calls depend on the account and budget preflight in M8. [Capstone architecture decisions](technical-architecture.md#architecture-and-capstone-decisions)

**Exit gate.** The API, data model, request state machine, failure contracts, and architecture decisions cover all five metrics in the brief and define when Prism considers a request accepted.

## M1 Authentication and per-user admission

- [ ] Issue scoped API keys with tenant and user or service-account identity. Show the secret at creation, store a verifier, support overlapping rotation and revocation, and audit key lifecycle events. Reject newly authorized actions once revocation commits. Use centrally managed identity and MFA for privileged operators. Derive identity from verified credentials on every operation and control-plane request.
- [ ] Authorize generation, status, cancellation, stream replay, usage queries, and administrative actions by permission and resource owner. Apply tenant boundaries in data queries, cache namespaces, and background jobs. Return the same lookup error for inaccessible and nonexistent operation IDs. Define how revocation affects active generation and streams, with a bounded revalidation interval or forced disconnect.
- [ ] Enforce per-user request rate, burst, concurrent generations, and token or spend limits using the stable tenant and principal IDs. All keys for one principal share its allowance. Add separate tenant, provider, model, and global safeguards to protect shared capacity. Apply independent limits to polling, reconnects, and cancellation so retries can recover under inference quota.
- [ ] Use atomic admission and reservations. Reserve a bounded estimate before dispatch and reconcile actual usage once per attempt and operation, including cancellations, fallback, and missing provider usage. Release concurrency on terminal state and recover abandoned reservations through reconciliation. Cap input tokens, output tokens, runtime, and attempts independently.
- [ ] Apply distributed admission across replicas. Use the same PostgreSQL authority across gateway instances. Shed load when safe allowance runs out. Return `429`, a machine-readable limit reason, and `Retry-After` when the reset can be calculated. Apply separate edge limits for unauthenticated traffic. [RFC 9110 Retry-After](https://www.rfc-editor.org/rfc/rfc9110.html#section-10.2.3)

**Exit gate.** With tenant capacity still available, one user exhausting their limit leaves another user's allowance available. Multiple keys, replicas, reconnects, and parallel requests preserve the documented limits, and revoked credentials lose access to protected results.

The local gateway now exercises scoped API keys, overlapping rotation and revocation, shared PostgreSQL admission, and per-principal usage with one deterministic model. Docker Compose runs PostgreSQL, applies migrations with a dedicated database role, and starts the API and fixture worker as separate services. The integration test covers duplicate submissions across replicas, quota isolation, revocation, cancellation, and settlement. Hosted operator sign-in with MFA and edge limits still need implementation. Live provider usage and reconnect coverage depend on M2 and M4. [Local setup and verification](prism/README.md)

## M2 Model registry, routing, and provider adapters

- [ ] Implement an adapter interface for capabilities, request translation, normal and streaming responses, cancellation where supported, usage, and error classification. Validate user inputs and sanitize provider errors. Implement OpenRouter-backed adapters and exercise multiple configured model choices. Track the shared OpenRouter dependency in health and fallback decisions.
- [ ] Version the model registry and routing policy. Record stable model IDs, provider and region, capabilities, context window, output limits, pricing and currency, health, and availability. Support controlled updates and rollback. Account for message framing and output allowance when checking context limits.
- [ ] Embed eligible prompts and look up routing decisions by vector similarity within the permitted tenant, user, or policy scope. Store the routing decision, versions, expiry, and embedding only where policy permits. Keep prompt text out of routing cache entries. Check similarity and current capabilities, context, policy, residency, spend, and provider health before reusing a decision. Version entries by embedding model, registry and policy as needed, and invalidate or bypass stale or incompatible entries.
- [ ] On a miss or low-confidence match, invoke a bounded lightweight classifier for task type, complexity, and capabilities. Validate its structured output. Apply a configurable policy to rank compatible models for quality, latency, and cost. Use deterministic routing or a permitted default when embedding or classification fails or its budget expires. Return a clear capability error when no compliant model is available.
- [ ] Prevent cache stampedes with bounded concurrency and coalescing of eligible identical routing lookups. Limit embedding and classifier spend, record cache bypass reasons, and roll out threshold and policy changes against a labeled benchmark.

**Exit gate.** The same API runs across the configured adapters. Tests cover hits, misses, near-threshold matches, stale entries, classifier outage, explicit model selection, and incompatible routes. Benchmark data compares cached and uncached routing for quality, latency, and cost.

## M3 Durable requests, idempotency, and retries

| Store | Purpose and lifetime |
| --- | --- |
| Client retry queue | Keep the original payload, idempotency key, owner, and deadline before first send. Use memory or protected local persistence according to client and tenant policy. Purge on success, expiry, sign-out, or account switch as applicable. Keep credentials out of stored payloads. |
| Durable operation store | Keep the scoped key, canonical request fingerprint, encrypted request snapshot, status, attempts, and exact terminal result or result reference. Persist before acknowledging acceptance. Protect it with the same authorization, deletion, and retention rules as prompts and outputs. |
| Stream replay store | Retain ordered events by operation ID for the reconnect window. Keep this store isolated by ownership and enforce size and age bounds. |
| Semantic routing cache | Retain eligible model-selection decisions through their configured TTL or until a relevant version or eligibility change. |

- [ ] Require a high-entropy client-generated `Idempotency-Key` on generation submissions. Scope it by tenant, stable principal, and API operation. Canonicalize the request including model and generation options while preserving prompt content. Persist initially resolved options so configuration changes leave retry behavior stable.
- [ ] Atomically claim the key and write the operation record plus an outbox entry for worker dispatch. Make admission and usage reservations transactional or use a recoverable reservation protocol that prevents dispatch without a valid reservation. Document the behavior for a rejected or interrupted submission before acceptance.
- [ ] Return the same operation ID and current status or exact retained result for the same key and fingerprint. Use `202` and an operation URL for an accepted request whose result is still pending. Return `409` when the same scoped key arrives with a different fingerprint. Ensure concurrent duplicates across gateway instances produce one accepted operation and one inference admission. Retain minimal tombstones after payload or result expiry so late replays during the deduplication window receive `410` when the original result is gone.
- [ ] Make workers safe under at-least-once delivery. Use versioned state transitions and fenced leases, persist attempt intent before dispatch, and deduplicate usage and final writes. Recover lost acknowledgments, expired leases, duplicate messages, delayed workers, and partial writes through reconciliation. Record provider request IDs where available.
- [ ] Retry transient transport errors, timeouts, selected `5xx` responses, and eligible `429` responses with bounded exponential backoff and jitter. Honor `Retry-After` within the operation deadline. Give client recovery and provider attempts separate budgets, controlled by the operation state, so retries across layers cannot multiply indefinitely. Surface permanent validation, permission, capability, and budget errors without automatic retry. Client authentication refresh can repeat the request under the original key and identity. [RFC 9110 Idempotent Methods](https://www.rfc-editor.org/rfc/rfc9110.html#section-9.2.2)
- [ ] After a client disconnect or ambiguous gateway error, look up the operation if its ID is known or resubmit with the original key and payload. Retrieve the existing result, resume the stream, or keep polling while work is active. Protect request recovery across client restart where local persistence is enabled. With a known terminal failure or expired operation, require explicit user intent and a new key to start another paid generation.
- [ ] Retry or change providers after a confirmed failure before output was committed, subject to the remaining deadline, spend allowance, and policy. If upstream acceptance is uncertain, recover using provider idempotency or status lookup where available. Otherwise record an indeterminate outcome, reconcile possible charges, and surface the status without automatically starting another potentially billable attempt. Provider idempotency support determines the external guarantee.
- [ ] Start with a proposed 24-hour client retry window from first send, 24-hour exact-result retention from termination, one-hour stream replay from termination, and seven-day deduplication from acceptance. Keep active-operation state through its deadline and reconciliation. Publish server-enforced expiry and how tenant policy or deletion shortens recovery. Define how deletion prevents resurrection through retries or backup restores.

**Exit gate.** An accepted request survives a lost HTTP response and a worker restart. Parallel replays return one operation, one admitted generation, and one settled usage ledger without extra provider work from duplicates. Tests verify this around enqueue, dispatch, persist, and response boundaries, including a provider acceptance timeout with no status API.

## M4 Response streaming and cancellation

- [ ] Provide authenticated Server-Sent Events (SSE) per operation with ordered event IDs, normalized deltas, terminal status and usage, and structured error events after headers have been sent. Send credentials in authorization headers and support a header-capable streaming client. Use heartbeat and idle timeouts, UTF-8-safe framing, bounded buffering, and disabled proxy buffering on the streaming path. Bound concurrent connections and stream duration. [WHATWG Server-Sent Events](https://html.spec.whatwg.org/multipage/server-sent-events.html)
- [ ] Resume by event ID using `Last-Event-ID` or an equivalent API cursor. Persist replayable events before delivery, deduplicate by event ID, and handle the handoff from replay to live delivery without gaps. On cursor expiry, return a documented status and expose the exact retained final result when eligible. Keep generation within its deadline or the documented reconnect grace period when the client disconnects.
- [ ] Apply output guardrails before each permitted chunk or moderation window is released. Bound moderation buffering and stop delivery on policy failure. Once any content is committed to the stream, preserve that operation’s partial output and terminate with a structured error if execution fails. Suppress automatic model restarts and fallback after that point.
- [ ] Make cancellation idempotent. Define the winner of completion and cancellation with an atomic terminal transition. Forward cancellation upstream when supported, stop local delivery, and reconcile usage that accrued before the provider stopped. Give slow readers bounded buffers and a clear reconnect path.
- [ ] Tie the terminal event to the durable outcome. Make commit and publication atomic or recoverable so a worker crash cannot leave a completed operation with a permanently open stream or make a replay disagree with the status endpoint.

**Exit gate.** Stream and complete responses agree on normalized content and usage for a deterministic provider fixture. Reconnects, double cancellation, slow readers, cursor expiry, revocation during streaming, moderation blocks, and provider interruption have predictable outcomes through the capstone API endpoint.

## M5 Guardrails, security, and data lifecycle

- [ ] Validate JSON, schema, content type, configuration ranges, payload size, input and output tokens, and model limits before dispatch. Apply tenant-configured content and sensitive-data policies to input and output. Treat all user input and provider output as untrusted. Use structured classifier output so prompt instructions cannot grant capabilities or override policy.
- [ ] Threat-model cross-tenant and cross-user access, credential theft, replay and spending abuse, cache poisoning, prompt injection, sensitive data leakage, and unsafe outbound requests. Route only to approved provider endpoints. Bound decompression, parsing, and queue sizes. Verify that malformed input cannot trigger background work or an upstream charge.
- [ ] Use TLS, encryption at rest, least-privilege service identities, managed secrets with rotation, and audited administrative changes. Exclude credentials, raw prompts, model output, and embeddings from default logs and traces. Treat embeddings as sensitive data even when stored without the original text.
- [ ] Set provider restrictions and retention by tenant and region. Cover operation snapshots, exact results, stream events, embeddings, usage records, exports, and backups. Implement expiry and deletion propagation with restore-time enforcement of deletion records. Document which metadata is retained for audit and billing.
- [ ] Run security review and dependency, secret, and configuration scans in CI. Define incident escalation and a path to revoke credentials, disable a provider or model, pause tenant traffic, or turn off semantic caching.

**Exit gate.** Security tests exercise tenant isolation through every endpoint and store, and privacy tests verify retention and deletion in normal operation and after restore. Resolve material findings before the hosted demo or keep the affected features disabled.

## M6 Scale, consistency, and failure recovery

Use one writable PostgreSQL database. It owns idempotency, authorization, execution state, and hard limits across gateway and worker instances. A database outage pauses affected admissions, state changes, and result reads. Advisory routing metadata can be bypassed when a compatible route remains available.

- [ ] Keep gateway state in PostgreSQL so additional gateway and worker instances share the same quotas and operation state. Bound worker concurrency, queue depth, retry attempts, and SSE connections.
- [ ] Recover missed dispatches and duplicate deliveries through the outbox and fenced worker leases. Exercise gateway and worker restarts, queue interruption, database unavailability, and a full OpenRouter outage with deterministic fixtures.
- [ ] Export and restore the database, reapply deletion records, then reconcile outbox work and usage before resuming dispatch. Measure recovery against the capstone targets in M7.

**Exit gate.** An accepted operation is recoverable after a gateway or worker restart or a temporary queue outage. Database unavailability returns a retryable error. An isolated restore demonstrates the measured recovery time and data-loss window using a test backup.

## M7 Capacity targets, observability, and operations

| Measure | Capstone sizing assumption |
| --- | --- |
| Evaluators and submissions | Up to ten invited principals, five generations per principal per day, and one active generation per principal. Cap the hosted cohort at 50 accepted generations per day. |
| Streams and retries | Up to ten concurrent SSE connections and at most two upstream generation attempts per operation. A retry or fallback shares that attempt limit and the original spend reservation. |
| Provider and storage capacity | Measure database statements, event storage, queue operations, and inference usage per request. Use deterministic fixtures for load tests. Set a hard live-inference budget from the verified OpenRouter account allowance. |
| Latency, quality, and cost | Record routing latency for hits and misses, time to first streamed content, success and fallback rates, routing accuracy, and estimated cost on the same labeled fixture set. Report measured values alongside model and prompt profile. |
| Recovery | For a hosted demo, target recovery within four hours from the latest daily encrypted export, with up to 24 hours of data loss if exports ran as scheduled. Preserve acknowledged operations across transient gateway, worker, and queue interruptions while PostgreSQL remains intact. |

- [ ] Record structured logs with request, operation, and attempt IDs. Track queue age, quota rejections, reconnects, token usage, spend, and the five brief metrics. Distinguish gateway failures from provider failures.
- [ ] Build the read-only Prism dashboard for invited users and tenant administrators. Show request, token, and spend trends, quota usage and reset times, recent operations and their outcomes, available models and provider health, and routing performance. Let users filter usage by date range and model and inspect an operation’s retries, fallbacks, and usage. Give users their own data and administrators authorized tenant totals, per-principal breakdowns, and summaries of routing policy and API key status. [Dashboard architecture](technical-architecture.md#prism-dashboard)
- [ ] Connect the dashboard to the usage ledger, admission counters, and operation metadata. Show remaining headroom, active reservations, and recent limit rejections with retry guidance when available. Label estimated or pending usage and show when data was refreshed. Handle empty, stale, and unavailable data. Keep prompts, model output, and secrets out of dashboard responses.
- [ ] Document repeatable setup, deploy, reset, and restore steps for the demo. Keep credentials in managed secrets and document how to disable live inference if budget or provider limits are reached.

**Exit gate.** Report throughput, latency, stream count, quota behavior, and resource usage for the capstone workload. Demonstrate budget controls, record which resource had the least headroom, and verify that the dashboard agrees with the ledger and the active limits before and after quota exhaustion and usage reconciliation. Verify principal and tenant isolation. [Dashboard architecture](technical-architecture.md#prism-dashboard) · [Future scaling path](technical-architecture.md#future-scaling-path)

## M8 Verification and capstone demo

| Test suite | Required coverage |
| --- | --- |
| Unit | Request validation, capability filtering, cache thresholds and invalidation, routing policy, canonical fingerprints, idempotency transitions, rate-limit refill and reservations, retry deadlines and jitter, cancellation races, stream parsing, and error mapping. |
| Integration and contract | Exercise the selected database, queue, limiter, and vector store in the demo environment or its local equivalent. Check atomic claims and outbox replay, API and adapter contracts, policy changes, duplicate delivery, quota races, stream resume and replay, and migration compatibility. For a live demo, exercise controlled OpenRouter smoke calls under a fixed budget. |
| End to end | Issue and rotate credentials, exercise the full routing path with cache misses and hits, verify complete and streamed responses, then disconnect, restart the client, retry, resume, and cancel as a real client would. Check per-user isolation, moderation and provider fallback behavior, usage reconciliation, and documented API errors. Sign in to the dashboard as a user and as a tenant administrator. Check that an idempotent replay appears as one operation, billable attempts are reflected in usage, and a `429` appears with its reason and reset time when known. |
| Load and performance | With deterministic fixtures, run ten simultaneous streams, mix API polling, reconnects, and dashboard refreshes, and exceed a configured admission limit to verify controlled rejection. Record throughput, tail latency, and resource usage. |
| Resilience and recovery | Interrupt the gateway, worker, queue, or database, then exercise cache and classifier outages and provider timeouts before and after output. Verify recovery of retained operations, no duplicate dispatch from client replay, and accurate usage reconciliation. Time an isolated backup restore. |
| Security and privacy | Exercise authorization, credential revocation, tenant isolation in lookup and replay, prompt injection with synthetic fixtures, data redaction, oversized inputs, and retention and deletion. Verify provider allowlists and role-based access to operator tools. Verify dashboard filters, totals, and operation details enforce user and tenant boundaries and omit protected content. |

### Edge cases with explicit outcomes

| Scenario | Expected behavior |
| --- | --- |
| Invalid, oversized, unsupported, or too costly request | Return a specific validation, capability, or quota error before dispatch. |
| No routing match, stale entry, or classifier outage | Reclassify or choose an eligible rule-based route. Report a capability or availability error when no allowed route remains. |
| Same key with a changed payload | Return `409` without running the changed request. |
| Network failure before acknowledgment or server stops after persistence | Recover with the original key and retrieve the operation or result. |
| Provider rate limit or outage before output | Back off or switch to a compatible route when retry rules permit. Reconcile ambiguous provider acceptance separately. |
| Provider or server fails midstream | Resume from the last seen event if the operation can continue. Otherwise deliver the recorded partial output and terminal error. |
| Replay retention has passed | Return an explicit replay-expired outcome and the current status or final result if retained. |
| Cancellation races completion | Return the committed terminal state and settle usage once. |
| Quota or authorization authority is unreachable | Pause affected admissions and return the documented retryable error. |
| Queue fills or provider capacity drops | Apply admission control and bounded retry guidance. Preserve fairness and protect accepted work. |

### Demo checklist

- [ ] Run unit, contract, integration, and critical end-to-end tests in CI. Keep repeatable demo, load, recovery, and security results with the capstone submission.
- [ ] For a hosted demo with live inference, confirm OpenRouter model access, quotas, and the spend ceiling on the dedicated key before enabling it. Keep deterministic fixtures available for the demo.
- [ ] Rehearse complete and streamed generations, routing cache hits and misses, retries, cancellation, quota enforcement, and a recoverable worker interruption with the invited cohort or locally.
- [ ] Walk through the dashboard with deterministic fixtures. Show a generation in recent activity, a quota rejection with the affected limit and next retry time when known, and a usage estimate updated by reconciliation.
