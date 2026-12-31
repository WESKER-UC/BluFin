const STAGES = ["Harvested", "Processed", "Distributed", "Retailed"];
const NEXT_ROLE = ["Processor", "Distributor", "Retailer"]; // role for stage 1, 2, 3

let cfg = null;
let batches = [];
let selectedId = null;

const $ = (id) => document.getElementById(id);

// Role comes from Clerk publicMetadata (assigned via scripts/setup-roles.py or the dashboard).
const myRole = () => (window.Clerk && window.Clerk.user && window.Clerk.user.publicMetadata.role) || null;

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

// Calls our Flask backend; attaches the Clerk sign-in token when signed in.
async function flask(url, body) {
  const headers = { "Content-Type": "application/json" };
  if (window.Clerk && window.Clerk.session) {
    headers.Authorization = "Bearer " + (await window.Clerk.session.getToken());
  }
  const res = await fetch(url, body ? { method: "POST", headers, body: JSON.stringify(body) } : { headers });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || "Request failed");
  return data;
}

// Direct read through Flask - used right after a write, or if Appwrite is not set up.
async function loadBatchesDirect() {
  const data = await flask("/api/batches");
  batches = data.batches;
  renderBatches();
  renderTrace();
}

// Frequent reads go through the Appwrite function (cached), not Supabase directly.
async function loadBatches() {
  if (!cfg.appwriteFunctionId || !cfg.appwriteProjectId) return loadBatchesDirect();
  try {
    const res = await fetch(cfg.appwriteEndpoint + "/functions/" + cfg.appwriteFunctionId + "/executions", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Appwrite-Project": cfg.appwriteProjectId },
      body: JSON.stringify({ async: false }),
    });
    const execution = await res.json();
    if (!res.ok) throw new Error(execution.message || "Appwrite read failed");
    const data = JSON.parse(execution.responseBody);
    if (data.error) throw new Error(data.error);
    batches = data.batches;
    renderBatches();
    renderTrace();
  } catch (e) {
    console.warn("Appwrite read failed, using direct read:", e);
    await loadBatchesDirect();
  }
}

function renderBatches() {
  if (!batches.length) {
    $("batches").innerHTML = "<p>No batches yet.</p>";
    return;
  }
  $("batches").innerHTML = batches.map((b) => `
    <div class="row">
      <div>
        <strong>#${b.id} ${esc(b.name)}</strong>
        <span class="badge s${b.stage}">${STAGES[b.stage]}</span><br>
        <small>${esc(b.details)} &middot; from ${esc(b.origin)}</small>
      </div>
      <button onclick="openTrace(${b.id})">Trace</button>
    </div>`).join("");
}

function openTrace(id) {
  selectedId = Number(id);
  renderTrace();
  $("trace-card").scrollIntoView({ behavior: "smooth" });
}

function renderTrace() {
  const b = batches.find((x) => Number(x.id) === selectedId);
  if (!b) {
    $("trace-card").hidden = true;
    return;
  }
  $("trace-card").hidden = false;
  $("trace-title").textContent = "#" + b.id + " " + b.name;
  $("batch-verify").innerHTML = "";

  const steps = [...(b.steps || [])].sort((a, c) => a.stage - c.stage);
  $("timeline").innerHTML = steps.map((s) => `
    <div class="step" id="step-${s.id}">
      <span class="badge s${s.stage}">${STAGES[s.stage]}</span>
      <strong>${esc(s.role)}</strong> at ${esc(s.location)}
      <div class="note">${esc(s.note)}</div>
      <small>${new Date(s.created_at).toLocaleString()}</small>
      <span class="verify-slot"></span>
    </div>`).join("");

  const signedIn = !!(window.Clerk && window.Clerk.session);
  const done = b.stage >= 3;
  const role = myRole();
  const canRecord = signedIn && !done && role === NEXT_ROLE[b.stage].toLowerCase();
  $("step-form").hidden = !canRecord;
  $("signin-hint").hidden = done || canRecord;
  if (!done) {
    $("next-stage").textContent = STAGES[b.stage + 1];
    $("step-role").textContent = NEXT_ROLE[b.stage];
    $("signin-hint").textContent = signedIn
      ? `The ${STAGES[b.stage + 1]} step must be recorded by a ${NEXT_ROLE[b.stage]} — you are signed in as ${role || "no role"}.`
      : "Sign in to record the next step.";
  }

  // QR is generated server-side in Python (/api/qr/N) - unique per product, uses the request host
  $("batch-qr").innerHTML = `<img src="/api/qr/${b.id}" alt="QR code for batch ${b.id}" width="180" height="180">`;
  $("public-link").href = "/trace?id=" + b.id;
}

