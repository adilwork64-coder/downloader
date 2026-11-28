// ---- YouTube Downloader: background service worker ----
// Content scripts cannot call chrome.downloads directly, so every
// downloads-API call is routed through here via runtime messaging.
//
// Messages handled:
//   {type:"START_DOWNLOAD", url, filename}        -> {ok, downloadId} | {ok:false, error}
//   {type:"PAUSE_DOWNLOAD"|"RESUME_DOWNLOAD"|"CANCEL_DOWNLOAD", downloadId}
//   {type:"GET_DOWNLOADS", downloadIds:[...]}     -> {ok, items:[...]}

function startDownload(msg, sendResponse) {
  chrome.downloads.download(
    { url: msg.url, filename: msg.filename || undefined, saveAs: false },
    (downloadId) => {
      if (chrome.runtime.lastError || downloadId === undefined) {
        sendResponse({
          ok: false,
          error: chrome.runtime.lastError
            ? chrome.runtime.lastError.message
            : "Download start nahi ho saka.",
        });
      } else {
        sendResponse({ ok: true, downloadId });
      }
    }
  );
}

function simpleCall(fnName, downloadId, sendResponse) {
  chrome.downloads[fnName](downloadId, () => {
    if (chrome.runtime.lastError) {
      sendResponse({ ok: false, error: chrome.runtime.lastError.message });
    } else {
      sendResponse({ ok: true });
    }
  });
}

function getDownloads(downloadIds, sendResponse) {
  const ids = Array.isArray(downloadIds) ? downloadIds : [];
  if (!ids.length) {
    sendResponse({ ok: true, items: [] });
    return;
  }
  const searches = ids.map(
    (id) =>
      new Promise((resolve) => {
        chrome.downloads.search({ id }, (items) => resolve(items && items[0] ? items[0] : null));
      })
  );
  Promise.all(searches).then((items) => {
    sendResponse({
      ok: true,
      items: items.filter(Boolean).map((it) => ({
        id: it.id,
        state: it.state, // "in_progress" | "interrupted" | "complete"
        bytesReceived: it.bytesReceived || 0,
        totalBytes: it.totalBytes || 0,
        filename: it.filename || "",
        paused: !!it.paused,
        error: it.error || null,
        estimatedEndTime: it.estimatedEndTime || null,
      })),
    });
  });
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || !msg.type) return;
  switch (msg.type) {
    case "START_DOWNLOAD":
      startDownload(msg, sendResponse);
      return true; // async response
    case "PAUSE_DOWNLOAD":
      simpleCall("pause", msg.downloadId, sendResponse);
      return true;
    case "RESUME_DOWNLOAD":
      simpleCall("resume", msg.downloadId, sendResponse);
      return true;
    case "CANCEL_DOWNLOAD":
      simpleCall("cancel", msg.downloadId, sendResponse);
      return true;
    case "GET_DOWNLOADS":
      getDownloads(msg.downloadIds, sendResponse);
      return true;
  }
});
