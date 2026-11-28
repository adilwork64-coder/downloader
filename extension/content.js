// ---- YouTube Downloader: content script ----
// 1) Injects a "Download" button near YouTube's Like/Share actions.
// 2) Opens an in-page IDM-style panel: quality list -> live progress
//    (bar, %, MB, speed, ETA, pause/resume/cancel) per download.
// Downloads themselves are started by the background worker via
// chrome.downloads, so files arrive over the user's own internet.

(function () {
  "use strict";
  if (window.__ytdDownloaderLoaded) return;
  window.__ytdDownloaderLoaded = true;

  const REQUEST_TIMEOUT_MS = 90000; // Render free cold start can take ~60s
  const WAKE_NOTICE_MS = 4000; // after this, show "Server jag raha hai..."

  let panel = null;
  let panelBody = null;
  let statusEl = null;
  let qualityEl = null;
  let downloadsEl = null;
  let currentVideoUrl = null;
  let currentInfo = null;

  // downloadId -> tracking record for speed/ETA computation
  const tracked = new Map();
  let pollTimer = null;

  // ---------- small helpers ----------
  const $ = (sel, root) => (root || document).querySelector(sel);
  const fmtMB = (bytes) =>
    bytes && bytes > 0 ? (bytes / (1024 * 1024)).toFixed(1) + " MB" : "? MB";
  const fmtSpeed = (bps) =>
    bps && bps > 0 ? (bps / (1024 * 1024)).toFixed(2) + " MB/s" : "0 MB/s";
  const fmtETA = (sec) => {
    if (!isFinite(sec) || sec == null || sec < 0) return "--";
    sec = Math.round(sec);
    if (sec < 60) return sec + "s";
    const m = Math.floor(sec / 60);
    const s = sec % 60;
    if (m < 60) return m + "m " + s + "s";
    return Math.floor(m / 60) + "h " + (m % 60) + "m";
  };

  function sendMessage(msg) {
    return new Promise((resolve) => {
      chrome.runtime.sendMessage(msg, (resp) => {
        if (chrome.runtime.lastError) {
          resolve({ ok: false, error: chrome.runtime.lastError.message });
        } else {
          resolve(resp || { ok: false, error: "Koi jawab nahi mila." });
        }
      });
    });
  }

  // POST to the backend with a long timeout. If the request is still
  // pending after WAKE_NOTICE_MS, the status line switches to the
  // "server is waking up" message - a cold start is NEVER shown as an
  // error. One automatic retry on network failure.
  async function backendPost(path, body, statusText) {
    const backend = await ytdGetBackendUrl();
    let lastError = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
      const wakeTimer = setTimeout(() => {
        setStatus("Server jag raha hai... pehli dafa 30-60 second lag sakte hain, rukho mat.");
      }, WAKE_NOTICE_MS);
      try {
        if (statusText) setStatus(statusText);
        const res = await fetch(backend + path, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
          signal: controller.signal,
        });
        clearTimeout(timer);
        clearTimeout(wakeTimer);
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || "Server error " + res.status);
        return data;
      } catch (e) {
        clearTimeout(timer);
        clearTimeout(wakeTimer);
        lastError = e;
        // One auto-retry (covers a cold start that outlived the first try).
        if (attempt === 0) {
          setStatus("Server jag raha hai... dobara koshish ho rahi hai.");
          continue;
        }
      }
    }
    throw lastError || new Error("Backend se rabta nahi ho saka.");
  }

  // ---------- panel ----------
  function ensurePanel() {
    if (panel) return panel;
    panel = document.createElement("div");
    panel.id = "ytd-panel";
    panel.innerHTML =
      '<div class="ytd-panel-header">' +
      "<span>YouTube Downloader</span>" +
      '<button class="ytd-close" title="Band karo">&times;</button>' +
      "</div>" +
      '<div class="ytd-status"></div>' +
      '<div class="ytd-video"></div>' +
      '<div class="ytd-qualities"></div>' +
      '<div class="ytd-downloads"></div>';
    document.documentElement.appendChild(panel);
    statusEl = $(".ytd-status", panel);
    qualityEl = $(".ytd-qualities", panel);
    downloadsEl = $(".ytd-downloads", panel);
    panelBody = $(".ytd-video", panel);
    $(".ytd-close", panel).addEventListener("click", () => panel.classList.remove("ytd-open"));
    return panel;
  }

  function setStatus(text) {
    ensurePanel();
    if (statusEl) statusEl.textContent = text || "";
  }

  function openPanel() {
    ensurePanel();
    panel.classList.add("ytd-open");
  }

  // ---------- quality list ----------
  async function loadQualities() {
    openPanel();
    qualityEl.innerHTML = "";
    panelBody.innerHTML = "";
    currentInfo = null;
    try {
      const data = await backendPost("/formats", { url: currentVideoUrl }, "Qualities dhoondh rahe hain...");
      currentInfo = data;
      setStatus("Quality chuno, download isi browser me hoga:");
      if (data.thumbnail || data.title) {
        panelBody.innerHTML =
          (data.thumbnail ? '<img class="ytd-thumb" src="' + data.thumbnail + '" alt="">' : "") +
          '<div class="ytd-title"></div>';
        $(".ytd-title", panelBody).textContent = data.title || "";
      }
      data.formats.forEach((f) => {
        const btn = document.createElement("button");
        btn.className = "ytd-quality";
        const size = f.filesize_approx_mb ? " &middot; ~" + f.filesize_approx_mb + " MB" : "";
        btn.innerHTML = "<b>" + f.label + "</b> <span>(" + f.ext + size + ")</span>";
        btn.addEventListener("click", () => startDownload(f));
        qualityEl.appendChild(btn);
      });
    } catch (e) {
      setStatus("Masla: " + e.message);
    }
  }

  // ---------- download start + tracking ----------
  async function startDownload(format) {
    try {
      setStatus("Download link nikaal rahe hain (" + format.label + ")...");
      const link = await backendPost(
        "/download-link",
        { url: currentVideoUrl, format_id: format.format_id },
        "Download link nikaal rahe hain (" + format.label + ")..."
      );
      const resp = await sendMessage({
        type: "START_DOWNLOAD",
        url: link.url,
        filename: link.filename,
      });
      if (!resp.ok) {
        setStatus("Download start nahi ho saka: " + (resp.error || ""));
        return;
      }
      setStatus("Download shuru ho gaya hai.");
      addTracked(resp.downloadId, {
        title: currentInfo ? currentInfo.title : link.filename,
        thumbnail: currentInfo ? currentInfo.thumbnail : null,
        label: format.label + " " + (link.ext || format.ext || ""),
        totalBytes: link.filesize || (format.filesize_approx_mb ? format.filesize_approx_mb * 1024 * 1024 : 0),
      });
      startPolling();
    } catch (e) {
      setStatus("Masla: " + e.message);
    }
  }

  function addTracked(downloadId, meta) {
    const row = document.createElement("div");
    row.className = "ytd-dl";
    row.innerHTML =
      '<div class="ytd-dl-top">' +
      (meta.thumbnail ? '<img class="ytd-thumb ytd-thumb-sm" src="' + meta.thumbnail + '" alt="">' : "") +
      '<div class="ytd-dl-meta"><div class="ytd-dl-title"></div>' +
      '<div class="ytd-dl-sub"></div></div></div>' +
      '<div class="ytd-bar"><div class="ytd-bar-fill"></div></div>' +
      '<div class="ytd-dl-stats"></div>' +
      '<div class="ytd-dl-actions">' +
      '<button data-act="pause">Pause</button>' +
      '<button data-act="resume">Resume</button>' +
      '<button data-act="cancel">Cancel</button>' +
      "</div>";
    $(".ytd-dl-title", row).textContent = meta.title || "Video";
    $(".ytd-dl-sub", row).textContent = meta.label;
    downloadsEl.appendChild(row);

    row.addEventListener("click", async (ev) => {
      const act = ev.target && ev.target.dataset ? ev.target.dataset.act : null;
      if (!act) return;
      const type =
        act === "pause" ? "PAUSE_DOWNLOAD" : act === "resume" ? "RESUME_DOWNLOAD" : "CANCEL_DOWNLOAD";
      await sendMessage({ type, downloadId });
      pollOnce(); // refresh UI immediately
    });

    tracked.set(downloadId, {
      ...meta,
      el: row,
      lastBytes: 0,
      lastTime: Date.now(),
      speed: 0,
      done: false,
    });
    renderTracked(downloadId, { state: "in_progress", bytesReceived: 0, totalBytes: meta.totalBytes, paused: false });
  }

  function renderTracked(downloadId, item) {
    const rec = tracked.get(downloadId);
    if (!rec || !item) return;
    const total = item.totalBytes || rec.totalBytes || 0;
    const received = item.bytesReceived || 0;
    if (total > 0) rec.totalBytes = total;

    // Speed from byte deltas (smoothed).
    const now = Date.now();
    const dt = (now - rec.lastTime) / 1000;
    if (dt >= 0.5 && received >= rec.lastBytes) {
      const instant = (received - rec.lastBytes) / dt;
      rec.speed = rec.speed > 0 ? rec.speed * 0.6 + instant * 0.4 : instant;
      rec.lastBytes = received;
      rec.lastTime = now;
    }

    const pct = total > 0 ? Math.min(100, Math.floor((received / total) * 100)) : 0;
    const eta = rec.speed > 0 && total > received ? (total - received) / rec.speed : null;

    let statusText;
    if (item.state === "complete") statusText = "Complete - Downloads folder me save ho gaya.";
    else if (item.state === "interrupted") statusText = "Ruk gaya" + (item.error ? ": " + item.error : "");
    else if (item.paused) statusText = "Paused";
    else statusText = "Downloading...";

    $(".ytd-bar-fill", rec.el).style.width = pct + "%";
    $(".ytd-dl-stats", rec.el).textContent =
      statusText +
      "  |  " + pct + "%" +
      "  |  " + fmtMB(received) + " / " + fmtMB(total) +
      (item.state === "in_progress" && !item.paused
        ? "  |  " + fmtSpeed(rec.speed) + "  |  ETA " + fmtETA(eta)
        : "");

    if (item.state === "complete" || item.state === "interrupted") rec.done = true;
  }

  async function pollOnce() {
    if (!tracked.size) return;
    const ids = Array.from(tracked.keys());
    const resp = await sendMessage({ type: "GET_DOWNLOADS", downloadIds: ids });
    if (resp.ok && Array.isArray(resp.items)) {
      resp.items.forEach((item) => renderTracked(item.id, item));
    }
    // Stop polling when everything is finished.
    const anyActive = Array.from(tracked.values()).some((r) => !r.done);
    if (!anyActive && pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
  }

  function startPolling() {
    if (pollTimer) return;
    pollTimer = setInterval(pollOnce, 1000);
    pollOnce();
  }

  // ---------- button injection (SPA-safe) ----------
  function isVideoPage() {
    return (
      location.pathname === "/watch" ||
      location.pathname.startsWith("/shorts/")
    );
  }

  function tryInsertButton() {
    if (!isVideoPage()) return;
    if (document.getElementById("ytd-download-btn")) return;
    // YouTube's action bar under the video (Like / Share / ...).
    const host =
      $("#top-level-buttons-computed") ||
      $("ytd-watch-metadata #actions") ||
      $("#actions-inner #menu") ||
      $("#menu-container");
    if (!host) return;
    const btn = document.createElement("button");
    btn.id = "ytd-download-btn";
    btn.textContent = "\u2B07 Download";
    btn.addEventListener("click", () => {
      currentVideoUrl = location.href;
      loadQualities();
    });
    host.appendChild(btn);
  }

  // YouTube is a SPA: watch for URL changes and DOM churn.
  let lastUrl = location.href;
  setInterval(() => {
    if (location.href !== lastUrl) {
      lastUrl = location.href;
      currentVideoUrl = location.href;
      tryInsertButton();
    }
  }, 1000);
  document.addEventListener("yt-navigate-finish", tryInsertButton);
  new MutationObserver(() => tryInsertButton()).observe(document.documentElement, {
    childList: true,
    subtree: true,
  });
  tryInsertButton();
})();
