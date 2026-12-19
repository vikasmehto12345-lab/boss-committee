# Boss Committee

This package contains a static customer/admin website and a Cloudflare Worker backend. The website supports customer membership requests, a PIN-free admin login using a six-digit email OTP, approval/settlement workflows, and an admin-managed bidding room. The same Worker also supports a Meta WhatsApp Cloud API webhook with:

- `REPORT` — active pool count, pending approvals, and outstanding installments.
- `APPROVE <REQ-NO>` — approves a pending `committee_requests` document and creates an active member with a pool/cycle-specific registration code.
- `PAID <Member Name>` — marks the member's oldest due ledger installment as paid.
- `REMIND ALL DUE` — sends approved WhatsApp template reminders to members with dues.
- `HELP` — lists commands.

Only the configured admin WhatsApp number can issue commands. The webhook also validates Meta's HMAC signature and ignores duplicate message IDs.

## Website and admin access

- The customer panel is public. It submits membership requests to the Worker; Aadhaar numbers are AES-GCM encrypted before being written to Firestore.
- The admin panel accepts an email OTP only for the address configured in the Worker as `ADMIN_EMAIL`. Codes expire after 10 minutes, can be attempted five times, and are limited to one email per minute. Successful sessions expire after six hours.
- Configure Resend with a verified sender address. Set a high-entropy `PII_ENCRYPTION_KEY`, `OTP_HMAC_SECRET`, and `SESSION_SECRET` as Worker secrets. Keep backups of the encryption key in a secure password manager; losing it makes stored Aadhaar numbers unreadable.
- Customer photo and Aadhaar-file selectors provide local previews only; those files are not uploaded or persisted. Do not collect documents through this page until a private Storage bucket and authenticated upload flow have been configured.
- The bidding panel accepts bids only from the admin on the first day of the month in India Standard Time. The current implementation selects the highest recorded bid; verify this winner rule against the committee's written rules before using it for payouts.

## Publish the website on GitHub Pages

1. Put `index.html`, `worker.js`, `firestore.rules`, and this guide in a GitHub repository.
2. Deploy the Worker first (steps below) and copy its base URL, such as `https://boss-committee-api.<account>.workers.dev`.
3. In `index.html`, replace the `YOUR-WORKER` value in the `api-base-url` meta tag with that Worker base URL.
4. In the Worker, set `ALLOWED_ORIGIN` to the exact Pages origin (for example `https://<owner>.github.io`; do not include a path).
5. In GitHub, open **Settings → Pages**, choose **Deploy from a branch**, select `main` and `/(root)`, then save. GitHub Pages will publish `index.html` from the repository root.
6. Open the published URL and test a customer request and admin OTP sign-in. The custom QR standee points to the current page URL with `?tab=join`.

The Worker URL and Pages URL are intentionally configurable; this source does not contain cloud credentials. The app brand shown in the page is **Boss Committee**.

## Firestore data expected

Create these collections and fields in the Firebase project:

- `pools`: `status` (`active` for active pools).
- `committee_requests`: document ID is the request number (for example `REQ-2026-001`); fields include `status` (`pending`), `name`, `fatherName`, `aadhaarEncrypted`, `address`, `mobile`, `whatsapp`, `poolId` (for example `P100` for a ₹1,00,000 pool), and optionally `cycleId` and `monthlyInstallment`.
- `members`: created by `APPROVE`; member documents contain `name`, `mobile`, `whatsapp`, `poolId`, `cycleId`, `registrationCode`, `monthlyInstallment`, and `status`.
- `ledger`: each installment has `memberId` matching the member document ID, `memberName`, `month`, `amount`, and `status` (`due`, `pending`, `overdue`, or `paid`).
- `pool_counters`: created on first approval, keyed by `<poolId>-<cycleId>`. Codes increment within each pool cycle.
- `processed_messages`: internal idempotency records created by the Worker.

The Worker uses Firestore's REST API with a Google service account. Deploy `firestore.rules` as shown below; all browser/client access is denied. Never put the service account key or WhatsApp access token in a browser app or public repository.

## 1. Configure Firebase / Google Cloud

1. Create a Firebase project and enable Cloud Firestore.
2. In Google Cloud Console, enable the **Cloud Firestore API**.
3. Create a dedicated service account for this Worker and grant only the Firestore access it needs (for example, **Cloud Datastore User**). Create a JSON key and keep it private.
4. Publish `firestore.rules` in Firebase Console → Firestore Database → Rules. The Worker service account bypasses these client rules; browser clients cannot read or write committee data.
5. Ensure your documents follow the field shapes above. The approval flow expects each request's Firestore document ID to exactly match its request number.

