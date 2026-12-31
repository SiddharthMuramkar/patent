import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { Pool, type PoolClient } from "pg";
import type { UserIdentity } from "../src/access";
import {
  WORD_ADDIN_MAX_OOXML_BYTES,
  buildCanonicalSpec,
  createAesGcmSnapshotCipher,
  createPythonWordEngine,
  makeWordAddinOperations,
  type WordSpecInput,
} from "../src/word-addin";
import {
  buildConflictResolutionMap,
  createOfflineEditQueue,
  createOpsWordSyncTransport,
  flushOfflineQueue,
  makeWordAddinCollabOperations,
  rebaseOfflineItem,
} from "../src/word-addin-collab";
import { makeTenancyOperations } from "../src/tenancy";
import {
  authenticateWithPkceDialog,
  buildRetentionDisclosure,
  createMemoryTokenStore,
  createPkcePair,
  createWordTaskpaneController,
  evaluateHostFloor,
  validateAddinManifest,
  validateTaskpaneCsp,
  validateTaskpaneScript,
  type HostEnvironment,
  type WordTaskpaneHost,
} from "../src/word-host";

type TestIdentity = UserIdentity & { id: string };

const adminUrl = () => {
  const url = new URL(process.env.PATENT_TEST_ADMIN_DATABASE_URL ?? "");
  assert.ok(["localhost", "127.0.0.1"].includes(url.hostname), "Use a disposable localhost Postgres cluster.");
  return url;
};
const sha256 = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");

const WORKER_DIR = fileURLToPath(new URL("../../worker/", import.meta.url));
const VENV_PYTHON = path.join(WORKER_DIR, ".venv", "bin", "python");

function pythonCommand(script: string): { command: string; args: string[] } {
  if (existsSync(VENV_PYTHON)) return { command: VENV_PYTHON, args: ["-c", script] };
  return { command: "uv", args: ["run", "--locked", "--offline", "--directory", WORKER_DIR, "python", "-c", script] };
}

const MUTATION_SCRIPT = String.raw`
import base64, copy, io, json, sys, zipfile
from lxml import etree

W = "http://schemas.openxmlformats.org/wordprocessingml/2006/main"
M = "http://schemas.openxmlformats.org/officeDocument/2006/math"
def w(tag): return "{%s}%s" % (W, tag)
def m(tag): return "{%s}%s" % (M, tag)

payload = json.loads(sys.stdin.read())
docx = base64.b64decode(payload["docx_b64"])
mutation = payload["mutation"]

def read_entries(blob):
    source = zipfile.ZipFile(io.BytesIO(blob))
    return [(info.filename, source.read(info.filename)) for info in source.infolist()]

def write_entries(entries):
    out = io.BytesIO()
    with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as target:
        for name, data in entries:
            info = zipfile.ZipInfo(name, date_time=(2026, 1, 1, 0, 0, 0))
            info.compress_type = zipfile.ZIP_DEFLATED
            target.writestr(info, data)
    return out.getvalue()

def doc_root(entries):
    for name, data in entries:
        if name == "word/document.xml":
            return etree.fromstring(data)
    raise AssertionError("missing document.xml")

def set_document(entries, root):
    data = etree.tostring(root, xml_declaration=True, encoding="UTF-8", standalone=True)
    return [(name, data if name == "word/document.xml" else blob) for name, blob in entries]

def find_sdt(root, tag):
    for sdt in root.iter(w("sdt")):
        tag_el = sdt.find("%s/%s" % (w("sdtPr"), w("tag")))
        if tag_el is not None and tag_el.get(w("val")) == tag:
            return sdt
    raise AssertionError("missing sdt " + tag)

def paragraph_of(root, tag):
    sdt = find_sdt(root, tag)
    p = sdt.find("%s/%s" % (w("sdtContent"), w("p")))
    if p is None:
        raise AssertionError("missing paragraph " + tag)
    return p

def make_tracked(old, new, author, rid):
    dele = etree.Element(w("del"))
    dele.set(w("id"), str(rid)); dele.set(w("author"), author); dele.set(w("date"), "2026-01-01T00:00:00Z")
    rd = etree.SubElement(dele, w("r")); etree.SubElement(rd, w("delText")).text = old
    ins = etree.Element(w("ins"))
    ins.set(w("id"), str(rid + 1)); ins.set(w("author"), author); ins.set(w("date"), "2026-01-01T00:00:00Z")
    ri = etree.SubElement(ins, w("r")); etree.SubElement(ri, w("t")).text = new
    return dele, ins

def tracked_replace(paragraph, old, new, author, markup, rid=100):
    for node in paragraph.iter(w("t")):
        if node.text and old in node.text:
            before, after = node.text.split(old, 1)
            run = node.getparent(); parent = run.getparent()
            index = list(parent).index(run)
            if markup:
                node.text = before
                dele, ins = make_tracked(old, new, author, rid)
                parent.insert(index + 1, dele)
                parent.insert(index + 2, ins)
                if after:
                    extra = etree.Element(w("r")); etree.SubElement(extra, w("t")).text = after
                    parent.insert(index + 3, extra)
                if not (node.text or ""):
                    parent.remove(run)
            else:
                node.text = before + new + after
            return
    raise AssertionError("text not found: " + old)

op = mutation["op"]
entries = read_entries(docx)
root = doc_root(entries)

if op == "tracked_replace":
    author = mutation.get("author", "user_rev")
    markup = mutation.get("markup", True)
    p = paragraph_of(root, mutation["anchor"])
    tracked_replace(p, mutation["old"], mutation["new"], author, markup)
    docx_out = write_entries(set_document(entries, root))
elif op == "delete_block_tracked":
    p = paragraph_of(root, mutation["anchor"])
    rid = 400
    for run in list(p):
        if run.tag != w("r"):
            continue
        txt = "".join(n.text or "" for n in run.iter(w("t")))
        idx = list(p).index(run)
        p.remove(run)
        if not txt:
            continue
        dele = etree.Element(w("del"))
        dele.set(w("id"), str(rid)); dele.set(w("author"), mutation.get("author", "user_rev")); dele.set(w("date"), "2026-01-01T00:00:00Z")
        rd = etree.SubElement(dele, w("r")); etree.SubElement(rd, w("delText")).text = txt
        p.insert(idx, dele); rid += 1
    docx_out = write_entries(set_document(entries, root))
elif op == "remove_block":
    sdt = find_sdt(root, mutation["anchor"])
    sdt.getparent().remove(sdt)
    docx_out = write_entries(set_document(entries, root))
elif op == "move_after":
    body = root.find(w("body"))
    sdt = find_sdt(root, mutation["anchor"])
    anchor = find_sdt(root, mutation["afterTag"])
    body.remove(sdt)
    body.insert(list(body).index(anchor) + 1, sdt)
    docx_out = write_entries(set_document(entries, root))
elif op == "duplicate_block":
    original = find_sdt(root, mutation["anchor"])
    duplicate = copy.deepcopy(original)
    if mutation.get("newTag"):
        duplicate.find("%s/%s" % (w("sdtPr"), w("tag"))).set(w("val"), mutation["newTag"])
    p = duplicate.find("%s/%s" % (w("sdtContent"), w("p")))
    for child in list(p):
        p.remove(child)
    ins = etree.SubElement(p, w("ins"))
    ins.set(w("id"), "501"); ins.set(w("author"), mutation.get("author", "user_rev")); ins.set(w("date"), "2026-01-01T00:00:00Z")
    ri = etree.SubElement(ins, w("r")); etree.SubElement(ri, w("t")).text = mutation["newText"]
    parent = original.getparent()
    parent.insert(list(parent).index(original) + 1, duplicate)
    docx_out = write_entries(set_document(entries, root))
elif op == "table_cell":
    p = paragraph_of(root, mutation["anchor"])
    tracked_replace(p, mutation["old"], mutation["new"], mutation.get("author", "user_rev"), True, 600)
    docx_out = write_entries(set_document(entries, root))
elif op == "equation":
    p = paragraph_of(root, mutation["anchor"])
    math = next(p.iter(m("oMath")))
    for child in list(math):
        math.remove(child)
    for kind, text, rid in (("del", mutation["old"], 700), ("ins", mutation["new"], 701)):
        wrap = etree.SubElement(math, w(kind))
        wrap.set(w("id"), str(rid)); wrap.set(w("author"), mutation.get("author", "user_rev")); wrap.set(w("date"), "2026-01-01T00:00:00Z")
        mr = etree.SubElement(wrap, m("r")); mt = etree.SubElement(mr, m("t")); mt.text = text
    docx_out = write_entries(set_document(entries, root))
elif op == "add_malformed_deltext":
    p = paragraph_of(root, mutation["anchor"])
    run = etree.SubElement(p, w("r")); etree.SubElement(run, w("delText")).text = "orphan"
    docx_out = write_entries(set_document(entries, root))
elif op == "format_bold":
    p = paragraph_of(root, mutation["anchor"])
    run = next(p.iter(w("r")))
    rpr = etree.Element(w("rPr")); etree.SubElement(rpr, w("b")); run.insert(0, rpr)
    docx_out = write_entries(set_document(entries, root))
elif op == "accept_all":
    for parent in root.iter():
        for child in list(parent):
            if child.tag in (w("del"), w("moveFrom")):
                parent.remove(child)
            elif child.tag in (w("ins"), w("moveTo")):
                idx = list(parent).index(child); parent.remove(child)
                for offset, grand in enumerate(list(child)):
                    parent.insert(idx + offset, grand)
    docx_out = write_entries(set_document(entries, root))
elif op == "reject_all":
    for parent in root.iter():
        for child in list(parent):
            if child.tag in (w("ins"), w("moveTo")):
                parent.remove(child)
            elif child.tag in (w("del"), w("moveFrom")):
                idx = list(parent).index(child); parent.remove(child)
                for offset, grand in enumerate(list(child)):
                    for node in grand.iter(w("delText")):
                        node.tag = w("t")
                    parent.insert(idx + offset, grand)
    docx_out = write_entries(set_document(entries, root))
elif op == "add_comment":
    p = paragraph_of(root, mutation["anchor"])
    cid = str(mutation["id"])
    start = etree.Element(w("commentRangeStart")); start.set(w("id"), cid); p.insert(0, start)
    end = etree.Element(w("commentRangeEnd")); end.set(w("id"), cid); p.append(end)
    rr = etree.Element(w("r")); ref = etree.SubElement(rr, w("commentReference")); ref.set(w("id"), cid); p.append(rr)
    entries = set_document(entries, root)
    names = {name for name, _ in entries}
    if "word/comments.xml" in names:
        entries = [
            (name, (lambda r: (etree.SubElement(etree.fromstring(blob), w("comment")) and None) or blob)(blob))
            if False else (name, blob) for name, blob in entries
        ]
        updated = []
        for name, blob in entries:
            if name == "word/comments.xml":
                croot = etree.fromstring(blob)
                comment = etree.SubElement(croot, w("comment"))
                comment.set(w("id"), cid); comment.set(w("author"), mutation.get("author", "user_rev"))
                comment.set(w("date"), "2026-01-01T00:00:00Z")
                cp = etree.SubElement(comment, w("p")); cr = etree.SubElement(cp, w("r"))
                etree.SubElement(cr, w("t")).text = mutation["body"]
                blob = etree.tostring(croot, xml_declaration=True, encoding="UTF-8", standalone=True)
            updated.append((name, blob))
        entries = updated
    else:
        croot = etree.Element(w("comments"), nsmap={"w": W})
        comment = etree.SubElement(croot, w("comment"))
        comment.set(w("id"), cid); comment.set(w("author"), mutation.get("author", "user_rev"))
        comment.set(w("date"), "2026-01-01T00:00:00Z")
        cp = etree.SubElement(comment, w("p")); cr = etree.SubElement(cp, w("r"))
        etree.SubElement(cr, w("t")).text = mutation["body"]
        entries.append(("word/comments.xml", etree.tostring(croot, xml_declaration=True, encoding="UTF-8")))
        updated = []
        for name, blob in entries:
            if name == "word/_rels/document.xml.rels":
                rels = etree.fromstring(blob)
                rel = etree.SubElement(rels, "{http://schemas.openxmlformats.org/package/2006/relationships}Relationship")
                rel.set("Id", "rIdWordAddinComments")
                rel.set("Type", "http://schemas.openxmlformats.org/officeDocument/2006/relationships/comments")
                rel.set("Target", "comments.xml")
                blob = etree.tostring(rels, xml_declaration=True, encoding="UTF-8", standalone=True)
            if name == "[Content_Types].xml":
                ct = etree.fromstring(blob)
                ov = etree.SubElement(ct, "{http://schemas.openxmlformats.org/package/2006/content-types}Override")
                ov.set("PartName", "/word/comments.xml")
                ov.set("ContentType", "application/vnd.openxmlformats-officedocument.wordprocessingml.comments+xml")
                blob = etree.tostring(ct, xml_declaration=True, encoding="UTF-8", standalone=True)
            updated.append((name, blob))
        entries = updated
    docx_out = write_entries(entries)
elif op == "add_macro":
    entries.append(("word/vbaProject.bin", b"SYNTHETIC-MACRO"))
    docx_out = write_entries(entries)
elif op == "inject_xxe":
    updated = []
    for name, blob in entries:
        if name == "word/document.xml":
            text = blob.decode("utf-8")
            text = text.replace("?>", '?><!DOCTYPE foo [<!ENTITY xxe SYSTEM "file:///etc/passwd">]>', 1)
            text = text.replace("The ramp folds along a hinge.", "&xxe;", 1)
            blob = text.encode("utf-8")
        updated.append((name, blob))
    docx_out = write_entries(updated)
else:
    raise AssertionError("unknown op " + op)

json.dump({"docx_b64": base64.b64encode(docx_out).decode("ascii")}, sys.stdout)
`;

