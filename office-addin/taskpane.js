/* global Office, Word, document, window, fetch, Blob, URL */
(function () {
  "use strict";

  var QUERY_PARAMS = new URLSearchParams(window.location.search || "");
  var AUTH_CONFIG = Object.freeze({
    authEndpoint: "https://api.workos.com/user_management/authorize",
    tokenEndpoint: "https://api.workos.com/user_management/authenticate",
    clientId: QUERY_PARAMS.get("clientId") || "",
    redirectUri: window.location.origin + "/word-addin/oauth-callback.html",
    scope: "openid profile email"
  });
  var DISCLOSURE_TEXT =
    "Microsoft 365, OneDrive, and Copilot can retain or copy document content outside Patent Studio's zero data retention (non-ZDR) boundary. " +
    "The default download target is local disk (local-disk). Downloading to OneDrive/M365 requires explicit acknowledgement.";
  var WATERMARK = "REVIEW — NOT FOR FILING";

  // Short-lived bearer tokens live strictly in this closure (memory only).
  var memoryToken = "";
  var memoryTokenExpiresAt = 0;
  var memoryRefreshToken = "";
  var sessionState = null;
  var online = typeof navigator === "undefined" ? true : navigator.onLine !== false;
  var offlineQueue = [];

  function randomUrl(bytes) {
    var data = new Uint8Array(bytes);
    window.crypto.getRandomValues(data);
    var binary = "";
    for (var i = 0; i < data.length; i += 1) binary += String.fromCharCode(data[i]);
    return window.btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  }

  function base64Url(buffer) {
    var bytes = new Uint8Array(buffer);
    var binary = "";
    for (var i = 0; i < bytes.length; i += 1) binary += String.fromCharCode(bytes[i]);
    return window.btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  }

  function sha256Base64Url(text) {
    return window.crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)).then(base64Url);
  }

  function evaluateHostFloor(env) {
    var version = /(\d+)\.(\d+)/.exec(env.wordApiVersion || "");
    if (!version || Number(version[1]) < 1 || (Number(version[1]) === 1 && Number(version[2]) < 6)) {
      return { supported: false, code: "UNSUPPORTED_HOST_API", message: "This Word Add-in requires WordApi 1.6 or later." };
    }
    if (["windows-webview2", "mac", "web"].indexOf(env.platform) < 0) {
      return { supported: false, code: "UNSUPPORTED_PLATFORM", message: "Refused: Word mobile/iPad and unsupported hosts are not allowed. Use Word desktop (Windows WebView2, Mac), Word 2024/M365 Current Channel, or Word on the web." };
    }
    if (["m365-current", "word-2024"].indexOf(env.officeVersion) < 0) {
      return { supported: false, code: "UNSUPPORTED_OFFICE_VERSION", message: "Refused: perpetual Office 2019 and Office 2021 are not supported." };
    }
    if (env.document.passwordProtected) {
      return { supported: false, code: "PASSWORD_PROTECTED", message: "Refused: password-protected documents cannot open the Word Add-in." };
    }
    if (env.document.irmProtected) {
      return { supported: false, code: "IRM_PROTECTED", message: "Refused: IRM-protected documents cannot open the Word Add-in." };
    }
    if (env.document.macroEnabled) {
      return { supported: false, code: "MACRO_ENABLED", message: "Refused: macro-enabled documents (.docm) are not supported." };
    }
    if (env.document.embeddedOle) {
      return { supported: false, code: "EMBEDDED_OLE", message: "Refused: embedded OLE objects are not supported." };
    }
    return { supported: true, code: "SUPPORTED", message: "Supported Word host (WordApi 1.6)." };
  }

  function probeHostEnvironment() {
    var supported = !!(Office && Office.context && Office.context.requirements && Office.context.requirements.isSetSupported("WordApi", "1.6"));
    var diagnostics = (Office && Office.context && Office.context.diagnostics) || {};
    var platform = "unknown";
    var rawPlatform = String(diagnostics.platform || (Office && Office.context && Office.context.platform) || "").toLowerCase();
    if (rawPlatform.indexOf("mac") >= 0) platform = "mac";
    else if (rawPlatform.indexOf("web") >= 0 || rawPlatform.indexOf("browser") >= 0) platform = "web";
    else if (rawPlatform.indexOf("ipad") >= 0) platform = "ipad";
    else if (rawPlatform.indexOf("ios") >= 0 || rawPlatform.indexOf("android") >= 0 || rawPlatform.indexOf("mobile") >= 0) platform = "mobile";
    else if (rawPlatform.indexOf("win") >= 0 || rawPlatform === "pc") platform = diagnostics.webView2 || diagnostics.host === "Win32" ? "windows-webview2" : "windows-legacy";
    var rawVersion = String(diagnostics.version || "");
    var officeVersion = "unknown";
    if (rawVersion.indexOf("2019") >= 0) officeVersion = "office-2019";
    else if (rawVersion.indexOf("2021") >= 0) officeVersion = "office-2021";
    else if (rawVersion.indexOf("2024") >= 0) officeVersion = "word-2024";
    else if (rawVersion) officeVersion = "m365-current";
    var doc = (Office && Office.context && Office.context.document) || {};
    var url = String(doc.url || "");
    return {
      platform: platform,
      officeVersion: officeVersion,
      wordApiVersion: supported ? "1.6" : "0.0",
      document: {
        passwordProtected: Boolean(doc.passwordProtected),
        irmProtected: Boolean(doc.irmProtected),
        macroEnabled: Boolean(doc.macroEnabled) || /\.docm(\?|$)/i.test(url),
        embeddedOle: Boolean(doc.embeddedOle)
      }
    };
  }

  function setStatus(id, text) {
    var node = document.getElementById(id);
    if (node) node.textContent = text;
  }

  function renderOnlineBanner() {
    var banner = document.getElementById("online-banner");
    if (!banner) return;
    if (online) {
      banner.hidden = true;
      banner.textContent = "";
    } else {
      banner.hidden = false;
      banner.textContent = "You are offline. The Word Add-in is online-only for findings/provenance; queue local tracked edits and reconnect to sync.";
    }
  }

  function buildAuthorizeUrl(state, codeChallenge) {
    var params = new URLSearchParams({
      response_type: "code",
      client_id: AUTH_CONFIG.clientId,
      redirect_uri: AUTH_CONFIG.redirectUri,
      state: state,
      code_challenge: codeChallenge,
      code_challenge_method: "S256",
      scope: AUTH_CONFIG.scope
    });
    return AUTH_CONFIG.authEndpoint + "?" + params.toString();
  }

  function authenticate() {
    var verifier = randomUrl(32);
    var state = randomUrl(24);
    var authOrigin = new URL(AUTH_CONFIG.authEndpoint).origin;
    return sha256Base64Url(verifier).then(function (challenge) {
      return new Promise(function (resolve, reject) {
        // Office.js displayDialogAsync only: never an iframe.
        Office.context.ui.displayDialogAsync(
          buildAuthorizeUrl(state, challenge),
          { height: 62, width: 42, promptBeforeOpen: false },
          function (result) {
            if (result.status !== Office.AsyncResultStatus.Succeeded) {
              reject(new Error("AUTH_DIALOG_FAILED"));
              return;
            }
            var dialog = result.value;
            dialog.addEventHandler(Office.EventType.DialogMessageReceived, function (event) {
              var payload;
              try {
                payload = JSON.parse(event.message);
              } catch (err) {
                dialog.close();
                reject(new Error("AUTH_DIALOG_INVALID"));
                return;
              }
              if (payload.type !== "word-addin-auth" || payload.state !== state || payload.origin !== authOrigin) {
                dialog.close();
                reject(new Error("AUTH_STATE_OR_ORIGIN_MISMATCH"));
                return;
              }
              fetch(AUTH_CONFIG.tokenEndpoint, {
                method: "POST",
                headers: { "content-type": "application/json", accept: "application/json" },
                body: JSON.stringify({
                  grant_type: "authorization_code",
                  code: payload.code,
                  code_verifier: verifier,
                  client_id: AUTH_CONFIG.clientId,
                  redirect_uri: AUTH_CONFIG.redirectUri
                })
              }).then(function (response) {
                return response.json();
              }).then(function (tokens) {
                dialog.close();
                if (!tokens || typeof tokens.access_token !== "string" || !Number.isFinite(tokens.expires_in) ||
                    tokens.expires_in <= 0 || tokens.expires_in > 3600) {
                  reject(new Error("AUTH_TOKEN_INVALID"));
                  return;
                }
                memoryToken = tokens.access_token;
                memoryTokenExpiresAt = Date.now() + tokens.expires_in * 1000;
                memoryRefreshToken = typeof tokens.refresh_token === "string" ? tokens.refresh_token : "";
                resolve({ expiresAt: memoryTokenExpiresAt, memoryOnly: true });
              }).catch(function () {
                dialog.close();
                reject(new Error("AUTH_TOKEN_EXCHANGE_FAILED"));
              });
            });
          }
        );
      });
    });
  }

  function authorizedFetch(path, init) {
    if (!memoryToken || Date.now() >= memoryTokenExpiresAt) {
      return Promise.resolve({ ok: false, status: 401, json: function () { return Promise.resolve({ error: "NOT_AUTHENTICATED" }); } });
    }
    var headers = Object.assign({ accept: "application/json", authorization: "Bearer " + memoryToken }, (init && init.headers) || {});
    return fetch(path, Object.assign({}, init || {}, { headers: headers }));
  }

  function jumpToAnchor(anchorTag) {
    return Word.run(function (context) {
      var controls = context.document.body.contentControls;
      controls.load("items");
      return context.sync().then(function () {
        var found = controls.items.filter(function (item) { return item.tag === anchorTag; })[0];
        if (found) {
          found.select();
          return context.sync().then(function () { return true; });
        }
        return false;
      });
    });
  }

  function renderPanel(listId, items, kind) {
    var list = document.getElementById(listId);
    if (!list) return;
    list.textContent = "";
    items.forEach(function (item) {
      var li = document.createElement("li");
      var button = document.createElement("button");
      button.type = "button";
      button.textContent = "Jump to " + item.anchorTag;
      button.addEventListener("click", function () { jumpToAnchor(item.anchorTag); });
      var detail = document.createElement("div");
      detail.textContent = kind === "finding"
        ? "[" + item.severity + "] " + item.ruleId + ": " + item.message
        : item.kgNodeId + " — " + item.quote + " (" + item.sourceRef + ")";
      li.appendChild(button);
      li.appendChild(detail);
      list.appendChild(li);
    });
  }

  function loadSessionPanels(sessionId) {
    return Promise.all([
      authorizedFetch("/api/word-addin/sessions/" + sessionId + "/findings"),
      authorizedFetch("/api/word-addin/sessions/" + sessionId + "/provenance")
    ]).then(function (responses) {
      if (!responses[0].ok || !responses[1].ok) return;
      return Promise.all([responses[0].json(), responses[1].json()]).then(function (data) {
        renderPanel("findings-list", data[0], "finding");
        renderPanel("provenance-list", data[1], "provenance");
      });
    });
  }

  function postJson(path, body) {
    return authorizedFetch(path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body)
    });
  }

  function publishPresence(anchorTag) {
    if (!sessionState || !online) return Promise.resolve();
    return postJson("/api/word-addin/sessions/" + sessionState.sessionId + "/presence", { anchorTag: anchorTag, status: "active" });
  }

  function acquireBlockLock(anchorTag) {
    if (!sessionState) return Promise.resolve();
    return postJson("/api/word-addin/sessions/" + sessionState.sessionId + "/locks", { anchorTag: anchorTag });
  }

  function syncWordComments() {
    if (!sessionState) return Promise.resolve();
    return Word.run(function (context) {
      return context.document.body.getOoxml().then(function (ooxml) {
        return context.sync().then(function () {
          return postJson("/api/word-addin/sessions/" + sessionState.sessionId + "/comments", { ooxmlBase64: ooxml.value });
        });
      });
    });
  }

  function downloadWorkingCopyLocalDisk() {
    if (!sessionState) return Promise.resolve();
    var target = "local-disk";
    return authorizedFetch("/api/word-addin/working-copies/" + sessionState.workingCopyId + "/document").then(function (response) {
      if (!response.ok) throw new Error("DOWNLOAD_FAILED");
      return response.blob();
    }).then(function (blob) {
      var link = document.createElement("a");
      var objectUrl = URL.createObjectURL(blob);
      link.href = objectUrl;
      link.download = "word_review.docx";
      link.dataset.downloadTarget = target;
      link.click();
      URL.revokeObjectURL(objectUrl);
      setStatus("download-status", "Downloaded word_review.docx to local disk (local-disk).");
    });
  }

  function getCurrentOoxmlBase64() {
    return Word.run(function (context) {
      return context.document.body.getOoxml().then(function (ooxml) {
        return context.sync().then(function () { return ooxml.value; });
      });
    });
  }

  function queueOfflineEdit() {
    if (!sessionState) return Promise.reject(new Error("NO_SESSION"));
    return getCurrentOoxmlBase64().then(function (ooxmlBase64) {
      offlineQueue.push({
        sessionId: sessionState.sessionId,
        workingCopyId: sessionState.workingCopyId,
        baseRevisionId: sessionState.baseRevisionId,
        commitNonce: sessionState.commitNonce,
        ooxmlBase64: ooxmlBase64
      });
      setStatus("sync-status", "Queued local edit offline (" + offlineQueue.length + " pending). Local document preserved.");
    });
  }

  function flushOfflineQueue() {
    if (offlineQueue.length === 0) return Promise.resolve();
    var item = offlineQueue[0];
    return postJson("/api/word-addin/sessions/" + item.sessionId + "/sync", {
      commitNonce: item.commitNonce,
      baseRevisionId: item.baseRevisionId,
      ooxmlBase64: item.ooxmlBase64
    }).then(function (response) {
      return response.json().then(function (body) {
        if (response.ok && (body.outcome === "SYNCED" || body.outcome === "NO_CONTENT_CHANGE")) {
          offlineQueue.shift();
          setStatus("sync-status", "Synced queued edit.");
          return;
        }
        if (response.status === 409 && body.error === "REVISION_STALE") {
          item.currentRevisionId = body.currentRevisionId || null;
          item.needsRebase = true;
          setStatus("sync-status", "Remote changes found. Local changes preserved; use Assisted rebase to re-anchor onto " + (body.currentRevisionId || "latest") + ".");
          return;
        }
        if (response.status === 422 && body.error === "SYNC_NEEDS_RESOLUTION") {
          item.resolutionRequired = body.resolutionRequired || {};
          setStatus("sync-status", "Resolution map required before committing; local changes preserved.");
          return;
        }
        setStatus("sync-status", "Sync failed (" + (body.error || response.status) + "); local changes preserved.");
      });
    });
  }

  function assistedRebaseQueued(resolutionMap) {
    if (offlineQueue.length === 0) return Promise.resolve();
    var item = offlineQueue[0];
    return postJson("/api/word-addin/sessions/" + item.sessionId + "/rebase", {
      commitNonce: item.commitNonce,
      baseRevisionId: item.baseRevisionId,
      ooxmlBase64: item.ooxmlBase64,
      resolutionMap: resolutionMap || {}
    }).then(function (response) {
      return response.json().then(function (body) {
        if (response.ok && (body.outcome === "SYNCED" || body.outcome === "NO_CONTENT_CHANGE")) {
          offlineQueue.shift();
          setStatus("sync-status", "Assisted rebase committed local changes.");
        } else if (response.status === 422 && body.error === "SYNC_NEEDS_RESOLUTION") {
          setStatus("sync-status", "Resolve rebase conflicts explicitly; local changes preserved.");
        } else {
          setStatus("sync-status", "Assisted rebase did not commit (" + (body.error || response.status) + "); local changes preserved.");
        }
      });
    });
  }

  function submitTrackedChanges() {
    if (!sessionState) return Promise.resolve();
    if (!online) {
      setStatus("sync-status", "Offline: queue the local edit and reconnect before syncing.");
      return Promise.resolve();
    }
    return getCurrentOoxmlBase64().then(function (ooxmlBase64) {
      return postJson("/api/word-addin/sessions/" + sessionState.sessionId + "/sync", {
        commitNonce: sessionState.commitNonce,
        baseRevisionId: sessionState.baseRevisionId,
        ooxmlBase64: ooxmlBase64
      }).then(function (response) {
        return response.json().then(function (body) {
          if (response.ok && body.outcome === "SYNCED") {
            sessionState.baseRevisionId = body.revisionId;
            setStatus("sync-status", "Tracked changes committed as " + body.revisionKind + " " + body.revisionId + ".");
          } else if (body.error === "REVISION_STALE") {
            setStatus("sync-status", "REVISION_STALE: remote revision " + body.currentRevisionId + " is newer. Local document preserved; run Assisted rebase.");
          } else {
            setStatus("sync-status", "Sync " + (body.outcome || body.error || response.status) + "; local document preserved.");
          }
        });
      });
    });
  }

  function initialize() {
    var assessment = evaluateHostFloor(probeHostEnvironment());
    var hostStatus = document.getElementById("host-status");
    if (hostStatus) hostStatus.textContent = assessment.code + ": " + assessment.message;
    if (!assessment.supported) return;
    renderOnlineBanner();
    setStatus("disclosure-text", DISCLOSURE_TEXT);
    var signIn = document.getElementById("sign-in");
    if (signIn) {
      signIn.addEventListener("click", function () {
        authenticate().then(function (result) {
          setStatus("auth-status", "Signed in (memory-only token, expires " + new Date(result.expiresAt).toISOString() + ").");
        }).catch(function (err) {
          setStatus("auth-status", "Sign-in failed: " + err.message);
        });
      });
    }
    document.getElementById("download-local").addEventListener("click", function () {
      downloadWorkingCopyLocalDisk().catch(function () { setStatus("download-status", "Download failed."); });
    });
    document.getElementById("ack-remote").addEventListener("change", function (event) {
      setStatus("disclosure-text", event.target.checked ? "Remote M365/OneDrive storage acknowledged: non-ZDR retention applies." : DISCLOSURE_TEXT);
    });
    document.getElementById("refresh-session").addEventListener("click", function () {
      if (sessionState) loadSessionPanels(sessionState.sessionId);
    });
    document.getElementById("sync-tracked").addEventListener("click", submitTrackedChanges);
    document.getElementById("queue-offline").addEventListener("click", function () { queueOfflineEdit().catch(function () {}); });
    document.getElementById("flush-queue").addEventListener("click", function () { flushOfflineQueue().catch(function () {}); });
    document.getElementById("rebase-local").addEventListener("click", function () { assistedRebaseQueued({}).catch(function () {}); });
    window.addEventListener("online", function () { online = true; renderOnlineBanner(); flushOfflineQueue(); });
    window.addEventListener("offline", function () { online = false; renderOnlineBanner(); });
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", initialize);
  } else {
    initialize();
  }
  window.PatentStudioWordAddin = {
    evaluateHostFloor: evaluateHostFloor,
    jumpToAnchor: jumpToAnchor,
    publishPresence: publishPresence,
    acquireBlockLock: acquireBlockLock,
    syncWordComments: syncWordComments,
    queueOfflineEdit: queueOfflineEdit,
    flushOfflineQueue: flushOfflineQueue,
    assistedRebaseQueued: assistedRebaseQueued,
    watermark: WATERMARK
  };
}());
