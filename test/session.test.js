// A tab's session (src/terminal/session.js) against a fake backend, with no DOM at all.

import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";

import { createSession, pasteBytes, typedText } from "../src/terminal/session.js";

import { createRunState } from "../src/core/runState.js";

const FLUSH_MS = 5;
const QUIET_MS = 40;
const ALT_HOLD_MS = 20;
const pause = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
const SIZE = { cols: 80, rows: 24 };

function fakeBackend({ takesInput = true, fail = null } = {}) {
  let listener = () => {};
  const backend = {
    takesInput,
    runs: [], writes: [], resizes: [], kills: [], prepares: [],
    prepare: (tabId, options) => backend.prepares.push([tabId, options]),
    async run(tabId, command, options) {
      backend.runs.push({ tabId, command, options });
      if (fail) throw new Error(fail);
    },
    write: (tabId, data) => backend.writes.push([tabId, data]),
    resize: (tabId, cols, rows) => backend.resizes.push([tabId, cols, rows]),
    kill: (tabId) => backend.kills.push(tabId),
    complete: async () => [],
    history: async () => [],
    onEvent(fn) { listener = fn; return () => {}; },
    send: (tabId, event) => listener({ tabId, event }),
  };
  return backend;
}

function setup(options) {
  const backend = fakeBackend(options);
  const tab = { id: "t1", cwd: "~", blocks: [], draft: "", history: [] };
  const plugin = [];
  const runs = createRunState();
  const session = createSession({
    tab, backend, runs, flushMs: FLUSH_MS, altHoldMs: ALT_HOLD_MS, emitPlugin: (name, data) => plugin.push([name, data]),
  });
  const events = [];
  for (const type of ["start", "output", "data", "fullscreen", "busy", "finish", "typeahead"]) session.on(type, (payload) => events.push([type, payload]));
  const send = (event) => session.handle(event);
  const typesOf = () => events.map(([type]) => type);
  return { backend, tab, plugin, runs, session, events, send, typesOf };
}

test("typed keys become input text: control keys dropped, Backspace honored", () => {
  assert.equal(typedText("sh pro"), "sh pro");
  assert.equal(typedText("gi\x1b[Dt\x7fx\r"), "gix");
  assert.equal(typedText("é\x7f\x1bOAok\x03"), "ok");
});

test("keys a command never read go to the front of the draft; keys after it ended go to the end", async () => {
  const { tab, session, send, typesOf } = setup();
  const done = session.run("git push", SIZE);
  tab.draft = "d.sh"; // typed once the run looked finished
  send({ type: "finish", exit: 0, cwd: "~", typeahead: "sh pro" });
  await done;
  assert.equal(tab.draft, "sh prod.sh");
  send({ type: "typeahead", data: " pull" });
  assert.equal(tab.draft, "sh prod.sh pull");
  assert.equal(typesOf().at(-1), "typeahead");
});

test("a command's life: start, output, finish, cwd and the finished block", async () => {
  const { backend, tab, plugin, session, events, send, typesOf } = setup();
  const done = session.run("ls", SIZE);
  assert.equal(session.phase, "running");
  assert.equal(session.running, true);
  assert.deepEqual(tab.blocks, [{ command: "ls", output: "", exit: null, cwd: "~" }]);
  assert.equal(session.block, tab.blocks[0]);
  assert.deepEqual(typesOf(), ["start"]);
  assert.deepEqual(plugin.map(([name]) => name), ["command:start"]);
  await pause(0);
  assert.deepEqual(backend.runs, [{ tabId: "t1", command: "ls", options: { cwd: "~", cols: 80, rows: 24 } }]);

  send({ type: "output", data: "one\r\n" });
  send({ type: "output", data: "two\r\n" });
  await pause(FLUSH_MS * 6);
  const outputs = events.filter(([type]) => type === "output");
  assert.equal(outputs.length, 1); // flushed once, not per chunk
  assert.equal(outputs[0][1].block, tab.blocks[0]);
  assert.match(outputs[0][1].snapshot.text, /one\ntwo/);
  assert.equal(outputs[0][1].erased, false);

  send({ type: "finish", exit: 0, cwd: "~/src" });
  await done;
  assert.equal(tab.cwd, "~/src");
  assert.equal(tab.blocks[0].exit, 0);
  assert.equal(tab.blocks[0].cwd, "~"); // where it ran
  assert.equal(session.phase, "idle");
  assert.equal(session.block, null);
  assert.deepEqual(events.at(-1), ["finish", { block: tab.blocks[0], exit: 0, closed: false }]);
  assert.deepEqual(plugin.at(-1), ["command:finish", { tab, command: "ls", output: "one\ntwo", aborted: false }]);
  assert.equal(events.filter(([type]) => type === "data").length, 2);
});

