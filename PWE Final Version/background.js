chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg.type === "FETCH_MEMBER") {
    fetch(msg.url)
      .then(res => res.json())
      .then(data => {
        sendResponse({ ok: true, data });
      })
      .catch(err => {
        sendResponse({ ok: false, error: err.toString() });
      });

    // Must return true to keep sendResponse alive asynchronously
    return true;
  }
});
