import assert from "node:assert/strict";
import test from "node:test";
import { pendingInputs, toggleState } from "../public/inputs.js";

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
    assert.equal(inputs.failure().body, "後");
});

test("同じ版の即時保存がデバウンスを置き換え、他の版の flush には干渉しない", async () => {
    const values = [];
    const inputs = pendingInputs(async (_, body) => {
        values.push(body);
        return { ok: true };
    }, () => {});
    const save = (key, body) => inputs.save(key, "/answer", body, key);
    inputs.debounce("Q:1", () => save("Q:1", "旧"));
    inputs.debounce("Q:2", () => save("Q:2", "別の版"));
    assert.equal(inputs.busy("Q:1"), true);
    inputs.flush("Q:2");
    inputs.flush("Q:2");
    assert.deepEqual(values, ["別の版"]);
    save("Q:1", "最新");
    assert.equal(inputs.busy("Q:1"), true);
    assert.equal(await inputs.flushPendingInputs(), true);
    assert.deepEqual(values, ["別の版", "最新"]);
    assert.equal(inputs.busy("Q:1"), false);
});

test("拒否された保存も失敗として残り、破棄は指定した失敗だけを除く", async () => {
    const inputs = pendingInputs(async (path) => {
        if (path === "/reject") throw new Error("切断");
        return { ok: false, status: 409 };
    }, () => {});
    inputs.save("a", "/reject", {}, "仮定");
    assert.equal(await inputs.flushPendingInputs(), false);
    assert.equal(inputs.busy("a"), false);
    assert.equal(inputs.failure().message, "切断");
    inputs.save("q", "/answer", {}, "質問");
    assert.equal(await inputs.flushPendingInputs(), false);
    assert.equal(inputs.failureCount(), 2);
    inputs.discard("a");
    assert.equal(inputs.failure().status, 409);
    assert.equal(inputs.pending(), true);
    inputs.discard("q");
    assert.equal(await inputs.flushPendingInputs(), true);
    assert.equal(inputs.pending(), false);
});

test("保存中は連打で反転し、失敗後は画面の選択状態に戻って同じ操作をやり直せる", async () => {
    for (const [field, option, cleared] of [["choice", 0, null], ["status", "rejected", "hypothesis"]]) {
        for (const selected of [false, true]) {
            const saved = { [field]: selected ? option : cleared };
            const inputs = pendingInputs(async () => ({ ok: false }), () => {});
            const state = () => toggleState(saved, inputs.saving("key"), field, option, cleared);
            const before = { pressed: selected, next: selected ? cleared : option };
            assert.deepEqual(state(), before);
            inputs.save("key", "/input", { [field]: state().next }, "入力");
            assert.deepEqual(state(), { pressed: !selected, next: saved[field] });
            assert.equal(await inputs.flushPendingInputs(), false);
            assert.deepEqual(state(), before);
            assert.equal(inputs.failure().body[field], before.next);
        }
    }
});