function runPythonJson(script: string, input: string): Record<string, unknown> {
  const { command, args } = pythonCommand(script);
  const result = spawnSync(command, args, {
    cwd: WORKER_DIR,
    input,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  assert.equal(result.status, 0, result.stderr || "python helper failed");
  return JSON.parse(result.stdout) as Record<string, unknown>;
}

function mutate(docx: Buffer, mutation: Record<string, unknown>): Buffer {
  const response = runPythonJson(MUTATION_SCRIPT, JSON.stringify({
    docx_b64: docx.toString("base64"),
    mutation,
  }));
  return Buffer.from(response.docx_b64 as string, "base64");
}

const INSPECT_SCRIPT = String.raw`
import base64, io, json, sys, zipfile
from lxml import etree
W = "http://schemas.openxmlformats.org/wordprocessingml/2006/main"
def w(tag): return "{%s}%s" % (W, tag)
data = json.loads(sys.stdin.read())
blob = base64.b64decode(data["docx_b64"])
archive = zipfile.ZipFile(io.BytesIO(blob))
names = archive.namelist()
document = etree.fromstring(archive.read("word/document.xml"))
settings = etree.fromstring(archive.read("word/settings.xml"))
tags = []
paragraphs = []
for sdt in document.iter(w("sdt")):
    tag_el = sdt.find("%s/%s" % (w("sdtPr"), w("tag")))
    if tag_el is None: continue
    tag = tag_el.get(w("val"))
    tags.append(tag)
    p = sdt.find("%s/%s" % (w("sdtContent"), w("p")))
    if p is not None:
        text = "".join(n.text or "" for n in p.iter(w("t")))
        paragraphs.append({"tag": tag, "text": text})
headers = [archive.read(name).decode("utf-8") for name in names if name.startswith("word/header")]
custom = archive.read("customXml/item1.xml").decode("utf-8") if "customXml/item1.xml" in names else ""
comments = archive.read("word/comments.xml").decode("utf-8") if "word/comments.xml" in names else ""
print(json.dumps({
    "tags": tags,
    "paragraphs": paragraphs,
    "watermark": any("REVIEW — NOT FOR FILING" in h for h in headers),
    "trackRevisions": settings.find(w("trackRevisions")) is not None,
    "customXml": custom,
    "commentsXml": comments,
    "xmlWellFormed": True,
}))
`;

function inspectDocx(docx: Buffer): {
  tags: string[];
  paragraphs: Array<{ tag: string; text: string }>;
  watermark: boolean;
  trackRevisions: boolean;
  customXml: string;
  commentsXml: string;
} {
  const { command, args } = pythonCommand(INSPECT_SCRIPT);
  const result = spawnSync(command, args, {
    cwd: WORKER_DIR,
    input: JSON.stringify({ docx_b64: docx.toString("base64") }),
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout) as ReturnType<typeof inspectDocx>;
}

function sampleSpecInput(): WordSpecInput {
  return {
    title: "Synthetic folding ramp",
    description: [
      { id: "P.0001", text: "The ramp folds along a hinge.", grounding: ["C1.E1"], slotKey: "desc-1" },
      { id: "P.0002", text: "A stop limits travel.", grounding: ["C1.E2"], slotKey: "desc-2" },
      { id: "P.0003", text: "A second hinge brace grounds the hinge.", grounding: ["C1.E1"], slotKey: "desc-3" },
    ],
    abstract: [{ id: "P.0004", text: "A folding ramp with a hinge and stop.", slotKey: "abstract" }],
    claims: [{
      number: 1,
      text: "A folding ramp system.",
      elements: [
        { number: 1, text: "a hinge along an edge;" },
        { number: 2, text: "a stop limiting travel." },
      ],
    }],
    tables: [{ id: "T.0001", rows: [["A", "B"], ["C", "D"]], slotKey: "table-1" }],
    equations: [{ id: "EQ.0001", text: "x+y", slotKey: "eq-1" }],
    drawings: [{ id: "D.0001", figure: 1, refNumeral: "REF-0001", slotKey: "drawing-1" }],
    readOnlyBlocks: [
      { kind: "image" },
      { kind: "footnote", text: "Synthetic footnote." },
      { kind: "field", text: "Synthetic field." },
    ],
    findings: [
      { anchorTag: "P.0001", ruleId: "GROUNDING", severity: "warning", message: "Confirm hinge support." },
      { anchorTag: "CL.1", ruleId: "DETECTABILITY", severity: "warning", message: "Confirm detectability." },
    ],
    provenance: [
      { anchorTag: "P.0001", sourceRef: "KG.N0001", kgNodeId: "KG.N0001", quote: "Synthetic hinge fact." },
    ],
    annotations: [{ anchorTag: "P.0002", body: "Canonical annotation on stop." }],
  };
}

test("Word Add-in manifest, strict CSP, host-floor gate, PKCE memory-only auth and retention disclosure (thin host seam)", async () => {
  const manifest = await readFile(new URL("../../office-addin/manifest.xml", import.meta.url), "utf8");
  const taskpaneHtml = await readFile(new URL("../../office-addin/taskpane.html", import.meta.url), "utf8");
  const taskpaneJs = await readFile(new URL("../../office-addin/taskpane.js", import.meta.url), "utf8");
  const appsource = JSON.parse(await readFile(new URL("../../office-addin/appsource-manifest.json", import.meta.url), "utf8"));
  const notes = await readFile(new URL("../../office-addin/appsource-notes.md", import.meta.url), "utf8");

  // Validate the XML manifest is well-formed with real lxml.
  const parsedManifest = runPythonJson(
    "import json,sys; from lxml import etree; etree.fromstring(sys.stdin.buffer.read()); print(json.dumps({'ok': True}))",
    manifest,
  );
  assert.equal(parsedManifest.ok, true);
  const manifestCheck = validateAddinManifest(manifest);
  assert.equal(manifestCheck.valid, true, manifestCheck.issues.join("; "));
  assert.match(manifest, /<Permissions>ReadWriteDocument<\/Permissions>/);
  assert.match(manifest, /<Set Name="WordApi" MinVersion="1\.6"\/>/);
  assert.match(manifest, /<VersionOverrides/);
  assert.match(manifest, /<SupportUrl/);
  const cspCheck = validateTaskpaneCsp(taskpaneHtml);
  assert.equal(cspCheck.valid, true, cspCheck.issues.join("; "));
  assert.match(taskpaneHtml, /script-src 'self' https:\/\/appsforoffice\.microsoft\.com/);
  assert.doesNotMatch(taskpaneHtml, /<iframe/i);
  const scriptCheck = validateTaskpaneScript(taskpaneJs);
  assert.equal(scriptCheck.valid, true, scriptCheck.issues.join("; "));
  assert.equal(appsource.appSourceReady, true);
  assert.equal(appsource.permissions, "ReadWriteDocument");
  assert.equal(appsource.minimumRequirementSet.version, "1.6");
  assert.equal(appsource.taskpaneCsp["script-src"], "'self' https://appsforoffice.microsoft.com");
  assert.equal(appsource.retentionDisclosure.defaultDownloadTarget, "local-disk");
  assert.equal(appsource.auth.flow.includes("PKCE"), true);
  assert.equal(appsource.auth.iframeAllowed, false);
  assert.match(notes, /Centralized Deployment/);
  assert.match(notes, /PASSWORD_PROTECTED/);
  assert.match(notes, /M365\/OneDrive\/Copilot/);

  const supported: HostEnvironment[] = [
    { platform: "windows-webview2", officeVersion: "m365-current", wordApiVersion: "1.6" },
    { platform: "windows-webview2", officeVersion: "word-2024", wordApiVersion: "1.6" },
    { platform: "mac", officeVersion: "m365-current", wordApiVersion: "1.6" },
    { platform: "web", officeVersion: "word-2024", wordApiVersion: "1.7" },
  ];
  for (const env of supported) {
    const result = evaluateHostFloor(env);
    assert.equal(result.supported, true, JSON.stringify(env));
    assert.equal(result.code, "SUPPORTED");
  }
  const refused: Array<[HostEnvironment, string]> = [
    [{ platform: "windows-webview2", officeVersion: "m365-current", wordApiVersion: "1.5" }, "UNSUPPORTED_HOST_API"],
    [{ platform: "ipad", officeVersion: "m365-current", wordApiVersion: "1.6" }, "UNSUPPORTED_PLATFORM"],
    [{ platform: "mobile", officeVersion: "m365-current", wordApiVersion: "1.6" }, "UNSUPPORTED_PLATFORM"],
    [{ platform: "windows-legacy", officeVersion: "m365-current", wordApiVersion: "1.6" }, "UNSUPPORTED_PLATFORM"],
    [{ platform: "windows-webview2", officeVersion: "office-2019", wordApiVersion: "1.6" }, "UNSUPPORTED_OFFICE_VERSION"],
    [{ platform: "windows-webview2", officeVersion: "office-2021", wordApiVersion: "1.6" }, "UNSUPPORTED_OFFICE_VERSION"],
    [{ platform: "windows-webview2", officeVersion: "m365-current", wordApiVersion: "1.6", document: { passwordProtected: true } }, "PASSWORD_PROTECTED"],
    [{ platform: "windows-webview2", officeVersion: "m365-current", wordApiVersion: "1.6", document: { irmProtected: true } }, "IRM_PROTECTED"],
    [{ platform: "windows-webview2", officeVersion: "m365-current", wordApiVersion: "1.6", document: { macroEnabled: true } }, "MACRO_ENABLED"],
    [{ platform: "windows-webview2", officeVersion: "m365-current", wordApiVersion: "1.6", document: { embeddedOle: true } }, "EMBEDDED_OLE"],
  ];
  for (const [env, code] of refused) {
    const result = evaluateHostFloor(env);
    assert.equal(result.supported, false, JSON.stringify(env));
    assert.equal(result.code, code);
    assert.ok(result.message.length > 10);
  }

  const disclosure = buildRetentionDisclosure();
  assert.equal(disclosure.defaultDownloadTarget, "local-disk");
  assert.equal(disclosure.localDiskDownloadDefault, true);
  assert.equal(disclosure.remoteStorageAllowed, false);
  assert.match(disclosure.text, /Microsoft 365/);
  assert.match(disclosure.text, /OneDrive/);
  assert.match(disclosure.text, /Copilot/);
  assert.match(disclosure.text, /non-ZDR/);
  assert.equal(buildRetentionDisclosure({ remoteStorageAcknowledged: true }).remoteStorageAllowed, true);

  const pkce = createPkcePair();
  assert.equal(pkce.codeChallenge, createHash("sha256").update(pkce.codeVerifier).digest("base64url"));
  assert.ok(pkce.codeVerifier.length >= 43);
  let clockMs = Date.parse("2026-01-15T12:00:00.000Z");
  const tokenStore = createMemoryTokenStore(() => clockMs);
  let iframeCreated = false;
  let dialogUrl = "";
  let dialogOptions: Record<string, unknown> | undefined;
  let tokenRequestBody: Record<string, unknown> | null = null;
  const authConfig = {
    authEndpoint: "https://api.workos.com/user_management/authorize",
    tokenEndpoint: "https://api.workos.com/user_management/authenticate",
    clientId: "client_synthetic_public",
    redirectUri: "https://word-addin.patent.example.test/oauth-callback.html",
  };
  // Capture the generated verifier by using a deterministic random source for both PKCE pair and state.
  const deterministicRandom = (size: number) => Buffer.alloc(size, 7);
  const expectedVerifier = deterministicRandom(32).toString("base64url");
  const expectedChallenge = createHash("sha256").update(expectedVerifier).digest("base64url");
  const host = {
    async displayDialogAsync(url: string, options?: { height?: number; width?: number }) {
      dialogUrl = url;
      dialogOptions = options;
      const parsed = new URL(url);
      assert.equal(parsed.searchParams.get("code_challenge_method"), "S256");
      assert.equal(parsed.searchParams.get("code_challenge"), expectedChallenge);
      return {
        type: "word-addin-auth",
        code: "one_time_code_123",
        state: parsed.searchParams.get("state"),
        origin: "https://api.workos.com",
      };
    },
  };
  const authResult = await authenticateWithPkceDialog({
    host,
    config: authConfig,
    tokenStore,
    nowMs: () => clockMs,
    random: deterministicRandom,
    fetchImpl: async (_url, init) => {
      tokenRequestBody = JSON.parse(init?.body ?? "{}") as Record<string, unknown>;
      assert.equal(tokenRequestBody.code_verifier, expectedVerifier);
      return {
        ok: true,
        status: 200,
        json: async () => ({
          access_token: "bearer_secret_token_987",
          refresh_token: "refresh_secret_654",
          expires_in: 900,
          token_type: "Bearer",
        }),
      };
    },
  });
  assert.equal(authResult.ok, true, JSON.stringify(authResult));
  assert.equal(dialogOptions?.height, 62);
  assert.equal(iframeCreated, false);
  assert.equal(dialogUrl.includes("bearer_secret_token"), false);
  const capturedTokenBody = tokenRequestBody as Record<string, unknown> | null;
  assert.equal(capturedTokenBody?.grant_type, "authorization_code");
  assert.equal(capturedTokenBody?.code, "one_time_code_123");
  assert.equal(tokenStore.getAccessToken(clockMs), "bearer_secret_token_987");
  assert.equal(tokenStore.hasTokens(clockMs + 901_000), false);
  assert.equal(authResult.ok && authResult.memoryOnly, true);
  // Token is not present in auth result payload.
  assert.equal(JSON.stringify(authResult).includes("bearer_secret_token_987"), false);
  // TTL over one hour rejected.
  const longTtl = await authenticateWithPkceDialog({
    host,
    config: authConfig,
    tokenStore: createMemoryTokenStore(() => clockMs),
    nowMs: () => clockMs,
    random: deterministicRandom,
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => ({ access_token: "x", expires_in: 7200, token_type: "Bearer" }),
    }),
  });
  assert.equal(longTtl.ok, false);
  assert.equal(!longTtl.ok && longTtl.code, "TOKEN_TTL_TOO_LONG");
  // State mismatch rejected and never exchanges the code.
  let exchangeCalled = false;
  const badState = await authenticateWithPkceDialog({
    host: { async displayDialogAsync() { return { type: "word-addin-auth", code: "c", state: "wrong", origin: "https://api.workos.com" }; } },
    config: authConfig,
    tokenStore: createMemoryTokenStore(() => clockMs),
    nowMs: () => clockMs,
    fetchImpl: async () => {
      exchangeCalled = true;
      return { ok: true, status: 200, json: async () => ({}) };
    },
  });
  assert.equal(badState.ok, false);
  assert.equal(!badState.ok && badState.code, "AUTH_STATE_MISMATCH");
  assert.equal(exchangeCalled, false);
  // Origin mismatch rejected.
  const badOrigin = await authenticateWithPkceDialog({
    host: { async displayDialogAsync() { return { type: "word-addin-auth", code: "c", state: "s", origin: "https://evil.example.test" }; } },
    config: authConfig,
    tokenStore: createMemoryTokenStore(() => clockMs),
    nowMs: () => clockMs,
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({}) }),
  });
  assert.equal(!badOrigin.ok && badOrigin.code, "AUTH_ORIGIN_MISMATCH");

  // Thin taskpane controller drives navigation, panels, disclosure, and online-only state.
  let selectedTag = "";
  let localDownload: { filename: string; bytes: number } | null = null;
  const apiPaths: Array<{ path: string; authHeader?: string }> = [];
  const stubHost: WordTaskpaneHost = {
    environment: { platform: "windows-webview2", officeVersion: "m365-current", wordApiVersion: "1.6" },
    async displayDialogAsync() {
      const state = new URL(dialogUrl).searchParams.get("state");
      return { type: "word-addin-auth", code: "code", state, origin: "https://api.workos.com" };
    },
    async selectContentControl(tag: string) {
      selectedTag = tag;
      return { tag, text: "The ramp folds along a hinge." };
    },
    async downloadLocalDisk(filename: string, bytes: Uint8Array) {
      localDownload = { filename, bytes: bytes.length };
    },
  };
  const controller = createWordTaskpaneController(stubHost, {
    config: authConfig,
    fetchAuth: async () => ({
      ok: true,
      status: 200,
      json: async () => ({ access_token: "controller_token", expires_in: 600, token_type: "Bearer" }),
    }),
    fetchApi: async (apiPath, init) => {
      apiPaths.push({ path: apiPath, authHeader: init.headers.authorization });
      if (apiPath.endsWith("/findings")) {
        return { status: 200, ok: true, json: async () => [{ findingId: "f1", anchorTag: "P.0001", ruleId: "GROUNDING", severity: "warning", message: "Confirm hinge support.", status: "open" }] };
      }
      return { status: 200, ok: true, json: async () => [{ provenanceId: "pr1", anchorTag: "P.0001", sourceRef: "KG.N0001", kgNodeId: "KG.N0001", quote: "Synthetic hinge fact.", eligible: true }] };
    },
    nowMs: () => clockMs,
    random: deterministicRandom,
    isOnline: () => true,
  });
  const initialized = controller.initialize();
  assert.equal(initialized.status, "ready");
  const auth = await controller.authenticate();
  assert.equal(auth.ok, true);
  const loaded = await controller.loadSession("session-1");
  assert.equal(loaded.ok, true);
  assert.equal("findings" in loaded && loaded.findings.length, 1);
  assert.equal(apiPaths.every((entry) => entry.authHeader === "Bearer controller_token"), true);
  assert.equal(apiPaths.some((entry) => entry.path.includes("controller_token")), false);
  const jumped = await controller.jumpToAnchor("P.0001");
  assert.equal(jumped.ok, true);
  assert.equal(selectedTag, "P.0001");
  const offline = controller.setOnline(false);
  assert.equal(offline.syncAllowed, false);
  assert.match(offline.banner ?? "", /offline/i);
  assert.equal((await controller.apiGet("/api/word-addin/sessions/session-1/findings")).status, 503);
  const local = await controller.downloadWorkingCopyLocalDisk("word_review.docx", new Uint8Array([1, 2, 3]));
  assert.equal(local.ok, true);
  assert.deepEqual(localDownload, { filename: "word_review.docx", bytes: 3 });
  const refusedController = createWordTaskpaneController(
    { ...stubHost, environment: { platform: "ipad", officeVersion: "m365-current", wordApiVersion: "1.6" } },
    { config: authConfig, fetchAuth: async () => { throw new Error("should not fetch"); }, fetchApi: async () => { throw new Error("should not fetch"); } },
  );
  assert.equal(refusedController.initialize().status, "refused");
  const refusedAuth = await refusedController.authenticate();
  assert.equal(refusedAuth.ok, false);
  assert.equal(!refusedAuth.ok && refusedAuth.code, "HOST_REFUSED");
});