test("a command is not busy unless it says so, whatever it prints (docker compose up, a REPL)", async () => {
  const { runs, session, send, events } = setup();
  const done = session.run("docker compose up", SIZE);
  assert.equal(runs.isBusy("t1"), false);
  send({ type: "output", data: "\x1b[?2004h\x1b[?1004hweb-1  | listening" });
  assert.equal(runs.isBusy("t1"), false);
  assert.equal(session.running, true);
  send({ type: "finish", exit: 0, cwd: "~" });
  await done;
  assert.deepEqual(events.filter(([type]) => type === "busy"), []);
});

test("a program reporting its progress (OSC 9;4) is busy until it says it is done", async () => {
  const { runs, session, send } = setup();
  const done = session.run("claude", SIZE);
  send({ type: "output", data: "\x1b[?2004h\x1b]9;4;3;\x07working" });
  await pause(QUIET_MS);
  assert.equal(runs.isBusy("t1"), true); // quiet, but it said it is working
  send({ type: "output", data: "\x1b]9;4;0;\x07done" });
  assert.equal(runs.isBusy("t1"), false);
  send({ type: "finish", exit: 0, cwd: "~" });
  await done;
});

test("a title saying it works or waits (claude's ◐ and ✳) is believed", async () => {
  const { runs, session, send } = setup();
  const done = session.run("claude", SIZE);
  send({ type: "output", data: "\x1b[?2004h\x1b]0;\u2733 Claude Code\x07> " });
  assert.equal(runs.isBusy("t1"), false);
  send({ type: "output", data: "redraw" }); // drawing while waiting: still waiting
  assert.equal(runs.isBusy("t1"), false);
  send({ type: "output", data: "\x1b]0;\u25d0 Claude Code\x07" });
  await pause(QUIET_MS);
  assert.equal(runs.isBusy("t1"), true); // quiet, but its title says it works
  send({ type: "output", data: "\x1b]2;\u2733 Greeting\x07" });
  assert.equal(runs.isBusy("t1"), false);
  send({ type: "finish", exit: 0, cwd: "~" });
  await done;
});

test("a title that drops its spinner is done working (codex: ⠙ dir, then dir)", async () => {
  const { runs, session, send } = setup();
  const done = session.run("codex", SIZE);
  send({ type: "output", data: "\x1b]0;\u2819 project\x07" });
  assert.equal(runs.isBusy("t1"), true);
  send({ type: "output", data: "\x1b]0;project\x07" });
  assert.equal(runs.isBusy("t1"), false); // no ✳: a plain title says it waits too
  send({ type: "output", data: "\x1b]0;\u283c project\x07\x1b]0;project\x07" });
  assert.equal(runs.isBusy("t1"), false); // the last title in a chunk wins
  send({ type: "finish", exit: 0, cwd: "~" });
  await done;
});

test("one command at a time, and an empty one finishes at once without a shell", async () => {
  const { backend, tab, session } = setup();
  await session.run("", SIZE);
  assert.equal(backend.runs.length, 0);
  assert.deepEqual(tab.blocks, [{ command: "", output: "", exit: null, cwd: "~" }]);
  session.run("sleep 1", SIZE);
  session.run("second", SIZE);
  assert.equal(tab.blocks.length, 2);
  session.resize(100, 30);
  assert.deepEqual(backend.resizes, [["t1", 100, 30]]); // only a tab with a shell
});

test("a backend that can't run the command leaves its message in the block", async () => {
  const { tab, session } = setup({ fail: "no shell" });
  await session.run("ls", SIZE);
  assert.equal(tab.blocks[0].output, "no shell");
  assert.equal(tab.blocks[0].exit, 1);
  assert.equal(session.running, false);
});

