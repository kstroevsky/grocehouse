# Receipt extraction queue recovery

## Queue path

The primary queue is `grocehouse-receipt-extraction-pilot`. It is consumed by the Grocehouse Worker in batches of one. A failed extraction is retried up to three times with a 60-second default delay. Exhausted messages move to `grocehouse-receipt-extraction-pilot-dlq`.

The same Worker consumes the first dead-letter queue. It runs the normal intake extraction flow, so a temporary provider outage can recover automatically. This consumer has its own three retries and 60-second default delay. Messages that still fail move to `grocehouse-receipt-extraction-recovery-dlq`.

The recovery DLQ is the terminal quarantine queue. It has no consumer. Completed intakes are safe to redeliver because the database claim returns the existing draft without invoking inference again.

The Worker permits an inference request of up to five minutes. A processing claim becomes recoverable after six minutes. A delivery that encounters a still-active claim is delayed for 365 seconds so it can be retried after that claim expires.

## Monitoring

Review all three queues in the Cloudflare dashboard under **Workers & Pages → Queues**. Check backlog count, oldest-message age and consumer failures. Treat any message in the terminal recovery DLQ as an unresolved receipt until its intake is reconciled. Review alerts promptly and set a human review cadence comfortably shorter than the configured message-retention period.

Use the queue's **Messages → List** view to preview messages. Previewing does not acknowledge them. Do not select **Acknowledge messages** until the corresponding intake is confirmed completed or an operator has deliberately decided to discard the message.

Cloudflare's default message retention is four days on Workers Paid and 24 hours on Workers Free. Retention can be configured up to 14 days. Confirm the actual setting for the account and queue, then review terminal messages well before their expiry.

## Triage a terminal message

Read `householdId`, `memberId` and `intakeId` from the message body. Keep these identifiers in the restricted incident record. Do not copy receipt images, extracted line items or bearer credentials into tickets or chat.

Inspect the matching intake in the database. Substitute the two identifiers from the message into this query.

```sql
SELECT i.id, i.client_intake_id, i.state, i.attempt_count,
       i.last_error, i.processing_started_at, i.updated_at, i.completed_at,
       i.draft_id, s.sha256, s.media_storage_key, s.media_size_bytes
  FROM receipt_intakes i
  JOIN receipt_sources s
    ON s.id = i.source_id AND s.household_id = i.household_id
 WHERE i.household_id = '<householdId>'
   AND i.client_intake_id = '<intakeId>';
```

Apply these checks before replaying.

- If the intake is `completed`, verify that its `draft_id` exists in `receipt_drafts` for the same household. Do not replay it. Acknowledge the terminal message after that verification.
- If the intake is `processing` and `processing_started_at` is less than six minutes old, leave the message in quarantine and check again after the active processing window.
- If the intake is `pending` or `failed`, or it is `processing` with a missing start time or a start time older than six minutes, investigate `last_error` and confirm the original media object still exists in the configured R2 bucket at `media_storage_key`. Verify its size and SHA-256 against `media_size_bytes` and `sha256`.
- If the intake is missing, the message fields are invalid, the source row is missing, or retained media is absent or corrupt, do not replay automatically. Keep the message for investigation and follow the existing receipt recovery process.

Resolve the underlying provider, database or media problem before replay. A replay that encounters the same permanent failure will return to the terminal recovery DLQ after its bounded retry policy.

## Replay a recoverable message

Create a local `replay-message.json` containing only the original queue payload.

```json
{
  "body": {
    "householdId": "<householdId>",
    "memberId": "<memberId>",
    "intakeId": "<intakeId>"
  },
  "content_type": "json"
}
```

Use a Cloudflare API token with **Queues Write** permission. Set `CF_ACCOUNT_ID` and `CF_RECEIPT_QUEUE_ID` to the account ID and queue ID for `grocehouse-receipt-extraction-pilot`. Push the message back to the primary queue.

```sh
curl --fail-with-body --silent --show-error \
  --request POST \
  "https://api.cloudflare.com/client/v4/accounts/${CF_ACCOUNT_ID}/queues/${CF_RECEIPT_QUEUE_ID}/messages" \
  --header "Authorization: Bearer ${CLOUDFLARE_API_TOKEN}" \
  --header "Content-Type: application/json" \
  --data-binary @replay-message.json
```

Confirm the API response reports `success: true`. Then monitor the primary queue and inspect the intake until it reaches `completed`. Verify that the draft exists for the same household. Only after completion is confirmed should the original terminal message be acknowledged in the dashboard. If replay fails again, leave the new terminal message in quarantine and investigate before another replay.

## Local rehearsal

Run `pnpm worker:rehearse` from the repository root with Docker running. It uses disposable PostgreSQL, emulated R2 and queues, and a local inference stub. It reads the queue chain and retry counts from `apps/api/wrangler.jsonc`. With the current configuration, expect both outcomes below.

- **Short outage.** The primary queue exhausts four attempts. The first dead-letter delivery succeeds on attempt five. The intake and draft agree, and no message reaches quarantine.
- **Extended outage.** Eight failed attempts across both consumers yield one quarantine message. The intake already has a reserved draft ID, so the rehearsal checks that no corresponding draft row exists. Restoring the stub and replaying that message through the primary queue creates the draft on attempt nine. Repeating the upload returns the same draft without another inference call. A different household cannot read it, and pantry stock stays unchanged.

The rehearsal shortens retry delays to zero and attaches a test-only observer to the terminal queue. Never deploy that observer. This verifies recovery logic locally. Real scheduling, message retention, alert delivery and provider behavior require a hosted check.

## Release acceptance

The local Wrangler dry run validates the configuration syntax and Worker bundle. Before release, verify the deployed consumers for both the primary queue and first DLQ, exercise a temporary inference failure, confirm retry exhaustion routes to each configured DLQ, and demonstrate successful recovery from the first DLQ. Confirm the terminal queue retention setting and alerting with the target Cloudflare account. No production deployment or remote queue mutation is implied by this runbook.
