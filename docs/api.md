# API

The API lets another app of yours find and add clients, projects and draft invoices in LWD Invoices. It can't send an invoice, take or refund a payment, apply credit, or delete, merge or archive anything: those stay with a person in the app.

Base URL: `https://<your app>/api/v1`. Requests and answers are JSON.

## Set up a key

The organization's owner creates keys in **Settings → API keys**.

1. Click **Create key** and name it after the app that will use it. The activity log shows that app's changes as "API key: \<name\>".
2. Tick only what the app needs:

   | Scope | Allows |
   | --- | --- |
   | `clients:read` | Find and read clients |
   | `clients:write` | Add clients, change contact details and tags |
   | `projects:read` | Find and read projects |
   | `projects:write` | Add projects, change name, description, due date, rate and hours |
   | `invoices:read` | Find and read invoices: totals, status, what has been paid |
   | `invoices:write` | Add and change **draft** invoices |

3. Copy the key (`lwd_` and 64 characters). It's shown once. Keep it on a server, never in a web page or an app you hand out.

A key expires after 12 months, or sooner if you choose. The list warns you from 30 days before. To replace a key, create a new one, switch the app over, then revoke the old one. Revoking works at once. A key belongs to the organization, not to the person who made it, so revoke it when someone who has seen it leaves.

Send it with every request:

```
Authorization: Bearer lwd_…
```

### Personal tokens

A signed-in team member's Supabase access token still reads every `GET` here, with the older camelCase answers. It can't use `POST` or `PATCH`.

### Limits

Each key gets 60 requests a minute, of which at most 30 can be writes. Past that the answer is `429` with `Retry-After` in seconds.

## An example

```bash
curl https://<your app>/api/v1/invoices \
  -H "Authorization: Bearer $LWD_KEY" \
  -H "Idempotency-Key: $REQUEST_ID" \
  -H "Content-Type: application/json" \
  -d '{
    "type": "DEPOSIT",
    "client_id": "cm4…",
    "project_id": "cm5…",
    "due_date": "2027-02-01",
    "lines": [{ "name": "Project deposit", "qty": "1", "rate": "1500.00" }],
    "external_ref": { "source": "handoff", "id": "eng_123-deposit" }
  }'
```

```json
{
  "data": {
    "id": "cm6…",
    "number": "INV-2027-0042",
    "type": "DEPOSIT",
    "status": "DRAFT",
    "client_id": "cm4…",
    "project_id": "cm5…",
    "currency": "USD",
    "date": "2027-01-15",
    "due_date": "2027-02-01",
    "notes": null,
    "subtotal": "1500.00",
    "discount_total": "0.00",
    "tax_total": "0.00",
    "total": "1500.00",
    "amount_paid": "0.00",
    "balance_due": "1500.00",
    "sent_at": null,
    "is_archived": false,
    "external_ref": { "source": "handoff", "id": "eng_123-deposit" },
    "external_refs": [{ "source": "handoff", "id": "eng_123-deposit" }],
    "created_at": "2027-01-15T14:03:22.418Z",
    "updated_at": "2027-01-15T14:03:22.418Z",
    "lines": [
      {
        "id": "cm7…",
        "name": "Project deposit",
        "description": null,
        "qty": "1",
        "rate": "1500.00",
        "subtotal": "1500.00",
        "tax_total": "0.00",
        "total": "1500.00",
        "tax_ids": []
      }
    ]
  }
}
```

## Rules for every request

- **Money and quantities are text** with at most two decimals (`"1500.00"`), so nothing gets rounded on the way. LWD Invoices works out tax and totals itself, exactly as the invoice screen does.
- **Dates** are `YYYY-MM-DD`. Times are ISO 8601 in UTC.
- **Unknown fields are refused**, so a typo is an error instead of being ignored.
- **Answers hold only what an app needs.** Portal links and tokens, passphrases, tax ids, client notes, credit settings and Stripe ids are never included.

### Retrying safely: `Idempotency-Key`

Every `POST` needs an `Idempotency-Key` header: 1 to 200 characters, no spaces, one per thing you want to make. If a request times out, send it again with the same key.

- Same key and same body: you get the first answer again, with the header `Idempotency-Replayed: true`. Two identical requests at the same moment also make one record.
- Same key and a different body or address: `422 idempotency_key_reused`.
- Only successful answers are remembered, for 30 days. After an error, fix the request and send it with the same key.

The key's record and yours are saved together, so a crash can't leave one without the other or use up an invoice number.

### Your own ids: `external_ref`

Give a new client, project or invoice your app's own id: `{"source": "handoff", "id": "eng_123"}`. `source` names the app (lower-case letters, digits, `-`, `_`). Find the record again with `?source=handoff&external_id=eng_123`.

A reference is unique for good within its kind (a client and a project can share one). Using it again is `409 external_ref_exists`, with the record's id in `existing.id`. That still protects you after the 30 days, or after you replace a key. Deleting the record frees it.

When two clients are merged in the app, the one that's kept answers to both references, and `external_refs` lists them all. The other client's `id` stops working and its email address moves to `cc_emails`, so look a client up by reference rather than by a stored id or email.