test("stop sends Ctrl+C, and the command is stopping until the shell says it ended", async () => {
  const { backend, plugin, session, send } = setup();
  const done = session.run("sleep 60", SIZE);
  assert.equal(session.stop(), true);
  assert.deepEqual(backend.writes, [["t1", "\x03"]]);
  assert.equal(session.phase, "stopping");
  assert.equal(session.stop(), true); // again changes nothing
  assert.equal(backend.writes.length, 1);
  await pause(FLUSH_MS * 4);
  assert.equal(session.running, true);
  send({ type: "finish", exit: 130, cwd: "~" });
  await done;
  assert.equal(session.phase, "idle");
  assert.equal(session.stop(), false);
  assert.equal(plugin.at(-1)[1].aborted, true);
});

test("keys and pastes reach the program only while it runs, and only if the backend takes input", async () => {
  const key = { key: "a", code: "KeyA", ctrlKey: false, metaKey: false, altKey: false, shiftKey: false };
  const { backend, session, send } = setup();
  assert.equal(session.forwardKey(key), false);
  const done = session.run("cat", SIZE);
  assert.equal(session.forwardKey(key), true);
  assert.equal(session.forwardKey({ ...key, key: "c", metaKey: true }), false); // the app's shortcut
  assert.equal(session.forwardPaste("pasted"), true);
  assert.deepEqual(backend.writes.map(([, data]) => data), ["a", "pasted"]);
  send({ type: "finish", exit: 0, cwd: "~" });
  await done;
  assert.equal(session.forwardPaste("late"), false);

  const mock = setup({ takesInput: false });
  mock.session.run("sleep 1", SIZE);
  assert.equal(mock.session.forwardKey(key), false);
  assert.equal(mock.session.forwardPaste("x"), false);
});

test("a paste sends Enter for line breaks, bracketed once the program asks for it", async () => {
  assert.equal(pasteBytes("a\nb\r\nc", false), "a\rb\rc");
  assert.equal(pasteBytes("a\nb", true), "\x1b[200~a\rb\x1b[201~");
  assert.equal(pasteBytes("ls -la\n", false), "ls -la"); // a trailing line break doesn't run it
  assert.equal(pasteBytes("a\nb\r\n\n", true), "\x1b[200~a\rb\x1b[201~");
  assert.equal(pasteBytes("x\x1b[201~y", true), "\x1b[200~xy\x1b[201~"); // can't end the paste early

  const { backend, session, send } = setup();
  const done = session.run("claude", SIZE);
  session.forwardPaste("one\ntwo");
  send({ type: "output", data: "\x1b[?2004h" });
  await session.modes(); // a terminal reads what it is sent a moment later
  session.forwardPaste("one\ntwo");
  send({ type: "output", data: "\x1b[?2004l" });
  await session.modes();
  session.forwardPaste("three");
  assert.deepEqual(backend.writes.map(([, data]) => data), ["one\rtwo", "\x1b[200~one\rtwo\x1b[201~", "three"]);
  send({ type: "finish", exit: 0, cwd: "~" });
  await done;
});

test("what a program asked for before going fullscreen is there for the fullscreen view", async () => {
  const { backend, tab, session, send } = setup();
  const done = session.run("claude", SIZE);
  assert.equal(await session.modes(), "");
  send({ type: "output", data: "before\x1b[?2004h\x1b[?2031h\x1b[?1004h" });
  send({ type: "alt", on: true });
  assert.equal(await session.modes(), "\x1b[?1004h\x1b[?2004h");

  // What it asks for while fullscreen still counts once it is back, and what it drew there is gone.
  send({ type: "output", data: "\x1b[?1004l\x1b[2J\x1b[3J\x1b[Hdrawn over the screen" });
  send({ type: "alt", on: false });
  assert.equal(await session.modes(), "\x1b[?2004h");
  session.forwardPaste("a\nb");
  assert.equal(backend.writes.at(-1)[1], "\x1b[200~a\rb\x1b[201~");
  send({ type: "output", data: " after" });
  send({ type: "finish", exit: 0, cwd: "~" });
  await done;
  assert.equal(tab.blocks.at(-1).output, "before after");
  assert.equal(await session.modes(), "");
});

