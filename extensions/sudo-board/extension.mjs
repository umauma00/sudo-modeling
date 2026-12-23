// sudo-board — GitHub Copilot canvas extension for sudo modeling sessions.
//
// The board is a shared surface for a modeling session: the agent posts draft
// diagrams (Mermaid), the assumptions it made, and questions that point at a
// diagram; the person confirms, rejects, answers and comments; one "send"
// returns everything to the agent in a single prompt. At the end it shows the
// text spec that goes to the implementing agent, read from the spec's own file,
// and takes the person's confirmation of it.
//
// No build step and no runtime dependencies beyond the Copilot SDK, which the
// Copilot runtime resolves for extensions. Mermaid is vendored in public/vendor
// so the panel works without network access.

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, realpath, rename, stat, unlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { createCanvas, joinSession } from "@github/copilot-sdk/extension";

const ROOT = dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = join(ROOT, "public");
const COPILOT_HOME = process.env.COPILOT_HOME || join(homedir(), ".copilot");

// The repository this session works in, defined everywhere in the kit as the folder
// that holds .git (and .github). A copy installed in a repository sits at
// <repo>/.github/extensions/<name>/, which names it exactly. A personal copy
// (~/.copilot/extensions/<name>/) or a plugin cannot tell: it starts from the directory
// the process runs in, and takes the root the agent names when it opens the board, or
// else the repository around the session's working directory, when the runtime reports it.
function installedRoot() {
    if (process.env.SUDO_BOARD_PROJECT_ROOT) return process.env.SUDO_BOARD_PROJECT_ROOT;
    const extensionsDir = dirname(ROOT);
    const githubDir = dirname(extensionsDir);
    if (basename(extensionsDir) === "extensions" && basename(githubDir) === ".github") return dirname(githubDir);
    return null;
}

function gitRootAround(start) {
    for (let dir = start; ; dir = dirname(dir)) {
        if (existsSync(join(dir, ".git"))) return dir;
        if (dirname(dir) === dir) return null;
    }
}

function slug(value, max) {
    return String(value ?? "")
        .normalize("NFKC")
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9_-]+/g, "-")
        .replace(/^-+|-+$/g, "")
        .slice(0, max);
}

const INSTALLED_ROOT = installedRoot();
const CWD_ROOT = INSTALLED_ROOT ? null : gitRootAround(process.cwd());
let projectRoot = INSTALLED_ROOT || CWD_ROOT || process.cwd();
// "known": the root is a repository we are sure of. When it is not, the board says so
// instead of quietly sharing boards and specs between repositories.
let rootKnown = Boolean(INSTALLED_ROOT || CWD_ROOT);
// Set once the agent has named a root that the board could use.
let rootNamed = false;

// Boards are kept outside the repository, in one folder per repository, so that two
// repositories that both model an "approval-flow" never open each other's board.
const DATA_ROOT = process.env.SUDO_BOARD_DATA_DIR || join(COPILOT_HOME, "sudo-board-data");

function dataDir() {
    if (!rootKnown) return join(DATA_ROOT, "_unknown-repository");
    const key = `${slug(basename(projectRoot), 40) || "project"}-${createHash("sha256")
        .update(process.platform === "win32" ? projectRoot.toLowerCase() : projectRoot)
        .digest("hex")
        .slice(0, 8)}`;
    return join(DATA_ROOT, key);
}

// The four figures of sudo modeling, in the order of the name. The stages below follow the work
// instead: the domain model (D) is abstracted from examples (O), so O usually comes first.
const KINDS = ["S", "U", "D", "O"];
const STAGES = ["S", "U", "O", "D", "review", "handoff"];
const ASSUMPTION_STATUS = ["hypothesis", "confirmed", "rejected"];
const CONFIDENCE = ["confirmed", "hypothesis", "unverified"];
const GLOSSARY_STATUS = ["agreed", "candidate"];
const SPEC_STATUS = ["draft", "confirmed"];

const LIMITS = { diagrams: 40, items: 200, text: 2000, answer: 600, mermaid: 20000, spec: 80000, id: 64, body: 1024 * 1024 };
const RENDER_WAIT_MS = 2500;
// Right after open the panel may still be loading; no panel by then is no news yet.
const PANEL_GRACE_MS = Number(process.env.SUDO_BOARD_PANEL_GRACE_MS ?? 5000);
const openedAt = new Map(); // boardId -> when the agent last opened it

let session;

function log(message, level = "info") {
    try {
        session?.log?.(`[sudo-board] ${message}`, { level })?.catch?.(() => {});
    } catch {
        // Logging must never throw.
    }
}

// ---------- Small helpers ----------

// Lower case, so that "Lending" and "lending" are one board on every file system.
function sanitizeBoardId(value) {
    return slug(value, LIMITS.id) || "default";
}

function cleanId(value) {
    return String(value ?? "").trim().slice(0, LIMITS.id);
}

function cleanText(value, max = LIMITS.text) {
    return String(value ?? "").trim().slice(0, max);
}

// A spec's path is quoted back to the agent and used to read the file, so it must be a
// plain Markdown path inside the repository: no "..", nothing absolute.
function cleanSpecPath(value) {
    const path = String(value ?? "").trim();
    if (!path || path.length > 200) return null;
    if (!/^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*\.md$/.test(path)) return null;
    if (path.split("/").some((segment) => segment === "." || segment === "..")) return null;
    return path;
}

function oneOf(value, allowed, fallback) {
    return allowed.includes(value) ? value : fallback;
}

function now() {
    return new Date().toISOString();
}

function localDate() {
    const d = new Date();
    const pad = (n) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

// Allow several hundred ms for Windows sharing conflicts to clear, while
// bounding the delay for queued saves to 620 ms of backoff (six attempts).
const RENAME_DELAYS = [20, 40, 80, 160, 320];
const RETRYABLE_RENAME_ERRORS = new Set(["EPERM", "EACCES", "EBUSY"]);

async function writeJsonAtomically(file, value) {
    await mkdir(dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`;
    try {
        await writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`, "utf8");
        for (let attempt = 0; ; attempt++) {
            try {
                await rename(tmp, file);
                return; // The rename consumed the temporary file.
            } catch (error) {
                if (!RETRYABLE_RENAME_ERRORS.has(error?.code) || attempt >= RENAME_DELAYS.length) throw error;
                await new Promise((resolve) => setTimeout(resolve, RENAME_DELAYS[attempt]));
            }
        }
    } catch (error) {
        await unlink(tmp).catch((cleanup) => {
            if (cleanup?.code !== "ENOENT") log(`Could not remove "${tmp}": ${cleanup?.message ?? cleanup}`, "warning");
        });
        throw error;
    }
}

// ---------- What a person has said, and what of it has reached the agent ----------

// An answer or a verdict is "unsent" while it differs from what the agent was last told.
// Comparing with the last sent value, instead of keeping a flag, means that changing
// one's mind and changing it back sends nothing, and that an answer given while a send
// is under way is not mistaken for part of that send.
function answerKey(answer) {
    return answer ? JSON.stringify([answer.choice ?? null, answer.other || ""]) : "";
}

function verdictKey(assumption) {
    return JSON.stringify([assumption.status, assumption.status === "rejected" ? assumption.comment || "" : ""]);
}

const NO_VERDICT = verdictKey({ status: "hypothesis" });

// A choice that only means "something else" (その他（自由記述）, どれでもない, 上記以外 ...).
// A choice with content of its own, such as "その他の備品も含める", is not one, and neither is
// an answer in its own right such as "該当なし". Matched after NFKC, so （） arrive as ().
const OTHER_CHOICE = /^(?:(?:その他|そのほか)(?:の(?:回答|答え))?|ほか|他|それ以外|これら以外|上記以外|以上以外|上記のいずれでもない|上記のどれでもない|どれでもない|どちらでもない|いずれでもない|いずれも違う|どれも違う|どれにも当てはまらない|自由記述|自由回答|others?|none of (?:the )?above)\s*(?:[・/／,、]\s*(?:自由記述|自由回答|記入|入力))?\s*(?:[(【\[][^)】\]]*[)】\]])?\s*(?:※.*)?[:：.。…]*\s*$/i;

function isOtherChoice(option) {
    return OTHER_CHOICE.test(String(option).normalize("NFKC").replace(/\s+/g, " ").trim());
}

function markQuestion(question) {
    question.unsent = !question.closed && answerKey(question.answer) !== (question.sentKey || "");
}

function markAssumption(assumption) {
    assumption.unsent = verdictKey(assumption) !== (assumption.sentKey || NO_VERDICT);
}

// A drawing with nothing to judge on it (no assumption, no question) can still be checked
// as a whole: "この図で合っている". The check is of one drawing; a new drawing has none.
function checkKey(diagram) {
    return diagram.okRev != null && diagram.okRev === diagram.rev ? `ok:${diagram.rev}` : "";
}

// Nothing hangs on the drawing: no assumption and no question points at it. The panel
// uses the same rule to show the "この図の確認" block.
function isBare(board, diagram) {
    return !board.assumptions.some((a) => a.ref === diagram.id) && !board.questions.some((q) => q.ref === diagram.id);
}

function markDiagram(diagram) {
    diagram.unsent = checkKey(diagram) !== (diagram.checkSentKey || "");
}

// ---------- Board store (memory + one JSON file per board) ----------

const boards = new Map();
const loading = new Map();
const saveTimers = new Map();
let instances = null;
const activeInstances = new Set();
const staleInstances = new Set();
const boardAgentSeq = new WeakMap();
const pendingWrites = new Set();
const fileQueues = new Map();
const seenRequests = new Map();
let repoGeneration = 0;
let openQueue = Promise.resolve();
let opening = null;
let storage = storageTarget();

const PROCESS_SESSION_ID = randomBytes(8).toString("hex");
const STALE_REPO_MESSAGE = "リポジトリが切り替わりました。パネルを開き直してください。";
const STALE_ACTION_MESSAGE = "リポジトリが切り替わりました。sudo-board を開き直してください。";
const CLEARED_MESSAGE = "ボードが消去されました。最新のボードを確認してやり直してください。";

// One synchronous step per message. A step can start I/O and return its promise
// to the caller, but the next message never waits for that I/O. Its result must
// come back through commit, with the target checked in the very same step.
function commit(apply) {
    return Promise.resolve().then(apply);
}

function storageTarget() {
    return { dir: dataDir(), root: rootKnown ? projectRoot : null, noted: false };
}

function boardFile(target, boardId) {
    return join(target.dir, "boards", `${boardId}.json`);
}

function trackWrite(promise) {
    pendingWrites.add(promise);
    const done = () => pendingWrites.delete(promise);
    promise.then(done, done);
    return promise;
}

function queueFileOp(file, fn) {
    const prev = fileQueues.get(file) || Promise.resolve();
    const run = prev.then(fn, fn);
    const settled = run.catch(() => {});
    fileQueues.set(file, settled);
    settled.finally(() => {
        if (fileQueues.get(file) === settled) fileQueues.delete(file);
    });
    return run;
}

function serializeOpen(fn) {
    const run = openQueue.then(fn, fn);
    openQueue = run.catch(() => {});
    return run;
}

function emptyBoard(boardId, title) {
    return {
        version: 2,
        boardId,
        title: title || boardId,
        revision: 0,
        diagramSeq: 0,
        itemSeq: 0,
        specSeq: 0,
        stage: { current: "S", note: "" },
        diagrams: [],
        assumptions: [],
        questions: [],
        decisions: [],
        glossary: [],
        spec: null,
        // A request, from the board's button, for a spec before the modeling is done.
        specRequest: null,
        updatedAt: null,
    };
}

async function readBoard(boardId, title, file, fallback) {
    let raw = null;
    try {
        raw = JSON.parse(await readFile(file, "utf8"));
    } catch (error) {
        if (fallback) {
            if (error.code === "ENOENT") return structuredClone(fallback);
            throw error;
        }
        if (error instanceof SyntaxError) {
            // Keep the unreadable file instead of overwriting it on the next save.
            const aside = `${file}.corrupt-${Date.now()}`;
            await rename(file, aside).catch((renameError) => {
                throw new Error(`ボード "${boardId}" のファイルが壊れていて、退避もできませんでした（${renameError.message}）。`);
            });
            log(`Board "${boardId}" could not be parsed. It was moved to ${aside} and a new board was started.`, "warning");
        } else if (error.code !== "ENOENT") {
            // A locked or unreadable file is not an empty board: saving over it would lose it.
            throw new Error(`ボード "${boardId}" を読み込めませんでした（${error.message}）。`);
        }
    }
    const board = { ...emptyBoard(boardId, title), ...(raw && typeof raw === "object" ? raw : {}), boardId };
    for (const key of ["diagrams", "assumptions", "questions", "decisions", "glossary"]) {
        if (!Array.isArray(board[key])) board[key] = [];
    }
    if (!board.stage || typeof board.stage !== "object") board.stage = { current: "S", note: "" };
    if (!board.spec || typeof board.spec !== "object" || typeof board.spec.text !== "string") board.spec = null;
    if (!board.specRequest || typeof board.specRequest !== "object") board.specRequest = null;
    // A request still marked as under way belongs to a session that has ended, and the
    // board's own "生成不可" was about the board as it stood then. Only the agent's answer,
    // which judged the content, is worth showing again across a real process restart.
    // Keep requests created in this process so switching repositories and returning does
    // not drop an active request or its rollback target.
    if (board.specRequest && board.specRequest.by !== "agent" && board.specRequest.sessionId !== PROCESS_SESSION_ID) {
        board.specRequest = null;
    }
    board.specSeq = Math.max(Number(board.specSeq) || 0, Number(board.spec?.rev) || 0);
    board.diagramSeq = Math.max(Number(board.diagramSeq) || 0, ...board.diagrams.map((d) => Number(d.rev) || 0));
    // 旧形式にも版を割り当てる。削除・クリア後に同じ id が戻っても版は再利用しない。
    const items = [...board.questions, ...board.assumptions, ...board.decisions];
    const validRev = (n) => Number.isSafeInteger(n) && n > 0;
    board.itemSeq = Math.max(validRev(board.itemSeq) ? board.itemSeq : 0, ...items.map((item) => validRev(item.rev) ? item.rev : 0));
    for (const item of items) {
        if (!validRev(item.rev)) item.rev = ++board.itemSeq;
    }
    // Older boards could confirm empty specs or specs without both header lines.
    if (board.spec && validateSpecText(board.spec.text)) {
        Object.assign(board.spec, { status: "draft", syncedRev: null, approvedAt: null, approvedBy: null });
        delete board.spec.pendingApprovalId;
    }
    delete board.clearSeq; // Older saves used a counter to identify an in-flight send.
    for (const question of board.questions) {
        if (typeof question.sentKey !== "string") question.sentKey = question.unsent ? "" : answerKey(question.answer);
        markQuestion(question);
    }
    for (const assumption of board.assumptions) {
        if (typeof assumption.sentKey !== "string") assumption.sentKey = assumption.unsent ? NO_VERDICT : verdictKey(assumption);
        markAssumption(assumption);
    }
    for (const diagram of board.diagrams) markDiagram(diagram);
    return board;
}

