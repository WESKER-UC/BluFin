# 🌾 FoodTrace (college project)

Simple food supply-chain traceability, inspired by [FoodTraze](https://www.foodtraze.com/).
A farmer creates a batch, then the processor, distributor and retailer record their steps.
Anyone can trace a batch and **verify it against the blockchain** — no account needed on the
public QR page (`/trace`): scan or upload a product's QR code to see its journey and proof.

## Stack

| Part | Tool |
|---|---|
| Smart contract | Solidity (`contracts/FoodTrace.sol`) on a **local Hardhat node** |
| Backend | Flask + Flask-SQLAlchemy (psycopg driver) + web3.py (`app.py`) |
| Frontend | Plain HTML / CSS / JS (`static/`) — no frameworks |
| Database | Supabase Postgres (main reads & writes, keeps the app fast) |
| Auth | Clerk (sign-in required only for writing) |
| Frequent reads | Appwrite function `read-cache` with a 30 s cache in Appwrite TablesDB |

## How it works

- **Write:** signed-in user → Flask → computes a keccak256 *fingerprint* of the record →
  stamps it on the blockchain (`record(hash)`) → saves the record + fingerprint + tx hash in Supabase.
- **Read:** frontend → Appwrite function → returns cached batches (refreshed from Supabase at most every 30 s).
  Falls back to a direct Flask read if Appwrite is unavailable or right after a write.
- **Verify:** Flask recomputes each fingerprint from the Supabase rows and looks it up on-chain
  (`recordedAt(hash)`). Edited row → ❌ tampered. Chain reset → ⚠️ not on chain. Match → ✅ verified.
- **Public QR page:** every batch gets a QR code linking to `/trace?id=N`. Anyone can scan it
  (camera), upload a QR photo, or type a batch ID — no sign-in — to see where the product has
  reached and its blockchain verification. QR codes are generated **dynamically in Python**
  (`qrcode` lib): `GET /api/qr/<id>` returns a unique PNG per product, encoding `/trace?id=N`
  with the host the app was reached on (localhost or LAN IP), never cached.
  `GET /api/qr-all.zip` bundles every product's QR for printing labels. Decoding: `jsQR` (CDN).
- **Roles:** each user's role lives in Clerk `publicMetadata.role`. Flask enforces it server-side:
  only a **farmer** can create a batch; the Processed / Distributed / Retailed steps can only be
  recorded by a **processor / distributor / retailer** respectively (wrong role → 403).
  `scripts/setup-roles.py` assigns roles, creates demo users and prints OTP-free sign-in URLs.
- **Role requests + admin console (`/admin`):** signed-in users can request verification as a role
  (main page → "Role verification" card). Requests are stored in Supabase `role_requests`; an
  **admin** approves/rejects them on `/admin`, which also lists all Clerk users and can change or
  revoke supply-chain roles. Approving sets the user's Clerk role immediately. Every `/api/admin/*`
  call is role-checked server-side (non-admin → 403). Admins are created **only in the Clerk
  dashboard** (Users → Public metadata `{"role": "admin"}`) — the admin page is login-only,
  no self-signup, and the admin role cannot be granted through the app.

The contract is a ~15-line notary: `mapping(bytes32 => uint256) recordedAt`.

## Run it

```bat
:: terminal 1 - local blockchain (keep running)
npx hardhat node

:: terminal 2 - deploy contract (once, after the node is up)
npm run deploy

:: terminal 2 - backend (keep running)
.venv\Scripts\python.exe app.py
```

Open http://127.0.0.1:5000 — sign in with Clerk, create a batch, record steps, press **Verify on blockchain**.

First-time setup (already done on this machine): `npm install`, `python -m venv .venv` +
`pip install -r requirements.txt`, run `schema.sql` in Supabase, fill `.env` (see `.env.example`),
`node scripts/setup-appwrite.mjs` for the Appwrite cache table + function.

## Demo script

1. Sign in as the **farmer** (Clerk) → create batch "Organic Rice #1", origin "Green Valley Farm, Nashik".
2. Switch identity with the sign-in URLs from `.venv\Scripts\python.exe scripts\setup-roles.py`
   (farmer / processor / distributor / retailer demo accounts, no OTP). Record each step as its role:
   Processor (Pune) → Distributor (Mumbai) → Retailer (FreshMart). Wrong roles get a 403.
3. Sign out — tracing and **Verify on blockchain** still work (public).
4. Tamper demo: edit the batch's `details` in the Supabase table editor → Verify shows ❌ DATA TAMPERED.
   Restore the value → ✅ verified again.
5. Restart the Hardhat node → Verify shows ⚠️ not on chain (local chain state is gone) → `npm run deploy` + re-create data.
6. QR demo: open Trace on a batch → **Download QR (PNG)** → print it. On the public page
   (`/trace`, link "Scan a product" in the header) upload the QR image or scan it with a camera →
   the product journey + verification appears without signing in (**Verify on blockchain** button
   re-checks on demand). Note: a QR encoding `127.0.0.1` only opens on the same machine; for
   phones use the machine's LAN IP.
7. Admin demo: sign in as admin (URL from `setup-roles.py`, or your own dashboard-created admin)
   → `/admin`. A regular user sends a role request from the main page → approve it as admin →
   the user's role changes immediately; try revoking a role or rejecting a request too.

## Layout

```
app.py                  Flask backend (API + serves the frontend)
contracts/FoodTrace.sol blockchain notary
scripts/deploy.js       deploys contract, writes deployment.json
scripts/setup-appwrite.mjs  one-time Appwrite setup (cache table + function)
scripts/setup-roles.py  assign Clerk roles + print OTP-free sign-in URLs per role
appwrite-function/      cached-read function deployed to Appwrite
static/                 index.html, style.css, app.js (app) + trace.html, trace.js (public QR page)
                        + admin.html, admin.js (admin console: users, roles, verification requests)
schema.sql              Supabase tables (batches, steps, role_requests)
.env                    keys (never commit)
```

## Notes

- Local blockchain only — no real networks, no real money. Hardhat's accounts are publicly known test accounts.
- Appwrite cache lives in TablesDB (database `foodtrace`, table `cache`, row `batches`); the function
  uses its own API key variable so anonymous callers can still refresh the cache.
- Keys were shared during setup; rotate them before making anything public.
