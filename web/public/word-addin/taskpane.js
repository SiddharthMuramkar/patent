/* global Office, Word, document, window, fetch, Blob, URL */
(function () {
  "use strict";
  var token = "";
  var expiresAt = 0;
  var session = null;
  var pending = null;
  var resolutionRequired = null;
  var online = navigator.onLine !== false;
  var busy = false;
  var hostReady = false;
  var matterHint = new URLSearchParams(window.location.search).get("matterId") || "";
  var disclosure = "Microsoft 365, OneDrive, and Copilot may retain document content outside Patent Studio's zero data retention (non-ZDR) boundary. Download to local disk by default.";
  var $ = function (id) { return document.getElementById(id); };
  var setStatus = function (id, message) { $(id).textContent = message; };

  function randomState() {
    return Array.from(window.crypto.getRandomValues(new Uint8Array(24)), function (value) { return value.toString(16).padStart(2, "0"); }).join("");
  }

  function evaluateHostFloor(environment) {
    var match = /^(\d+)\.(\d+)$/.exec(environment.wordApiVersion || "");
    if (!match || Number(match[1]) < 1 || (Number(match[1]) === 1 && Number(match[2]) < 6)) {
      return { supported: false, code: "UNSUPPORTED_HOST_API", message: "Requires WordApi 1.6 or later." };
    }
    if (["windows-webview2", "mac", "web"].indexOf(environment.platform) === -1) {
      return { supported: false, code: "UNSUPPORTED_PLATFORM", message: "Open in supported Word desktop or Word on the web." };
    }
    if (["m365-current", "word-2024"].indexOf(environment.officeVersion) === -1) {
      return { supported: false, code: "UNSUPPORTED_OFFICE_VERSION", message: "Requires Word 2024 or Microsoft 365 Current Channel." };
    }
    var doc = environment.document || {};
    if (doc.passwordProtected) return { supported: false, code: "PASSWORD_PROTECTED", message: "Remove password protection." };
    if (doc.irmProtected) return { supported: false, code: "IRM_PROTECTED", message: "IRM-protected documents are unsupported." };
    if (doc.macroEnabled) return { supported: false, code: "MACRO_ENABLED", message: "Open a macro-free .docx working copy." };
    if (doc.embeddedOle) return { supported: false, code: "EMBEDDED_OLE", message: "Documents containing embedded OLE are unsupported." };
    return { supported: true, code: "SUPPORTED", message: "Word host connected." };
  }

  function probeHostEnvironment(info) {
    var ctx = Office.context || {};
    var diagnostics = ctx.diagnostics || {};
    var raw = String(info.platform || diagnostics.platform || "").toLowerCase();
    var platform = raw.indexOf("mac") >= 0 ? "mac" : raw.indexOf("web") >= 0 || raw.indexOf("browser") >= 0 ? "web" : raw.indexOf("win") >= 0 || raw === "pc" ? "windows-webview2" : "unknown";
    var version = String(diagnostics.version || "");
    var officeVersion = /2019/.test(version) ? "office-2019" : /2021/.test(version) ? "office-2021" : /2024/.test(version) ? "word-2024" : (version || platform === "web") ? "m365-current" : "unknown";
    var doc = ctx.document || {};
    return {
      platform: platform,
      officeVersion: officeVersion,
      wordApiVersion: info.host === Office.HostType.Word && ctx.requirements && ctx.requirements.isSetSupported("WordApi", "1.6") ? "1.6" : "0.0",
      document: { passwordProtected: !!doc.passwordProtected, irmProtected: !!doc.irmProtected, macroEnabled: !!doc.macroEnabled || /\.docm(?:\?|$)/i.test(doc.url || ""), embeddedOle: !!doc.embeddedOle }
    };
  }

  function isSignedIn() { return !!token && Date.now() < expiresAt; }

  function renderState() {
    var signedIn = isSignedIn();
    $("online-banner").hidden = online;
    $("online-banner").textContent = online ? "" : "Offline. Save your local Word file. One pending edit can be held in memory until you reconnect.";
    $("sign-in").disabled = !hostReady || busy || !online;
    $("use-token").disabled = busy || !online;
    $("sign-out").disabled = !signedIn || busy || !!pending;
    $("matter-select").disabled = !signedIn || busy || !online || !!pending;
    $("copy-select").disabled = !signedIn || busy || !online || !!pending;
    $("open-copy").disabled = !signedIn || busy || !online || !$("copy-select").value || !!pending;
    $("issue-copy").disabled = !signedIn || busy || !online || !$("matter-select").value || !!pending;
    ["download-local", "refresh-session"].forEach(function (id) { $(id).disabled = !session || !signedIn || busy || !online; });
    ["sync-tracked", "sync-comments", "lock-anchor"].forEach(function (id) { $(id).disabled = !session || !hostReady || !signedIn || busy || !online || !!pending; });
    $("queue-offline").disabled = !session || !hostReady || busy;
    $("flush-queue").disabled = !pending || !signedIn || busy || !online;
    $("rebase-local").disabled = !pending || !signedIn || busy || !online;
    $("resolution-panel").hidden = !resolutionRequired;
  }

  async function api(path, init) {
    if (!isSignedIn()) throw new Error("Sign in again to continue.");
    var response = await fetch(path, Object.assign({}, init, {
      credentials: "omit",
      headers: Object.assign({ authorization: "Bearer " + token, accept: "application/json" }, init && init.headers)
    }));
    if (response.status === 401) { token = ""; expiresAt = 0; renderState(); throw new Error("Session expired. Sign in again; keep Word open to preserve edits."); }
    return response;
  }

  function post(path, body) {
    return api(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  }

  async function json(response) {
    var result = await response.json().catch(function () { return {}; });
    if (!response.ok) throw new Error(result.message || result.error || "Request failed (" + response.status + ").");
    return result;
  }

  async function run(statusId, action) {
    if (busy) return;
    busy = true;
    renderState();
    try { await action(); }
    catch (error) { setStatus(statusId, error.message || "Request failed. Try again."); }
    finally { busy = false; renderState(); }
  }

  function useToken(accessToken, ttl) {
    if (typeof accessToken !== "string" || !accessToken.trim() || ttl <= 0 || ttl > 900) throw new Error("A valid short-lived Patent Studio token is required.");
    token = accessToken.trim();
    expiresAt = Date.now() + ttl * 1000;
  }

  // AuthKit owns the OAuth authorization exchange. The Office dialog opens a
  // first-party page and receives a state-bound Patent Studio token in memory.
  function authenticate() {
    var state = randomState();
    var start = window.location.origin + "/word-addin/connect.html?state=" + state;
    return new Promise(function (resolve, reject) {
      Office.context.ui.displayDialogAsync(start, { height: 62, width: 42, promptBeforeOpen: false }, function (result) {
        if (result.status !== Office.AsyncResultStatus.Succeeded) { reject(new Error("Could not open sign-in.")); return; }
        var dialog = result.value;
        dialog.addEventHandler(Office.EventType.DialogMessageReceived, function (event) {
          try {
            var data = JSON.parse(event.message);
            if ((event.origin && event.origin !== window.location.origin) || data.origin !== window.location.origin || data.state !== state || data.type !== "patent-studio-token") throw new Error("Sign-in state could not be verified.");
            useToken(data.accessToken, data.expiresIn);
            dialog.close();
            resolve();
          } catch (error) { dialog.close(); reject(error); }
        });
        dialog.addEventHandler(Office.EventType.DialogEventReceived, function () { reject(new Error("Sign-in dialog closed. Try again.")); });
      });
    });
  }

  function fillSelect(select, items, label, id) {
    select.replaceChildren(new Option("Choose…", ""));
    items.forEach(function (item) { select.add(new Option(label(item), id(item))); });
  }

  async function loadMatters() {
    var matters = await json(await api("/api/word-addin/matters"));
    fillSelect($("matter-select"), matters, function (m) { return m.title; }, function (m) { return m.matterId; });
    if (matters.some(function (m) { return m.matterId === matterHint; })) $("matter-select").value = matterHint;
    if (!$("matter-select").value && matters.length === 1) $("matter-select").value = matters[0].matterId;
    setStatus("auth-status", "Signed in. Choose a matter and server-issued review copy.");
    await loadCopies();
  }

  async function loadCopies() {
    var matterId = $("matter-select").value;
    if (!pending) session = null;
    fillSelect($("copy-select"), [], function () {}, function () {});
    if (!matterId) return;
    var result = await json(await api("/api/word-addin/matters/" + encodeURIComponent(matterId) + "/working-copies"));
    fillSelect($("copy-select"), result.workingCopies, function (copy) { return new Date(copy.created_at).toLocaleString() + " · " + copy.working_copy_id.slice(0, 8); }, function (copy) { return copy.working_copy_id; });
    if (result.workingCopies.length === 1) $("copy-select").value = result.workingCopies[0].working_copy_id;
    $("issue-copy").dataset.fromStudio = result.workingCopies.length ? "false" : "true";
    setStatus("session-status", result.workingCopies.length ? "Choose the copy matching your local document." : "No working copies. Issue one from a generated draft.");
  }

  async function openCopy() {
    var value = { workingCopyId: $("copy-select").value };
    session = await json(await post("/api/word-addin/matters/" + encodeURIComponent($("matter-select").value) + "/sessions", value));
    setStatus("session-status", "Review session connected. Download and open this exact working copy before editing.");
    await loadSessionPanels(session.sessionId);
  }

  async function issueCopy() {
    var matterId = $("matter-select").value;
    var body = $("issue-copy").dataset.fromStudio === "true" ? { fromStudioDraft: true } : {};
    var issued = await json(await post("/api/word-addin/matters/" + encodeURIComponent(matterId) + "/working-copies", body));
    await loadCopies();
    $("copy-select").value = issued.workingCopyId;
    session = issued;
    setStatus("session-status", "New review copy issued. Download and open this exact document.");
    await loadSessionPanels(session.sessionId);
  }

  function jumpToAnchor(anchorTag) {
    if (!hostReady) return Promise.reject(new Error("Open this pane in Word to jump to an anchor."));
    return Word.run(async function (context) {
      var controls = context.document.body.contentControls.getByTag(anchorTag);
      controls.load("items");
      await context.sync();
      if (!controls.items.length) throw new Error("Anchor missing from this document. Check the selected working copy.");
      controls.items[0].select();
      await context.sync();
      $("anchor-tag").value = anchorTag;
      if (session && online) await publishPresence(anchorTag);
    });
  }

  function renderPanel(id, items, kind) {
    var list = $(id);
    list.replaceChildren();
    if (!items.length) { var empty = document.createElement("li"); empty.textContent = "No items recorded."; list.appendChild(empty); }
    items.forEach(function (item) {
      var li = document.createElement("li");
      var button = document.createElement("button");
      button.type = "button";
      button.textContent = "Jump to " + item.anchorTag;
      button.disabled = !hostReady;
      button.addEventListener("click", function () { run("sync-status", function () { return jumpToAnchor(item.anchorTag); }); });
      var detail = document.createElement("div");
      detail.textContent = kind === "finding" ? "[" + item.severity + "] " + item.ruleId + ": " + item.message : item.quote + " (" + item.sourceRef + ")";
      li.append(button, detail); list.appendChild(li);
    });
  }

  async function loadSessionPanels(sessionId) {
    var path = "/api/word-addin/sessions/" + sessionId;
    var data = await Promise.all([api(path + "/findings").then(json), api(path + "/provenance").then(json)]);
    renderPanel("findings-list", data[0], "finding");
    renderPanel("provenance-list", data[1], "provenance");
  }

  async function publishPresence(anchorTag) { if (session && online) await json(await post("/api/word-addin/sessions/" + session.sessionId + "/presence", { anchorTag: anchorTag, status: "active" })); }
  async function acquireBlockLock(anchorTag) { if (!anchorTag) throw new Error("Enter or select an anchor first."); await json(await post("/api/word-addin/sessions/" + session.sessionId + "/locks", { anchorTag: anchorTag })); setStatus("sync-status", "Cooperative edit lock acquired."); }

  async function downloadWorkingCopyLocalDisk() {
    var response = await api("/api/word-addin/working-copies/" + session.workingCopyId + "/document");
    if (!response.ok) throw new Error("Download failed. Verify the selected working copy.");
    var objectUrl = URL.createObjectURL(await response.blob());
    var link = document.createElement("a");
    link.href = objectUrl;
    link.download = "word_review.docx";
    link.dataset.downloadTarget = "local-disk";
    document.body.appendChild(link);
    link.click(); link.remove();
    window.setTimeout(function () { URL.revokeObjectURL(objectUrl); }, 1000);
    setStatus("download-status", "Download started. Save to local disk and open this exact copy in Word.");
  }

  function officeResult(call) {
    return new Promise(function (resolve, reject) { call(function (result) { if (result.status === Office.AsyncResultStatus.Succeeded) resolve(result.value); else reject(new Error(result.error && result.error.message || "Word could not read the document.")); }); });
  }

  async function getCurrentOoxmlBase64() {
    if (!hostReady) throw new Error("Open this pane inside Word first.");
    var file = await officeResult(function (callback) { Office.context.document.getFileAsync(Office.FileType.Compressed, { sliceSize: 65536 }, callback); });
    try {
      if (file.size > 10 * 1024 * 1024) throw new Error("Document exceeds the 10 MB working-copy limit.");
      var bytes = new Uint8Array(file.size);
      var offset = 0;
      for (var index = 0; index < file.sliceCount; index++) {
        var slice = await officeResult(function (callback) { file.getSliceAsync(index, callback); });
        var part = Uint8Array.from(slice.data);
        bytes.set(part, offset); offset += part.length;
      }
      if (offset !== file.size || bytes[0] !== 0x50 || bytes[1] !== 0x4b) throw new Error("Word did not return a complete .docx package.");
      var chunks = [];
      for (var start = 0; start < bytes.length; start += 16384) chunks.push(String.fromCharCode.apply(null, bytes.subarray(start, start + 16384)));
      return window.btoa(chunks.join(""));
    } finally { await officeResult(function (callback) { file.closeAsync(callback); }).catch(function () {}); }
  }

  async function queueOfflineEdit() {
    if (!session) throw new Error("Open a review session first.");
    pending = { sessionId: session.sessionId, baseRevisionId: session.baseRevisionId, commitNonce: session.commitNonce, ooxmlBase64: await getCurrentOoxmlBase64() };
    setStatus("sync-status", "Current document snapshot queued in memory. Keep Word open until synced; save your file locally.");
  }

  async function syncPending(rebase) {
    if (!pending) throw new Error("No queued edits to submit.");
    var resolutionMap = {};
    if (resolutionRequired) {
      try { resolutionMap = JSON.parse($("resolution-map").value); } catch (_error) { throw new Error("Enter a valid JSON resolution map for the listed conflicts."); }
    }
    var response = await post("/api/word-addin/sessions/" + pending.sessionId + (rebase ? "/rebase" : "/sync"), {
      baseRevisionId: pending.baseRevisionId, commitNonce: pending.commitNonce, ooxmlBase64: pending.ooxmlBase64, resolutionMap: resolutionMap
    });
    var body = await response.json().catch(function () { return {}; });
    if (response.ok && ["SYNCED", "NO_CONTENT_CHANGE"].indexOf(body.outcome) !== -1) {
      pending = null; resolutionRequired = null; $("resolution-map").value = "{}";
      if (body.outcome === "SYNCED") {
        session = null;
        setStatus("sync-status", "Tracked changes saved and queued for verification. Issue and open a fresh working copy for the next edit.");
      } else setStatus("sync-status", "No canonical content change. Comments have been checked.");
      return;
    }
    if (body.error === "SYNC_NEEDS_RESOLUTION") {
      resolutionRequired = body.resolutionRequired || {};
      $("resolution-details").textContent = JSON.stringify(resolutionRequired, null, 2);
      setStatus("sync-status", "Resolve the listed anchor conflicts before retrying. Your local file is preserved.");
    } else if (body.error === "REVISION_STALE") {
      setStatus("sync-status", "Remote revision changed. Choose assisted rebase; the local document is preserved.");
    } else throw new Error(body.message || body.error || "Submission failed; queued edit preserved.");
  }

  async function flushOfflineQueue() { return syncPending(false); }
  async function assistedRebaseQueued() { return syncPending(true); }
  async function submitTrackedChanges() { await queueOfflineEdit(); await flushOfflineQueue(); }
  async function syncWordComments() { var response = await post("/api/word-addin/sessions/" + session.sessionId + "/comments", { ooxmlBase64: await getCurrentOoxmlBase64() }); await json(response); setStatus("sync-status", "Word comments synced."); }

  function initialize() {
    renderState();
    $("sign-in").addEventListener("click", function () { run("auth-status", async function () { await authenticate(); await loadMatters(); }); });
    $("use-token").addEventListener("click", function () { run("auth-status", async function () { var input = $("manual-token"); var value = input.value; input.value = ""; useToken(value, 900); if (!pending) await loadMatters(); else setStatus("auth-status", "Session refreshed. Reconnect and retry your queued edit."); }); });
    $("sign-out").addEventListener("click", function () { token = ""; expiresAt = 0; session = null; fillSelect($("matter-select"), [], function () {}, function () {}); fillSelect($("copy-select"), [], function () {}, function () {}); $("findings-list").replaceChildren(); $("provenance-list").replaceChildren(); setStatus("auth-status", "Signed out."); renderState(); });
    $("matter-select").addEventListener("change", function () { run("session-status", loadCopies); });
    $("copy-select").addEventListener("change", function () { session = null; renderState(); });
    $("open-copy").addEventListener("click", function () { run("session-status", openCopy); });
    $("issue-copy").addEventListener("click", function () { run("session-status", issueCopy); });
    $("download-local").addEventListener("click", function () { run("download-status", downloadWorkingCopyLocalDisk); });
    $("ack-remote").addEventListener("change", function (event) { setStatus("disclosure-text", event.target.checked ? "Remote storage acknowledged. Non-ZDR retention may apply." : disclosure); });
    $("refresh-session").addEventListener("click", function () { run("sync-status", function () { return loadSessionPanels(session.sessionId); }); });
    $("sync-tracked").addEventListener("click", function () { run("sync-status", submitTrackedChanges); });
    $("queue-offline").addEventListener("click", function () { run("sync-status", queueOfflineEdit); });
    $("flush-queue").addEventListener("click", function () { run("sync-status", flushOfflineQueue); });
    $("rebase-local").addEventListener("click", function () { run("sync-status", assistedRebaseQueued); });
    $("sync-comments").addEventListener("click", function () { run("sync-status", syncWordComments); });
    $("lock-anchor").addEventListener("click", function () { run("sync-status", function () { return acquireBlockLock($("anchor-tag").value.trim()); }); });
    window.addEventListener("online", function () { online = true; renderState(); });
    window.addEventListener("offline", function () { online = false; renderState(); });
    if (typeof Office === "undefined" || typeof Office.onReady !== "function") setStatus("host-status", "Word host unavailable. You may preview saved review data with a short-lived token.");
    else Office.onReady(function (info) { var assessment = evaluateHostFloor(probeHostEnvironment(info)); hostReady = assessment.supported; setStatus("host-status", assessment.message); renderState(); });
  }

  window.PatentStudioWordAddin = {
    evaluateHostFloor: evaluateHostFloor, jumpToAnchor: jumpToAnchor, publishPresence: publishPresence,
    acquireBlockLock: acquireBlockLock, syncWordComments: syncWordComments, queueOfflineEdit: queueOfflineEdit,
    flushOfflineQueue: flushOfflineQueue, assistedRebaseQueued: assistedRebaseQueued, watermark: "REVIEW — NOT FOR FILING"
  };
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", initialize);
  else initialize();
}());