// The file queue orders reads against writes. Only the commit step publishes a
// read. An outcome arriving during the read joins it before anyone sees the board,
// even if the repository switches again before the read finishes.
function loadBoard(boardId, title) {
    if (boards.has(boardId)) return boards.get(boardId);
    if (loading.has(boardId)) return loading.get(boardId).promise;
    const target = storage;
    const file = boardFile(target, boardId);
    const entry = { changes: [] };
    loading.set(boardId, entry);
    entry.promise = queueFileOp(file, async () => {
        let board;
        try {
            board = await readBoard(boardId, title, file);
        } catch (error) {
            await commit(() => {
                if (loading.get(boardId) === entry) loading.delete(boardId);
            });
            throw error;
        }
        await commit(() => {
            if (loading.get(boardId) === entry) {
                loading.delete(boardId);
                boards.set(boardId, board);
            }
            if (entry.changes.length) return applyChange(target, board, (current) => {
                let changed = false;
                for (const change of entry.changes) changed = change(current) || changed;
                return changed;
            });
        });
        return board;
    });
    return entry.promise;
}

async function saveSnapshot(target, file, board) {
    try {
        await writeJsonAtomically(file, board);
    } catch (error) {
        log(`Could not save board "${board.boardId}": ${error?.message ?? error}`, "warning");
        return;
    }
    if (target.noted) return;
    const project = join(target.dir, "project.json");
    try {
        await queueFileOp(project, async () => {
            if (target.noted) return;
            await writeJsonAtomically(project, { root: target.root });
            target.noted = true;
        });
    } catch (error) {
        log(`Could not save "${project}": ${error?.message ?? error}`, "warning");
    }
}

function saveNow(target, board) {
    const file = boardFile(target, board.boardId);
    const snapshot = structuredClone(board);
    return trackWrite(queueFileOp(file, () => saveSnapshot(target, file, snapshot)));
}

function scheduleSave(board) {
    const id = board.boardId;
    clearTimeout(saveTimers.get(id));
    const timer = setTimeout(() => commit(() => {
        if (saveTimers.get(id) !== timer) return;
        saveTimers.delete(id);
        return saveNow(storage, board);
    }), 150);
    saveTimers.set(id, timer);
}

// Capture the destination and enqueue every snapshot before yielding. Nothing
// keeps a reference to a dirty board to write later, after a clear or switch.
function flushPass() {
    for (const [id, timer] of saveTimers) {
        clearTimeout(timer);
        saveNow(storage, boards.get(id));
    }
    saveTimers.clear();
    return Promise.allSettled([...pendingWrites]);
}

async function flushSaves() {
    // Yield between passes so even a continuous stream of edits cannot starve
    // open. A same-root open does not discharge our obligation to save them.
    const maxPasses = 32;
    for (let pass = 0; pass < maxPasses; pass++) {
        await serializeOpen(() => commit(flushPass));
        if (!saveTimers.size && !pendingWrites.size) return;
    }
    // Changes joined to in-flight loads can still schedule saves. Let them
    // settle before capturing the final batch of accepted edits.
    log(`onClose reached ${maxPasses} save passes. Flushing one final batch.`, "warning");
    await Promise.allSettled([...pendingWrites]);
    await serializeOpen(() => commit(flushPass));
}

function touch(board) {
    board.revision += 1;
    board.updatedAt = now();
    scheduleSave(board);
    broadcast(board.boardId, "board", publicBoard(board));
}

// A delayed result belongs to a file, never to whichever board has the same id
// on screen. Checking ownership, applying the change and reserving its save are
// one step. A detached board is written before releasing its file queue.
function applyChange(target, board, change) {
    if (!change(board)) return;
    if (target.dir === storage.dir && boards.get(board.boardId) === board) {
        touch(board);
    } else {
        board.revision += 1;
        board.updatedAt = now();
        return saveSnapshot(target, boardFile(target, board.boardId), board);
    }
}

function changeStoredBoard(target, original, change) {
    const { boardId } = original;
    const warn = (error) => log(`Could not update board "${boardId}": ${error.message}`, "warning");
    if (target.dir === storage.dir) {
        if (boards.has(boardId)) return applyChange(storage, boards.get(boardId), change);
        const entry = loading.get(boardId);
        if (entry) {
            entry.changes.push(change);
            return trackWrite(entry.promise.catch(warn));
        }
    }
    const file = boardFile(target, boardId);
    return trackWrite(queueFileOp(file, async () => {
        const board = await readBoard(boardId, original.title, file, original);
        await commit(() => applyChange(target, board, change));
    }).catch(warn));
}

async function loadInstances() {
    const file = join(storage.dir, "instances.json");
    try {
        const raw = JSON.parse(await queueFileOp(file, () => readFile(file, "utf8")));
        if (!raw || typeof raw !== "object" || Array.isArray(raw) ||
            Object.values(raw).some((id) => typeof id !== "string" || !id.trim())) {
            throw new Error("対応表の形式が不正です");
        }
        return new Map(Object.entries(raw).map(([id, boardId]) => [id, sanitizeBoardId(boardId)]));
    } catch (error) {
        if (error.code === "ENOENT") return new Map();
        throw new Error(`ボードの対応表を読み込めませんでした（${error.message}）。sudo-board を開き直してください。`);
    }
}

function saveInstances() {
    const file = join(storage.dir, "instances.json");
    const data = Object.fromEntries([...instances.entries()].slice(-300));
    trackWrite(queueFileOp(file, () => writeJsonAtomically(file, data))
        .catch((error) => log(`Could not save instance map: ${error.message}`, "warning")));
}

function boardIdFor(instanceId) {
    return instances.get(instanceId) || sanitizeBoardId(instanceId);
}

// The agent names the repository when it opens the board. Used only where the install
// location could not say; must be an absolute path to a folder that holds .git.
async function adoptRoot(value) {
    if (INSTALLED_ROOT || typeof value !== "string" || !value.trim()) return null;
    const root = value.trim();
    if (!isAbsolute(root) || !existsSync(join(root, ".git"))) {
        return "root は、リポジトリのルート（.git のあるフォルダ）の絶対パスで渡します。今回の root は使っていません。";
    }
    let real;
    try {
        real = await realpath(root);
    } catch (error) {
        return `root を確かめられませんでした（${error.message}）。`;
    }
    if (rootKnown && real === (await realpath(projectRoot).catch(() => projectRoot))) return null;
    await commit(() => switchRepository(real));
    return null;
}

function switchRepository(real) {
    const flushed = flushPass();
    repoGeneration += 1;
    rotateToken();
    disconnectAllClients();
    cancelAllRenderWaiters();
    clearTimeout(activityTimer);
    activityTimer = null;
    resetActivityState();
    agentActivity = { busy: false, intent: "", since: null };
    for (const id of instances?.keys() || []) staleInstances.add(id);
    for (const id of activeInstances) staleInstances.add(id);
    activeInstances.clear();
    boards.clear();
    loading.clear();
    instances = null;
    openedAt.clear();
    statuses.clear();
    projectRoot = real;
    rootKnown = true;
    storage = storageTarget();
    return flushed;
}

// The session's working directory, when the runtime reports it on open. Like root, it
// is used only where the install location could not say, and only inside a repository.
async function adoptSessionRoot(workingDirectory) {
    // A root the agent named once stays until it names another: a later open without one
    // (a reopen, another turn) does not move the board to the session's folder.
    if (INSTALLED_ROOT || rootNamed || typeof workingDirectory !== "string" || !isAbsolute(workingDirectory)) return;
    const root = gitRootAround(workingDirectory);
    if (!root) return;
    const problem = await adoptRoot(root);
    if (problem) log(problem, "warning");
}

function projectInfo() {
    return { root: rootKnown ? projectRoot : null, known: rootKnown };
}

// ---------- Board views ----------

function counts(board) {
    const byStatus = (status) => board.assumptions.filter((a) => a.status === status).length;
    const byConfidence = (confidence) => board.decisions.filter((d) => d.confidence === confidence).length;
    const assumptions = { hypothesis: byStatus("hypothesis"), confirmed: byStatus("confirmed"), rejected: byStatus("rejected") };
    const questions = {
        open: board.questions.filter((q) => !q.closed && !q.answer).length,
        answered: board.questions.filter((q) => !q.closed && q.answer).length,
        closed: board.questions.filter((q) => q.closed).length,
    };
    const decisions = { total: board.decisions.length, confirmed: byConfidence("confirmed"), hypothesis: byConfidence("hypothesis"), unverified: byConfidence("unverified") };
    // A draft with nothing on it that no person has checked as a whole is unconfirmed too.
    const drafts = board.diagrams.filter((d) => !d.asIs && isBare(board, d) && !checkKey(d)).length;
    return {
        diagrams: board.diagrams.length,
        drafts,
        assumptions,
        questions,
        decisions,
        glossary: board.glossary.length,
        spec: board.spec ? board.spec.status : null,
        // Everything no person has confirmed yet. The header, the question before a spec
        // is confirmed, and the note that goes to the agent all use this one number.
        open: assumptions.hypothesis + questions.open + decisions.hypothesis + decisions.unverified + drafts,
        // The person has spoken; the agent has yet to work it into the model.
        waiting: assumptions.rejected + questions.answered,
    };
}

// ---------- A spec part way through ----------
//
// The board's "仕様を出す" button asks for a spec before the modeling is done. The board
// first makes a plain check of its own; only a board that passes it reaches the agent,
// which then judges the content itself (handoff.md, "7. 途中で出力を頼まれたとき").
// Either can answer "生成不可", with reasons, and the board shows that on the spec tab.

// More unconfirmed than confirmed is too much left open to hand anything over.
// Confirmed means a person said so: assumptions marked 合っている, and decisions.
function specReadiness(board) {
    const c = counts(board);
    const drawn = (kind) => board.diagrams.some((d) => d.kind === kind && !d.asIs);
    const reasons = [];
    if (!drawn("S")) reasons.push("作る範囲（S システム関連図）が、まだ描かれていません。");
    if (!drawn("U")) reasons.push("誰がどんな操作をするか（U ユースケース図）が、まだ描かれていません。");
    const checked = c.assumptions.confirmed + c.decisions.confirmed;
    if (checked === 0) reasons.push("人が確かめた仮定や決定が、まだ 1 つもありません。");
    else if (c.open > checked) {
        const provisional = board.assumptions.filter((a) => a.status === "hypothesis" && /^暫定値\s*[:：]/.test(a.text)).length;
        reasons.push(`保留が多すぎます。未確認が ${c.open} 件あり、確かめたもの（${checked} 件）より多く残っています。${provisional ? `うち ${provisional} 件は暫定値で、図の下の「残りの暫定値…はこのままでよい」でまとめて確かめられます。` : ""}`);
    }
    return { ok: reasons.length === 0, reasons, open: c.open, checked, waiting: c.waiting };
}

// The same JIRA ID rule as handoff.md: a project key, a hyphen, a number. Or NO-JIRA.
function cleanJira(value) {
    const id = String(value ?? "").normalize("NFKC").trim().toUpperCase();
    if (id === "NO-JIRA") return id;
    return /^[A-Z][A-Z0-9_]*-\d+$/.test(id) && id.length <= 40 ? id : null;
}

function applySpecRequest(board, raw, warnings) {
    if (raw === undefined) return false;
    if (raw === null) {
        if (!board.specRequest) return false;
        board.specRequest = null;
        return true;
    }
    if (typeof raw !== "object" || Array.isArray(raw) || raw.result !== "unavailable") {
        warnings.push('specRequest は { result: "unavailable", reasons: [...] } の形で渡します（仕様を出せたときは spec: { path } を送れば足ります）。');
        return false;
    }
    const reasons = (Array.isArray(raw.reasons) ? raw.reasons : [])
        .map((reason) => cleanText(reason, 300))
        .filter(Boolean)
        .slice(0, 5);
    if (!reasons.length) warnings.push("specRequest.reasons が空です。何が足りないか、何が決まれば出せるかを 1 件 1 文で入れてください。");
    board.specRequest = { state: "unavailable", by: "agent", reasons, at: now() };
    return true;
}

function publicSpec(spec) {
    if (!spec) return null;
    const { pendingApprovalId: _, ...visible } = spec;
    // inSync: the text on the board is the text of the file, as last read.
    return { ...visible, inSync: spec.syncedRev === spec.rev };
}

function publicSpecRequest(specRequest) {
    if (!specRequest) return null;
    const { sessionId: _, requestId: __, ...visible } = specRequest;
    return visible;
}

function publicBoard(board) {
    return {
        ...board,
        spec: publicSpec(board.spec),
        specRequest: publicSpecRequest(board.specRequest),
        counts: counts(board),
        project: projectInfo(),
    };
}

function answerText(question) {
    const answer = question.answer;
    if (!answer) return "";
    const chosen = Number.isInteger(answer.choice) ? question.options?.[answer.choice] : undefined;
    const other = cleanText(answer.other);
    if (chosen && other) return `${chosen}（補足: ${other}）`;
    return chosen || other || "";
}

function pendingUserInput(board) {
    return {
        answers: board.questions
            .filter((q) => q.unsent)
            .map((q) => ({ id: q.id, text: q.text, ref: q.ref || null, answer: answerText(q) })),
        assumptions: board.assumptions
            .filter((a) => a.unsent)
            .map((a) => ({ id: a.id, text: a.text, ref: a.ref || null, status: a.status, comment: a.comment || "" })),
        diagrams: board.diagrams.filter((d) => d.unsent).map((d) => ({ id: d.id, title: d.title || d.id, ok: checkKey(d) !== "" })),
    };
}

