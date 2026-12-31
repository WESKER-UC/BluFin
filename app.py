import io
import json
import os
import zipfile
from pathlib import Path

import jwt
import qrcode
import requests
from dotenv import load_dotenv
from flask import Flask, jsonify, request, send_file, send_from_directory
from flask_sqlalchemy import SQLAlchemy
from web3 import Web3

load_dotenv()

STAGES = ["Harvested", "Processed", "Distributed", "Retailed"]

# Which Clerk role (publicMetadata.role) may record each stage. Batch creation = farmer.
ROLE_FOR_STAGE = {1: "processor", 2: "distributor", 3: "retailer"}
SUPPLY_ROLES = ["farmer", "processor", "distributor", "retailer"]  # grantable via the admin page
# "admin" role is granted ONLY in the Clerk dashboard, never through the app.

required = ["DATABASE_URL", "CLERK_JWKS_URL", "CLERK_SECRET_KEY"]
missing = [k for k in required if not os.environ.get(k)]
if missing:
    raise SystemExit("Missing in .env: " + ", ".join(missing) + " (copy .env.example to .env)")

FRONTEND_DIR = Path(__file__).parent / "static"

app = Flask(__name__)  # automatically serves files from static/

w3 = Web3(Web3.HTTPProvider(os.environ.get("HARDHAT_RPC", "http://127.0.0.1:8545")))

# deployment.json is written by scripts/deploy.js
deployment_file = Path(__file__).parent / "deployment.json"
if not deployment_file.exists():
    raise SystemExit("deployment.json not found. Run 'npm run deploy' first.")
info = json.loads(deployment_file.read_text())
contract = w3.eth.contract(address=info["address"], abi=info["abi"])
server_account = w3.eth.accounts[0]  # Hardhat account the app uses to stamp records

jwks_cache = None

# --- Database: Flask-SQLAlchemy over the same Supabase Postgres (psycopg driver) ---
# Tables already exist (schema.sql is the source of truth) - models map them, never create them.
app.config["SQLALCHEMY_DATABASE_URI"] = os.environ["DATABASE_URL"].replace(
    "postgresql://", "postgresql+psycopg://", 1)
app.config["SQLALCHEMY_TRACK_MODIFICATIONS"] = False
db = SQLAlchemy(app)


class Batch(db.Model):
    __tablename__ = "batches"
    id = db.Column(db.BigInteger, primary_key=True)
    name = db.Column(db.Text, nullable=False)
    details = db.Column(db.Text, nullable=False, server_default="")
    origin = db.Column(db.Text, nullable=False)
    stage = db.Column(db.Integer, nullable=False, server_default="0")
    created_by = db.Column(db.Text, nullable=False)
    record_hash = db.Column(db.Text, nullable=False)
    tx_hash = db.Column(db.Text, nullable=False)
    created_at = db.Column(db.DateTime(timezone=True), nullable=False, server_default=db.text("now()"))


class Step(db.Model):
    __tablename__ = "steps"
    id = db.Column(db.BigInteger, primary_key=True)
    batch_id = db.Column(db.BigInteger, db.ForeignKey("batches.id"), nullable=False)
    stage = db.Column(db.Integer, nullable=False)
    role = db.Column(db.Text, nullable=False)
    location = db.Column(db.Text, nullable=False)
    note = db.Column(db.Text, nullable=False, server_default="")
    created_by = db.Column(db.Text, nullable=False)
    record_hash = db.Column(db.Text, nullable=False)
    tx_hash = db.Column(db.Text, nullable=False)
    created_at = db.Column(db.DateTime(timezone=True), nullable=False, server_default=db.text("now()"))


class RoleRequest(db.Model):
    __tablename__ = "role_requests"
    id = db.Column(db.BigInteger, primary_key=True)
    user_id = db.Column(db.Text, nullable=False)
    email = db.Column(db.Text, nullable=False, server_default="")
    requested_role = db.Column(db.Text, nullable=False)
    note = db.Column(db.Text, nullable=False, server_default="")
    status = db.Column(db.Text, nullable=False, server_default="pending")
    decided_by = db.Column(db.Text)
    decided_at = db.Column(db.DateTime(timezone=True))
    created_at = db.Column(db.DateTime(timezone=True), nullable=False, server_default=db.text("now()"))


def row_dict(obj):
    """Model row -> plain dict (same shape the API/JSON and fingerprint helpers expect)."""
    return {c.name: getattr(obj, c.name) for c in obj.__table__.columns}