## 2. Configure WhatsApp Cloud API

1. Set up a Meta app with the WhatsApp product and a WhatsApp Business phone number.
2. In the WhatsApp API setup, note the **Phone Number ID** and create a long-lived access token with the required `whatsapp_business_messaging` permission.
3. Configure an HTTPS webhook URL ending in `/webhook`. Set a strong random verify token; subscribe the webhook to the `messages` field.
4. Set the Meta app secret in the Worker. The Worker checks `X-Hub-Signature-256` on every POST.
5. The configured admin number defaults to India country code plus `7065965752` (`917065965752`). Ensure that number is permitted to message the WhatsApp Business number.
6. Create and get approval for WhatsApp message templates for installment reminders and payment receipts. The templates should have three body parameters in this order: member name, installment month, amount. Set the corresponding Worker template names. Template messages are required for business-initiated messages outside WhatsApp's customer-service window.

## 3. Deploy the Worker

Install Wrangler and authenticate:

```sh
npm install --global wrangler
wrangler login
```

From this directory, set the Worker secrets (Wrangler prompts for each value):

```sh
wrangler secret put FIREBASE_PROJECT_ID
wrangler secret put GCP_SERVICE_ACCOUNT_EMAIL
wrangler secret put GCP_PRIVATE_KEY
wrangler secret put ADMIN_EMAIL
wrangler secret put RESEND_API_KEY
wrangler secret put OTP_FROM_EMAIL
wrangler secret put OTP_HMAC_SECRET
wrangler secret put SESSION_SECRET
wrangler secret put PII_ENCRYPTION_KEY
wrangler secret put ALLOWED_ORIGIN
wrangler secret put WA_PHONE_NUMBER_ID
wrangler secret put WA_ACCESS_TOKEN
wrangler secret put GRAPH_API_VERSION
wrangler secret put WA_VERIFY_TOKEN
wrangler secret put META_APP_SECRET
wrangler secret put ADMIN_WA_NUMBER
wrangler secret put WA_DUE_TEMPLATE_NAME
wrangler secret put WA_RECEIPT_TEMPLATE_NAME
wrangler secret put WA_TEMPLATE_LANGUAGE
```

Set `ADMIN_WA_NUMBER` to digits only, including country code (India example: `917065965752`). Set the private key to the service account's PEM value; Wrangler stores it as a secret. The optional template names can be omitted if those customer messages are not needed. `WA_TEMPLATE_LANGUAGE` defaults to `en` if unset.

Set `GRAPH_API_VERSION` to a currently supported version from Meta's Graph API documentation (for example, in the form `vNN.0`).

For the website, `ADMIN_EMAIL` is the only address permitted to request an OTP. `OTP_FROM_EMAIL` must be a sender identity verified by Resend. Generate independent random secrets for `OTP_HMAC_SECRET`, `SESSION_SECRET`, and `PII_ENCRYPTION_KEY`; never reuse the WhatsApp token or service-account key for these values. `ALLOWED_ORIGIN` must exactly match the published site origin. Configure the WhatsApp secrets only if the WhatsApp bot is being enabled.

Deploy:

```sh
wrangler deploy worker.js --name boss-committee-api
```

Use the resulting `https://<worker-name>.<account>.workers.dev/webhook` as the Meta callback URL and enter the exact `WA_VERIFY_TOKEN` value in Meta's webhook setup. Test `https://<worker-name>.<account>.workers.dev/health`; it should return `{"status":"ok"}`.

## 4. Smoke-test commands

From the authorized WhatsApp number, send:

```text
HELP
REPORT
APPROVE REQ-2026-001
PAID Example Member
REMIND ALL DUE
```

`PAID` requires a unique active member name and records the oldest outstanding installment. If duplicate member names exist, it refuses to guess. `APPROVE` generates sequential codes such as `BC-P100-001` and increments independently per pool and cycle. For a new committee cycle, use a new `cycleId` on incoming requests (or let it default to the current UTC year).

## Operational notes

- The webhook acknowledges Meta promptly and performs processing in the Worker background. Inspect Cloudflare Worker logs if a command reports failure.
- `REPORT` reads all documents in the `pools`, `committee_requests`, and `ledger` collections. Keep these operational collections sized for this workload; use Firestore indexes/filtered queries if they grow substantially.
- Commands and customer messages are subject to Meta's WhatsApp policies, approved-template requirements, and account limits.
- Protect Aadhaar numbers, photos, and other personal data with a lawful retention policy and restricted service-account access. Do not store such data in webhook logs.
- This automation records payments as reported by an administrator; it does not verify bank transfers or authorize financial transactions.
