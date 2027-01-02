/* global Office, document, window, fetch */
(function () {
  "use strict";
  var state = new URLSearchParams(window.location.search).get("state") || "";
  var status = document.getElementById("connect-status");
  var signIn = document.getElementById("connect-sign-in");
  if (!/^[a-f0-9]{48}$/.test(state)) { status.textContent = "Open this dialog from the Word pane."; return; }
  signIn.addEventListener("click", function () {
    window.location.assign("/auth/start?mode=sign-in&next=" + encodeURIComponent("/word-addin/connect.html?state=" + state));
  });
  if (typeof Office === "undefined") { status.textContent = "Open this dialog from Microsoft Word."; return; }
  Office.onReady(async function () {
    try {
      var response = await fetch("/api/word-addin/token", { method: "POST", headers: { "content-type": "application/json" }, body: "{}", credentials: "same-origin" });
      if (response.status === 401) { status.textContent = "Sign in to authorize this Word session."; signIn.hidden = false; return; }
      var token = await response.json();
      if (!response.ok || typeof token.accessToken !== "string") throw new Error(token.message || token.error || "Unable to connect.");
      Office.context.ui.messageParent(JSON.stringify({ type: "patent-studio-token", state: state, origin: window.location.origin, accessToken: token.accessToken, expiresIn: token.expiresIn }), { targetOrigin: window.location.origin });
      status.textContent = "Connected. Return to Word.";
    } catch (e) { status.textContent = e.message || "Connection failed."; }
  });
}());
