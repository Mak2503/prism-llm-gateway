# Prism local gateway

The local stack uses Docker Compose to run PostgreSQL, apply migrations, and start the API and fixture worker as separate services. It uses the same structure as `wallet-ledger`, with a persistent database volume, separate migration and runtime roles, and credentials mounted as secrets. Run the commands below from `prism/`.

Use [.env.example](.env.example) as the template for database URLs and secret file paths. `DATABASE_URL` connects the API and worker as `prism_app`, and `PRISM_MIGRATION_DATABASE_URL` connects migrations and the operator CLI as `prism_admin`. Compose provides defaults for the local database. Exported values take precedence over `.env`.

If you already use `PRISM_DATA_KEY`, put that same value in `secrets/prism_data_key` before starting Compose. The API and worker need the same key across restarts and replicas to decrypt queued requests and verify idempotency fingerprints.

```sh
(
  umask 077
  mkdir -p secrets
  chmod 0700 secrets
  for secret in postgres_password app_db_password prism_data_key; do
    if [ ! -s "secrets/$secret" ]; then
      openssl rand -hex 32 > "secrets/$secret"
    fi
    chmod 0444 "secrets/$secret"
  done
)
docker compose up --build --wait
```

The private `secrets/` directory protects the files on the host. Compose mounts the Prism data key in the API, worker, and migration service. When running Prism outside Compose, you can provide `PRISM_DATA_KEY` directly or set `PRISM_DATA_KEY_FILE` to a key file. The file takes precedence when both variables are set.

The API defaults to `127.0.0.1:3000` and PostgreSQL to `127.0.0.1:5434` for host access. Containers reach PostgreSQL at `db:5432`. Use `docker compose ps` to check the stack and `docker compose down` to stop it while preserving the database volume.

## Issue a key and run a generation

Create a tenant and a user with the operator CLI. Copy the IDs from each command’s response. Use `service_account` in place of `user` to provision an automation principal.

```sh
docker compose run --rm migrate node dist/ctl.js create-tenant 'Local demo'
docker compose run --rm migrate node dist/ctl.js create-principal '<tenant UUID>' 'Evaluator' user
docker compose run --rm migrate node dist/ctl.js issue-key '<tenant UUID>' '<principal UUID>' generate,read,cancel,usage
```

Save the returned `api_key` at issuance. Use `rotate-key '<key UUID>'` through the same CLI to issue a replacement with the same scopes, then `revoke-key '<old key UUID>'` to revoke the old key. An accepted operation can finish after revocation. Recovery requires a valid key for its owner.

Set `PRISM_API_KEY` to the value issued above and submit a request.

```sh
PRISM_REQUEST_KEY="$(docker compose exec -T api node -p 'crypto.randomUUID()')"
curl -i http://127.0.0.1:3000/v1/generations \
  -H "Authorization: Bearer $PRISM_API_KEY" \
  -H "Idempotency-Key: $PRISM_REQUEST_KEY" \
  -H 'Content-Type: application/json' \
  --data '{"messages":[{"role":"user","content":"A synthetic prompt"}]}'
```

Use the returned `Location` to poll status, append `/result` to retrieve the outcome, or send `POST` to `/cancel` on that operation path. `GET /v1/usage` returns the signed-in principal’s UTC-day totals and active token reservations. Repeat the original payload and idempotency key to recover the same operation. The fixture uses UTF-8 byte counts and message overhead as a conservative token estimate. It returns fixed text without sending the prompt to a provider.

The local cohort allows five accepted generations per principal per UTC day and one active generation per principal. Credentials for the same principal share limits. Status and result polling, stream connections, cancellation, and usage reads have independent allowances.

## Open the dashboard