### Changing a record: `updated_at`

Every `PATCH` must carry the `updated_at` you last saw. If the record has changed since, the answer is `409 stale_record`: read it again and decide again. Fields you leave out stay as they are; `null` clears one.

## Clients

| Request | Notes |
| --- | --- |
| `GET /clients?email=` | Any case. Includes archived clients (`is_archived`). No match is an empty list. |
| `GET /clients?source=&external_id=` | |
| `GET /clients?page=&per_page=` | Not archived, by name. 20 a page, at most 100. |
| `GET /clients/{id}` | |
| `POST /clients` | `name` (required), `email`, `cc_emails`, `phone`, `address`, `city`, `state`, `zip`, `country`, `tags`, `external_ref`, `allow_duplicate` |
| `PATCH /clients/{id}` | `updated_at` and any of the contact fields or `tags` |

If a client with that email is already on file, `POST` answers `409 duplicate_email` and lists them in `matches`. Send `"allow_duplicate": true` to add another anyway.

## Projects

| Request | Notes |
| --- | --- |
| `GET /projects`, `?status=`, `?source=&external_id=` | |
| `GET /projects/{id}` | |
| `POST /projects` | `client_id` and `name` (required), `description`, `currency`, `due_date`, `rate`, `projected_hours`, `is_flat_rate`, `template_id`, `external_ref` |
| `PATCH /projects/{id}` | `updated_at` and any of `name`, `description`, `due_date`, `rate`, `projected_hours` |

`currency` is a code set up in Settings, like `"USD"`. Left out, it's your default currency. `template_id` adds that template's tasks.

## Invoices

| Request | Notes |
| --- | --- |
| `GET /invoices`, `?status=`, `?source=&external_id=` | Without `lines`. The plain list leaves out archived invoices. |
| `GET /invoices/{id}` | With `lines` |
| `POST /invoices` | `client_id` and `lines` (required), `type`, `project_id`, `currency`, `date`, `due_date`, `notes`, `external_ref` |
| `PATCH /invoices/{id}` | `updated_at` and any of `lines`, `date`, `due_date`, `notes` |

- A new invoice is always a `DRAFT`. `type` is `DETAILED` (default), `SIMPLE` or `DEPOSIT`.
- `lines` holds 1 to 100 of `{name, description, qty, rate, tax_ids}`. `qty` is `"1"` if left out. `tax_ids` lists the taxes to add; left out means none, as for a new line on screen. When Stripe Tax is on, tax is worked out for you.
- `due_date` left out follows the client's payment terms, or else the organization's; `null` means none. `date` left out is today in the organization's time zone. `currency` left out is the project's, or else your default.
- `PATCH` with `lines` replaces them all and keeps the invoice's own discount. Only a plain draft can be changed: once it's sent the answer is `409 not_a_draft`, and a draft that's scheduled to send, repeats, is archived, or is an estimate or credit note answers `409 draft_locked`.

To see whether an invoice was sent or paid, read `status` (`DRAFT`, `SENT`, `PARTIALLY_PAID`, `PAID`, `OVERDUE`). Send the last answer's `ETag` as `If-None-Match` and you get an empty `304` while nothing has changed. To be told instead of asking, use [webhooks](webhooks.md).

## Errors

Every error is `{"error": "text for people", "code": "fixed_code"}`. Check `code`; the text can change.

| Status | `code` |
| --- | --- |
| 400 | `invalid_json`, `invalid_request` (see `details`), `idempotency_key_required`, `invalid_idempotency_key`, `unknown_currency`, `unknown_tax`, `project_client_mismatch` |
| 401 | `unauthorized` (no key), `invalid_token`, `key_expired`, `key_revoked` |
| 403 | `insufficient_scope`, `service_key_required` (a personal token tried to write), `service_key_not_allowed` (no scope covers this address) |
| 404 | `not_found`, `client_not_found`, `project_not_found`, `template_not_found`. Another organization's record is "not found" too. |
| 409 | `duplicate_email` (`matches`), `external_ref_exists` (`existing.id`), `stale_record` (`current_updated_at`), `not_a_draft`, `draft_locked` |
| 413 | `body_too_large` (over 256 KB) |
| 422 | `idempotency_key_reused`, `tax_unavailable` (Stripe Tax is on but, say, the client's address is missing) |
| 429 | `rate_limited` |
| 500, 503 | `internal_error`, `busy`. Send the request again with the same `Idempotency-Key`. |

## For developers of this repo

- Keys are stored as a SHA-256 hash (`ApiKey`), saved answers in `ApiIdempotencyKey`, references in `ExternalRef`. The three tables have row level security on and no policies, so Supabase's data API shows nothing of them. Prisma connects as their owner and isn't affected.
- Creating and updating goes through `src/server/services/{client,project,invoice}-write.ts`, the same code the screens use.
- `src/test/v1-postgres.test.ts` checks retries, rollback, tenant isolation, totals and merging on a real database. It's skipped unless `TEST_DATABASE_URL` names a local database with the current schema.
