// Browserless checks of the sudo-board extension: canvas definition, agent actions,
// the panel's HTTP API, the prompts that reach the agent, and the handling of the spec file.
// Run with: npm test
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, test } from "node:test";
import { promisify } from "node:util";

const EXTENSION_URL = new URL("../extension.mjs", import.meta.url).href;
const REGISTER_STUB_URL = new URL("./register-stub.mjs", import.meta.url).href;

let dataDir;
let projectDir;
let session;
let canvas;

const action = (name) => canvas.actions.find((a) => a.name === name).handler;
function defer() {
    let resolve, reject;
    const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
    return { promise, resolve, reject };
}

// Deadlines only diagnose a missing event. Ordering comes from the events.
async function waitFor(promise, label, ms = 5000) {
    let timer;
    try {
        return await Promise.race([promise, new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error("Timed out waiting for " + label)), ms);
        })]);
    } finally {
        clearTimeout(timer);
    }
}

function holdSend(session, error) {
    const started = defer();
    const release = defer();
    session.onSend = async () => {
        session.onSend = null;
        started.resolve();
        await release.promise;
        if (error) throw new Error(error);
    };
    return { started: waitFor(started.promise, "SDK send"), release: release.resolve };
}

async function openSse(url) {
    const control = new AbortController();
    const res = await fetch(url.origin + "/events?" + url.searchParams, { signal: control.signal });
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    const state = { text: "", done: false };
    async function until(ready) {
        while (!ready() && !state.done) {
            const next = await reader.read();
            state.done = next.done;
            if (!next.done) state.text += decoder.decode(next.value, { stream: true });
        }
        return ready();
    }
    return {
        status: res.status, state,
        readUntil: (pattern) => waitFor(until(() => pattern.test(state.text)), String(pattern)),
        waitClosed: () => waitFor(until(() => state.done), "SSE close"),
        close: () => control.abort(),
    };
}

// 既存の操作テストは最新画面から入力する。旧版・版なしのテストは rev を明示する。
async function postInput(url, path, body, headers = {}) {
    const endpoint = url.origin + path + "?" + url.searchParams;
    if ((path === "/api/answer" || path === "/api/assumption") && typeof body === "object" && body && !("rev" in body)) {
        const response = await fetch(url.origin + "/api/board?" + url.searchParams);
        if (response.ok) {
            const { board } = await response.json();
            const item = path === "/api/answer" ? board.questions.find(q => q.id === body.questionId) : board.assumptions.find(a => a.id === body.id);
            body = { ...body, rev: item?.rev };
        }
    }
    return fetch(endpoint, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: typeof body === "string" ? body : JSON.stringify(body) });
}

// One board per test, so that no test depends on what another left behind.
async function openBoard(boardId, title = boardId) {
    const instanceId = `inst-${boardId}`;
    const opened = await canvas.open({ instanceId, input: { boardId, title } });
    const url = new URL(opened.url);
    const query = url.searchParams.toString();
    return {
        opened,
        origin: url.origin,
        query,
        update: (input) => action("update_board")({ instanceId, input }),
        get: () => action("get_board")({ instanceId, input: {} }),
        clear: () => action("clear_board")({ instanceId, input: {} }),
        post: (path, body, headers) => postInput(url, path, body, headers),
    };
}

async function writeProjectFile(path, text) {
    const file = join(projectDir, ...path.split("/"));
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, text, "utf8");
}

async function boardsDir() {
    const [project] = (await readdir(dataDir)).filter((name) => /-[0-9a-f]{8}$/.test(name));
    return join(dataDir, project, "boards");
}

async function prepareBoardsDir() {
    // Flush the instance map to create the project directory even when run alone.
    await openBoard("fixture-setup");
    await canvas.onClose();
    const dir = await boardsDir();
    await mkdir(dir, { recursive: true });
    return dir;
}

before(async () => {
    dataDir = await mkdtemp(join(tmpdir(), "sudo-board-data-"));
    projectDir = await mkdtemp(join(tmpdir(), "sudo-board-project-"));
    process.env.SUDO_BOARD_DATA_DIR = dataDir;
    process.env.SUDO_BOARD_PROJECT_ROOT = projectDir;
    // The tests update a board right after opening it; the grace for a loading panel is tested apart.
    process.env.SUDO_BOARD_PANEL_GRACE_MS = "0";
    await import("../extension.mjs");
    session = globalThis.__sudoBoardTestSession;
    canvas = session.canvases[0];
});

after(async () => {
    await canvas.onClose();
    await rm(dataDir, { recursive: true, force: true });
    await rm(projectDir, { recursive: true, force: true });
    // The extension keeps its HTTP server open for the session's lifetime.
    setTimeout(() => process.exit(process.exitCode ?? 0), 50);
});

// ---------- Canvas and HTTP surface ----------

test("declares the canvas and its three actions", () => {
    assert.equal(canvas.id, "sudo-board");
    assert.deepEqual(canvas.actions.map((a) => a.name), ["get_board", "update_board", "clear_board"]);
    for (const a of canvas.actions) {
        assert.equal(a.inputSchema.type, "object");
        assert.ok(a.description.length > 10);
    }
    const { diagrams, spec, specRequest } = canvas.actions.find((a) => a.name === "update_board").inputSchema.properties;
    assert.deepEqual(diagrams.items.required, ["id"]);
    assert.deepEqual(spec.type, ["object", "null"]);
    assert.deepEqual(specRequest.type, ["object", "null"]);
    assert.equal(specRequest.properties.reasons.maxItems, 5);
});

test("open returns a loopback URL with a sanitized, lower-case board id and a token", async () => {
    const board = await openBoard("Equipment Lending!", "備品貸出管理");
    assert.match(board.origin, /^http:\/\/127\.0\.0\.1:\d+$/);
    assert.match(board.query, /^board=equipment-lending&t=[0-9a-f]{48}$/);
    assert.equal(board.opened.title, "sudoボード: 備品貸出管理");
    assert.equal(board.opened.status, "空");
    // The same board whatever the capitals, on every file system.
    await board.update({ diagrams: [{ id: "S", kind: "S", mermaid: "flowchart TB\n  a --> b" }] });
    const again = await openBoard("equipment-lending");
    assert.equal((await again.get()).diagrams.length, 1);
    // A draft with nothing on it counts as unconfirmed until someone checks it.
    assert.match(again.opened.status, /^図 1 枚 \/ 未確認 1 件$/);
});

test("refuses requests without the token, from another origin, or for another host", async () => {
    const board = await openBoard("guard");
    assert.equal((await fetch(`${board.origin}/?board=guard`)).status, 403);
    assert.equal((await fetch(`${board.origin}/api/board?board=guard&t=${"0".repeat(48)}`)).status, 403);
    assert.equal((await board.post("/api/submit", {}, { origin: "http://example.com" })).status, 403);
    const foreignHost = await new Promise((resolve, reject) => {
        const url = new URL(`${board.origin}/api/board?${board.query}`);
        request({ host: url.hostname, port: url.port, path: url.pathname + url.search, headers: { host: "board.example:8080" } }, (res) => resolve(res.statusCode))
            .on("error", reject)
            .end();
    });
    assert.equal(foreignHost, 403, "a request that names another host is refused, even with the token");
    const inputs = await fetch(`${board.origin}/inputs.js`);
    assert.equal(inputs.status, 200);
    assert.match(inputs.headers.get("content-type"), /^text\/javascript(?:;|$)/);
    const page = await fetch(`${board.origin}/?${board.query}`);
    assert.equal(page.status, 200);
    assert.match(page.headers.get("content-security-policy"), /script-src 'self'/);
});

test("a body that is too large or not a JSON object gets a plain refusal", async () => {
    const board = await openBoard("limits");
    const tooLarge = await board.post("/api/submit", JSON.stringify({ comment: "あ".repeat(500000) }));
    assert.equal(tooLarge.status, 413);
    assert.equal((await tooLarge.json()).ok, false);
    assert.equal((await board.post("/api/submit", "{ not json")).status, 400);
    assert.equal((await board.post("/api/answer", "null")).status, 400);
    assert.equal((await board.post("/api/answer", "[1]")).status, 400);
});

// ---------- Agent updates ----------

test("update_board adds items by id and counts what no person has confirmed yet", async () => {
    const board = await openBoard("counts");
    const result = await board.update({
        stage: { current: "S", note: "範囲の叩き台" },
        diagrams: [{ id: "S", kind: "S", title: "範囲", mermaid: "flowchart TB\n  a --> b" }],
        assumptions: [
            { id: "A1", ref: "S", text: "社員は画面から申請する" },
            { id: "A2", ref: "S", text: "上長の承認はない" },
        ],
        questions: [{ id: "Q1", ref: "S", text: "どこから申請しますか？", options: ["画面", "チャット", "両方"], recommended: 0 }],
        decisions: [
            { id: "K1", text: "備品は 1 台ずつ管理する", confidence: "confirmed", by: "総務 田中さん" },
            { id: "K2", text: "期限の前日に通知する", confidence: "hypothesis" },
            { id: "K3", text: "延滞の扱いは総務に確認が要る", confidence: "unverified" },
        ],
        glossary: [{ term: "備品", en: "Equipment", definition: "貸し出す対象の物品" }],
    });
    assert.equal(result.ok, true);
    assert.equal(result.render, null, "no panel is open, so render results are unknown");
    assert.deepEqual(result.counts.assumptions, { hypothesis: 2, confirmed: 0, rejected: 0 });
    assert.deepEqual(result.counts.questions, { open: 1, answered: 0, closed: 0 });
    assert.deepEqual(result.counts.decisions, { total: 3, confirmed: 1, hypothesis: 1, unverified: 1 });
    assert.equal(result.counts.open, 5, "hypotheses, unanswered questions, and decisions that are not confirmed");
    assert.equal(result.counts.waiting, 0);
    // Nobody has the board open, so the agent is told that nobody sees the question.
    assert.equal(result.warnings.length, 1, JSON.stringify(result.warnings));
    assert.match(result.warnings[0], /^質問（Q1）をボードに出しましたが、いまボードにつながっているパネルがありません。/);

    // "違う" and an answer are no longer open, but the agent still has to work them in.
    await board.post("/api/assumption", { id: "A2", status: "rejected" });
    await board.post("/api/answer", { questionId: "Q1", choice: 0 });
    const counts = (await board.get()).counts;
    assert.deepEqual([counts.open, counts.waiting], [3, 2]);
    assert.match((await openBoard("counts")).opened.status, /未確認 3 件$/);
});

test("update_board warns about input it ignored", async () => {
    const board = await openBoard("ignored");
    await board.update({ diagrams: [{ id: "S", kind: "S", mermaid: "flowchart TB\n  a --> b" }] });
    const result = await board.update({
        stage: { current: "later" },
        diagrams: [{ id: "X", kind: "Z", mermaid: "flowchart LR\n  a --> b" }, { id: "Y", kind: "O" }],
        assumptions: [{ id: "A9", text: "図のない仮定", ref: "missing" }, { id: "A8", text: "状態の間違い", status: "maybe" }],
    });
    assert.equal(result.warnings.length, 5, JSON.stringify(result.warnings));
    const state = await board.get();
    assert.deepEqual(state.diagrams.map((d) => d.id), ["S"]);
    assert.equal(state.stage.current, "S");
});

test("a drawing made again under the same id is never mistaken for the one it replaced", async () => {
    const board = await openBoard("revs");
    await board.update({ diagrams: [{ id: "S", kind: "S", mermaid: "flowchart TB\n  old1 --> old2" }] });
    const first = (await board.get()).diagrams[0].rev;
    await board.clear();
    await board.update({ diagrams: [{ id: "S", kind: "S", mermaid: "flowchart TB\n  new1 --> new2" }] });
    const second = (await board.get()).diagrams[0].rev;
    assert.ok(second > first, `${second} > ${first}`);
    await board.update({ remove: { diagrams: ["S"] } });
    await board.update({ diagrams: [{ id: "S", kind: "S", mermaid: "flowchart TB\n  third --> one" }] });
    assert.ok((await board.get()).diagrams[0].rev > second);
    // Sending the same drawing twice in one call is one change.
    const twice = await board.update({ diagrams: [{ id: "T", kind: "U", mermaid: "flowchart LR\n  a --- b" }, { id: "T", kind: "U", mermaid: "flowchart LR\n  a --- c" }] });
    assert.equal(twice.ok, true);
    assert.equal((await board.get()).diagrams.filter((d) => d.id === "T").length, 1);
});

test("new diagrams need kind and mermaid, but a caption update needs neither", async () => {
    const board = await openBoard("diagram-patch");
    const mermaid = "flowchart TB\n  a --> b";
    const { warnings } = await board.update({ diagrams: [{ id: "A", mermaid }, { id: "B", kind: "S" }] });
    assert.ok(warnings.some((w) => w.includes('図 "A" の kind')));
    assert.ok(warnings.some((w) => w.includes('図 "B" に mermaid')));
    assert.deepEqual((await board.get()).diagrams, []);

    await board.update({ diagrams: [{ id: "A", kind: "S", mermaid }] });
    const result = await board.update({ diagrams: [{ id: "A", caption: "補足" }] });
    assert.deepEqual(result.warnings, []);
    const [diagram] = (await board.get()).diagrams;
    assert.deepEqual([diagram.kind, diagram.mermaid, diagram.caption], ["S", mermaid, "補足"]);
});

test("a diagram can be marked as the current state (as-is)", async () => {
    const board = await openBoard("asis");
    await board.update({ diagrams: [{ id: "S", kind: "S", mermaid: "flowchart TB\n  a --> b" }, { id: "S-asis", kind: "S", title: "現状: 貸出の管理", asIs: true, mermaid: "flowchart TB\n  ga --> xls" }] });
    let state = await board.get();
    assert.equal(state.diagrams.find((d) => d.id === "S-asis").asIs, true);
    assert.equal(state.diagrams.find((d) => d.id === "S").asIs, false);
    // Updating other fields keeps the flag.
    await board.update({ diagrams: [{ id: "S-asis", kind: "S", caption: "総務だけが使っている", mermaid: "flowchart TB\n  ga --> xls" }] });
    state = await board.get();
    assert.equal(state.diagrams.find((d) => d.id === "S-asis").asIs, true);
});

// ---------- What a person says, and what of it reaches the agent ----------

async function modelingBoard(name) {
    const board = await openBoard(name, "備品貸出管理");
    await board.update({
        diagrams: [{ id: "S", kind: "S", title: "範囲", mermaid: "flowchart TB\n  a --> b" }],
        assumptions: [
            { id: "A1", ref: "S", text: "社員は画面から申請する" },
            { id: "A2", ref: "S", text: "上長の承認はない" },
            { id: "A3", ref: "S", text: "貸出期間は最長 30 日" },
        ],
        questions: [
            { id: "Q1", ref: "S", text: "どこから申請しますか？", options: ["画面", "チャット", "両方"], recommended: 0 },
            { id: "Q2", ref: "S", text: "通知はどこに出しますか？", options: ["メール", "チャット"] },
        ],
    });
    return board;
}

test("版のない保存データは回答を保ったまま移行し、削除後も同じ版に戻らない", async () => {
    const dir = await prepareBoardsDir();
    const question = { id: "Q", text: "質問", options: ["A"], answer: { choice: 0, other: "" }, unsent: true };
    await writeFile(join(dir, "legacy-items.json"), JSON.stringify({
        questions: [question],
        assumptions: [{ id: "A", text: "仮定", status: "confirmed" }],
        decisions: [{ id: "D", text: "決定", confidence: "confirmed" }],
    }));
    const board = await openBoard("legacy-items");
    const { questions, assumptions, decisions } = await board.get();
    for (const item of [questions[0], assumptions[0], decisions[0]]) assert.ok(Number.isInteger(item.rev));
    assert.equal(questions[0].unsent, true);
    assert.equal(questions[0].answer.choice, 0);
    await board.update({ remove: { questions: ["Q"] } });
    await board.update({ questions: [question] });
    assert.equal((await board.post("/api/answer", { questionId: "Q", rev: questions[0].rev, choice: 0 })).status, 409);
});

test("質問の旧版・版なし・閉じた質問には回答できず、再開やクリアでも版を再利用しない", async () => {
    const board = await modelingBoard("answer-rev");
    const question = async () => structuredClone((await board.get()).questions[0]);
    const answer = (rev) => board.post("/api/answer", { questionId: "Q1", choice: 0, rev });
    const old = await question();
    await board.update({ questions: [{ id: "Q1", options: ["別の回答"] }] });
    assert.equal((await answer(old.rev)).status, 409);
    assert.equal((await answer(undefined)).status, 409);
    assert.equal((await question()).answer, null);
    const current = await question();
    await board.update({ questions: [{ id: "Q1", closed: true }] });
    assert.equal((await answer((await question()).rev)).status, 409);
    await board.update({ questions: [{ id: "Q1", closed: false }] });
    assert.equal((await answer(current.rev)).status, 409);
    const reopened = await question();
    assert.equal((await answer(reopened.rev)).status, 200);
    await board.clear();
    await board.update({ questions: [reopened] });
    assert.equal((await answer(reopened.rev)).status, 409);
});

test("送信中に同じ選択肢へ戻しても新しい版の回答は未送信", async () => {
    const board = await modelingBoard("answer-during-edit");
    const old = structuredClone((await board.get()).questions[0]);
    await board.post("/api/answer", { questionId: "Q1", choice: 0, rev: old.rev });
    const held = holdSend(session);
    const sending = board.post("/api/submit", {});
    await held.started;
    try {
        await board.update({ questions: [{ id: "Q1", options: ["別"] }, old] });
        const current = (await board.get()).questions[0];
        assert.notEqual(current.rev, old.rev);
        assert.equal((await board.post("/api/answer", { questionId: "Q1", choice: 0, rev: current.rev })).status, 200);
    } finally {
        held.release();
        await sending;
    }
    assert.equal((await board.get()).questions[0].unsent, true);
});

test("決定と仮定の変更で確認を外し、別操作で現行版だけ確認できる", async () => {
    const board = await modelingBoard("verdict-rev");
    await board.update({ decisions: [{ id: "D", text: "旧", confidence: "confirmed", by: "担当者" }] });
    const old = structuredClone(await board.get());
    const verdict = (rev) => board.post("/api/assumption", { id: "A1", status: "confirmed", rev });
    assert.equal((await verdict(old.assumptions[0].rev)).status, 200);
    await board.update({
        decisions: [{ id: "D", text: "新" }],
        assumptions: [{ id: "A1", text: "新", status: "confirmed" }],
    });
    const current = await board.get();
    assert.equal(current.decisions[0].confidence, "hypothesis");
    assert.ok(!current.decisions[0].by);
    assert.equal(current.assumptions[0].status, "hypothesis");
    assert.equal(current.assumptions[0].statusBy, "agent");
    assert.equal((await verdict(old.assumptions[0].rev)).status, 409);
    const confirm = (state) => board.update({
        decisions: [{ id: "D", confidence: "confirmed", rev: state.decisions[0].rev }],
        assumptions: [{ id: "A1", status: "confirmed", rev: state.assumptions[0].rev }],
    });
    await confirm({ decisions: [{}], assumptions: [{}] });
    assert.equal((await board.get()).counts.open, current.counts.open);
    await confirm(old);
    assert.equal((await board.get()).counts.open, current.counts.open);
    await confirm(current);
    assert.equal((await board.get()).counts.open, current.counts.open - 2);
    await board.update({ decisions: [{ id: "D", ref: "S", confidence: "confirmed", by: "担当者" }] });
    const [decision] = (await board.get()).decisions;
    assert.equal(decision.confidence, "hypothesis");
    assert.ok(!decision.by);
});

test("未送信の確認を同じ判定で受け取り、確認済み決定の by も版なしで補正できる", async () => {
    const board = await openBoard("ack-confirmed");
    await board.update({
        assumptions: [{ id: "A", text: "仮定" }],
        decisions: [{ id: "D", text: "決定", confidence: "confirmed", by: "旧" }],
    });
    assert.equal((await board.post("/api/assumption", { id: "A", status: "confirmed" })).status, 200);
    assert.equal((await board.get()).assumptions[0].unsent, true);
    const result = await board.update({
        assumptions: [{ id: "A", status: "confirmed" }],
        decisions: [{ id: "D", confidence: "confirmed", by: "新" }],
    });
    assert.deepEqual(result.warnings, []);
    const { assumptions: [a], decisions: [d] } = await board.get();
    assert.deepEqual([a.status, a.statusBy, a.unsent], ["confirmed", "user", false]);
    assert.deepEqual([d.confidence, d.by], ["confirmed", "新"]);
});

test("確認済みの仮定と決定に旧版を明示しても未送信を解除せず by を上書きしない", async () => {
    const board = await openBoard("stale-confirmed");
    await board.update({ assumptions: [{ id: "A", text: "旧" }], decisions: [{ id: "D", text: "旧" }] });
    const old = structuredClone(await board.get());
    await board.update({ assumptions: [{ id: "A", text: "新" }], decisions: [{ id: "D", text: "新" }] });
    const current = await board.get();
    await board.update({ decisions: [{ id: "D", confidence: "confirmed", by: "担当者", rev: current.decisions[0].rev }] });
    assert.equal((await board.post("/api/assumption", { id: "A", status: "confirmed" })).status, 200);
    const result = await board.update({
        assumptions: [{ id: "A", status: "confirmed", rev: old.assumptions[0].rev }],
        decisions: [{ id: "D", confidence: "confirmed", by: "別人", rev: old.decisions[0].rev }],
    });
    const { assumptions: [a], decisions: [d] } = await board.get();
    assert.deepEqual([a.unsent, d.by], [true, "担当者"]);
    assert.equal(result.warnings.length, 2);
});

test("改訂直後の版を予測して同じ更新の次の要素で確認することはできない", async () => {
    const board = await openBoard("predict-rev");
    await board.update({ assumptions: [{ id: "A", text: "旧" }], decisions: [{ id: "D", text: "旧" }] });
    const seq = (await board.get()).decisions[0].rev;
    await board.update({
        assumptions: [{ id: "A", text: "新" }, { id: "A", status: "confirmed", rev: seq + 1 }],
        decisions: [{ id: "D", text: "新" }, { id: "D", confidence: "confirmed", rev: seq + 2, by: "担当者" }],
    });
    const { assumptions: [a], decisions: [d] } = await board.get();
    assert.deepEqual([a.rev, d.rev], [seq + 1, seq + 2]);
    assert.deepEqual([a.status, d.confidence, d.by], ["hypothesis", "hypothesis", undefined]);
});

test("確認も by もない決定の改訂では確度を維持し、格下げを警告しない", async () => {
    const board = await openBoard("edit-unverified");
    await board.update({ decisions: [{ id: "D", text: "旧", confidence: "unverified" }, { id: "H", text: "旧" }] });
    const result = await board.update({ decisions: [{ id: "D", text: "新" }, { id: "H", text: "新" }] });
    assert.deepEqual(result.warnings, []);
    assert.deepEqual((await board.get()).decisions.map((d) => d.confidence), ["unverified", "hypothesis"]);
});

test("未確認の決定の改訂と同時に指定した確度変更や by を無視したときは警告する", async () => {
    const board = await openBoard("edit-confidence");
    await board.update({ decisions: [
        { id: "D", text: "旧" },
        { id: "E", text: "旧", confidence: "unverified" },
        { id: "F", text: "旧" },
    ] });
    const result = await board.update({ decisions: [
        { id: "D", text: "新", confidence: "confirmed" },
        { id: "E", text: "新", by: "担当者" },
        { id: "F", text: "新", confidence: "unverified" },
    ] });
    assert.equal(result.warnings.length, 3);
    for (const warning of result.warnings) assert.match(warning, /確度.*by.*get_board.*現在の rev.*別に更新/);
    assert.deepEqual((await board.get()).decisions.map((d) => [d.confidence, d.by]), [
        ["hypothesis", undefined], ["unverified", undefined], ["hypothesis", undefined],
    ]);
});

test("不正な itemSeq と版を読み込んでも有効な最大版から整数で採番する", async () => {
    const dir = await prepareBoardsDir();
    await writeFile(join(dir, "bad-seq.json"), JSON.stringify({
        itemSeq: 10.5,
        decisions: [4, -1, 8.5, 1e20].map((rev, i) => ({ id: `D${i}`, text: "決定", rev })),
    }));
    const board = await openBoard("bad-seq");
    await board.update({ decisions: [{ id: "D4", text: "追加" }] });
    assert.deepEqual((await board.get()).decisions.map((d) => d.rev), [4, 5, 6, 7, 8]);
});

test("allowOther を有効にしても推奨先は同じ選択肢", async () => {
    const board = await openBoard("recommended");
    await board.update({ questions: [{ id: "Q", text: "質問", allowOther: false, options: ["その他", "A", "B"], recommended: 1 }] });
    await board.update({ questions: [{ id: "Q", allowOther: true }] });
    const [q] = (await board.get()).questions;
    assert.equal(q.options[q.recommended], "A");
});

test("a person's answers are saved at once but stay unsent until submitted", async () => {
    const board = await modelingBoard("answers");
    const sentBefore = session.sent.length;
    assert.equal((await board.post("/api/answer", { questionId: "Q1", choice: 2, other: "まず画面" })).status, 200);
    assert.equal((await board.post("/api/assumption", { id: "A2", status: "rejected", comment: "20万円以上は上長承認" })).status, 200);
    assert.equal((await board.post("/api/answer", { questionId: "nope", choice: 0 })).status, 404);
    const state = await board.get();
    assert.deepEqual(state.pendingUserInput.answers.map((a) => a.answer), ["両方（補足: まず画面）"]);
    assert.deepEqual(state.pendingUserInput.assumptions.map((a) => [a.id, a.status]), [["A2", "rejected"]]);
    assert.equal(session.sent.length, sentBefore);

    // Changing one's mind and changing it back leaves nothing to send.
    await board.post("/api/assumption", { id: "A1", status: "confirmed" });
    await board.post("/api/assumption", { id: "A1", status: "hypothesis" });
    assert.deepEqual((await board.get()).pendingUserInput.assumptions.map((a) => a.id), ["A2"]);
});