test("fullscreen: bytes go out raw instead of into the block, and the size belongs to that view", async () => {
  const { backend, session, events, send, typesOf } = setup();
  const done = session.run("vim", SIZE);
  send({ type: "alt", on: true });
  assert.equal(session.fullscreen, true);
  assert.deepEqual(events.at(-1), ["fullscreen", { on: true, closing: false }]);
  send({ type: "alt", on: true }); // no change, no event
  assert.equal(typesOf().filter((type) => type === "fullscreen").length, 1);

  send({ type: "output", data: "\x1b[Hscreen" });
  await pause(FLUSH_MS * 6);
  assert.deepEqual(events.at(-1), ["data", { data: "\x1b[Hscreen" }]);
  assert.equal(typesOf().includes("output"), false);

  session.resize(100, 30); // the block view's size: not while fullscreen
  session.resizePty(120, 40);
  session.write(":q\r");
  assert.deepEqual(backend.resizes, [["t1", 120, 40]]);
  assert.deepEqual(backend.writes, [["t1", ":q\r"]]);

  send({ type: "alt", on: false });
  await pause(ALT_HOLD_MS * 3);
  assert.equal(session.fullscreen, false);
  assert.deepEqual(events.findLast(([type]) => type === "fullscreen"), ["fullscreen", { on: false, closing: false }]);
  session.resize(100, 30);
  assert.deepEqual(backend.resizes.at(-1), ["t1", 100, 30]);

  send({ type: "alt", on: true });
  send({ type: "finish", exit: 0, cwd: "~" }); // ending leaves fullscreen too
  assert.equal(session.fullscreen, false);
  await done;
});

test("a program that leaves fullscreen and comes straight back keeps its view", async () => {
  // GNU nano does this on every resize. Closing the view resizes the shell, so it would never end.
  const { tab, session, send, typesOf } = setup();
  const done = session.run("nano", SIZE);
  send({ type: "alt", on: true });
  send({ type: "alt", on: false });
  send({ type: "output", data: "\x1b[23;0;0t" });
  send({ type: "alt", on: true });
  await pause(ALT_HOLD_MS * 3);
  assert.equal(session.fullscreen, true);
  assert.equal(typesOf().filter((type) => type === "fullscreen").length, 1);

  // Leaving for good: what it prints meanwhile shows in the block once the view is gone.
  send({ type: "alt", on: false });
  send({ type: "output", data: "left" });
  assert.equal(session.fullscreen, true);
  await pause(ALT_HOLD_MS * 3 + FLUSH_MS * 6);
  assert.equal(session.fullscreen, false);
  assert.equal(tab.blocks.at(-1).output, "left");
  send({ type: "finish", exit: 0, cwd: "~" });
  await done;
});

test("ESC[3J in the output says the tab's earlier content goes", async () => {
  const { session, events, send } = setup();
  const done = session.run("clear", SIZE);
  send({ type: "output", data: "\x1b[3J\x1b[2Jfresh" });
  send({ type: "finish", exit: 0, cwd: "~" });
  await done;
  const outputs = events.filter(([type]) => type === "output");
  assert.equal(outputs.some(([, payload]) => payload.erased), true);
});

test("closing ends the command with 130, kills the shell, and nothing lands in the tab", async () => {
  const { backend, tab, plugin, session, events, send } = setup();
  const done = session.run("vim", SIZE);
  send({ type: "alt", on: true });
  session.close();
  assert.deepEqual(backend.writes, [["t1", "\x03"]]);
  assert.deepEqual(backend.kills, ["t1"]);
  assert.deepEqual(events.find(([type, payload]) => type === "fullscreen" && !payload.on), ["fullscreen", { on: false, closing: true }]);
  await done;
  assert.deepEqual(events.at(-1), ["finish", { block: tab.blocks[0], exit: 130, closed: true }]);
  assert.equal(tab.blocks[0].exit, null); // not finished: the tab is gone
  assert.equal(plugin.at(-1)[1].aborted, true);
  assert.equal(session.running, false);

  send({ type: "output", data: "late" });
  session.close();
  assert.deepEqual(backend.kills, ["t1"]);
  await session.run("ls", SIZE);
  assert.equal(tab.blocks.length, 1);
});

