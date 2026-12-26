# Outbound webhooks

Webhooks tell another app when something changes in LWD Invoices: an invoice is sent or paid, a client is added. Use them with Zapier, Make, n8n or your own code. Each event is a signed JSON `POST` to your URL.

Owners and admins set them up in **Settings → Webhooks**.

## Set one up

1. Go to **Settings → Webhooks** and click **Add webhook**.
2. Paste the URL. It must be a public `https://` address on port 443 (see [Which URLs are allowed](#which-urls-are-allowed)).
3. Tick the events to send, or **All events**.
4. Click **Add webhook**, then copy the **signing secret**. It's shown once. If you lose it, roll a new one (the key icon).
5. Click **Send test** to send a `webhook.test` event, and open **Deliveries** to see what was sent and what your URL answered.

## Events

| Event              | When                                                                                   |
| ------------------ | -------------------------------------------------------------------------------------- |
| `invoice.created`  | A new invoice or estimate is saved from the invoice editor or the [API](api.md).       |
| `invoice.sent`     | An invoice is emailed to the client (by hand, bulk send or a scheduled send).          |
| `invoice.viewed`   | The client opens the invoice in the portal.                                            |
| `payment.received` | A payment is recorded: by hand, through Stripe, autopay, installments or reconciliation. |
| `client.created`   | A client is added.                                                                     |
| `client.updated`   | A client's details change, it is archived or unarchived, or another client is merged into it. |
| `client.deleted`   | A client is deleted, or merged into another client (`data.mergedIntoClientId` says which). |

## What's sent

A JSON `POST` with these headers:

| Header          | Value                                                                       |
| --------------- | --------------------------------------------------------------------------- |
| `Content-Type`  | `application/json`                                                          |
| `LWD-Signature` | `t=<unix seconds>,v1=<hex HMAC-SHA256>` (see [Check the signature](#check-the-signature)) |
| `LWD-Event`     | The event name, e.g. `invoice.sent`                                         |
| `LWD-Event-Id`  | The event's id. The same for every delivery of that event, including redeliveries. |
| `LWD-Delivery`  | This delivery's id                                                          |

And a body like this:

```json
{
  "id": "evt_6f1c0e…",
  "name": "payment.received",
  "object": "invoice",
  "object_id": "cm4…",
  "user_id": null,
  "created_at": "2027-01-15T14:03:22.418Z",
  "data": {
    "id": "cm4…",
    "number": "0042",
    "status": "PARTIALLY_PAID",
    "currency": "USD",
    "total": "1000.00",
    "amountPaid": "250.00",
    "balanceDue": "650.00",
    "latestPayment": { "amount": "250.00", "method": "STRIPE", "paidAt": "2027-01-15T14:03:20.000Z" },
    "client": { "id": "cm3…", "name": "Acme", "email": "ap@acme.example" }
  }
}
```

`user_id` is the team member who made the change, or `null` for changes made by the app itself (a Stripe payment, a portal view) or through an [API key](api.md). `data` is the record as it stands when the event is sent out; for `client.deleted` it's the client as it was just before it was deleted.

`data` is an allowlist. It never includes portal links or tokens, portal passphrases, Stripe ids, e-signature data, internal notes, tax ids or credit settings.

### Who a webhook acts for

A webhook acts for the owner or admin who last saved it. If that person leaves the organization, is suspended or stops being an owner or admin, the webhook stops sending (the delivery log says why). Saving the webhook again, or rolling its secret, makes it act for you.

## Retries and the delivery log

A delivery succeeds when your URL answers with a `2xx` status within 10 seconds. Anything else is retried up to 7 more times with growing waits, then marked failed. Deliveries run in the background (Inngest), so a slow or failing URL never slows down or fails the change itself.

Delivery is **at least once**. Use `LWD-Event-Id` (or `id` in the body) to ignore an event you've already handled.

At most 3 deliveries go to one webhook at a time, so a bulk send doesn't hit your URL with hundreds of requests at once.

**Deliveries** shows the last 50 for each webhook: the event, the status, what your URL answered (first 1,000 characters) and the body that was sent. **Redeliver** sends an event again with the same event id and body. The log keeps 30 days. **Send test** and **Redeliver** are limited to 20 a minute per organization.

## Which URLs are allowed

So that webhooks can't be used to reach private systems, a URL must:

- start with `https://`, use the standard port (443) and have no user name or password in it;
- have a public host name: not `localhost`, a bare name like `intranet`, or a `.local`, `.internal`, `.lan`, `.home.arpa` or similar name;
- not be, or resolve to, a private, loopback, link-local (including cloud metadata at `169.254.169.254`), CGNAT, multicast or reserved IPv4 address, or any IPv6 address outside global unicast (`2000::/3`) or in its reserved blocks. IPv4-mapped, SIIT, NAT64 and 6to4 IPv6 addresses are judged by the IPv4 address inside them. If a host resolves to several addresses, all of them must be public.

A host that doesn't resolve and a host that resolves to a private address get the same error, so the check can't be used to find out which internal host names exist.

The host name is checked when you save the webhook and again when each delivery connects, inside the connection's own DNS lookup, so a host that later points at a private address is refused. Redirects are never followed: a `3xx` answer fails the delivery.

## Check the signature

Each delivery is signed with the webhook's secret. `LWD-Signature` holds the time it was signed (`t`) and the signature (`v1`): the hex HMAC-SHA256, keyed with the secret, of the timestamp, a full stop and the raw request body (`<t>.<body>`).

1. Split the header on `,` to get `t` and `v1`.
2. Compute HMAC-SHA256 of `` `${t}.${rawBody}` `` with your secret, as hex, and compare it to `v1` in constant time. Use the raw body as received: parsing and re-serialising the JSON changes it.
3. Refuse it if `t` is more than five minutes from now, so an old request can't be replayed.

Node.js:

```js
import { createHmac, timingSafeEqual } from "node:crypto";

export function verifyLwdWebhook(secret, header, rawBody) {
  const parts = Object.fromEntries(header.split(",").map((p) => p.split("=")));
  const t = Number(parts.t);
  if (!t || Math.abs(Date.now() / 1000 - t) > 300) return false;
  const expected = createHmac("sha256", secret).update(`${t}.${rawBody}`).digest();
  const given = Buffer.from(parts.v1 ?? "", "hex");
  return given.length === expected.length && timingSafeEqual(given, expected);
}
```

Python:

```python
import hashlib, hmac, time

def verify_lwd_webhook(secret: str, header: str, raw_body: bytes) -> bool:
    parts = dict(p.split("=", 1) for p in header.split(","))
    t = int(parts.get("t", "0"))
    if abs(time.time() - t) > 300:
        return False
    expected = hmac.new(secret.encode(), f"{t}.".encode() + raw_body, hashlib.sha256).hexdigest()
    return hmac.compare_digest(expected, parts.get("v1", ""))
```

## Zapier, Make and n8n

- **Zapier:** use **Webhooks by Zapier → Catch Hook** and paste its URL. To check the signature, use **Catch Raw Hook** and a **Code by Zapier** step with the Node.js check above.
- **Make:** add a **Webhooks → Custom webhook** trigger, paste its address, click **Run once**, then **Send test** here.
- **n8n:** add a **Webhook** node (POST, respond immediately) and use its Production URL. A self-hosted n8n needs a public https address.

Keep these URLs private: anyone who has one can send to it.

## Storage

Signing secrets are stored encrypted with the same keyring as payment gateway credentials (`GATEWAY_ENCRYPTION_KEY(S)`), so they rotate with it. Deleting a webhook deletes its delivery log.
