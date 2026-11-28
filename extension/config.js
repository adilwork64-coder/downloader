// ---- YouTube Downloader: shared config ----
// The backend URL is read from chrome.storage (set it in the popup).
// DEFAULT_BACKEND_URL is only the fallback for local testing.
const YTD_DEFAULT_BACKEND_URL = "http://localhost:8000";

// Returns the saved backend URL (no trailing slash), or the default.
async function ytdGetBackendUrl() {
  try {
    const data = await chrome.storage.local.get("backendUrl");
    const saved = (data && data.backendUrl ? String(data.backendUrl) : "").trim();
    if (saved) return saved.replace(/\/+$/, "");
  } catch (e) {
    // storage unavailable (e.g. very early injection) -> fall through
  }
  return YTD_DEFAULT_BACKEND_URL;
}