test("submit sends one prompt with answers, verdicts and the comment", async () => {
    const board = await modelingBoard("submit");
    await board.post("/api/answer", { questionId: "Q1", choice: 2, other: "まず画面" });
    await board.post("/api/assumption", { id: "A2", status: "rejected", comment: "20万円以上は上長承認" });
    const res = await board.post("/api/submit", { comment: "連携は日次で十分", context: "S システム関連図" });
    assert.deepEqual(await res.json(), { ok: true, sent: 3 });
    const { prompt, displayPrompt, mode } = session.sent.at(-1);
    assert.equal(mode, "enqueue");
    assert.match(displayPrompt, /3 件/);
    assert.match(prompt, /outputs\.md .*未選択なら既存の場所.*新規なら 3 択/);
    assert.match(prompt, /選んだモデルのフォルダ/);
    assert.doesNotMatch(prompt, /docs\/model/);
    assert.ok(prompt.includes("「仕様を出す」の確認への回答なら、押し直しを待たずに handoff.md の 7 に従って同じ依頼を再開する。"));
    assert.ok(prompt.includes("（boardId: submit）で、ユーザーが回答しました。"));
    assert.ok(prompt.includes("- [Q1] どこから申請しますか？（対象の図: S） → 「両方（補足: まず画面）」"));
    assert.ok(prompt.includes("- [A2] 上長の承認はない（対象の図: S） → 違う: 「20万円以上は上長承認」"));
    assert.ok(prompt.includes("## 補足・指摘（表示中: S システム関連図）\n連携は日次で十分"));
    // The agent is not told to call every answer "confirmed", nor to guess who answered.
    assert.ok(prompt.includes("言い切った回答は confirmed、「たぶん」「とりあえず」のような留保つきは hypothesis、「分からない」は unverified。"));
    assert.ok(prompt.includes("分からなければ「ボードの回答」と書く。"));
    // Nor to ask a fixed number of questions: only the forks, details as provisional values.
    assert.ok(prompt.includes("（0〜3 問。なければ出さない）"));
    assert.ok(prompt.includes("細部は質問にせず、暫定値の一覧にする。"));
    assert.ok(prompt.includes("「残りの暫定値 N 件はこのままでよい」を押してもらう"));
    assert.ok(prompt.includes("補足に「一覧を確認した」と書かれたときも確認とみなす。どちらもなければ、未判定の暫定値は hypothesis のまま"));
    assert.match(prompt, /get_board でその仮定を確認し、必ず現在の rev と一緒に status: "confirmed"/);
    assert.ok(!prompt.includes("2〜3 問"));
    assert.ok(!prompt.includes("この図で合っている"), "no word on checked drawings when none was checked");
    // The next questions go on the board, not only in the chat, and without a その他 choice.
    assert.ok(prompt.includes("update_board の questions でボードに出す"));
    assert.ok(prompt.includes("チャットにだけ書かない。"));
    assert.ok(prompt.includes("選択肢に「その他」「どれでもない」は入れない"));
    assert.deepEqual((await board.get()).pendingUserInput, { answers: [], assumptions: [], diagrams: [] });

    const sentBefore = session.sent.length;
    assert.equal((await board.post("/api/submit", { comment: "" })).status, 409, "nothing to send");
    assert.equal(session.sent.length, sentBefore);
});

test("a reason stays with 違う; taking back a verdict or an answer the agent already has is sent too", async () => {
    const board = await modelingBoard("withdraw");
    await board.post("/api/assumption", { id: "A2", status: "rejected", comment: "20万円以上は上長承認" });
    await board.post("/api/answer", { questionId: "Q1", choice: 1 });
    await board.post("/api/submit", {});

    // The person now agrees after all: the old reason does not ride along.
    await board.post("/api/assumption", { id: "A2", status: "confirmed" });
    assert.deepEqual((await board.get()).pendingUserInput.assumptions, [{ id: "A2", text: "上長の承認はない", ref: "S", status: "confirmed", comment: "" }]);
    await board.post("/api/submit", {});
    assert.ok(session.sent.at(-1).prompt.includes("- [A2] 上長の承認はない（対象の図: S） → 合っている\n"));

    // Taking back what was sent has to reach the agent, or it keeps believing the old answer.
    await board.post("/api/assumption", { id: "A2", status: "hypothesis" });
    await board.post("/api/answer", { questionId: "Q1", choice: null, other: "" });
    assert.deepEqual((await board.post("/api/submit", {}).then((res) => res.json())), { ok: true, sent: 2 });
    const { prompt } = session.sent.at(-1);
    assert.ok(prompt.includes("- [A2] 上長の承認はない（対象の図: S） → 判定を取り消した（まだ分からない）"));
    assert.ok(prompt.includes("- [Q1] どこから申請しますか？（対象の図: S） → 回答を取り消した"));
});

test("an answer given while a send is under way is not counted as sent", async () => {
    const board = await modelingBoard("race");
    await board.post("/api/answer", { questionId: "Q1", choice: 0 });
    const held = holdSend(session);
    try {
        const submitting = board.post("/api/submit", {});
        await held.started;
        await board.post("/api/answer", { questionId: "Q2", choice: 1 });
        await board.post("/api/answer", { questionId: "Q1", choice: 2 });
        assert.equal((await board.post("/api/submit", {})).status, 409, "a second send waits for the first");
        held.release();
        assert.deepEqual(await (await submitting).json(), { ok: true, sent: 1 });
    } finally {
        held.release();
    }
    const { prompt } = session.sent.at(-1);
    assert.ok(prompt.includes("- [Q1] どこから申請しますか？（対象の図: S） → 「画面」"));
    assert.ok(!prompt.includes("[Q2]"));
    const pending = (await board.get()).pendingUserInput.answers;
    assert.deepEqual(pending.map((a) => [a.id, a.answer]), [["Q1", "両方"], ["Q2", "チャット"]], "both the new answer and the changed one are still to be sent");
});

test("changing allowOther during submit keeps an unchanged choice sent", async () => {
    const board = await modelingBoard("allow-other-send");
    await board.post("/api/answer", { questionId: "Q1", choice: 0 });
    const held = holdSend(session);
    const sending = board.post("/api/submit", {});
    await held.started;
    await board.update({ questions: [{ id: "Q1", allowOther: false }] });
    held.release();
    assert.equal((await sending).status, 200);
    assert.equal((await board.get()).questions[0].unsent, false);
    assert.equal((await board.post("/api/submit", {})).status, 409);
});

test("clear_board resets sending status even when the cancelled send times out", async () => {
    const board = await modelingBoard("clear-sending");
    const status = async () => (await (await fetch(board.origin + "/api/board?" + board.query)).json()).status;
    await board.post("/api/answer", { questionId: "Q1", choice: 0 });
    const held = holdSend(session, "request timed out");
    const sending = board.post("/api/submit", {});
    try {
        await held.started;
        assert.equal((await status()).state, "sending");
        assert.ok((await board.clear()).ok);
        assert.equal((await status()).state, "idle");
    } finally {
        held.release();
    }
    assert.equal((await sending).status, 409);
    assert.equal((await status()).state, "idle");
});

test("clear rejects a concurrent update and hides legacy clearSeq on every view", async () => {
    const dir = await prepareBoardsDir();
    await writeFile(join(dir, "legacy-clear.json"), JSON.stringify({ clearSeq: 12 }));
    const board = await openBoard("legacy-clear");
    const stream = await openSse(new URL(board.opened.url));
    try {
        assert.ok(await stream.readUntil(/event: agent/));
        assert.doesNotMatch(stream.state.text, /clearSeq/);
        assert.ok(!("clearSeq" in await board.get()));
        const response = await fetch(board.origin + "/api/board?" + board.query);
        assert.ok(!("clearSeq" in (await response.json()).board));
        const [clear, update] = await Promise.all([board.clear(), board.update({ title: "lost" })]);
        assert.ok(clear.ok);
        assert.equal(update.ok, false);
        assert.match(update.error, /消去/);
    } finally {
        stream.close();
    }
});

test("overlapping atomic writes use separate temporary files and publish complete JSON", async () => {
    const { writeJsonAtomically } = await import("../extension.mjs");
    const dir = await mkdtemp(join(dataDir, "atomic-"));
    const file = join(dir, "board.json");
    const started = defer();
    const release = defer();
    const sources = [];
    globalThis.__sudoBoardTestFs = {
        async rename(real, src, dest) {
            if (dest === file) {
                sources.push(src);
                if (sources.length === 1) {
                    started.resolve();
                    await release.promise;
                }
            }
            return real(src, dest);
        },
    };
    const first = writeJsonAtomically(file, { title: "first" });
    try {
        await waitFor(started.promise, "first rename");
        await writeJsonAtomically(file, { title: "second" });
        assert.deepEqual(JSON.parse(await readFile(file, "utf8")), { title: "second" });
        assert.notEqual(sources[0], sources[1]);
    } finally {
        release.resolve();
        delete globalThis.__sudoBoardTestFs;
        await Promise.allSettled([first]);
    }
    await first;
    assert.deepEqual(JSON.parse(await readFile(file, "utf8")), { title: "first" });
    assert.deepEqual(await readdir(dir), ["board.json"]);
});

test("rename retries sharing conflicts only, bounds attempts and preserves the previous JSON on failure", async () => {
    const { writeJsonAtomically } = await import("../extension.mjs");
    const dir = await mkdtemp(join(dataDir, "retry-"));
    const file = join(dir, "board.json");
    let attempts = 0;
    let errors = ["EPERM", "EACCES", "EBUSY"];
    globalThis.__sudoBoardTestFs = {
        async rename(real, src, dest) {
            if (dest === file) {
                const code = errors[attempts++];
                if (code) throw Object.assign(new Error(code), { code });
            }
            return real(src, dest);
        },
    };
    try {
        await writeJsonAtomically(file, { saved: true });
        assert.equal(attempts, 4);
        for (const [code, limit] of [["EPERM", 6], ["EIO", 1]]) {
            attempts = 0;
            errors = Array(6).fill(code);
            await assert.rejects(writeJsonAtomically(file, { saved: false }), { code });
            assert.equal(attempts, limit);
            assert.deepEqual(JSON.parse(await readFile(file, "utf8")), { saved: true });
            assert.deepEqual(await readdir(dir), ["board.json"]);
        }
    } finally {
        delete globalThis.__sudoBoardTestFs;
    }
});

test("a partial first project write is cleaned up and retried on the next save", async () => {
    const { saveNow, emptyBoard } = await import("../extension.mjs");
    const dir = await mkdtemp(join(dataDir, "project-"));
    const started = defer();
    const queued = defer();
    const release = defer();
    let noted = false;
    const target = {
        dir, root: projectDir,
        get noted() {
            // While the retry is paused, the other board must also enter the project queue.
            if (writes === 2 && !noted) queued.resolve();
            return noted;
        },
        set noted(value) { noted = value; },
    };
    const project = join(dir, "project.json");
    let writes = 0;
    globalThis.__sudoBoardTestFs = {
        async writeFile(real, file, ...args) {
            if (file.startsWith(project + ".")) {
                if (++writes === 1) {
                    await real(file, "{");
                    throw new Error("partial write");
                }
                started.resolve();
                await release.promise;
            }
            return real(file, ...args);
        },
    };
    try {
        await saveNow(target, emptyBoard("one"));
        assert.deepEqual(await readdir(dir), ["boards"]);
        const saves = [saveNow(target, emptyBoard("one"))];
        try {
            await waitFor(started.promise, "project retry");
            saves.push(saveNow(target, emptyBoard("two")));
            await waitFor(queued.promise, "second board entering project queue");
        } finally {
            release.resolve();
            await Promise.allSettled(saves);
        }
        await Promise.all(saves);
        assert.equal(writes, 2);
        assert.deepEqual(JSON.parse(await readFile(project, "utf8")), { root: projectDir });
    } finally {
        delete globalThis.__sudoBoardTestFs;
    }
});

test("SSE drops failed streams on initial writes, broadcasts, heartbeats and response events", async () => {
    const { serveBoard, emptyBoard, clients, broadcast, keepAlive } = await import("../extension.mjs");
    const board = emptyBoard("stream-errors");
    const id = board.boardId;
    const connect = async (overrides = {}) => {
        const req = Object.assign(new EventEmitter(), { method: "GET" });
        const res = Object.assign(new EventEmitter(), {
            req, writes: [], destroyed: false,
            destroy() { this.destroyed = true; },
            writeHead() {},
            write(payload) { this.writes.push(payload); },
        }, overrides);
        await serveBoard(req, res, { pathname: "/events" }, board);
        return res;
    };
    const fail = () => { throw new Error("disconnected"); };
    try {
        for (const options of [{ destroyed: true }, { writableEnded: true }, { closed: true }, { socket: { destroyed: true } }]) {
            const res = await connect(options);
            assert.equal(res.writes.length, 0);
            assert.equal(res.listenerCount("close"), 0);
            assert.equal(res.destroyed, !!options.destroyed);
            assert.equal(clients.has(id), false);
        }
        for (const options of [{ writeHead: fail }, { write: fail }, { write() { this.writableLength = 5 * 1024 * 1024; } }]) {
            const res = await connect(options);
            assert.ok(res.destroyed);
            assert.equal(clients.has(id), false);
        }
        for (const send of [() => broadcast(id, "test", {}), keepAlive]) {
            const destroyed = await connect();
            const ended = await connect();
            const broken = await connect();
            const stalled = await connect();
            const healthy = await connect();
            destroyed.destroyed = true;
            ended.writableEnded = true;
            broken.write = fail;
            stalled.writableLength = 4 * 1024 * 1024 + 1;
            healthy.req.emit("close");
            send();
            assert.deepEqual([...clients.get(id)], [healthy]);
            assert.equal(destroyed.writes.length, 1);
            assert.equal(ended.writes.length, 1);
            assert.equal(ended.destroyed, false);
            assert.ok(broken.destroyed);
            assert.ok(stalled.destroyed);
            assert.equal(stalled.writes.length, 1);
            assert.equal(healthy.writes.length, 2);
            healthy.emit("error", new Error("late error"));
            assert.equal(clients.has(id), false);
            const next = await connect();
            healthy.emit("close");
            assert.ok(clients.get(id).has(next));
            next.req.emit("error", new Error("aborted"));
            assert.equal(clients.has(id), false);
            (await connect()).emit("close");
            assert.equal(clients.has(id), false);
        }
    } finally {
        clients.delete(id);
    }
});

test("disconnectAllClients skips finished streams and continues after a failed end", async () => {
    const { clients, disconnectAllClients } = await import("../extension.mjs");
    const id = "stream-disconnect";
    const ended = [];
    try {
        clients.set(id, new Set([
            { destroyed: true, end() { ended.push("destroyed"); } },
            { writableEnded: true, end() { ended.push("ended"); } },
            { end() { ended.push("broken"); throw new Error("disconnected"); } },
            { end() { ended.push("healthy"); } },
        ]));
        disconnectAllClients();
        assert.deepEqual(ended, ["broken", "healthy"]);
        assert.equal(clients.size, 0);
    } finally {
        clients.delete(id);
    }
});

test("destroying an HTTP event stream removes it before further board updates", async () => {
    const { clients, keepAlive } = await import("../extension.mjs");
    const id = "stream-socket";
    const board = await openBoard(id);
    const connected = defer();
    const req = request(board.origin + "/events?" + board.query, connected.resolve);
    req.on("error", connected.reject);
    try {
        req.end();
        const response = await waitFor(connected.promise, "SSE response");
        assert.equal(response.statusCode, 200);
        const [stream] = clients.get(id);
        const closed = defer();
        stream.once("close", closed.resolve);
        response.destroy();
        await waitFor(closed.promise, "server response close");
        assert.equal(clients.has(id), false);
        await board.update({ title: "after disconnect" });
        keepAlive();
        assert.equal(clients.has(id), false);
    } finally {
        req.destroy();
        clients.delete(id);
    }
});

test("onClose drains more than eight saves across a same-root reopen", async () => {
    const board = await openBoard("many-saves");
    await board.update({ title: "pass0" });
    let pass = 0;
    let reopening;
    globalThis.__sudoBoardTestFs = {
        async rename(real, src, dest) {
            if (dest.endsWith("many-saves.json") && pass < 8) {
                if (!pass) reopening = openBoard("many-saves");
                await board.update({ title: "pass" + ++pass });
            }
            return real(src, dest);
        },
    };
    try {
        await waitFor(canvas.onClose(), "last save");
        await reopening;
        assert.equal(pass, 8);
        assert.equal(JSON.parse(await readFile(join(await boardsDir(), "many-saves.json"), "utf8")).title, "pass8");
    } finally {
        delete globalThis.__sudoBoardTestFs;
    }
});

test("onClose bounds continuous edits and saves the last edit accepted at the limit", async () => {
    const board = await openBoard("continuous");
    await board.update({ title: "pass0" });
    let pass = 0;
    const warnings = [];
    const log = session.log;
    session.log = (message, { level }) => {
        if (level === "warning" && message.includes("onClose")) warnings.push(pass);
    };
    globalThis.__sudoBoardTestFs = {
        async rename(real, src, dest) {
            // Keep editing even during the final write. Stop a broken loop for cleanup.
            if (dest.endsWith("continuous.json") && pass < 64) await board.update({ title: "pass" + ++pass });
            return real(src, dest);
        },
    };
    try {
        await waitFor(canvas.onClose(), "bounded close");
        assert.deepEqual(warnings, [32]);
        assert.equal(pass, 33);
        const saved = JSON.parse(await readFile(join(await boardsDir(), "continuous.json"), "utf8"));
        assert.equal(saved.title, "pass32");
    } finally {
        session.log = log;
        delete globalThis.__sudoBoardTestFs;
        await canvas.onClose();
    }
});

test("falls back to a plain prompt when the SDK rejects send options, but never sends twice after a timeout", async () => {
    const board = await modelingBoard("fallback");
    session.rejectOptions = true;
    await board.post("/api/assumption", { id: "A1", status: "confirmed" });
    assert.equal((await board.post("/api/submit", {})).status, 200);
    assert.deepEqual(Object.keys(session.sent.at(-1)), ["prompt"]);
    session.rejectOptions = false;

    await board.post("/api/assumption", { id: "A3", status: "confirmed" });
    const callsBefore = session.calls;
    session.failWith = "request timed out";
    const failed = await board.post("/api/submit", {});
    session.failWith = null;
    assert.equal(failed.status, 409);
    assert.equal(session.calls, callsBefore + 1, "the first attempt may have arrived, so there is no second one");
    assert.deepEqual((await board.get()).pendingUserInput.assumptions.map((a) => a.id), ["A3"], "what could not be sent is still unsent");
});

test("rewording an assumption or a question drops what the person said about the old wording", async () => {
    const board = await modelingBoard("reword");
    await board.post("/api/assumption", { id: "A1", status: "confirmed" });
    await board.post("/api/answer", { questionId: "Q1", choice: 0 });
    await board.post("/api/answer", { questionId: "Q2", choice: 1 });
    await board.post("/api/submit", {});

    const result = await board.update({
        assumptions: [{ id: "A1", text: "社員はチャットから申請する" }],
        questions: [{ id: "Q1", text: "総務担当者はどこから承認しますか？" }, { id: "Q2", options: ["メール", "社内チャット"] }],
    });
    assert.equal(result.warnings.length, 4, JSON.stringify(result.warnings));
    assert.match(result.warnings[0], /^仮定 "A1" の文面が変わったので、付いていた判定（合っている）を外し、仮説に戻しました。/);
    assert.match(result.warnings[1], /^質問 "Q1" の文面か選択肢が変わったので、付いていた回答を外しました。/);
    assert.match(result.warnings[3], /^質問（Q1、Q2）をボードに出しましたが/);
    const state = await board.get();
    const a1 = state.assumptions.find((a) => a.id === "A1");
    assert.deepEqual([a1.text, a1.status, a1.statusBy], ["社員はチャットから申請する", "hypothesis", "agent"]);
    assert.deepEqual(state.questions.map((q) => q.answer), [null, null]);
    assert.deepEqual(state.pendingUserInput, { answers: [], assumptions: [], diagrams: [] });

    // Sending the same wording again changes nothing.
    await board.post("/api/assumption", { id: "A1", status: "rejected", comment: "画面から" });
    const same = await board.update({ assumptions: [{ id: "A1", text: "社員はチャットから申請する", note: "違う場合は範囲が変わる" }] });
    assert.deepEqual(same.warnings, []);
    assert.equal((await board.get()).assumptions.find((a) => a.id === "A1").status, "rejected");
});

test("a choice that only says その他 is dropped, since the board always has a free-text field", async () => {
    const board = await openBoard("other-choice");
    const result = await board.update({
        questions: [
            { id: "Q1", text: "どこから申請しますか？", options: ["画面", "その他（自由記述）", "チャット"], recommended: 2 },
            { id: "Q2", text: "どちらに近いですか？", options: ["案 A", "案 B", "どちらでもない"], recommended: 2 },
            { id: "Q3", text: "対象の備品は？", options: ["PC だけ", "その他の備品も含める", "上記以外:"] },
            { id: "Q4", text: "JIRA ID は？", options: ["ABC-1", "その他"], allowOther: false },
        ],
    });
    const state = await board.get();
    const q = Object.fromEntries(state.questions.map((entry) => [entry.id, entry]));
    assert.deepEqual([q.Q1.options, q.Q1.recommended], [["画面", "チャット"], 1], "the recommendation moves with its choice");
    assert.deepEqual([q.Q2.options, q.Q2.recommended], [["案 A", "案 B"], null], "a recommended その他 is no recommendation");
    assert.deepEqual(q.Q3.options, ["PC だけ", "その他の備品も含める"], "a choice with content of its own stays");
    assert.deepEqual(q.Q4.options, ["ABC-1", "その他"], "without a free-text field, その他 is the only way to say it");
    assert.equal(result.warnings.filter((w) => /の選択肢から「/.test(w)).length, 3, JSON.stringify(result.warnings));

    // Realistic wordings: only those that just mean "something else" go.
    const choices = {
        "その他・自由記述": true, "それ以外（自由記述）": true, "上記のいずれでもない": true, "どれにも当てはまらない": true, "Others": true, "その他…": true, "その他 ※具体的に": true, "その他の回答": true,
        "該当なし": false, "当てはまらない": false, "その他の備品も含める": false, "他部署の承認も要る": false, "上記以外は手作業で行う": false,
    };
    for (const [option, other] of Object.entries(choices)) {
        await board.update({ questions: [{ id: "T", text: `表: ${option}`, options: ["A", option] }] });
        assert.deepEqual((await board.get()).questions.find((entry) => entry.id === "T").options, other ? ["A"] : ["A", option], option);
    }

    // An empty choice is skipped and the recommendation follows its choice past it.
    await board.update({ questions: [{ id: "Q5", text: "どれにしますか？", options: ["", "A", "その他", "B"], recommended: 3 }] });
    const q5 = (await board.get()).questions.find((entry) => entry.id === "Q5");
    assert.deepEqual([q5.options, q5.recommended], [["A", "B"], 1]);

    // Turning the free-text field on later drops the その他 that was kept without it.
    const flipped = await board.update({ questions: [{ id: "Q4", allowOther: true }] });
    assert.deepEqual((await board.get()).questions.find((entry) => entry.id === "Q4").options, ["ABC-1"]);
    assert.ok(flipped.warnings.some((w) => /^質問 "Q4" の選択肢から「その他」を外しました/.test(w)));
    // Resending the same list warns no more.
    const again = await board.update({ questions: [{ id: "Q1", options: ["画面", "その他（自由記述）", "チャット"] }] });
    assert.deepEqual(again.warnings.filter((w) => /の選択肢から「/.test(w)), []);

    // Sending the same list again is no new question, so a given answer stays.
    await board.post("/api/answer", { questionId: "Q1", choice: 1, other: "" });
    await board.update({ questions: [{ id: "Q1", options: ["画面", "その他（自由記述）", "チャット"] }] });
    assert.equal((await board.get()).questions.find((entry) => entry.id === "Q1").answer.choice, 1);
});

test("a question asked anew under an id that was closed is shown again, not filed as answered", async () => {
    const board = await openBoard("reused-id");
    await board.update({ questions: [{ id: "Q1", text: "どこから申請しますか？", options: ["画面", "チャット"] }] });
    await board.post("/api/answer", { questionId: "Q1", choice: 0 });
    await board.post("/api/submit", {});
    await board.update({ questions: [{ id: "Q1", closed: true }] });
    assert.equal((await board.get()).questions[0].closed, true);

    const result = await board.update({ questions: [{ id: "Q1", text: "誰が承認しますか？", options: ["総務", "上長"] }] });
    const q1 = (await board.get()).questions[0];
    assert.deepEqual([q1.closed, q1.answer, q1.notice], [false, null, ""], "the old answer was taken in; nothing to tell the person");
    assert.ok(result.warnings.some((w) => /^質問（Q1）をボードに出しましたが/.test(w)));
    assert.ok(!result.warnings.some((w) => /付いていた回答を外しました/.test(w)));
    // The same wording again is no new question: a closed question stays closed.
    const createdClosed = await board.update({ questions: [{ id: "Q2", text: "何段階？", closed: true }] });
    assert.deepEqual(createdClosed.warnings, []);
    const same = await board.update({ questions: [{ id: "Q2", text: "何段階？" }] });
    assert.equal((await board.get()).questions.find((q) => q.id === "Q2").closed, true);
    assert.deepEqual(same.warnings, [], "a question created closed, or sent again unchanged, is no question asked");
    // Closing in the same breath is the agent's to say.
    await board.update({ questions: [{ id: "Q1", text: "承認は何段階ですか？", closed: true }] });
    assert.equal((await board.get()).questions[0].closed, true);
});

test("a draft with nothing to judge on it: the agent is told, and the person can check the drawing as a whole", async () => {
    const board = await openBoard("bare");
    const drawn = await board.update({
        diagrams: [
            { id: "S", kind: "S", title: "範囲", mermaid: "flowchart TB\n  a --> b" },
            { id: "S-asis", kind: "S", title: "現状", asIs: true, mermaid: "flowchart TB\n  a" },
            { id: "U", kind: "U", title: "操作", mermaid: "flowchart TB\n  u" },
        ],
        assumptions: [{ id: "A1", ref: "U", text: "社員だけが申請する" }],
    });
    const bare = drawn.warnings.filter((w) => /人が判定できる仮定も質問も付いていません/.test(w));
    assert.equal(bare.length, 1, "only the new draft with nothing on it; not a reading of the code, not U");
    assert.match(bare[0], /^図 "S" には/);

    // A draft with nothing on it is unconfirmed until checked; a reading of the code is not.
    assert.deepEqual([drawn.counts.drafts, drawn.counts.open], [1, 2]);

    const s = (await board.get()).diagrams.find((d) => d.id === "S");
    // Checking and unchecking before any send leaves nothing to send.
    await board.post("/api/diagram-check", { id: "S", ok: true, rev: s.rev });
    await board.post("/api/diagram-check", { id: "S", ok: false });
    assert.deepEqual((await board.get()).pendingUserInput.diagrams, []);
    assert.equal((await board.post("/api/diagram-check", { id: "S", ok: true, rev: s.rev + 1 })).status, 409, "a check of a drawing since redrawn");
    assert.equal((await board.post("/api/diagram-check", { id: "S", ok: true })).status, 409, "a check names the drawing it is of");
    assert.equal((await board.post("/api/diagram-check", { id: "nope", ok: true })).status, 404);
    assert.equal((await board.post("/api/diagram-check", { id: "S", ok: true, rev: s.rev })).status, 200);
    let state = await board.get();
    assert.deepEqual(state.pendingUserInput.diagrams, [{ id: "S", title: "範囲", ok: true }]);
    assert.deepEqual([state.counts.drafts, state.counts.open], [0, 1]);

    const res = await board.post("/api/submit", {});
    assert.deepEqual(await res.json(), { ok: true, sent: 1 });
    const { prompt } = session.sent.at(-1);
    assert.ok(prompt.includes("## 図の確認（仮定も質問も付いていない図）\n- [S] 範囲 → この図で合っている"));
    assert.ok(prompt.includes("「この図で合っている」とされた図は"));
    assert.deepEqual((await board.get()).pendingUserInput.diagrams, []);

    // Redrawing a drawing whose check the agent has: the check goes, and the agent is told.
    const redraw = await board.update({ diagrams: [{ id: "S", kind: "S", mermaid: "flowchart TB\n  a --> c" }] });
    assert.ok(redraw.warnings.some((w) => /^図 "S" は、人が「この図で合っている」と確かめていましたが、描き直したので/.test(w)));
    state = await board.get();
    const redrawn = state.diagrams.find((d) => d.id === "S");
    assert.deepEqual([redrawn.okRev, redrawn.unsent, state.pendingUserInput.diagrams], [null, false, []]);

    // Taking a check back is sent too, and stays to send even once the agent hangs an
    // assumption on the drawing.
    await board.post("/api/diagram-check", { id: "S", ok: true, rev: redrawn.rev });
    await board.post("/api/submit", {});
    await board.post("/api/diagram-check", { id: "S", ok: false });
    await board.update({ assumptions: [{ id: "A2", ref: "S", text: "総務が承認する" }] });
    assert.deepEqual((await board.get()).pendingUserInput.diagrams, [{ id: "S", title: "範囲", ok: false }]);

    // A drawing with only settled things on it, redrawn, has something on it: no note about that.
    await board.post("/api/assumption", { id: "A1", status: "confirmed" });
    const settledRedraw = await board.update({ diagrams: [{ id: "U", kind: "U", mermaid: "flowchart TB\n  u2" }] });
    assert.ok(!settledRedraw.warnings.some((w) => /人が判定できる仮定も質問も付いていません/.test(w)));
});

