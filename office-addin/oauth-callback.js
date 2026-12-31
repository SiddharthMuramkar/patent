/* global Office, URLSearchParams, window, document */
(function () {
  "use strict";
  var params = new URLSearchParams(window.location.search);
  var code = params.get("code") || "";
  var state = params.get("state") || "";
  var status = document.getElementById("auth-message");
  if (!code || !state) {
    if (status) status.textContent = "Missing authorization response.";
    return;
  }
  // Only the one-time authorization code and state cross the Office dialog
  // message channel; the PKCE verifier and bearer tokens never enter the URL.
  Office.context.ui.messageParent(JSON.stringify({
    type: "word-addin-auth",
    code: code,
    state: state,
    origin: "https://api.workos.com"
  }));
}());