function pendingTotal(pending) {
    return pending.answers.length + pending.assumptions.length + pending.diagrams.length;
}

// ---------- Applying agent updates ----------

function upsert(list, id) {
    let item = list.find((entry) => entry.id === id);
    const created = !item;
    if (created) {
        item = { id };
        list.push(item);
    }
    return { item, created };
}

const VERDICT_LABEL = { confirmed: "合っている", rejected: "違う" };
const STATUS_WORD = { ...VERDICT_LABEL, hypothesis: "判定の取り消し" };

function applyUpdate(board, input) {
    const sending = sendingBoards.get(boardFile(storage, board.boardId))?.keys;
    const warnings = [];
    const initialSeq = board.itemSeq;
    // 版の省略は同じ確認の再送に限る。この呼び出しで採番された版は予測できても確認させない。
    const cannotConfirm = (item, current, rev) =>
        item.rev > initialSeq || (rev !== undefined ? rev !== item.rev : current !== "confirmed");
    const changedDiagrams = new Set();
    const askedQuestions = [];
    let changed = false;

    if (typeof input.title === "string" && input.title.trim()) {
        board.title = cleanText(input.title, 120);
        changed = true;
    }

    if (input.stage && typeof input.stage === "object") {
        const current = oneOf(input.stage.current, STAGES, board.stage.current);
        if (input.stage.current && current !== input.stage.current) warnings.push(`stage.current は ${STAGES.join(" / ")} のいずれかです。`);
        board.stage = { current, note: cleanText(input.stage.note ?? board.stage.note, 200) };
        changed = true;
    }

    for (const raw of Array.isArray(input.diagrams) ? input.diagrams : []) {
        const id = cleanId(raw?.id);
        if (!id) {
            warnings.push("id のない図は無視しました。");
            continue;
        }
        const existing = board.diagrams.find((d) => d.id === id);
        if (!existing && board.diagrams.length >= LIMITS.diagrams) {
            warnings.push(`図は ${LIMITS.diagrams} 枚までです。"${id}" は追加しませんでした。`);
            continue;
        }
        const kind = oneOf(raw.kind, KINDS, existing?.kind);
        if (!kind) {
            warnings.push(`図 "${id}" の kind は ${KINDS.join(" / ")} のいずれかです。`);
            continue;
        }
        const mermaid = typeof raw.mermaid === "string" ? raw.mermaid.trim() : existing?.mermaid;
        if (!mermaid) {
            warnings.push(`図 "${id}" に mermaid がありません。`);
            continue;
        }
        if (mermaid.length > LIMITS.mermaid) {
            warnings.push(`図 "${id}" の mermaid が長すぎます（${LIMITS.mermaid} 文字まで）。図を分けてください。`);
            continue;
        }
        const { item } = upsert(board.diagrams, id);
        const sourceChanged = item.mermaid !== mermaid;
        item.kind = kind;
        item.title = cleanText(raw.title ?? item.title ?? id, 120);
        item.caption = cleanText(raw.caption ?? item.caption ?? "", 400);
        if (raw.asIs !== undefined || item.asIs === undefined) item.asIs = raw.asIs === true;
        item.mermaid = mermaid;
        if (sourceChanged) {
            // One counter for the whole board, never reset: a drawing that is removed and
            // made again under the same id is never mistaken for the one it replaced.
            board.diagramSeq += 1;
            item.rev = board.diagramSeq;
            item.render = null;
            // A check was of the drawing the person saw; this one nobody has checked yet.
            if (String(item.checkSentKey || "").startsWith("ok:")) {
                warnings.push(`図 "${id}" は、人が「この図で合っている」と確かめていましたが、描き直したので、その確認は外れました。その確認を記録した決定は hypothesis に戻してください。`);
            }
            item.okRev = null;
            item.checkSentKey = "";
            markDiagram(item);
            changedDiagrams.add(item);
        }
        item.updatedAt = now();
        changed = true;
    }

    for (const raw of Array.isArray(input.assumptions) ? input.assumptions : []) {
        const id = cleanId(raw?.id);
        if (!id) continue;
        const existing = board.assumptions.find((a) => a.id === id);
        if (!existing && !cleanText(raw.text)) {
            warnings.push(`仮定 "${id}" に text がありません。`);
            continue;
        }
        if (!existing && board.assumptions.length >= LIMITS.items) {
            warnings.push("仮定が多すぎます。解決済みのものを remove してください。");
            continue;
        }
        const { item, created } = upsert(board.assumptions, id);
        const text = raw.text !== undefined ? cleanText(raw.text) || item.text : item.text;
        const ref = raw.ref === undefined ? item.ref : cleanId(raw.ref) || null;
        const revised = !created && (text !== item.text || (ref || null) !== (item.ref || null));
        const field = text !== item.text ? "文面" : "参照先";
        item.text = text;
        if (raw.ref !== undefined) item.ref = ref;
        if (raw.note !== undefined) item.note = cleanText(raw.note, 400);
        if (created || revised) {
            item.rev = ++board.itemSeq;
            if (revised) sending?.assumptions.delete(id);
            if (revised && item.status !== "hypothesis") {
                warnings.push(`仮定 "${id}" の${field}が変わったので、付いていた判定（${VERDICT_LABEL[item.status]}）を外し、仮説に戻しました。別の内容を確かめたいときは、新しい id で出してください。`);
                item.notice = `${field}が変わったので、前の判定（${VERDICT_LABEL[item.status]}）を外しました。`;
            }
            item.status = "hypothesis";
            item.statusBy = "agent";
            item.comment = "";
        }
        let named = false;
        if (raw.status !== undefined) {
            const status = oneOf(raw.status, ASSUMPTION_STATUS, null);
            if (!status) {
                warnings.push(`仮定 "${id}" の status は ${ASSUMPTION_STATUS.join(" / ")} のいずれかです。`);
            } else if (item.unsent && item.statusBy === "user" && status !== item.status) {
                // The person has said something the agent has not heard yet. Never overwrite it
                // unseen: refuse, and pass on what the person said.
                warnings.push(`仮定 "${id}" には、ユーザーがボードで付けた、まだ送られていない判定（${STATUS_WORD[item.status]}${item.comment ? `: 「${item.comment}」` : ""}）があります。status は変えていません。この判定を踏まえ、必要ならユーザーに確かめてください。受け取ったことを伝えるには、同じ判定（"${item.status}"）を送ります。`);
            } else if (!created && (revised || (status === "confirmed" && cannotConfirm(item, item.status, raw.rev)))) {
                warnings.push(`仮定 "${id}" の判定は変更していません。get_board で内容を確かめ、現在の rev を指定して別に更新してください。`);
            } else {
                named = true;
                if (status !== item.status) {
                    item.status = status;
                    item.statusBy = "agent";
                    item.notice = "";
                    if (status !== "rejected") item.comment = "";
                }
            }
        }
        // A verdict the agent set or named is one the agent knows; it is not waiting to be sent.
        if (created || revised || named) item.sentKey = verdictKey(item);
        markAssumption(item);
        changed = true;
    }

    for (const raw of Array.isArray(input.questions) ? input.questions : []) {
        const id = cleanId(raw?.id);
        if (!id) continue;
        const existing = board.questions.find((q) => q.id === id);
        if (!existing && !cleanText(raw.text)) {
            warnings.push(`質問 "${id}" に text がありません。`);
            continue;
        }
        if (!existing && board.questions.length >= LIMITS.items) {
            warnings.push("質問が多すぎます。解決済みのものを remove してください。");
            continue;
        }
        const { item, created } = upsert(board.questions, id);
        if (created) {
            item.answer = null;
            item.sentKey = "";
            item.options = [];
            item.recommended = null;
            item.allowOther = true;
            item.closed = false;
        }
        const text = raw.text !== undefined ? cleanText(raw.text) || item.text : item.text;
        let reasked = !created && text !== item.text;
        item.text = text;
        const previousRef = item.ref || null;
        if (raw.ref !== undefined) item.ref = cleanId(raw.ref) || null;
        if (raw.why !== undefined) item.why = cleanText(raw.why, 400);
        const allowedBefore = item.allowOther;
        if (raw.allowOther !== undefined) item.allowOther = raw.allowOther !== false;
        // The index the agent recommended, in the list it sent; moved below if a choice is dropped.
        let wanted = raw.recommended;
        if (wanted === undefined && !Array.isArray(raw.options)) wanted = item.recommended;
        // Choices as sent, or the stored ones when the free-text field has just been turned on.
        const sent = Array.isArray(raw.options)
            ? raw.options.map((option) => cleanText(option, 200))
            : item.allowOther && !allowedBefore
              ? item.options
              : null;
        if (sent) {
            const kept = [];
            const dropped = [];
            sent.forEach((option, index) => {
                // The board always has a free-text field ("その他") under the choices, so a choice
                // that only says "other" is the same thing twice. Keep it only where there is no field.
                const drop = !option || (item.allowOther && isOtherChoice(option));
                if (wanted === index) wanted = drop ? null : kept.length;
                if (!drop) kept.push(option);
                else if (option) dropped.push(option);
            });
            const options = kept.slice(0, 6);
            if (Number.isInteger(wanted) && wanted >= options.length) wanted = null;
            const optionsChanged = JSON.stringify(options) !== JSON.stringify(item.options);
            if (dropped.length && (created || optionsChanged)) {
                warnings.push(`質問 "${id}" の選択肢から「${dropped.join("」「")}」を外しました。ボードには選択肢の下に「その他」の自由記述欄がいつもあるので、「その他」「どれでもない」のような選択肢を入れる必要はありません。`);
            }
            if (optionsChanged) {
                item.options = options;
                if (!created) reasked = true;
            }
        }
        if (!created && previousRef !== (item.ref || null)) reasked = true;
        if (reasked) {
            delete item.shownKey;
            item.sentKey = "";
        }
        // A closed question asked anew under its id is a new question: show it again, instead of
        // filing it with the answered ones where nobody looks. Its old answer was taken in already.
        const wasClosed = item.closed;
        if (reasked && wasClosed && raw.closed !== true) item.closed = false;
        if (reasked && item.answer) {
            if (!wasClosed) {
                // An answer belongs to the question and the choices the person saw.
                warnings.push(`質問 "${id}" の${previousRef !== (item.ref || null) ? "参照先" : "文面か選択肢"}が変わったので、付いていた回答を外しました。別のことを聞きたいときは、新しい id で出してください。`);
                item.notice = "質問が変わったので、前の回答を外しました。";
            } else {
                item.notice = "";
            }
            item.answer = null;
        }
        if (raw.recommended !== undefined || reasked) {
            if (wanted === undefined) wanted = item.recommended;
            item.recommended = Number.isInteger(wanted) && wanted >= 0 && wanted < item.options.length ? wanted : null;
        }
        if ((created || reasked) && raw.closed !== true) askedQuestions.push(id);
        if (raw.closed !== undefined) {
            const closing = raw.closed === true && !item.closed;
            const unseen = closing && item.answer && answerKey(item.answer) !== (item.sentKey || "") && answerKey(item.answer) !== item.shownKey;
            if (unseen) {
                // An answer the agent has never seen is not "taken in". Show it now; closing
                // again with the same answer in place says it was read.
                item.shownKey = answerKey(item.answer);
                warnings.push(`質問 "${id}" には、ユーザーがボードで答えた、まだ送られていない回答（「${answerText(item)}」）があります。質問は閉じていません。この回答を反映してから、もう一度 closed: true を送ってください。`);
            } else {
                item.closed = raw.closed === true;
                // Closing a question says its answer has been taken in, however it arrived.
                if (item.closed) item.sentKey = answerKey(item.answer);
            }
        }
        if (created || reasked || wasClosed !== item.closed || allowedBefore !== item.allowOther) {
            const previousRev = item.rev;
            item.rev = ++board.itemSeq;
            // 自由記述欄だけの切替なら、送信中の同じ選択回答は引き続き有効。
            const entry = sending?.questions.get(id);
            if (!reasked && wasClosed === item.closed && entry && entry.rev === previousRev && !item.answer?.other && entry.key === answerKey(item.answer)) {
                entry.rev = item.rev;
            } else {
                sending?.questions.delete(id);
            }
        }
        markQuestion(item);
        changed = true;
    }

    for (const raw of Array.isArray(input.decisions) ? input.decisions : []) {
        const id = cleanId(raw?.id);
        if (!id) continue;
        const existing = board.decisions.find((d) => d.id === id);
        if (!existing && !cleanText(raw.text)) {
            warnings.push(`決定 "${id}" に text がありません。`);
            continue;
        }
        if (!existing && board.decisions.length >= LIMITS.items) {
            warnings.push("決定が多すぎます。docs に移して remove してください。");
            continue;
        }
        const { item, created } = upsert(board.decisions, id);
        const text = cleanText(raw.text) || item.text;
        const ref = raw.ref === undefined ? item.ref : cleanId(raw.ref) || null;
        const revised = !created && (text !== item.text || (ref || null) !== (item.ref || null));
        item.text = text;
        if (raw.ref !== undefined) item.ref = ref;
        if (created || revised) item.rev = ++board.itemSeq;
        if (revised) {
            if (item.confidence === "confirmed" || item.by) {
                item.confidence = "hypothesis";
                delete item.by;
                warnings.push(`決定 "${id}" の内容が変わったので、仮置きに戻しました。確認後に現在の rev を指定して更新してください。`);
            } else if (raw.by !== undefined || (raw.confidence !== undefined && raw.confidence !== item.confidence)) {
                warnings.push(`決定 "${id}" の確度と by は変更していません。get_board で内容を確かめ、現在の rev を指定して別に更新してください。`);
            }
        } else if (!created && raw.confidence === "confirmed" && cannotConfirm(item, item.confidence, raw.rev)) {
            warnings.push(`決定 "${id}" の確度は変更していません。get_board で内容を確かめ、現在の rev を指定してください。`);
        } else {
            if (raw.by !== undefined) item.by = cleanText(raw.by, 80);
            if (raw.confidence !== undefined || created) item.confidence = oneOf(raw.confidence, CONFIDENCE, item.confidence || "hypothesis");
        }
        if (created) item.at = now();
        changed = true;
    }

    if (Array.isArray(input.glossary)) {
        board.glossary = input.glossary
            .map((raw) => ({
                term: cleanText(raw?.term, 80),
                en: cleanText(raw?.en, 80),
                definition: cleanText(raw?.definition, 400),
                status: oneOf(raw?.status, GLOSSARY_STATUS, "candidate"),
            }))
            .filter((entry) => entry.term)
            .slice(0, LIMITS.items);
        changed = true;
    }

    if (input.remove && typeof input.remove === "object") {
        for (const key of ["diagrams", "assumptions", "questions", "decisions"]) {
            const ids = Array.isArray(input.remove[key]) ? input.remove[key].map(cleanId) : [];
            if (!ids.length) continue;
            const sent = sending?.[key];
            for (const id of ids) sent?.delete(id);
            const before = board[key].length;
            board[key] = board[key].filter((entry) => !ids.includes(entry.id));
            if (board[key].length !== before) changed = true;
        }
    }

    // A draft with nothing on it for the person to judge leaves them asking what to do.
    for (const diagram of changedDiagrams) {
        if (diagram.asIs || !board.diagrams.includes(diagram)) continue;
        if (isBare(board, diagram)) {
            warnings.push(`図 "${diagram.id}" には、人が判定できる仮定も質問も付いていません。描くために置いた仮定（暫定値を含む）を ref: "${diagram.id}" で付けてください。本当に確かめることがないときは、そのままでかまいません。ボードには「この図で合っている」「直したいところを書く」が出ます。`);
        }
    }

    const diagramIds = new Set(board.diagrams.map((d) => d.id));
    for (const entry of [...board.assumptions, ...board.questions, ...board.decisions]) {
        if (entry.ref && !diagramIds.has(entry.ref)) warnings.push(`"${entry.id}" の ref "${entry.ref}" に一致する図がありません（全体扱いで表示します）。`);
    }

    return { changed, changedDiagrams: [...changedDiagrams].filter((d) => board.diagrams.includes(d)), askedQuestions, warnings };
}