test("a verdict the agent sets is marked as the agent's; one it names counts as received", async () => {
    const board = await modelingBoard("agent-verdict");
    // Told in chat: the agent sets it, and the board shows where it came from.
    await board.update({ assumptions: [{ id: "A2", status: "confirmed", rev: (await board.get()).assumptions[1].rev }] });
    let state = await board.get();
    assert.equal(state.assumptions.find((a) => a.id === "A2").statusBy, "agent");
    assert.deepEqual(state.pendingUserInput.assumptions, []);

    // Clicked on the board but passed on through chat: naming the same verdict, or closing
    // the question, says the agent has it, so it no longer waits to be sent.
    await board.post("/api/assumption", { id: "A3", status: "rejected", comment: "60 日" });
    await board.post("/api/answer", { questionId: "Q1", choice: 1 });
    assert.equal((await board.get()).pendingUserInput.assumptions.length + (await board.get()).pendingUserInput.answers.length, 2);
    // Closing a question whose answer the agent never saw shows the answer first.
    let result = await board.update({ assumptions: [{ id: "A3", status: "rejected" }], questions: [{ id: "Q1", closed: true }] });
    assert.equal(result.warnings.length, 1, JSON.stringify(result.warnings));
    assert.match(result.warnings[0], /^質問 "Q1" には、ユーザーがボードで答えた、まだ送られていない回答（「チャット」）があります。質問は閉じていません。/);
    state = await board.get();
    assert.equal(state.questions.find((q) => q.id === "Q1").closed, false);
    assert.deepEqual(state.pendingUserInput.answers.map((a) => a.id), ["Q1"]);
    result = await board.update({ questions: [{ id: "Q1", closed: true }] });
    assert.deepEqual(result.warnings, []);
    state = await board.get();
    assert.deepEqual(state.pendingUserInput, { answers: [], assumptions: [], diagrams: [] });
    const a3 = state.assumptions.find((a) => a.id === "A3");
    assert.deepEqual([a3.status, a3.statusBy, a3.comment], ["rejected", "user", "60 日"]);

    // A different verdict cannot overwrite one the person has not sent yet.
    await board.post("/api/assumption", { id: "A1", status: "rejected", comment: "チャットからも申請する" });
    result = await board.update({ assumptions: [{ id: "A1", status: "confirmed" }] });
    assert.match(result.warnings[0], /^仮定 "A1" には、ユーザーがボードで付けた、まだ送られていない判定（違う: 「チャットからも申請する」）があります。status は変えていません。/);
    const a1 = (await board.get()).assumptions.find((a) => a.id === "A1");
    assert.deepEqual([a1.status, a1.statusBy, a1.unsent], ["rejected", "user", true]);
});

test("a person is told on the board when rewording dropped what they said", async () => {
    const board = await modelingBoard("notice");
    await board.post("/api/assumption", { id: "A1", status: "confirmed" });
    await board.post("/api/answer", { questionId: "Q1", choice: 0 });
    await board.post("/api/submit", {});
    await board.update({ assumptions: [{ id: "A1", text: "社員はチャットから申請する" }], questions: [{ id: "Q1", options: ["画面", "メール"] }] });
    let state = await board.get();
    assert.equal(state.assumptions.find((a) => a.id === "A1").notice, "文面が変わったので、前の判定（合っている）を外しました。");
    assert.equal(state.questions.find((q) => q.id === "Q1").notice, "質問が変わったので、前の回答を外しました。");
    await board.post("/api/answer", { questionId: "Q1", choice: 1 });
    state = await board.get();
    assert.equal(state.questions.find((q) => q.id === "Q1").notice, "");
});

test("the panel reports how well a drawing fits, and a too-wide one draws a warning", async () => {
    const board = await openBoard("fit");
    // Render results are only waited for while a panel is connected.
    const events = await openSse(new URL(board.opened.url));
    assert.equal(events.status, 200);
    // An assumption on W keeps the "nothing to judge" note out of these warnings.
    await board.update({ diagrams: [{ id: "W", kind: "S", mermaid: "flowchart TB\n  a" }], assumptions: [{ id: "A1", ref: "W", text: "社員だけが使う" }] });
    const send = async (mermaid, report) => {
        const pending = board.update({ diagrams: [{ id: "W", kind: "S", mermaid }] });
        await events.readUntil({ test: (text) => text.includes(JSON.stringify(mermaid)) });
        const rev = (await board.get()).diagrams.find((d) => d.id === "W" && d.mermaid === mermaid).rev;
        await board.post("/api/render-result", { id: "W", rev, ...report });
        return { rev, result: await pending };
    };
    try {
        const wide = await send("flowchart LR\n  a --> b --> c --> d --> e", { ok: true, fit: 0.4512 });
        assert.deepEqual(wide.result.render, [{ id: "W", ok: true, error: null, fit: 0.45 }]);
        assert.equal(wide.result.warnings.length, 1);
        assert.match(wide.result.warnings[0], /^図 "W" は横に広く、いまのパネルの幅では 45% に縮めないと全体が入りません。/);

        const narrow = await send("flowchart TB\n  a --> b --> c --> d --> e", { ok: true, fit: 0.93 });
        assert.deepEqual(narrow.result.render, [{ id: "W", ok: true, error: null, fit: 0.93 }]);
        assert.deepEqual(narrow.result.warnings, []);

        // Drawn on a tab that is not showing: fine, but not measured.
        const unseen = await send("flowchart TB\n  a --> b --> c", { ok: true });
        assert.deepEqual(unseen.result.render, [{ id: "W", ok: true, error: null, fit: null }]);

        // A value that is not a ratio is dropped, not trusted.
        for (const fit of [0, -0.2, 1.4, "0.5", null]) {
            await board.post("/api/render-result", { id: "W", rev: unseen.rev, ok: true, fit });
            assert.equal((await board.get()).diagrams.find((d) => d.id === "W").render.fit, null, `fit ${fit}`);
        }
        // A drawing that failed has no fit, whatever the panel says.
        const failed = await send("flowchart TB\n  a[未閉じ --> b", { ok: false, error: "Parse error", fit: 0.3 });
        assert.deepEqual(failed.result.render, [{ id: "W", ok: false, error: "Parse error", fit: null }]);
        assert.deepEqual(failed.result.warnings, []);

        // With a panel open, a new question draws no warning that nobody sees it.
        const asked = await board.update({ questions: [{ id: "Q1", ref: "W", text: "どこから申請しますか？", options: ["画面", "チャット"] }] });
        assert.deepEqual(asked.warnings, []);
    } finally {
        events.close();
    }
});

// ---------- Handoff spec ----------

const SPEC = ["# 備品貸出管理: 引き渡し仕様", "", "- 状態: 下書き", "- 版: 1（2026-11-30）", "- 承認: （未承認）", "- JIRA: ABC-123", "", "## 5. ルールと制約", "", "- R1 [confirmed K1] 備品は 1 台ずつ管理する。", "- 状態: 貸出可 / 貸出中"].join("\n");
const SPEC_PATH = ".github/specs/ABC-123/spec.md";
const stampedLines = (text) => text.split("\n").filter((line) => /^- (状態|承認): /.test(line)).slice(0, 2);

for (const [kind, content] of [["deleted", null], ["empty", " \n"], ["oversized", "a".repeat(80001)], ["too many bytes", "a".repeat(320001)]]) {
    test(`a confirmed spec loses sync when its file is ${kind}`, async () => {
        const board = await openBoard("sync-" + kind.replaceAll(" ", "-"));
        const path = "sync.md";
        await writeProjectFile(path, SPEC);
        await board.update({ spec: { path } });
        await board.update({ spec: { status: "confirmed", rev: 1 } });
        const confirmed = (await board.get()).spec;
        assert.equal(confirmed.status, "confirmed");
        await writeProjectFile(path, confirmed.text);
        assert.equal((await board.update({ spec: { path } })).spec.inSync, true);

        if (content === null) await rm(join(projectDir, path));
        else await writeProjectFile(path, content);
        assert.equal((await board.update({ spec: { path } })).spec.inSync, false);
        const saved = (await board.get()).spec;
        assert.deepEqual([saved.text, saved.inSync, saved.syncedRev], [confirmed.text, false, null]);
        await writeProjectFile(path, confirmed.text);
        assert.equal((await board.update({ spec: { path } })).spec.inSync, true);
    });

    test(`仕様ファイルが ${kind} でも確定を解除できる`, async () => {
        const board = await openBoard("draft-" + kind.replaceAll(" ", "-"));
        const path = "draft.md";
        await writeProjectFile(path, SPEC);
        await board.update({ spec: { path } });
        const { spec } = await board.update({ spec: { status: "confirmed", rev: 1 } });
        if (content === null) await rm(join(projectDir, path));
        else await writeProjectFile(path, content);
        const result = await board.update({ spec: { status: "draft" } });
        assert.ok(result.warnings.length);
        const draft = (await board.get()).spec;
        assert.deepEqual([draft.status, draft.rev, draft.syncedRev, draft.text], ["draft", spec.rev + 1, null, SPEC]);
    });
}

test("別パスや長すぎる本文の拒否で現在の仕様の同期を失わない", async () => {
    const board = await openBoard("spec-other");
    const path = "current.md";
    await writeProjectFile(path, SPEC);
    await board.update({ spec: { path } });
    await board.update({ spec: { status: "confirmed", rev: 1 } });
    await writeProjectFile(path, (await board.get()).spec.text);
    assert.equal((await board.update({ spec: { path } })).spec.inSync, true);
    const saved = (await board.get()).spec;
    await writeProjectFile("blank.md", " ");
    await writeProjectFile("large.md", "a".repeat(320001));
    for (const spec of [{ path: "missing-other.md" }, { path: "blank.md" }, { path: "large.md" }, { text: "a".repeat(80001) }]) {
        assert.ok((await board.update({ spec })).warnings.length);
        assert.deepEqual((await board.get()).spec, saved);
    }
});

test("spec.text の保存先がディレクトリならボードで確定できない", async () => {
    const board = await openBoard("spec-directory");
    const path = "directory.md";
    await mkdir(join(projectDir, path));
    const { spec } = await board.update({ spec: { text: SPEC, path } });
    assert.equal((await board.post("/api/approve-spec", { rev: spec.rev })).status, 409);
    assert.equal((await board.get()).spec.status, "draft");
});

test("確定の送信中に再読込できなければ送信失敗後も同期は戻らない", async () => {
    const board = await openBoard("spec-rollback-sync");
    const path = "rollback.md";
    await writeProjectFile(path, SPEC);
    const { spec } = await board.update({ spec: { path } });
    assert.equal(spec.inSync, true);
    const held = holdSend(session, "network error");
    const approving = board.post("/api/approve-spec", { rev: spec.rev });
    await held.started;
    try {
        await rm(join(projectDir, path));
        assert.ok((await board.update({ spec: { path } })).warnings.length);
    } finally {
        held.release();
    }
    assert.equal((await approving).status, 409);
    const draft = (await board.get()).spec;
    assert.deepEqual([draft.status, draft.rev, draft.inSync, draft.syncedRev], ["draft", spec.rev, false, null]);
});

test("clear_board 後に同じ仕様を出しても旧 rev では確定できない", async () => {
    const board = await openBoard("spec-clear");
    const { spec } = await board.update({ spec: { text: SPEC } });
    await board.clear();
    const next = await board.update({ spec: { text: SPEC } });
    assert.ok(next.spec.rev > spec.rev);
    assert.equal((await board.post("/api/approve-spec", { rev: spec.rev })).status, 409);
});

for (const [kind, text] of [
    ["missing", "# 仕様\n\n## ルール\n本文"],
    ["duplicate", "- 承認: （未承認）\n" + SPEC],
    ["status twice", "- 状態: 下書き\n" + SPEC],
    ["headers alone", SPEC.split("## ")[0]],
]) {
    test(`invalid spec headers block both approvals: ${kind}`, async () => {
        const board = await openBoard("invalid-" + kind.replaceAll(" ", "-"));
        const path = "invalid.md";
        await writeProjectFile(path, text);
        const { spec } = await board.update({ spec: { path } });
        const result = await board.update({ spec: { status: "confirmed", rev: spec.rev } });
        assert.equal(result.spec.status, "draft");
        assert.ok(result.warnings.length);
        assert.equal((await board.post("/api/approve-spec", { rev: spec.rev })).status, 409);
    });
}

test("a spec that exceeds the limit after stamping cannot be approved", async () => {
    const board = await openBoard("spec-stamp-limit");
    const { spec } = await board.update({ spec: { text: SPEC.padEnd(80000, "a") } });
    const result = await board.update({ spec: { status: "confirmed", rev: spec.rev } });
    assert.equal(result.spec.status, "draft");
    assert.match(result.warnings[0], /長すぎます/);
    assert.equal((await board.post("/api/approve-spec", { rev: spec.rev })).status, 409);
});

test("a legacy invalid confirmation loses sync and its revision is not reused", async () => {
    const dir = await prepareBoardsDir();
    const spec = { text: "本文だけ", status: "confirmed", rev: 7, syncedRev: 7 };
    await writeFile(join(dir, "legacy-spec.json"), JSON.stringify({ spec }), "utf8");
    const board = await openBoard("legacy-spec");
    const restored = (await board.get()).spec;
    assert.deepEqual([restored.status, restored.inSync], ["draft", false]);
    await board.update({ spec: null });
    assert.equal((await board.update({ spec: { text: SPEC } })).spec.rev, 8);
});

test("an empty spec file cannot be approved even on retry", async () => {
    const board = await openBoard("empty-retry");
    const path = "empty.md";
    await writeProjectFile(path, SPEC);
    await board.update({ spec: { path } });
    await writeProjectFile(path, "");
    for (let i = 0; i < 2; i++) {
        const { rev } = (await board.get()).spec;
        assert.equal((await board.post("/api/approve-spec", { rev })).status, 409);
    }
    const { spec } = await board.get();
    assert.deepEqual([spec.status, spec.text, spec.inSync], ["draft", SPEC, false]);
});

test("withdrawing a spec retires its approval revision", async () => {
    const board = await openBoard("spec-retire");
    const { spec } = await board.update({ spec: { text: SPEC } });
    await board.update({ spec: null });
    await board.update({ spec: { text: SPEC + "変更" } });
    assert.equal((await board.post("/api/approve-spec", { rev: spec.rev })).status, 409);
    const result = await board.update({ spec: { status: "confirmed", rev: spec.rev } });
    assert.equal(result.spec.status, "draft");
    assert.ok(result.spec.rev > spec.rev);
});

test("moving identical spec text retires its approval revision", async () => {
    const board = await openBoard("spec-move");
    await writeProjectFile("first.md", SPEC);
    await writeProjectFile("second.md", SPEC);
    const { spec } = await board.update({ spec: { path: "first.md" } });
    const result = await board.update({ spec: { path: "second.md", status: "confirmed", rev: spec.rev } });
    assert.equal(result.spec.status, "draft");
    assert.equal((await board.post("/api/approve-spec", { rev: spec.rev })).status, 409);
});


test("the board reads the spec from its file, and shows that file", async () => {
    const board = await openBoard("spec-file", "備品貸出管理");
    // A file as an editor on Windows might save it: BOM, CRLF, trailing newline.
    await writeProjectFile(SPEC_PATH, `﻿${SPEC.replace(/\n/g, "\r\n")}\r\n`);
    let result = await board.update({ stage: { current: "handoff", note: "仕様の下書き" }, spec: { path: SPEC_PATH } });
    assert.deepEqual(result.warnings, []);
    assert.deepEqual(result.spec, { status: "draft", rev: 1, path: SPEC_PATH, source: "file", inSync: true });
    let state = await board.get();
    assert.equal(state.spec.text, SPEC, "the text is the file's, with line endings normalized");
    assert.equal(state.stage.current, "handoff");
    assert.equal(state.counts.spec, "draft");

    // The path must stay inside the repository and name a Markdown file.
    for (const bad of ["../outside/spec.md", "/etc/spec.md", ".github/specs/ABC-123/spec.txt", ".github/specs/A B/spec.md", ".github/specs/x\ny/spec.md", ".github/./spec.md"]) {
        result = await board.update({ spec: { path: bad } });
        assert.equal(result.warnings.length, 1, `rejects ${JSON.stringify(bad)}: ${result.warnings}`);
        assert.equal(result.spec.path, SPEC_PATH);
    }
    // A file that is not there is reported, and the board keeps showing the one it has.
    result = await board.update({ spec: { path: ".github/specs/NOPE-1/spec.md" } });
    assert.equal(result.warnings.length, 1);
    assert.match(result.warnings[0], /^仕様のファイルを読めませんでした（.*NOPE-1.*見つかりません）。/);
    assert.deepEqual([result.spec.path, result.spec.rev], [SPEC_PATH, 1]);

    // The agent edits the file and says so: the board reads it again, as a new draft.
    await writeProjectFile(SPEC_PATH, SPEC.replace("1 台ずつ管理する", "1 台ずつ、管理番号で管理する"));
    result = await board.update({ spec: { path: SPEC_PATH } });
    assert.deepEqual([result.spec.status, result.spec.rev, result.spec.inSync], ["draft", 2, true]);
    assert.ok((await board.get()).spec.text.includes("管理番号で管理する"));
    // Reading an unchanged file changes nothing.
    result = await board.update({ spec: { path: SPEC_PATH } });
    assert.deepEqual([result.spec.rev, result.warnings.length], [2, 0]);

    // A NO-JIRA spec lives under its own name.
    await writeProjectFile(".github/specs/NO-JIRA/equipment-lending.spec.md", SPEC.replace("- JIRA: ABC-123", "- JIRA: NO-JIRA"));
    result = await board.update({ spec: { path: ".github/specs/NO-JIRA/equipment-lending.spec.md" } });
    assert.deepEqual([result.spec.path, result.spec.inSync], [".github/specs/NO-JIRA/equipment-lending.spec.md", true]);

    // Without the two header lines the board cannot say "確定" in the text, and says so.
    await writeProjectFile(".github/specs/ABC-9/spec.md", "# 仕様\n\n## 5. ルールと制約\n- R1 [confirmed K1] 1 台ずつ管理する。");
    result = await board.update({ spec: { path: ".github/specs/ABC-9/spec.md" } });
    assert.equal(result.warnings.length, 1);
    assert.match(result.warnings[0], /「- 状態: 下書き」と「- 承認: （未承認）」の行がありません/);

    result = await board.update({ spec: { text: "あ".repeat(80001) } });
    assert.equal(result.warnings.length, 1);
    assert.ok(!(await board.get()).spec.text.startsWith("ああ"), "an oversized spec is not stored");

    // Clearing removes the spec.
    await board.update({ spec: null });
    state = await board.get();
    assert.equal(state.spec, null);
    assert.equal((await board.post("/api/approve-spec", { rev: 1 })).status, 404);
});

test("a spec path that links outside the repository is not read", async (t) => {
    const board = await openBoard("spec-link");
    const outside = await mkdtemp(join(tmpdir(), "sudo-board-outside-"));
    try {
        await writeFile(join(outside, "secret.md"), "SECRET=abc123", "utf8");
        await mkdir(join(projectDir, "docs"), { recursive: true });
        try {
            await symlink(join(outside, "secret.md"), join(projectDir, "docs", "leak.md"));
        } catch (error) {
            if (process.platform === "win32" && error?.code === "EPERM") {
                t.skip("Windows does not allow creating symlinks in this environment (EPERM)");
                return;
            }
            throw error;
        }
        const result = await board.update({ spec: { path: "docs/leak.md" } });
        assert.match(result.warnings.join("\n"), /リポジトリの外を指すリンクです/);
        assert.equal((await board.get()).spec, null);
        const { spec } = await board.update({ spec: { text: SPEC, path: "docs/leak.md" } });
        assert.equal((await board.post("/api/approve-spec", { rev: spec.rev })).status, 409);
    } finally {
        await rm(outside, { recursive: true, force: true });
    }
});

test("where the board cannot read the file, text can be sent, and the board says it is unchecked", async () => {
    const board = await openBoard("spec-text");
    const result = await board.update({ spec: { text: SPEC.replace(/\n/g, "\r\n"), path: ".github/specs/ABC-777/spec.md" } });
    assert.deepEqual(result.warnings, []);
    assert.deepEqual(result.spec, { status: "draft", rev: 1, path: ".github/specs/ABC-777/spec.md", source: "text", inSync: false });
    assert.equal((await board.get()).spec.text, SPEC);

    assert.equal((await board.post("/api/approve-spec", { rev: result.spec.rev })).status, 200);
    const { prompt } = session.sent.at(-1);
    assert.match(prompt, /spec.status が confirmed でなければ.*止まる.*source: "text".*照合できないことをユーザーに伝え.*2 行と残りの本文.*spec.text と見比べ.*すべて一致すれば進む/);
    const { spec } = await board.update({ spec: { path: result.spec.path } });
    assert.deepEqual([spec.status, spec.source, spec.inSync], ["confirmed", "text", false]);
});

test("new wording is never confirmed in the same breath; a chat confirmation names the version read", async () => {
    const board = await openBoard("spec-chat", "備品貸出管理");
    const path = ".github/specs/ABC-200/spec.md";
    await writeProjectFile(path, SPEC);
    await board.update({ spec: { path } });

    // Text and "confirmed" together: the text is taken, the confirmation is not.
    let result = await board.update({ spec: { text: SPEC.replace("1 台ずつ", "1 台または 1 セットずつ"), status: "confirmed" } });
    assert.deepEqual([result.spec.status, result.spec.rev], ["draft", 2]);
    assert.ok(result.warnings.some((w) => w.startsWith("本文が変わったので、確定にはしていません。")), JSON.stringify(result.warnings));
    await board.update({ spec: { path } });
    assert.deepEqual([(await board.get()).spec.rev, (await board.get()).spec.text], [3, SPEC]);

    // "confirmed" without the version, or with an old one, is refused.
    for (const rev of [undefined, 2]) {
        result = await board.update({ spec: { status: "confirmed", rev } });
        assert.equal(result.spec.status, "draft");
        assert.match(result.warnings.at(-1), /^確定にはしていません。人が読んだ版を spec\.rev で指定してください（いまの rev は 3）。/);
    }
    result = await board.update({ spec: { status: "final" } });
    assert.match(result.warnings.at(-1), /^spec\.status は draft \/ confirmed のいずれかです。/);

    // A file that has gone missing cannot be confirmed, in chat or on the board.
    await rm(join(projectDir, ...path.split("/")));
    result = await board.update({ spec: { status: "confirmed", rev: 3 } });
    assert.equal(result.spec.status, "draft");
    assert.ok(result.warnings.some((w) => w.startsWith("仕様のファイルを読めないので、確定にはしていません。")), JSON.stringify(result.warnings));
    const gone = await board.post("/api/approve-spec", { rev: 3 });
    assert.equal(gone.status, 409);
    assert.match((await gone.json()).message, /^仕様のファイル（\.github\/specs\/ABC-200\/spec\.md）を読めませんでした（見つかりません）。/);
    await writeProjectFile(path, SPEC);

    // The person said "確定" in chat about version 3.
    result = await board.update({ spec: { status: "confirmed", rev: 3 } });
    assert.deepEqual([result.spec.status, result.spec.rev, result.spec.inSync], ["confirmed", 4, false]);
    assert.equal(result.spec.headerLines[0], "- 状態: 確定");
    assert.match(result.spec.headerLines[1], /^- 承認: チャットで確定（\d{4}-\d{2}-\d{2}）$/);
    let state = await board.get();
    assert.equal(state.spec.approvedBy, "chat");
    assert.deepEqual(stampedLines(state.spec.text), result.spec.headerLines);
    assert.ok(state.spec.text.endsWith("- 状態: 貸出可 / 貸出中"), "lines below the first section heading are never touched");

    // The agent writes the same two lines into the file; the board reads it and they agree.
    await writeProjectFile(path, state.spec.text);
    result = await board.update({ spec: { path } });
    assert.deepEqual(result.warnings, []);
    assert.deepEqual([result.spec.status, result.spec.rev, result.spec.inSync], ["confirmed", 4, true]);

    // If the file says anything else, the confirmation does not stand.
    await writeProjectFile(path, state.spec.text.replace("1 台ずつ管理する", "種別ごとに管理する"));
    result = await board.update({ spec: { path } });
    assert.deepEqual([result.spec.status, result.spec.rev], ["draft", 5]);
    assert.match(result.warnings[0], /^仕様のファイルの本文が、確定した本文と違っていました。下書きに戻しています（最初の違いは 10 行目。確定した本文:「- R1 \[confirmed K1\] 備品は 1 台ずつ管理する。」／いまの本文:「- R1 \[confirmed K1\] 備品は 種別ごとに管理する。」）。/);
    assert.equal((await board.get()).spec.approvedBy, null);
});