def clerk_user_id():
    """Check the Clerk sign-in token from the Authorization header, return the user id."""
    global jwks_cache
    token = request.headers.get("Authorization", "").replace("Bearer ", "")
    if not token:
        return None
    if jwks_cache is None:
        jwks_cache = requests.get(os.environ["CLERK_JWKS_URL"]).json()
    header = jwt.get_unverified_header(token)
    key = next(k for k in jwks_cache["keys"] if k["kid"] == header["kid"])
    payload = jwt.decode(token, jwt.PyJWK(key).key, algorithms=["RS256"], options={"verify_aud": False})
    return payload["sub"]


def clerk_user(user_id):
    """Full Clerk user record via Backend API (secret key - never exposed to the browser)."""
    r = requests.get(
        f"https://api.clerk.com/v1/users/{user_id}",
        headers={"Authorization": "Bearer " + os.environ["CLERK_SECRET_KEY"]},
        timeout=10,
    )
    r.raise_for_status()
    return r.json()


def clerk_user_role(user_id):
    """Role from the user's Clerk publicMetadata (set via dashboard, admin page or setup-roles.py)."""
    return (clerk_user(user_id).get("public_metadata") or {}).get("role")


def primary_email(u):
    emails = u.get("email_addresses") or []
    return next((e["email_address"] for e in emails if e["id"] == u.get("primary_email_address_id")),
                emails[0]["email_address"] if emails else "")


def admin_or_error():
    """(user_id, None) when the caller is an admin, else (None, error response)."""
    try:
        user = clerk_user_id()
    except Exception:
        return None, (jsonify(error="Invalid sign-in token"), 401)
    if not user:
        return None, (jsonify(error="Sign in first"), 401)
    try:
        role = clerk_user_role(user)
    except Exception:
        return None, (jsonify(error="Could not check your role"), 502)
    if role != "admin":
        return None, (jsonify(error="Admins only"), 403)
    return user, None


def fingerprint(fields):
    """keccak256 of the record's important fields - this is what goes on-chain."""
    h = Web3.keccak(text=json.dumps(fields, sort_keys=True, separators=(",", ":"))).hex()
    return h if h.startswith("0x") else "0x" + h  # hexbytes versions differ on the 0x prefix


def to_bytes32(hash_hex):
    return bytes.fromhex(hash_hex.removeprefix("0x"))


def batch_hash(row):
    # stage is NOT included: it changes as steps are added
    return fingerprint({"name": row["name"], "details": row["details"],
                        "origin": row["origin"], "created_by": row["created_by"]})


def step_hash(row):
    return fingerprint({"batch_id": row["batch_id"], "stage": row["stage"], "role": row["role"],
                        "location": row["location"], "note": row["note"], "created_by": row["created_by"]})


def stamp_on_chain(hash_hex):
    tx = contract.functions.record(to_bytes32(hash_hex)).transact({"from": server_account})
    w3.eth.wait_for_transaction_receipt(tx)
    return tx.hex()


@app.get("/")
def home():
    return send_from_directory(FRONTEND_DIR, "index.html")


@app.get("/trace")
def trace_page():
    # Public product page - QR codes link here (/trace?id=N), no sign-in needed
    return send_from_directory(FRONTEND_DIR, "trace.html")


def qr_png(text):
    buf = io.BytesIO()
    qrcode.make(text).save(buf, format="PNG")
    return buf.getvalue()


@app.get("/api/qr/<int:bid>")
def batch_qr(bid):
    """Unique QR per product, generated on the fly. Encodes the public trace URL using the
    host the app was reached on (so LAN-IP access produces phone-scannable codes)."""
    if db.session.get(Batch, bid) is None:
        return jsonify(error="Unknown batch"), 404
    url = request.host_url.rstrip("/") + f"/trace?id={bid}"
    resp = send_file(io.BytesIO(qr_png(url)), mimetype="image/png",
                     download_name=f"foodtrace-batch-{bid}.png")
    # never cache: the QR must match the host the app is currently reached on (localhost vs LAN IP)
    resp.headers["Cache-Control"] = "no-store"
    return resp


@app.get("/api/qr-all.zip")
def all_qrs():
    """Every product's QR code in one ZIP - handy for printing labels."""
    ids = db.session.execute(db.select(Batch.id).order_by(Batch.id)).scalars().all()
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as z:
        for bid in ids:
            url = request.host_url.rstrip("/") + f"/trace?id={bid}"
            z.writestr(f"foodtrace-batch-{bid}.png", qr_png(url))
    buf.seek(0)
    return send_file(buf, mimetype="application/zip", download_name="foodtrace-qr-codes.zip")


@app.get("/api/config")
def config():
    # Public values the frontend needs (never send secret keys here)
    return jsonify(
        clerkPublishableKey=os.environ.get("CLERK_PUBLISHABLE_KEY", ""),
        appwriteEndpoint=os.environ.get("APPWRITE_ENDPOINT", ""),
        appwriteProjectId=os.environ.get("APPWRITE_PROJECT_ID", ""),
        appwriteFunctionId=os.environ.get("APPWRITE_FUNCTION_ID", ""),
    )


