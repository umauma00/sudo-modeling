import assert from "node:assert/strict";
import test from "node:test";
import { pendingInputs } from "../public/inputs.js";

test("表示中の欄に限らず最新の入力を保存し、保存待ちに増えた入力も待つ", async () => {
    const values = [];
    let release;
    const inputs = pendingInputs(async (path, body) => {
        values.push(body);
        if (body === "質問") await new Promise((resolve) => { release = resolve; });
        return { ok: true };
    }, () => {});
    const type = (key, text) => inputs.debounce(key, () => inputs.save(key, "/input", text, text));
    type("q", "途中");
    type("q", "質問");
    type("a", "仮定");
    const done = inputs.flushPendingInputs();
    assert.deepEqual(values, ["質問", "仮定"]);
    type("b", "追記");
    release();
    assert.equal(await done, true);
    assert.deepEqual(values, ["質問", "仮定", "追記"]);
    assert.equal(inputs.pending(), false);
});

test("保存失敗は他の保存が成功しても残し、同じ版の再保存に成功するまで後続操作を止める", async () => {
    let ok = false;
    const inputs = pendingInputs(async (path) => ({ ok: ok || path === "/other", message: "保存失敗" }), () => {});
    const body = { questionId: "Q", rev: 1, choice: 0, other: "自由記述" };
    inputs.save("Q:1", "/answer", body, "回答");
    assert.equal(await inputs.flushPendingInputs(), false);
    inputs.save("Q:2", "/other", { ...body, rev: 2 }, "新しい回答");
    assert.equal(await inputs.flushPendingInputs(), false);
    const failed = inputs.failure();
    assert.deepEqual(failed.body, body);
    assert.equal(failed.message, "保存失敗");
    ok = true;
    inputs.save(failed.key, failed.path, failed.body, failed.label);
    assert.equal(await inputs.flushPendingInputs(), true);
    assert.equal(inputs.failure(), undefined);
});

test("同じ欄の保存は順番を守り、最後の失敗を保持する", async () => {
    let release;
    const values = [];
    const inputs = pendingInputs(async (path, body) => {
        values.push(body);
        if (body === "前") await new Promise((resolve) => { release = resolve; });
        return { ok: body === "前" };
    }, () => {});
    inputs.save("a", "/input", "前", "前");
    inputs.save("a", "/input", "後", "後");
    assert.deepEqual(values, ["前"]);
    release();
    assert.equal(await inputs.flushPendingInputs(), false);
    assert.deepEqual(values, ["前", "後"]);
    assert.equal(inputs.value("a"), "後");
});