test("a person confirms the spec on the board: what is confirmed is the file", async () => {
    const board = await openBoard("spec-approve", "備品貸出管理");
    const path = "docs/specs/ABC-300/spec.md";
    await writeProjectFile(path, SPEC);
    await board.update({
        diagrams: [{ id: "S", kind: "S", mermaid: "flowchart TB\n  a --> b" }],
        assumptions: [{ id: "A5", ref: "S", text: "貸出期間は最長 30 日" }],
        decisions: [{ id: "K3", text: "延滞の扱いは総務に確認が要る", confidence: "unverified" }],
        spec: { path },
    });
    const sentBefore = session.sent.length;
    assert.equal((await board.post("/api/approve-spec", { rev: 0 })).status, 409, "an older version cannot be confirmed");

    await board.post("/api/assumption", { id: "A5", status: "confirmed" });
    const blocked = await board.post("/api/approve-spec", { rev: 1 });
    assert.equal(blocked.status, 409, "unsent answers block confirmation");
    assert.match((await blocked.json()).message, /未送信/);
    await board.post("/api/submit", {});
    await board.update({ assumptions: [{ id: "A6", ref: "S", text: "延滞中は申請できない" }, { id: "A7", ref: "S", text: "返却は総務だけが記録する" }] });
    await board.post("/api/assumption", { id: "A7", status: "rejected", comment: "社員も記録できる" });
    await board.post("/api/submit", {});

    // The file moved on since the board read it: the person is shown the file, not asked to confirm a stale copy.
    await writeProjectFile(path, SPEC.replace("1 台ずつ管理する", "1 台ずつ、管理番号で管理する"));
    const moved = await board.post("/api/approve-spec", { rev: 1 });
    assert.equal(moved.status, 409);
    assert.match((await moved.json()).message, /^仕様のファイルが、表示していた本文から変わっていました。/);
    let state = await board.get();
    assert.deepEqual([state.spec.status, state.spec.rev, state.spec.inSync], ["draft", 2, true]);
    assert.ok(state.spec.text.includes("管理番号で管理する"));

    assert.equal((await board.post("/api/approve-spec", { rev: 2 })).status, 200);
    state = await board.get();
    assert.deepEqual([state.spec.status, state.spec.approvedBy, state.spec.rev, state.spec.inSync], ["confirmed", "user", 3, false]);
    const [statusLine, approvalLine] = stampedLines(state.spec.text);
    assert.equal(statusLine, "- 状態: 確定");
    assert.match(approvalLine, /^- 承認: sudoボードで確定（\d{4}-\d{2}-\d{2}）$/);
    assert.ok(state.spec.text.endsWith("- 状態: 貸出可 / 貸出中"), "lines below the first section heading are never touched");

    const { prompt, displayPrompt } = session.sent.at(-1);
    assert.equal(session.sent.length, sentBefore + 3);
    assert.equal(displayPrompt, "sudoボードで仕様を確定");
    assert.ok(prompt.includes("ユーザーが引き渡し仕様を確定しました。"));
    assert.match(prompt, /outputs\.md .*パスの検証/);
    // First the checks that can stop it, then the edits.
    assert.ok(prompt.includes("\n1. get_board で、spec.status が confirmed のままであることを確かめる。"));
    assert.equal(state.counts.open, 2, "one hypothesis and one decision nobody verified");
    assert.equal(state.counts.waiting, 1, "one 違う the agent has not worked in");
    assert.ok(prompt.includes("\n2. 未確認が 2 件残ったままの確定です。そのすべてが、仕様の「未確定事項と仮定」に載っていることを確かめる。"));
    assert.ok(prompt.includes("\n3. ユーザーが答えたのに、まだモデルに反映していないもの（「違う」とされた仮定、閉じていない回答済みの質問）が 1 件あります。"));
    assert.ok(prompt.includes(`\n4. 仕様のファイル（${path}）の冒頭にある次の行を、このとおりに書き換える。`));
    assert.ok(prompt.includes(`   - 状態: 確定\n   ${approvalLine}\n`));
    assert.ok(prompt.includes(`\n5. update_board で spec: { path: "${path}" } を送る（text は送らない）。`));
    assert.ok(prompt.includes(`\n6. spec-html.md に従い、リポジトリのルートで node <スキルのフォルダ>/scripts/spec-html.mjs ${path}`));
    assert.match(prompt, /spec.inSync が true.*\n6\. .*spec\.html を再生成.*--check.*\n7\. decisions\.md/);
    assert.ok(prompt.includes("前に --inline-mermaid で作ったときは、生成にも検査にも同じ指定を付ける。"));
    assert.ok(prompt.includes("チャットに spec.md と spec.html の実際の保存先を両方書く"));
    assert.ok(prompt.includes("spec.md だけを指す引き渡しの一文"));

    // Confirming twice is harmless and sends nothing more.
    assert.deepEqual(await (await board.post("/api/approve-spec", { rev: 3 })).json(), { ok: true, already: true });
    assert.equal(session.sent.length, sentBefore + 3);

    // Checked too early, before the file has the two lines: a plain reminder, still confirmed.
    let early = await board.update({ spec: { path } });
    assert.deepEqual([early.spec.status, early.spec.inSync], ["confirmed", false]);
    assert.match(early.warnings[0], /^仕様のファイルの冒頭の「状態」「承認」の行が、ボードとまだ違います（本文はボードと同じです）。/);
    assert.ok(early.warnings[0].endsWith(`- 状態: 確定\n${approvalLine}`));

    // The agent makes the same two-line edit in the file and has the board check it.
    await writeProjectFile(path, state.spec.text);
    let result = await board.update({ spec: { path } });
    assert.deepEqual([result.spec.status, result.spec.inSync, result.warnings.length], ["confirmed", true, 0]);

    // Sent back to draft (an open item turned out to be missing): the header lines follow,
    // without a warning about a "changed" file.
    result = await board.update({ spec: { status: "draft" } });
    assert.deepEqual([result.spec.status, result.spec.inSync, result.warnings], ["draft", false, []]);
    assert.deepEqual(result.spec.headerLines, ["- 状態: 下書き", "- 承認: （未承認）"]);
    assert.equal((await board.get()).spec.text, SPEC.replace("1 台ずつ管理する", "1 台ずつ、管理番号で管理する"));
});

test("a confirmation that cannot be delivered is undone, without losing text that arrived meanwhile", async () => {
    const board = await openBoard("spec-rollback");
    await board.update({ spec: { text: SPEC, path: ".github/specs/ABC-400/spec.md" } });
    const draft = (await board.get()).spec;

    session.failWith = "offline";
    const failed = await board.post("/api/approve-spec", { rev: draft.rev });
    assert.equal(failed.status, 409);
    assert.deepEqual((await board.get()).spec, draft, "text, status and version are restored");

    // While the confirmation is on its way, the agent posts a newer text. It must survive.
    const held = holdSend(session);
    const approving = board.post("/api/approve-spec", { rev: draft.rev });
    await held.started;
    await board.update({ spec: { text: SPEC.replace("1 台ずつ", "1 セットずつ") } });
    held.release();
    assert.equal((await approving).status, 409);
    session.failWith = null;
    const state = await board.get();
    assert.ok(state.spec.text.includes("1 セットずつ"), "the newer text is kept");
    assert.equal(state.spec.status, "draft");

    // Text supplied without a readable file still needs both header lines.
    await board.update({ spec: { text: "見出しのない仕様" } });
    const plain = (await board.get()).spec;
    assert.equal((await board.post("/api/approve-spec", { rev: plain.rev })).status, 409);
    assert.deepEqual([(await board.get()).spec.text, (await board.get()).spec.rev], ["見出しのない仕様", plain.rev]);
    assert.equal((await board.get()).spec.status, "draft");
});

// ---------- Storage ----------

// ---------- A spec part way through ("仕様を出す") ----------

test("仕様を出す: the board itself answers 生成不可 when the model is plainly not ready, and sends nothing", async () => {
    const board = await modelingBoard("early-spec");
    const sentBefore = session.sent.length;

    // Only S is drawn and nothing is confirmed yet.
    let res = await board.post("/api/request-spec", { jira: "abc-123" });
    let body = await res.json();
    assert.equal(res.status, 200);
    assert.equal(body.result, "unavailable");
    assert.deepEqual(body.reasons, ["誰がどんな操作をするか（U ユースケース図）が、まだ描かれていません。", "人が確かめた仮定や決定が、まだ 1 つもありません。"]);
    let state = await board.get();
    assert.deepEqual([state.specRequest.state, state.specRequest.by], ["unavailable", "board"]);
    assert.equal(session.sent.length, sentBefore, "nothing reaches the agent");

    // U drawn, one thing confirmed, but far more still open: 保留が多すぎる.
    await board.update({ diagrams: [{ id: "U", kind: "U", mermaid: "flowchart LR\n  a --> b" }], decisions: [{ id: "K1", text: "画面から申請する", confidence: "confirmed" }] });
    body = await (await board.post("/api/request-spec", { jira: "NO-JIRA" })).json();
    assert.equal(body.result, "unavailable");
    // U came with nothing on it, so it is one more thing nobody has checked.
    assert.deepEqual(body.reasons, ["保留が多すぎます。未確認が 6 件あり、確かめたもの（1 件）より多く残っています。"]);
    assert.equal(session.sent.length, sentBefore);

    // Provisional values can be accepted in one go: the reason says so, and the comment stays behind.
    await board.update({ assumptions: [{ id: "P1", ref: "S", text: "暫定値: 期限は 14 日" }] });
    body = await (await board.post("/api/request-spec", { jira: "NO-JIRA", comment: "一覧を確認した" })).json();
    assert.match(body.reasons[0], /うち 1 件は暫定値で、図の下の「残りの暫定値…はこのままでよい」/);
    assert.equal(session.sent.length, sentBefore);

    // An as-is drawing does not stand in for the scope of what is to be built.
    const asIsOnly = await openBoard("early-spec-asis");
    await asIsOnly.update({ diagrams: [{ id: "S-asis", kind: "S", asIs: true, mermaid: "flowchart TB\n  a --> b" }, { id: "U", kind: "U", mermaid: "flowchart LR\n  a --> b" }], decisions: [{ id: "K1", text: "x", confidence: "confirmed" }] });
    body = await (await asIsOnly.post("/api/request-spec", { jira: "NO-JIRA" })).json();
    assert.deepEqual(body.reasons, ["作る範囲（S システム関連図）が、まだ描かれていません。"]);
});

test("仕様を出す: a ready board asks the agent, carrying unsent answers, and the spec it sends answers the request", async () => {
    const board = await modelingBoard("mid-spec");
    await board.update({
        diagrams: [{ id: "U", kind: "U", mermaid: "flowchart LR\n  a --> b" }],
        decisions: [
            { id: "K1", text: "画面から申請する", confidence: "confirmed" },
            { id: "K2", text: "上長の承認はない", confidence: "confirmed" },
        ],
        remove: { questions: ["Q2"] },
    });
    await board.post("/api/assumption", { id: "A1", status: "confirmed" });
    await board.post("/api/answer", { questionId: "Q1", choice: 0 });

    assert.equal((await board.post("/api/request-spec", { jira: "../x" })).status, 409);

    const sentBefore = session.sent.length;
    const res = await board.post("/api/request-spec", { jira: "abc-77", comment: "一覧を確認した。期限は 7 日に", context: "仕様" });
    assert.deepEqual(await res.json(), { ok: true, result: "requested", path: null });
    assert.equal(session.sent.length, sentBefore + 1);
    const { prompt, displayPrompt } = session.sent.at(-1);
    assert.equal(displayPrompt, "sudoボードから仕様の出力を依頼");
    assert.ok(prompt.includes("（boardId: mid-spec）で、ユーザーが「仕様を出す」を押しました。"));
    assert.ok(prompt.includes("- JIRA ID: ABC-77（ユーザーがボードで入力した値です。②で選んだ ID と食い違うときは書く前に確認し、一致するときは聞き直さないでください）"));
    assert.ok(prompt.includes("出力先や JIRA ID の確認で止まるときは、update_board の stage.note に「チャットで出力先を確認中」「ボードで JIRA ID を確認中」などと書く。回答を得たら「仕様を出す」の押し直しを待たずに同じ依頼を続け、確認中の表示は、note を空文字か次の作業の文に書き換えて消す（null では消えない）。"));
    assert.match(prompt, /outputs\.md .*このセッションで選んだ出力先.*3 択/);
    assert.doesNotMatch(prompt, /\.github\/specs|docs\/specs/);
    assert.ok(prompt.includes('spec: { path: "<実際の仕様の相対パス>" }'));
    assert.ok(prompt.includes("- [Q1] どこから申請しますか？（対象の図: S） → 「画面」"), "unsent answers go along");
    assert.ok(prompt.includes("## 補足・指摘（表示中: 仕様）\n一覧を確認した。期限は 7 日に\n"), "so does the comment");
    assert.match(prompt, /1\. 上の回答と補足・指摘、.*「一覧を確認した」とあれば.*現在の rev/);
    assert.ok(prompt.includes('specRequest: { result: "unavailable", reasons: [...] }'));
    assert.ok(prompt.includes("「7. 途中で出力を頼まれたとき」"));
    assert.ok(prompt.includes("1 件 1 文で 5 件まで"));
    assert.match(prompt, /spec-html\.md .*scripts\/spec-html\.mjs <仕様のファイルの相対パス> .*spec\.html を生成.*--check/);
    assert.ok(prompt.includes("前に --inline-mermaid で作ったときは、生成にも検査にも同じ指定を付ける。"));
    assert.ok(prompt.includes("チャットに spec.md と spec.html の実際の保存先を両方書く"));
    let state = await board.get();
    assert.deepEqual(state.pendingUserInput, { answers: [], assumptions: [], diagrams: [] }, "what went along counts as sent");
    assert.equal(state.specRequest.state, "requested");

    // One request at a time.
    assert.equal((await board.post("/api/request-spec", { jira: "ABC-77" })).status, 409);

    // The agent writes the draft and shows it: the request is answered.
    await writeProjectFile("plans/team/specs/ABC-77/spec.md", SPEC);
    const result = await board.update({ spec: { path: "plans/team/specs/ABC-77/spec.md" } });
    assert.equal(result.specRequest, null);
    state = await board.get();
    assert.equal(state.spec.status, "draft");
    assert.equal(state.specRequest, null);

    // Asking again without retyping the ID keeps the file the board shows.
    const again = await (await board.post("/api/request-spec", { jira: "" })).json();
    assert.match(session.sent.at(-1).prompt, /確認済みの値を使い、未確認のときだけ/);
    assert.ok(session.sent.at(-1).prompt.includes("表示中の仕様: plans/team/specs/ABC-77/spec.md"));
    assert.equal(again.path, "plans/team/specs/ABC-77/spec.md");
    assert.ok(session.sent.at(-1).prompt.includes("いまの内容から引き渡し仕様の下書きを出す依頼です。"));
});

test("仕様を出す: the agent can answer 生成不可 with reasons; NO-JIRA leaves the destination to the skill", async () => {
    const board = await openBoard("mid-spec-no");
    await board.update({
        diagrams: [
            { id: "S", kind: "S", mermaid: "flowchart TB\n  a --> b" },
            { id: "U", kind: "U", mermaid: "flowchart LR\n  a --> b" },
        ],
        assumptions: [
            { id: "AS", ref: "S", text: "社員が使う", status: "confirmed" },
            { id: "AU", ref: "U", text: "社員が申請する", status: "confirmed" },
        ],
        decisions: [{ id: "K1", text: "画面から申請する", confidence: "confirmed" }],
    });
    const body = await (await board.post("/api/request-spec", { jira: "no-jira" })).json();
    assert.deepEqual(body, { ok: true, result: "requested", path: null });
    assert.match(session.sent.at(-1).prompt, /JIRA ID: NO-JIRA/);

    let result = await board.update({ specRequest: { result: "unavailable", reasons: ["O の具体例が 1 つもなく、ルールを R に書けません。", ""] } });
    assert.deepEqual(result.warnings, []);
    assert.deepEqual([result.specRequest.state, result.specRequest.by, result.specRequest.reasons], ["unavailable", "agent", ["O の具体例が 1 つもなく、ルールを R に書けません。"]]);
    assert.equal((await board.get()).specRequest.state, "unavailable");

    result = await board.update({ specRequest: { result: "ok" } });
    assert.equal(result.warnings.length, 1, "only 生成不可 is an answer the agent sends");
    result = await board.update({ specRequest: null });
    assert.equal(result.specRequest, null);
});

test("仕様を出す: a request the agent leaves unanswered is let go when its turn ends; a confirmed spec is not re-requested", async () => {
    const board = await openBoard("mid-spec-idle");
    await board.update({
        diagrams: [
            { id: "S", kind: "S", mermaid: "flowchart TB\n  a --> b" },
            { id: "U", kind: "U", mermaid: "flowchart LR\n  a --> b" },
        ],
        assumptions: [
            { id: "AS", ref: "S", text: "社員が使う", status: "confirmed" },
            { id: "AU", ref: "U", text: "社員が申請する", status: "confirmed" },
        ],
        decisions: [{ id: "K1", text: "画面から申請する", confidence: "confirmed" }],
    });
    await board.post("/api/request-spec", { jira: "ABC-9" });
    // The end of an earlier turn, while the request still waits in the queue: it stays.
    session.emit("session.idle");
    const raw = await (await fetch(`${board.origin}/api/board?${board.query}`)).json();
    assert.equal(raw.board.specRequest.state, "requested");
    // The agent reads the board (so it has the request) and ends its turn without answering.
    assert.equal((await board.get()).specRequest.state, "requested");
    session.emit("session.idle");
    assert.equal((await board.get()).specRequest, null);

    await writeProjectFile(".github/specs/ABC-9/spec.md", SPEC);
    await board.update({ spec: { path: ".github/specs/ABC-9/spec.md" } });
    await board.update({ spec: { status: "confirmed", rev: 1 } });
    const res = await board.post("/api/request-spec", { jira: "ABC-9" });
    assert.equal(res.status, 409);
    assert.match((await res.json()).message, /確定しています/);
});

test("仕様を出す: a path the board cannot read does not answer the request; the board's own 生成不可 goes stale once the board changes", async () => {
    const board = await openBoard("mid-spec-edge");
    await board.update({ diagrams: [{ id: "S", kind: "S", mermaid: "flowchart TB\n  a --> b" }] });
    await board.post("/api/request-spec", { jira: "ABC-5" });
    assert.equal((await board.get()).specRequest.by, "board");
    await board.update({
        diagrams: [{ id: "U", kind: "U", mermaid: "flowchart LR\n  a --> b" }],
        assumptions: [
            { id: "AS", ref: "S", text: "社員が使う", status: "confirmed" },
            { id: "AU", ref: "U", text: "社員が申請する", status: "confirmed" },
        ],
        decisions: [{ id: "K1", text: "x", confidence: "confirmed" }],
    });
    assert.equal((await board.get()).specRequest, null, "the reasons were about the board as it was");

    const path = ".github/specs/ABC-5/spec.md";
    await board.post("/api/request-spec", { jira: "ABC-5" });
    const missing = await board.update({ spec: { path } });
    assert.match(missing.warnings.join("\n"), /仕様のファイルを読めませんでした/);
    assert.equal(missing.specRequest.state, "requested");

    await writeProjectFile(path, SPEC);
    assert.equal((await board.update({ spec: { path } })).spec.inSync, true);
    await board.post("/api/request-spec", { jira: "ABC-5" });
    assert.equal((await board.get()).specRequest.state, "requested");
    await rm(join(projectDir, path));
    const result = await board.update({ spec: { path } });
    assert.match(result.warnings.join("\n"), /仕様のファイルを読めませんでした/);
    assert.equal(result.spec.inSync, false);
    assert.equal(result.specRequest.state, "requested");
});

test("仕様を出す: a send that fails is undone; a second press while sending is refused", async () => {
    const board = await openBoard("mid-spec-fail");
    await board.update({
        diagrams: [
            { id: "S", kind: "S", mermaid: "flowchart TB\n  a --> b" },
            { id: "U", kind: "U", mermaid: "flowchart LR\n  a --> b" },
        ],
        assumptions: [{ id: "A1", ref: "S", text: "画面から申請する" }],
        decisions: [{ id: "K1", text: "x", confidence: "confirmed" }],
    });
    await board.post("/api/assumption", { id: "A1", status: "confirmed" });
    session.failWith = "offline";
    try {
        const res = await board.post("/api/request-spec", { jira: "ABC-6" });
        assert.equal(res.status, 409);
        const state = await board.get();
        assert.equal(state.specRequest, null);
        assert.deepEqual(state.pendingUserInput.assumptions.map((a) => a.id), ["A1"], "what did not go stays unsent");
    } finally {
        session.failWith = null;
    }
    const held = holdSend(session);
    try {
        const first = board.post("/api/request-spec", { jira: "ABC-6" });
        await held.started;
        assert.equal((await board.post("/api/request-spec", { jira: "ABC-6" })).status, 409);
        held.release();
        assert.equal((await first).status, 200);
    } finally {
        held.release();
    }
});

test("仕様を出す: after a restart only the agent's 生成不可 is shown again", async () => {
    const dir = await prepareBoardsDir();
    const saved = (id, specRequest) => writeFile(join(dir, `${id}.json`), JSON.stringify({ boardId: id, title: id, specRequest }), "utf8");
    await saved("restart-requested", { state: "requested", by: "board", jira: "ABC-1", at: new Date().toISOString() });
    await saved("restart-board", { state: "unavailable", by: "board", reasons: ["x"], at: new Date().toISOString() });
    await saved("restart-agent", { state: "unavailable", by: "agent", reasons: ["y"], at: new Date().toISOString() });
    assert.equal((await (await openBoard("restart-requested")).get()).specRequest, null);
    assert.equal((await (await openBoard("restart-board")).get()).specRequest, null);
    assert.deepEqual((await (await openBoard("restart-agent")).get()).specRequest.reasons, ["y"]);
});

