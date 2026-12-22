// Browserless checks of the sudo-board extension: canvas definition, agent actions,
// the panel's HTTP API, the prompts that reach the agent, and the handling of the spec file.
// Run with: npm test
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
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
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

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
        post: (path, body, headers = {}) =>
            fetch(`${url.origin}${path}?${query}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: typeof body === "string" ? body : JSON.stringify(body) }),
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
    session.delayMs = 200;
    try {
        const submitting = board.post("/api/submit", {});
        await sleep(50);
        await board.post("/api/answer", { questionId: "Q2", choice: 1 });
        await board.post("/api/answer", { questionId: "Q1", choice: 2 });
        assert.equal((await board.post("/api/submit", {})).status, 409, "a second send waits for the first");
        assert.deepEqual(await (await submitting).json(), { ok: true, sent: 1 });
    } finally {
        session.delayMs = 0;
    }
    const { prompt } = session.sent.at(-1);
    assert.ok(prompt.includes("- [Q1] どこから申請しますか？（対象の図: S） → 「画面」"));
    assert.ok(!prompt.includes("[Q2]"));
    const pending = (await board.get()).pendingUserInput.answers;
    assert.deepEqual(pending.map((a) => [a.id, a.answer]), [["Q1", "両方"], ["Q2", "チャット"]], "both the new answer and the changed one are still to be sent");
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
    await board.update({ assumptions: [{ id: "A2", status: "confirmed" }] });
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
    const watcher = new AbortController();
    const events = await fetch(`${board.origin}/events?${board.query}`, { signal: watcher.signal });
    assert.equal(events.status, 200);
    // An assumption on W keeps the "nothing to judge" note out of these warnings.
    await board.update({ diagrams: [{ id: "W", kind: "S", mermaid: "flowchart TB\n  a" }], assumptions: [{ id: "A1", ref: "W", text: "社員だけが使う" }] });
    const send = async (mermaid, report) => {
        const pending = board.update({ diagrams: [{ id: "W", kind: "S", mermaid }] });
        let rev;
        for (let i = 0; i < 20 && rev === undefined; i += 1) {
            rev = (await board.get()).diagrams.find((d) => d.id === "W" && d.mermaid === mermaid)?.rev;
            if (rev === undefined) await sleep(5);
        }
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
        watcher.abort();
    }
});

// ---------- Handoff spec ----------

const SPEC = ["# 備品貸出管理: 引き渡し仕様", "", "- 状態: 下書き", "- 版: 1（2026-11-30）", "- 承認: （未承認）", "- JIRA: ABC-123", "", "## 5. ルールと制約", "", "- R1 [confirmed K1] 備品は 1 台ずつ管理する。", "- 状態: 貸出可 / 貸出中"].join("\n");
const SPEC_PATH = ".github/specs/ABC-123/spec.md";
const stampedLines = (text) => text.split("\n").filter((line) => /^- (状態|承認): /.test(line)).slice(0, 2);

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
    const path = ".github/specs/ABC-300/spec.md";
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
    // First the checks that can stop it, then the edits.
    assert.ok(prompt.includes("\n1. get_board で、spec.status が confirmed のままであることを確かめる。"));
    assert.equal(state.counts.open, 2, "one hypothesis and one decision nobody verified");
    assert.equal(state.counts.waiting, 1, "one 違う the agent has not worked in");
    assert.ok(prompt.includes("\n2. 未確認が 2 件残ったままの確定です。そのすべてが、仕様の「未確定事項と仮定」に載っていることを確かめる。"));
    assert.ok(prompt.includes("\n3. ユーザーが答えたのに、まだモデルに反映していないもの（「違う」とされた仮定、閉じていない回答済みの質問）が 1 件あります。"));
    assert.ok(prompt.includes(`\n4. 仕様のファイル（${path}）の冒頭にある次の行を、このとおりに書き換える。`));
    assert.ok(prompt.includes(`   - 状態: 確定\n   ${approvalLine}\n`));
    assert.ok(prompt.includes(`\n5. update_board で spec: { path: "${path}" } を送る（text は送らない）。`));
    assert.ok(prompt.indexOf("decisions.md") > prompt.indexOf("\n5. "), "nothing is recorded as confirmed before the file was checked");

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
    session.delayMs = 120;
    const approving = board.post("/api/approve-spec", { rev: draft.rev });
    await sleep(40);
    await board.update({ spec: { text: SPEC.replace("1 台ずつ", "1 セットずつ") } });
    assert.equal((await approving).status, 409);
    session.failWith = null;
    session.delayMs = 0;
    const state = await board.get();
    assert.ok(state.spec.text.includes("1 セットずつ"), "the newer text is kept");
    assert.equal(state.spec.status, "draft");

    // A spec without the header lines is confirmed without changing its text.
    await board.update({ spec: { text: "見出しのない仕様" } });
    const plain = (await board.get()).spec;
    assert.equal((await board.post("/api/approve-spec", { rev: plain.rev })).status, 200);
    assert.deepEqual([(await board.get()).spec.text, (await board.get()).spec.rev], ["見出しのない仕様", plain.rev]);
    assert.ok(session.sent.at(-1).prompt.includes("には「状態」と「承認」の行がないので、ファイルは書き換えない。"));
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

    assert.equal((await board.post("/api/request-spec", { jira: "" })).status, 409, "a JIRA ID is required");
    assert.equal((await board.post("/api/request-spec", { jira: "../x" })).status, 409);

    const sentBefore = session.sent.length;
    const res = await board.post("/api/request-spec", { jira: "abc-77" });
    assert.deepEqual(await res.json(), { ok: true, result: "requested", path: ".github/specs/ABC-77/spec.md" });
    assert.equal(session.sent.length, sentBefore + 1);
    const { prompt, displayPrompt } = session.sent.at(-1);
    assert.equal(displayPrompt, "sudoボードから仕様の出力を依頼");
    assert.ok(prompt.includes("（boardId: mid-spec）で、ユーザーが「仕様を出す」を押しました。"));
    assert.ok(prompt.includes("- JIRA ID: ABC-77（ユーザーがボードで入力した値です。聞き直さないでください）"));
    assert.ok(prompt.includes("- 保存先: .github/specs/ABC-77/spec.md"));
    assert.ok(prompt.includes("- [Q1] どこから申請しますか？（対象の図: S） → 「画面」"), "unsent answers go along");
    assert.ok(prompt.includes('specRequest: { result: "unavailable", reasons: [...] }'));
    assert.ok(prompt.includes("「7. 途中で出力を頼まれたとき」"));
    let state = await board.get();
    assert.deepEqual(state.pendingUserInput, { answers: [], assumptions: [], diagrams: [] }, "what went along counts as sent");
    assert.equal(state.specRequest.state, "requested");

    // One request at a time.
    assert.equal((await board.post("/api/request-spec", { jira: "ABC-77" })).status, 409);

    // The agent writes the draft and shows it: the request is answered.
    await writeProjectFile(".github/specs/ABC-77/spec.md", SPEC);
    const result = await board.update({ spec: { path: ".github/specs/ABC-77/spec.md" } });
    assert.equal(result.specRequest, null);
    state = await board.get();
    assert.equal(state.spec.status, "draft");
    assert.equal(state.specRequest, null);

    // Asking again with the same ID keeps the file the board shows.
    const again = await (await board.post("/api/request-spec", { jira: "ABC-77" })).json();
    assert.equal(again.path, ".github/specs/ABC-77/spec.md");
    assert.ok(session.sent.at(-1).prompt.includes("いまの内容から引き渡し仕様の下書きを出す依頼です。"));
});

test("仕様を出す: the agent can answer 生成不可 with reasons; NO-JIRA names the file after the board", async () => {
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
    assert.deepEqual(body, { ok: true, result: "requested", path: ".github/specs/NO-JIRA/mid-spec-no.spec.md" });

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

    await board.post("/api/request-spec", { jira: "ABC-5" });
    const result = await board.update({ spec: { path: ".github/specs/ABC-5/spec.md" } });
    assert.match(result.warnings.join("\n"), /仕様のファイルを読めませんでした/);
    assert.equal(result.specRequest.state, "requested", "nothing was shown, so nothing was answered");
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
    session.delayMs = 120;
    try {
        const first = board.post("/api/request-spec", { jira: "ABC-6" });
        await sleep(30);
        assert.equal((await board.post("/api/request-spec", { jira: "ABC-6" })).status, 409);
        assert.equal((await first).status, 200);
    } finally {
        session.delayMs = 0;
    }
});

test("仕様を出す: after a restart only the agent's 生成不可 is shown again", async () => {
    const dir = await boardsDir();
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
    await sleep(5);
    session.emit("assistant.turn_start", { data: {} });
    const second = await agentNow();
    assert.deepEqual([second.intent, second.since], ["", first.since]);
    session.emit("session.idle");

    // A short turn that ends before the send itself returns is not left marked busy.
    await board.post("/api/answer", { questionId: "Q1", choice: 1 });
    session.delayMs = 80;
    try {
        const sending = board.post("/api/submit", {});
        await sleep(20);
        assert.equal((await agentNow()).busy, true, "busy from the moment the send starts");
        session.emit("session.idle");
        assert.equal((await sending).status, 200);
    } finally {
        session.delayMs = 0;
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

test("switching repositories isolates boards, tokens, SSE streams, and per-board state", async () => {
    const scratch = await mkdtemp(join(tmpdir(), "sudo-board-isolation-"));
    try {
        const repoA = join(scratch, "repo-a");
        const repoB = join(scratch, "repo-b");
        const elsewhere = join(scratch, "elsewhere");
        for (const dir of [join(repoA, ".git"), join(repoB, ".git"), elsewhere]) await mkdir(dir, { recursive: true });
        const script = `
            await import(${JSON.stringify(EXTENSION_URL)});
            const session = globalThis.__sudoBoardTestSession;
            const canvas = session.canvases[0];
            const updateBoard = (instanceId, input) => canvas.actions.find((a) => a.name === "update_board").handler({ instanceId, input });
            const post = (url, path, body) =>
                fetch(url.origin + path + "?" + url.searchParams.toString(), {
                    method: "POST",
                    headers: { "content-type": "application/json" },
                    body: JSON.stringify(body),
                });
            const openSse = async (url) => {
                const control = new AbortController();
                const res = await fetch(url.origin + "/events?" + url.searchParams.toString(), { signal: control.signal });
                const reader = res.body.getReader();
                const decoder = new TextDecoder();
                const state = { text: "", done: false };
                const readUntil = async (pattern, ms = 2000) => {
                    let timer;
                    const timeout = new Promise((resolve) => { timer = setTimeout(() => resolve("timeout"), ms); });
                    try {
                        while (!pattern.test(state.text)) {
                            const next = await Promise.race([reader.read(), timeout]);
                            if (next === "timeout") return false;
                            if (next.done) {
                                state.done = true;
                                return false;
                            }
                            state.text += decoder.decode(next.value, { stream: true });
                        }
                        return true;
                    } finally {
                        clearTimeout(timer);
                    }
                };
                const waitClosed = async (ms = 500) => {
                    let timer;
                    const timeout = new Promise((resolve) => { timer = setTimeout(() => resolve("timeout"), ms); });
                    try {
                        while (!state.done) {
                            const next = await Promise.race([reader.read(), timeout]);
                            if (next === "timeout") {
                                control.abort();
                                return false;
                            }
                            if (next.done) {
                                state.done = true;
                                return true;
                            }
                            state.text += decoder.decode(next.value, { stream: true });
                        }
                        return true;
                    } finally {
                        clearTimeout(timer);
                    }
                };
                return { status: res.status, state, readUntil, waitClosed };
            };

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
            await import(${JSON.stringify(EXTENSION_URL)});
            const session = globalThis.__sudoBoardTestSession;
            const canvas = session.canvases[0];
            const getBoard = (instanceId) => canvas.actions.find((a) => a.name === "get_board").handler({ instanceId, input: {} });
            const updateBoard = (instanceId, input) => canvas.actions.find((a) => a.name === "update_board").handler({ instanceId, input });
            const defer = () => {
                let resolve, reject;
                const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
                return { promise, resolve, reject };
            };
            const post = (url, path, body) =>
                fetch(url.origin + path + "?" + url.searchParams.toString(), {
                    method: "POST",
                    headers: { "content-type": "application/json" },
                    body: JSON.stringify(body),
                });
            const openSse = async (url) => {
                const control = new AbortController();
                const res = await fetch(url.origin + "/events?" + url.searchParams.toString(), { signal: control.signal });
                const reader = res.body.getReader();
                const decoder = new TextDecoder();
                const state = { text: "", done: false };
                const readUntil = async (pattern, ms = 2000) => {
                    let timer;
                    const timeout = new Promise((resolve) => { timer = setTimeout(() => resolve("timeout"), ms); });
                    try {
                        while (!pattern.test(state.text)) {
                            const next = await Promise.race([reader.read(), timeout]);
                            if (next === "timeout") return false;
                            if (next.done) {
                                state.done = true;
                                return false;
                            }
                            state.text += decoder.decode(next.value, { stream: true });
                        }
                        return true;
                    } finally {
                        clearTimeout(timer);
                    }
                };
                const close = () => {
                    reader.cancel().catch(() => {});
                    control.abort();
                };
                return { status: res.status, state, readUntil, close };
            };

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

            const renderStart = Date.now();
            const pendingRender = updateBoard("inst-a", {
                diagrams: [{ id: "S2", kind: "S", mermaid: "flowchart TB\\n  r1 --> r2" }],
            });
            // Wait until the panel's SSE receives S2, proving waitForRender is registered.
            out.renderEventSeen = await sseA.readUntil(/"id":"S2"/);

            const postUrlA = new URL(urlA.origin + "/api/answer?" + urlA.searchParams.toString());
            const slowContinue = defer();
            const slowDone = defer();
            const slowReq = request(
                {
                    host: postUrlA.hostname,
                    port: postUrlA.port,
                    path: postUrlA.pathname + postUrlA.search,
                    method: "POST",
                    headers: { "content-type": "application/json", expect: "100-continue" },
                },
                (res) => {
                    const chunks = [];
                    res.on("data", (chunk) => chunks.push(chunk));
                    res.on("end", () => slowDone.resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString("utf8") }));
                },
            );
            slowReq.on("error", (error) => {
                slowContinue.reject(error);
                slowDone.resolve({ status: 0, text: error.message });
            });
            slowReq.once("continue", () => slowContinue.resolve());
            slowReq.flushHeaders();
            await slowContinue.promise;
            slowReq.write('{"questionId":"Q1"');

            const openedB = await canvas.open({ instanceId: "inst-b", input: { boardId: "demo", title: "Repo B", root: repoB } });
            const urlB = new URL(openedB.url);
            const renderResult = await pendingRender;
            out.renderWaitMs = Date.now() - renderStart;
            out.renderResult = renderResult;

            slowReq.end(',"choice":0}');
            const slowRes = await slowDone.promise;
            out.slowPostStatus = slowRes.status;
            out.slowPostBody = JSON.parse(slowRes.text);
            sseA.close();

            await updateBoard("inst-b", {
                diagrams: [{ id: "S", kind: "S", mermaid: "flowchart TB\\n  b1 --> b2" }],
                questions: [{ id: "Q1", ref: "S", text: "B の質問", options: ["B-1", "B-2"] }],
            });
            const boardBAfterSlow = await (await fetch(urlB.origin + "/api/board?" + urlB.searchParams.toString())).json();
            out.boardBAnswerAfterSlow = boardBAfterSlow.board.questions[0]?.answer;

            // 2. Deterministic in-flight submit (sendingBoards) across B -> A switch must not block A or overwrite A.
            const sendStarted = defer();
            const releaseSend = defer();
            session.onSend = async () => {
                session.onSend = null;
                sendStarted.resolve();
                await releaseSend.promise;
            };
            const staleSubmitPromise = post(urlB, "/api/submit", { comment: "stale B" });
            await sendStarted.promise;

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
            await coldReadStarted.promise;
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

        // Immediate cancellation of render wait is checked separately from the stale action response.
        assert.equal(out.renderEventSeen, true, "test must wait until render waiter is registered before switching");
        assert.ok(out.renderWaitMs < 2000, `render waiter should resolve immediately on switch, took ${out.renderWaitMs}ms`);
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
            await import(${JSON.stringify(EXTENSION_URL)});
            const canvas = globalThis.__sudoBoardTestSession.canvases[0];
            const getBoard = (instanceId) => canvas.actions.find((a) => a.name === "get_board").handler({ instanceId, input: {} });
            const updateBoard = (instanceId, input) => canvas.actions.find((a) => a.name === "update_board").handler({ instanceId, input });
            const clearBoard = (instanceId) => canvas.actions.find((a) => a.name === "clear_board").handler({ instanceId, input: {} });
            const repoA = ${JSON.stringify(repoA)};
            const repoB = ${JSON.stringify(repoB)};
            const out = {};

            // 1. Open Repo A with instanceId === boardId ("demo"), plus an unregistered ad-hoc instanceId.
            await canvas.open({ instanceId: "demo", input: { boardId: "demo", title: "Repo A", root: repoA } });
            await updateBoard("demo", { decisions: [{ id: "KA1", text: "A の決定", confidence: "confirmed" }] });
            out.adHocBeforeSwitch = (await updateBoard("ad-hoc", { title: "AdHoc A" })).ok;

            // 2. Switch to Repo B with a different instanceId but the same boardId ("demo").
            await canvas.open({ instanceId: "inst-b", input: { boardId: "demo", title: "Repo B", root: repoB } });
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
            await import(${JSON.stringify(EXTENSION_URL)});
            const canvas = globalThis.__sudoBoardTestSession.canvases[0];
            const getBoard = (instanceId) => canvas.actions.find((a) => a.name === "get_board").handler({ instanceId, input: {} });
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
            await import(${JSON.stringify(EXTENSION_URL)});
            const canvas = globalThis.__sudoBoardTestSession.canvases[0];
            const updateBoard = (instanceId, input) => canvas.actions.find((a) => a.name === "update_board").handler({ instanceId, input });
            const clearBoard = (instanceId) => canvas.actions.find((a) => a.name === "clear_board").handler({ instanceId, input: {} });
            const defer = () => {
                let resolve;
                const promise = new Promise((res) => { resolve = res; });
                return { promise, resolve };
            };
            const dataDir = ${JSON.stringify(singleRepoDataDir)};

            await canvas.open({ instanceId: "inst-b1", input: { boardId: "b", title: "Single" } });
            await canvas.onClose();

            const instWriteStarted = defer();
            const releaseInstWrite = defer();
            const clearSaved = defer();
            let instHeld = false;
            let clearRunning = false;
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
                    if (clearRunning && basename(String(dest)) === "b.json") clearSaved.resolve();
                    return res;
                },
            };

            await canvas.open({ instanceId: "inst-b2", input: { boardId: "b" } });
            await instWriteStarted.promise;
            await updateBoard("inst-b1", { decisions: [{ id: "K1", text: "消去前の決定", confidence: "confirmed" }] });

            const closing = canvas.onClose();
            await new Promise((resolve) => setImmediate(resolve));

            clearRunning = true;
            await clearBoard("inst-b1");
            await clearSaved.promise;
            await new Promise((resolve) => setImmediate(resolve));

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

        // Part B (P2-5): Full onClose flush of multiple dirty boards must complete before A -> B -> A reopens A.
        const multiRepoDataDir = join(scratch, "data-multi");
        const multiScript = `
            import { basename } from "node:path";
            await import(${JSON.stringify(EXTENSION_URL)});
            const canvas = globalThis.__sudoBoardTestSession.canvases[0];
            const getBoard = (instanceId) => canvas.actions.find((a) => a.name === "get_board").handler({ instanceId, input: {} });
            const updateBoard = (instanceId, input) => canvas.actions.find((a) => a.name === "update_board").handler({ instanceId, input });
            const defer = () => {
                let resolve;
                const promise = new Promise((res) => { resolve = res; });
                return { promise, resolve };
            };
            const repoA = ${JSON.stringify(repoA)};
            const repoB = ${JSON.stringify(repoB)};

            await canvas.open({ instanceId: "inst-1", input: { boardId: "b1", title: "B1", root: repoA } });
            await canvas.open({ instanceId: "inst-2", input: { boardId: "b2", title: "B2", root: repoA } });
            await canvas.open({ instanceId: "inst-3", input: { boardId: "b3", title: "B3", root: repoA } });
            await canvas.onClose();

            const b1Started = defer();
            const releaseB1 = defer();
            const b3Started = defer();
            const releaseB3 = defer();
            let b1Held = false;
            let b3Held = false;
            let b3Saved = false;
            globalThis.__sudoBoardTestFs = {
                writeFile: async (realWriteFile, file, ...rest) => {
                    const name = basename(String(file));
                    if (!b1Held && name.startsWith("b1.json.")) {
                        b1Held = true;
                        b1Started.resolve();
                        await releaseB1.promise;
                    } else if (!b3Held && name.startsWith("b3.json.")) {
                        b3Held = true;
                        b3Started.resolve();
                        await releaseB3.promise;
                    }
                    return realWriteFile(file, ...rest);
                },
                rename: async (realRename, src, dest) => {
                    const res = await realRename(src, dest);
                    if (basename(String(dest)) === "b3.json") b3Saved = true;
                    return res;
                },
            };

            await updateBoard("inst-1", { decisions: [{ id: "K1", text: "D1", confidence: "confirmed" }] });
            await updateBoard("inst-2", { decisions: [{ id: "K2", text: "D2", confidence: "confirmed" }] });
            await updateBoard("inst-3", { decisions: [{ id: "K3", text: "D3", confidence: "confirmed" }] });

            const closing = canvas.onClose();
            await b1Started.promise;

            let reopenASawB3Saved = null;
            const switchB = canvas.open({ instanceId: "inst-b", input: { boardId: "b3", title: "B3 in B", root: repoB } });
            const switchA = canvas.open({ instanceId: "inst-a-back", input: { boardId: "b3", root: repoA } }).then((res) => {
                reopenASawB3Saved = b3Saved;
                return res;
            });

            releaseB1.resolve();
            await b3Started.promise;
            const reopenCompletedBeforeB3Done = reopenASawB3Saved !== null;
            releaseB3.resolve();

            await Promise.all([closing, switchB, switchA]);
            delete globalThis.__sudoBoardTestFs;

            const backB3 = await getBoard("inst-a-back");
            await canvas.onClose();
            console.log(JSON.stringify({
                reopenCompletedBeforeB3Done,
                reopenASawB3Saved,
                b3Decisions: backB3.decisions.map((d) => d.id),
            }));
            process.exit(0);
        `;
        const multiEnv = { ...process.env, SUDO_BOARD_DATA_DIR: multiRepoDataDir, SUDO_BOARD_PANEL_GRACE_MS: "0" };
        delete multiEnv.SUDO_BOARD_PROJECT_ROOT;
        const { stdout: multiStdout } = await promisify(execFile)(process.execPath, ["--import", REGISTER_STUB_URL, "--input-type=module", "-e", multiScript], { env: multiEnv, cwd: elsewhere });
        const multiOut = JSON.parse(multiStdout.trim().split("\n").at(-1));
        assert.equal(multiOut.reopenCompletedBeforeB3Done, false, "A -> B -> A must wait for the entire onClose flush");
        assert.equal(multiOut.reopenASawB3Saved, true);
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
            await import(${JSON.stringify(EXTENSION_URL)});
            const session = globalThis.__sudoBoardTestSession;
            const canvas = session.canvases[0];
            const getBoard = (instanceId) => canvas.actions.find((a) => a.name === "get_board").handler({ instanceId, input: {} });
            const updateBoard = (instanceId, input) => canvas.actions.find((a) => a.name === "update_board").handler({ instanceId, input });
            const defer = () => {
                let resolve;
                const promise = new Promise((res) => { resolve = res; });
                return { promise, resolve };
            };
            const post = (url, path, body) =>
                fetch(url.origin + path + "?" + url.searchParams.toString(), {
                    method: "POST",
                    headers: { "content-type": "application/json" },
                    body: JSON.stringify(body),
                });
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
            await approveStarted.promise;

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
            await submitStarted.promise;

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
            await import(${JSON.stringify(EXTENSION_URL)});
            const session = globalThis.__sudoBoardTestSession;
            const canvas = session.canvases[0];
            const getBoard = (instanceId) => canvas.actions.find((a) => a.name === "get_board").handler({ instanceId, input: {} });
            const updateBoard = (instanceId, input) => canvas.actions.find((a) => a.name === "update_board").handler({ instanceId, input });
            const defer = () => {
                let resolve;
                const promise = new Promise((res) => { resolve = res; });
                return { promise, resolve };
            };
            const post = (url, path, body) =>
                fetch(url.origin + path + "?" + url.searchParams.toString(), {
                    method: "POST",
                    headers: { "content-type": "application/json" },
                    body: JSON.stringify(body),
                });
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
            await failStarted.promise;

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
            await specReadStarted.promise;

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

test("a board file that cannot be parsed is set aside, not overwritten", async () => {
    const dir = await boardsDir();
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