@app.get("/api/batches")
def list_batches():
    # Direct read - used right after a write, or when Appwrite is not configured
    batches = [row_dict(b) for b in db.session.execute(db.select(Batch).order_by(Batch.id)).scalars()]
    steps = [row_dict(s) for s in db.session.execute(db.select(Step).order_by(Step.id)).scalars()]
    for b in batches:
        b["steps"] = [s for s in steps if s["batch_id"] == b["id"]]
    return jsonify(batches=batches)


@app.post("/api/batches")
def create_batch():
    try:
        user = clerk_user_id()
    except Exception:
        return jsonify(error="Invalid sign-in token"), 401
    if not user:
        return jsonify(error="Sign in first"), 401

    try:
        role = clerk_user_role(user)
    except Exception:
        return jsonify(error="Could not check your role"), 502
    if role != "farmer":
        return jsonify(error=f"Only a farmer can create a batch (your role: {role or 'none'})"), 403

    data = request.get_json()
    row = {
        "name": (data.get("name") or "").strip(),
        "details": (data.get("details") or "").strip(),
        "origin": (data.get("origin") or "").strip(),
        "stage": 0,
        "created_by": user,
    }
    if not row["name"] or not row["origin"]:
        return jsonify(error="Name and origin are required"), 400
    try:
        row["record_hash"] = batch_hash(row)
        row["tx_hash"] = stamp_on_chain(row["record_hash"])
        db.session.add(Batch(**row))
        db.session.commit()
    except Exception as e:
        db.session.rollback()
        return jsonify(error=str(e)), 400
    return jsonify(ok=True)


@app.post("/api/batches/<int:bid>/steps")
def add_step(bid):
    try:
        user = clerk_user_id()
    except Exception:
        return jsonify(error="Invalid sign-in token"), 401
    if not user:
        return jsonify(error="Sign in first"), 401

    try:
        batch = db.session.get(Batch, bid)
        if batch is None:
            return jsonify(error="Unknown batch"), 404
        if batch.stage >= 3:
            return jsonify(error="Batch already reached retail"), 400

        next_stage = batch.stage + 1
        required_role = ROLE_FOR_STAGE[next_stage]
        try:
            role = clerk_user_role(user)
        except Exception:
            return jsonify(error="Could not check your role"), 502
        if role != required_role:
            return jsonify(error=f"Step {STAGES[next_stage]} must be recorded by a {required_role} "
                                 f"(your role: {role or 'none'})"), 403

        data = request.get_json()
        row = {
            "batch_id": bid,
            "stage": next_stage,
            "role": required_role.capitalize(),  # derived server-side, never trusted from the client
            "location": (data.get("location") or "").strip(),
            "note": (data.get("note") or "").strip(),
            "created_by": user,
        }
        if not row["location"]:
            return jsonify(error="Location is required"), 400
        row["record_hash"] = step_hash(row)
        row["tx_hash"] = stamp_on_chain(row["record_hash"])
        db.session.add(Step(**row))
        batch.stage = row["stage"]
        db.session.commit()
    except Exception as e:
        db.session.rollback()
        return jsonify(error=str(e)), 400
    return jsonify(ok=True)


@app.get("/api/verify/<int:bid>")
def verify(bid):
    """Recompute each record's fingerprint from Supabase and check it against the blockchain."""
    batch_obj = db.session.get(Batch, bid)
    if batch_obj is None:
        return jsonify(error="Unknown batch"), 404
    batch = row_dict(batch_obj)
    steps = [row_dict(s) for s in db.session.execute(
        db.select(Step).where(Step.batch_id == bid).order_by(Step.id)).scalars()]

    def check(row, hash_fn):
        h = hash_fn(row)
        recorded_at = contract.functions.recordedAt(to_bytes32(h)).call()
        if h != row["record_hash"]:
            status = "tampered"        # database row was edited after stamping
        elif recorded_at == 0:
            status = "not on chain"    # e.g. local blockchain was restarted
        else:
            status = "verified"
        return {"id": row["id"], "status": status, "recordedAt": recorded_at}

    return jsonify(batch=check(batch, batch_hash), steps=[check(s, step_hash) for s in steps])


@app.get("/admin")
def admin_page():
    # Admin console - the page itself is public HTML; every /api/admin/* call is role-checked
    return send_from_directory(FRONTEND_DIR, "admin.html")


@app.get("/api/me")
def me():
    try:
        user = clerk_user_id()
    except Exception:
        return jsonify(error="Invalid sign-in token"), 401
    if not user:
        return jsonify(error="Sign in first"), 401
    try:
        u = clerk_user(user)
    except Exception:
        return jsonify(error="Could not reach Clerk"), 502
    return jsonify(id=user, email=primary_email(u), role=(u.get("public_metadata") or {}).get("role"))


