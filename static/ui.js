// Shared loading overlay: spinning load.png while data is being waited upon.
// Visible by default in the HTML; page init hides it when ready.
let busyCount = 0;

function showLoading(text) {
  busyCount++;
  document.getElementById("loader-text").textContent = text || "Loading…";
  document.getElementById("loader").hidden = false;
}

function hideLoading() {
  busyCount = Math.max(0, busyCount - 1);
  if (busyCount === 0) document.getElementById("loader").hidden = true;
}

// Wrap an async operation so the overlay shows for its whole duration.
async function busy(text, fn) {
  showLoading(text);
  try {
    return await fn();
  } finally {
    hideLoading();
  }
}
