// Every test file starts with no way to reach a real Claude session: hooks are not installed, and the session list is read from an empty throwaway folder.
// Why: a test that called create_project from a copy of the server (alias new-one) found the real Creator session in ~/.claude/sessions and wrote Stop and WebSearch hooks into ITS folder's settings, pointing at a path that was deleted later.
// A test that needs the installation sets its own CLAUDE_CONFIG_DIR and deletes CW_NO_HOOK_INSTALL (create-project-hooks.test.ts does).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// The commit gate holds every add_commits for the human; the suites that record commits run with it off, and commit-gate.test.ts turns it on for itself. Its mirror files go to a throwaway folder.
if (process.env.CW_COMMIT_GATE === undefined) process.env.CW_COMMIT_GATE = "0";
if (!process.env.CW_COMMIT_APPROVAL_DIR) process.env.CW_COMMIT_APPROVAL_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "cw-test-approvals-"));

if (!process.env.CW_ALLOW_REAL_SESSIONS) {
  process.env.CW_NO_HOOK_INSTALL = "1";
  process.env.CLAUDE_CONFIG_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "cw-test-claude-"));
}

// The event log and the replayable error log never receive test lines: both go to a throwaway folder unless a test points them elsewhere.
if (!process.env.CW_EVENT_LOG_DIR) process.env.CW_EVENT_LOG_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "cw-test-events-"));
if (!process.env.CW_ERROR_LOG) process.env.CW_ERROR_LOG = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "cw-test-errors-")), "errors.jsonl");

// Reading-reference tests use made-up qr: addresses; the gate that asks a real qr about confirmation (src/store/qr-confirm.ts) is tested in qr-confirm.test.ts, which puts the real checker back.
import { setQrChecker, setSourceKindOf } from "./store/qr-confirm.js";
setQrChecker(() => ({ ok: true }));
setSourceKindOf((doc) => (doc.startsWith("human-interview-") ? "human-interview" : doc.startsWith("human-prompt-") ? "human-prompt" : doc.startsWith("web-") ? "web" : null));   // tests name a document after its kind

// The qr script refuses short extractions and short sources; the fixtures of these tests are tiny, so the script is told not to enforce the minimums here. Its own rule tests set the variable back.
process.env.QR_NO_MINIMUMS = "1";
process.env.QR_NO_CITATION_HOLD = "1";   // the real gate files a grant request; tests of other things must not