// ---------- Handoff spec ----------
//
// The spec is a file in the repository, and the file is what the implementing agent
// reads. So the board shows the file: given a path, it reads the text from there, and
// reads it again whenever the agent says the file changed. What a person confirms on
// the board is then the text of the file, not a second copy typed out for the board.

function normalizeSpecText(value) {
    return String(value ?? "")
        .replace(/^﻿/, "")
        .replace(/\r\n?/g, "\n")
        .trim();
}

async function readSpecFile(path) {
    const root = projectRoot;
    const file = join(root, ...path.split("/"));
    try {
        // A link may point anywhere; only a file that really lies inside the repository is read.
        const [real, realRoot] = await Promise.all([realpath(file), realpath(root)]);
        if (real !== realRoot && !real.startsWith(realRoot + sep)) return { file, error: "リポジトリの外を指すリンクです" };
        const info = await stat(real);
        if (!info.isFile()) return { file, error: "ファイルではありません" };
        if (info.size > LIMITS.spec * 4) return { file, error: "大きすぎます" };
        return { file, text: normalizeSpecText(await readFile(real, "utf8")) };
    } catch (error) {
        const notFound = error.code === "ENOENT";
        return { file, notFound, error: notFound ? "見つかりません" : error.message };
    }
}

// A spec states its own status in two lines above its first "## " heading. When the
// status changes, the board rewrites exactly those two lines and tells the agent to make
// the same edit in the file. Nothing below the first "## " heading is ever touched.
const SPEC_STATUS_LINE = /^- 状態: .*$/m;
const SPEC_APPROVAL_LINE = /^- 承認: .*$/m;