test("a tab closed by a command:start listener never starts a shell", async () => {
  const backend = fakeBackend();
  const tab = { id: "t1", cwd: "~", blocks: [], draft: "", history: [] };
  let session;
  session = createSession({
    tab, backend, flushMs: FLUSH_MS,
    emitPlugin: (name) => { if (name === "command:start") session.close(); },
  });
  const finishes = [];
  session.on("finish", (payload) => finishes.push(payload));
  await session.run("sleep 100", SIZE);
  assert.equal(backend.runs.length, 0);
  assert.equal(session.running, false);
  assert.equal(finishes.length, 1);
  assert.equal(finishes[0].closed, true);
});

test("preparing starts the shell once, at the tab's folder and size, and closing then kills it", () => {
  const { backend, session } = setup();
  assert.equal(session.hasShell, false);
  session.prepare(SIZE);
  session.prepare(SIZE);
  assert.equal(session.hasShell, true);
  assert.deepEqual(backend.prepares, [["t1", { cwd: "~", ...SIZE }]]);
  session.resize(100, 40); // the shell is there to be resized
  assert.deepEqual(backend.resizes, [["t1", 100, 40]]);
  session.close();
  assert.deepEqual(backend.kills, ["t1"]);
  session.prepare(SIZE); // a closed tab starts nothing
  assert.equal(backend.prepares.length, 1);
});

test("a shell that ended can be prepared again", async () => {
  const { backend, session, send } = setup();
  const done = session.run("exit", SIZE);
  send({ type: "finish", exit: 0, cwd: "~" });
  await done;
  send({ type: "exit" });
  assert.equal(session.hasShell, false);
  session.prepare(SIZE);
  assert.equal(backend.prepares.length, 1);
});

test("a tab whose shell already ended, or never started, kills nothing on close", async () => {
  const idle = setup();
  idle.session.close();
  assert.deepEqual(idle.backend.kills, []);

  const { backend, session, send } = setup();
  const done = session.run("exit", SIZE);
  send({ type: "finish", exit: 0, cwd: "~" });
  await done;
  send({ type: "exit" });
  session.close();
  assert.deepEqual(backend.kills, []);
});