async function verifyBatch() {
  try {
    const result = await busy("Checking blockchain…", () => flask("/api/verify/" + selectedId));
    const label = {
      verified: "verified on blockchain",
      tampered: "DATA TAMPERED",
      "not on chain": "not found on chain",
    };
    const stamp = result.batch.recordedAt
      ? ` <small>(stamped ${new Date(result.batch.recordedAt * 1000).toLocaleString()})</small>`
      : "";
    const vClass = (status) => "v-" + status.replace(/\s+/g, "-");
    $("batch-verify").innerHTML =
      `<span class="${vClass(result.batch.status)}">Batch record: ${label[result.batch.status]}</span>${stamp}`;
    for (const s of result.steps) {
      const slot = document.querySelector(`#step-${s.id} .verify-slot`);
      if (slot) slot.innerHTML = `<span class="${vClass(s.status)}">${label[s.status]}</span>`;
    }
  } catch (e) {
    show(e.message, false);
  }
}

$("create-form").onsubmit = async (e) => {
  e.preventDefault();
  const f = e.target.elements;
  try {
    await busy("Stamping on blockchain…", async () => {
      await flask("/api/batches", { name: f.name.value, details: f.details.value, origin: f.origin.value });
      e.target.reset();
      await loadBatchesDirect();
    });
    show("Batch created and stamped on the blockchain!", true);
  } catch (err) {
    show(err.message, false);
  }
};

$("step-form").onsubmit = async (e) => {
  e.preventDefault();
  const f = e.target.elements;
  try {
    await busy("Recording step…", async () => {
      await flask(`/api/batches/${selectedId}/steps`, {
        location: f.location.value, note: f.note.value,
      });
      e.target.reset();
      await loadBatchesDirect();
    });
    show("Step recorded and stamped on the blockchain!", true);
  } catch (err) {
    show(err.message, false);
  }
};

// --- Role verification requests (user side; admins decide on /admin) ---
async function loadMyRequests() {
  try {
    const data = await flask("/api/role-requests/mine");
    $("my-requests").innerHTML = data.requests.length
      ? "<h3>Your requests</h3>" + data.requests.map((r) => `
        <div class="row">
          <div>
            <strong>${esc(r.requested_role)}</strong> <span class="badge req-${r.status}">${r.status}</span><br>
            <small>${new Date(r.created_at).toLocaleString()}${r.note ? " · " + esc(r.note) : ""}</small>
          </div>
        </div>`).join("")
      : "";
  } catch { /* signed out or transient - card stays usable */ }
}

$("role-request-form").onsubmit = async (e) => {
  e.preventDefault();
  const f = e.target.elements;
  try {
    await busy("Sending request…", () => flask("/api/role-requests", { role: f.role.value, note: f.note.value }));
    show("Request sent — an admin will review it.", true);
    e.target.reset();
    await loadMyRequests();
  } catch (err) {
    show(err.message, false);
  }
};

let authUiMode = null; // which auth UI is currently mounted: "in" or "out"

function renderAuth() {
  const signedIn = !!(window.Clerk && window.Clerk.session);
  const role = myRole();
  $("signin").hidden = signedIn;
  $("user").hidden = !signedIn;
  $("role-chip").hidden = !signedIn;
  $("role-chip").textContent = "Role: " + (role ? role[0].toUpperCase() + role.slice(1) : "none");
  $("create-card").hidden = !signedIn || role !== "farmer";
  $("signin-hint-create").hidden = signedIn;
  $("create-role-hint").hidden = !signedIn || role === "farmer";
  $("create-role-hint").textContent =
    `You are signed in as ${role || "no role"} — only a farmer can create batches. Record steps on existing batches below.`;
  $("role-card").hidden = !signedIn;
  $("my-role").textContent = role || "none";

  // Mount SignIn ONLY when signed out. In single-session mode Clerk force-redirects
  // a mounted SignIn to afterSignInUrl whenever a session exists -> reload loop.
  const mode = signedIn ? "in" : "out";
  if (authUiMode !== mode) {
    authUiMode = mode;
    if (signedIn) {
      window.Clerk.unmountSignIn($("signin"));
      window.Clerk.mountUserButton($("user"));
      loadMyRequests();
    } else {
      window.Clerk.unmountUserButton($("user"));
      window.Clerk.mountSignIn($("signin"), {
        afterSignInUrl: window.location.origin + "/",
        afterSignUpUrl: window.location.origin + "/",
      });
    }
  }
  renderTrace();
}

async function init() {
  try {
    cfg = await (await fetch("/api/config")).json();
    // Clerk v6 ships UI separately (@clerk/ui); pass its constructor so mountSignIn works
    await window.Clerk.load({
      publishableKey: cfg.clerkPublishableKey,
      clerkUICtor: window.__internal_ClerkUICtor,
    });
    window.Clerk.addListener(() => renderAuth());
    renderAuth();
    $("qr-download").onclick = () => {
      if (selectedId != null) window.location.href = "/api/qr/" + selectedId;
    };
    await busy("Loading batches…", loadBatches);
  } finally {
    hideLoading();
  }
}

init().catch((e) => show("Startup problem: " + e.message, false));