function specHead(text) {
    const cut = text.search(/^## /m);
    return cut === -1 ? [text, ""] : [text.slice(0, cut), text.slice(cut)];
}

function validateSpecText(text) {
    if (!text.trim()) return "仕様の本文がありません。spec.path に仕様のファイルの場所を渡してください。";
    if (text.length > LIMITS.spec) return `仕様の本文が長すぎます（${LIMITS.spec} 文字まで）。対象を分けてください。`;
    const [head, rest] = specHead(text);
    const lines = head.split("\n");
    const statuses = lines.filter((line) => SPEC_STATUS_LINE.test(line));
    const approvals = lines.filter((line) => SPEC_APPROVAL_LINE.test(line));
    if (!statuses.length || !approvals.length) {
        return "仕様の冒頭（最初の ## より前）に「- 状態: 下書き」と「- 承認: （未承認）」の行がありません。handoff.md のテンプレートどおりに入れてください。";
    }
    if (statuses.length > 1 || approvals.length > 1) return "仕様の冒頭の「状態」「承認」の行は、それぞれ 1 行だけにしてください。";
    const body = rest || lines.filter((line) => !/^- (状態|承認|版|JIRA|もとのモデル): /.test(line)).join("\n");
    if (!body.replace(/^#+ .*$/gm, "").trim()) return "仕様の本文がありません。";
    return null;
}

function invalidateSync(board) {
    if (board.spec?.syncedRev == null) return { changed: false };
    board.spec = { ...board.spec, syncedRev: null };
    return { changed: true, failed: true };
}

function stampHeader(text, statusLine, approvalLine) {
    let [head, rest] = specHead(text);
    const lines = [];
    if (SPEC_STATUS_LINE.test(head)) {
        head = head.replace(SPEC_STATUS_LINE, () => statusLine);
        lines.push(statusLine);
    }
    if (SPEC_APPROVAL_LINE.test(head)) {
        head = head.replace(SPEC_APPROVAL_LINE, () => approvalLine);
        lines.push(approvalLine);
    }
    return { text: head + rest, lines };
}

const confirmedHeader = (text, how) => stampHeader(text, "- 状態: 確定", `- 承認: ${how}（${localDate()}）`);
const draftHeader = (text) => stampHeader(text, "- 状態: 下書き", "- 承認: （未承認）");

function firstDifference(a, b) {
    const left = a.split("\n");
    const right = b.split("\n");
    for (let i = 0; i < Math.max(left.length, right.length); i += 1) {
        if (left[i] !== right[i]) return { line: i + 1, was: (left[i] ?? "（行なし）").slice(0, 80), is: (right[i] ?? "（行なし）").slice(0, 80) };
    }
    return null;
}

const BLANK_SPEC = { text: "", path: null, source: null, status: "draft", rev: 0, syncedRev: null, updatedAt: null, checkedAt: null, approvedAt: null, approvedBy: null };

// Puts a new status (and the header lines that say it) on the spec as it stands.
function withStatus(board, current, status, how) {
    const error = validateSpecText(current.text);
    if (error) return { error };
    const { pendingApprovalId: _, ...base } = current;
    const stamped = status === "confirmed" ? confirmedHeader(base.text, how) : draftHeader(base.text);
    if (stamped.text.length > LIMITS.spec) return { error: validateSpecText(stamped.text) };
    return {
        spec: {
            ...base,
            text: stamped.text,
            status,
            rev: ++board.specSeq,
            syncedRev: null,
            updatedAt: now(),
            approvedAt: status === "confirmed" ? now() : null,
            approvedBy: status === "confirmed" ? (how.startsWith("sudoボード") ? "user" : "chat") : null,
        },
        headerLines: stamped.lines,
    };
}

function specPathToRead(board, raw) {
    if (raw === undefined || raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
    if (raw.text !== undefined) return null;
    let path = board.spec?.path ?? null;
    if (raw.path !== undefined) {
        const cleaned = raw.path === null || raw.path === "" ? null : cleanSpecPath(raw.path);
        if (cleaned !== null || !raw.path) path = cleaned;
    }
    return path;
}

function applySpec(board, raw, warnings, prefetched = null) {
    if (raw === undefined) return { changed: false };
    if (raw !== null && (typeof raw !== "object" || Array.isArray(raw))) {
        warnings.push("spec は { path }（ファイルから読む）か { text, path } の形で渡します。");
        return { changed: false };
    }
    if (raw === null || (raw.text !== undefined && !normalizeSpecText(raw.text))) {
        if (!board.spec) return { changed: false };
        board.spec = null;
        return { changed: true };
    }

    let path = board.spec?.path ?? null;
    if (raw.path !== undefined) {
        const cleaned = raw.path === null || raw.path === "" ? null : cleanSpecPath(raw.path);
        if (cleaned === null && raw.path) warnings.push("spec.path は、リポジトリのルートからの相対パス（英数字と . _ - / だけ、.md で終わる）で渡します。保存先は更新していません。");
        else path = cleaned;
    }

    function rejectSpec() {
        if (raw.text !== undefined || path !== board.spec?.path) return { changed: false };
        if (raw.status === "draft" && board.spec.status === "confirmed") {
            const result = withStatus(board, board.spec, "draft");
            if (!result.error) {
                board.spec = result.spec;
                return { changed: true, headerLines: result.headerLines };
            }
            warnings.push(result.error);
        }
        return invalidateSync(board);
    }

    // The text: given outright, or read from the file the path names.
    let given = null;
    if (raw.text !== undefined) {
        given = { text: normalizeSpecText(raw.text), source: "text" };
    } else if (path && prefetched && prefetched.path === path) {
        const read = prefetched.read;
        if (read.error === undefined) {
            given = { text: read.text, source: "file" };
        } else {
            if (!rootKnown) warnings.push("ボードは、どのリポジトリで動いているかが分かっていません。open の入力に root（リポジトリのルートの絶対パス）を渡して、ボードを開き直してください。");
            warnings.push(`仕様のファイルを読めませんでした（${read.file}: ${read.error}）。ファイルを保存してから spec: { path } を送り直してください。ボードがファイルを読めない環境では、spec.text に本文を入れて送れます（その場合、ボードはファイルと照合できません）。`);
            if (raw.status === "confirmed") warnings.push("仕様のファイルを読めないので、確定にはしていません。ボードがファイルを読めない環境では、本文（spec.text）も一緒に送ってください。");
            return rejectSpec();
        }
    }

    const current = board.spec || BLANK_SPEC;
    const text = given ? given.text : current.text;
    const error = validateSpecText(text);
    if (error) {
        warnings.push(error);
        if (!text || text.length > LIMITS.spec) return rejectSpec();
    }
    if (raw.status !== undefined && !SPEC_STATUS.includes(raw.status)) warnings.push(`spec.status は ${SPEC_STATUS.join(" / ")} のいずれかです。`);

    let next = { ...current, path };
    let headerLines = null;
    // A file that differs from the board only in its "状態" and "承認" lines is one where
    // those two lines have not been written yet: the wording is the same, nothing to re-read.
    const headerOnly = !error && path === current.path && current.status === "confirmed" && text !== current.text && draftHeader(text).text === draftHeader(current.text).text;
    if (path !== current.path || (!headerOnly && text !== current.text)) {
        // New wording is a draft until a person has read it and said so.
        if (current.status === "confirmed" && path !== current.path) {
            warnings.push("仕様の保存先が変わったので、下書きに戻しています。");
        } else if (current.status === "confirmed") {
            const diff = firstDifference(current.text, text);
            warnings.push(
                `${given.source === "file" ? "仕様のファイルの本文が、確定した本文と違っていました" : "確定した仕様の本文が変わりました"}。下書きに戻しています（最初の違いは ${diff.line} 行目。確定した本文:「${diff.was}」／いまの本文:「${diff.is}」）。意図した変更でなければファイルを元に戻し、意図した変更なら人に読み直してもらってください。`,
            );
        }
        next = { ...next, text, status: "draft", rev: ++board.specSeq, syncedRev: null, updatedAt: now(), approvedAt: null, approvedBy: null };
        delete next.pendingApprovalId;
        if (raw.status === "confirmed") {
            warnings.push(`${text !== current.text ? "本文" : "保存先"}が変わったので、確定にはしていません。人が新しい本文（rev ${next.rev}）を読み、確定と明言してから、spec: { status: "confirmed", rev: ${next.rev} } を送ってください。`);
        }
    } else if (!error && SPEC_STATUS.includes(raw.status) && raw.status !== current.status) {
        if (raw.status === "confirmed" && raw.rev !== current.rev) {
            warnings.push(`確定にはしていません。人が読んだ版を spec.rev で指定してください（いまの rev は ${current.rev}）。`);
        } else {
            const result = withStatus(board, next, raw.status, "チャットで確定");
            if (result.error) warnings.push(result.error);
            else ({ spec: next, headerLines } = result);
        }
    }
    if (given) {
        next.source = given.source;
        if (given.source === "file") {
            // In step with the file only when the board's text is the file's text, character
            // for character. After a status change the board is ahead until the file follows.
            next.checkedAt = now();
            next.syncedRev = !error && next.text === given.text ? next.rev : null;
            if (headerOnly && next.text !== given.text && !headerLines?.length) {
                const [head] = specHead(next.text);
                const lines = [head.match(SPEC_STATUS_LINE)?.[0], head.match(SPEC_APPROVAL_LINE)?.[0]].filter(Boolean);
                warnings.push(`仕様のファイルの冒頭の「状態」「承認」の行が、ボードとまだ違います（本文はボードと同じです）。ファイルの同じ行を次のとおりに書き換えてから、もう一度 spec: { path } を送ってください。\n${lines.join("\n")}`);
            }
        } else {
            next.syncedRev = null;
        }
    }

    if (JSON.stringify(next) === JSON.stringify(board.spec)) return { changed: false, headerLines };
    board.spec = next;
    return { changed: true, headerLines };
}

function specSummary(board, headerLines) {
    const spec = board.spec;
    if (!spec) return null;
    const summary = { status: spec.status, rev: spec.rev, path: spec.path, source: spec.source, inSync: spec.syncedRev === spec.rev };
    if (headerLines?.length) {
        summary.headerLines = headerLines;
        summary.next = `仕様のファイルの冒頭にある同じ行を、headerLines のとおりに書き換えてから、spec: { path } を送って照合してください。`;
    }
    return summary;
}

// ---------- Render feedback (the panel reports Mermaid errors and how well a drawing fits) ----------

// Below this the panel stops shrinking a drawing to fit and scrolls it sideways instead,
// because its labels would be too small to read. Keep in step with READABLE in public/app.js.
const READABLE_FIT = 0.7;

function tooWideWarning({ id, fit }) {
    return `図 "${id}" は横に広く、いまのパネルの幅では ${Math.round(fit * 100)}% に縮めないと全体が入りません。ボードは文字が読める大きさのまま、横スクロールで表示しています。1 回だけ、幅を詰めて送り直してください（上から下の向きにする、横に並ぶ要素を 3 つまでにする、長い名前を <br/> で折り返す、図を分ける）。それでも収まらなければ、そのまま進めてかまいません。`;
}

const renderWaiters = new Map();

// More than one panel can be open on a board, and only one that is showing a drawing can
// say how it fits. A report without a measurement is held for a moment in case a measured
// one follows, so that the agent hears about a drawing that is too wide.
const MEASURE_GRACE_MS = 300;

function waitForRender(boardId, diagram) {
    const key = `${boardId}\n${diagram.id}\n${diagram.rev}`;
    return new Promise((resolve) => {
        let unmeasured = null;
        let grace = null;
        let settled = false;
        const finish = (result) => {
            if (settled) return;
            settled = true;
            if (renderWaiters.get(key) === entry) renderWaiters.delete(key);
            clearTimeout(timer);
            clearTimeout(grace);
            resolve({ id: diagram.id, ok: result?.ok ?? null, error: result?.error || null, fit: result?.fit ?? null });
        };
        const entry = {
            report(result) {
                if (!result.ok || result.fit !== null) {
                    finish(result);
                    return;
                }
                unmeasured = result;
                grace ??= setTimeout(() => finish(unmeasured), MEASURE_GRACE_MS);
            },
            cancel() {
                finish(unmeasured);
            },
        };
        const timer = setTimeout(() => finish(unmeasured), RENDER_WAIT_MS);
        renderWaiters.set(key, entry);
    });
}

function cancelAllRenderWaiters() {
    const entries = [...renderWaiters.values()];
    renderWaiters.clear();
    for (const entry of entries) entry.cancel();
}

// ---------- Local HTTP server (loopback only) ----------

let token = "";
let tokenBuffer = Buffer.alloc(0);

function rotateToken() {
    token = randomBytes(24).toString("hex");
    tokenBuffer = Buffer.from(token);
}

rotateToken();

const clients = new Map();
const statuses = new Map();
let port = 0;

const MIME = {
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
};

const STATIC_FILES = new Map([
    ["/app.js", join(PUBLIC_DIR, "app.js")],
    ["/inputs.js", join(PUBLIC_DIR, "inputs.js")],
    ["/style.css", join(PUBLIC_DIR, "style.css")],
    ["/vendor/mermaid.tiny.js", join(PUBLIC_DIR, "vendor", "mermaid.tiny.js")],
]);

const CSP = [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "font-src 'self' data:",
    "connect-src 'self'",
    "base-uri 'none'",
    "form-action 'none'",
].join("; ");

function checkToken(value) {
    const candidate = Buffer.from(String(value ?? ""));
    return candidate.length === tokenBuffer.length && timingSafeEqual(candidate, tokenBuffer);
}

function removeClient(boardId, res) {
    const set = clients.get(boardId);
    if (set?.delete(res) && !set.size) clients.delete(boardId);
}

// Allow bursts of full board snapshots, but cap the backlog per panel.
// EventSource gets the latest snapshot on reconnect.
const MAX_SSE_BACKLOG = 4 * 1024 * 1024;

function streamClosed(res) {
    return res.destroyed || res.writableEnded || res.closed || res.socket?.destroyed;
}

function writeEventStream(boardId, res, payload, headers) {
    try {
        if (!streamClosed(res) && (res.writableLength ?? 0) <= MAX_SSE_BACKLOG) {
            if (headers) res.writeHead(200, headers);
            res.write(payload);
            if ((res.writableLength ?? 0) <= MAX_SSE_BACKLOG) return;
        }
    } catch {
        // One dropped connection must not interrupt delivery to the others.
    }
    removeClient(boardId, res);
    try {
        if (!res.destroyed && !res.writableEnded) res.destroy();
    } catch {
        // The transport may already be gone.
    }
}

function broadcast(boardId, event, data) {
    const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const res of clients.get(boardId) || []) writeEventStream(boardId, res, payload);
}

function disconnectAllClients() {
    const all = [...clients.values()];
    clients.clear();
    for (const set of all) {
        for (const res of set) {
            try {
                if (!res.destroyed && !res.writableEnded) res.end();
            } catch {
                // Closing a dropped connection must not block switching repositories.
            }
        }
    }
}

// A comment line now and then keeps the event stream open through anything that drops
// quiet connections.
function keepAlive() {
    for (const [boardId, set] of clients) {
        for (const res of set) writeEventStream(boardId, res, ": keep-alive\n\n");
    }
}
setInterval(keepAlive, 20000).unref();

// Whether the agent is working right now, for the panel's "考え中" bar. There is one agent
// per session, so this is one value for every board. Comes from the session's turn events
// where the runtime delivers them, and from our own sends where it does not; cleared when
// the session goes idle. A turn that never reports its end is let go after a while, so the
// bar never spins for good.
const ACTIVITY_LIMIT_MS = 15 * 60 * 1000;
let agentActivity = { busy: false, intent: "", since: null };
let activityTimer = null;
// Separate SDK turn activity from board-originated sends in the current generation, so
// concurrent failed sends clear busy once none remain without disturbing an active turn.
let turnActivityBusy = false;
let deliveredSendBusy = false;
let activeSendEpoch = 0;
const pendingSendTokens = new Set();

function resetActivityState() {
    turnActivityBusy = false;
    deliveredSendBusy = false;
    pendingSendTokens.clear();
    activeSendEpoch += 1;
}

function recomputeBusy(gen = repoGeneration, intentUpdate = undefined) {
    if (gen !== repoGeneration) return;
    const busy = turnActivityBusy || deliveredSendBusy || pendingSendTokens.size > 0;
    setAgentActivity(intentUpdate !== undefined ? { busy, intent: intentUpdate } : { busy }, gen);
}

function setAgentActivity(next, gen = repoGeneration) {
    if (gen !== repoGeneration) return;
    const busy = Boolean(next.busy);
    const value = { busy, intent: busy ? cleanText(next.intent ?? agentActivity.intent, 120) : "", since: busy ? agentActivity.since || Date.now() : null };
    // Every sign of work starts the limit again, so a long turn is not cut off midway.
    clearTimeout(activityTimer);
    activityTimer = busy
        ? setTimeout(() => {
              if (gen !== repoGeneration) return;
              resetActivityState();
              setAgentActivity({ busy: false }, gen);
          }, ACTIVITY_LIMIT_MS)
        : null;
    activityTimer?.unref?.();
    if (JSON.stringify(value) === JSON.stringify(agentActivity)) return;
    agentActivity = value;
    for (const boardId of clients.keys()) broadcast(boardId, "agent", agentActivity);
}

function setStatus(boardId, status, gen = repoGeneration) {
    if (gen !== repoGeneration) return;
    const value = { state: "idle", message: "", ...status, at: Date.now() };
    statuses.set(boardId, value);
    broadcast(boardId, "status", value);
}

function sendJson(res, status, body, extraHeaders = {}) {
    res.writeHead(status, {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
        ...extraHeaders,
    });
    res.end(JSON.stringify(body));
}

function readBody(req) {
    return new Promise((resolve, reject) => {
        const chunks = [];
        let size = 0;
        let tooLarge = false;
        req.on("data", (chunk) => {
            size += chunk.length;
            if (tooLarge) return;
            if (size > LIMITS.body) {
                // Stop keeping the body but let it finish arriving, so the refusal can be read.
                tooLarge = true;
                chunks.length = 0;
                reject(Object.assign(new Error("送られた内容が大きすぎます。"), { status: 413 }));
                return;
            }
            chunks.push(chunk);
        });
        req.on("end", () => {
            if (tooLarge) return;
            try {
                const text = Buffer.concat(chunks).toString("utf8");
                const body = text ? JSON.parse(text) : {};
                if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("not an object");
                resolve(body);
            } catch {
                reject(Object.assign(new Error("送られた内容を読めませんでした。"), { status: 400 }));
            }
        });
        req.on("error", reject);
    });
}

async function serveFile(res, file, extraHeaders = {}) {
    const ext = file.slice(file.lastIndexOf("."));
    const body = await readFile(file);
    res.writeHead(200, {
        "content-type": MIME[ext] || "application/octet-stream",
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
        ...extraHeaders,
    });
    res.end(body);
}

async function handleRequest(req, res) {
    const host = String(req.headers.host || "");
    if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) {
        res.writeHead(403).end("Forbidden");
        return;
    }
    const url = new URL(req.url, `http://${host}`);
    const origin = req.headers.origin;
    if (req.method !== "GET" && origin && origin !== `http://${host}`) {
        res.writeHead(403).end("Forbidden");
        return;
    }

    if (req.method === "GET" && STATIC_FILES.has(url.pathname)) {
        await serveFile(res, STATIC_FILES.get(url.pathname));
        return;
    }
    if (req.method === "GET" && url.pathname === "/favicon.ico") {
        res.writeHead(204).end();
        return;
    }

    if (!checkToken(url.searchParams.get("t"))) {
        res.writeHead(403).end("Forbidden");
        return;
    }
    const gen = repoGeneration;
    const boardId = sanitizeBoardId(url.searchParams.get("board"));
    const board = await loadBoard(boardId);
    const body = req.method === "POST" ? await readBody(req) : null;
    return commit(() => {
        if (gen !== repoGeneration) throw Object.assign(new Error(STALE_REPO_MESSAGE), { status: 403 });
        if (boards.get(boardId) !== board) throw Object.assign(new Error(CLEARED_MESSAGE), { status: 409 });
        return serveBoard(req, res, url, board, body);
    });
}

async function serveBoard(req, res, url, board, body) {
    const { boardId } = board;
    if (req.method === "GET" && url.pathname === "/") {
        await serveFile(res, join(PUBLIC_DIR, "index.html"), { "content-security-policy": CSP, "referrer-policy": "no-referrer" });
        return;
    }

    if (req.method === "GET" && url.pathname === "/events") {
        if (streamClosed(res)) return;
        const initial = "retry: 1500\n\n" +
            `event: board\ndata: ${JSON.stringify(publicBoard(board))}\n\n` +
            `event: status\ndata: ${JSON.stringify(statuses.get(boardId) || { state: "idle", message: "" })}\n\n` +
            `event: agent\ndata: ${JSON.stringify(agentActivity)}\n\n`;
        let set = clients.get(boardId);
        if (!set) {
            set = new Set();
            clients.set(boardId, set);
        }
        set.add(res);
        const remove = () => removeClient(boardId, res);
        req.on("error", remove);
        res.on("close", remove);
        res.on("error", remove);
        writeEventStream(boardId, res, initial, {
            "content-type": "text/event-stream; charset=utf-8",
            "cache-control": "no-store",
            connection: "keep-alive",
            "x-accel-buffering": "no",
        });
        return;
    }

    if (req.method === "GET" && url.pathname === "/api/board") {
        sendJson(res, 200, { board: publicBoard(board), status: statuses.get(boardId) || { state: "idle", message: "" }, agent: agentActivity });
        return;
    }

    if (req.method === "POST" && url.pathname === "/api/answer") {
        const question = board.questions.find((q) => q.id === cleanId(body.questionId));
        if (!question) return sendJson(res, 404, { ok: false, message: "質問が見つかりません。ボードが更新された可能性があります。" });
        if (question.closed || body.rev !== question.rev) return sendJson(res, 409, { ok: false, message: "質問が変更されたか、閉じられました。最新の質問を確認してください。" });
        const choice = Number.isInteger(body.choice) && body.choice >= 0 && body.choice < question.options.length ? body.choice : null;
        const other = question.allowOther === false ? "" : cleanText(body.other, LIMITS.answer);
        question.answer = choice === null && !other ? null : { choice, other, at: now() };
        question.notice = "";
        markQuestion(question);
        touch(board);
        return sendJson(res, 200, { ok: true });
    }

    if (req.method === "POST" && url.pathname === "/api/assumption") {
        const assumption = board.assumptions.find((a) => a.id === cleanId(body.id));
        if (!assumption) return sendJson(res, 404, { ok: false, message: "仮定が見つかりません。ボードが更新された可能性があります。" });
        if (body.rev !== assumption.rev) return sendJson(res, 409, { ok: false, message: "仮定が変わりました。最新の内容を確認してください。" });
        const status = oneOf(body.status, ASSUMPTION_STATUS, assumption.status);
        // A reason belongs to "違う" only; it does not ride along to another verdict.
        const comment = status === "rejected" ? cleanText(body.comment ?? assumption.comment, LIMITS.answer) : "";
        if (status !== assumption.status || comment !== (assumption.comment || "")) {
            assumption.status = status;
            assumption.comment = comment;
            assumption.statusBy = "user";
            assumption.notice = "";
            markAssumption(assumption);
            touch(board);
        }
        return sendJson(res, 200, { ok: true });
    }

    if (req.method === "POST" && url.pathname === "/api/diagram-check") {
        const diagram = board.diagrams.find((d) => d.id === cleanId(body.id));
        if (!diagram) return sendJson(res, 404, { ok: false, message: "図が見つかりません。ボードが更新された可能性があります。" });
        // A check is of the drawing the person looked at. If it has been redrawn since, say so.
        // Taking a check back needs no rev: a redrawn drawing has none to take back anyway.
        if (body.ok === true && body.rev !== diagram.rev) return sendJson(res, 409, { ok: false, message: "図が描き直されました。新しい図を見てから、もう一度押してください。" });
        diagram.okRev = body.ok === true ? diagram.rev : null;
        markDiagram(diagram);
        touch(board);
        return sendJson(res, 200, { ok: true });
    }

    if (req.method === "POST" && url.pathname === "/api/render-result") {
        const diagram = board.diagrams.find((d) => d.id === cleanId(body.id));
        if (diagram && diagram.rev === body.rev) {
            const ok = body.ok === true;
            // fit: how far the drawing had to shrink to fit the panel as it is sized now
            // (1 = not at all). Absent when the drawing was not showing and so not measured.
            const fit = ok && typeof body.fit === "number" && body.fit > 0 && body.fit <= 1 ? Math.round(body.fit * 100) / 100 : null;
            const result = { rev: diagram.rev, ok, error: ok ? null : cleanText(body.error, 600) || "Mermaid の描画に失敗しました。", fit };
            const firstReport = !diagram.render;
            diagram.render = result;
            renderWaiters.get(`${boardId}\n${diagram.id}\n${diagram.rev}`)?.report(result);
            if (firstReport) scheduleSave(board);
        }
        return sendJson(res, 200, { ok: true });
    }

    if (req.method === "POST" && url.pathname === "/api/approve-spec") {
        const result = await approveSpec(board, body.rev);
        return sendJson(res, result.ok ? 200 : result.status || 409, result);
    }

    if (req.method === "POST" && url.pathname === "/api/request-spec") {
        const result = await requestSpec(board, body.jira, { comment: cleanText(body.comment, LIMITS.text), context: cleanText(body.context, 120) });
        return sendJson(res, result.ok ? 200 : result.status || 409, result);
    }

    if (req.method === "POST" && url.pathname === "/api/submit") {
        const result = await submitToAgent(board, { comment: cleanText(body.comment, LIMITS.text), context: cleanText(body.context, 120) });
        return sendJson(res, result.ok ? 200 : result.status || 409, result);
    }

    res.writeHead(404).end("Not found");
}

const server = createServer((req, res) => {
    handleRequest(req, res).catch((error) => {
        if (!error.status) log(`Request failed: ${error.message}`, "warning");
        if (res.headersSent) {
            res.end();
            return;
        }
        // An over-long body is still arriving: say no, then let the connection go.
        if (error.status === 413) req.resume();
        sendJson(res, error.status || 500, { ok: false, message: error.message }, error.status === 413 ? { connection: "close" } : {});
    });
});

port = await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve(server.address().port));
});