test("session code never touches the DOM or the store", () => {
  assert.equal(typeof globalThis.document, "undefined"); // everything above ran without one
  assert.equal(typeof globalThis.window, "undefined");
  for (const file of ["../src/terminal/session.js", "../src/terminal/runner.js"]) {
    const source = fs.readFileSync(new URL(file, import.meta.url), "utf8");
    assert.doesNotMatch(source, /\b(document|window|getComputedStyle|addEventListener\("resize")\b|\$\(|util\.js|fullscreen\.js|size\.js/, file);
  }
  const session = fs.readFileSync(new URL("../src/terminal/session.js", import.meta.url), "utf8");
  assert.doesNotMatch(session, /store\.js/);
});

// ---------- one session per tab (runner.js), wired to the store ----------
globalThis.localStorage = { getItem: () => null, setItem() {} };
const store = await import("../src/store.js");
const runner = await import("../src/terminal/runner.js");
const backend = fakeBackend();
runner.initRunner(backend);

test("output for a tab that isn't the active one reaches that tab's block only", async () => {
  const background = store.addTab();
  const active = store.addTab();
  assert.equal(store.activeTab(), active);
  const seen = [];
  runner.onSessionEvent("output", (session, { block }) => seen.push([session.tab.id, block]));
  const finished = [];
  runner.onSessionEvent("finish", (session) => finished.push(session.tab.id));
  const done = runner.runCommand(background, "build", SIZE);
  backend.send(background.id, { type: "output", data: "step\r\n" });
  backend.send(active.id, { type: "output", data: "stray\r\n" }); // nothing runs there
  await pause(80);
  assert.deepEqual(seen, [[background.id, background.blocks.at(-1)]]);
  assert.equal(store.isRunning(background.id), true);
  assert.equal(store.isRunning(active.id), false);
  backend.send(background.id, { type: "finish", exit: 0, cwd: "~" });
  await done;
  assert.match(background.blocks.at(-1).output, /step/);
  assert.deepEqual(finished, [background.id]);
});

test("closing a tab ends its session through the store, and its reopened copy gets a new shell", async () => {
  const tab = store.addTab();
  const done = runner.runCommand(tab, "sleep 60", SIZE);
  store.closeTab(tab);
  assert.ok(backend.kills.includes(tab.id));
  await done;
  assert.equal(store.isRunning(tab.id), false);
  assert.equal(runner.forwardPaste(tab.id, "x"), false);

  store.reopenPast(store.state.past[0]);
  const reopened = store.activeTab();
  assert.notEqual(reopened.id, tab.id);
  const again = runner.runCommand(reopened, "ls", SIZE);
  await pause(0);
  assert.equal(backend.runs.at(-1).tabId, reopened.id);
  backend.send(reopened.id, { type: "finish", exit: 0, cwd: "~" });
  await again;

  const group = store.addGroup();
  const inGroup = store.activeTab();
  runner.runCommand(inGroup, "top", SIZE);
  store.closeGroup(group);
  assert.ok(backend.kills.includes(inGroup.id));
});

// ---------- startup files that take long ----------
test("startup files that show get a text block of their own, the tab's run and the keys, until they are done", async () => {
  const { backend, tab, runs, session, events, send, typesOf } = setup();
  session.prepare(SIZE);
  send({ type: "startup", data: "update? [Y/n] " });
  assert.equal(tab.blocks.length, 1);
  assert.equal(tab.blocks[0].command, null);
  assert.equal(runs.isRunning("t1"), true);
  assert.deepEqual(events[0], ["start", { block: tab.blocks[0], command: null }]);
  await session.run("ls", SIZE); // nothing else starts meanwhile
  assert.deepEqual(backend.runs, []);
  assert.equal(session.forwardKey({ key: "n" }), true);
  assert.deepEqual(backend.writes, [["t1", "n"]]);
  send({ type: "startup", data: "n\r\nskipped\r\n" });
  await pause(FLUSH_MS * 4);
  assert.equal(tab.blocks[0].output, "update? [Y/n] n\nskipped");
  send({ type: "started", cwd: "~/there", typeahead: "gi" });
  await pause(FLUSH_MS * 4);
  assert.equal(runs.isRunning("t1"), false);
  assert.equal(typesOf().at(-1), "finish");
  assert.equal(tab.cwd, "~/there");
  assert.equal(tab.draft, "gi");
  assert.equal(tab.blocks.length, 1); // what they said stays
  assert.equal(session.forwardKey({ key: "x" }), false);
});

test("Ctrl+C reaches startup files that show, and ones that printed nothing leave no block", async () => {
  const { backend, tab, runs, session, send } = setup();
  session.prepare(SIZE);
  send({ type: "startup", data: "" });
  assert.equal(session.stop(), true);
  assert.deepEqual(backend.writes, [["t1", "\x03"]]);
  send({ type: "started", cwd: "~" });
  await pause(FLUSH_MS * 4);
  assert.equal(runs.isRunning("t1"), false);
  assert.deepEqual(tab.blocks, []);
});

test("startup files a command waits on show above it; if the command ends first they take the run", async () => {
  const { backend, tab, runs, session, send } = setup();
  const done = session.run("pwd", SIZE);
  send({ type: "startup", data: "update? [Y/n] " });
  assert.deepEqual(tab.blocks.map((b) => b.command), [null, "pwd"]);
  assert.equal(session.reading, tab.blocks[0]); // the question is who gets the keys, not the command below it
  session.forwardKey({ key: "y" });
  assert.deepEqual(backend.writes, [["t1", "y"]]);
  send({ type: "finish", exit: 130, cwd: "~" }); // the command was cancelled
  await done;
  assert.equal(runs.isRunning("t1"), true);
  assert.equal(session.block, tab.blocks[0]);
  send({ type: "started", cwd: "~" });
  await pause(FLUSH_MS * 4);
  assert.equal(runs.isRunning("t1"), false);
  assert.deepEqual(tab.blocks.map((b) => [b.command, b.output]), [[null, "update? [Y/n] "], ["pwd", ""]]);
});

test("closing the tab while startup files show ends their run", () => {
  const { backend, runs, session, send } = setup();
  session.prepare(SIZE);
  send({ type: "startup", data: "wait" });
  session.close();
  assert.equal(runs.isRunning("t1"), false);
  assert.deepEqual(backend.kills, ["t1"]);
});