async function withRuntimeRole<T>(
  pool: Pool,
  context: { tenantId: string; userId: string; now: Date },
  run: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  let discard = false;
  try {
    await client.query("BEGIN ISOLATION LEVEL READ COMMITTED");
    await client.query(
      "SELECT set_config('app.tenant_id', $1, true), set_config('app.user_id', $2, true), set_config('app.now', $3, true)",
      [context.tenantId, context.userId, context.now.toISOString()],
    );
    const result = await run(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    try {
      await client.query("ROLLBACK");
    } catch {
      discard = true;
    }
    throw error;
  } finally {
    client.release(discard);
  }
}

async function json<T = Record<string, any>>(response: Response): Promise<T> {
  return response.json() as Promise<T>;
}

test("Word Add-in working copies, PKCE session binding, walls, OOXML sync, re-anchoring, rebase, collaboration and claim re-freeze (Primary Seam)", { timeout: 240_000 }, async (t) => {
  const url = adminUrl();
  const name = `patent_test_${randomUUID().replaceAll("-", "")}`;
  const admin = new Pool({ connectionString: url.toString(), ssl: false });
  await admin.query(await readFile(new URL("../../db/bootstrap-roles.sql", import.meta.url), "utf8"));
  await admin.query(`CREATE DATABASE "${name}" OWNER patent_schema`);
  const dsn = (role: string) => {
    const roleUrl = new URL(url);
    roleUrl.pathname = `/${name}`;
    roleUrl.username = role;
    roleUrl.password = "";
    return roleUrl.toString();
  };
  const adminDb = new Pool({ connectionString: dsn("postgres"), ssl: false });
  const schema = new Pool({ connectionString: dsn("patent_schema"), ssl: false });
  const web = new Pool({ connectionString: dsn("patent_web"), ssl: false });
  t.after(async () => {
    await Promise.allSettled([web.end(), schema.end(), adminDb.end()]);
    try {
      await admin.query(`DROP DATABASE "${name}" WITH (FORCE)`);
    } finally {
      await admin.end();
    }
  });
  const migrations = (await readdir(new URL("../../db/migrations/", import.meta.url))).filter((file) => file.endsWith(".sql")).sort();
  for (const file of migrations) {
    await schema.query(await readFile(new URL(`../../db/migrations/${file}`, import.meta.url), "utf8"));
  }

  let clock = new Date("2026-01-15T12:00:00.000Z");
  const now = () => clock;
  const advance = (ms: number) => {
    clock = new Date(clock.getTime() + ms);
  };
  const identityByUser = new Map<string, UserIdentity | null>();
  let currentUser = "";
  const asUser = async <T>(identity: UserIdentity | null, run: () => Promise<T>): Promise<T> => {
    currentUser = identity?.id ?? "";
    identityByUser.set(currentUser, identity);
    return run();
  };
  const readIdentity = async () => identityByUser.get(currentUser) ?? null;

  const owner: TestIdentity = { id: "user_word_owner", email: "owner@word.example.test", emailVerified: true, orgId: "org_word_firm", orgRole: "tenant_owner", orgName: "Word IP LLP" };
  const reviewer: TestIdentity = { id: "user_word_reviewer", email: "reviewer@word.example.test", emailVerified: true, orgId: "org_word_firm", orgRole: "practitioner" };
  const reviewer2: TestIdentity = { id: "user_word_reviewer2", email: "reviewer2@word.example.test", emailVerified: true, orgId: "org_word_firm", orgRole: "member" };
  const associate: TestIdentity = { id: "user_word_associate", email: "associate@word.example.test", emailVerified: true, orgId: "org_word_firm", orgRole: "member" };
  const practitioner: TestIdentity = { id: "user_word_practitioner", email: "practitioner@word.example.test", emailVerified: true, orgId: "org_word_firm", orgRole: "practitioner" };
  const outsider: TestIdentity = { id: "user_word_outsider", email: "outsider@word.example.test", emailVerified: true, orgId: "org_word_firm", orgRole: "member" };

  const tenancy = makeTenancyOperations(web, readIdentity, { now });
  for (const identity of [owner, reviewer, reviewer2, associate, practitioner, outsider]) {
    assert.equal((await asUser(identity, () => tenancy.context())).status, 200);
  }
  const firm = await asUser(owner, async () => json(await tenancy.context()));
  const matter = await asUser(owner, async () => json(await tenancy.createMatter({ title: "Word Add-in synthetic matter" })));
  const matterId = matter.matterId as string;
  for (const [identity, role] of [
    [reviewer, "practitioner_reviewer"],
    [reviewer2, "practitioner_reviewer"],
    [associate, "practitioner_reviewer"],
    [practitioner, "practitioner_reviewer"],
  ] as const) {
    assert.equal((await asUser(owner, () => tenancy.grantMatterMember(matterId, { userId: identity.id, role }))).status, 201);
  }

  const cipher = createAesGcmSnapshotCipher(Buffer.alloc(32, 7));
  const engine = createPythonWordEngine();
  const wordOps = makeWordAddinOperations(web, readIdentity, { now, snapshotCipher: cipher, engine });
  const wrongKeyOps = makeWordAddinOperations(web, readIdentity, { now, snapshotCipher: createAesGcmSnapshotCipher(Buffer.alloc(32, 9)), engine });
  const collab = makeWordAddinCollabOperations(web, readIdentity, {
    now, engine, presenceTtlMs: 5_000, lockTtlMs: 10_000,
  });

  const countRows = async (table: string): Promise<number> => {
    const result = await adminDb.query<{ count: number }>(`SELECT count(*)::int AS count FROM patent.${table}`);
    return result.rows[0].count;
  };
  const revisionSpec = async (revisionId: string) => {
    const result = await adminDb.query<{ spec: any }>("SELECT spec FROM patent.word_addin_revisions WHERE revision_id = $1", [revisionId]);
    return result.rows[0].spec;
  };
  const headRevisionId = async (matter: string): Promise<string> => {
    const result = await adminDb.query<{ head_revision_id: string }>("SELECT head_revision_id FROM patent.word_addin_revision_heads WHERE matter_id = $1", [matter]);
    return result.rows[0].head_revision_id;
  };

  const issue = async (identity: TestIdentity, matter: string, input: Record<string, unknown> = {}) => {
    return asUser(identity, async () => {
      const response = await wordOps.issueWorkingCopy(matter, { spec: sampleSpecInput(), editMode: "phase2", ...input });
      const body: any = await json(response);
      return { response, body };
    });
  };
  const openSession = async (identity: TestIdentity, matter: string, workingCopyId: string) => {
    return asUser(identity, async () => {
      const response = await wordOps.openSession(matter, { workingCopyId });
      const body: any = await json(response);
      return { response, body };
    });
  };
  const download = async (identity: TestIdentity, workingCopyId: string) => {
    return asUser(identity, async () => {
      const response = await wordOps.downloadWorkingCopy(workingCopyId);
      const bytes = Buffer.from(await response.arrayBuffer());
      return { response, bytes };
    });
  };
  const sync = async (
    identity: TestIdentity,
    session: any,
    ooxml: Buffer,
    extra: Record<string, unknown> = {},
  ) => {
    return asUser(identity, async () => {
      const response = await wordOps.sync(session.sessionId, {
        commitNonce: session.commitNonce,
        baseRevisionId: session.baseRevisionId,
        ooxml,
        ...extra,
      });
      return { response, body: await json(response) };
    });
  };
  const rebase = async (
    identity: TestIdentity,
    session: any,
    ooxml: Buffer,
    extra: Record<string, unknown> = {},
  ) => {
    return asUser(identity, async () => {
      const response = await wordOps.rebase(session.sessionId, {
        commitNonce: session.commitNonce,
        baseRevisionId: session.baseRevisionId,
        ooxml,
        ...extra,
      });
      return { response, body: await json(response) };
    });
  };
  const mutateAs = (identity: TestIdentity | string, docx: Buffer, mutation: Record<string, unknown>) => {
    const authorId = typeof identity === "string" ? identity : identity.id;
    return mutate(docx, { ...mutation, author: mutation.author ?? authorId });
  };

  await t.test("issues word_review.docx working copies with anchors/watermark/opaque custom XML, panels, session binding and wall revocation", async () => {
    const issued = await issue(reviewer, matterId);
    assert.equal(issued.response.status, 201);
    const first = issued.body;
    assert.equal(first.editMode, "phase2");
    assert.ok(first.commitNonce.length >= 32);
    assert.equal(first.downloadUrl, `/api/word-addin/working-copies/${first.workingCopyId}/document`);
    assert.equal(first.blocks.some((block: any) => block.id === "P.0001"), true);
    assert.equal(first.blocks.some((block: any) => block.id === "C1.E1"), true);
    assert.equal(first.findingsCount, 2);
    assert.equal(first.provenanceCount, 1);

    const downloaded = await download(reviewer, first.workingCopyId);
    assert.equal(downloaded.response.status, 200);
    assert.equal(downloaded.response.headers.get("content-type"), "application/vnd.openxmlformats-officedocument.wordprocessingml.document");
    assert.match(downloaded.response.headers.get("content-disposition") ?? "", /word_review\.docx/);
    assert.equal(downloaded.response.headers.get("cache-control"), "private, no-store");
    const inspected = inspectDocx(downloaded.bytes);
    assert.equal(inspected.watermark, true);
    assert.equal(inspected.trackRevisions, true);
    for (const tag of ["P.0001", "P.0002", "P.0003", "P.0004", "CL.1", "C1.E1", "C1.E2", "T.0001", "EQ.0001", "D.0001"]) {
      assert.ok(inspected.tags.includes(tag), `missing anchor ${tag}`);
    }
    assert.match(inspected.customXml, /readOnly="true"/);
    assert.match(inspected.customXml, /sub_|op_/);
    assert.equal(inspected.customXml.includes(reviewer.email), false);
    assert.equal(inspected.customXml.includes(reviewer.id), false);
    assert.equal(inspected.customXml.includes(firm.tenantId), false);
    assert.equal(inspected.commentsXml.includes("Confirm hinge support."), true);
    assert.equal(inspected.commentsXml.includes("Canonical annotation on stop."), true);

    const secondIssued = await issue(reviewer, matterId);
    assert.equal(secondIssued.response.status, 201);
    assert.notEqual(secondIssued.body.documentSha256, first.documentSha256);

    const session = await asUser(reviewer, async () => json(await wordOps.getSession(first.sessionId)));
    assert.equal(session.baseRevisionId, first.baseRevisionId);
    assert.equal(session.baseIrHash, first.baseIrHash);
    assert.equal(session.memberId, first.memberId);
    assert.equal(session.onlineOnly, true);

    const findings = await asUser(reviewer, async () => json(await wordOps.listFindings(first.sessionId)));
    assert.equal(Array.isArray(findings), true);
    assert.equal(findings.length, 2);
    assert.deepEqual(findings.map((finding: any) => finding.anchorTag).sort(), ["CL.1", "P.0001"]);
    assert.equal(findings.every((finding: any) => finding.status === "open"), true);
    const provenance = await asUser(reviewer, async () => json(await wordOps.listProvenance(first.sessionId)));
    assert.equal(provenance.length, 1);
    assert.equal(provenance[0].anchorTag, "P.0001");
    assert.equal(provenance[0].eligible, true);
    assert.equal(first.blocks.some((block: any) => block.id === findings[0].anchorTag), true);
    assert.equal(first.blocks.some((block: any) => block.id === provenance[0].anchorTag), true);

    // Tampering with a server session binding fails closed.
    const tamperedIssued = await issue(reviewer, matterId);
    await adminDb.query("UPDATE patent.word_addin_sessions SET base_ir_hash = $1 WHERE session_id = $2", ["0".repeat(64), tamperedIssued.body.sessionId]);
    const tamperedSession = await asUser(reviewer, () => wordOps.getSession(tamperedIssued.body.sessionId));
    assert.equal(tamperedSession.status, 403);
    assert.equal((await json(tamperedSession)).error, "SESSION_BINDING_INVALID");
    const tamperedDoc = await download(reviewer, tamperedIssued.body.workingCopyId);
    const tamperedSync = await sync(reviewer, tamperedIssued.body, tamperedDoc.bytes);
    assert.equal(tamperedSync.response.status, 403);

    // Ethical wall blocks active sessions and downloads.
    const walledIssued = await issue(reviewer, matterId);
    const blocked = await asUser(owner, () => tenancy.blockEthicalWall(matterId, {
      blockedUserId: reviewer.id, reason: "37 CFR 11.110(a)(2) synthetic screen",
    }));
    assert.equal(blocked.status, 201);
    assert.equal([403, 404].includes((await asUser(reviewer, () => wordOps.getSession(walledIssued.body.sessionId))).status), true);
    assert.equal([403, 404].includes((await asUser(reviewer, () => wordOps.listFindings(walledIssued.body.sessionId))).status), true);
    assert.equal((await asUser(reviewer, () => wordOps.downloadWorkingCopy(walledIssued.body.workingCopyId))).status, 404);
    const walledDoc = await download(owner, walledIssued.body.workingCopyId);
    const walledSync = await sync(reviewer, walledIssued.body, walledDoc.bytes);
    assert.equal(walledSync.response.status, 404);

    // Revoked matter membership invalidates an active session.
    const revokedIssued = await issue(associate, matterId);
    const members = await asUser(owner, async () => json(await tenancy.listMatterMembers(matterId)));
    const associateMember = members.find((member: any) => member.userId === associate.id && member.revokedAt === null);
    assert.ok(associateMember);
    const revoked = await asUser(owner, () => tenancy.revokeMatterMember(matterId, associateMember.memberId, { reason: "synthetic revoke" }));
    assert.equal(revoked.status, 200);
    const afterRevoke = await asUser(associate, () => wordOps.getSession(revokedIssued.body.sessionId));
    assert.equal([403, 404].includes(afterRevoke.status), true);
  });

  await t.test("enforces tracked-change validation, read-only blocks, hardened OOXML, atomic encrypted snapshots, idempotency, comments and 409 stale rebase", async () => {
    // Use reviewer2 (not wall-blocked) for sync tests.
    const issued = await issue(reviewer2, matterId, { editMode: "phase2" });
    assert.equal(issued.response.status, 201);
    const session = issued.body;
    const baseDoc = (await download(reviewer2, session.workingCopyId)).bytes;
    const baseRevisionCount = await countRows("word_addin_revisions");
    const baseSnapshotCount = await countRows("word_addin_snapshots");
    const baseVerificationCount = await countRows("word_addin_verification_queue");

    const expectRejected = async (mutation: Record<string, unknown> | Buffer, code: string, status = 422) => {
      const doc = Buffer.isBuffer(mutation) ? mutation : mutateAs(reviewer2, baseDoc, mutation);
      const result = await sync(reviewer2, session, doc);
      assert.equal(result.response.status, status, JSON.stringify(result.body));
      assert.equal(result.body.error, code, JSON.stringify(result.body));
      assert.equal(await countRows("word_addin_revisions"), baseRevisionCount);
      assert.equal(await countRows("word_addin_snapshots"), baseSnapshotCount);
      assert.equal(await countRows("word_addin_verification_queue"), baseVerificationCount);
    };

    await expectRejected({ op: "tracked_replace", anchor: "P.0001", old: "folds", new: "bends", markup: false }, "UNTRACKED_EDIT");
    await expectRejected({ op: "tracked_replace", anchor: "P.0001", old: "folds", new: "bends", author: "intruder" }, "UNTRACKED_EDIT");
    await expectRejected({ op: "add_malformed_deltext", anchor: "P.0001" }, "MALFORMED_REVISION_MARKUP");
    await expectRejected({ op: "inject_xxe" }, "UNSAFE_OOXML");
    await expectRejected({ op: "add_macro" }, "UNSAFE_OOXML");
    await expectRejected(Buffer.alloc(WORD_ADDIN_MAX_OOXML_BYTES + 1, 1), "PAYLOAD_TOO_LARGE", 413);
    await expectRejected({ op: "tracked_replace", anchor: "CL.1", old: "A folding ramp system.", new: "A folding ramp apparatus." }, "READ_ONLY_BLOCK_EDIT");
    await expectRejected({ op: "table_cell", anchor: "T.0001.R1.C1", old: "A", new: "Z" }, "READ_ONLY_BLOCK_EDIT");
    await expectRejected({ op: "equation", anchor: "EQ.0001", old: "x+y", new: "x+y+1" }, "READ_ONLY_BLOCK_EDIT");
    await expectRejected({ op: "tracked_replace", anchor: "H.0002", old: "Detailed Description", new: "Description" }, "READ_ONLY_BLOCK_EDIT");
    await expectRejected({ op: "tracked_replace", anchor: "FN.0001", old: "Synthetic footnote.", new: "Changed." }, "READ_ONLY_BLOCK_EDIT");

    const trackedDoc = mutateAs(reviewer2, baseDoc, { op: "tracked_replace", anchor: "P.0001", old: "folds", new: "bends" });
    const acceptAll = mutateAs(reviewer2, trackedDoc, { op: "accept_all" });
    await expectRejected(acceptAll, "UNTRACKED_EDIT");
    const rejectAll = mutateAs(reviewer2, trackedDoc, { op: "reject_all" });
    const rejected = await sync(reviewer2, session, rejectAll);
    assert.equal(rejected.response.status, 200);
    assert.equal(rejected.body.outcome, "NO_CONTENT_CHANGE");

    const formatted = mutateAs(reviewer2, baseDoc, { op: "format_bold", anchor: "P.0001" });
    const formatResult = await sync(reviewer2, session, formatted);
    assert.equal(formatResult.response.status, 200);
    assert.equal(formatResult.body.outcome, "NO_CONTENT_CHANGE");

    const commentedOnly = mutateAs(reviewer2, baseDoc, { op: "add_comment", anchor: "P.0002", id: "4100", body: "Non-canonical comment only." });
    const commentResult = await sync(reviewer2, session, commentedOnly);
    assert.equal(commentResult.response.status, 200);
    assert.equal(commentResult.body.outcome, "NO_CONTENT_CHANGE");
    assert.ok(commentResult.body.commentCount >= 1);
    assert.equal(await countRows("word_addin_revisions"), baseRevisionCount);
    assert.equal(await countRows("word_addin_verification_queue"), baseVerificationCount);
    const commentRows = await adminDb.query("SELECT non_canonical, body FROM patent.word_addin_comments WHERE working_copy_id = $1 AND word_comment_id = '4100'", [session.workingCopyId]);
    assert.equal(commentRows.rows.length, 1);
    assert.equal(commentRows.rows[0].non_canonical, true);
    assert.equal(commentRows.rows[0].body, "Non-canonical comment only.");

    const syncWithComment = mutateAs(reviewer2, trackedDoc, { op: "add_comment", anchor: "P.0001", id: "4200", body: "Tracked edit comment." });
    const accepted = await sync(reviewer2, session, syncWithComment);
    assert.equal(accepted.response.status, 200, JSON.stringify(accepted.body));
    assert.equal(accepted.body.outcome, "SYNCED");
    assert.equal(accepted.body.revisionKind, "WORD_ADDIN_SYNC");
    assert.deepEqual(accepted.body.verificationStages, ["L1", "L2"]);
    assert.ok(accepted.body.verificationJobId);
    assert.ok(accepted.body.snapshotId);
    assert.equal(await countRows("word_addin_revisions"), baseRevisionCount + 1);
    assert.equal(await countRows("word_addin_snapshots"), baseSnapshotCount + 1);
    assert.equal(await countRows("word_addin_verification_queue"), baseVerificationCount + 1);
    const revisionRow = (await adminDb.query("SELECT * FROM patent.word_addin_revisions WHERE revision_id = $1", [accepted.body.revisionId])).rows[0];
    assert.equal(revisionRow.revision_kind, "WORD_ADDIN_SYNC");
    assert.equal(revisionRow.draft, true);
    assert.equal(revisionRow.parent_revision_id, session.baseRevisionId);
    const queued = (await adminDb.query("SELECT * FROM patent.word_addin_verification_queue WHERE revision_id = $1", [accepted.body.revisionId])).rows[0];
    assert.equal(queued.trigger_kind, "WORD_ADDIN_SYNC");
    assert.deepEqual(queued.stages, ["L1", "L2"]);
    assert.equal(queued.status, "queued");
    assert.equal(queued.impacted_slots.length, 0);

    const snapshotRow = (await adminDb.query("SELECT * FROM patent.word_addin_snapshots WHERE revision_id = $1", [accepted.body.revisionId])).rows[0];
    assert.equal(snapshotRow.algorithm, "aes-256-gcm");
    assert.equal(snapshotRow.iv.length, 12);
    assert.equal(snapshotRow.tag.length, 16);
    assert.equal(Buffer.from(snapshotRow.ciphertext).includes(Buffer.from("The ramp bends")), false);
    assert.equal(Buffer.from(snapshotRow.ciphertext).includes(Buffer.from("word/document.xml")), false);
    const decrypted = await asUser(reviewer2, async () => {
      const response = await wordOps.readSnapshot(accepted.body.revisionId);
      return { status: response.status, bytes: Buffer.from(await response.arrayBuffer()) };
    });
    assert.equal(decrypted.status, 200);
    assert.equal(sha256(decrypted.bytes), sha256(syncWithComment));
    const wrongKey = await asUser(reviewer2, () => wrongKeyOps.readSnapshot(accepted.body.revisionId));
    assert.equal(wrongKey.status, 500);
    assert.equal((await json(wrongKey)).error, "SNAPSHOT_DECRYPT_FAILED");

    // Idempotent replay of the same single-use nonce + payload returns the same revision; different payload is rejected.
    const replay = await sync(reviewer2, session, syncWithComment);
    assert.equal(replay.response.status, 200);
    assert.equal(replay.body.revisionId, accepted.body.revisionId);
    assert.equal(await countRows("word_addin_revisions"), baseRevisionCount + 1);
    const otherPayload = mutateAs(reviewer2, baseDoc, { op: "tracked_replace", anchor: "P.0001", old: "folds", new: "curves" });
    const reused = await sync(reviewer2, session, otherPayload);
    assert.equal(reused.response.status, 409);
    assert.equal(reused.body.error, "COMMIT_NONCE_REUSED");
    assert.equal(await countRows("word_addin_revisions"), baseRevisionCount + 1);

    // Resolution map flows on a fresh working copy from the accepted head.
    const head1 = accepted.body.revisionId as string;
    const resolveIssued = await issue(reviewer2, matterId, { baseRevisionId: head1, editMode: "phase2" });
    assert.equal(resolveIssued.response.status, 201);
    const resolveSession = resolveIssued.body;
    const resolveDoc = (await download(reviewer2, resolveSession.workingCopyId)).bytes;

    // Missing anchor requires explicit resolution; snapshots/revisions discarded.
    const missingRemove = mutateAs(reviewer2, resolveDoc, { op: "remove_block", anchor: "P.0001" });
    const revBeforeResolve = await countRows("word_addin_revisions");
    const snapBeforeResolve = await countRows("word_addin_snapshots");
    const missingResult = await sync(reviewer2, resolveSession, missingRemove);
    assert.equal(missingResult.response.status, 422);
    assert.equal(missingResult.body.error, "SYNC_NEEDS_RESOLUTION");
    assert.deepEqual(missingResult.body.resolutionRequired.missingAnchors, ["P.0001"]);
    assert.equal(await countRows("word_addin_revisions"), revBeforeResolve);
    assert.equal(await countRows("word_addin_snapshots"), snapBeforeResolve);

    // Sole grounding deletion is blocked with GROUNDING_GAP and discards snapshots.
    const soleRemove = mutateAs(reviewer2, resolveDoc, { op: "remove_block", anchor: "P.0002" });
    const gap = await sync(reviewer2, resolveSession, soleRemove, { resolutionMap: { missing: { "P.0002": { action: "delete" } } } });
    assert.equal(gap.response.status, 422);
    assert.equal(gap.body.error, "GROUNDING_GAP");
    assert.equal(await countRows("word_addin_revisions"), revBeforeResolve);
    assert.equal(await countRows("word_addin_snapshots"), snapBeforeResolve);

    // Non-sole deletion records a tombstone and broadcasts it in anchor events.
    const deleteP1 = await sync(reviewer2, resolveSession, missingRemove, { resolutionMap: { missing: { "P.0001": { action: "delete" } } } });
    assert.equal(deleteP1.response.status, 200, JSON.stringify(deleteP1.body));
    assert.equal(deleteP1.body.outcome, "SYNCED");
    const deletedAnchor = deleteP1.body.anchors.find((event: any) => event.anchorTag === "P.0001");
    assert.equal(deletedAnchor.action, "tombstone");
    assert.equal(deletedAnchor.status, "deleted");
    assert.equal(deletedAnchor.deletedInRevision, deleteP1.body.revisionId);
    const anchorRow = (await adminDb.query("SELECT * FROM patent.word_addin_anchors WHERE matter_id = $1 AND anchor_tag = 'P.0001'", [matterId])).rows[0];
    assert.equal(anchorRow.status, "deleted");
    assert.equal(anchorRow.deleted_in_revision, deleteP1.body.revisionId);

    // Tombstoned ID can never be reused.
    const reuseIssued = await issue(reviewer2, matterId, { baseRevisionId: deleteP1.body.revisionId, editMode: "phase2" });
    const reuseDoc = (await download(reviewer2, reuseIssued.body.workingCopyId)).bytes;
    // Re-create P.0001 via duplicate_block newTag P.0001 (simulating attempted reuse).
    const reusedDocx = mutateAs(reviewer2, reuseDoc, { op: "duplicate_block", anchor: "P.0003", newTag: "P.0001", newText: "Reuse attempt." });
    const reuseResult = await sync(reviewer2, reuseIssued.body, reusedDocx, { resolutionMap: { splits: { "P.0001": { splitFrom: "P.0003" } } } });
    assert.equal(reuseResult.response.status, 422);
    assert.equal(reuseResult.body.error, "ANCHOR_REUSE");

    // Split allocates split_from; duplicate requires explicit resolution mapping.
    const splitIssued = await issue(reviewer2, matterId, { baseRevisionId: deleteP1.body.revisionId, editMode: "phase2" });
    const splitDoc = (await download(reviewer2, splitIssued.body.workingCopyId)).bytes;
    const dupDoc = mutateAs(reviewer2, splitDoc, { op: "duplicate_block", anchor: "P.0003", newText: "Split continuation." });
    const dupNoRes = await sync(reviewer2, splitIssued.body, dupDoc);
    assert.equal(dupNoRes.response.status, 422);
    assert.equal(dupNoRes.body.error, "SYNC_NEEDS_RESOLUTION");
    assert.equal(dupNoRes.body.resolutionRequired.duplicateAnchors[0].anchorTag, "P.0003");
    const splitResult = await sync(reviewer2, splitIssued.body, dupDoc, {
      resolutionMap: { duplicates: { "P.0003": ["P.0003", "P.0009"] } },
    });
    assert.equal(splitResult.response.status, 200, JSON.stringify(splitResult.body));
    const splitAnchor = splitResult.body.anchors.find((event: any) => event.anchorTag === "P.0009");
    assert.equal(splitAnchor.action, "active");
    assert.equal(splitAnchor.splitFrom, "P.0003");
    const splitRow = (await adminDb.query("SELECT * FROM patent.word_addin_anchors WHERE matter_id = $1 AND anchor_tag = 'P.0009'", [matterId])).rows[0];
    assert.equal(splitRow.split_from, "P.0003");

    // Reorder preserves IDs and recomputes renderer-derived numbering.
    const reorderIssued = await issue(reviewer2, matterId, { baseRevisionId: splitResult.body.revisionId, editMode: "phase2" });
    const reorderDoc = (await download(reviewer2, reorderIssued.body.workingCopyId)).bytes;
    const movedUp = mutateAs(reviewer2, reorderDoc, { op: "move_after", anchor: "P.0003", afterTag: "H.0002" });
    const reorderResult = await sync(reviewer2, reorderIssued.body, movedUp);
    assert.equal(reorderResult.response.status, 200, JSON.stringify(reorderResult.body));
    const reorderedSpec = await revisionSpec(reorderResult.body.revisionId);
    const reorderedParagraphs = reorderedSpec.blocks.filter((block: any) => !block.tombstone && block.kind === "description_paragraph");
    assert.equal(reorderedParagraphs[0].id, "P.0003");
    assert.equal(reorderedParagraphs[0].numbering, "[0001]");
    assert.equal(reorderedParagraphs.some((block: any) => block.id === "P.0002"), true);
    const reissued = await issue(reviewer2, matterId, { baseRevisionId: reorderResult.body.revisionId, editMode: "phase2" });
    const reissuedBlocks = reissued.body.blocks.filter((block: any) => block.kind === "description_paragraph");
    assert.equal(reissuedBlocks[0].id, "P.0003");
    assert.equal(reissuedBlocks[0].numbering, "[0001]");

    // Moved across sections requires explicit map.
    const movedIssued = await issue(reviewer2, matterId, { baseRevisionId: reorderResult.body.revisionId, editMode: "phase2" });
    const movedDoc = (await download(reviewer2, movedIssued.body.workingCopyId)).bytes;
    const movedSection = mutateAs(reviewer2, movedDoc, { op: "move_after", anchor: "P.0002", afterTag: "H.0004" });
    const movedNoRes = await sync(reviewer2, movedIssued.body, movedSection);
    assert.equal(movedNoRes.response.status, 422);
    assert.equal(movedNoRes.body.error, "SYNC_NEEDS_RESOLUTION");
    assert.equal(movedNoRes.body.resolutionRequired.movedAnchors[0].anchorTag, "P.0002");
    const movedOk = await sync(reviewer2, movedIssued.body, movedSection, {
      resolutionMap: { moved: { "P.0002": { accept: true } } },
    });
    assert.equal(movedOk.response.status, 200, JSON.stringify(movedOk.body));
    const movedSpec = await revisionSpec(movedOk.body.revisionId);
    assert.equal(movedSpec.blocks.find((block: any) => block.id === "P.0002").section, "abstract");

    // Merge retains earlier ID and creates a merged_into tombstone.
    const mergeIssued = await issue(reviewer2, matterId, { baseRevisionId: movedOk.body.revisionId, editMode: "phase2" });
    const mergeDoc = (await download(reviewer2, mergeIssued.body.workingCopyId)).bytes;
    const mergeRemove = mutateAs(reviewer2, mergeDoc, { op: "remove_block", anchor: "P.0002" });
    // P.0002 is the only remaining grounder for C1.E2; merging must preserve grounding on the earlier ID.
    const mergeResult = await sync(reviewer2, mergeIssued.body, mergeRemove, {
      resolutionMap: { missing: { "P.0002": { action: "merge", into: "P.0003" } } },
    });
    assert.equal(mergeResult.response.status, 200, JSON.stringify(mergeResult.body));
    const mergedAnchor = mergeResult.body.anchors.find((event: any) => event.anchorTag === "P.0002");
    assert.equal(mergedAnchor.action, "tombstone");
    assert.equal(mergedAnchor.status, "merged");
    assert.equal(mergedAnchor.mergedInto, "P.0003");
    const mergeSpec = await revisionSpec(mergeResult.body.revisionId);
    const mergedP3 = mergeSpec.blocks.find((block: any) => block.id === "P.0003");
    assert.equal(mergedP3.grounding.includes("C1.E1"), true);
    assert.equal(mergedP3.grounding.includes("C1.E2"), true);

    // Optimistic concurrency: two working copies from the same head; second returns 409 REVISION_STALE and preserves local file.
    const headBeforeStale = await headRevisionId(matterId);
    const w1 = await issue(reviewer2, matterId, { baseRevisionId: headBeforeStale, editMode: "phase2" });
    const w2 = await issue(reviewer2, matterId, { baseRevisionId: headBeforeStale, editMode: "phase2" });
    const w1Doc = (await download(reviewer2, w1.body.workingCopyId)).bytes;
    const w2Doc = (await download(reviewer2, w2.body.workingCopyId)).bytes;
    const w1Edit = mutateAs(reviewer2, w1Doc, { op: "tracked_replace", anchor: "P.0003", old: "brace", new: "truss" });
    const w2Edit = mutateAs(reviewer2, w2Doc, { op: "tracked_replace", anchor: "P.0009", old: "Split continuation.", new: "Split edited continuation." });
    const w2LocalCopy = Buffer.from(w2Edit);
    const w1Result = await sync(reviewer2, w1.body, w1Edit);
    assert.equal(w1Result.response.status, 200, JSON.stringify(w1Result.body));
    const staleCounts = {
      revisions: await countRows("word_addin_revisions"),
      snapshots: await countRows("word_addin_snapshots"),
    };
    const w2Stale = await sync(reviewer2, w2.body, w2Edit);
    assert.equal(w2Stale.response.status, 409);
    assert.equal(w2Stale.body.error, "REVISION_STALE");
    assert.equal(w2Stale.body.currentRevisionId, w1Result.body.revisionId);
    assert.deepEqual(w2Edit, w2LocalCopy);
    assert.equal(await countRows("word_addin_revisions"), staleCounts.revisions);
    assert.equal(await countRows("word_addin_snapshots"), staleCounts.snapshots);
    const w2Rebased = await rebase(reviewer2, w2.body, w2Edit);
    assert.equal(w2Rebased.response.status, 200, JSON.stringify(w2Rebased.body));
    const rebasedSpec = await revisionSpec(w2Rebased.body.revisionId);
    assert.equal(rebasedSpec.blocks.find((block: any) => block.id === "P.0003").text.includes("truss"), true);
    assert.equal(rebasedSpec.blocks.find((block: any) => block.id === "P.0009").text, "Split edited continuation.");
    const rebaseEvent = (await adminDb.query("SELECT * FROM patent.word_addin_rebase_events WHERE result_revision_id = $1", [w2Rebased.body.revisionId])).rows[0];
    assert.equal(rebaseEvent.stale_base_revision_id, w2.body.baseRevisionId);
    assert.equal(rebaseEvent.head_revision_id, w1Result.body.revisionId);
    const rebaseQueue = (await adminDb.query("SELECT trigger_kind FROM patent.word_addin_verification_queue WHERE revision_id = $1", [w2Rebased.body.revisionId])).rows[0];
    assert.equal(rebaseQueue.trigger_kind, "WORD_ADDIN_REBASE");
  });

  await t.test("Phase 3 claim editing re-freeze, expanded OOXML blocks, collaboration presence/locks and wall revocation", async () => {
    const matter2 = await asUser(owner, async () => json(await tenancy.createMatter({ title: "Word Add-in Phase 3 matter" })));
    const matter2Id = matter2.matterId as string;
    for (const [identity, role] of [
      [reviewer, "practitioner_reviewer"],
      [reviewer2, "practitioner_reviewer"],
      [associate, "guest_reader"],
      [practitioner, "practitioner_reviewer"],
    ] as const) {
      assert.equal((await asUser(owner, () => tenancy.grantMatterMember(matter2Id, { userId: identity.id, role }))).status, 201);
    }

    // Claim element edit in Phase 3 creates a Claim Revision, impacts only grounded slots, requires human re-freeze.
    const issued = await issue(reviewer, matter2Id, { editMode: "phase3" });
    assert.equal(issued.response.status, 201);
    const session = issued.body;
    const doc = (await download(reviewer, session.workingCopyId)).bytes;
    const claimEdit = mutateAs(reviewer, doc, { op: "tracked_replace", anchor: "C1.E2", old: "a stop limiting travel.", new: "a stop limiting the travel." });
    const synced = await sync(reviewer, session, claimEdit);
    assert.equal(synced.response.status, 200, JSON.stringify(synced.body));
    assert.ok(synced.body.claimRevisionId, JSON.stringify(synced.body));
    const claimRevisionId = synced.body.claimRevisionId as string;
    assert.deepEqual(
      synced.body.impactedSlots.map((slot: any) => slot.slotKey),
      ["desc-2"],
    );
    const retainedKeys = synced.body.retainedSlots.map((slot: any) => slot.slotKey);
    assert.ok(retainedKeys.includes("desc-1"));
    assert.ok(retainedKeys.includes("desc-3"));
    assert.ok(retainedKeys.includes("abstract"));
    const claimRevision = (await adminDb.query("SELECT * FROM patent.word_addin_claim_revisions WHERE claim_revision_id = $1", [claimRevisionId])).rows[0];
    assert.equal(claimRevision.freeze_status, "requires_refreeze");
    assert.equal(claimRevision.claim_revision_number, 1);
    assert.equal(claimRevision.claims.some((claim: any) => claim.kind === "claim_element" && claim.text.includes("the travel")), true);
    const slotRows = (await adminDb.query("SELECT slot_key, status FROM patent.word_addin_revision_slots WHERE revision_id = $1 ORDER BY slot_key", [synced.body.revisionId])).rows;
    assert.equal(slotRows.find((row: any) => row.slot_key === "desc-2").status, "impacted");
    assert.equal(slotRows.find((row: any) => row.slot_key === "desc-1").status, "retained");

    const blockedExport = await asUser(reviewer, () => wordOps.getExportStatus(synced.body.revisionId));
    assert.equal(blockedExport.status, 409);
    assert.equal((await json(blockedExport)).error, "CLAIM_REFREEZE_REQUIRED");

    const associateRefreeze = await asUser(associate, () => wordOps.refreezeClaimRevision(claimRevisionId, { humanConfirmed: true }));
    assert.equal([403, 404].includes(associateRefreeze.status), true);
    const noConfirm = await asUser(owner, () => wordOps.refreezeClaimRevision(claimRevisionId, {}));
    assert.equal(noConfirm.status, 422);
    const refrozen = await asUser(owner, () => wordOps.refreezeClaimRevision(claimRevisionId, { humanConfirmed: true }));
    assert.equal(refrozen.status, 200);
    assert.equal((await json(refrozen)).freezeStatus, "refrozen");
    const allowedExport = await asUser(reviewer, () => wordOps.getExportStatus(synced.body.revisionId));
    assert.equal(allowedExport.status, 200);
    const allowedBody = await json(allowedExport);
    assert.equal(allowedBody.allowed, true);
    assert.equal(allowedBody.freezeStatus, "refrozen");
    assert.equal((await asUser(owner, () => wordOps.refreezeClaimRevision(claimRevisionId, { humanConfirmed: true }))).status, 200);

    // Expanded editable blocks: table, OMML equation, typed drawing/reference-numeral anchor round-trip.
    const expandedIssued = await issue(reviewer, matter2Id, { baseRevisionId: synced.body.revisionId, editMode: "phase3" });
    const expandedDoc = (await download(reviewer, expandedIssued.body.workingCopyId)).bytes;
    let expandedEdit = mutateAs(reviewer, expandedDoc, { op: "table_cell", anchor: "T.0001.R1.C1", old: "A", new: "Z" });
    expandedEdit = mutateAs(reviewer, expandedEdit, { op: "equation", anchor: "EQ.0001", old: "x+y", new: "x+y+1" });
    expandedEdit = mutateAs(reviewer, expandedEdit, { op: "tracked_replace", anchor: "D.0001", old: "REF-0001", new: "REF-0002" });
    const expandedResult = await sync(reviewer, expandedIssued.body, expandedEdit);
    assert.equal(expandedResult.response.status, 200, JSON.stringify(expandedResult.body));
    const expandedSpec = await revisionSpec(expandedResult.body.revisionId);
    assert.equal(expandedSpec.blocks.find((block: any) => block.id === "T.0001").rows[0][0], "Z");
    assert.equal(expandedSpec.blocks.find((block: any) => block.id === "EQ.0001").text, "x+y+1");
    assert.equal(expandedSpec.blocks.find((block: any) => block.id === "D.0001").refNumeral, "REF-0002");
    const roundIssued = await issue(reviewer, matter2Id, { baseRevisionId: expandedResult.body.revisionId, editMode: "phase3" });
    const roundDoc = (await download(reviewer, roundIssued.body.workingCopyId)).bytes;
    const roundInspect = inspectDocx(roundDoc);
    assert.equal(roundInspect.tags.includes("T.0001"), true);
    assert.equal(roundInspect.tags.includes("EQ.0001"), true);
    assert.equal(roundInspect.paragraphs.some((p) => p.tag === "D.0001" && p.text.includes("REF-0002")), true);
    const noEdit = await sync(reviewer, roundIssued.body, roundDoc);
    assert.equal(noEdit.response.status, 200);
    assert.equal(noEdit.body.outcome, "NO_CONTENT_CHANGE");
    const badDrawing = mutateAs(reviewer, roundDoc, { op: "tracked_replace", anchor: "D.0001", old: "REF-0002", new: "REF-XX" });
    const badDrawingResult = await sync(reviewer, roundIssued.body, badDrawing);
    assert.equal(badDrawingResult.response.status, 422);
    assert.equal(badDrawingResult.body.error, "TYPED_ANCHOR_INVALID");

    // Multi-user presence and cooperative block locking on the same working copy.
    const collabIssued = await issue(reviewer, matter2Id, { editMode: "phase3" });
    const collabWc = collabIssued.body.workingCopyId as string;
    const sessionA = collabIssued.body;
    const sessionB = (await openSession(reviewer2, matter2Id, collabWc)).body;
    const collabDoc = (await download(reviewer, collabWc)).bytes;

    const presenceA = await asUser(reviewer, () => collab.publishPresence(sessionA.sessionId, { anchorTag: "P.0001", status: "active" }));
    assert.equal(presenceA.status, 201);
    const presenceB = await asUser(reviewer2, () => collab.publishPresence(sessionB.sessionId, { anchorTag: "P.0002", status: "active" }));
    assert.equal(presenceB.status, 201);
    const listedPresence = await asUser(reviewer, async () => json(await collab.listPresence(matter2Id)));
    assert.deepEqual(listedPresence.map((item: any) => item.userId).sort(), [reviewer.id, reviewer2.id].sort());
    advance(6_000);
    const expiredPresence = await asUser(reviewer, async () => json(await collab.listPresence(matter2Id)));
    assert.equal(expiredPresence.length, 0);
    await asUser(reviewer, () => collab.publishPresence(sessionA.sessionId, { anchorTag: "P.0001", status: "active" }));

    const lockA = await asUser(reviewer, () => collab.acquireLock(sessionA.sessionId, { anchorTag: "P.0001" }));
    assert.equal(lockA.status, 201);
    const lockB = await asUser(reviewer2, () => collab.acquireLock(sessionB.sessionId, { anchorTag: "P.0001" }));
    assert.equal(lockB.status, 409);
    assert.equal((await json(lockB)).error, "BLOCK_LOCKED");
    const blockedEditDoc = mutateAs(reviewer2, collabDoc, { op: "tracked_replace", anchor: "P.0001", old: "folds", new: "bends" });
    const blockedSync = await sync(reviewer2, sessionB, blockedEditDoc);
    assert.equal(blockedSync.response.status, 409);
    assert.equal(blockedSync.body.error, "BLOCK_LOCKED");
    const releaseA = await asUser(reviewer, () => collab.releaseLock(sessionA.sessionId, "P.0001"));
    assert.equal(releaseA.status, 200);
    const lockB2 = await asUser(reviewer2, () => collab.acquireLock(sessionB.sessionId, { anchorTag: "P.0001" }));
    assert.equal(lockB2.status, 201);
    assert.equal((await asUser(reviewer2, () => collab.releaseLock(sessionB.sessionId, "P.0001"))).status, 200);
    // Lock TTL expires via injected clock.
    assert.equal((await asUser(reviewer, () => collab.acquireLock(sessionA.sessionId, { anchorTag: "P.0002" }))).status, 201);
    advance(11_000);
    const lockAfterExpiry = await asUser(reviewer2, () => collab.acquireLock(sessionB.sessionId, { anchorTag: "P.0002" }));
    assert.equal([200, 201].includes(lockAfterExpiry.status), true);

    // Ethical wall revocation is rechecked on every presence, lock and edit event.
    const wall = await asUser(owner, () => tenancy.blockEthicalWall(matter2Id, {
      blockedUserId: reviewer2.id, reason: "phase 3 synthetic wall",
    }));
    assert.equal(wall.status, 201);
    const blockedPresence = await asUser(reviewer2, () => collab.publishPresence(sessionB.sessionId, { anchorTag: "P.0001", status: "active" }));
    assert.equal([403, 404].includes(blockedPresence.status), true);
    const blockedLock = await asUser(reviewer2, () => collab.acquireLock(sessionB.sessionId, { anchorTag: "P.0002" }));
    assert.equal([403, 404].includes(blockedLock.status), true);
    const blockedSync2 = await asUser(reviewer2, () => wordOps.sync(sessionB.sessionId, {
      commitNonce: sessionB.commitNonce, baseRevisionId: sessionB.baseRevisionId,
      ooxml: mutateAs(reviewer2, collabDoc, { op: "tracked_replace", anchor: "P.0003", old: "brace", new: "bracket" }),
    }));
    assert.equal([403, 404].includes(blockedSync2.status), true);
    const presenceByIdentity = await asUser(reviewer, async () => json(await collab.listPresence(matter2Id)));
    assert.equal(presenceByIdentity.some((item: any) => item.userId === reviewer2.id), false);

    // Offline queue + assisted rebase preserving local changes and tombstones.
    const offlineIssued = await issue(reviewer, matter2Id, { editMode: "phase3" });
    const offlineWc = offlineIssued.body.workingCopyId as string;
    const offlineSession = offlineIssued.body;
    const ownerSession = (await openSession(owner, matter2Id, offlineWc)).body;
    const offlineBaseDoc = (await download(reviewer, offlineWc)).bytes;
    const remoteDoc = mutateAs(owner, offlineBaseDoc, { op: "tracked_replace", anchor: "P.0002", old: "limits", new: "strictly limits" });
    const localDoc = mutateAs(reviewer, offlineBaseDoc, { op: "tracked_replace", anchor: "P.0003", old: "brace", new: "bracket" });
    const localWithDelete = mutateAs(reviewer, localDoc, { op: "delete_block_tracked", anchor: "P.0001" });
    const remoteAccepted = await sync(owner, ownerSession, remoteDoc);
    assert.equal(remoteAccepted.response.status, 200, JSON.stringify(remoteAccepted.body));

    const queue = createOfflineEditQueue({ now });
    const queued = queue.enqueue({
      sessionId: offlineSession.sessionId,
      workingCopyId: offlineWc,
      baseRevisionId: offlineSession.baseRevisionId,
      commitNonce: offlineSession.commitNonce,
      ooxml: localWithDelete,
    });
    assert.deepEqual(Buffer.from(queued.ooxml), localWithDelete);
    const transport = createOpsWordSyncTransport(wordOps as any);
    // Transport must run as reviewer; wrap ops to switch identity for these calls.
    const reviewerTransport = {
      sync: (sessionId: string, payload: any) => asUser(reviewer, () => transport.sync(sessionId, payload)),
      rebase: (sessionId: string, payload: any) => asUser(reviewer, () => transport.rebase(sessionId, payload)),
    };
    const flushed = await flushOfflineQueue({ queue, transport: reviewerTransport });
    assert.equal(flushed.status, "rebase_required");
    assert.equal(flushed.localPreserved, true);
    if (flushed.status === "rebase_required") {
      assert.equal(flushed.ui.localFilePreserved, true);
      assert.equal(flushed.currentRevisionId, remoteAccepted.body.revisionId);
      assert.deepEqual(Buffer.from(flushed.item.ooxml), localWithDelete);
    }
    assert.equal(queue.size(), 1);
    const rebasedOffline = await rebaseOfflineItem({
      queue, queueId: queued.queueId, transport: reviewerTransport,
    });
    assert.ok(rebasedOffline);
    assert.equal(rebasedOffline.status, "synced");
    assert.equal(queue.size(), 0);
    if (rebasedOffline.status === "synced") {
      const offlineSpec = await revisionSpec(String(rebasedOffline.body.revisionId));
      assert.equal(offlineSpec.blocks.find((block: any) => block.id === "P.0002").text, "A stop strictly limits travel.");
      assert.equal(offlineSpec.blocks.find((block: any) => block.id === "P.0003").text.includes("bracket"), true);
      const tombstone = offlineSpec.blocks.find((block: any) => block.id === "P.0001");
      assert.equal(tombstone.tombstone, true);
      assert.equal(tombstone.deleted_in_revision, rebasedOffline.body.revisionId);
    }

    // Assisted rebase conflict requires explicit choice; local file is preserved until commit.
    const conflictIssued = await issue(reviewer, matter2Id, { editMode: "phase3" });
    const conflictWc = conflictIssued.body.workingCopyId as string;
    const conflictSession = conflictIssued.body;
    const conflictOwner = (await openSession(owner, matter2Id, conflictWc)).body;
    const conflictBase = (await download(reviewer, conflictWc)).bytes;
    const ownerEdit = mutateAs(owner, conflictBase, { op: "tracked_replace", anchor: "P.0002", old: "A stop", new: "A strict stop" });
    const localEdit = mutateAs(reviewer, conflictBase, { op: "tracked_replace", anchor: "P.0002", old: "A stop", new: "A firm stop" });
    const ownerSync = await sync(owner, conflictOwner, ownerEdit);
    assert.equal(ownerSync.response.status, 200, JSON.stringify(ownerSync.body));
    const conflictQueue = createOfflineEditQueue({ now });
    const conflictItem = conflictQueue.enqueue({
      sessionId: conflictSession.sessionId,
      workingCopyId: conflictWc,
      baseRevisionId: conflictSession.baseRevisionId,
      commitNonce: conflictSession.commitNonce,
      ooxml: localEdit,
    });
    const staleFlush = await flushOfflineQueue({ queue: conflictQueue, transport: reviewerTransport });
    assert.equal(staleFlush.status, "rebase_required");
    const conflictRebase = await rebaseOfflineItem({ queue: conflictQueue, queueId: conflictItem.queueId, transport: reviewerTransport });
    assert.ok(conflictRebase);
    assert.equal(conflictRebase.status, "needs_resolution");
    assert.equal(conflictQueue.size(), 1);
    if (conflictRebase.status === "needs_resolution") {
      assert.equal(conflictRebase.conflicts[0].anchorTag, "P.0002");
      const resolved = await rebaseOfflineItem({
        queue: conflictQueue,
        queueId: conflictItem.queueId,
        transport: reviewerTransport,
        resolutionMap: buildConflictResolutionMap({ "P.0002": "local" }),
      });
      assert.ok(resolved);
      assert.equal(resolved.status, "synced");
      assert.equal(conflictQueue.size(), 0);
      if (resolved.status === "synced") {
        const resolvedSpec = await revisionSpec(String(resolved.body.revisionId));
        assert.equal(resolvedSpec.blocks.find((block: any) => block.id === "P.0002").text, "A firm stop strictly limits travel.");
      }
    }
  });

  await t.test("bidirectional comment writeback syncs canonical Findings/annotations without bypassing waiver gates", async () => {
    const matter3 = await asUser(owner, async () => json(await tenancy.createMatter({ title: "Word Add-in comments matter" })));
    const matter3Id = matter3.matterId as string;
    for (const [identity, role] of [
      [reviewer, "practitioner_reviewer"],
      [reviewer2, "practitioner_reviewer"],
      [practitioner, "practitioner_reviewer"],
    ] as const) {
      assert.equal((await asUser(owner, () => tenancy.grantMatterMember(matter3Id, { userId: identity.id, role }))).status, 201);
    }
    const issued = await issue(reviewer, matter3Id, { editMode: "phase3" });
    assert.equal(issued.response.status, 201);
    const session = issued.body;
    const baseDoc = (await download(reviewer, session.workingCopyId)).bytes;
    const inspected = inspectDocx(baseDoc);
    assert.equal(inspected.commentsXml.includes("Confirm hinge support."), true);
    assert.equal(inspected.commentsXml.includes("Canonical annotation on stop."), true);

    const canonical = await asUser(reviewer, () => wordOps.createAnnotation(matter3Id, {
      anchorTag: "P.0003", body: "Canonical note from counsel.",
    }));
    assert.equal(canonical.status, 201);
    const canonicalBody = await json(canonical);
    assert.equal(canonicalBody.source, "canonical");

    const findings = await asUser(reviewer, async () => json(await wordOps.listFindings(session.sessionId)));
    const detectability = findings.find((finding: any) => finding.ruleId === "DETECTABILITY");
    assert.ok(detectability);

    const fresh = await issue(reviewer, matter3Id, { baseRevisionId: session.baseRevisionId, editMode: "phase3" });
    const freshDoc = (await download(reviewer, fresh.body.workingCopyId)).bytes;
    const freshInspect = inspectDocx(freshDoc);
    assert.equal(freshInspect.commentsXml.includes("Canonical note from counsel."), true);
    assert.equal(freshInspect.commentsXml.includes("Confirm detectability."), true);

    const verificationBefore = await countRows("word_addin_verification_queue");
    const commented = mutateAs(reviewer, freshDoc, { op: "add_comment", anchor: "P.0001", id: "5001", author: reviewer.id, body: "Word reviewer comment." });
    const syncedComments = await asUser(reviewer, () => collab.syncComments(fresh.body.sessionId, { ooxml: commented }));
    assert.equal(syncedComments.status, 200);
    const syncedBody = await json(syncedComments);
    assert.equal(syncedBody.verificationTriggered, false);
    assert.equal(await countRows("word_addin_verification_queue"), verificationBefore);
    const wordAnnotations = syncedBody.canonicalAnnotations.filter((annotation: any) => annotation.body === "Word reviewer comment.");
    assert.equal(wordAnnotations.length, 1);
    assert.equal(wordAnnotations[0].source, "word");
    assert.equal(wordAnnotations[0].anchorTag, "P.0001");
    const findingsAfter = await asUser(reviewer, async () => json(await wordOps.listFindings(fresh.body.sessionId)));
    assert.equal(findingsAfter.find((finding: any) => finding.ruleId === "DETECTABILITY").status, "open");

    // Comment writeback cannot waive a finding or bypass the verification/waiver gate.
    const directiveDoc = mutateAs(reviewer, freshDoc, { op: "add_comment", anchor: "P.0001", id: "5002", author: reviewer.id, body: "@waive finding" });
    const directive = await asUser(reviewer, () => collab.syncComments(fresh.body.sessionId, { ooxml: directiveDoc }));
    assert.equal(directive.status, 422);
    assert.equal((await json(directive)).error, "WAIVER_GATE_REQUIRED");

    const unauthorizedWaiver = await asUser(reviewer, () => wordOps.waiveFinding(matter3Id, detectability.findingId, {
      reason: "Reviewer is not a verified practitioner.",
    }));
    assert.equal(unauthorizedWaiver.status, 403);
    assert.equal((await json(unauthorizedWaiver)).error, "WAIVER_GATE_DENIED");

    const practitionerCtx = await asUser(practitioner, async () => json(await tenancy.context()));
    await withRuntimeRole(web, { tenantId: firm.tenantId, userId: owner.id, now: now() }, async (client) => {
      await client.query(
        "SELECT patent.register_practitioner_verification($1, $2, $3, $4, $5, $6, $7)",
        [
          practitioner.id, "US", "US-SYNTH-001", "USPTO synthetic register",
          JSON.stringify({ sourceUrl: "https://register.example.test/us-synth", checkedAt: now().toISOString(), snapshotSha256: "b".repeat(64) }),
          now().toISOString(), new Date(now().getTime() + 24 * 3_600_000).toISOString(),
        ],
      );
    });
    const verifiedWaiver = await asUser(practitioner, () => wordOps.waiveFinding(matter3Id, detectability.findingId, {
      reason: "Verified practitioner soft-tier waiver for synthetic test.",
      jurisdiction: "US",
    }));
    assert.equal(verifiedWaiver.status, 200);
    const waived = await json(verifiedWaiver);
    assert.equal(waived.status, "waived");
    assert.ok(waived.waiverActionId);
    const annotationsAfterWaiver = await asUser(reviewer, async () => json(await wordOps.listAnnotations(matter3Id)));
    assert.equal(annotationsAfterWaiver.some((annotation: any) => annotation.findingId === detectability.findingId && annotation.status === "waived"), true);

    const waivedWorkingCopy = await issue(reviewer, matter3Id, {
      baseRevisionId: await headRevisionId(matter3Id), editMode: "phase3",
    });
    const waivedDoc = (await download(reviewer, waivedWorkingCopy.body.workingCopyId)).bytes;
    const waivedInspected = inspectDocx(waivedDoc);
    assert.equal(waivedInspected.commentsXml.includes("[WAIVED]"), true);
    assert.equal(practitionerCtx.userId, practitioner.id);
  });
});