test("the panel is told while the agent is at work, from turn events and from the board's own sends", async () => {
    const board = await openBoard("busy");
    const agentNow = async () => (await (await fetch(`${board.origin}/api/board?${board.query}`)).json()).agent;
    session.emit("session.idle");
    assert.deepEqual(await agentNow(), { busy: false, intent: "", since: null });

    // The panel's event stream carries it from the start.
    const control = new AbortController();
    const stream = await fetch(`${board.origin}/events?${board.query}`, { signal: control.signal });
    const reader = stream.body.getReader();
    let seen = "";
    const until = async (pattern) => {
        while (!pattern.test(seen)) seen += new TextDecoder().decode((await reader.read()).value);
    };
    await until(/event: agent\ndata: \{"busy":false/);

    session.emit("assistant.turn_start", { type: "assistant.turn_start", data: {} });
    assert.equal((await agentNow()).busy, true);
    await until(/event: agent\ndata: \{"busy":true/);
    session.emit("assistant.intent", { type: "assistant.intent", data: { intent: "図を描き直しています" } });
    const working = await agentNow();
    assert.equal(working.intent, "図を描き直しています");
    assert.equal(typeof working.since, "number");
    session.emit("session.idle");
    assert.deepEqual(await agentNow(), { busy: false, intent: "", since: null });
    control.abort();

    // A send from the board starts a turn even where the runtime reports none.
    await board.update({ questions: [{ id: "Q1", text: "どこから？", options: ["画面", "チャット"] }] });
    await board.post("/api/answer", { questionId: "Q1", choice: 0 });
    await board.post("/api/submit", {});
    assert.equal((await agentNow()).busy, true);
    session.emit("session.idle");
    assert.equal((await agentNow()).busy, false);

    // A late intent does not start a turn; a new turn starts with no old intent; a second
    // turn_start within a turn keeps its start time.
    session.emit("assistant.intent", { data: { intent: "遅れて届いた" } });
    assert.equal((await agentNow()).busy, false);
    session.emit("assistant.turn_start", { data: {} });
    session.emit("assistant.intent", { data: { intent: "前の作業" } });
    const first = await agentNow();
    const clock = Date.now;
    Date.now = () => first.since + 1;
    try {
        session.emit("assistant.turn_start", { data: {} });
    } finally {
        Date.now = clock;
    }
    const second = await agentNow();
    assert.deepEqual([second.intent, second.since], ["", first.since]);
    session.emit("session.idle");

    // A short turn that ends before the send itself returns is not left marked busy.
    await board.post("/api/answer", { questionId: "Q1", choice: 1 });
    const held = holdSend(session);
    try {
        const sending = board.post("/api/submit", {});
        await held.started;
        assert.equal((await agentNow()).busy, true, "busy from the moment the send starts");
        session.emit("session.idle");
        held.release();
        assert.equal((await sending).status, 200);
    } finally {
        held.release();
    }
    assert.equal((await agentNow()).busy, false);

    // A send that fails takes the bar back down.
    await board.post("/api/answer", { questionId: "Q1", choice: 0 });
    session.failWith = "offline";
    try {
        assert.equal((await board.post("/api/submit", {})).status, 409);
    } finally {
        session.failWith = null;
    }
    assert.equal((await agentNow()).busy, false);
});

test("boards are kept per repository, separate per id, and survive a restart", async () => {
    const board = await openBoard("storage", "備品貸出管理");
    await board.update({ diagrams: [{ id: "S", kind: "S", mermaid: "flowchart TB\n  a --> b" }], assumptions: [{ id: "A1", text: "社員は画面から申請する" }] });
    await board.post("/api/assumption", { id: "A1", status: "confirmed" });
    const other = await openBoard("other");
    assert.equal((await other.get()).diagrams.length, 0);

    // A board may be called "instances" without colliding with the map of open panels.
    const reserved = await openBoard("instances");
    await reserved.update({ diagrams: [{ id: "S", kind: "S", mermaid: "flowchart TB\n  x --> y" }] });
    await canvas.onClose();

    const dir = await boardsDir();
    const saved = JSON.parse(await readFile(join(dir, "storage.json"), "utf8"));
    assert.equal(saved.title, "備品貸出管理");
    assert.equal(saved.diagrams.length, 1);
    assert.equal(JSON.parse(await readFile(join(dir, "instances.json"), "utf8")).diagrams.length, 1);
    const map = JSON.parse(await readFile(join(dirname(dir), "instances.json"), "utf8"));
    assert.equal(map["inst-storage"], "storage");
    assert.deepEqual(JSON.parse(await readFile(join(dirname(dir), "project.json"), "utf8")), { root: projectDir });

    // A fresh process finds the board again, with what the person had not sent yet.
    const script = `
        await import(${JSON.stringify(EXTENSION_URL)});
        const canvas = globalThis.__sudoBoardTestSession.canvases[0];
        const board = await canvas.actions[0].handler({ instanceId: "inst-storage", input: {} });
        console.log(JSON.stringify({ title: board.title, diagrams: board.diagrams.length, unsent: board.pendingUserInput.assumptions.map((a) => a.id) }));
        process.exit(0);
    `;
    const { stdout } = await promisify(execFile)(process.execPath, ["--import", REGISTER_STUB_URL, "--input-type=module", "-e", script], { env: process.env });
    assert.deepEqual(JSON.parse(stdout), { title: "備品貸出管理", diagrams: 1, unsent: ["A1"] });
});

test("a personal or plugin copy finds the repository from root, else from the session's working directory", async () => {
    // Outside <repo>/.github/extensions/, started in a folder that is not a repository.
    const scratch = await mkdtemp(join(tmpdir(), "sudo-board-root-"));
    try {
        const repoA = join(scratch, "repo-a");
        const repoB = join(scratch, "repo-b");
        const repoC = join(scratch, "repo-c");
        const elsewhere = join(scratch, "elsewhere");
        for (const dir of [join(repoA, ".git"), join(repoA, "src", "deep"), join(repoB, ".git"), join(repoC, ".git"), elsewhere]) await mkdir(dir, { recursive: true });
        const script = `
            await import(${JSON.stringify(EXTENSION_URL)});
            const canvas = globalThis.__sudoBoardTestSession.canvases[0];
            const project = async (instanceId) => (await canvas.actions[0].handler({ instanceId, input: {} })).project;
            const out = {};
            await canvas.open({ instanceId: "i1", input: { boardId: "x" } });
            out.none = await project("i1");
            await canvas.open({ instanceId: "i2", input: { boardId: "x" }, session: { workingDirectory: ${JSON.stringify(join(repoA, "src", "deep"))} } });
            out.session = await project("i2");
            await canvas.open({ instanceId: "i3", input: { boardId: "x", root: "relative/path" }, session: { workingDirectory: ${JSON.stringify(repoC)} } });
            out.badRoot = await project("i3");
            await canvas.open({ instanceId: "i4", input: { boardId: "x", root: ${JSON.stringify(repoB)} }, session: { workingDirectory: ${JSON.stringify(repoA)} } });
            out.named = await project("i4");
            await canvas.open({ instanceId: "i5", input: { boardId: "x" }, session: { workingDirectory: ${JSON.stringify(repoA)} } });
            out.reopen = await project("i5");
            console.log(JSON.stringify(out));
            process.exit(0);
        `;
        const env = { ...process.env, SUDO_BOARD_DATA_DIR: join(scratch, "data") };
        delete env.SUDO_BOARD_PROJECT_ROOT;
        const { stdout } = await promisify(execFile)(process.execPath, ["--import", REGISTER_STUB_URL, "--input-type=module", "-e", script], { env, cwd: elsewhere });
        const out = JSON.parse(stdout.trim().split("\n").at(-1));
        const real = async (dir) => (await import("node:fs/promises")).realpath(dir);
        // Only where no folder above the temporary directory is a repository.
        let above = false;
        for (let dir = elsewhere; dirname(dir) !== dir; dir = dirname(dir)) if (existsSync(join(dir, ".git"))) above = true;
        if (!above) assert.deepEqual(out.none, { root: null, known: false });
        assert.deepEqual(out.session, { root: await real(repoA), known: true });
        assert.deepEqual(out.named, { root: await real(repoB), known: true }, "the root the agent names wins");
        assert.deepEqual(out.badRoot, { root: await real(repoC), known: true }, "a root that cannot be used falls back to the session");
        assert.deepEqual(out.reopen, { root: await real(repoB), known: true }, "a named root is not dropped by a later open without one");
    } finally {
        await rm(scratch, { recursive: true, force: true });
    }
});

// Run the same actions and synchronization helpers in each fresh extension process.
const childSetup = `
    import assert from "node:assert/strict";
    await import(${JSON.stringify(EXTENSION_URL)});
    const session = globalThis.__sudoBoardTestSession;
    const canvas = session.canvases[0];
    const action = (name) => canvas.actions.find((a) => a.name === name).handler;
    const getBoard = (instanceId) => action("get_board")({ instanceId, input: {} });
    const updateBoard = (instanceId, input) => action("update_board")({ instanceId, input });
    const clearBoard = (instanceId) => action("clear_board")({ instanceId, input: {} });
    ${postInput}
    const post = postInput;
    ${defer}
    ${waitFor}
    ${holdSend}
    ${openSse}
`;

test("switching repositories isolates boards, tokens, SSE streams, and per-board state", async () => {
    const scratch = await mkdtemp(join(tmpdir(), "sudo-board-isolation-"));
    try {
        const repoA = join(scratch, "repo-a");
        const repoB = join(scratch, "repo-b");
        const elsewhere = join(scratch, "elsewhere");
        for (const dir of [join(repoA, ".git"), join(repoB, ".git"), elsewhere]) await mkdir(dir, { recursive: true });
        const script = `
            ${childSetup}
            const repoA = ${JSON.stringify(repoA)};
            const repoB = ${JSON.stringify(repoB)};
            const out = {};

            // 1. Open "demo" in Repo A, populate content, and verify same-repo reopen keeps token and SSE alive.
            const openedA = await canvas.open({ instanceId: "inst-a", input: { boardId: "demo", title: "Repo A", root: repoA } });
            const urlA = new URL(openedA.url);
            await canvas.open({ instanceId: "inst-only-a", input: { boardId: "only-in-a", root: repoA } });
            await updateBoard("inst-a", {
                diagrams: [{ id: "S", kind: "S", mermaid: "flowchart TB\\n  a1 --> a2" }],
                assumptions: [{ id: "A1", ref: "S", text: "A の仮定" }],
                questions: [{ id: "Q1", ref: "S", text: "A の質問", options: ["A-1", "A-2"] }],
            });
            const sseA = await openSse(urlA);
            out.sseAInitial = await sseA.readUntil(/Repo A/);
            const reopenedA = await canvas.open({ instanceId: "inst-a-reopen", input: { boardId: "demo", root: repoA } });
            out.sameRepoKeepsUrl = reopenedA.url === openedA.url;
            out.sameRepoPostStatus = (await post(urlA, "/api/assumption", { id: "A1", status: "confirmed" })).status;
            out.sameRepoSseReceived = await sseA.readUntil(/"status":"confirmed"/);
            // Leave a non-idle status and repo-specific agentActivity on Repo A to verify neither carries over.
            out.submitAStatus = (await post(urlA, "/api/submit", {})).status;
            session.emit("assistant.turn_start", { data: {} });
            session.emit("assistant.intent", { data: { intent: "repo-a/secret.ts を解析中" } });

            // 2. Switch to Repo B with the same boardId ("demo"), and inspect initial status/agent BEFORE any updateBoard.
            const openedB = await canvas.open({ instanceId: "inst-b", input: { boardId: "demo", title: "Repo B", root: repoB } });
            const urlB = new URL(openedB.url);
            out.tokenRotatedAB = urlB.searchParams.get("t") !== urlA.searchParams.get("t");
            const initialBJson = await (await fetch(urlB.origin + "/api/board?" + urlB.searchParams.toString())).json();
            out.initialBBoardStatus = initialBJson.status.state;
            out.initialBAgent = initialBJson.agent;

            await updateBoard("inst-b", {
                diagrams: [{ id: "S", kind: "S", mermaid: "flowchart TB\\n  b1 --> b2" }],
                assumptions: [{ id: "A1", ref: "S", text: "B の仮定" }],
                questions: [{ id: "Q1", ref: "S", text: "B の質問", options: ["B-1", "B-2"] }],
            });

            // The old SSE connection must disconnect and must not receive any Repo B event.
            out.sseAClosed = await sseA.waitClosed();
            out.sseASawB = /Repo B|B の仮定|b1 --> b2/.test(sseA.state.text);

            // The old URL (Repo A) must be refused on GET endpoints and all 7 POST endpoints, without affecting Repo B.
            const oldRoot = await fetch(urlA.href);
            const oldBoard = await fetch(urlA.origin + "/api/board?" + urlA.searchParams.toString());
            const oldBoardText = await oldBoard.text();
            const oldEvents = await fetch(urlA.origin + "/events?" + urlA.searchParams.toString());
            await oldEvents.body?.cancel();
            const oldPostEndpoints = [
                ["answer", "/api/answer", { questionId: "Q1", choice: 0 }],
                ["assumption", "/api/assumption", { id: "A1", status: "confirmed" }],
                ["diagramCheck", "/api/diagram-check", { id: "S", ok: true, rev: 1 }],
                ["renderResult", "/api/render-result", { id: "S", rev: 1, ok: true, fit: 0.9 }],
                ["approveSpec", "/api/approve-spec", { rev: 1 }],
                ["requestSpec", "/api/request-spec", { jira: "ABC-1" }],
                ["submit", "/api/submit", { comment: "from A" }],
            ];
            const oldAStatuses = {
                root: oldRoot.status,
                board: oldBoard.status,
                events: oldEvents.status,
            };
            for (const [key, path, body] of oldPostEndpoints) {
                oldAStatuses[key] = (await post(urlA, path, body)).status;
            }
            out.oldAStatuses = oldAStatuses;
            out.oldBoardLeakedB = /Repo B|B の仮定|b1 --> b2/.test(oldBoardText);

            // The new URL (Repo B) returns B's untouched board.
            const newBoardRes = await fetch(urlB.origin + "/api/board?" + urlB.searchParams.toString());
            const newBoardJson = await newBoardRes.json();
            out.newBStatus = newBoardRes.status;
            out.newBTitle = newBoardJson.board.title;
            out.newBMermaid = newBoardJson.board.diagrams[0]?.mermaid;
            out.newBAnswer = newBoardJson.board.questions[0]?.answer;
            out.newBAssumption = newBoardJson.board.assumptions[0]?.status;

            // openedAt from Repo A ("only-in-a") must not carry over to Repo B.
            const onlyInBUpdate = await updateBoard("only-in-a", {
                questions: [{ id: "QB", text: "B で未オープン", options: ["はい", "いいえ"] }],
            });
            out.openedAtCleared = onlyInBUpdate.warnings.some((w) => w.includes("いまボードにつながっているパネルがありません"));

            // 3. Reverse switch (B -> A): B's URL and SSE are invalidated, and A's saved board returns.
            const sseB = await openSse(urlB);
            out.sseBInitial = await sseB.readUntil(/Repo B/);
            out.sseBAgentClean = await sseB.readUntil(/event: agent\\ndata: \\{"busy":false,"intent":"","since":null\\}/);
            out.sseBLeakedAIntent = sseB.state.text.includes("repo-a/secret.ts");
            const openedA2 = await canvas.open({ instanceId: "inst-a2", input: { boardId: "demo", root: repoA } });
            const urlA2 = new URL(openedA2.url);
            await updateBoard("inst-a2", { stage: { current: "U", note: "A に戻った" } });
            out.sseBClosed = await sseB.waitClosed();
            out.sseBSawA = /Repo A|A に戻った/.test(sseB.state.text);
            out.tokenRotatedBA =
                urlA2.searchParams.get("t") !== urlB.searchParams.get("t") &&
                urlA2.searchParams.get("t") !== urlA.searchParams.get("t");
            out.oldBGetStatus = (await fetch(urlB.origin + "/api/board?" + urlB.searchParams.toString())).status;
            out.oldBPostStatus = (await post(urlB, "/api/answer", { questionId: "Q1", choice: 1 })).status;
            out.firstAGetStatus = (await fetch(urlA.origin + "/api/board?" + urlA.searchParams.toString())).status;
            const backARes = await fetch(urlA2.origin + "/api/board?" + urlA2.searchParams.toString());
            const backAJson = await backARes.json();
            out.backAStatus = backARes.status;
            out.backATitle = backAJson.board.title;
            out.backAMermaid = backAJson.board.diagrams[0]?.mermaid;
            out.backAAssumption = backAJson.board.assumptions[0]?.status;

            await canvas.onClose();
            console.log(JSON.stringify(out));
            process.exit(0);
        `;
        const env = { ...process.env, SUDO_BOARD_DATA_DIR: join(scratch, "data"), SUDO_BOARD_PANEL_GRACE_MS: "60000" };
        delete env.SUDO_BOARD_PROJECT_ROOT;
        const { stdout } = await promisify(execFile)(process.execPath, ["--import", REGISTER_STUB_URL, "--input-type=module", "-e", script], { env, cwd: elsewhere });
        const out = JSON.parse(stdout.trim().split("\n").at(-1));

        assert.equal(out.sseAInitial, true);
        assert.equal(out.sameRepoKeepsUrl, true, "reopening the same repository must not rotate the token");
        assert.equal(out.sameRepoPostStatus, 200);
        assert.equal(out.sameRepoSseReceived, true, "reopening the same repository must not drop existing SSE clients");
        assert.equal(out.submitAStatus, 200);

        assert.equal(out.tokenRotatedAB, true, "switching repositories rotates the token");
        assert.equal(out.initialBBoardStatus, "idle", "per-board status must be cleared immediately on switch, before any updateBoard");
        assert.deepEqual(out.initialBAgent, { busy: false, intent: "", since: null }, "agentActivity must reset on repository switch");
        assert.equal(out.sseAClosed, true, "old SSE clients are disconnected on repository switch");
        assert.equal(out.sseASawB, false, "old SSE clients never receive events from the new repository");
        assert.deepEqual(out.oldAStatuses, {
            root: 403,
            board: 403,
            events: 403,
            answer: 403,
            assumption: 403,
            diagramCheck: 403,
            renderResult: 403,
            approveSpec: 403,
            requestSpec: 403,
            submit: 403,
        });
        assert.equal(out.oldBoardLeakedB, false);

        assert.equal(out.newBStatus, 200);
        assert.equal(out.newBTitle, "Repo B");
        assert.equal(out.newBMermaid, "flowchart TB\n  b1 --> b2");
        assert.equal(out.newBAnswer, null, "refused POST from Repo A must not mutate Repo B");
        assert.equal(out.newBAssumption, "hypothesis", "refused POST from Repo A must not mutate Repo B");
        assert.equal(out.openedAtCleared, true, "openedAt must not carry over across repositories");

        assert.equal(out.sseBInitial, true);
        assert.equal(out.sseBAgentClean, true, "SSE initial agent event in the new repository must not carry over old activity");
        assert.equal(out.sseBLeakedAIntent, false);
        assert.equal(out.sseBClosed, true, "switching back B -> A disconnects B's SSE clients");
        assert.equal(out.sseBSawA, false, "B's SSE clients never receive events after switching back to A");
        assert.equal(out.tokenRotatedBA, true, "switching back B -> A issues a fresh token");
        assert.equal(out.oldBGetStatus, 403);
        assert.equal(out.oldBPostStatus, 403);
        assert.equal(out.firstAGetStatus, 403, "an invalidated token from an earlier visit to A stays invalid");
        assert.equal(out.backAStatus, 200);
        assert.equal(out.backATitle, "Repo A");
        assert.equal(out.backAMermaid, "flowchart TB\n  a1 --> a2");
        assert.equal(out.backAAssumption, "confirmed");
    } finally {
        await rm(scratch, { recursive: true, force: true });
    }
});

test("switching repositories cancels render waits and isolates in-flight async operations and concurrent opens", async () => {
    const scratch = await mkdtemp(join(tmpdir(), "sudo-board-isolation-async-"));
    try {
        const repoA = join(scratch, "repo-a");
        const repoB = join(scratch, "repo-b");
        const elsewhere = join(scratch, "elsewhere");
        for (const dir of [join(repoA, ".git"), join(repoB, ".git"), elsewhere]) await mkdir(dir, { recursive: true });
        const script = `
            import { request } from "node:http";
            import { readFile, readdir } from "node:fs/promises";
            import { basename, join } from "node:path";
            ${childSetup}
            const repoA = ${JSON.stringify(repoA)};
            const repoB = ${JSON.stringify(repoB)};
            const dataDir = ${JSON.stringify(join(scratch, "data"))};
            const specText = ${JSON.stringify(SPEC)};
            const out = {};

            // 1. In-flight render waiter and slow HTTP POST body reading across A -> B switch (deterministic).
            const openedA = await canvas.open({ instanceId: "inst-a", input: { boardId: "demo", title: "Repo A", root: repoA } });
            const urlA = new URL(openedA.url);
            await updateBoard("inst-a", {
                diagrams: [{ id: "S", kind: "S", mermaid: "flowchart TB\\n  a1 --> a2" }],
                assumptions: [{ id: "A1", ref: "S", text: "A の仮定" }],
                questions: [{ id: "Q1", ref: "S", text: "A の質問", options: ["A-1", "A-2"] }],
                spec: { text: specText },
            });
            await post(urlA, "/api/assumption", { id: "A1", status: "confirmed" });
            // Persist a second board on Repo A via a setup instanceId, so "cold" can later do a real cold read.
            await canvas.open({ instanceId: "setup-cold", input: { boardId: "cold", title: "Cold A", root: repoA } });
            await updateBoard("setup-cold", { diagrams: [{ id: "S", kind: "S", mermaid: "flowchart TB\\n  c1 --> c2" }] });

            const sseA = await openSse(urlA);
            await sseA.readUntil(/"boardId":"demo"/);

            // Prevent the normal render timeout from impersonating cancellation.
            const schedule = globalThis.setTimeout;
            let renderTimer;
            globalThis.setTimeout = (fn, ms, ...args) => {
                if (ms === 2500) return renderTimer = { held: true };
                return schedule(fn, ms, ...args);
            };
            const pendingRender = updateBoard("inst-a", {
                diagrams: [{ id: "S2", kind: "S", mermaid: "flowchart TB\\n  r1 --> r2" }],
            });
            // Wait until the panel's SSE receives S2, proving waitForRender is registered.
            out.renderEventSeen = await sseA.readUntil(/"id":"S2"/);
            globalThis.setTimeout = schedule;
            assert.ok(renderTimer?.held);

            const paths = ["answer", "assumption", "diagram-check", "render-result", "approve-spec", "request-spec", "submit"];
            async function pausePosts(url) {
                return Promise.all(paths.map(async path => {
                    const ready = defer();
                    const done = defer();
                    const req = request(url.origin + "/api/" + path + "?" + url.searchParams, {
                        method: "POST", headers: { "content-type": "application/json", expect: "100-continue" },
                    }, async res => {
                        let text = "";
                        for await (const chunk of res) text += chunk;
                        done.resolve({ status: res.statusCode, text });
                    });
                    req.on("error", error => { ready.reject(error); done.resolve({ status: 0, text: error.message }); });
                    req.once("continue", ready.resolve);
                    req.flushHeaders();
                    await waitFor(ready.promise, path + " continue");
                    req.write('{"questionId":"Q1"');
                    return () => {
                        req.end(',"choice":0,"id":"A1","status":"confirmed","rev":1,"jira":"ABC-1","comment":"old"}');
                        return waitFor(done.promise, path + " response");
                    };
                }));
            }
            const slow = await pausePosts(urlA);

            // Observe render-wait cancellation independently of Repo B open completion (and of
            // Repo A file flush time) by pausing Repo B's instances.json load during the switch.
            const bInstReadStarted = defer();
            const releaseBInstRead = defer();
            globalThis.__sudoBoardTestFs = {
                readFile: async (realReadFile, file, ...rest) => {
                    if (basename(String(file)) === "instances.json" && String(file).includes("repo-b-")) {
                        delete globalThis.__sudoBoardTestFs;
                        bInstReadStarted.resolve();
                        await releaseBInstRead.promise;
                    }
                    return realReadFile(file, ...rest);
                },
            };
            let openBDone = false;
            const openingB = canvas.open({ instanceId: "inst-b", input: { boardId: "demo", title: "Repo B", root: repoB } }).then((res) => {
                openBDone = true;
                return res;
            });
            await waitFor(bInstReadStarted.promise, "repo B instances.json read");
            const renderResult = await waitFor(pendingRender, "render wait cancellation");
            out.renderResolvedBeforeOpenBDone = !openBDone;
            out.renderResult = renderResult;
            out.openBStillPendingAtInstRead = !openBDone;
            releaseBInstRead.resolve();
            const openedB = await openingB;
            const urlB = new URL(openedB.url);

            const responses = await Promise.all(slow.map(finish => finish()));
            for (const res of responses) assert.equal(res.status, 403);
            const [slowRes] = responses;
            out.slowPostStatus = slowRes.status;
            out.slowPostBody = JSON.parse(slowRes.text);
            sseA.close();

            await updateBoard("inst-b", {
                diagrams: [{ id: "S", kind: "S", mermaid: "flowchart TB\\n  b1 --> b2" }],
                questions: [{ id: "Q1", ref: "S", text: "B の質問", options: ["B-1", "B-2"] }],
            });
            const boardBAfterSlow = await (await fetch(urlB.origin + "/api/board?" + urlB.searchParams.toString())).json();
            out.boardBAnswerAfterSlow = boardBAfterSlow.board.questions[0]?.answer;

            await updateBoard("inst-b", { spec: { text: specText } });
            const old = await pausePosts(urlB);
            const calls = session.calls;
            assert.ok((await clearBoard("inst-b")).ok);
            await updateBoard("inst-b", {
                questions: [{ id: "Q1", text: "replacement", options: ["yes"] }],
                assumptions: [{ id: "A1", text: "replacement" }],
                spec: { text: specText + " replacement" },
            });
            for (const finish of old) {
                const res = await finish();
                assert.equal(res.status, 409);
                assert.match(JSON.parse(res.text).message, /消去/);
            }
            const fresh = await getBoard("inst-b");
            assert.equal(fresh.spec.rev, 2);
            assert.equal(fresh.spec.status, "draft");
            assert.equal(fresh.questions[0].answer, null);
            assert.equal(session.calls, calls);

            // 2. Deterministic in-flight submit (sendingBoards) across B -> A switch must not block A or overwrite A.
            const sendStarted = defer();
            const releaseSend = defer();
            session.onSend = async () => {
                session.onSend = null;
                sendStarted.resolve();
                await releaseSend.promise;
            };
            const staleSubmitPromise = post(urlB, "/api/submit", { comment: "stale B" });
            await waitFor(sendStarted.promise, "stale submit start");

            const openedA2 = await canvas.open({ instanceId: "inst-a2", input: { boardId: "demo", root: repoA } });
            const urlA2 = new URL(openedA2.url);
            const submitARes = await post(urlA2, "/api/submit", { comment: "from A" });
            releaseSend.resolve();
            const staleSubmitRes = await staleSubmitPromise;
            out.staleSubmitStatus = staleSubmitRes.status;
            out.submitAStatus = submitARes.status;
            const boardAAfterSubmit = await (await fetch(urlA2.origin + "/api/board?" + urlA2.searchParams.toString())).json();
            out.boardATitleAfterSubmit = boardAAfterSubmit.board.title;

            // 3. Deterministic cold board read in flight on Repo A must not populate Repo B's cache.
            const coldReadStarted = defer();
            const releaseColdRead = defer();
            globalThis.__sudoBoardTestFs = {
                readFile: async (realReadFile, file, ...rest) => {
                    if (basename(String(file)) === "cold.json") {
                        delete globalThis.__sudoBoardTestFs;
                        coldReadStarted.resolve();
                        await releaseColdRead.promise;
                    }
                    return realReadFile(file, ...rest);
                },
            };
            const racingColdRead = getBoard("cold").then(() => "ok", (error) => error.message);
            await waitFor(coldReadStarted.promise, "cold board read start");
            const openedColdB = await canvas.open({ instanceId: "cold-b", input: { boardId: "cold", title: "Cold B", root: repoB } });
            releaseColdRead.resolve();
            out.racingColdReadResult = await racingColdRead;
            const coldUrlB = new URL(openedColdB.url);
            const coldBJson = await (await fetch(coldUrlB.origin + "/api/board?" + coldUrlB.searchParams.toString())).json();
            out.coldBTitle = coldBJson.board.title;
            out.coldBDiagrams = coldBJson.board.diagrams.length;

            // 4. Concurrent opens: same-repo opens share one token; cross-repo opens invalidate the earlier URL.
            const [same1, same2] = await Promise.all([
                canvas.open({ instanceId: "same-1", input: { boardId: "conc", title: "Same A", root: repoA } }),
                canvas.open({ instanceId: "same-2", input: { boardId: "conc", title: "Same A", root: repoA } }),
            ]);
            out.concurrentSameUrl = same1.url === same2.url;
            const sameUrl = new URL(same1.url);
            out.concurrentSameStatus = (await fetch(sameUrl.origin + "/api/board?" + sameUrl.searchParams.toString())).status;

            const [crossB, crossA] = await Promise.all([
                canvas.open({ instanceId: "cross-b", input: { boardId: "cross", title: "Cross B", root: repoB } }),
                canvas.open({ instanceId: "cross-a", input: { boardId: "cross", title: "Cross A", root: repoA } }),
            ]);
            const crossUrlB = new URL(crossB.url);
            const crossUrlA = new URL(crossA.url);
            out.concurrentCrossDifferent = crossB.url !== crossA.url;
            out.concurrentCrossFirstStatus = (await fetch(crossUrlB.origin + "/api/board?" + crossUrlB.searchParams.toString())).status;
            const crossSecondRes = await fetch(crossUrlA.origin + "/api/board?" + crossUrlA.searchParams.toString());
            const crossSecondJson = await crossSecondRes.json();
            out.concurrentCrossSecondStatus = crossSecondRes.status;
            out.concurrentCrossSecondTitle = crossSecondJson.board.title;

            await canvas.onClose();
            const dirs = await readdir(dataDir);
            const diskTitles = {};
            for (const name of dirs) {
                if (name === "_unknown-repository") continue;
                try {
                    const project = JSON.parse(await readFile(join(dataDir, name, "project.json"), "utf8"));
                    const demo = JSON.parse(await readFile(join(dataDir, name, "boards", "demo.json"), "utf8"));
                    diskTitles[project.root] = demo.title;
                } catch {}
            }
            out.diskTitles = diskTitles;

            console.log(JSON.stringify(out));
            process.exit(0);
        `;
        const env = { ...process.env, SUDO_BOARD_DATA_DIR: join(scratch, "data"), SUDO_BOARD_PANEL_GRACE_MS: "0" };
        delete env.SUDO_BOARD_PROJECT_ROOT;
        const { stdout } = await promisify(execFile)(process.execPath, ["--import", REGISTER_STUB_URL, "--input-type=module", "-e", script], { env, cwd: elsewhere });
        const out = JSON.parse(stdout.trim().split("\n").at(-1));

        // Immediate cancellation of render wait is checked independently of Repo B open completion.
        assert.equal(out.renderEventSeen, true, "test must wait until render waiter is registered before switching");
        assert.equal(out.renderResolvedBeforeOpenBDone, true, "render waiter must cancel immediately on switch before Repo B open finishes");
        assert.equal(out.openBStillPendingAtInstRead, true);
        assert.deepEqual(
            out.renderResult,
            { ok: false, error: "リポジトリが切り替わりました。sudo-board を開き直してください。" },
            "an update_board whose render wait was interrupted by a switch must return ok: false with no old board data",
        );

        assert.equal(out.slowPostStatus, 403, "an in-flight POST whose body completes after switch must be refused");
        assert.equal(out.slowPostBody.ok, false);
        assert.match(out.slowPostBody.message, /リポジトリが切り替わりました/, "refusal must come from post-readBody generation check");
        assert.equal(out.boardBAnswerAfterSlow, null, "stale in-flight POST must not affect Repo B");

        assert.equal(out.staleSubmitStatus, 403, "a submit in flight across a repository switch must be refused");
        assert.equal(out.submitAStatus, 200, "sendingBoards from the old repository must not block the new one");
        assert.equal(out.boardATitleAfterSubmit, "Repo A");

        assert.match(out.racingColdReadResult, /リポジトリが切り替わりました/, "in-flight cold read must be rejected on switch");
        assert.equal(out.coldBTitle, "Cold B", "an old loading promise must not populate the new repository's cache");
        assert.equal(out.coldBDiagrams, 0);

        assert.equal(out.concurrentSameUrl, true, "concurrent opens for the same repository must not invalidate each other");
        assert.equal(out.concurrentSameStatus, 200);
        assert.equal(out.concurrentCrossDifferent, true);
        assert.equal(out.concurrentCrossFirstStatus, 403);
        assert.equal(out.concurrentCrossSecondStatus, 200);
        assert.equal(out.concurrentCrossSecondTitle, "Cross A");

        assert.equal(out.diskTitles[await realpath(repoA)], "Repo A");
        assert.equal(out.diskTitles[await realpath(repoB)], "Repo B");
    } finally {
        await rm(scratch, { recursive: true, force: true });
    }
});

test("stale instanceIds from a previous repository are rejected until reopened in the current generation", async () => {
    const scratch = await mkdtemp(join(tmpdir(), "sudo-board-stale-instance-"));
    try {
        const repoA = join(scratch, "repo-a");
        const repoB = join(scratch, "repo-b");
        const elsewhere = join(scratch, "elsewhere");
        const isolatedDataDir = join(scratch, "data");
        for (const dir of [join(repoA, ".git"), join(repoB, ".git"), elsewhere]) await mkdir(dir, { recursive: true });
        const script = `
            ${childSetup}
            const repoA = ${JSON.stringify(repoA)};
            const repoB = ${JSON.stringify(repoB)};
            const out = {};

            // 1. Open Repo A with instanceId === boardId ("demo"), plus an unregistered ad-hoc instanceId.
            await canvas.open({ instanceId: "demo", input: { boardId: "demo", title: "Repo A", root: repoA } });
            await updateBoard("demo", { decisions: [{ id: "KA1", text: "A の決定", confidence: "confirmed" }] });
            out.adHocBeforeSwitch = (await updateBoard("ad-hoc", { title: "AdHoc A" })).ok;

            // Pause the last root check while all three actions start on A.
            const rootRead = defer(), release = defer();
            globalThis.__sudoBoardTestFs = {
                async realpath(real, path) {
                    const value = await real(path);
                    if (value === ${JSON.stringify(await realpath(repoA))}) {
                        rootRead.resolve();
                        await release.promise;
                    }
                    return value;
                },
            };
            const switching = canvas.open({ instanceId: "inst-b", input: { boardId: "demo", title: "Repo B", root: repoB } });
            await waitFor(rootRead.promise, "previous root");
            const reading = assert.rejects(getBoard("demo"), /切り替わり/);
            const clearing = clearBoard("demo");
            const updating = updateBoard("demo", { title: "wrong" });
            release.resolve();
            await Promise.all([switching, reading]);
            assert.equal((await clearing).ok, false);
            assert.equal((await updating).ok, false);
            assert.equal((await clearBoard(undefined)).ok, false);
            delete globalThis.__sudoBoardTestFs;
            await updateBoard("inst-b", { decisions: [{ id: "KB1", text: "B の決定", confidence: "confirmed" }] });

            // 3. Stale instanceId "demo" (and "ad-hoc") from Repo A must be refused by all three actions.
            out.staleGet = await getBoard("demo").then(() => "ok", (error) => error.message);
            out.staleUpdate = await updateBoard("demo", { title: "Hijacked" });
            out.staleClear = await clearBoard("demo");
            out.staleAdHocGet = await getBoard("ad-hoc").then(() => "ok", (error) => error.message);

            const bAfterStale = await getBoard("inst-b");
            out.bTitleAfterStale = bAfterStale.title;
            out.bDecisionsAfterStale = bAfterStale.decisions.map((d) => d.id);

            // 4. Reopening "demo" in the current generation (Repo B) restores access to all three actions.
            await canvas.open({ instanceId: "demo", input: { boardId: "demo", root: repoB } });
            out.reopenedGetTitle = (await getBoard("demo")).title;
            out.reopenedUpdateOk = (await updateBoard("demo", { title: "Repo B Reopened" })).ok;
            out.reopenedClearOk = (await clearBoard("demo")).ok;

            // 5. Switch back B -> A via "inst-a2": old "demo" (even though persisted in A) stays rejected until reopened.
            await canvas.open({ instanceId: "inst-a2", input: { boardId: "demo", root: repoA } });
            out.backAStaleDemoGet = await getBoard("demo").then(() => "ok", (error) => error.message);
            out.backAStaleInstBUpdate = await updateBoard("inst-b", { title: "Hijacked A" });
            out.backAValid = (await getBoard("inst-a2")).decisions.map((d) => d.id);

            await canvas.onClose();
            console.log(JSON.stringify(out));
            process.exit(0);
        `;
        const env = { ...process.env, SUDO_BOARD_DATA_DIR: isolatedDataDir, SUDO_BOARD_PANEL_GRACE_MS: "0" };
        delete env.SUDO_BOARD_PROJECT_ROOT;
        const { stdout } = await promisify(execFile)(process.execPath, ["--import", REGISTER_STUB_URL, "--input-type=module", "-e", script], { env, cwd: elsewhere });
        const out = JSON.parse(stdout.trim().split("\n").at(-1));

        assert.equal(out.adHocBeforeSwitch, true);
        assert.match(out.staleGet, /リポジトリが切り替わりました/);
        assert.equal(out.staleUpdate.ok, false);
        assert.match(out.staleUpdate.error, /リポジトリが切り替わりました/);
        assert.equal(out.staleClear.ok, false);
        assert.match(out.staleClear.error, /リポジトリが切り替わりました/);
        assert.match(out.staleAdHocGet, /リポジトリが切り替わりました/);
        assert.equal(out.bTitleAfterStale, "Repo B", "rejected actions must not modify Repo B's board");
        assert.deepEqual(out.bDecisionsAfterStale, ["KB1"], "rejected clear_board must not wipe Repo B's board");

        assert.equal(out.reopenedGetTitle, "Repo B");
        assert.equal(out.reopenedUpdateOk, true);
        assert.equal(out.reopenedClearOk, true);

        assert.match(out.backAStaleDemoGet, /リポジトリが切り替わりました/, "an invalidated instanceId stays rejected after B -> A until reopened");
        assert.equal(out.backAStaleInstBUpdate.ok, false);
        assert.deepEqual(out.backAValid, ["KA1"]);

        // 6. A fresh process opening Repo A still restores persisted instanceIds from Repo A's instances.json.
        const restoreScript = `
            ${childSetup}
            await canvas.open({ instanceId: "fresh-open", input: { boardId: "other", root: ${JSON.stringify(repoA)} } });
            const restored = await getBoard("inst-a2");
            console.log(JSON.stringify({ title: restored.title, decisions: restored.decisions.map((d) => d.id) }));
            process.exit(0);
        `;
        const { stdout: restoreStdout } = await promisify(execFile)(process.execPath, ["--import", REGISTER_STUB_URL, "--input-type=module", "-e", restoreScript], { env, cwd: elsewhere });
        assert.deepEqual(JSON.parse(restoreStdout.trim().split("\n").at(-1)), { title: "Repo A", decisions: ["KA1"] });
    } finally {
        await rm(scratch, { recursive: true, force: true });
    }
});

test("onClose re-checks current board reference against clear_board and flushes completely before repository switches", async () => {
    const scratch = await mkdtemp(join(tmpdir(), "sudo-board-flush-race-"));
    try {
        const repoA = join(scratch, "repo-a");
        const repoB = join(scratch, "repo-b");
        const elsewhere = join(scratch, "elsewhere");
        for (const dir of [join(repoA, ".git"), join(repoB, ".git"), elsewhere]) await mkdir(dir, { recursive: true });

        // Part A (P1-2): Single-repo onClose waiting on an in-flight write must not resurrect a board cleared meanwhile.
        const singleRepoDataDir = join(scratch, "data-single");
        const singleScript = `
            import { readFile, readdir } from "node:fs/promises";
            import { basename, join } from "node:path";
            ${childSetup}
            const dataDir = ${JSON.stringify(singleRepoDataDir)};

            await canvas.open({ instanceId: "inst-b1", input: { boardId: "b", title: "Single" } });
            await canvas.onClose();

            const instWriteStarted = defer();
            const releaseInstWrite = defer();
            const clearSaved = defer();
            let instHeld = false;
            const firstSave = defer();
            globalThis.__sudoBoardTestFs = {
                writeFile: async (realWriteFile, file, ...rest) => {
                    if (!instHeld && basename(String(file)).startsWith("instances.json.")) {
                        instHeld = true;
                        instWriteStarted.resolve();
                        await releaseInstWrite.promise;
                    }
                    return realWriteFile(file, ...rest);
                },
                rename: async (realRename, src, dest) => {
                    const res = await realRename(src, dest);
                    if (basename(String(dest)) === "b.json") {
                        const board = JSON.parse(await readFile(dest, "utf8"));
                        if (board.revision === 1) firstSave.resolve();
                        if (board.revision === 2) clearSaved.resolve();
                    }
                    return res;
                },
            };

            await canvas.open({ instanceId: "inst-b2", input: { boardId: "b" } });
            await waitFor(instWriteStarted.promise, "instances.json write start");
            await updateBoard("inst-b1", { decisions: [{ id: "K1", text: "消去前の決定", confidence: "confirmed" }] });

            const closing = canvas.onClose();
            await waitFor(firstSave.promise, "first board save");
            await clearBoard("inst-b1");
            await waitFor(clearSaved.promise, "clear_board save");

            const [projectFolder] = (await readdir(dataDir)).filter((name) => /-[0-9a-f]{8}$/.test(name));
            const boardPath = join(dataDir, projectFolder, "boards", "b.json");
            const afterClear = JSON.parse(await readFile(boardPath, "utf8"));

            releaseInstWrite.resolve();
            await closing;
            delete globalThis.__sudoBoardTestFs;

            const afterClose = JSON.parse(await readFile(boardPath, "utf8"));
            console.log(JSON.stringify({
                afterClear: { revision: afterClear.revision, decisions: afterClear.decisions.length },
                afterClose: { revision: afterClose.revision, decisions: afterClose.decisions.length },
            }));
            process.exit(0);
        `;
        const singleEnv = { ...process.env, SUDO_BOARD_DATA_DIR: singleRepoDataDir, SUDO_BOARD_PROJECT_ROOT: repoA, SUDO_BOARD_PANEL_GRACE_MS: "0" };
        const { stdout: singleStdout } = await promisify(execFile)(process.execPath, ["--import", REGISTER_STUB_URL, "--input-type=module", "-e", singleScript], { env: singleEnv, cwd: elsewhere });
        const singleOut = JSON.parse(singleStdout.trim().split("\n").at(-1));
        assert.deepEqual(singleOut.afterClear, { revision: 2, decisions: 0 });
        assert.deepEqual(singleOut.afterClose, { revision: 2, decisions: 0 }, "onClose must not overwrite a cleared board with a stale reference");

        // Part B (P2-5 / P2-6): Full onClose flush of multiple dirty boards must complete before A -> B -> A switches or reads b3.
        const multiRepoDataDir = join(scratch, "data-multi");
        const multiScript = `
            import { basename } from "node:path";
            ${childSetup}
            const repoA = ${JSON.stringify(repoA)};
            const repoB = ${JSON.stringify(repoB)};

            await canvas.open({ instanceId: "inst-1", input: { boardId: "b1", title: "B1", root: repoA } });
            await canvas.open({ instanceId: "inst-2", input: { boardId: "b2", title: "B2", root: repoA } });
            await canvas.open({ instanceId: "inst-3", input: { boardId: "b3", title: "B3", root: repoA } });
            await canvas.onClose();

            const b1Started = defer();
            const releaseB1 = defer();
            const b2Started = defer();
            const releaseB2 = defer();
            const b3Started = defer();
            const releaseB3 = defer();
            const events = [];
            let b1Held = false;
            let b2Held = false;
            let b3Held = false;
            let b3Saved = false;
            let switchQueued = false;
            globalThis.__sudoBoardTestFs = {
                realpath(real, path) {
                    if (switchQueued) events.push("switch:root");
                    return real(path);
                },
                writeFile: async (realWriteFile, file, ...rest) => {
                    const name = basename(String(file));
                    if (!b1Held && name.startsWith("b1.json.")) {
                        b1Held = true;
                        events.push("b1:write-start");
                        b1Started.resolve();
                        await releaseB1.promise;
                    } else if (!b2Held && name.startsWith("b2.json.")) {
                        b2Held = true;
                        events.push("b2:write-start");
                        b2Started.resolve();
                        await releaseB2.promise;
                    } else if (!b3Held && name.startsWith("b3.json.")) {
                        b3Held = true;
                        events.push("b3:write-start");
                        b3Started.resolve();
                        await releaseB3.promise;
                    }
                    return realWriteFile(file, ...rest);
                },
                rename: async (realRename, src, dest) => {
                    const res = await realRename(src, dest);
                    const name = basename(String(dest));
                    if (name === "b1.json") events.push("b1:saved");
                    else if (name === "b2.json") events.push("b2:saved");
                    else if (name === "b3.json") {
                        b3Saved = true;
                        events.push("b3:saved");
                    }
                    return res;
                },
                readFile: async (realReadFile, file, ...rest) => {
                    if (switchQueued && basename(String(file)) === "b3.json") {
                        events.push(String(file).includes("repo-b-") ? "b3-b:read" : "b3-a:read");
                    }
                    return realReadFile(file, ...rest);
                },
            };

            await updateBoard("inst-1", { decisions: [{ id: "K1", text: "D1", confidence: "confirmed" }] });
            await updateBoard("inst-2", { decisions: [{ id: "K2", text: "D2", confidence: "confirmed" }] });
            await updateBoard("inst-3", { decisions: [{ id: "K3", text: "D3", confidence: "confirmed" }] });

            const closing = canvas.onClose();
            await waitFor(b1Started.promise, "b1 write start");

            let reopenASawB3Saved = null;
            switchQueued = true;
            const switchB = canvas.open({ instanceId: "inst-b", input: { boardId: "b3", title: "B3 in B", root: repoB } });
            const switchA = canvas.open({ instanceId: "inst-a-back", input: { boardId: "b3", root: repoA } }).then((res) => {
                reopenASawB3Saved = b3Saved;
                return res;
            });

            releaseB1.resolve();
            await waitFor(b2Started.promise, "b2 write start");
            releaseB2.resolve();
            await waitFor(b3Started.promise, "b3 write start");
            releaseB3.resolve();
            await Promise.all([closing, switchB, switchA]);
            delete globalThis.__sudoBoardTestFs;

            const backB3 = await getBoard("inst-a-back");
            await canvas.onClose();
            console.log(JSON.stringify({
                reopenASawB3Saved,
                events,
                b3Decisions: backB3.decisions.map((d) => d.id),
            }));
            process.exit(0);
        `;
        const multiEnv = { ...process.env, SUDO_BOARD_DATA_DIR: multiRepoDataDir, SUDO_BOARD_PANEL_GRACE_MS: "0" };
        delete multiEnv.SUDO_BOARD_PROJECT_ROOT;
        const { stdout: multiStdout } = await promisify(execFile)(process.execPath, ["--import", REGISTER_STUB_URL, "--input-type=module", "-e", multiScript], { env: multiEnv, cwd: elsewhere });
        const multiOut = JSON.parse(multiStdout.trim().split("\n").at(-1));
        const switchAt = multiOut.events.indexOf("switch:root");
        for (const id of ["b1", "b2", "b3"]) {
            const saved = multiOut.events.indexOf(id + ":saved");
            assert.ok(saved >= 0 && saved < switchAt, JSON.stringify(multiOut.events));
        }
        assert.equal(multiOut.reopenASawB3Saved, true);
        const b3SavedAt = multiOut.events.indexOf("b3:saved");
        const b3ReadBAt = multiOut.events.indexOf("b3-b:read");
        const b3ReadAAt = multiOut.events.indexOf("b3-a:read");
        assert.ok(b3SavedAt >= 0 && b3ReadBAt > b3SavedAt && b3ReadAAt > b3SavedAt, `expected b3:saved before subsequent b3 reads: ${JSON.stringify(multiOut.events)}`);
        assert.deepEqual(multiOut.b3Decisions, ["K3"], "reopening A must read the flushed decisions of the last dirty board");
    } finally {
        await rm(scratch, { recursive: true, force: true });
    }
});

test("in-flight approve-spec failure and submit success persist to the originating repository across a switch", async () => {
    const scratch = await mkdtemp(join(tmpdir(), "sudo-board-send-switch-"));
    try {
        const repoA = join(scratch, "repo-a");
        const repoB = join(scratch, "repo-b");
        const elsewhere = join(scratch, "elsewhere");
        const specRelPath = ".github/specs/ABC-1/spec.md";
        for (const dir of [join(repoA, ".git"), join(repoA, ".github", "specs", "ABC-1"), join(repoB, ".git"), elsewhere]) await mkdir(dir, { recursive: true });
        await writeFile(join(repoA, ".github", "specs", "ABC-1", "spec.md"), SPEC, "utf8");
        const script = `
            ${childSetup}
            const repoA = ${JSON.stringify(repoA)};
            const repoB = ${JSON.stringify(repoB)};
            const specRelPath = ${JSON.stringify(specRelPath)};
            const out = {};

            // Part A (P1-3): approve-spec fails after A -> B switch; Repo A must roll back to draft so retry works.
            const openedA1 = await canvas.open({ instanceId: "inst-a1", input: { boardId: "spec-demo", title: "Spec A", root: repoA } });
            const urlA1 = new URL(openedA1.url);
            await updateBoard("inst-a1", { spec: { path: specRelPath } });
            const draftRev = (await getBoard("inst-a1")).spec.rev;

            const approveStarted = defer();
            const approveRelease = defer();
            session.onSend = async () => {
                session.onSend = null;
                approveStarted.resolve();
                await approveRelease.promise;
                throw new Error("offline");
            };
            const approving = post(urlA1, "/api/approve-spec", { rev: draftRev });
            await waitFor(approveStarted.promise, "approve-spec send start");

            await canvas.open({ instanceId: "inst-b1", input: { boardId: "spec-demo", title: "Spec B", root: repoB } });
            approveRelease.resolve();
            out.failedApproveStatus = (await approving).status;
            out.sentAfterFailedApprove = session.sent.length;

            const openedA2 = await canvas.open({ instanceId: "inst-a2", input: { boardId: "spec-demo", root: repoA } });
            const urlA2 = new URL(openedA2.url);
            const backSpecA = await getBoard("inst-a2");
            out.specStatusAfterRollback = backSpecA.spec.status;
            out.specRevAfterRollback = backSpecA.spec.rev;

            const retryApprove = await post(urlA2, "/api/approve-spec", { rev: backSpecA.spec.rev });
            out.retryApproveStatus = retryApprove.status;
            out.retryApproveBody = await retryApprove.json();
            out.sentAfterRetryApprove = session.sent.length;

            // Part B (P2-1): submit succeeds after A -> B switch; sentKey must persist to Repo A so revisit cannot double-send.
            const openedA3 = await canvas.open({ instanceId: "inst-a3", input: { boardId: "ans-demo", title: "Ans A", root: repoA } });
            const urlA3 = new URL(openedA3.url);
            await updateBoard("inst-a3", {
                diagrams: [
                    { id: "S", kind: "S", mermaid: "flowchart TB\\n  a1 --> a2" },
                    { id: "U", kind: "U", mermaid: "flowchart TB\\n  u1 --> u2" },
                ],
                assumptions: [{ id: "A1", ref: "S", text: "A の仮定" }],
                questions: [{ id: "Q1", ref: "S", text: "A の質問", options: ["A-1", "A-2"] }],
            });
            const uRev = (await getBoard("inst-a3")).diagrams.find((d) => d.id === "U").rev;
            await post(urlA3, "/api/answer", { questionId: "Q1", choice: 0 });
            await post(urlA3, "/api/assumption", { id: "A1", status: "confirmed" });
            await post(urlA3, "/api/diagram-check", { id: "U", ok: true, rev: uRev });

            const sentBeforeSubmit = session.sent.length;
            const submitStarted = defer();
            const submitRelease = defer();
            session.onSend = async () => {
                session.onSend = null;
                submitStarted.resolve();
                await submitRelease.promise;
            };
            const submitting = post(urlA3, "/api/submit", {});
            await waitFor(submitStarted.promise, "submit send start");

            await canvas.open({ instanceId: "inst-b2", input: { boardId: "ans-demo", title: "Ans B", root: repoB } });
            submitRelease.resolve();
            out.submitAfterSwitchStatus = (await submitting).status;
            out.sentDeltaAfterSwitchSubmit = session.sent.length - sentBeforeSubmit;

            const openedA4 = await canvas.open({ instanceId: "inst-a4", input: { boardId: "ans-demo", root: repoA } });
            const urlA4 = new URL(openedA4.url);
            const backAnsA = await getBoard("inst-a4");
            out.pendingAfterRevisit = backAnsA.pendingUserInput;
            out.q1Unsent = backAnsA.questions[0].unsent;
            out.a1Unsent = backAnsA.assumptions[0].unsent;
            out.uUnsent = backAnsA.diagrams.find((d) => d.id === "U").unsent;

            const secondSubmit = await post(urlA4, "/api/submit", {});
            out.secondSubmitStatus = secondSubmit.status;
            out.sentDeltaAfterSecondSubmit = session.sent.length - sentBeforeSubmit;

            // With no dirty timer left, only the SDK acknowledgement can
            // schedule persistence. Release both final awaits in one turn.
            await post(urlA4, "/api/answer", { questionId: "Q1", choice: 1 });
            await canvas.onClose();
            const started = defer(), ack = defer(), checking = defer(), release = defer();
            const sdkSend = session.send;
            session.send = () => { started.resolve(); return ack.promise; };
            const last = post(urlA4, "/api/submit", {});
            await waitFor(started.promise, "last submit");
            globalThis.__sudoBoardTestFs = {
                async realpath(real, path) {
                    const value = await real(path);
                    if (value === ${JSON.stringify(await realpath(repoA))}) {
                        checking.resolve();
                        await release.promise;
                    }
                    return value;
                },
            };
            const leaving = canvas.open({ instanceId: "inst-b2", input: { root: repoB } });
            await waitFor(checking.promise, "last root check");
            release.resolve();
            ack.resolve();
            assert.equal((await last).status, 200);
            await leaving;
            session.send = sdkSend;
            delete globalThis.__sudoBoardTestFs;
            const back = await canvas.open({ instanceId: "inst-a4", input: { root: repoA } });
            assert.equal((await getBoard("inst-a4")).questions[0].unsent, false);
            assert.equal((await post(new URL(back.url), "/api/submit", {})).status, 409);
            await canvas.onClose();
            console.log(JSON.stringify(out));
            process.exit(0);
        `;
        const env = { ...process.env, SUDO_BOARD_DATA_DIR: join(scratch, "data"), SUDO_BOARD_PANEL_GRACE_MS: "0" };
        delete env.SUDO_BOARD_PROJECT_ROOT;
        const { stdout } = await promisify(execFile)(process.execPath, ["--import", REGISTER_STUB_URL, "--input-type=module", "-e", script], { env, cwd: elsewhere });
        const out = JSON.parse(stdout.trim().split("\n").at(-1));

        assert.equal(out.failedApproveStatus, 403);
        assert.equal(out.sentAfterFailedApprove, 0);
        assert.equal(out.specStatusAfterRollback, "draft", "failed approve-spec across a switch must restore draft in Repo A");
        assert.equal(out.specRevAfterRollback, 1);
        assert.equal(out.retryApproveStatus, 200);
        assert.deepEqual(out.retryApproveBody, { ok: true }, "re-approving after rollback must send rather than return already: true");
        assert.equal(out.sentAfterRetryApprove, 1);

        assert.equal(out.submitAfterSwitchStatus, 403);
        assert.equal(out.sentDeltaAfterSwitchSubmit, 1, "SDK received the prompt once");
        assert.deepEqual(out.pendingAfterRevisit, { answers: [], assumptions: [], diagrams: [] }, "sent items must not stay unsent on revisit");
        assert.deepEqual([out.q1Unsent, out.a1Unsent, out.uUnsent], [false, false, false]);
        assert.equal(out.secondSubmitStatus, 409, "revisiting Repo A must not allow re-sending already sent answers");
        assert.equal(out.sentDeltaAfterSecondSubmit, 1, "no duplicate prompt is sent");
    } finally {
        await rm(scratch, { recursive: true, force: true });
    }
});

test("stale send failures do not clear new repository agentActivity and rejected update_board does not persist partial edits", async () => {
    const scratch = await mkdtemp(join(tmpdir(), "sudo-board-activity-partial-"));
    try {
        const repoA = join(scratch, "repo-a");
        const repoB = join(scratch, "repo-b");
        const elsewhere = join(scratch, "elsewhere");
        const specRelPath = ".github/specs/ABC-9/spec.md";
        for (const dir of [join(repoA, ".git"), join(repoA, ".github", "specs", "ABC-9"), join(repoB, ".git"), elsewhere]) await mkdir(dir, { recursive: true });
        await writeFile(join(repoA, ".github", "specs", "ABC-9", "spec.md"), SPEC, "utf8");
        const script = `
            import { basename } from "node:path";
            ${childSetup}
            const repoA = ${JSON.stringify(repoA)};
            const repoB = ${JSON.stringify(repoB)};
            const specRelPath = ${JSON.stringify(specRelPath)};
            const out = {};

            // Part A (P2-2): A failed stale send from Repo A must not clear Repo B's busy/intent indicator.
            const openedA = await canvas.open({ instanceId: "inst-a1", input: { boardId: "act", title: "Act A", root: repoA } });
            const urlA = new URL(openedA.url);
            const failStarted = defer();
            const failRelease = defer();
            session.onSend = async () => {
                session.onSend = null;
                failStarted.resolve();
                await failRelease.promise;
                throw new Error("offline");
            };
            const failingSend = post(urlA, "/api/submit", { comment: "stale failure" });
            await waitFor(failStarted.promise, "stale fail send start");

            const openedB = await canvas.open({ instanceId: "inst-b1", input: { boardId: "act", title: "Act B", root: repoB } });
            const urlB = new URL(openedB.url);
            // Start a turn in Repo B (sendingBoards is empty here).
            session.emit("assistant.turn_start", { data: {} });
            session.emit("assistant.intent", { data: { intent: "repo-b/work.ts を編集中" } });

            failRelease.resolve();
            out.staleFailedSendStatus = (await failingSend).status;
            const bAfterFail = await (await fetch(urlB.origin + "/api/board?" + urlB.searchParams.toString())).json();
            out.bAgentAfterStaleFail = bAfterFail.agent;
            session.emit("session.idle");

            // Part B (P2-3): An update_board rejected during readSpecFile must not leave partial title/stage changes on Repo A.
            await canvas.open({ instanceId: "inst-p1", input: { boardId: "partial", title: "Original A", root: repoA } });
            await updateBoard("inst-p1", { stage: { current: "S", note: "元の工程" } });
            const origRev = (await getBoard("inst-p1")).revision;

            const specReadStarted = defer();
            const releaseSpecRead = defer();
            globalThis.__sudoBoardTestFs = {
                readFile: async (realReadFile, file, ...rest) => {
                    if (basename(String(file)) === "spec.md") {
                        delete globalThis.__sudoBoardTestFs;
                        specReadStarted.resolve();
                        await releaseSpecRead.promise;
                    }
                    return realReadFile(file, ...rest);
                },
            };
            const rejectedUpdate = updateBoard("inst-p1", {
                title: "Modified Title",
                stage: { current: "handoff", note: "変更後の工程" },
                spec: { path: specRelPath },
            });
            await waitFor(specReadStarted.promise, "spec.md read start");

            await canvas.open({ instanceId: "inst-pb", input: { boardId: "partial", title: "Partial B", root: repoB } });
            releaseSpecRead.resolve();
            out.rejectedUpdateResult = await rejectedUpdate;

            await canvas.open({ instanceId: "inst-p2", input: { boardId: "partial", root: repoA } });
            const backPartial = await getBoard("inst-p2");
            out.backPartial = {
                title: backPartial.title,
                stage: backPartial.stage,
                spec: backPartial.spec,
                revision: backPartial.revision,
                origRev,
            };

            await canvas.onClose();
            console.log(JSON.stringify(out));
            process.exit(0);
        `;
        const env = { ...process.env, SUDO_BOARD_DATA_DIR: join(scratch, "data"), SUDO_BOARD_PANEL_GRACE_MS: "0" };
        delete env.SUDO_BOARD_PROJECT_ROOT;
        const { stdout } = await promisify(execFile)(process.execPath, ["--import", REGISTER_STUB_URL, "--input-type=module", "-e", script], { env, cwd: elsewhere });
        const out = JSON.parse(stdout.trim().split("\n").at(-1));

        assert.equal(out.staleFailedSendStatus, 403);
        assert.equal(out.bAgentAfterStaleFail.busy, true, "a stale send failure must not clear the current repository's busy indicator");
        assert.equal(out.bAgentAfterStaleFail.intent, "repo-b/work.ts を編集中");

        assert.equal(out.rejectedUpdateResult.ok, false);
        assert.match(out.rejectedUpdateResult.error, /リポジトリが切り替わりました/);
        assert.equal(out.backPartial.title, "Original A", "rejected update_board must not persist partial title changes");
        assert.deepEqual(out.backPartial.stage, { current: "S", note: "元の工程" }, "rejected update_board must not persist partial stage changes");
        assert.equal(out.backPartial.spec, null);
        assert.equal(out.backPartial.revision, out.backPartial.origRev);
    } finally {
        await rm(scratch, { recursive: true, force: true });
    }
});

test("reopen and switch snapshots preserve delayed send outcomes and spec re-verification still rolls back failed approval", async () => {
    const scratch = await mkdtemp(join(tmpdir(), "sudo-board-delayed-reopen-"));
    try {
        const repoA = join(scratch, "repo-a");
        const repoB = join(scratch, "repo-b");
        const elsewhere = join(scratch, "elsewhere");
        const dataDir = join(scratch, "data");
        const specRelPath = ".github/specs/ABC-11/spec.md";
        for (const dir of [join(repoA, ".git"), join(repoA, ".github", "specs", "ABC-11"), join(repoB, ".git"), elsewhere]) await mkdir(dir, { recursive: true });
        await writeFile(join(repoA, ".github", "specs", "ABC-11", "spec.md"), SPEC, "utf8");
        await writeFile(join(repoA, "second.md"), SPEC, "utf8");
        const script = `
            import { readFile, readdir } from "node:fs/promises";
            import { basename, join } from "node:path";
            ${childSetup}
            const repoA = ${JSON.stringify(repoA)};
            const repoB = ${JSON.stringify(repoB)};
            const dataDir = ${JSON.stringify(dataDir)};
            const specRelPath = ${JSON.stringify(specRelPath)};
            const readRepoABoard = async (boardId) => {
                const folder = (await readdir(dataDir)).find((name) => name.startsWith("repo-a-"));
                return JSON.parse(await readFile(join(dataDir, folder, "boards", boardId + ".json"), "utf8"));
            };
            const out = {};

            // Part 1a (P1-1): Reopen A while delayed approve-spec failure rename is in flight.
            const openSpecA1 = await canvas.open({ instanceId: "sr-a1", input: { boardId: "spec-race", title: "Spec Race", root: repoA } });
            const urlSpecA1 = new URL(openSpecA1.url);
            await updateBoard("sr-a1", { spec: { path: specRelPath } });
            const approveStarted = defer();
            const approveRelease = defer();
            session.onSend = async () => {
                session.onSend = null;
                approveStarted.resolve();
                await approveRelease.promise;
                throw new Error("offline");
            };
            const approving = post(urlSpecA1, "/api/approve-spec", { rev: 1 });
            await waitFor(approveStarted.promise, "spec-race approve start");
            await canvas.open({ instanceId: "sr-b1", input: { boardId: "spec-race", title: "Spec B", root: repoB } });

            const specOrder = [];
            const instStarted = defer();
            const releaseInst = defer();
            const renameStarted = defer();
            const releaseRename = defer();
            let instHeld = false;
            let renameHeld = false;
            globalThis.__sudoBoardTestFs = {
                readFile: async (realReadFile, file, ...rest) => {
                    if (basename(String(file)) === "spec-race.json") {
                        // Record start order even when a racing read finishes after rename.
                        const index = specOrder.push("reading") - 1;
                        const data = await realReadFile(file, ...rest);
                        specOrder[index] = "read:" + JSON.parse(data).spec.status;
                        return data;
                    }
                    if (!instHeld && basename(String(file)) === "instances.json" && String(file).includes("repo-a-")) {
                        instHeld = true;
                        const data = await realReadFile(file, ...rest);
                        instStarted.resolve();
                        await releaseInst.promise;
                        return data;
                    }
                    return realReadFile(file, ...rest);
                },
                rename: async (realRename, src, dest) => {
                    if (!renameHeld && basename(String(dest)) === "spec-race.json" && String(dest).includes("repo-a-")) {
                        renameHeld = true;
                        renameStarted.resolve();
                        await releaseRename.promise;
                    }
                    await realRename(src, dest);
                    if (basename(String(dest)) === "spec-race.json") specOrder.push("saved");
                },
            };
            const reopeningA = canvas.open({ instanceId: "sr-a2", input: { boardId: "spec-race", root: repoA } }).then((res) => {
                specOrder.push("opened");
                return res;
            });
            await waitFor(instStarted.promise, "spec-race instances.json read");
            approveRelease.resolve();
            await waitFor(renameStarted.promise, "spec-race delayed rollback rename");
            releaseInst.resolve();
            // The map bytes are already in memory. Give open its continuation
            // while rename is still blocked, even on an instant filesystem.
            await new Promise(setImmediate);
            releaseRename.resolve();
            const [openSpecA2] = await Promise.all([reopeningA, approving]);
            out.specOrder = specOrder;
            delete globalThis.__sudoBoardTestFs;
            const urlSpecA2 = new URL(openSpecA2.url);
            out.specRaceDiskAfter = (await readRepoABoard("spec-race")).spec.status;
            out.specRaceLiveAfter = (await getBoard("sr-a2")).spec.status;
            await updateBoard("sr-a2", { title: "Spec Race Retitled" });
            await canvas.onClose();
            out.specRaceDiskAfterRetitle = (await readRepoABoard("spec-race")).spec.status;
            const sentBeforeRetry = session.sent.length;
            const retryRes = await post(urlSpecA2, "/api/approve-spec", { rev: 1 });
            out.specRaceRetryStatus = retryRes.status;
            out.specRaceRetryBody = await retryRes.json();
            out.specRaceRetrySentDelta = session.sent.length - sentBeforeRetry;

            // Part 1b (P1-1): Reopen A while delayed submit success rename is in flight.
            const openAnsA1 = await canvas.open({ instanceId: "ar-a1", input: { boardId: "ans-race", title: "Ans Race", root: repoA } });
            const urlAnsA1 = new URL(openAnsA1.url);
            await updateBoard("ar-a1", { questions: [{ id: "Q1", text: "質問1", options: ["選択肢A", "選択肢B"] }] });
            await post(urlAnsA1, "/api/answer", { questionId: "Q1", choice: 0 });
            const ansSendStarted = defer();
            const ansSendRelease = defer();
            session.onSend = async () => {
                session.onSend = null;
                ansSendStarted.resolve();
                await ansSendRelease.promise;
            };
            const ansSubmitting = post(urlAnsA1, "/api/submit", {});
            await waitFor(ansSendStarted.promise, "ans-race submit start");
            await canvas.open({ instanceId: "ar-b1", input: { boardId: "ans-race", title: "Ans B", root: repoB } });

            const ansOrder = [];
            const ansInstStarted = defer();
            const releaseAnsInst = defer();
            const ansRenameStarted = defer();
            const releaseAnsRename = defer();
            let ansInstHeld = false;
            let ansRenameHeld = false;
            globalThis.__sudoBoardTestFs = {
                readFile: async (realReadFile, file, ...rest) => {
                    if (basename(String(file)) === "ans-race.json") {
                        // Record start order even when a racing read finishes after rename.
                        const index = ansOrder.push("reading") - 1;
                        const data = await realReadFile(file, ...rest);
                        ansOrder[index] = "read:" + JSON.parse(data).questions[0].unsent;
                        return data;
                    }
                    if (!ansInstHeld && basename(String(file)) === "instances.json" && String(file).includes("repo-a-")) {
                        ansInstHeld = true;
                        const data = await realReadFile(file, ...rest);
                        ansInstStarted.resolve();
                        await releaseAnsInst.promise;
                        return data;
                    }
                    return realReadFile(file, ...rest);
                },
                rename: async (realRename, src, dest) => {
                    if (!ansRenameHeld && basename(String(dest)) === "ans-race.json" && String(dest).includes("repo-a-")) {
                        ansRenameHeld = true;
                        ansRenameStarted.resolve();
                        await releaseAnsRename.promise;
                    }
                    await realRename(src, dest);
                    if (basename(String(dest)) === "ans-race.json") ansOrder.push("saved");
                },
            };
            const reopeningAnsA = canvas.open({ instanceId: "ar-a2", input: { boardId: "ans-race", root: repoA } }).then((res) => {
                ansOrder.push("opened");
                return res;
            });
            await waitFor(ansInstStarted.promise, "ans-race instances.json read");
            ansSendRelease.resolve();
            await waitFor(ansRenameStarted.promise, "ans-race delayed sentKey rename");
            releaseAnsInst.resolve();
            await new Promise(setImmediate);
            releaseAnsRename.resolve();
            const [openAnsA2] = await Promise.all([reopeningAnsA, ansSubmitting]);
            out.ansOrder = ansOrder;
            delete globalThis.__sudoBoardTestFs;
            const urlAnsA2 = new URL(openAnsA2.url);
            out.ansRaceDiskUnsent = (await readRepoABoard("ans-race")).questions[0].unsent;
            out.ansRaceLiveUnsent = (await getBoard("ar-a2")).questions[0].unsent;
            await updateBoard("ar-a2", { title: "Ans Race Retitled" });
            await canvas.onClose();
            out.ansRaceDiskUnsentAfterRetitle = (await readRepoABoard("ans-race")).questions[0].unsent;
            out.ansRaceResendStatus = (await post(urlAnsA2, "/api/submit", {})).status;

            // Part 2 (P1-1b): A -> B -> A -> B with paused normal save + delayed failure + switch snapshot.
            for (const failureFirst of [true, false]) {
                const openSnapA1 = await canvas.open({ instanceId: "sn-a1", input: { boardId: "snap-race", title: "Snap 1", root: repoA } });
                const urlSnapA1 = new URL(openSnapA1.url);
                await updateBoard("sn-a1", { spec: { path: specRelPath } });
                const failure = holdSend(session, "offline");
                const snapApproving = post(urlSnapA1, "/api/approve-spec", { rev: 1 });
                await failure.started;
                await canvas.open({ instanceId: "sn-b1", input: { boardId: "snap-race", title: "Snap B1", root: repoB } });
                const openSnapA2 = await canvas.open({ instanceId: "sn-a2", input: { boardId: "snap-race", root: repoA } });
                const urlSnapA2 = new URL(openSnapA2.url);
                const sseSnapA2 = await openSse(urlSnapA2);
                await sseSnapA2.readUntil(/"boardId":"snap-race"/);

                const normalSaveStarted = defer();
                const releaseNormalSave = defer();
                let normalSaveHeld = false;
                globalThis.__sudoBoardTestFs = {
                    writeFile: async (realWriteFile, file, ...rest) => {
                        if (!normalSaveHeld && basename(String(file)).startsWith("snap-race.json.") && String(file).includes("repo-a-")) {
                            normalSaveHeld = true;
                            normalSaveStarted.resolve();
                            await releaseNormalSave.promise;
                        }
                        return realWriteFile(file, ...rest);
                    },
                };
                await updateBoard("sn-a2", { title: "Snap Normal Save" });
                await waitFor(normalSaveStarted.promise, "snap-race normal save");
                await updateBoard("sn-a2", { title: "Snap Latest Title" });
                // First apply the delayed failure to the live board while the older
                // save is blocked. The switch must capture the rollback as well.
                if (failureFirst) {
                    failure.release();
                    assert.equal((await waitFor(snapApproving, "live rollback")).status, 403);
                    assert.equal((await getBoard("sn-a2")).spec.status, "draft");
                }
                const switchSnapB2 = canvas.open({ instanceId: "sn-b2", input: { boardId: "snap-race", title: "Snap B2", root: repoB } });
                assert.ok(await sseSnapA2.waitClosed());
                if (!failureFirst) failure.release();
                releaseNormalSave.resolve();
                await Promise.all([switchSnapB2, snapApproving]);
                delete globalThis.__sudoBoardTestFs;
                const snapFinal = await readRepoABoard("snap-race");
                assert.equal(snapFinal.spec.status, "draft", "switch snapshot must not overwrite delayed rollback");
                assert.equal(snapFinal.title, "Snap Latest Title");
            }

            // Part 3 (P1-4): Spec re-verification (checkedAt/syncedRev only) does not disable failed approval rollback,
            // while an explicit revert + new chat confirmation is preserved.
            const openRvA1 = await canvas.open({ instanceId: "rv-a1", input: { boardId: "reverify", title: "Reverify", root: repoA } });
            const urlRvA1 = new URL(openRvA1.url);
            await updateBoard("rv-a1", { spec: { path: specRelPath } });
            const rvStarted = defer();
            const rvRelease = defer();
            session.onSend = async () => {
                session.onSend = null;
                rvStarted.resolve();
                await rvRelease.promise;
                throw new Error("offline");
            };
            const rvApproving = post(urlRvA1, "/api/approve-spec", { rev: 1 });
            await waitFor(rvStarted.promise, "reverify approve start");
            await canvas.open({ instanceId: "rv-b1", input: { boardId: "reverify", root: repoB } });
            const openRvA2 = await canvas.open({ instanceId: "rv-a2", input: { boardId: "reverify", root: repoA } });
            const urlRvA2 = new URL(openRvA2.url);
            await updateBoard("rv-a2", { spec: { path: specRelPath } });
            rvRelease.resolve();
            await rvApproving;
            out.reverifyLiveStatus = (await getBoard("rv-a2")).spec.status;
            await canvas.onClose();
            out.reverifyDiskStatus = (await readRepoABoard("reverify")).spec.status;
            const rvRetry = await post(urlRvA2, "/api/approve-spec", { rev: 1 });
            out.reverifyRetryBody = await rvRetry.json();

            const moved = await canvas.open({ instanceId: "move", input: { boardId: "move", root: repoA } });
            await updateBoard("move", { spec: { path: specRelPath } });
            const failure = holdSend(session, "network error");
            const confirming = post(new URL(moved.url), "/api/approve-spec", { rev: 1 });
            await failure.started;
            await canvas.open({ instanceId: "away", input: { root: repoB } });
            const back = await canvas.open({ instanceId: "move", input: { root: repoA } });
            await updateBoard("move", { spec: { path: "second.md" } });
            failure.release();
            assert.equal((await confirming).status, 403);
            await canvas.onClose();
            const restored = (await readRepoABoard("move")).spec;
            assert.deepEqual([restored.path, restored.status, restored.syncedRev, restored.pendingApprovalId],
                ["second.md", "draft", restored.rev, undefined]);
            assert.ok(restored.rev > 1);
            const success = holdSend(session);
            const retry = post(new URL(back.url), "/api/approve-spec", { rev: restored.rev });
            await success.started;
            await canvas.open({ instanceId: "away", input: { root: repoB } });
            success.release();
            assert.equal((await retry).status, 403);
            const approved = (await readRepoABoard("move")).spec;
            assert.equal(approved.status, "confirmed");
            assert.equal(approved.pendingApprovalId, undefined);

            const openRvcA1 = await canvas.open({ instanceId: "rvc-a1", input: { boardId: "reverify-chat", title: "Reverify Chat", root: repoA } });
            const urlRvcA1 = new URL(openRvcA1.url);
            await updateBoard("rvc-a1", { spec: { path: specRelPath } });
            const rvcStarted = defer();
            const rvcRelease = defer();
            session.onSend = async () => {
                session.onSend = null;
                rvcStarted.resolve();
                await rvcRelease.promise;
                throw new Error("offline");
            };
            const rvcApproving = post(urlRvcA1, "/api/approve-spec", { rev: 1 });
            await waitFor(rvcStarted.promise, "reverify-chat approve start");
            await canvas.open({ instanceId: "rvc-b1", input: { boardId: "reverify-chat", root: repoB } });
            await canvas.open({ instanceId: "rvc-a2", input: { boardId: "reverify-chat", root: repoA } });
            await updateBoard("rvc-a2", { spec: { status: "draft" } });
            const chatDraftRev = (await getBoard("rvc-a2")).spec.rev;
            await updateBoard("rvc-a2", { spec: { status: "confirmed", rev: chatDraftRev } });
            rvcRelease.resolve();
            await rvcApproving;
            const rvcFinal = (await getBoard("rvc-a2")).spec;
            out.reverifyChatKept = { status: rvcFinal.status, approvedBy: rvcFinal.approvedBy };

            await canvas.onClose();
            console.log(JSON.stringify(out));
            process.exit(0);
        `;
        const env = { ...process.env, SUDO_BOARD_DATA_DIR: dataDir, SUDO_BOARD_PANEL_GRACE_MS: "0" };
        delete env.SUDO_BOARD_PROJECT_ROOT;
        const { stdout } = await promisify(execFile)(process.execPath, ["--import", REGISTER_STUB_URL, "--input-type=module", "-e", script], { env, cwd: elsewhere });
        const out = JSON.parse(stdout.trim().split("\n").at(-1));

        assert.deepEqual(out.specOrder, ["read:confirmed", "saved", "read:draft", "opened"]);
        assert.equal(out.specRaceDiskAfter, "draft");
        assert.equal(out.specRaceLiveAfter, "draft");
        assert.equal(out.specRaceDiskAfterRetitle, "draft");
        assert.equal(out.specRaceRetryStatus, 200);
        assert.deepEqual(out.specRaceRetryBody, { ok: true });
        assert.equal(out.specRaceRetrySentDelta, 1);

        assert.deepEqual(out.ansOrder, ["read:true", "saved", "read:false", "opened"]);
        assert.equal(out.ansRaceDiskUnsent, false);
        assert.equal(out.ansRaceLiveUnsent, false);
        assert.equal(out.ansRaceDiskUnsentAfterRetitle, false);
        assert.equal(out.ansRaceResendStatus, 409);

        assert.equal(out.reverifyLiveStatus, "draft", "re-verification metadata update must not block failed approval rollback");
        assert.equal(out.reverifyDiskStatus, "draft");
        assert.deepEqual(out.reverifyRetryBody, { ok: true });
        assert.deepEqual(out.reverifyChatKept, { status: "confirmed", approvedBy: "chat" }, "genuine new chat approval must not be rolled back by an older failed board approval");
    } finally {
        await rm(scratch, { recursive: true, force: true });
    }
});

test("delayed sent keys do not match cleared or reworded items and in-flight sends block duplicate submits on revisit", async () => {
    const scratch = await mkdtemp(join(tmpdir(), "sudo-board-sent-guard-"));
    try {
        const repoA = join(scratch, "repo-a");
        const repoB = join(scratch, "repo-b");
        const elsewhere = join(scratch, "elsewhere");
        for (const dir of [join(repoA, ".git"), join(repoB, ".git"), elsewhere]) await mkdir(dir, { recursive: true });
        const script = `
            ${childSetup}
            const repoA = ${JSON.stringify(repoA)};
            const repoB = ${JSON.stringify(repoB)};
            const out = {};

            // Part 1a (P1-2): clear_board + recreated Q1/Q2/A1 must not inherit sentKey from an older send.
            const openA1 = await canvas.open({ instanceId: "cq-a1", input: { boardId: "clear-q", title: "Clear Q", root: repoA } });
            const urlA1 = new URL(openA1.url);
            await updateBoard("cq-a1", {
                questions: [
                    { id: "Q1", text: "旧質問1", options: ["旧0", "旧1"] },
                    { id: "Q2", text: "旧自由記述", options: ["A"] },
                ],
                assumptions: [{ id: "A1", text: "旧仮定" }],
            });
            await post(urlA1, "/api/answer", { questionId: "Q1", choice: 0 });
            await post(urlA1, "/api/answer", { questionId: "Q2", choice: null, other: "旧自由回答" });
            await post(urlA1, "/api/assumption", { id: "A1", status: "confirmed" });

            const send1Started = defer();
            const send1Release = defer();
            session.onSend = async () => {
                session.onSend = null;
                send1Started.resolve();
                await send1Release.promise;
            };
            const oldSubmit1 = post(urlA1, "/api/submit", {});
            await waitFor(send1Started.promise, "clear-q submit start");

            await canvas.open({ instanceId: "cq-b1", input: { boardId: "clear-q", root: repoB } });
            const openA2 = await canvas.open({ instanceId: "cq-a2", input: { boardId: "clear-q", root: repoA } });
            const urlA2 = new URL(openA2.url);
            await clearBoard("cq-a2");
            await updateBoard("cq-a2", {
                questions: [
                    { id: "Q1", text: "新質問1", options: ["新0", "新1"] },
                    { id: "Q2", text: "新自由記述", options: ["B"] },
                ],
                assumptions: [{ id: "A1", text: "新仮定" }],
            });
            await post(urlA2, "/api/answer", { questionId: "Q1", choice: 0 });
            await post(urlA2, "/api/assumption", { id: "A1", status: "confirmed" });

            send1Release.resolve();
            await oldSubmit1;
            const afterClear = await getBoard("cq-a2");
            out.afterClearQ1Unsent = afterClear.questions.find((q) => q.id === "Q1").unsent;
            out.afterClearQ2 = {
                answer: afterClear.questions.find((q) => q.id === "Q2").answer,
                sentKey: afterClear.questions.find((q) => q.id === "Q2").sentKey,
                unsent: afterClear.questions.find((q) => q.id === "Q2").unsent,
            };
            out.afterClearA1Unsent = afterClear.assumptions.find((a) => a.id === "A1").unsent;
            out.afterClearPendingAnswers = afterClear.pendingUserInput.answers.map((a) => a.id);

            // Part 1b (P1-2): Reworded question persisted on disk while away on B must also reject stale sentKey.
            const openRwA1 = await canvas.open({ instanceId: "rw-a1", input: { boardId: "reword-q", root: repoA } });
            const urlRwA1 = new URL(openRwA1.url);
            await updateBoard("rw-a1", { questions: [{ id: "Q1", text: "元の質問", options: ["A", "B"] }] });
            await post(urlRwA1, "/api/answer", { questionId: "Q1", choice: 0 });
            const rwStarted = defer();
            const rwRelease = defer();
            session.onSend = async () => {
                session.onSend = null;
                rwStarted.resolve();
                await rwRelease.promise;
            };
            const rwSubmit = post(urlRwA1, "/api/submit", {});
            await waitFor(rwStarted.promise, "reword-q submit start");
            await canvas.open({ instanceId: "rw-b1", input: { boardId: "reword-q", root: repoB } });
            const openRwA2 = await canvas.open({ instanceId: "rw-a2", input: { boardId: "reword-q", root: repoA } });
            const urlRwA2 = new URL(openRwA2.url);
            await updateBoard("rw-a2", { questions: [{ id: "Q1", text: "別の質問", options: ["C", "D"] }] });
            await post(urlRwA2, "/api/answer", { questionId: "Q1", choice: 0 });
            await canvas.open({ instanceId: "rw-b2", input: { boardId: "reword-q", root: repoB } });
            rwRelease.resolve();
            await rwSubmit;
            await canvas.open({ instanceId: "rw-a3", input: { boardId: "reword-q", root: repoA } });
            out.rewordedDiskQ1Unsent = (await getBoard("rw-a3")).questions[0].unsent;

            // Removal invalidates even identical replacements. A changed ref
            // invalidates the original send without needing a removal.
            const items = {
                questions: ["removed", "moved", "restored"].map(id => ({ id, ref: "S", text: id, options: ["yes"] })),
                assumptions: ["removed", "moved", "restored"].map(id => ({ id, ref: "S", text: id })),
            };
            await updateBoard("rw-a3", items);
            const answer = async (url, id) => {
                await post(url, "/api/answer", { questionId: id, choice: 0 });
                await post(url, "/api/assumption", { id, status: "confirmed" });
            };
            const origin = new URL((await canvas.open({ instanceId: "rw-a3", input: {} })).url);
            for (const id of ["removed", "moved", "restored"]) await answer(origin, id);
            const held = holdSend(session);
            const sending = post(origin, "/api/submit", {});
            await held.started;
            await canvas.open({ instanceId: "rw-b2", input: { root: repoB } });
            const back = new URL((await canvas.open({ instanceId: "rw-a3", input: { root: repoA } })).url);
            await updateBoard("rw-a3", { remove: { questions: ["removed"], assumptions: ["removed"] } });
            await updateBoard("rw-a3", {
                questions: [items.questions[0], { id: "moved", ref: "U" }],
                assumptions: [items.assumptions[0], { id: "moved", ref: "U" }],
            });
            await updateBoard("rw-a3", {
                questions: [{ id: "restored", options: ["no"] }],
                assumptions: [{ id: "restored", text: "changed" }],
            });
            await updateBoard("rw-a3", { questions: [items.questions[2]], assumptions: [items.assumptions[2]] });
            const moved = await getBoard("rw-a3");
            assert.equal(moved.assumptions.find(a => a.id === "moved").status, "hypothesis");
            assert.equal(moved.questions.find(q => q.id === "moved").answer, null);
            await answer(back, "moved");
            await answer(back, "restored");
            await answer(back, "removed");
            await canvas.open({ instanceId: "rw-b2", input: { root: repoB } });
            held.release();
            await sending;
            await canvas.open({ instanceId: "rw-a3", input: { root: repoA } });
            const pending = (await getBoard("rw-a3")).pendingUserInput;
            for (const list of [pending.answers, pending.assumptions]) {
                assert.deepEqual(list.map(item => item.id).sort(), ["moved", "removed", "restored"]);
            }

            // Part 2 (P2-1): Returning to A before A's old send finishes refuses duplicate submit, while B is unblocked.
            const openDupA1 = await canvas.open({ instanceId: "dup-a1", input: { boardId: "dup-send", root: repoA } });
            const urlDupA1 = new URL(openDupA1.url);
            await updateBoard("dup-a1", { questions: [{ id: "Q1", text: "重複防止", options: ["はい", "いいえ"] }] });
            await post(urlDupA1, "/api/answer", { questionId: "Q1", choice: 0 });
            const sentBeforeDup = session.sent.length;
            const dupStarted = defer();
            const dupRelease = defer();
            session.onSend = async () => {
                session.onSend = null;
                dupStarted.resolve();
                await dupRelease.promise;
            };
            const firstA = post(urlDupA1, "/api/submit", {});
            await waitFor(dupStarted.promise, "dup-send start");

            const openDupB = await canvas.open({ instanceId: "dup-b", input: { boardId: "dup-send", root: repoB } });
            const urlDupB = new URL(openDupB.url);
            out.dupRepoBStatus = (await post(urlDupB, "/api/submit", { comment: "repo B comment" })).status;

            const openDupA2 = await canvas.open({ instanceId: "dup-a2", input: { boardId: "dup-send", root: repoA } });
            const urlDupA2 = new URL(openDupA2.url);
            out.dupRevisitAStatus = (await post(urlDupA2, "/api/submit", {})).status;

            dupRelease.resolve();
            out.dupFirstAStatus = (await firstA).status;
            const dupPromptsForA = session.sent.slice(sentBeforeDup).filter((m) => m.prompt.includes("重複防止"));
            out.dupAPromptCount = dupPromptsForA.length;
            out.dupAAfterSettledUnsent = (await getBoard("dup-a2")).questions[0].unsent;

            await canvas.onClose();
            console.log(JSON.stringify(out));
            process.exit(0);
        `;
        const env = { ...process.env, SUDO_BOARD_DATA_DIR: join(scratch, "data"), SUDO_BOARD_PANEL_GRACE_MS: "0" };
        delete env.SUDO_BOARD_PROJECT_ROOT;
        const { stdout } = await promisify(execFile)(process.execPath, ["--import", REGISTER_STUB_URL, "--input-type=module", "-e", script], { env, cwd: elsewhere });
        const out = JSON.parse(stdout.trim().split("\n").at(-1));

        assert.equal(out.afterClearQ1Unsent, true, "recreated Q1 after clear_board must remain unsent");
        assert.deepEqual(out.afterClearQ2, { answer: null, sentKey: "", unsent: false }, "old free-text answer must not revive in sentKey of a recreated unanswered question");
        assert.equal(out.afterClearA1Unsent, true);
        assert.deepEqual(out.afterClearPendingAnswers, ["Q1"]);
        assert.equal(out.rewordedDiskQ1Unsent, true, "reworded question on disk must not accept stale sentKey");

        assert.equal(out.dupRepoBStatus, 200, "in-flight send in Repo A must not block Repo B");
        assert.equal(out.dupRevisitAStatus, 409, "revisiting Repo A while old send is still in flight must refuse duplicate submit");
        assert.equal(out.dupFirstAStatus, 403);
        assert.equal(out.dupAPromptCount, 1, "SDK must receive only one prompt for Repo A");
        assert.equal(out.dupAAfterSettledUnsent, false);
    } finally {
        await rm(scratch, { recursive: true, force: true });
    }
});

test("actions wait for persisted instanceId map restoration before resolving boardId", async () => {
    const scratch = await mkdtemp(join(tmpdir(), "sudo-board-instance-ready-"));
    try {
        const repoA = join(scratch, "repo-a");
        const repoB = join(scratch, "repo-b");
        const elsewhere = join(scratch, "elsewhere");
        const isolatedDataDir = join(scratch, "data");
        for (const dir of [join(repoA, ".git"), join(repoB, ".git"), elsewhere]) await mkdir(dir, { recursive: true });
        const env = { ...process.env, SUDO_BOARD_DATA_DIR: isolatedDataDir, SUDO_BOARD_PANEL_GRACE_MS: "0" };
        delete env.SUDO_BOARD_PROJECT_ROOT;

        // Process 1: persist "alias" -> "demo" and create a distinct board named "alias" in Repo A.
        const setupScript = `
            ${childSetup}
            const repoA = ${JSON.stringify(repoA)};
            await canvas.open({ instanceId: "alias", input: { boardId: "demo", title: "Demo A", root: repoA } });
            await updateBoard("alias", { decisions: [{ id: "KD1", text: "demo decision", confidence: "confirmed" }] });
            await canvas.open({ instanceId: "direct", input: { boardId: "alias", title: "Alias Board", root: repoA } });
            await updateBoard("direct", { decisions: [{ id: "KA1", text: "alias decision", confidence: "confirmed" }] });
            await canvas.onClose();
            process.exit(0);
        `;
        await promisify(execFile)(process.execPath, ["--import", REGISTER_STUB_URL, "--input-type=module", "-e", setupScript], { env, cwd: elsewhere });

        // Open explicitly reassigns the restored alias. Clearing during the
        // map read must use the new assignment, leaving demo intact.
        const reassign = `
            ${childSetup}
            const repoA = ${JSON.stringify(repoA)};
            await canvas.open({ instanceId: "b", input: { root: ${JSON.stringify(repoB)} } });
            const started = defer(), release = defer();
            globalThis.__sudoBoardTestFs = {
                async readFile(real, file, ...args) {
                    if (file.endsWith("instances.json")) {
                        started.resolve();
                        await release.promise;
                    }
                    return real(file, ...args);
                },
            };
            const opening = canvas.open({ instanceId: "alias", input: { boardId: "next", root: repoA } });
            await waitFor(started.promise, "map restoration");
            const clearing = clearBoard("alias");
            release.resolve();
            await opening;
            assert.ok((await clearing).ok);
            assert.equal((await getBoard("alias")).boardId, "next");
            assert.equal((await getBoard("alias")).revision, 1);
            await canvas.open({ instanceId: "alias", input: { boardId: "demo" } });
            assert.equal((await getBoard("alias")).decisions[0].id, "KD1");
            await canvas.onClose();
            process.exit(0);
        `;
        await promisify(execFile)(process.execPath, ["--import", REGISTER_STUB_URL, "--input-type=module", "-e", reassign], { env, cwd: elsewhere });

        // Process 2: switch B -> A with instances.json read paused; clear_board("alias") must wait and clear "demo", not "alias".
        const raceScript = `
            import { basename } from "node:path";
            ${childSetup}
            const repoA = ${JSON.stringify(repoA)};
            const repoB = ${JSON.stringify(repoB)};

            await canvas.open({ instanceId: "inst-b", input: { boardId: "demo", title: "Demo B", root: repoB } });

            // Neither an I/O failure nor malformed data authorizes a fallback
            // to the separate board named "alias".
            for (const data of [null, "[]"]) {
                globalThis.__sudoBoardTestFs = {
                    async readFile(real, file, ...args) {
                        if (basename(file) !== "instances.json") return real(file, ...args);
                        if (data) return data;
                        throw Object.assign(new Error("I/O"), { code: "EIO" });
                    },
                };
                await assert.rejects(canvas.open({ instanceId: "alias", input: { boardId: "other", root: repoA } }), /対応表/);
                assert.match((await clearBoard("alias")).error, /対応表/);
            }
            const order = [];
            const instStarted = defer();
            const releaseInst = defer();
            let held = false;
            globalThis.__sudoBoardTestFs = {
                readFile: async (realReadFile, file, ...rest) => {
                    if (!held && basename(String(file)) === "instances.json" && String(file).includes("repo-a-")) {
                        held = true;
                        instStarted.resolve();
                        await releaseInst.promise;
                        const map = await realReadFile(file, ...rest);
                        order.push("map");
                        return map;
                    }
                    if (["alias.json", "demo.json"].includes(basename(String(file)))) order.push(basename(String(file)));
                    return realReadFile(file, ...rest);
                },
            };

            const openingA = canvas.open({ instanceId: "inst-a", input: { boardId: "other", root: repoA } });
            await waitFor(instStarted.promise, "repo A instances.json read");

            const clearing = clearBoard("alias").then((res) => {
                order.push("cleared");
                return res;
            });
            releaseInst.resolve();
            const [, clearRes] = await Promise.all([openingA, clearing]);
            delete globalThis.__sudoBoardTestFs;

            const demoBoard = await getBoard("alias");
            await canvas.open({ instanceId: "check-alias", input: { boardId: "alias", root: repoA } });
            const aliasBoard = await getBoard("check-alias");
            await canvas.onClose();
            console.log(JSON.stringify({
                order,
                clearResOk: clearRes.ok,
                demoBoardId: demoBoard.boardId,
                demoDecisions: demoBoard.decisions.map((d) => d.id),
                aliasDecisions: aliasBoard.decisions.map((d) => d.id),
            }));
            process.exit(0);
        `;
        const { stdout } = await promisify(execFile)(process.execPath, ["--import", REGISTER_STUB_URL, "--input-type=module", "-e", raceScript], { env, cwd: elsewhere });
        const out = JSON.parse(stdout.trim().split("\n").at(-1));

        assert.deepEqual(out.order, ["map", "demo.json", "cleared"]);
        assert.equal(out.clearResOk, true);
        assert.equal(out.demoBoardId, "demo");
        assert.deepEqual(out.demoDecisions, [], "alias resolves to demo and clears demo");
        assert.deepEqual(out.aliasDecisions, ["KA1"], "distinct board named alias must not be erased during map restoration");
    } finally {
        await rm(scratch, { recursive: true, force: true });
    }
});

test("request-spec preserves same-process revisit state and onClose flushes late saves without starving open", async () => {
    const scratch = await mkdtemp(join(tmpdir(), "sudo-board-reqspec-close-"));
    try {
        const repoA = join(scratch, "repo-a");
        const repoB = join(scratch, "repo-b");
        const elsewhere = join(scratch, "elsewhere");
        const dataDir = join(scratch, "data");
        const specRelPath = ".github/specs/ABC-20/spec.md";
        for (const dir of [join(repoA, ".git"), join(repoA, ".github", "specs", "ABC-20"), join(repoB, ".git"), elsewhere]) await mkdir(dir, { recursive: true });
        await writeFile(join(repoA, ".github", "specs", "ABC-20", "spec.md"), SPEC, "utf8");
        const script = `
            import { readFile, readdir } from "node:fs/promises";
            import { basename, join } from "node:path";
            ${childSetup}
            const repoA = ${JSON.stringify(repoA)};
            const repoB = ${JSON.stringify(repoB)};
            const dataDir = ${JSON.stringify(dataDir)};
            const specRelPath = ${JSON.stringify(specRelPath)};
            const readyInput = {
                diagrams: [
                    { id: "S", kind: "S", mermaid: "flowchart TB\\n  a --> b" },
                    { id: "U", kind: "U", mermaid: "flowchart LR\\n  a --> b" },
                ],
                assumptions: [
                    { id: "AS", ref: "S", text: "社員が使う", status: "confirmed" },
                    { id: "AU", ref: "U", text: "社員が申請する", status: "confirmed" },
                ],
                decisions: [{ id: "K1", text: "画面から申請する", confidence: "confirmed" }],
            };
            const readRepoABoard = async (boardId) => {
                const folder = (await readdir(dataDir)).find((name) => name.startsWith("repo-a-"));
                return JSON.parse(await readFile(join(dataDir, folder, "boards", boardId + ".json"), "utf8"));
            };
            const out = {};

            // Part 1a (P2-2): Delayed request-spec success stays requested on revisit and rejects duplicate requests.
            const openReqA1 = await canvas.open({ instanceId: "req-a1", input: { boardId: "req-ok", root: repoA } });
            const urlReqA1 = new URL(openReqA1.url);
            await updateBoard("req-a1", readyInput);
            const sentBeforeReq = session.sent.length;
            const req1Started = defer();
            const req1Release = defer();
            session.onSend = async () => {
                session.onSend = null;
                req1Started.resolve();
                await req1Release.promise;
            };
            const req1 = post(urlReqA1, "/api/request-spec", { jira: "ABC-10" });
            await waitFor(req1Started.promise, "request-spec ok start");
            await canvas.open({ instanceId: "req-b1", input: { boardId: "req-ok", root: repoB } });
            req1Release.resolve();
            await req1;
            const openReqA2 = await canvas.open({ instanceId: "req-a2", input: { boardId: "req-ok", root: repoA } });
            const urlReqA2 = new URL(openReqA2.url);
            out.reqOkRevisitState = (await getBoard("req-a2")).specRequest?.state ?? null;
            out.reqOkDuplicateStatus = (await post(urlReqA2, "/api/request-spec", { jira: "ABC-10" })).status;
            out.reqOkSentCount = session.sent.length - sentBeforeReq;

            await canvas.open({ instanceId: "idle-b", input: { root: repoB } });
            session.emit("session.idle");
            const back = await canvas.open({ instanceId: "idle-a", input: { boardId: "req-ok", root: repoA } });
            assert.equal((await getBoard("idle-a")).specRequest, null);
            assert.equal((await post(new URL(back.url), "/api/request-spec", { jira: "ABC-10" })).status, 200);

            // An idle result joins a cold board read. Closing must include
            // the resulting save even though no save timer exists yet.
            await getBoard("idle-a");
            await canvas.open({ instanceId: "idle-b", input: { root: repoB } });
            await canvas.open({ instanceId: "other-a", input: { root: repoA } });
            await canvas.onClose();
            const loading = defer(), releaseLoad = defer();
            globalThis.__sudoBoardTestFs = {
                async readFile(real, file, ...args) {
                    if (basename(file) === "req-ok.json") {
                        loading.resolve();
                        await releaseLoad.promise;
                    }
                    return real(file, ...args);
                },
            };
            const reading = getBoard("req-ok");
            await waitFor(loading.promise, "cold request read");
            session.emit("session.idle");
            const closing = canvas.onClose();
            releaseLoad.resolve();
            await waitFor(closing, "save joined to read");
            assert.equal((await readRepoABoard("req-ok")).specRequest, null);
            assert.equal((await reading).specRequest, null);
            delete globalThis.__sudoBoardTestFs;

            const urlShort = new URL((await canvas.open({ instanceId: "short", input: { boardId: "short" } })).url);
            await updateBoard("short", readyInput);
            const short = holdSend(session);
            const shortRequest = post(urlShort, "/api/request-spec", { jira: "ABC-12" });
            await short.started;
            assert.equal((await getBoard("short")).specRequest.state, "requested");
            await canvas.open({ instanceId: "idle-b", input: { root: repoB } });
            session.emit("session.idle");
            short.release();
            await shortRequest;
            await canvas.open({ instanceId: "short", input: { root: repoA } });
            assert.equal((await getBoard("short")).specRequest, null);

            // Part 1b (P2-2): Delayed request-spec failure after revisiting A restores prior agent "生成不可".
            const openReqFA1 = await canvas.open({ instanceId: "reqf-a1", input: { boardId: "req-fail", root: repoA } });
            const urlReqFA1 = new URL(openReqFA1.url);
            await updateBoard("reqf-a1", readyInput);
            await updateBoard("reqf-a1", { specRequest: { result: "unavailable", reasons: ["O が未作成です"] } });
            const reqFStarted = defer();
            const reqFRelease = defer();
            session.onSend = async () => {
                session.onSend = null;
                reqFStarted.resolve();
                await reqFRelease.promise;
                throw new Error("offline");
            };
            const reqFail = post(urlReqFA1, "/api/request-spec", { jira: "ABC-11" });
            await waitFor(reqFStarted.promise, "request-spec fail start");
            await canvas.open({ instanceId: "reqf-b1", input: { boardId: "req-fail", root: repoB } });
            await canvas.open({ instanceId: "reqf-a2", input: { boardId: "req-fail", root: repoA } });
            reqFRelease.resolve();
            await reqFail;
            const restoredReq = (await getBoard("reqf-a2")).specRequest;
            out.reqFailRestored = restoredReq ? { state: restoredReq.state, by: restoredReq.by, reasons: restoredReq.reasons } : null;

            // Part 2a (P2-3): onClose flushes saveTimers scheduled while waiting on pendingWrites (instances.json).
            const openClA1 = await canvas.open({ instanceId: "cl-a1", input: { boardId: "close-late", root: repoA } });
            const urlClA1 = new URL(openClA1.url);
            await updateBoard("cl-a1", { spec: { path: specRelPath } });
            const clApproveStarted = defer();
            const clApproveRelease = defer();
            session.onSend = async () => {
                session.onSend = null;
                clApproveStarted.resolve();
                await clApproveRelease.promise;
                throw new Error("offline");
            };
            const clApproving = post(urlClA1, "/api/approve-spec", { rev: 1 });
            await waitFor(clApproveStarted.promise, "close-late approve start");
            await canvas.open({ instanceId: "cl-b1", input: { boardId: "close-late", root: repoB } });

            const clInstStarted = defer();
            const releaseClInst = defer();
            let clInstHeld = false;
            globalThis.__sudoBoardTestFs = {
                writeFile: async (realWriteFile, file, ...rest) => {
                    if (!clInstHeld && basename(String(file)).startsWith("instances.json.") && String(file).includes("repo-a-")) {
                        clInstHeld = true;
                        clInstStarted.resolve();
                        await releaseClInst.promise;
                    }
                    return realWriteFile(file, ...rest);
                },
            };
            await canvas.open({ instanceId: "cl-a2", input: { boardId: "close-late", root: repoA } });
            await waitFor(clInstStarted.promise, "close-late instances.json write");
            const closing1 = canvas.onClose();
            clApproveRelease.resolve();
            await clApproving;
            releaseClInst.resolve();
            await closing1;
            delete globalThis.__sudoBoardTestFs;
            out.closeLateDiskStatus = (await readRepoABoard("close-late")).spec.status;
            out.closeLateLiveStatus = (await getBoard("cl-a2")).spec.status;

            // Part 2b (P2-3): Continuous updates during onClose yield to a waiting open() after one flush pass,
            // while still persisting the latest update via adoptRoot.
            await canvas.open({ instanceId: "cont-a", input: { boardId: "cont", title: "Initial", root: repoA } });
            await canvas.onClose();
            const w1Started = defer();
            const releaseW1 = defer();
            let w1Held = false;
            let switchStarted = false;
            let writesBeforeSwitch = 0;
            globalThis.__sudoBoardTestFs = {
                realpath(real, path) {
                    if (path === repoB) switchStarted = true;
                    return real(path);
                },
                writeFile: async (realWriteFile, file, ...rest) => {
                    const name = basename(String(file));
                    if (name.startsWith("cont.json.") && String(file).includes("repo-a-")) {
                        if (!switchStarted) writesBeforeSwitch += 1;
                        if (!w1Held) {
                            w1Held = true;
                            w1Started.resolve();
                            await releaseW1.promise;
                        }
                    }
                    return realWriteFile(file, ...rest);
                },
            };
            await updateBoard("cont-a", { title: "Pass 1" });
            const contClosing = canvas.onClose().then(async () => { out.titleAtClose = (await readRepoABoard("cont")).title; });
            await waitFor(w1Started.promise, "cont first write");
            const contSwitchB = canvas.open({ instanceId: "cont-b", input: { boardId: "cont", title: "Cont B", root: repoB } });
            await updateBoard("cont-a", { title: "During Close" });
            releaseW1.resolve();
            await Promise.all([contClosing, contSwitchB]);
            delete globalThis.__sudoBoardTestFs;
            out.writesBeforeSwitch = writesBeforeSwitch;
            out.contFinalDiskTitle = (await readRepoABoard("cont")).title;

            await canvas.onClose();
            console.log(JSON.stringify(out));
            process.exit(0);
        `;
        const env = { ...process.env, SUDO_BOARD_DATA_DIR: dataDir, SUDO_BOARD_PANEL_GRACE_MS: "0" };
        delete env.SUDO_BOARD_PROJECT_ROOT;
        const { stdout } = await promisify(execFile)(process.execPath, ["--import", REGISTER_STUB_URL, "--input-type=module", "-e", script], { env, cwd: elsewhere });
        const out = JSON.parse(stdout.trim().split("\n").at(-1));

        assert.equal(out.reqOkRevisitState, "requested", "same-process revisit must preserve active request-spec");
        assert.equal(out.reqOkDuplicateStatus, 409, "duplicate request-spec after revisit must be refused");
        assert.equal(out.reqOkSentCount, 1);
        assert.deepEqual(out.reqFailRestored, { state: "unavailable", by: "agent", reasons: ["O が未作成です"] }, "failed request-spec after revisit must restore prior agent unavailable state");

        assert.equal(out.closeLateLiveStatus, "draft");
        assert.equal(out.closeLateDiskStatus, "draft", "first onClose must flush saves scheduled while waiting on pendingWrites");
        assert.equal(out.titleAtClose, "During Close");
        assert.equal(out.writesBeforeSwitch, 1, "onClose must yield to a queued open() after completing its flush pass");
        assert.equal(out.contFinalDiskTitle, "During Close", "updates scheduled during onClose must still persist before switching");
    } finally {
        await rm(scratch, { recursive: true, force: true });
    }
});

test("update_board detects concurrent updates or clear during spec read, and two failed sends clear busy", async () => {
    const scratch = await mkdtemp(join(tmpdir(), "sudo-board-conflict-busy-"));
    try {
        const repoA = join(scratch, "repo-a");
        const elsewhere = join(scratch, "elsewhere");
        const specRelPath = ".github/specs/ABC-30/spec.md";
        for (const dir of [join(repoA, ".git"), join(repoA, ".github", "specs", "ABC-30"), elsewhere]) await mkdir(dir, { recursive: true });
        await writeFile(join(repoA, ".github", "specs", "ABC-30", "spec.md"), SPEC, "utf8");
        const script = `
            import { basename } from "node:path";
            ${childSetup}
            const repoA = ${JSON.stringify(repoA)};
            const specRelPath = ${JSON.stringify(specRelPath)};
            const out = {};

            // Part 1a (P2-4): Earlier update_board reading spec.md must not overwrite a later update_board.
            await canvas.open({ instanceId: "u-inst", input: { boardId: "upd-race", title: "Start", root: repoA } });
            const r1Started = defer();
            const r1Release = defer();
            globalThis.__sudoBoardTestFs = {
                readFile: async (realReadFile, file, ...rest) => {
                    if (basename(String(file)) === "spec.md") {
                        delete globalThis.__sudoBoardTestFs;
                        r1Started.resolve();
                        await r1Release.promise;
                    }
                    return realReadFile(file, ...rest);
                },
            };
            const u1 = updateBoard("u-inst", { title: "Earlier", stage: { current: "S" }, spec: { path: specRelPath } });
            await waitFor(r1Started.promise, "u1 spec.md read");
            const u2Res = await updateBoard("u-inst", { title: "Later", stage: { current: "U" } });
            r1Release.resolve();
            const u1Res = await u1;
            const afterU = await getBoard("u-inst");
            out.u1Ok = u1Res.ok;
            out.u2Ok = u2Res.ok;
            out.afterUTitle = afterU.title;
            out.afterUStage = afterU.stage.current;
            out.afterUSpec = afterU.spec;

            // Part 1b (P2-4): Earlier update_board reading spec.md must not apply onto a board cleared meanwhile.
            await canvas.open({ instanceId: "uc-inst", input: { boardId: "upd-clear", title: "Clear Target", root: repoA } });
            const r2Started = defer();
            const r2Release = defer();
            globalThis.__sudoBoardTestFs = {
                readFile: async (realReadFile, file, ...rest) => {
                    if (basename(String(file)) === "spec.md") {
                        delete globalThis.__sudoBoardTestFs;
                        r2Started.resolve();
                        await r2Release.promise;
                    }
                    return realReadFile(file, ...rest);
                },
            };
            const uc1 = updateBoard("uc-inst", {
                decisions: [{ id: "K1", text: "古い決定", confidence: "confirmed" }],
                spec: { path: specRelPath },
            });
            await waitFor(r2Started.promise, "uc1 spec.md read");
            const clearRes = await clearBoard("uc-inst");
            r2Release.resolve();
            const uc1Res = await uc1;
            const afterClear = await getBoard("uc-inst");
            out.uc1Ok = uc1Res.ok;
            out.clearOk = clearRes.ok;
            out.afterClearDecisions = afterClear.decisions.length;
            out.afterClearSpec = afterClear.spec;

            // Part 2 (P2-5): Two concurrent failed sends in the same generation must clear agentActivity.busy.
            const openB1 = await canvas.open({ instanceId: "bf-1", input: { boardId: "busy-fail-1", root: repoA } });
            const openB2 = await canvas.open({ instanceId: "bf-2", input: { boardId: "busy-fail-2", root: repoA } });
            const urlB1 = new URL(openB1.url);
            const urlB2 = new URL(openB2.url);
            const agentOf = async (url) => (await (await fetch(url.origin + "/api/board?" + url.searchParams.toString())).json()).agent;

            const sentBefore = session.sent.length;
            const s1Started = defer();
            const s1Release = defer();
            const s2Started = defer();
            const s2Release = defer();
            let sendIdx = 0;
            session.onSend = async () => {
                const idx = ++sendIdx;
                if (idx === 1) {
                    s1Started.resolve();
                    await s1Release.promise;
                    throw new Error("request timed out");
                }
                session.onSend = null;
                s2Started.resolve();
                await s2Release.promise;
                throw new Error("request timed out");
            };
            const p1 = post(urlB1, "/api/submit", { comment: "first fail" });
            await waitFor(s1Started.promise, "first failing send");
            const p2 = post(urlB2, "/api/submit", { comment: "second fail" });
            await waitFor(s2Started.promise, "second failing send");

            s1Release.resolve();
            out.fail1Status = (await p1).status;
            out.busyAfterFirstFail = (await agentOf(urlB1)).busy;

            s2Release.resolve();
            out.fail2Status = (await p2).status;
            out.busyAfterSecondFail = (await agentOf(urlB1)).busy;
            out.failedSendsDelivered = session.sent.length - sentBefore;

            // An active SDK turn stays busy even if a board send fails, until session.idle arrives.
            session.emit("assistant.turn_start", { data: {} });
            session.failWith = "request timed out";
            out.failDuringTurnStatus = (await post(urlB1, "/api/submit", { comment: "during turn" })).status;
            session.failWith = null;
            out.busyDuringTurnAfterFail = (await agentOf(urlB1)).busy;
            session.emit("session.idle");
            out.busyAfterIdle = (await agentOf(urlB1)).busy;

            await canvas.onClose();
            console.log(JSON.stringify(out));
            process.exit(0);
        `;
        const env = { ...process.env, SUDO_BOARD_DATA_DIR: join(scratch, "data"), SUDO_BOARD_PANEL_GRACE_MS: "0" };
        delete env.SUDO_BOARD_PROJECT_ROOT;
        const { stdout } = await promisify(execFile)(process.execPath, ["--import", REGISTER_STUB_URL, "--input-type=module", "-e", script], { env, cwd: elsewhere });
        const out = JSON.parse(stdout.trim().split("\n").at(-1));

        assert.equal(out.u2Ok, true);
        assert.equal(out.u1Ok, false, "update_board must reject when another update committed during spec read");
        assert.equal(out.afterUTitle, "Later");
        assert.equal(out.afterUStage, "U");
        assert.equal(out.afterUSpec, null);

        assert.equal(out.clearOk, true);
        assert.equal(out.uc1Ok, false, "update_board must reject when board was cleared during spec read");
        assert.equal(out.afterClearDecisions, 0);
        assert.equal(out.afterClearSpec, null);

        assert.equal(out.fail1Status, 409);
        assert.equal(out.busyAfterFirstFail, true, "busy stays true while the second send is still in flight");
        assert.equal(out.fail2Status, 409);
        assert.equal(out.busyAfterSecondFail, false, "busy clears once both concurrent sends fail");
        assert.equal(out.failedSendsDelivered, 0);
        assert.equal(out.failDuringTurnStatus, 409);
        assert.equal(out.busyDuringTurnAfterFail, true, "failed board send must not clear an active SDK turn");
        assert.equal(out.busyAfterIdle, false);
    } finally {
        await rm(scratch, { recursive: true, force: true });
    }
});

test("a board file that cannot be parsed is set aside, not overwritten", async () => {
    const dir = await prepareBoardsDir();
    await writeFile(join(dir, "broken.json"), "{ this is not json", "utf8");
    const board = await openBoard("broken");
    assert.equal((await board.get()).diagrams.length, 0);
    await board.update({ diagrams: [{ id: "S", kind: "S", mermaid: "flowchart TB\n  a --> b" }] });
    await canvas.onClose();
    const files = await readdir(dir);
    const aside = files.find((name) => name.startsWith("broken.json.corrupt-"));
    assert.ok(aside, files.join(", "));
    assert.equal(await readFile(join(dir, aside), "utf8"), "{ this is not json");
    assert.equal(JSON.parse(await readFile(join(dir, "broken.json"), "utf8")).diagrams.length, 1);
});

test("clear_board empties the board but keeps its title", async () => {
    const board = await modelingBoard("clear");
    await board.update({ spec: { text: SPEC } });
    assert.equal((await board.clear()).ok, true);
    const state = await board.get();
    assert.equal(state.title, "備品貸出管理");
    assert.equal(state.diagrams.length + state.assumptions.length + state.questions.length, 0);
    assert.equal(state.spec, null);
});