// ---------- Board → agent ----------

const STATUS_LABEL = { ...VERDICT_LABEL, hypothesis: "判定を取り消した（まだ分からない）" };

function answerLines(pending) {
    const lines = [];
    if (pending.answers.length) {
        lines.push("## 質問への回答");
        for (const a of pending.answers) lines.push(`- [${a.id}] ${a.text}${a.ref ? `（対象の図: ${a.ref}）` : ""} → ${a.answer ? `「${a.answer}」` : "回答を取り消した"}`);
        lines.push("");
    }
    if (pending.diagrams.length) {
        lines.push("## 図の確認（仮定も質問も付いていない図）");
        for (const d of pending.diagrams) lines.push(`- [${d.id}] ${d.title} → ${d.ok ? "この図で合っている" : "「この図で合っている」を取り消した"}`);
        lines.push("");
    }
    if (pending.assumptions.length) {
        lines.push("## 仮定への判定");
        for (const a of pending.assumptions) {
            lines.push(`- [${a.id}] ${a.text}${a.ref ? `（対象の図: ${a.ref}）` : ""} → ${STATUS_LABEL[a.status]}${a.comment ? `: 「${a.comment}」` : ""}`);
        }
        lines.push("");
    }
    return lines;
}

function commentLines(comment, context) {
    return comment ? [`## 補足・指摘${context ? `（表示中: ${context}）` : ""}`, comment, ""] : [];
}

const OUTPUT_STEP = "最初に outputs.md に従い、このセッションで選んだ出力先を使う。未選択なら既存の場所を示して確認し、新規なら 3 択をチャットで出す。確認とパスの検証が済むまで書き込まない。";

function buildPrompt(board, pending, comment, context) {
    const lines = [`sudoボード「${board.title}」（boardId: ${board.boardId}）で、ユーザーが回答しました。`, "", ...answerLines(pending)];
    lines.push(...commentLines(comment, context));
    lines.push(
        "sudo-modeling スキルの手順で続けてください。",
        OUTPUT_STEP,
        "「仕様を出す」の確認への回答なら、押し直しを待たずに handoff.md の 7 に従って同じ依頼を再開する。",
        `1. 回答を決定として記録する（update_board の decisions）。確度は答え方で決める。言い切った回答は confirmed、「たぶん」「とりあえず」のような留保つきは hypothesis、「分からない」は unverified。by には、回答した人の名前が分かるときだけ名前を書き、分からなければ「ボードの回答」と書く。${pending.diagrams.length ? "「この図で合っている」とされた図は、「（図のタイトル）の図は、人が見て合っていると確かめた」という confirmed の決定にし、ref にその図の id を付ける。取り消されたときは、その決定を hypothesis に戻す。" : ""}`,
        "2. 影響する図・仮定・用語を更新し、回答済みの質問は closed: true にする。「違う」とされた仮定は、正しい内容が分かれば決定に残して remove する。分からなければ新しい質問にして、仮定は remove する。",
        "3. 次の分かれ目（違っていたら作る範囲・データの形・業務のルールが変わるもの）だけを、図を指す選択式の質問にして、update_board の questions でボードに出す（0〜3 問。なければ出さない）。チャットにだけ書かない。新しい質問には、まだ使っていない id を付ける。選択肢に「その他」「どれでもない」は入れない（ボードに自由記述欄がある）。質問がないときは、stage.note に次に何をするかを書く。新しく描いた図には、描くために置いた仮定（暫定値を含む）を必ず ref で付ける。細部は質問にせず、暫定値の一覧にする。質問は増やさず、図の下の「残りの暫定値 N 件はこのままでよい」を押してもらう。押された暫定値は、上の「仮定への判定」に「合っている」で届く。補足に「一覧を確認した」と書かれたときも確認とみなす。どちらもなければ、未判定の暫定値は hypothesis のままにする。補足で確認が明示され、修正も留保もない項目だけ、get_board でその仮定を確認し、必ず現在の rev と一緒に status: \"confirmed\" を送る。",
        "1〜3 は原則 1 回の update_board でまとめて送る。既存の仮定・決定を confirmed にするときは get_board で確認した現在の rev を添え、文面・ref の変更とは別に送る。",
        "4. 選んだモデルのフォルダ配下のファイルも同じ内容に更新する。仕様がある場合は handoff.md の「仕様を更新する条件」に従う。",
        "出力先の確認と仕様の保存先の報告を除き、チャットには、変わった点と次に見てほしい箇所だけを短く書いてください。質問の全文はチャットに繰り返さないでください。",
    );
    return lines.join("\n");
}

const SPEC_PATH_REPORT = "チャットに spec.md と spec.html の実際の保存先を両方書く（作れなかった HTML は除く）。";

function specHtmlStep(path, action) {
    const arg = path?.startsWith("-") ? "./" + path : path;
    return `spec-html.md に従い、リポジトリのルートで node <スキルのフォルダ>/scripts/spec-html.mjs ${arg || "<仕様のファイルの相対パス>"} を実行して、隣に spec.html を${action}する。前に --inline-mermaid で作ったときは、生成にも検査にも同じ指定を付ける。同じコマンドに --check を付けて「最新」を確かめる。実行環境の制約で作れないときは、その旨をチャットで伝え、spec.md だけで進める。`;
}

function buildSpecRequestPrompt(board, pending, { jira, path, readiness, comment, context }) {
    const carried = pendingTotal(pending);
    const steps = [];
    if (carried || comment || readiness.waiting) {
        steps.push("上の回答と補足・指摘、ボードで反映待ちになっているもの（「違う」とされた仮定、閉じていない回答済みの質問）を、先にいつもの手順でモデルに反映する（決定に記録し、図を直し、質問を閉じる）。補足に「一覧を確認した」とあれば、修正も留保もない暫定値を、get_board で確かめた現在の rev を付けて confirmed にする。新しい質問は出さない。");
    }
    steps.push(
        "仕様を生成できるかを、handoff.md の「7. 途中で出力を頼まれたとき」の基準で判定する。ボードの機械的な確認は通っているが、中身のつじつまはまだ誰も見ていない。",
        "生成できないときは、仕様のファイルを書かない。update_board で specRequest: { result: \"unavailable\", reasons: [...] } を送る。reasons には、足りないものと、何が決まれば出せるかを、1 件 1 文で 5 件まで書く。チャットにも「仕様は生成不可」と、その理由を短く書いて、そこで止まる。",
        `生成できるときは、handoff.md の 1〜4 のとおりに下書きを書き、選んだ出力先に保存する（すでにファイルがあるときは、handoff.md の 2 の 4 を守る）。未確認のものは、すべて「10. 未確定事項と仮定」に載せる。update_board で spec: { path: "<実際の仕様の相対パス>" } を送る（text は送らない）。stage.current は変えない。確定にはしない。`,
        specHtmlStep(null, "生成"),
        SPEC_PATH_REPORT + "あわせて「10. 未確定事項と仮定」の振り分け（実装の前に確かめるもの、仮定のまま渡すもの）の件数だけを短く書く。",
    );
    return [
        `sudoボード「${board.title}」（boardId: ${board.boardId}）で、ユーザーが「仕様を出す」を押しました。モデリングの途中で、いまの内容から引き渡し仕様の下書きを出す依頼です。`,
        "",
        jira ? `- JIRA ID: ${jira}（ユーザーがボードで入力した値です。②で選んだ ID と食い違うときは書く前に確認し、一致するときは聞き直さないでください）` : "- JIRA ID: 確認済みの値を使い、未確認のときだけ聞いてください。",
        ...(path ? [`- 表示中の仕様: ${path}（選択や ID と食い違うときは書く前に確認）`] : []),
        `- ボードの集計: 未確認 ${readiness.open} 件、確かめたもの ${readiness.checked} 件、反映待ち ${readiness.waiting} 件`,
        "",
        ...answerLines(pending),
        ...commentLines(comment, context),
        "sudo-modeling スキルの handoff.md の手順で進めてください。順番を守り、「止まる」に当たったら、その先には進まないでください。",
        OUTPUT_STEP,
        "出力先や JIRA ID の確認で止まるときは、update_board の stage.note に「チャットで出力先を確認中」「ボードで JIRA ID を確認中」などと書く。回答を得たら「仕様を出す」の押し直しを待たずに同じ依頼を続け、確認中の表示は、note を空文字か次の作業の文に書き換えて消す（null では消えない）。",
        ...steps.map((step, index) => `${index + 1}. ${step}`),
    ].join("\n");
}

// Only one thing goes to the agent at a time per (storage dir, boardId); switching to
// another repository does not block it, while returning before completion still sees the
// in-flight send and refuses a duplicate.
const sendingBoards = new Map();

function markRequestSeen(board) {
    const request = board.specRequest;
    if (request?.state !== "requested") return;
    request.seen = true;
    seenRequests.set(boardFile(storage, board.boardId), { target: storage, board, requestId: request.requestId });
}

async function sendToAgent(board, send) {
    const target = storage;
    const gen = repoGeneration;
    const file = boardFile(target, board.boardId);
    const { prompt, displayPrompt } = send;
    sendingBoards.set(file, send);
    setStatus(board.boardId, { state: "sending", message: "送信中…" });
    // A short turn can end before the SDK returns.
    const sendEpoch = activeSendEpoch;
    pendingSendTokens.add(send);
    recomputeBusy();
    let failure;
    try {
        try {
            await session.send({ prompt, displayPrompt, mode: "enqueue" });
        } catch (error) {
            // Older SDK builds accept only { prompt }. Do not try again when the first attempt
            // may have gone through after all (a timeout, a dropped connection): the agent
            // would get the same message twice.
            const text = `${error?.name || ""} ${error?.code || ""} ${error?.message || error}`;
            if (/\btimed? ?out\b|\btimeout\b|ETIMEDOUT|AbortError|\baborted\b|\bnetwork\b|socket hang up|\bconnection (closed|reset)\b|ECONN|EPIPE/i.test(text)) throw error;
            if (gen !== repoGeneration || send.cancelled) throw error;
            log(`session.send with options failed (${error.message}); retrying with prompt only.`, "warning");
            await session.send({ prompt });
        }
    } catch (error) {
        failure = `送信できませんでした: ${error.message}`;
    }

    return commit(() => {
        sendingBoards.delete(file);
        if (gen === repoGeneration) {
            if (pendingSendTokens.delete(send) && !failure && sendEpoch === activeSendEpoch) deliveredSendBusy = true;
            recomputeBusy();
            if (!send.cancelled && (failure || sendEpoch === activeSendEpoch)) {
                setStatus(board.boardId, failure ? { state: "error", message: failure } : { state: "waiting", message: send.waiting });
            }
        }
        const change = failure ? send.rollback : send.success;
        // Registration on a loading board or its file queue is synchronous too.
        const saved = !send.cancelled && change && changeStoredBoard(target, board, change);
        if (gen !== repoGeneration) {
            return Promise.resolve(saved).then(() => ({ ok: false, status: 403, message: STALE_REPO_MESSAGE }));
        }
        if (send.cancelled) return { ok: false, message: CLEARED_MESSAGE };
        return failure ? { ok: false, message: failure } : send.result;
    });
}

// 送信開始時の版と送信済みの値がどちらも一致する場合だけ反映する。
function sendWithAnswers(board, send) {
    const capture = (items, key, field = "sentKey") => new Map(items.filter((item) => item.unsent)
        .map((item) => [item.id, { rev: item.rev, key: key(item), previous: item[field] }]));
    const keys = {
        questions: capture(board.questions, (q) => answerKey(q.answer)),
        assumptions: capture(board.assumptions, verdictKey),
        diagrams: capture(board.diagrams, checkKey, "checkSentKey"),
    };

    function success(current) {
        let changed = false;
        function apply(items, sent, mark, field = "sentKey") {
            for (const item of items) {
                const entry = sent.get(item.id);
                if (!entry || item.closed || entry.rev !== item.rev || entry.previous !== item[field]) continue;
                item[field] = entry.key;
                mark(item);
                changed = true;
            }
        }
        apply(current.questions, keys.questions, markQuestion);
        apply(current.assumptions, keys.assumptions, markAssumption);
        apply(current.diagrams, keys.diagrams, markDiagram, "checkSentKey");
        if (send.idle && current.specRequest?.requestId === send.requestId) {
            current.specRequest = null;
            changed = true;
        }
        return changed || current === board;
    }
    send.keys = keys;
    send.success = success;
    return sendToAgent(board, send);
}