@app.post("/api/role-requests")
def request_role():
    """Signed-in user asks to be verified as a supply-chain role; an admin decides."""
    try:
        user = clerk_user_id()
    except Exception:
        return jsonify(error="Invalid sign-in token"), 401
    if not user:
        return jsonify(error="Sign in first"), 401
    data = request.get_json()
    role = (data.get("role") or "").strip().lower()
    if role not in SUPPLY_ROLES:
        return jsonify(error="Pick a role: " + ", ".join(SUPPLY_ROLES)), 400
    try:
        u = clerk_user(user)
    except Exception:
        return jsonify(error="Could not reach Clerk"), 502
    if (u.get("public_metadata") or {}).get("role") == role:
        return jsonify(error=f"You already have the {role} role"), 400
    pending = db.session.execute(
        db.select(RoleRequest.id).where(RoleRequest.user_id == user,
                                        RoleRequest.status == "pending")).first()
    if pending:
        return jsonify(error="You already have a pending request - wait for an admin decision"), 400
    db.session.add(RoleRequest(user_id=user, email=primary_email(u), requested_role=role,
                               note=(data.get("note") or "").strip()))
    db.session.commit()
    return jsonify(ok=True)


@app.get("/api/role-requests/mine")
def my_requests():
    try:
        user = clerk_user_id()
    except Exception:
        return jsonify(error="Invalid sign-in token"), 401
    if not user:
        return jsonify(error="Sign in first"), 401
    rows = [row_dict(r) for r in db.session.execute(
        db.select(RoleRequest).where(RoleRequest.user_id == user)
        .order_by(RoleRequest.id.desc())).scalars()]
    return jsonify(requests=rows)


@app.get("/api/admin/users")
def admin_users():
    _, err = admin_or_error()
    if err:
        return err
    r = requests.get(
        "https://api.clerk.com/v1/users",
        headers={"Authorization": "Bearer " + os.environ["CLERK_SECRET_KEY"]},
        params={"limit": 100, "order_by": "-created_at"}, timeout=10)
    r.raise_for_status()
    users = [{"id": u["id"], "email": primary_email(u) or "(no email)",
              "role": (u.get("public_metadata") or {}).get("role"),
              "created_at": u.get("created_at")} for u in r.json()]
    return jsonify(users=users)


@app.patch("/api/admin/users/<uid>/role")
def admin_set_role(uid):
    admin, err = admin_or_error()
    if err:
        return err
    if uid == admin:
        return jsonify(error="Change your own account in the Clerk dashboard, not here"), 400
    role = request.get_json().get("role")
    if role is not None and role not in SUPPLY_ROLES:
        return jsonify(error="Role must be one of " + ", ".join(SUPPLY_ROLES) + " or null (revoke)"), 400
    r = requests.patch(
        f"https://api.clerk.com/v1/users/{uid}/metadata",
        headers={"Authorization": "Bearer " + os.environ["CLERK_SECRET_KEY"]},
        json={"public_metadata": {"role": role}}, timeout=10)
    if r.status_code == 404:
        return jsonify(error="Unknown user"), 404
    r.raise_for_status()
    return jsonify(ok=True, role=role)


@app.get("/api/admin/role-requests")
def admin_requests():
    _, err = admin_or_error()
    if err:
        return err
    rows = [row_dict(r) for r in db.session.execute(
        db.select(RoleRequest).order_by(RoleRequest.id.desc())).scalars()]
    return jsonify(requests=rows)


@app.post("/api/admin/role-requests/<int:rid>/decide")
def admin_decide(rid):
    admin, err = admin_or_error()
    if err:
        return err
    action = (request.get_json().get("action") or "").lower()
    if action not in ("approve", "reject"):
        return jsonify(error="action must be approve or reject"), 400
    req = db.session.get(RoleRequest, rid)
    if req is None:
        return jsonify(error="Unknown request"), 404
    if req.status != "pending":
        return jsonify(error=f"Already {req.status}"), 400
    if action == "approve":
        r = requests.patch(
            f"https://api.clerk.com/v1/users/{req.user_id}/metadata",
            headers={"Authorization": "Bearer " + os.environ["CLERK_SECRET_KEY"]},
            json={"public_metadata": {"role": req.requested_role}}, timeout=10)
        if r.status_code == 404:
            return jsonify(error="Requesting user no longer exists in Clerk"), 404
        r.raise_for_status()
    req.status = "approved" if action == "approve" else "rejected"
    req.decided_by = admin
    req.decided_at = db.func.now()
    db.session.commit()
    return jsonify(ok=True)


if __name__ == "__main__":
    app.run(port=5000, debug=True)
