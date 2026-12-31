const STAGES = ["Harvested", "Processed", "Distributed", "Retailed"];

const $ = (id) => document.getElementById(id);

let cfg = null;
let current = null;
let stream = null;
let scanning = false;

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

const VERIFY_LABEL = {
  verified: "verified on blockchain",
  tampered: "DATA TAMPERED",
  "not on chain": "not found on chain",
};
const vClass = (status) => "v-" + status.replace(/\s+/g, "-");

// Reads go through the Appwrite cache (project convention), with a direct Flask fallback.
async function fetchBatches(direct = false) {
  if (!direct && cfg.appwriteFunctionId && cfg.appwriteProjectId) {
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
      return data.batches;
    } catch (e) {
      console.warn("Appwrite read failed, using direct read:", e);
    }
  }
  const res = await fetch("/api/batches");
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || "Request failed");
  return data.batches;
}

async function loadBatch(id) {
  await busy("Looking up product…", async () => {
    id = Number(id);
    let batches = await fetchBatches();
    let b = batches.find((x) => Number(x.id) === id);
    if (!b) {
      // cache can lag up to 30 s behind a fresh write - retry directly once
      batches = await fetchBatches(true);
      b = batches.find((x) => Number(x.id) === id);
    }
    if (!b) {
      show("No batch with ID " + id + " exists.", false);
      return;
    }
    current = b;
    renderProduct();
    await verifyCurrent();
    $("product-card").scrollIntoView({ behavior: "smooth" });
  });
}

function renderProduct() {
  const b = current;
  $("product-card").hidden = false;
  $("product-title").textContent = "#" + b.id + " " + b.name;
  $("product-meta").textContent = (b.details ? b.details + " · " : "") + "from " + b.origin;
  $("product-reached").innerHTML =
    `Reached: <span class="badge s${b.stage}">${STAGES[b.stage]}</span>` +
    (b.stage >= 3 ? " — journey complete" : ` (next: ${STAGES[b.stage + 1]})`);
  $("batch-verify").innerHTML = "";

  const steps = [...(b.steps || [])].sort((a, c) => a.stage - c.stage);
  $("timeline").innerHTML = `
    <div class="step">
      <span class="badge s0">Harvested</span>
      <strong>Batch created</strong> at ${esc(b.origin)}
      <div class="note">${esc(b.details)}</div>
      <small>${new Date(b.created_at).toLocaleString()}</small>
    </div>` + steps.map((s) => `
    <div class="step" id="step-${s.id}">
      <span class="badge s${s.stage}">${STAGES[s.stage]}</span>
      <strong>${esc(s.role)}</strong> at ${esc(s.location)}
      <div class="note">${esc(s.note)}</div>
      <small>${new Date(s.created_at).toLocaleString()} · recorded by ${esc(String(s.created_by).slice(0, 12))}…</small>
      <span class="verify-slot"></span>
    </div>`).join("");

  // QR is generated server-side in Python (/api/qr/N) - unique per product, uses the request host
  $("product-qr").innerHTML = `<img src="/api/qr/${b.id}" alt="QR code for batch ${b.id}" width="180" height="180">`;
}

// Verification always goes straight to Flask (fresh on-chain check, never cached).
async function verifyCurrent() {
  try {
    const result = await busy("Checking blockchain…", async () => {
      const res = await fetch("/api/verify/" + current.id);
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Verification failed");
      return data;
    });
    const stamp = result.batch.recordedAt
      ? ` <small>(stamped ${new Date(result.batch.recordedAt * 1000).toLocaleString()})</small>`
      : "";
    $("batch-verify").innerHTML =
      `<span class="${vClass(result.batch.status)}">Batch record: ${VERIFY_LABEL[result.batch.status]}</span>${stamp}`;
    for (const s of result.steps) {
      const slot = document.querySelector(`#step-${s.id} .verify-slot`);
      if (slot) slot.innerHTML = `<span class="${vClass(s.status)}">${VERIFY_LABEL[s.status]}</span>`;
    }
  } catch (e) {
    show(e.message, false);
  }
}

// --- QR input handling -----------------------------------------------------

// Accepts a FoodTrace public URL (.../trace?id=N), any URL with ?id=/?batch=, or a plain ID.
function idFromQr(text) {
  const t = (text || "").trim();
  if (/^\d+$/.test(t)) return Number(t);
  try {
    const u = new URL(t);
    const id = u.searchParams.get("id") || u.searchParams.get("batch");
    if (id && /^\d+$/.test(id)) return Number(id);
  } catch { /* not a URL */ }
  return null;
}

function handleDecoded(text) {
  const id = idFromQr(text);
  if (id == null) {
    show("This QR code is not a FoodTrace product link.", false);
    return;
  }
  loadBatch(id).catch((e) => show(e.message, false));
}

async function startCamera() {
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    show("Camera is not supported in this browser. Upload a QR image instead.", false);
    return;
  }
  try {
    stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: "environment" } });
  } catch (e) {
    show("Camera access failed: " + e.message + ". You can upload a QR image instead.", false);
    return;
  }
  $("camera-box").hidden = false;
  const video = $("camera-video");
  video.srcObject = stream;
  await video.play();
  scanning = true;
  const canvas = document.createElement("canvas");
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  const tick = () => {
    if (!scanning) return;
    if (video.readyState === video.HAVE_ENOUGH_DATA) {
      canvas.width = video.videoWidth;
      canvas.height = video.videoHeight;
      ctx.drawImage(video, 0, 0);
      const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
      const code = jsQR(img.data, img.width, img.height, { inversionAttempts: "dontInvert" });
      if (code && code.data) {
        stopCamera();
        handleDecoded(code.data);
        return;
      }
    }
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
}

function stopCamera() {
  scanning = false;
  if (stream) {
    stream.getTracks().forEach((t) => t.stop());
    stream = null;
  }
  $("camera-box").hidden = true;
}

$("camera-btn").onclick = () => startCamera();
$("camera-stop").onclick = () => stopCamera();

$("upload-btn").onclick = () => $("qr-file").click();
$("qr-file").onchange = async (e) => {
  const file = e.target.files[0];
  e.target.value = "";
  if (!file) return;
  try {
    const bmp = await createImageBitmap(file);
    const canvas = document.createElement("canvas");
    canvas.width = bmp.width;
    canvas.height = bmp.height;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    ctx.drawImage(bmp, 0, 0);
    const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
    const code = jsQR(img.data, img.width, img.height);
    if (!code) {
      show("No QR code found in that image. Try a sharper, closer photo (PNG/JPG).", false);
      return;
    }
    handleDecoded(code.data);
  } catch (err) {
    show("Could not read that image: " + err.message, false);
  }
};

$("manual-form").onsubmit = (e) => {
  e.preventDefault();
  loadBatch(e.target.elements.id.value).catch((err) => show(err.message, false));
};

$("qr-download").onclick = () => {
  if (current) window.location.href = "/api/qr/" + current.id;
};

$("verify-btn").onclick = () => {
  if (current) verifyCurrent();
};

async function init() {
  try {
    cfg = await (await fetch("/api/config")).json();
    const id = new URLSearchParams(window.location.search).get("id");
    if (id && /^\d+$/.test(id)) await loadBatch(id);
  } finally {
    hideLoading();
  }
}

init().catch((e) => show("Startup problem: " + e.message, false));