function submitToAgent(board, { comment, context }) {
    const sendKey = boardFile(storage, board.boardId);
    if (!session) return { ok: false, message: "Copilot セッションの準備ができていません。少し待ってからもう一度送ってください。" };
    if (sendingBoards.has(sendKey)) return { ok: false, message: "送信中です。終わってから、もう一度送ってください。" };
    const pending = pendingUserInput(board);
    const total = pendingTotal(pending) + (comment ? 1 : 0);
    if (!total) return { ok: false, message: "送る内容がありません。質問に答えるか、補足を書いてください。" };

    return sendWithAnswers(board, {
        prompt: buildPrompt(board, pending, comment, context),
        displayPrompt: `sudoボードから回答を送信（${total} 件）`,
        waiting: "送信しました。エージェントが図を更新します。",
        result: { ok: true, sent: total },
    });
}

const SPEC_REQUEST_PATIENCE_MS = 10 * 60 * 1000;

// The board's "仕様を出す". Answers "生成不可" itself when the board plainly is not ready;
// otherwise asks the agent, which judges the content and answers with a spec or with
// "生成不可" of its own.
function requestSpec(board, rawJira, { comment, context }) {
    const sendKey = boardFile(storage, board.boardId);
    if (!session) return { ok: false, message: "Copilot セッションの準備ができていません。少し待ってからもう一度押してください。" };
    if (sendingBoards.has(sendKey)) return { ok: false, message: "送信中です。終わってから、もう一度押してください。" };
    if (board.spec?.status === "confirmed") return { ok: false, message: "仕様は確定しています。変えるときは、チャットで頼んでください。" };
    // A request the agent has left alone for long is let go, so that the button never
    // stays dead for good.
    const pendingFor = board.specRequest?.state === "requested" ? Date.now() - Date.parse(board.specRequest.at) : null;
    if (pendingFor !== null && pendingFor < SPEC_REQUEST_PATIENCE_MS) return { ok: false, message: "仕様の出力を依頼したところです。エージェントの答えを待ってください。" };
    const jira = cleanJira(rawJira);
    if (!jira && String(rawJira ?? "").trim()) return { ok: false, message: "JIRA ID は ABC-123 の形で入れてください。チケットがなければ NO-JIRA と入れてください。" };

    const readiness = specReadiness(board);
    if (!readiness.ok) {
        board.specRequest = { state: "unavailable", by: "board", reasons: readiness.reasons, at: now(), sessionId: PROCESS_SESSION_ID };
        touch(board);
        return { ok: true, result: "unavailable", reasons: readiness.reasons };
    }

    const path = board.spec?.path || null;
    const before = board.specRequest ? structuredClone(board.specRequest) : null;
    const requestId = randomBytes(8).toString("hex");
    const request = { state: "requested", by: "board", jira, path, reasons: [], at: now(), sessionId: PROCESS_SESSION_ID, requestId };
    board.specRequest = request;
    touch(board);

    return sendWithAnswers(board, {
        requestId,
        prompt: buildSpecRequestPrompt(board, pendingUserInput(board), { jira, path, readiness, comment, context }),
        displayPrompt: "sudoボードから仕様の出力を依頼",
        waiting: "仕様の出力を依頼しました。エージェントが、出せるかを判定します。",
        result: { ok: true, result: "requested", path },
        rollback(current) {
            if (current.specRequest?.requestId !== requestId) return false;
            current.specRequest = before;
            return true;
        },
    });
}

function buildApprovalPrompt(board, open, waiting, headerLines) {
    const path = board.spec.path;
    const file = path ? `仕様のファイル（${path}）` : "仕様のファイル";
    const steps = ["get_board で、spec.status が confirmed のままであることを確かめる。draft に戻っていたら、確定のあとで本文が変わっている。何も書き換えず、ユーザーにそう伝えて止まる。"];
    if (open > 0) {
        steps.push(
            `未確認が ${open} 件残ったままの確定です。そのすべてが、仕様の「未確定事項と仮定」に載っていることを確かめる。載っていないものがあれば、何も書き換えず、update_board で spec: { status: "draft" } を送り、足りない項目をユーザーに伝えて止まる。`,
        );
    }
    if (waiting > 0) {
        steps.push(
            `ユーザーが答えたのに、まだモデルに反映していないもの（「違う」とされた仮定、閉じていない回答済みの質問）が ${waiting} 件あります。そのすべてが仕様に反映されていることを確かめる。反映されていないものがあれば、何も書き換えず、update_board で spec: { status: "draft" } を送り、ユーザーに伝えて止まる。`,
        );
    }
    steps.push([`${file}の冒頭にある次の行を、このとおりに書き換える。ほかの行は変えない（ボードの本文は、同じ行だけを書き換えてある）。`, ...headerLines.map((line) => `   ${line}`)].join("\n"));
    steps.push(
        `update_board で spec: { path: "${path || "<仕様のファイルの相対パス>"}" } を送る（text は送らない）。ボードがファイルを読み直し、ユーザーが確定した本文と照合する。結果の spec.status が confirmed でなければユーザーに伝えて止まる。spec.inSync が true なら先に進む。ただし、source: "text" でボードがファイルを読めないときだけは、ボードでは照合できないことをユーザーに伝え、ファイルの冒頭の 2 行と残りの本文を自分で get_board の spec.text と見比べ、すべて一致すれば進む。それ以外は warnings を確認し、冒頭の 2 行だけが違うときは指示どおりに直して再照合する。解消しなければユーザーに伝えて止まる。`,
        specHtmlStep(path, "再生成"),
        "decisions.md に、仕様を確定したことを追記する（confidence: confirmed）。",
        "update_board で stage を handoff にする。",
        SPEC_PATH_REPORT + "続けて、handoff.md の 5 のとおり、spec.md だけを指す引き渡しの一文を書く。",
    );
    return [
        `sudoボード「${board.title}」（boardId: ${board.boardId}）で、ユーザーが引き渡し仕様を確定しました。`,
        "",
        "sudo-modeling スキルの「引き渡し」の手順で仕上げてください。順番を守り、「止まる」に当たったら、その先には進まないでください。",
        OUTPUT_STEP,
        ...steps.map((step, index) => `${index + 1}. ${step}`),
    ].join("\n");
}

function approveSpec(board, rev) {
    const gen = repoGeneration;
    const sendKey = boardFile(storage, board.boardId);
    if (!session) return { ok: false, message: "Copilot セッションの準備ができていません。少し待ってからもう一度押してください。" };
    if (!board.spec) return { ok: false, status: 404, message: "仕様がまだありません。" };
    if (board.spec.rev !== rev) return { ok: false, message: "仕様が更新されています。読み直してから確定してください。" };
    if (board.spec.status === "confirmed") {
        if (board.spec.pendingApprovalId && sendingBoards.get(sendKey)?.approvalId === board.spec.pendingApprovalId) {
            return { ok: false, message: "送信中です。終わってから、もう一度押してください。" };
        }
        return { ok: true, already: true };
    }
    if (sendingBoards.has(sendKey)) return { ok: false, message: "送信中です。終わってから、もう一度押してください。" };
    const pending = pendingUserInput(board);
    if (pendingTotal(pending) > 0) {
        return { ok: false, message: "未送信の回答があります。先に「回答を送る」を押してください。" };
    }

    // What is confirmed is the file. If it moved on since the board last read it, show
    // the person the file as it is now instead of confirming something else.
    const shown = board.spec;
    if (!shown.path) return confirmSpec(board, shown);
    return readSpecFile(shown.path).then((read) => commit(() => {
        if (gen !== repoGeneration) return { ok: false, status: 403, message: STALE_REPO_MESSAGE };
        if (boards.get(board.boardId) !== board || board.spec !== shown) return { ok: false, message: "仕様が更新されています。読み直してから確定してください。" };
        if (sendingBoards.has(sendKey)) return { ok: false, message: "送信中です。終わってから、もう一度押してください。" };
        // A board that has been showing the file must still be able to see it.
        if (read.error !== undefined && (shown.source === "file" || !read.notFound)) {
            if (invalidateSync(board).changed) touch(board);
            return { ok: false, message: `仕様のファイル（${shown.path}）を読めませんでした（${read.error}）。ファイルがあるかを確かめてから、もう一度押してください。` };
        }
        const error = validateSpecText(read.text ?? shown.text);
        if (error) {
            if (invalidateSync(board).changed) touch(board);
            return { ok: false, message: error };
        }
        if (read.error === undefined && read.text !== shown.text) {
            const rev = ++board.specSeq;
            board.spec = { ...shown, text: read.text, source: "file", rev, syncedRev: rev, updatedAt: now(), checkedAt: now() };
            touch(board);
            return { ok: false, message: "仕様のファイルが、表示していた本文から変わっていました。いまのファイルの内容を表示し直したので、読み直してから確定してください。" };
        }
        return confirmSpec(board, shown);
    }));
}

function confirmSpec(board, shown) {
    const approvalId = randomBytes(8).toString("hex");
    const { open, waiting } = counts(board);
    const { spec: confirmed, headerLines, error } = withStatus(board, shown, "confirmed", "sudoボードで確定");
    if (error) return { ok: false, message: error };
    confirmed.pendingApprovalId = approvalId;
    board.spec = confirmed;
    touch(board);

    return sendToAgent(board, {
        prompt: buildApprovalPrompt(board, open, waiting, headerLines),
        displayPrompt: "sudoボードで仕様を確定",
        waiting: "確定を伝えました。エージェントが仕様のファイルに反映します。",
        result: { ok: true },
        approvalId,
        success(current) {
            if (current.spec?.pendingApprovalId !== approvalId) return false;
            delete current.spec.pendingApprovalId;
            return true;
        },
        rollback(current) {
            const spec = current.spec;
            // applySpec carries this id across rechecks of the same wording,
            // at the same path. A new draft or chat approval drops the id.
            if (spec?.pendingApprovalId !== approvalId) return false;
            current.spec = {
                ...shown, path: spec.path, source: spec.source, checkedAt: spec.checkedAt, syncedRev: null,
            };
            return true;
        },
    });
}

// ---------- Canvas ----------

const itemId = { type: "string", description: "安定した ID（例: A1, Q3, K2）。同じ ID で送ると上書き更新になる。" };
const diagramRef = { type: "string", description: "この項目が指している図の id。省略すると全体扱い。" };

// Bind an action to the repository, instance mapping and board it resolved.
// The callback runs *inside* the check. Repeat it after each external read.
async function withAction(ctx, apply, readOnly = false) {
    const { instanceId } = ctx;
    const gen = repoGeneration;
    const refuse = (error) => {
        if (readOnly) throw new Error(error);
        return { ok: false, error };
    };
    if (instanceId == null || !String(instanceId).trim()) return refuse("instanceId がありません。sudo-board を開き直してください。");
    if (staleInstances.has(instanceId)) return refuse(STALE_ACTION_MESSAGE);
    if (opening) {
        try {
            await opening;
        } catch (error) {
            return refuse(error.message);
        }
    }
    if (gen !== repoGeneration || staleInstances.has(instanceId)) return refuse(STALE_ACTION_MESSAGE);
    if (!instances) return refuse("ボードの対応表を利用できません。sudo-board を開き直してください。");
    activeInstances.add(instanceId);
    const boardId = boardIdFor(instanceId);
    const board = await loadBoard(boardId);
    const checked = (fn) => commit(() => {
        if (gen !== repoGeneration || staleInstances.has(instanceId) || boardIdFor(instanceId) !== boardId) return refuse(STALE_ACTION_MESSAGE);
        if (boards.get(boardId) !== board) return refuse(CLEARED_MESSAGE);
        return fn();
    });
    return checked(() => apply(board, checked));
}

async function openBoard(ctx) {
    const input = ctx.input && typeof ctx.input === "object" ? ctx.input : {};
    const named = typeof input.root === "string" && input.root.trim() !== "";
    const rootProblem = await adoptRoot(input.root);
    if (rootProblem) log(rootProblem, "warning");
    else if (named) rootNamed = true;
    if (!named || rootProblem) await adoptSessionRoot(ctx.session?.workingDirectory);

    // An unreadable map stays unavailable until a successful retry. Publish the
    // restored mapping and this open's assignment together, after both reads.
    const map = instances || await loadInstances();
    const boardId = input.boardId ? sanitizeBoardId(input.boardId) : map.get(ctx.instanceId) || sanitizeBoardId(ctx.instanceId);
    await loadBoard(boardId, cleanText(input.title, 120));
    return commit(() => {
        const board = boards.get(boardId);
        instances = map;
        if (ctx.instanceId != null) {
            staleInstances.delete(ctx.instanceId);
            if (instances.get(ctx.instanceId) !== boardId) {
                instances.set(ctx.instanceId, boardId);
                saveInstances();
            }
        }
        openedAt.set(boardId, Date.now());
        if (input.title && board.revision === 0 && board.title !== input.title) {
            board.title = cleanText(input.title, 120);
            scheduleSave(board);
        }
        const c = counts(board);
        return {
            url: `http://127.0.0.1:${port}/?board=${encodeURIComponent(boardId)}&t=${token}`,
            title: `sudoボード: ${board.title}`,
            status: `${c.diagrams ? `図 ${c.diagrams} 枚 / 未確認 ${c.open} 件` : "空"}${rootKnown ? "" : " / リポジトリ不明"}`,
        };
    });
}

