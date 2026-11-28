// Popup: backend URL setting (chrome.storage) + open YouTube.
document.addEventListener("DOMContentLoaded", async () => {
  const input = document.getElementById("backendUrl");
  const status = document.getElementById("saveStatus");

  input.value = await ytdGetBackendUrl();

  document.getElementById("saveBtn").addEventListener("click", async () => {
    const value = input.value.trim().replace(/\/+$/, "");
    if (!value) {
      status.textContent = "URL khaali hai - default localhost use hoga.";
      await chrome.storage.local.remove("backendUrl");
      input.value = YTD_DEFAULT_BACKEND_URL;
      return;
    }
    await chrome.storage.local.set({ backendUrl: value });
    status.textContent = "Save ho gaya: " + value;
  });

  document.getElementById("openYt").addEventListener("click", () => {
    chrome.tabs.create({ url: "https://www.youtube.com/" });
  });
});
