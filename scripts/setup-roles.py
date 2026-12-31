"""Assign supply-chain roles to Clerk users (re-runnable).

Roles live in each user's Clerk publicMetadata.role. Flask enforces:
  farmer -> create batch, processor -> stage 1, distributor -> stage 2, retailer -> stage 3.

Creates demo users if missing, sets roles, and prints single-use OTP-free sign-in URLs
(ticket strategy) so you can switch identity without email codes. Tickets expire (~30 days);
re-run this script any time for fresh URLs.

Run:  .venv\\Scripts\\python.exe scripts\\setup-roles.py
"""
import os

import requests
from dotenv import load_dotenv

load_dotenv()
API = "https://api.clerk.com/v1"
SK = {"Authorization": "Bearer " + os.environ["CLERK_SECRET_KEY"]}
APP = os.environ.get("APP_URL", "http://127.0.0.1:5000")

# The real account is the farmer; the other roles are demo accounts.
# NOTE: real admins should be created in the Clerk dashboard (Users -> create, then
# Public metadata {"role": "admin"}). This demo admin is created the same way via the
# Backend API so the /admin page can be tested without dashboard access.
ROLE_USERS = {
    "farmer": "jjeshurun845@gmail.com",
    "processor": "foodtrace.processor@example.com",
    "distributor": "foodtrace.distributor@example.com",
    "retailer": "foodtrace.retailer@example.com",
    "admin": "foodtrace.admin@example.com",
}
DEMO_PASSWORD = "FoodTrace#2026"

for role, email in ROLE_USERS.items():
    users = requests.get(API + "/users", headers=SK, params={"email_address": email}).json()
    if users:
        uid = users[0]["id"]
    else:
        r = requests.post(API + "/users", headers=SK, json={
            "email_address": [email], "password": DEMO_PASSWORD, "skip_password_checks": True,
        })
        r.raise_for_status()
        uid = r.json()["id"]
        print(f"created {role} user {uid}")
    r = requests.patch(API + f"/users/{uid}/metadata", headers=SK,
                       json={"public_metadata": {"role": role}})
    r.raise_for_status()
    token = requests.post(API + "/sign_in_tokens", headers=SK, json={"user_id": uid}).json()["token"]
    print(f"\n{role.upper()} ({email})\n  sign-in URL: {APP}/?__clerk_ticket={token}")

print("\nDone. Open a URL to sign in as that role (single-use, no OTP).")