function updateBoard(ctx, board, checked) {
    const input = ctx.input && typeof ctx.input === "object" ? ctx.input : {};
    const { boardId } = board;
    const seq = boardAgentSeq.get(board) || 0;
    const path = specPathToRead(board, input.spec);
    if (!path) return update();
    return readSpecFile(path).then((read) => checked(() => {
        if ((boardAgentSeq.get(board) || 0) !== seq) {
            return { ok: false, error: "仕様の読み込み中に別の更新が適用されたため、この更新は適用しませんでした。get_board で最新の状態を確認してやり直してください。" };
        }
        return update({ path, read });
    }));

    function update(prefetchedSpec) {
        const result = applyUpdate(board, input);
        const spec = applySpec(board, input.spec, result.warnings, prefetchedSpec);
        let requestChanged = applySpecRequest(board, input.specRequest, result.warnings);
        const request = board.specRequest;
        if (input.specRequest === undefined && request) {
            // A spec the board could read and show answers the request for one. A path
            // it could not read does not: the request stays, and the agent sees why.
            const answered = spec.changed && !spec.failed && Boolean(board.spec);
            // The board's own "生成不可" was about the board as it was; once the agent
            // has changed it, the reasons may no longer hold.
            const stale = request.by === "board" && request.state === "unavailable" && result.changed;
            if (answered || stale) {
                board.specRequest = null;
                requestChanged = true;
            } else if (request.state === "requested") {
                // The agent is working on the board, so it has picked up the request.
                markRequestSeen(board);
            }
        }
        if (board.specRequest?.state !== "requested") seenRequests.delete(boardFile(storage, boardId));
        const watching = (clients.get(boardId)?.size || 0) > 0;
        const justOpened = Date.now() - (openedAt.get(boardId) || 0) < PANEL_GRACE_MS;
        if (result.askedQuestions.length && !watching && !justOpened) {
            // Questions on a board nobody has open are questions nobody sees.
            result.warnings.push(`質問（${result.askedQuestions.join("、")}）をボードに出しましたが、いまボードにつながっているパネルがありません。人はボードを見ていないかもしれません。sudo-board を同じ boardId で開き直してください。開けないときは、同じ質問をチャットにも書いてください。`);
        }
        if (result.changed || spec.changed || requestChanged) {
            boardAgentSeq.set(board, seq + 1);
            const waits = watching ? result.changedDiagrams.map((diagram) => waitForRender(boardId, diagram)) : [];
            touch(board);
            setStatus(boardId, { state: "idle", message: "" });
            if (waits.length) return Promise.all(waits).then((render) => checked(() => response(render)));
        }
        return response(null);

        function response(render) {
            for (const entry of render || []) {
                if (entry.fit !== null && entry.fit < READABLE_FIT) result.warnings.push(tooWideWarning(entry));
            }
            return {
                ok: true,
                revision: board.revision,
                counts: counts(board),
                render,
                renderNote: render ? undefined : "パネルが開いていないか、図の変更がないため描画結果は未確認。get_board の diagrams[].render で確認できる。",
                spec: specSummary(board, spec.headerLines),
                specRequest: publicSpecRequest(board.specRequest),
                pendingUserInput: pendingUserInput(board),
                warnings: [...new Set(result.warnings)].slice(0, 20),
            };
        }
    }
}

const sudoBoard = createCanvas({
    id: "sudo-board",
    displayName: "sudoボード",
    description:
        "sudoモデリングの壁打ち用ボード。S（システム関連図）/ U（ユースケース図）/ D（ドメインモデル図）/ O（オブジェクト図）を Mermaid で表示し、AI が置いた仮定、図を指す選択式の質問、決定の最新状態、用語集、実装に渡す文字の仕様を並べる。ユーザーの回答と仕様の確定は、まとめてエージェントに返る。",
    inputSchema: {
        type: "object",
        properties: {
            boardId: { type: "string", description: "ボードの ID（英小文字・数字・ハイフン。例: recruiting）。同じリポジトリで同じ ID を渡すと、セッションをまたいで同じボードを開く。" },
            root: { type: "string", description: "リポジトリのルート（.git のあるフォルダ）の絶対パス。拡張がリポジトリの .github/extensions に入っていないときに使われる。ボードの保存場所と、仕様のファイルを読む起点になる。" },
            title: { type: "string", description: "ボードの表示名（例: 採用管理システム）。" },
        },
    },
    actions: [
        {
            name: "get_board",
            description:
                "ボードの現在の状態を読む。図（Mermaid と描画結果）、仮定と判定、質問と回答、決定、用語集、引き渡し仕様、ステージ、まだエージェントに送られていないユーザー入力（pendingUserInput）を返す。",
            inputSchema: { type: "object", properties: {}, additionalProperties: false },
            handler: (ctx) => withAction(ctx, (board) => {
                markRequestSeen(board);
                return { ...publicBoard(board), pendingUserInput: pendingUserInput(board) };
            }, true),
        },
        {
            name: "update_board",
            description:
                "ボードをまとめて更新する（1 ループにつき 1 回が目安）。配列の各要素は id で追加または上書きされる。図は Mermaid のテキストで渡す。パネルが開いていれば描画結果（成功 / 記法エラー / パネルに収まったか）が render に返るので、エラーなら直して再送する。ボードを使っているあいだは、人への質問はすべてここの questions で出す（チャットにだけ書かない）。",
            inputSchema: {
                type: "object",
                properties: {
                    title: { type: "string", description: "ボードの表示名。" },
                    stage: {
                        type: "object",
                        description: "いまの工程。current は S / U / O / D / review / handoff。note は一言の現在地（例: オブジェクト図の具体例で D を揺さぶり中）。",
                        properties: { current: { type: "string", enum: STAGES }, note: { type: "string" } },
                    },
                    diagrams: {
                        type: "array",
                        description: "追加・更新する図。新規の図には id、kind、mermaid が必要。既存の図は id と変更する項目だけを送る。S/U/D は通常 1 枚ずつ、O はシナリオごとに 1 枚。案を比べたいときは同じ kind で 2 枚出す。新しく描いた図には、描くために置いた仮定を assumptions で ref を付けて一緒に送る（図だけを出さない）。",
                        items: {
                            type: "object",
                            properties: {
                                id: { type: "string", description: "図の ID（例: S, U, D, O-1）。仮定や質問の ref から参照される。" },
                                kind: { type: "string", enum: KINDS },
                                title: { type: "string", description: "図のタイトル（例: 面接3回で内定）。" },
                                caption: { type: "string", description: "図の読み方や、この図で確かめたいことを 1〜2 文で。" },
                                asIs: { type: "boolean", description: "既存のコードや文書から読み取った現状（as-is）の図なら true。ボードに「現状」と表示される。" },
                                mermaid: { type: "string", description: "Mermaid のソース。S/U は flowchart、O/D は classDiagram を推奨。パネルは幅が狭いので、縦に伸ばして描く。" },
                            },
                            required: ["id"],
                        },
                    },
                    assumptions: {
                        type: "array",
                        description: "AI が図を描くために置いた仮定。ユーザーが「合っている / 違う」を付ける。",
                        items: {
                            type: "object",
                            properties: {
                                id: itemId,
                                text: { type: "string", description: "仮定を 1 文で（例: 応募者は本システムにログインしない）。細部の暫定値は「暫定値: 」で始める。文面か参照先を変えると、付いていた判定は外れる。" },
                                ref: diagramRef,
                                rev: { type: "integer", description: "既存項目を confirmed にするときは get_board で確認した現在の rev が必要。内容の変更とは別に送る。" },
                                status: { type: "string", enum: ASSUMPTION_STATUS, description: "通常は送らない（新規は hypothesis）。ユーザーがチャットで判定を伝えたときと、ユーザーが一覧の確認を明言し、修正も留保もしなかった暫定値を確定するときだけ指定する。ボードには「チャットで反映」と表示される。" },
                                note: { type: "string", description: "そう仮定した理由や、違った場合の影響。" },
                            },
                            required: ["id"],
                        },
                    },
                    questions: {
                        type: "array",
                        description: "図を指す選択式の質問。聞くのは分かれ目だけで、一度に 0〜3 問。細部は質問にせず、暫定値（仮定）にする。",
                        items: {
                            type: "object",
                            properties: {
                                id: itemId,
                                text: { type: "string", description: "質問文。図のどこについてかが分かるように書く。文面・選択肢・参照先を変えると、付いていた回答は外れる。id は使い回さず、新しい質問には新しい id を付ける（閉じた質問の id で文面を変えて送ると、開き直して表示される）。" },
                                ref: diagramRef,
                                options: { type: "array", items: { type: "string" }, description: "選択肢（2〜4 個）。「その他（自由記述）」「どれでもない」のような選択肢は入れない。ボードには選択肢の下に「その他」の自由記述欄がいつもあり、送っても外される。" },
                                recommended: { type: "integer", description: "推奨する選択肢の番号（0 始まり）。なければ省略。" },
                                why: { type: "string", description: "推奨の理由、またはこの質問で何が決まるか。" },
                                allowOther: { type: "boolean", description: "選択肢の下に「その他」の自由記述欄を出すか（既定 true）。false にすると、選択肢からしか選べない。" },
                                closed: { type: "boolean", description: "回答を反映し終えたら true にする。" },
                            },
                            required: ["id"],
                        },
                    },
                    decisions: {
                        type: "array",
                        description: "決定の最新状態。変更履歴は decisions.md に追記する。confidence は confirmed（人が確認）/ hypothesis（仮置き）/ unverified（未確認）。confirmed でないものは、ボードの「未確認」に数えられる。",
                        items: {
                            type: "object",
                            properties: {
                                id: itemId,
                                text: { type: "string" },
                                rev: { type: "integer", description: "既存項目を confirmed にするときは get_board で確認した現在の rev が必要。内容の変更とは別に送る。" },
                                confidence: { type: "string", enum: CONFIDENCE },
                                by: { type: "string", description: "誰が決めた・確認したか。分からなければ推測せず「ボードの回答」と書く。" },
                                ref: diagramRef,
                            },
                            required: ["id"],
                        },
                    },
                    glossary: {
                        type: "array",
                        description: "用語集（ユビキタス言語）。渡すと全体を置き換える。",
                        items: {
                            type: "object",
                            properties: {
                                term: { type: "string" },
                                en: { type: "string", description: "コードで使う英語名の案。" },
                                definition: { type: "string" },
                                status: { type: "string", enum: GLOSSARY_STATUS },
                            },
                            required: ["term"],
                        },
                    },
                    spec: {
                        type: ["object", "null"],
                        description:
                            "実装エージェントに渡す、文字だけの引き渡し仕様。ボードの「仕様」タブに出る。path だけを渡すと、ボードがそのファイルを読んで表示する（ファイルを書き換えたら、もう一度 path を送って読み直させる）。本文か保存先が変わると status は draft に戻る。null か text: \"\" で仕様を消す。",
                        properties: {
                            path: { type: "string", description: "仕様のファイルの保存先。リポジトリのルートからの相対パス（例: docs/specs/ABC-123/spec.md）。" },
                            text: { type: "string", description: "通常は送らない。ボードがファイルを読めない環境でだけ、仕様の本文をここに入れる（ファイルとの照合はされない）。" },
                            status: { type: "string", enum: SPEC_STATUS, description: "confirmed は、ユーザーがチャットで確定と明言したときだけ。rev と一緒に送る。本文か保存先が変わる呼び出しでは無視される。" },
                            rev: { type: "integer", description: "確定する版。ユーザーが読んだ版（get_board の spec.rev）を指定する。いまの版と違えば確定されない。" },
                        },
                    },
                    specRequest: {
                        type: ["object", "null"],
                        description:
                            "ボードの「仕様を出す」（途中での出力）への答え。仕様を生成できないと判定したときだけ、{ result: \"unavailable\", reasons } を送る。ボードの「仕様」タブに「生成不可」と理由が出る。仕様を出せたときは、これを送らず spec: { path } を送る（依頼は自動で片付く）。null で表示を消す。",
                        properties: {
                            result: { type: "string", enum: ["unavailable"] },
                            reasons: { type: "array", maxItems: 5, items: { type: "string" }, description: "足りないものと、何が決まれば出せるか。1 件 1 文で 5 件まで。" },
                        },
                    },
                    remove: {
                        type: "object",
                        description: "削除する項目の id。",
                        properties: {
                            diagrams: { type: "array", items: { type: "string" } },
                            assumptions: { type: "array", items: { type: "string" } },
                            questions: { type: "array", items: { type: "string" } },
                            decisions: { type: "array", items: { type: "string" } },
                        },
                    },
                },
            },
            handler: (ctx) => withAction(ctx, (board, checked) => updateBoard(ctx, board, checked)),
        },
        {
            name: "clear_board",
            description: "ボードを空にする（図・仮定・質問・決定・用語集・仕様をすべて消す）。ユーザーが明示的に頼んだときだけ使う。",
            inputSchema: { type: "object", properties: {}, additionalProperties: false },
            handler: (ctx) => withAction(ctx, (board) => {
                const { boardId, title, revision, diagramSeq, itemSeq, specSeq } = board;
                const file = boardFile(storage, boardId);
                const send = sendingBoards.get(file);
                if (send) send.cancelled = true;
                seenRequests.delete(file);
                const fresh = { ...emptyBoard(boardId, title), revision, diagramSeq, itemSeq, specSeq };
                boards.set(boardId, fresh);
                touch(fresh);
                setStatus(boardId, { state: "idle", message: "" });
                return { ok: true, revision: fresh.revision };
            }),
        },
    ],
    open: (ctx) => serializeOpen(async () => {
        opening = openBoard(ctx);
        try {
            return await opening;
        } finally {
            opening = null;
        }
    }),
    onClose: flushSaves,
});

let startupWarning;
try {
    instances = await loadInstances();
} catch (error) {
    startupWarning = error.message;
}
session = await joinSession({ canvases: [sudoBoard] });
if (startupWarning) log(startupWarning, "warning");
// The agent's turns, as the session reports them. An event this runtime does not send
// simply never arrives; the sends above and session.idle still drive the bar.
const eventData = (event) => (event && typeof event === "object" && event.data && typeof event.data === "object" ? event.data : event || {});
session.on?.("assistant.turn_start", () => {
    turnActivityBusy = true;
    recomputeBusy(repoGeneration, "");
});
session.on?.("assistant.intent", (event) => {
    // Only says what a turn under way is doing; one that arrives after the turn ended does
    // not start another.
    const intent = eventData(event).intent;
    if (agentActivity.busy && typeof intent === "string") setAgentActivity({ busy: true, intent });
});
session.on?.("session.idle", () => {
    for (const [boardId, status] of statuses) {
        if (status.state === "waiting" || status.state === "sending") setStatus(boardId, { state: "idle", message: "" });
    }
    // The agent has finished a turn in which it worked on the board but did not answer a
    // request for a spec: let the person press the button again. A request the agent has
    // not touched yet may still be waiting in the queue behind an earlier turn, so it stays.
    for (const [file, { target, board, requestId }] of seenRequests) {
        seenRequests.delete(file);
        const send = sendingBoards.get(file);
        if (send && send.requestId === requestId) {
            // The turn may finish before the SDK acknowledges this request.
            // Let success clear it, or failure restore the previous request.
            send.idle = true;
            continue;
        }
        changeStoredBoard(target, board, (current) => {
            if (current.specRequest?.state !== "requested" || current.specRequest.requestId !== requestId) return false;
            current.specRequest = null;
            return true;
        });
    }
    resetActivityState();
    setAgentActivity({ busy: false });
});
