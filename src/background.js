// content script から file:// を読み直すための中継。
// ページ側の fetch は file:// に対して CORS で弾かれるが、拡張機能の
// service worker からは host_permissions の範囲で読める。
// 用途は 2 つ: 文字コードを UTF-8 に固定すること、ファイル更新の検知。
chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || msg.type !== 'mrc:fetch') return false;
  fetch(msg.url, { cache: 'no-store' })
    .then((r) => r.text())
    .then((text) => sendResponse({ ok: true, text }))
    .catch((e) => sendResponse({ ok: false, error: String(e) }));
  return true;
});