After rebuilding and starting the stack, open [Prism Dashboard](http://127.0.0.1:3000/dashboard/). Compose builds the React app in `web/` and serves it from the API port. The dashboard initially shows labeled sample data.

1. Select **Connect** and enter a Prism key for your principal with the `read` and `usage` scopes. The generation key above already has both scopes.
2. Open **Overview** to see historical requests and tokens, current usage against your limits, and recent operations. Daily quotas use UTC.
3. Open **Operations** to filter by model or status and select an operation to see its routing, token counts, and provider attempts. Deleted operations stay in quota accounting and disappear from the dashboard history.
4. Open **Models** to see the configured models and their supported capabilities.

The dashboard is read-only. To issue a dedicated dashboard key, run the `issue-key` command above with `read,usage`. Local key sign-in is enabled in Compose by default. Set `PRISM_DASHBOARD_LOCAL_KEYS=0` to disable it.

For frontend development with the API running, start Vite and open [the development dashboard](http://127.0.0.1:5173/dashboard/).

```sh
npm ci --prefix web
npm run dev --prefix web
```

If the API uses another port, set `PRISM_DEV_API` to its origin when starting Vite.

### Enable GitHub sign-in

1. Configure the GitHub provider in Supabase Auth. Add the deployed dashboard address, including `/dashboard/`, to Supabase’s redirect allow list. For local Compose use `http://127.0.0.1:3000/dashboard/`. Add the Vite address if you develop with GitHub sign-in.
2. Set `PRISM_SUPABASE_URL` to the HTTPS Supabase project origin and `PRISM_SUPABASE_PUBLISHABLE_KEY` to its publishable key in `.env`, then restart the Compose stack with `--build --wait`.
3. After the user signs in through GitHub, get that user’s UUID from Supabase Auth and link it to an existing Prism user principal. The user can then load their dashboard.

```sh
docker compose run --rm migrate node dist/ctl.js link-dashboard-user '<Supabase user UUID>' '<tenant UUID>' '<principal UUID>'
```

### Open the tenant admin dashboard

After enabling GitHub sign-in, grant the role to a linked Prism user through the operator CLI.

```sh
docker compose run --rm migrate node dist/ctl.js set-dashboard-role '<tenant UUID>' '<principal UUID>' admin
```

Sign in with GitHub, select **Tenant admin**, and verify a code from your authenticator app. If you are setting up MFA for the first time, add the account in your authenticator app using the QR code or setup key shown in Prism. Supabase Auth must allow TOTP enrollment and verification.

The admin view shows tenant totals, tenant quota headroom, and per-principal usage. Its quota rejection list shows authenticated generation requests recorded over the last seven days. Tenant attribution begins after this migration. A retry time reflects the guidance Prism gave at rejection. Concurrent operation limits can clear when a request finishes. Tenant usage includes retained accounting for deleted operations.

Use the same command with `member` to remove admin access. An existing session loses access to tenant data on its next request.

### Review provider health and routing

After verifying MFA, select **Provider health**. Choose the last hour, 24 hours, or seven days. The view shows observed OpenRouter generation attempts and local fixture outcomes for your tenant. A provider with no recent samples shows its observation status and configured availability. These observations come from real requests handled by Prism. The dashboard sends no provider probes and incurs no inference calls when refreshed.

Routing metrics show the cache hit rate, cache misses and unavailable lookups, use of local rules, model quota fallbacks, and p95 routing latency. Cache hit rate divides cached selections actually used by hits, misses, and cached selections rejected by a model quota. The view also shows first-output latency from request acceptance, the current dispatch queue, scheduled provider retries, stream reconnects, and final operation failures broken down by cause. Samples follow the seven-day telemetry retention window and omit deleted operations.

## Stream and resume a response

Submit a generation as above and set `PRISM_OPERATION_PATH` to its `Location` path, such as `/v1/operations/<id>`. Open the event stream with the Prism key.

```sh
curl -N "http://127.0.0.1:3000${PRISM_OPERATION_PATH}/events" \
  -H "Authorization: Bearer $PRISM_API_KEY"
```

Append the `text` from each `delta` event in order. The final `terminal` event has the status, token usage, and any operation error. If the connection drops, repeat the request with `-H 'Last-Event-ID: 1'`, replacing `1` with the most recent event ID your client processed. Prism resumes the same job. An acknowledged terminal event returns `204`. Events expire one hour after completion and return `410` after that. Results stay available for 24 hours.

In OpenRouter mode, Prism saves each group of text chunks after moderation approves it. A canceled or interrupted job can retain text sent before it stopped. Prism aborts the upstream HTTP stream when cancellation wins, and the usage lookup can reconcile tokens if the provider generation ID is known. Provider content-filter blocks and output-size and encoding checks apply to streaming. Each API process supports up to ten concurrent event streams and closes individual connections after 75 seconds.

## Use OpenRouter locally

Save a spend-limited OpenRouter key in `secrets/openrouter_api_key` with mode `0600`. The live Compose configuration mounts the key in the worker. API clients continue to authenticate with their Prism keys. Use synthetic prompts for the live demo.

```sh
PRISM_WORKER_UID="$(id -u)" PRISM_WORKER_GID="$(id -g)" \
  docker compose -f compose.yaml -f compose.openrouter.yaml up --build --wait
```

Omit `model` to let Prism route simple tasks to `google/gemini-2.5-flash-lite` and complex tasks to `openai/gpt-4.1-mini`. You can set either model explicitly or select `prism-fixture` for the fixed local response. Poll `/result` for the answer, the chosen model, and generation usage.

For a single user message up to 4 KB, the worker checks for an exact routing decision, then uses an OpenRouter embedding to look for similar prompts. On a cache miss, it asks Gemini Flash-Lite to classify the task. Each user's cache stores encrypted embeddings and model choices for 24 hours. Only the model choice is reused. The `routing.source` field indicates the classifier, cache, or local rules that selected the model. Local rules handle larger prompts, conversations, and unavailable routing calls. Embedding and classification calls use the OpenRouter key's spending allowance. The API reports generation tokens in `usage`.

### Recover a live request

If the submission response is lost, resubmit with the original idempotency key and payload to recover the same operation. When OpenRouter returns an HTTP `429` before generation, Prism can make one retry within the original deadline. During the wait, status is `retry_wait` and includes `next_attempt_at`. The result endpoint responds with `202` and `Retry-After` while the job is pending.

A worker can take over an expired routing claim before generation starts. A request with uncertain provider acceptance ends as `indeterminate` with estimated usage. For example, a connection timeout after dispatch can leave the upstream outcome unknown. Keep the original operation ID for investigation. Canceling a live job after dispatch stops local delivery and records estimated usage for the in-flight request.

When an estimated operation has an OpenRouter generation ID, the worker looks up its provider-reported token counts. Confirmed counts update `/v1/usage` and what Prism counts against the token quota. The original `/result` keeps the usage snapshot returned at completion. Metadata can take time to appear, so the worker makes up to four lookup attempts. A job with no provider ID or no confirmed counts keeps its estimate.

To return to fixture-only mode, run `docker compose up --wait` with the base configuration.

### Moderation policies

Live requests use Llama Guard 4 through OpenRouter. Prism checks prompts before sending them to the model router or generator. It checks bounded groups of output before saving or streaming them. A rejected check ends the job with `policy_blocked`. A failed check ends it with `moderation_unavailable`. Any previously approved text stays available. Moderation calls use the OpenRouter key's spending allowance. The API reports generation tokens in `usage`.

The default `standard` tenant policy also blocks recognized private-key headers and Prism and OpenRouter key formats locally, before sending that text to the moderator. The `strict` tenant policy additionally blocks recognizable email addresses and formatted US Social Security numbers. Both policies apply to input and output, and policy changes are recorded without storing the prompt or reply in the audit table. Use synthetic text for local testing.

```sh
docker compose run --rm migrate node dist/ctl.js set-moderation-policy '<tenant UUID>' strict
```

## Upgrade stored results and events

Migration 9 encrypts saved answer text and event payloads with the existing Prism data key. It rewrites both PostgreSQL tables and preserves operation IDs, event IDs, and retention dates. Stop the API and worker before starting the updated stack so the old code releases its database connections before the rewrite.

```sh
docker compose stop api worker
docker compose up --build --wait
```

For an OpenRouter deployment, use the OpenRouter startup command above in place of the second command. Keep the existing data key available when migrating or restoring the database. Backups, disk snapshots, and PostgreSQL WAL that captured the plaintext tables can still contain unencrypted content.

## Delete an operation and restore a backup

The operator command records the deletion in the separate `deletion-journal` Compose volume before applying it to PostgreSQL.

```sh
docker compose run --rm migrate node dist/ctl.js delete-operation '<operation UUID>'
```

Prism removes the saved answer, stream events, queued prompt, and the owner's routing cache. It keeps accounting records and the deletion marker. The owner receives `410 operation_deleted` when reading a deleted operation or replaying its known idempotency key. Keep the journal volume and its backups separately from the PostgreSQL archive. The journal contains operation and owner IDs, deletion times, and hashes of known request keys. Operations whose old idempotency claim already expired before migration 10 may have no key hash available.

To test a restore locally, use a fresh database while keeping the original PostgreSQL database and deletion journal in place. Run the following from `prism/`.

```sh
umask 077
PRISM_BACKUP_FILE="$(mktemp "${TMPDIR:-/tmp}/prism-backup.XXXXXX")"
docker compose exec -T db pg_dump -U prism_admin -Fc prism > "$PRISM_BACKUP_FILE"
docker compose exec -T db createdb -U prism_admin prism_restore
docker compose exec -T db pg_restore -U prism_admin --single-transaction --exit-on-error \
  --dbname=prism_restore < "$PRISM_BACKUP_FILE"
PRISM_MIGRATION_DATABASE_URL=postgresql://prism_admin@db:5432/prism_restore \
  docker compose run --rm migrate node dist/ctl.js migrate --restore
```

Keep the API and worker pointed at their current database during the restore test. For a cutover, pause deletion commands on the old database and run `migrate --restore` again before pointing either service at the restored database. The command requires an existing journal and reports how many deletions it reapplied. Backups taken after migration 10 also record the original journal's ID. If a deletion is interrupted, rerun `delete-operation` with the same ID or run the migration command to replay the saved record. Retain the data key for any answers or prompts the restore is meant to recover. Deleting an operation applies to Prism's local data. Provider-held data and old physical backups have their own retention lifecycles.

## Observe the gateway

Prism writes one JSON object per log line for API requests, accepted operations, routing decisions, provider attempts, retries, and terminal outcomes. Match `request_id` to the API's `X-Request-Id` header, then follow `operation_id` across the API and worker logs. Provider attempts add `attempt_no` within that operation.

```sh
docker compose logs --no-log-prefix api worker
docker compose run --rm migrate node dist/ctl.js metrics 24
```

`metrics` is an operator command. It defaults to 24 hours and accepts windows from 1 to 168 hours. It reports the current queue and its oldest pending request, latency percentiles, routing cache outcomes, provider attempts, retries, quota rejections, stream reconnects, and accounted tokens. Token totals use the reconciled ledger. Event-based measurements begin with migration 11 and are retained for seven days. Runtime database failures still appear in logs when PostgreSQL is unavailable. The telemetry excludes prompts, output, credentials, embeddings, and raw provider errors.

## Verify

```sh
docker compose --profile verify run --rm --build verify
```

The integration suite uses isolated schemas. It checks ownership, admission, idempotency, key revocation, retries, usage reconciliation, encrypted result migration, and stream replay. It also takes a PostgreSQL dump before deleting synthetic jobs, restores it, and replays the separate journal before testing access again.

To run just the crash and database connection drill, use the same verification container.

```sh
docker compose --profile verify run --rm --build verify npm run test:recovery
```

The drill kills worker subprocesses with `SIGKILL` before dispatch and after a local HTTP provider accepts a request. It checks that a replacement worker recovers queued jobs, preserves operation IDs, and settles a possibly accepted request as `indeterminate` with one recorded provider attempt. It also interrupts PostgreSQL connections through a TCP relay dedicated to the test and verifies that the API returns retryable `503` responses and resumes queued jobs after reconnecting. Lease and deadline timestamps are advanced in the isolated schema to keep the drill short.

The full integration suite reports the time for the isolated PostgreSQL restore and deletion replay separately. These timings describe the synthetic dataset in the local environment.
