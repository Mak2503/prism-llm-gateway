# Prism Technical Architecture

Prism is a capstone demo for a small, invited evaluation cohort. It exposes one versioned API for text generation and a web dashboard for usage, limits, and operational visibility. It selects an eligible model using the prompt, requested capabilities, and tenant routing policy, then normalizes the response. The initial adapters use OpenRouter for generation. The semantic cache reuses model selections, and every new accepted operation still runs inference. Native provider integrations, semantic response caching, and adaptive routing remain future enhancements. [M0 scope and architecture](milestone.md#m0-scope-and-architecture) · [Prism One Page Doc](../Prism%20-%20One%20Page%20Doc.pdf)

## Architecture and capstone decisions

```mermaid
flowchart LR
    Client[Client or SDK] --> API[Cloudflare Worker API and SSE]
    User[Invited user or tenant administrator] --> UI[Prism web dashboard]
    UI --> Auth[Supabase Auth and GitHub OAuth]
    UI --> Reads[Dashboard read API]
    Reads --> Hyperdrive[Cloudflare Hyperdrive]
    API --> Hyperdrive
    API --> Queue[Cloudflare Queues]
    Queue --> Worker[Generation consumer]
    Queue --> DLQ[Dead-letter queue]
    Worker --> Hyperdrive
    Worker --> AI[Cloudflare Workers AI]
    Worker --> Router[OpenRouter adapters]
    Cron[Cloudflare Cron Trigger] --> Hyperdrive
    Cron --> Queue
    Hyperdrive --> DB[(Supabase PostgreSQL and pgvector)]
```

One TypeScript codebase supplies the API and SSE handler, queue consumer, and scheduled maintenance. PostgreSQL is the authority for ownership, admission, execution, metering, and event replay. Hyperdrive pools `pg` connections to the writer with query caching disabled. Runtime and migration roles are separate. The queue carries operation IDs and dispatch metadata. The transactional outbox and scheduled sweeps recover missed deliveries, expired leases, and pending reconciliation. Workers Secrets holds credentials and encryption keys. Structured telemetry excludes keys, prompt text, output, and embeddings. GitHub Actions, Wrangler, and the Supabase CLI cover CI, deployments, migrations, and encrypted backup and restore drills. [Hyperdrive query caching](https://developers.cloudflare.com/hyperdrive/concepts/query-caching/) · [Queues delivery guarantees](https://developers.cloudflare.com/queues/reference/delivery-guarantees/)

The local fixture environment uses Docker Compose for PostgreSQL, a one-shot migration service, the API, and a worker that polls the transactional outbox. The API and worker share the same runtime image and restricted database role. Migrations use a separate role. [Local Docker setup](prism/README.md)

| Decision | Capstone design |
| --- | --- |
| Deployment and fault scope | Run locally with fixtures or deploy one invitation-only stack on free-tier infrastructure. The hosted design uses one writable Supabase project, with Mumbai (`ap-south-1`) as the default for a South Asia evaluation cohort. Keep encrypted exports in the database region. Workers, Queues, and inference have their own processing locations. A writer outage pauses affected work. Every live generation route shares OpenRouter. [Supabase regions](https://supabase.com/docs/guides/platform/regions) |
| Generation routes | V1 supports text and streaming. When live access is available, validate `openai/gpt-4.1-mini` and `google/gemini-2.5-flash-lite` through the same adapter contract using a dedicated spend-limited key. Advertise temperature control after adapter verification. Use deterministic adapters locally and for load tests. [GPT-4.1 Mini](https://openrouter.ai/openai/gpt-4.1-mini) · [Gemini 2.5 Flash-Lite](https://openrouter.ai/google/gemini-2.5-flash-lite) |
| Provider data handling | Use synthetic prompts for the demo. Send only the necessary messages and configuration to generation and the minimum task data needed by BGE-M3 for embedding, Clef-flash for classification, and Llama Guard 3 for moderation. Keep Prism credentials, tenant IDs, and unrelated metadata out of upstream payloads. |
| Capacity and recovery | Allow up to ten invited principals and 50 accepted generations per day. Limit each principal to five generations per day and one active generation. Cap SSE at ten open connections and generation at two upstream attempts per operation. Enable billable routes after confirming account access, provider limits, and a spend ceiling. Target a four-hour restore from a daily encrypted export, with a data-loss window of up to 24 hours when exports run as scheduled. [M7 capstone capacity](milestone.md#m7-capacity-targets-observability-and-operations) |

### Hosted demo capacity assumptions

Published free-tier allowances were checked December 4, 2026. Measure actual consumption in a hosted test and set application caps below the limiting allowances.

| Service | Allowance and sizing implication |
| --- | --- |
| Cloudflare Workers | 100,000 requests per day and 10 ms of CPU time per HTTP invocation. Measure CPU spent on parsing, encryption, and stream delivery. [Workers limits](https://developers.cloudflare.com/workers/platform/limits/) |
| Cloudflare Queues | 10,000 operations per day and 24-hour message retention. About 3,300 small-message deliveries fit before retries at three operations per delivery. Recover expired deliveries from the outbox. [Queues pricing](https://developers.cloudflare.com/queues/platform/pricing/) |
| Cloudflare Hyperdrive | 100,000 database statements per day. Include status reads, stream polls, and maintenance scans in sizing. [Hyperdrive pricing](https://developers.cloudflare.com/hyperdrive/platform/pricing/) |
| Supabase | 500 MB of database storage and 5 GB of uncached egress. Check readiness before demos because free projects pause after a week of inactivity. [Supabase pricing](https://supabase.com/pricing) |
| Cloudflare Workers AI | 10,000 neurons per day shared across AI calls. Budget embedding, classification, and input and output moderation separately. [Workers AI pricing](https://developers.cloudflare.com/workers-ai/platform/pricing/) |
| OpenRouter | Verify available spend on the dedicated key and confirm throughput and token quotas for the selected models and upstream providers. [OpenRouter key usage](https://openrouter.ai/docs/api/api-reference/api-keys/get-current-api-key) |

Use Vitest and local PostgreSQL with pgvector for contract and integration tests. Use k6 and an SSE client to exercise the capstone concurrency limit and verify admission shedding with deterministic fixtures. Run a small, budgeted adapter smoke test when using OpenRouter in the hosted demo. [M7 capacity](milestone.md#m7-capacity-targets-observability-and-operations)

## V1 generation contract

Use `Authorization: Bearer <Prism API key>` for every generation API endpoint. The verified key supplies tenant, stable principal, and permissions. Generation, reading results and replay, and cancellation have distinct permissions. Status, result, and stream requests use the same ownership check. A valid key receives `404` for a nonexistent operation or an operation outside its scope. Revoking a key blocks new access once revocation commits. Open streams revalidate within a configured bound and close when access is lost. Invited tenant administrators use Supabase Auth with GitHub OAuth and MFA to manage keys.

| Endpoint | Behavior |
| --- | --- |
| `POST /v1/generations` | Requires an `Idempotency-Key`. Returns `202` with an operation and `Location` after durable acceptance, or for an active replay. Returns `200` with the same operation if it is already terminal and its outcome is retained. |
| `GET /v1/operations/{operation_id}` | Returns `200` with current state, deadline, retention cutoffs, and links for result, events, and cancellation. Result and event cutoffs are `null` while the operation is active. |
| `GET /v1/operations/{operation_id}/result` | Returns `202` with the operation while it is active or `200` with the retained terminal outcome. Check `status` on a `200` to determine whether generation succeeded. |
| `GET /v1/operations/{operation_id}/events` | Returns `200` with UTF-8 Server-Sent Events. Resume after the last processed event using `Last-Event-ID`. Returns `204` if the supplied cursor already acknowledges the retained terminal event. |
| `POST /v1/operations/{operation_id}/cancel` | Returns `200` with the committed operation state. The same request may be repeated safely. If completion already won, the committed terminal state is returned. |

**Inputs.** Send an ordered array of `system`, `user`, and `assistant` text messages with at least one user message. `model` optionally pins a stable Prism model ID. `required_capabilities` adds hard route constraints. V1 routes support `text` and `streaming` so clients can choose either result delivery path for the same operation. An explicit `temperature` requires `temperature_control`. Demo API limits are 64 KiB per JSON body, 1–32 messages, 1–2,048 maximum output tokens (default 512), and temperature from 0 to 1. Validate the chosen model’s context window against message framing and reserved output tokens. Return `422` for unsupported modes, including tools, files, images, audio, and structured output, and for an incompatible explicit model. Return `400` for other unknown fields. Route eligibility requires every requested capability and any explicit model pin.

**Outcomes and usage.** Results expose approved text, the stable Prism model ID and upstream provider recorded on the final dispatched attempt, a normalized finish reason, aggregate generation token usage, and an error for failed or indeterminate outcomes. `model` is `null` if no route was dispatched, and `model.provider` can be `null` if the upstream identity is unavailable. Counts cover all attempts attributable to the operation. Set a count to `null` when any contribution is unknown and cannot be estimated, and set `estimated` when any reported count is inferred. Use zero counts when no inference was dispatched. The ledger records per-attempt usage, provider cost, routing and moderation costs, and corrections separately. Preserve the terminal usage snapshot for exact result and SSE replay and reconcile later corrections in the ledger.

**Streaming.** Persist approved text deltas before delivery and commit the terminal event with the outcome. Number replayable events consecutively from 1 per operation. Reconnection delivers events strictly after the supplied cursor. Join the durable replay and live sequence without gaps. Use a header-capable SSE client, comment heartbeats, bounded buffering and polling, and a finite connection lifetime. Missing or expired replay is independent of result retention. `delta` carries text, `terminal` carries final status and usage including any operation error, and unsequenced `connection_error` carries a stream failure if the connection still allows delivery. A connection error leaves the operation state intact. [WHATWG Server-Sent Events](https://html.spec.whatwg.org/multipage/server-sent-events.html)

### Client retry and failure contract

Before first send, keep the original request and a client-generated UUIDv4 key under the same identity. Use protected local persistence only where permitted, omit credentials, and purge on terminal recovery, expiry, sign-out, or account switch. The proposed client retry window is 24 hours from first send. Results are retained for 24 hours and events for one hour from termination. The deduplication claim is retained for seven days from acceptance and throughout any active reconciliation. Publish expiry timestamps and apply tenant retention and deletion policy to content and replay. A minimal scoped tombstone prevents late retries from recreating deleted work within the deduplication window.

If a response is lost, use the operation ID if known or retry submission with the original key and payload under the original principal. Resume a stream with the last processed cursor. Back off with jitter and honor `Retry-After` within the client retry window. Retry transport failures and retryable service or temporary quota errors using the original key. Credential refresh may use a different key for the same principal. A known terminal outcome or expired retry window requires explicit user intent and a new key to start any new paid generation.

| Condition | API or operation outcome |
| --- | --- |
| Malformed request, media type, cursor, or payload size | `400 invalid_request` or `400 invalid_cursor`, `415 unsupported_media_type`, or `413 payload_too_large`. No operation is accepted. |
| Invalid or revoked credentials, missing permission, or inaccessible resource | `401 unauthorized`, `403 forbidden` for a missing endpoint permission, or `404 not_found` for a missing or inaccessible operation. |
| Unsupported capability, unknown model, or context overflow | `422 unsupported_capability`, `422 unknown_model`, or `422 context_limit`. Validate known incompatibilities before acceptance. If discovered during routing, persist a terminal error with the same code before dispatch. |
| Matching key with a different request, or a matching key whose result has expired | `409 idempotency_conflict` or `410 result_expired`. The expired result endpoint also returns `410 result_expired` while the operation is identifiable. A matching active replay consumes no inference admission. |
| Operation metadata deleted under tenant policy | `410 operation_expired` for the owner while a tombstone is retained, then `404 not_found` after the tombstone is purged. |
| Expired stream replay | `410 replay_expired` with the operation ID. Retrieve the retained result if available or poll the operation while active. A cursor ahead of the stream returns `400 invalid_cursor`. |
| Rate, concurrency, or spend limit | `429 rate_limit`, `429 concurrency_limit`, or `429 budget_limit`. Supply `Retry-After` when a reset is known and mark temporary errors retryable. Recovery endpoints have separate limits. |
| Authority or capacity unavailable | `503 unavailable` before acceptance is known. Preserve existing work. Recover by operation ID or original key when the authority returns. |
| Confirmed transient provider failure before output | The worker can retry or use an eligible fallback within the deadline, attempt limit, and reserved budget. An explicitly pinned model stays pinned. Exhaustion records a terminal `provider_unavailable` or `deadline_exceeded` error. |
| Provider acceptance is uncertain | Reconcile using provider idempotency or status where available. Otherwise record `indeterminate` with `provider_acceptance_unknown`, reconcile possible charges, and suppress automatic redispatch. |
| Mandatory moderation fails or inference fails after output is committed | Stop delivery, preserve approved partial output, and record a terminal error such as `policy_blocked`, `moderation_unavailable`, or `provider_error`. Suppress automatic fallback once any output is committed. |

HTTP errors carry a stable machine-readable `error.code`, a sanitized `error.message`, `error.retryable`, and a `request_id`. Include `operation_id` only after verifying ownership. Terminal operation errors set `retryable` to `false`.

## Data ownership, retention, and consistency

All durable entities live in PostgreSQL. Protected request and result data is encrypted. Data lookups and background work are scoped by trusted tenant and principal IDs. Retain demo audit and accounting metadata through evaluation, then purge it with the demo data under the documented cleanup procedure. Deletion applies to records, routing cache, and replayable content. Restore applies deletion markers before exposing restored data. [M3 durability](milestone.md#m3-durable-requests-idempotency-and-retries) · [M5 data lifecycle](milestone.md#m5-guardrails-security-and-data-lifecycle)

| Entity and ID | Owner and storage | Retention and consistency |
| --- | --- | --- |
| Tenant `tenant_id` | Tenant administrators manage settings and membership in PostgreSQL. | Keep while active, then remove on offboarding under approved audit policy. Authoritative for access and tenancy. |
| User or service account `principal_id` | Tenant-owned stable principal in PostgreSQL. Human links use the Supabase Auth subject. | Keep while active. Disable access authoritatively and preserve only required audit references after offboarding. |
| API key `key_id` | Tenant and principal own the scoped credential. PostgreSQL stores its verifier, scopes, expiry, and revocation state. | Show the secret only at issuance. Retain revoked metadata for audit under policy. Revocation is authoritative for new actions. |
| Routing policy `tenant_id, policy_version` | Tenant-owned policy maintained by authorized administrators. | Keep active and referenced versions through operation recovery and audit. Mandatory policy uses the current version or an approved freshness bound. |
| Registry entry `model_id, registry_version` | Prism owns the model registry. Each version records adapter, provider, region, capabilities, limits, pricing, currency, and eligibility. | Keep active and referenced versions through operation recovery and audit. Advisory health can be briefly stale. Recheck hard eligibility before dispatch. |
| Operation `operation_id` and claim `tenant_id, principal_id, API operation, key` | Submitting principal owns the operation. PostgreSQL stores the fingerprint, resolved options, snapshot, state, deadline, and exact outcome. | Authoritative state and unique key claim. Keep active state through execution and reconciliation. Purge content on the result schedule or earlier under policy. Keep status metadata and the deduplication claim through the claim window, reducing them to an owner-scoped tombstone on policy deletion. |
| Attempt `operation_id, attempt_number` | Operation owner. The worker records the route, fenced lease, attempt intent, and provider request ID if available. | Keep through execution, settlement, and billing dispute retention. Require fenced state updates and deduplicated final writes. |
| Usage reservation and ledger `reservation_id`, `attempt_id` | Tenant budgets and principal quotas. PostgreSQL links reservations and debits to the owning operation and attempt. | Admit against authoritative counters. Hold reservations through settlement and reconciliation. Retain settled metadata under billing and audit policy. |
| Admission rejection `request_id` | Tenant and principal own authenticated rejection metadata. Record timestamp, limit scope, reason, and retry time when known, including rejections before operation creation. | Retain bounded metadata through the demo's audit window and apply tenant deletion rules. Recording a rejection grants no admission or usage reservation. |
| Stream event `operation_id, sequence` | Operation owner. PostgreSQL stores approved deltas and the terminal summary. | Ordered, committed before delivery, bounded by age and size, and tied to operation ownership. Purge on replay expiry or policy deletion. |
| Outbox entry `outbox_id` | Prism owns dispatch metadata linked to an operation. | Commit with operation acceptance. Retain through delivery or recovery, and deduplicate delivery through operation and attempt state. |
| Routing cache entry `cache_entry_id` | Tenant or narrower permitted scope. pgvector stores eligible embeddings and versioned decisions without prompt text. | Expire by TTL, scope deletion, or version invalidation. Treat hits as advisory and revalidate policy, capability, residency, context, price, and health. |

## Request path and state machine

1. **Authenticate and validate.** Resolve the stable tenant and principal and validate schema and input bounds. Normalize the UUID key and fingerprint the canonical submitted payload with deterministic object key ordering and exact message content and order. Persist the options resolved at acceptance so replay retains the original defaults.
2. **Resolve the key and admit new work.** In one transaction, claim or read the scoped key. A matching replay returns the original operation without taking another generation slot or spending again. For a new key, enforce principal, tenant, and shared limits, reserve estimated tokens and spend, and write the operation and its outbox record. **Prism considers the operation accepted only when this transaction commits.** A pre-commit failure rolls back the key, reservation, operation, and outbox together. A lost response after commit is recoverable with the same key.
3. **Select a route.** On delivery, claim a fenced lease. Run mandatory input moderation before embedding, classification, or generation. Look up eligible embeddings with tenant-filtered pgvector similarity search. Revalidate hits and classify on a miss or low confidence. Use an eligible deterministic route if optional inference fails or is disallowed. Check current policy, model capability, residency, context, and provider limits before selecting the adapter.
4. **Execute and persist.** Persist attempt intent before calling OpenRouter and authorize the attempt against the remaining reservation. Use bounded backoff with jitter for eligible failures, honor provider `Retry-After` within the deadline, and reconcile uncertain delivery. Apply output guardrails before committing approved deltas. Atomically commit the terminal state, terminal event, result, and settled or provisional usage. Release the active slot and reconcile any remaining reservation. A cancellation and completion race uses the same atomic terminal transition. If cancellation wins, stop local delivery, signal the upstream when supported, and reconcile accrued usage.
5. **Deliver and recover.** Read status, result, and events from the authoritative store after checking ownership. A Worker or queue failure is recovered through the outbox, fenced leases, and persisted attempts. A database outage stalls affected admissions and recovery until the writer is reachable. Queue redelivery alone grants no execution rights.

```mermaid
stateDiagram-v2
    [*] --> accepted: admission transaction commits
    accepted --> running: worker claims lease
    running --> retry_wait: eligible failure before output
    retry_wait --> running: due attempt and fresh lease
    accepted --> canceled: cancellation wins
    retry_wait --> canceled: cancellation wins
    running --> canceled: cancellation wins
    accepted --> failed: deadline expires
    retry_wait --> failed: deadline or budget exhausted
    running --> failed: terminal error
    running --> indeterminate: provider acceptance unknown
    running --> succeeded: terminal result commits
```

Terminal states are immutable. Reconciliation can update the usage ledger and recover missing dispatch or publication work. A recovered worker checks the prior attempt for recorded output and upstream acceptance before taking any further action. When the authority is unavailable, affected state changes and reads pause. After an isolated restore, reapply deletions and reconcile outbox entries and reservations before reopening admissions. [M6 recovery](milestone.md#m6-scale-consistency-and-failure-recovery)

## Prism dashboard

Serve the dashboard at `/dashboard` in the local and hosted demo. The browser calls same-origin, read-only routes under `/dashboard/api`. Invited users sign in through Supabase Auth with GitHub OAuth. The server verifies the session and current membership, derives the tenant and principal, and requires MFA for tenant administrator views. Users see their own operations, usage, and applicable limits. Administrators can inspect totals and filter by principal within their tenant. Shared provider or global constraints appear as availability and retry guidance when relevant. The browser authenticates with its user session and needs no Prism generation API key. [M7 dashboard milestone](milestone.md#m7-capacity-targets-observability-and-operations)

| View and read route | Data and source |
| --- | --- |
| Usage · `GET /dashboard/api/usage` | Show accepted operations, outcomes, input and output tokens, and spend over a selected date range. Filter by model and provider where attributed. Count accepted operations once by operation ID. Aggregate tokens and costs from the latest effective ledger entries across billable attempts, including retries and fallbacks. Show generation, routing, and moderation costs when available, with currency and estimated, unknown, or pending usage clearly marked. |
| Rate limits and budgets · `GET /dashboard/api/limits` | Read the same policy and counters used by admission. Show request rate and burst, active generations versus concurrency cap, and token and spend budgets. Include the configured limit, consumed amount, outstanding reservations where applicable, headroom, unit, window, and next reset or retry time when calculable. Show recent scoped `429` reasons from admission telemetry, including rejections that created no operation. |
| Recent operations · `GET /dashboard/api/operations` and `GET /dashboard/api/operations/{operation_id}` | List retained operation IDs, timestamps, status, selected model and provider, routing cache outcome, latency, retries or fallbacks, usage, and sanitized error codes where recorded. Read operation, attempt, and ledger metadata under the same ownership rules as the generation API. |
| Models, routing, and health · `GET /dashboard/api/health` | Show eligible models with capabilities, context and output limits, published registry pricing, and availability. Use scoped telemetry for cache hit rate, routing latency, time to first streamed content, success and fallback rates, and provider versus gateway failures. Give tenant administrators queue and reconnect indicators for their tenant and the capstone's cost and routing accuracy benchmark results with the fixture version and run date. Show the shared OpenRouter dependency in service health. |
| Tenant configuration · `GET /dashboard/api/configuration` | Show tenant administrators the active routing policy version and enabled models, and API key metadata such as owner, scopes, expiry, and revocation status. Read across the signed-in administrator’s tenant using the existing policy and key records. |

Query PostgreSQL through the existing application data path. Use bounded date ranges, pagination for recent activity, and bounded refresh intervals. Count dashboard reads in the capstone capacity test and give them their own rate limit. Include a last-updated timestamp, keep current limits tied to the authoritative writer, and label stale health samples and pending ledger corrections. Show distinct empty and unavailable states. When the database is unreachable, return `503` for affected reads and mark quota and usage data unavailable. Dashboard responses omit prompts, outputs, embeddings, key secrets, and raw provider errors. Apply the source records’ retention and deletion policies to dashboard data and prevent shared caching of personalized responses.

## M0 evaluation and approval

| Brief metric | Measurement |
| --- | --- |
| Cache hit rate | Report reused, revalidated decisions over cache-eligible routing lookups. Report bypasses and rejected hits separately. |
| Routing latency | Measure route selection from routing-stage entry to eligible route selection, including embedding and classification when used. Report p95 and p99 for hits, misses, and bypasses. |
| Cost optimization | Compare classification spend with uncached routing and total cost per successful generation with fixed-model and uncached baselines. Include embeddings, moderation, and billable attempts. |
| Routing accuracy | Benchmark capability satisfaction, task quality, and false cache hits on labeled prompts. Compare cached routing with uncached and fixed-model baselines. |
| Provider reliability | Track successful generations per accepted operation, provider attempt failures, eligible fallback frequency, and indeterminate outcomes. Distinguish upstream failures from gateway failures. |

M0 records the v1 API and event schemas, data model, lifecycle, failure contracts, and capstone operating limits. The optional live demo has an account access, quota, and budget preflight in M8. [Capstone milestones](milestone.md)

## Future scaling path

- Scale stateless gateways and queue consumers independently when request latency or queue age shows sustained saturation. Increase concurrency within measured provider quotas and keep PostgreSQL authoritative for ownership, idempotency, and spend.
- Address database and stream pressure with measured query tuning, connection budgets, and independent SSE delivery capacity. Use replay replicas only when they can serve the client’s observed state and cursor. If a single writer becomes the limiting resource, partition by tenant with a stable shard owner and preserve atomic claims and reservations.
- Add provider routes when measured throughput, reliability, or cost warrants it. The adapter interface and versioned registry support this without changing the generation API. Each new route needs verified capabilities, capacity, and approved data handling.
- Choose additional availability zones or regions when the deployment has an agreed recovery objective and fault scope. Validate how acknowledged operations survive the declared failures, fence old writers during failover, and reconcile in-flight attempts and usage before resuming dispatch.

## OpenAPI and event schemas

The `x-sse-events` extension maps each SSE `event` name to the JSON schema for its `data` field. SSE framing and resume semantics are defined in the V1 contract above. [OpenAPI 3.1 specification](https://spec.openapis.org/oas/v3.1.0)

```yaml
openapi: 3.1.0
info:
  title: Prism Generation API
  version: 1.0.0
security:
  - PrismKey: []
paths:
  /v1/generations:
    post:
      operationId: createGeneration
      parameters:
        - name: Idempotency-Key
          in: header
          required: true
          schema:
            type: string
            pattern: '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-4[0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}$'
      requestBody:
        required: true
        content:
          application/json:
            schema: { $ref: '#/components/schemas/GenerationRequest' }
      responses:
        '200': { $ref: '#/components/responses/Operation' }
        '202': { $ref: '#/components/responses/Pending' }
        '409': { $ref: '#/components/responses/Error' }
        '410': { $ref: '#/components/responses/Error' }
        default: { $ref: '#/components/responses/Error' }
  /v1/operations/{operation_id}:
    parameters:
      - $ref: '#/components/parameters/OperationId'
    get:
      operationId: getOperation
      responses:
        '200': { $ref: '#/components/responses/Operation' }
        '410': { $ref: '#/components/responses/Error' }
        default: { $ref: '#/components/responses/Error' }
  /v1/operations/{operation_id}/result:
    parameters:
      - $ref: '#/components/parameters/OperationId'
    get:
      operationId: getResult
      responses:
        '200':
          description: Retained terminal result
          content:
            application/json:
              schema: { $ref: '#/components/schemas/Result' }
        '202': { $ref: '#/components/responses/Pending' }
        '410': { $ref: '#/components/responses/Error' }
        default: { $ref: '#/components/responses/Error' }
  /v1/operations/{operation_id}/events:
    parameters:
      - $ref: '#/components/parameters/OperationId'
    get:
      operationId: streamEvents
      parameters:
        - name: Last-Event-ID
          in: header
          required: false
          schema: { type: string, pattern: '^[1-9][0-9]*$' }
      responses:
        '200':
          description: Ordered Server-Sent Events
          content:
            text/event-stream:
              schema: { type: string }
              x-sse-events:
                delta: { $ref: '#/components/schemas/Delta' }
                terminal: { $ref: '#/components/schemas/Terminal' }
                connection_error: { $ref: '#/components/schemas/ErrorDetail' }
        '204':
          description: The supplied cursor already acknowledges the terminal event
        '410': { $ref: '#/components/responses/Error' }
        default: { $ref: '#/components/responses/Error' }
  /v1/operations/{operation_id}/cancel:
    parameters:
      - $ref: '#/components/parameters/OperationId'
    post:
      operationId: cancelOperation
      responses:
        '200': { $ref: '#/components/responses/Operation' }
        '410': { $ref: '#/components/responses/Error' }
        default: { $ref: '#/components/responses/Error' }
components:
  securitySchemes:
    PrismKey: { type: http, scheme: bearer }
  parameters:
    OperationId:
      name: operation_id
      in: path
      required: true
      schema: { type: string, format: uuid }
  headers:
    RetryAfter:
      description: Seconds before retry when a wait can be calculated
      schema: { type: integer, minimum: 0 }
  responses:
    Operation:
      description: Current committed operation
      content:
        application/json:
          schema: { $ref: '#/components/schemas/Operation' }
    Pending:
      description: Durably accepted operation with a pending result
      headers:
        Location:
          required: true
          schema: { type: string, format: uri-reference }
        Retry-After: { $ref: '#/components/headers/RetryAfter' }
      content:
        application/json:
          schema: { $ref: '#/components/schemas/Operation' }
    Error:
      description: The request could not be fulfilled
      headers:
        Retry-After: { $ref: '#/components/headers/RetryAfter' }
      content:
        application/json:
          schema: { $ref: '#/components/schemas/Error' }
  schemas:
    GenerationRequest:
      type: object
      additionalProperties: false
      required: [messages]
      properties:
        messages:
          type: array
          minItems: 1
          maxItems: 32
          contains:
            type: object
            required: [role]
            properties:
              role: { const: user }
          items:
            type: object
            additionalProperties: false
            required: [role, content]
            properties:
              role: { enum: [system, user, assistant] }
              content: { type: string, minLength: 1 }
        model: { type: string, minLength: 1 }
        required_capabilities:
          type: array
          uniqueItems: true
          items: { enum: [text, streaming, temperature_control] }
        max_output_tokens: { type: integer, minimum: 1, maximum: 2048, default: 512 }
        temperature: { type: number, minimum: 0, maximum: 1 }
    Operation:
      type: object
      required: [id, status, deadline_at, dedup_expires_at, result_expires_at, events_expires_at, links]
      properties:
        id: { type: string, format: uuid }
        status: { enum: [accepted, running, retry_wait, succeeded, failed, canceled, indeterminate] }
        deadline_at: { type: string, format: date-time }
        dedup_expires_at: { type: string, format: date-time }
        result_expires_at: { type: [string, 'null'], format: date-time }
        events_expires_at: { type: [string, 'null'], format: date-time }
        links:
          type: object
          required: [self, result, events, cancel]
          properties:
            self: { type: string, format: uri-reference }
            result: { type: string, format: uri-reference }
            events: { type: string, format: uri-reference }
            cancel: { type: string, format: uri-reference }
    ErrorDetail:
      type: object
      required: [code, message, retryable]
      properties:
        code: { type: string }
        message: { type: string }
        retryable: { type: boolean }
    Error:
      type: object
      required: [error, request_id]
      properties:
        error: { $ref: '#/components/schemas/ErrorDetail' }
        request_id: { type: string }
        operation_id: { type: string, format: uuid }
    Usage:
      type: object
      required: [input_tokens, output_tokens, estimated]
      properties:
        input_tokens: { type: [integer, 'null'], minimum: 0 }
        output_tokens: { type: [integer, 'null'], minimum: 0 }
        estimated: { type: boolean }
    Delta:
      type: object
      required: [text]
      properties:
        text: { type: string, minLength: 1 }
    Terminal:
      type: object
      required: [operation_id, status, model, finish_reason, usage, error]
      if:
        properties:
          status: { enum: [failed, indeterminate] }
      then:
        properties:
          error: { $ref: '#/components/schemas/ErrorDetail' }
      else:
        properties:
          error: { type: 'null' }
      properties:
        operation_id: { type: string, format: uuid }
        status: { enum: [succeeded, failed, canceled, indeterminate] }
        model:
          type: [object, 'null']
          required: [id, provider]
          properties:
            id: { type: string }
            provider: { type: [string, 'null'] }
        finish_reason: { enum: [stop, length, content_filter, canceled, error, unknown] }
        usage: { $ref: '#/components/schemas/Usage' }
        error:
          oneOf:
            - $ref: '#/components/schemas/ErrorDetail'
            - type: 'null'
    Result:
      allOf:
        - $ref: '#/components/schemas/Terminal'
        - type: object
          required: [content]
          properties:
            content: { type: string }
```

### Request examples

These examples use an illustrative registry ID and a shell with `PRISM_URL` and `PRISM_KEY` set. Generate and keep a fresh key for each new logical request. Set `PRISM_OPERATION` to the path from the `Location` header.

**Complete result.** Submit a text generation and receive `202 Accepted` with `Location: /v1/operations/3f06f92f-b91a-41e5-a7bc-61eb9adcdb50`. Poll its result URL.

```sh
KEY=1b9b17d8-ab6b-46b1-9ae5-621ed8fc56dd
PAYLOAD='{"messages":[{"role":"user","content":"Name one primary color."}]}'
curl -i "$PRISM_URL/v1/generations" \
  -H "Authorization: Bearer $PRISM_KEY" -H "Idempotency-Key: $KEY" \
  -H 'Content-Type: application/json' --data "$PAYLOAD"
PRISM_OPERATION=/v1/operations/3f06f92f-b91a-41e5-a7bc-61eb9adcdb50
curl -i "$PRISM_URL$PRISM_OPERATION/result" -H "Authorization: Bearer $PRISM_KEY"
```

```json
{
  "operation_id": "3f06f92f-b91a-41e5-a7bc-61eb9adcdb50",
  "status": "succeeded",
  "model": {"id": "example-text", "provider": "example-provider"},
  "content": "Red.",
  "finish_reason": "stop",
  "usage": {"input_tokens": 12, "output_tokens": 2, "estimated": false},
  "error": null
}
```

**Stream and resume.** Read the same operation’s events with `curl -N "$PRISM_URL$PRISM_OPERATION/events" -H "Authorization: Bearer $PRISM_KEY"`. If the connection drops after processing event 1, repeat the GET with `-H 'Last-Event-ID: 1'` to receive the terminal event. Concatenating the approved deltas gives the same `content` as the result.

```text
id: 1
event: delta
data: {"text":"Red."}

id: 2
event: terminal
data: {"operation_id":"3f06f92f-b91a-41e5-a7bc-61eb9adcdb50","status":"succeeded","model":{"id":"example-text","provider":"example-provider"},"finish_reason":"stop","usage":{"input_tokens":12,"output_tokens":2,"estimated":false},"error":null}

```

**Retry after a lost acknowledgement.** Repeat the original `POST` with the saved `KEY` and `PAYLOAD`. A matching replay returns the same operation ID as `202` while active or `200` after termination. Changing the payload under the same key returns `409 idempotency_conflict`.

**Cancel an active request.** Submit a separate generation with a fresh key and set `PRISM_OPERATION` to its returned `Location`.

```sh
curl -i -X POST "$PRISM_URL$PRISM_OPERATION/cancel" -H "Authorization: Bearer $PRISM_KEY"
```

The response is `200` with operation status `canceled` if cancellation wins. Repeating the call returns the same terminal state. If generation had already finished, the response reports the previously committed state. The result or terminal SSE event reports `finish_reason` as `canceled` and includes the usage snapshot taken at termination.
