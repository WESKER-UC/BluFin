const SUPPLY_ROLES = ["farmer", "processor", "distributor", "retailer"];

const $ = (id) => document.getElementById(id);
let cfg = null;
let me = null;
let authUiMode = null;

function esc(text) {
  const div = document.createElement("div");
  div.textContent = text ?? "";
  return div.innerHTML;
}

function show(text, ok) {
  const box = $("message");
  box.textContent = text;
  box.className = ok ? "ok" : "err";
  setTimeout(() => { box.textContent = ""; box.className = ""; }, 6000);
}

// Flask API helper - attaches the Clerk session token; the backend re-checks the admin role.
async function api(url, opts = {}) {
  const headers = { "Content-Type": "application/json" };
  if (window.Clerk && window.Clerk.session) {
    headers.Authorization = "Bearer " + (await window.Clerk.session.getToken());
  }
  const res = await fetch(url, { ...opts, headers });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || "Request failed");
  return data;
}

async function refresh() {
  const [users, reqs] = await busy("Loading…", () =>
    Promise.all([api("/api/admin/users"), api("/api/admin/role-requests")]));
  renderRequests(reqs.requests);
  renderUsers(users.users);
}

function renderRequests(reqs) {
  $("requests-table").innerHTML =
    `<tr><th>User</th><th>Wants role</th><th>Note</th><th>When</th><th>Status</th><th>Decision</th></tr>` +
    (reqs.length ? reqs.map((r) => `
      <tr>
        <td>${esc(r.email)}<br><small>${esc(r.user_id)}</small></td>
        <td><strong>${esc(r.requested_role)}</strong></td>
        <td>${esc(r.note) || "—"}</td>
        <td><small>${new Date(r.created_at).toLocaleString()}</small></td>
        <td><span class="badge req-${r.status}">${r.status}</span></td>
        <td>${r.status === "pending"
          ? `<button onclick="decide(${r.id}, 'approve')">Approve</button>
             <button class="danger" onclick="decide(${r.id}, 'reject')">Reject</button>`
          : `<small>by ${esc(String(r.decided_by || "").slice(0, 12))}…</small>`}</td>
      </tr>`).join("")
    : `<tr><td colspan="6">No requests yet.</td></tr>`);
}

function renderUsers(users) {
  $("users-table").innerHTML =
    `<tr><th>Email</th><th>Role</th><th>Change role</th></tr>` +
    users.map((u) => {
      const isAdminRow = u.role === "admin";
      const isMe = me && u.id === me.id;
      const controls = isAdminRow || isMe
        ? `<small>${isAdminRow ? "admin — manage in Clerk dashboard" : "this is you — manage in Clerk dashboard"}</small>`
        : `<select id="role-${u.id}">
             <option value="">— revoke (none) —</option>
             ${SUPPLY_ROLES.map((r) => `<option value="${r}" ${u.role === r ? "selected" : ""}>${r}</option>`).join("")}
           </select>
           <button onclick="setRole('${u.id}')">Save</button>`;
      return `
      <tr>
        <td>${esc(u.email)}<br><small>${esc(u.id)}</small></td>
        <td><span class="badge role-chip">${esc(u.role || "none")}</span></td>
        <td>${controls}</td>
      </tr>`;
    }).join("");
}

async function setRole(uid) {
  const role = $("role-" + uid).value || null;
  try {
    await busy("Updating role…", () =>
      api(`/api/admin/users/${uid}/role`, { method: "PATCH", body: JSON.stringify({ role }) }));
    show(role ? `Role set to ${role}.` : "Role revoked.", true);
    await refresh();
  } catch (e) {
    show(e.message, false);
  }
}

async function decide(rid, action) {
  try {
    await busy("Saving decision…", () =>
      api(`/api/admin/role-requests/${rid}/decide`, { method: "POST", body: JSON.stringify({ action }) }));
    show(action === "approve" ? "Approved — the user now has that role." : "Request rejected.", true);
    await refresh();
  } catch (e) {
    show(e.message, false);
  }
}

async function renderAuth() {
  const signedIn = !!(window.Clerk && window.Clerk.session);
  $("signin").hidden = signedIn;
  $("user").hidden = !signedIn;

  // Mount SignIn only when signed out (same reload-loop guard as the main app).
  const mode = signedIn ? "in" : "out";
  if (authUiMode !== mode) {
    authUiMode = mode;
    if (signedIn) {
      window.Clerk.unmountSignIn($("signin"));
      window.Clerk.mountUserButton($("user"));
    } else {
      window.Clerk.unmountUserButton($("user"));
      window.Clerk.mountSignIn($("signin"), {
        afterSignInUrl: window.location.origin + "/admin",
        afterSignUpUrl: window.location.origin + "/admin",
      });
    }
  }

  if (!signedIn) {
    me = null;
    $("admin-gate").hidden = true;
    $("admin-content").hidden = true;
    return;
  }
  try {
    me = await api("/api/me");
  } catch (e) {
    show(e.message, false);
    return;
  }
  const isAdmin = me.role === "admin";
  $("admin-gate").hidden = isAdmin;
  $("admin-content").hidden = !isAdmin;
  if (!isAdmin) {
    $("gate-text").textContent =
      `Signed in as ${me.email} (role: ${me.role || "none"}). Only admins can manage users and roles. ` +
      `Admins are created in the Clerk dashboard: Users → pick/create user → Public metadata → {"role": "admin"}.`;
    return;
  }
  await refresh();
}

async function init() {
  try {
    cfg = await (await fetch("/api/config")).json();
    await window.Clerk.load({
      publishableKey: cfg.clerkPublishableKey,
      clerkUICtor: window.__internal_ClerkUICtor,
    });
    window.Clerk.addListener(() => renderAuth());
    $("refresh-btn").onclick = () => refresh().catch((e) => show(e.message, false));
    await renderAuth();
  } finally {
    hideLoading();
  }
}

init().catch((e) => show("Startup problem: " + e.message, false));
