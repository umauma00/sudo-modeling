// sudo-board panel. Plain DOM, no framework, no build step.
//
// The server owns the board. This file renders it, keeps what the person is
// typing safe across live updates, and posts answers back as they are made.
import { pendingInputs, toggleState } from "./inputs.js";

(() => {
  "use strict";

  const params = new URLSearchParams(location.search);
  const boardId = params.get("board") || "default";
  const query = `board=${encodeURIComponent(boardId)}&t=${encodeURIComponent(params.get("t") || "")}`;

  // The four figures of sudo modeling, in the order of the name: S, U, D, O.
  // Each tab carries the figure's own name; `lines` is where the name may wrap on a narrow panel.
  // The work itself goes O before D (the domain model is abstracted from examples), so the stage
  // marker may sit on O while D is still empty.
  const KINDS = {
    S: { name: "システム関連図", lines: ["システム", "関連図"], hint: "開発するシステムと、使う人（アクター）・つながる外部システムを描き、作る範囲をそろえる図です。" },
    U: { name: "ユースケース図", lines: ["ユース", "ケース図"], hint: "アクターごとに、システムを使って何をするか（ユースケース）を描く図です。" },
    D: { name: "ドメインモデル図", lines: ["ドメイン", "モデル図"], hint: "業務の概念と関係を抽象的に描き、ルールと制約を書き出す図です。ここで決めた言葉が共通の言葉になります。" },
    O: { name: "オブジェクト図", lines: ["オブジェクト", "図"], hint: "実際にありそうなデータで具体例を描き、ドメインモデル図に矛盾や漏れがないかを確かめる図です。" },
  };
  const TABS = ["S", "U", "D", "O", "terms", "summary", "spec"];
  const TAB_LABEL = { terms: "用語", summary: "まとめ", spec: "仕様" };
  // Where the board should stand for each stage the agent reports.
  const STAGE_TAB = { review: "summary", handoff: "spec" };
  const CONFIDENCE = {
    confirmed: { label: "確認済み", tone: "ok" },
    hypothesis: { label: "仮置き", tone: "pencil" },
    unverified: { label: "未確認", tone: "quiet" },
  };

  const el = {
    title: document.getElementById("title"),
    meter: document.getElementById("meter"),
    tabs: document.getElementById("tabs"),
    stageNote: document.getElementById("stage-note"),
    main: document.getElementById("main"),
    comment: document.getElementById("comment"),
    status: document.getElementById("status"),
    send: document.getElementById("send"),
    specRequest: document.getElementById("spec-request"),
    busy: document.getElementById("busy"),
    busyText: document.getElementById("busy-text"),
    busyTime: document.getElementById("busy-time"),
  };

  let board = null;
  let serverStatus = { state: "idle", message: "" };
  let agent = { busy: false, intent: "", since: null };
  let busyTicker = null;
  let localMessage = null;
  let activeTab = "S";
  let lastStage = null;
  let sending = false;
  let confirmingSpec = false;
  let approvingSpec = false;
  let requestingSpec = false;
  let jiraValue = null; // what the person typed into the JIRA ID field, once they have typed
  let theme = currentTheme();
  let mermaidTheme = null;
  let renderChain = Promise.resolve();
  let mermaidSeq = 0;

  const drafts = new Map(); // input key -> text typed but not yet echoed back by the server
  const syncChoices = new Map();
  const inputs = pendingInputs(post, (key) => {
    for (const sync of syncChoices.get(key) || []) sync();
    renderSend();
  });
  let shownFailure = null;
  // The server no longer accepts this panel (the repository was switched, or the board
  // was opened anew): nothing done here can reach it, so say so and keep saying it.
  const LOST_MESSAGE = "ボードとの接続が切れました。リポジトリを切り替えたあとの古いパネルは使えません。エージェントに「sudoボードを開き直して」と頼んでください。";
  let lost = false;
  const openDetails = new Set();
  const svgCache = new Map(); // diagram id -> { rev, source, theme, svg, error }
  const rendering = new Set();
  const reported = new Set(); // "id\nrev" of drawings whose result the server has been told
  const fitReported = new Set();
  const fresh = new Set();
  const seenRevs = new Map();
  const seenQuestions = new Map(); // question id -> its wording, as last shown
  const askedIds = new Set(); // questions asked since the person last had the board moved for them
  const sizeChoice = new Map(); // diagram id -> "whole" | "full", once the person has picked one

  // ---------- DOM helper ----------

  function h(tag, props = {}, ...children) {
    const node = document.createElement(tag);
    for (const [key, value] of Object.entries(props)) {
      if (value === undefined || value === null || value === false) continue;
      if (key === "class") node.className = value;
      else if (key === "text") node.textContent = value;
      else if (key === "dataset") {
        for (const [name, data] of Object.entries(value)) if (data !== undefined && data !== null) node.dataset[name] = data;
      } else if (key.startsWith("on")) node.addEventListener(key.slice(2), value);
      else if (value === true) node.setAttribute(key, "");
      else node.setAttribute(key, value);
    }
    for (const child of children.flat(Infinity)) {
      if (child === null || child === undefined || child === false) continue;
      node.append(child.nodeType ? child : document.createTextNode(String(child)));
    }
    return node;
  }

  function details(key, className, summary, ...children) {
    const node = h("details", { class: className, open: openDetails.has(key) }, h("summary", { text: summary }), ...children);
    node.addEventListener("toggle", () => (node.open ? openDetails.add(key) : openDetails.delete(key)));
    return node;
  }

  // ---------- Server calls ----------

  async function post(path, body, timeoutMs = 15000) {
    // Never leave the person looking at "送信中…" for good.
    const control = new AbortController();
    const timer = setTimeout(() => control.abort(), timeoutMs);
    try {
      const res = await fetch(`${path}?${query}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
        signal: control.signal,
      });
      let data = {};
      try {
        data = await res.json();
      } catch {
        // Non-JSON error body.
      }
      if (res.status === 403) {
        lost = true;
        renderSend();
        return { ok: false, message: LOST_MESSAGE, status: 403 };
      }
      if (!res.ok && data.ok !== false) data = { ok: false, message: `保存できませんでした（HTTP ${res.status}）。` };
      return res.ok ? data : { ...data, status: res.status };
    } catch {
      if (control.signal.aborted) return { ok: false, message: "応答がありませんでした。チャットに届いているかを確かめてから、必要ならもう一度試してください。" };
      return { ok: false, message: "ボードに接続できません。パネルを開き直してください。" };
    } finally {
      clearTimeout(timer);
    }
  }

  function saveDiagramCheck(id, ok, rev) {
    inputs.save(`d:${id}:${rev}`, "/api/diagram-check", { id, ok, rev }, `${id} を${ok ? "確認" : "取り消し"}`);
  }

  // ---------- Board facts ----------

  function diagramIds() {
    return new Set(board.diagrams.map((d) => d.id));
  }

  // What stands between one drawing and "settled":
  //   open    - nobody has judged it yet: hypotheses, unanswered questions, decisions not confirmed
  //   waiting - the person has spoken and the agent has yet to work it in: "違う", answers not yet closed
  // A drawing is settled only when everything attached to it was confirmed by a person.
  function diagramState(diagram) {
    const assumptions = board.assumptions.filter((a) => a.ref === diagram.id);
    const questions = board.questions.filter((q) => q.ref === diagram.id);
    const decisions = board.decisions.filter((d) => d.ref === diagram.id && d.confidence !== "confirmed");
    const bare = assumptions.length + questions.length === 0;
    const checked = diagram.okRev != null && diagram.okRev === diagram.rev;
    // As on the server: a draft with nothing on it that nobody has checked is unconfirmed.
    const draft = bare && !diagram.asIs && !checked ? 1 : 0;
    const open = assumptions.filter((a) => a.status === "hypothesis").length + questions.filter((q) => !q.closed && !q.answer).length + decisions.length + draft;
    const waiting = assumptions.filter((a) => a.status === "rejected").length + questions.filter((q) => !q.closed && q.answer).length;
    // Nothing on it for the person to judge, so the drawing is checked as a whole ("この図で合っている").
    const settled = (!bare || checked) && open === 0 && waiting === 0;
    return { assumptions, questions, decisions, open, waiting, settled, bare, checked };
  }

  // The tab on which a question can be read and answered, and whether a tab shows it.
  function questionTab(q) {
    const diagram = board.diagrams.find((d) => d.id === q.ref);
    return diagram ? diagram.kind : null;
  }

  // Where it can be answered, not merely listed: "まとめ" lists a question that points at a
  // drawing as a row, and only takes answers for the ones that point at none.
  function showsQuestion(tab, q) {
    if (tab === "spec") return true;
    const kind = questionTab(q);
    if (tab === "summary") return kind === null;
    return tab in KINDS && (kind === null || kind === tab);
  }

  function looseItems() {
    const ids = diagramIds();
    const loose = (entry) => !entry.ref || !ids.has(entry.ref);
    return { assumptions: board.assumptions.filter(loose), questions: board.questions.filter(loose) };
  }

  function openCountOfKind(kind) {
    return board.diagrams.filter((d) => d.kind === kind).reduce((sum, diagram) => sum + diagramState(diagram).open, 0);
  }

  function totalOpen() {
    return board.counts.open;
  }

  function unsentCount() {
    return board.questions.filter((q) => q.unsent).length + board.assumptions.filter((a) => a.unsent).length + board.diagrams.filter((d) => d.unsent).length;
  }

  // ---------- Mermaid ----------

  function currentTheme() {
    return matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
  }

  function initMermaid() {
    const css = getComputedStyle(document.documentElement);
    const v = (name) => css.getPropertyValue(name).trim();
    window.mermaid.initialize({
      startOnLoad: false,
      securityLevel: "strict",
      theme: "base",
      look: "classic",
      fontFamily: v("--font"),
      flowchart: { useMaxWidth: true, curve: "basis" },
      class: { useMaxWidth: true, hideEmptyMembersBox: true },
      themeVariables: {
        darkMode: theme === "dark",
        fontFamily: v("--font"),
        fontSize: "13px",
        background: v("--paper"),
        primaryColor: v("--panel"),
        primaryTextColor: v("--ink"),
        primaryBorderColor: v("--line-strong"),
        secondaryColor: v("--panel"),
        tertiaryColor: v("--paper"),
        lineColor: v("--muted"),
        textColor: v("--ink"),
        mainBkg: v("--panel"),
        nodeBorder: v("--line-strong"),
        clusterBkg: v("--paper"),
        clusterBorder: v("--line-strong"),
        titleColor: v("--muted"),
        edgeLabelBackground: v("--paper"),
        noteBkgColor: v("--pencil-wash"),
        noteBorderColor: v("--pencil"),
        noteTextColor: v("--ink"),
        classText: v("--ink"),
      },
    });
    mermaidTheme = theme;
  }

  // A drawing is shown whole when its labels stay readable at that size. When fitting it into
  // the panel would shrink them below about 9px, it is shown at full size instead and its frame
  // scrolls sideways. The link under the drawing switches between the two.
  const READABLE = 0.7;

  function sizeDiagrams() {
    for (const figure of el.main.querySelectorAll(".sb-figure")) {
      const holder = figure.querySelector(".sb-diagram-svg");
      const svg = holder?.querySelector("svg");
      const button = figure.querySelector(".sb-zoom");
      const natural = Number(holder?.dataset.natural) || 0;
      const room = holder ? holder.clientWidth - 24 : 0;
      if (!svg || !button || !natural || room <= 0) continue;
      const fit = Math.min(1, room / natural);
      holder.dataset.fit = fit.toFixed(2);
      const diagram = board?.diagrams.find((d) => d.id === holder.dataset.diagram);
      const fitKey = diagram ? `${diagram.id}\n${diagram.rev}` : null;
      if (fitKey && reported.has(fitKey) && !fitReported.has(fitKey) && svgCache.get(diagram.id)?.rev === diagram.rev) {
        fitReported.add(fitKey);
        void post("/api/render-result", { id: diagram.id, rev: diagram.rev, ok: true, fit: Number(holder.dataset.fit) });
      }
      const choice = sizeChoice.get(holder.dataset.diagram) || (fit < READABLE ? "full" : "whole");
      const full = choice === "full" && fit < 1;
      svg.style.width = full ? `${Math.ceil(natural)}px` : "";
      svg.style.maxWidth = full ? "none" : `${natural}px`;
      holder.dataset.zoom = String(full);
      // Nothing to switch when the whole drawing is already (almost) at full size.
      button.hidden = fit > 0.87;
      const hint = figure.querySelector(".sb-scroll-hint");
      if (hint) hint.hidden = !full;
      button.textContent = full ? "全体を見る" : "拡大する";
      button.dataset.next = full ? "whole" : "full";
    }
  }

  function fillDiagram(holder, entry) {
    if (entry.error) {
      holder.replaceChildren(
        h(
          "div",
          { class: "sb-diagram-error" },
          h("strong", { text: "この図は描けませんでした（Mermaid の記法エラー）。" }),
          h("span", { text: "エラーの内容はエージェントに伝わります。直った図が届くまでお待ちください。" }),
          h("code", { text: entry.error }),
        ),
      );
    } else {
      // Mermaid's own SVG output; labels are sanitized by securityLevel "strict".
      holder.innerHTML = entry.svg;
      holder.dataset.natural = String(parseFloat(holder.querySelector("svg")?.style.maxWidth) || 0);
      // The elements of a drawing can be commented on; make them reachable without a mouse.
      let first = true;
      for (const node of holder.querySelectorAll("g.node, g.cluster")) {
        const label = nodeLabel(node);
        if (!label) continue;
        node.setAttribute("tabindex", first ? "0" : "-1");
        first = false;
        node.setAttribute("role", "button");
        node.setAttribute("aria-label", `「${label}」にコメントする`);
      }
    }
  }

  function queueRender(diagram) {
    const { id, rev, mermaid: source } = diagram;
    const renderTheme = theme;
    const wanted = `${id}\n${rev}\n${renderTheme}`;
    if (rendering.has(wanted)) return;
    rendering.add(wanted);
    renderChain = renderChain.then(async () => {
      let entry;
      const renderId = `sudo-m${++mermaidSeq}`;
      try {
        if (mermaidTheme !== renderTheme) initMermaid();
        await window.mermaid.parse(source);
        const { svg } = await window.mermaid.render(renderId, source);
        entry = { rev, source, theme: renderTheme, svg, error: null };
      } catch (error) {
        entry = { rev, source, theme: renderTheme, svg: null, error: String(error?.message || error).slice(0, 600) };
      }
      document.getElementById(`d${renderId}`)?.remove();
      document.getElementById(renderId)?.remove();
      rendering.delete(wanted);

      const current = board?.diagrams.find((d) => d.id === id);
      if (!current || current.rev !== rev || current.mermaid !== source || renderTheme !== theme) return;
      svgCache.set(id, entry);
      for (const holder of el.main.querySelectorAll(".sb-diagram-svg")) {
        if (holder.dataset.diagram === id) fillDiagram(holder, entry);
      }
      sizeDiagrams();
      const reportKey = `${id}\n${rev}`;
      if (!reported.has(reportKey)) {
        reported.add(reportKey);
        // "fit" tells the agent how far the drawing had to shrink to fit this panel (1 = not at all).
        // A drawing on another tab is drawn all the same, so that an error in it is reported,
        // but it has no size to measure yet.
        const shown = [...el.main.querySelectorAll(".sb-diagram-svg")].find((holder) => holder.dataset.diagram === id);
        const fit = entry.error || !shown?.dataset.fit ? undefined : Number(shown.dataset.fit);
        if (fit !== undefined) fitReported.add(reportKey);
        void post("/api/render-result", { id, rev, ok: !entry.error, error: entry.error, fit });
      }
    });
  }

  function diagramBody(diagram) {
    const holder = h("div", { class: "sb-diagram-svg", dataset: { diagram: diagram.id } });
    const cached = svgCache.get(diagram.id);
    if (cached && cached.rev === diagram.rev && cached.source === diagram.mermaid && cached.theme === theme) {
      fillDiagram(holder, cached);
    } else {
      // Keep showing the previous drawing while the new one is prepared.
      if (cached && !cached.error && cached.theme === theme) fillDiagram(holder, cached);
      else holder.append(h("p", { class: "sb-diagram-wait", text: "図を描いています…" }));
      queueRender(diagram);
    }
    return holder;
  }

  // ---------- Assumptions and questions ----------

  function textInput(key, serverValue, placeholder, commit) {
    if (drafts.get(key) === serverValue) drafts.delete(key);
    const input = h("input", { class: "sb-text-input", type: "text", placeholder, "aria-label": placeholder, maxlength: "600", dataset: { key } });
    input.value = drafts.has(key) ? drafts.get(key) : serverValue;
    input.addEventListener("input", () => {
      drafts.set(key, input.value);
      inputs.debounce(key, () => commit(input.value));
    });
    input.addEventListener("change", () => inputs.flush(key));
    return input;
  }

  function choiceButton(key, state, select, props, ...children) {
    const button = h("button", {
      class: "sb-choice",
      type: "button",
      ...props,
      // 同じ欄からのクリックでは、change が先に書きかけの値を送るのを防ぐ。
      onmousedown: (event) => {
        if (event.button === 0 && document.activeElement?.dataset.key === key) event.preventDefault();
      },
      onclick: () => select(state().next),
    }, ...children);
    const sync = () => button.setAttribute("aria-pressed", String(state().pressed));
    sync();
    if (!syncChoices.has(key)) syncChoices.set(key, []);
    syncChoices.get(key).push(sync);
    return button;
  }

  const assumptionKey = (a) => `a:${a.id}:${a.rev}`;

  function saveAssumption(a, status, comment) {
    const key = assumptionKey(a);
    if (status !== "rejected") drafts.delete(key);
    const label = { hypothesis: "取り消し", confirmed: "合っている", rejected: "違う" }[status];
    inputs.save(key, "/api/assumption", { id: a.id, rev: a.rev, status, comment }, [a.id, label, comment].filter(Boolean).join(" "));
  }

  // Provisional values are details the agent settled on its own: the person marks the ones
  // that are wrong, then accepts the rest shown here in one go. Each is saved as its own
  // verdict, so any of them can still be changed or taken back before sending.
  function acceptRest(key, assumptions) {
    const rest = assumptions.filter((a) => a.status === "hypothesis" && /^暫定値\s*[:：]/.test(a.text) && !inputs.failed(assumptionKey(a)));
    if (!rest.length) return null;
    return h(
      "div",
      { class: "sb-accept-rest" },
      h("p", { class: "sb-item-note", text: "直したい暫定値に「違う」を付けてから押すと、残りをまとめて「合っている」にします。" }),
      h("button", {
        class: "sb-choice",
        type: "button",
        text: `残りの暫定値 ${rest.length} 件はこのままでよい`,
        dataset: { key: `accept:${key}` },
        onclick: () => {
          // A verdict on its way to the server, or one that could not be saved, is the
          // person's latest word on that value: leave it.
          for (const a of rest) {
            const key = assumptionKey(a);
            if (!inputs.busy(key) && !inputs.failed(key)) saveAssumption(a, "confirmed");
          }
        },
      }),
    );
  }

  function assumptionItem(a) {
    const key = assumptionKey(a);
    const save = (status, comment) => saveAssumption(a, status, comment);
    const verdict = (status, text, suffix) => choiceButton(
      key,
      () => toggleState(a, inputs.saving(key), "status", status, "hypothesis"),
      save,
      { text, dataset: { verdict: status, key: `a:${a.id}:${suffix}` } },
    );
    const note = a.unsent
      ? h("span", { class: "sb-tag", dataset: { tone: "action" }, text: "未送信" })
      : a.status === "hypothesis"
        ? h("span", { class: "sb-tag", text: "仮説" })
        : a.statusBy !== "user"
          ? h("span", { class: "sb-tag", text: "チャットで反映" })
          : h("span", { class: "sb-tag", text: a.status === "rejected" ? "送信済み。エージェントの反映待ちです" : "送信済み" });
    return h(
      "li",
      { class: "sb-assumption", dataset: { status: a.status } },
      h("p", { class: "sb-item-text", text: a.text }),
      a.note ? h("p", { class: "sb-item-note", text: a.note }) : null,
      a.notice ? h("p", { class: "sb-item-note", dataset: { tone: "action" }, text: a.notice }) : null,
      h(
        "div",
        { class: "sb-item-row" },
        verdict("confirmed", "合っている", "ok"),
        verdict("rejected", "違う", "no"),
        note,
      ),
      a.status === "rejected"
        ? textInput(key, a.comment || "", "どう違うか（任意）", (value) => save("rejected", value))
        : null,
    );
  }

  function questionItem(q) {
    const key = `q:${q.id}:${q.rev}`;
    const latest = () => inputs.saving(key) || board?.questions.find((entry) => entry.id === q.id && entry.rev === q.rev)?.answer;
    const typed = () => drafts.get(key) ?? latest()?.other ?? "";
    const save = (choice, other) => {
      const label = [q.id, q.options[choice], other || (choice === null ? "取り消し" : "")].filter(Boolean).join(" ");
      inputs.save(key, "/api/answer", { questionId: q.id, rev: q.rev, choice, other }, label);
    };
    return h(
      "li",
      { class: "sb-question" },
      h("p", { class: "sb-item-text", text: q.text }),
      q.why ? h("p", { class: "sb-item-note", text: q.why }) : null,
      q.notice ? h("p", { class: "sb-item-note", dataset: { tone: "action" }, text: q.notice }) : null,
      q.options.length
        ? h(
            "div",
            { class: "sb-options", role: "group", "aria-label": "選択肢" },
            q.options.map((option, index) =>
              choiceButton(
                key,
                () => toggleState(q.answer, inputs.saving(key), "choice", index, null),
                (next) => save(next, typed()),
                { dataset: { key: `${key}:${index}` } },
                h("span", { text: option }),
                q.recommended === index ? h("span", { class: "sb-tag", text: "推奨" }) : null,
              ),
            ),
          )
        : null,
      q.allowOther !== false
        ? textInput(key, q.answer?.other || "", q.options.length ? "その他（選択肢にない答えや補足を書く）" : "回答を書く", (value) =>
            save(latest()?.choice ?? null, value),
          )
        : null,
      q.answer || q.unsent
        ? h(
            "div",
            { class: "sb-item-row" },
            h("span", { class: "sb-tag", dataset: { tone: q.unsent ? "action" : undefined }, text: q.unsent ? (q.answer ? "未送信" : "回答の取り消しが未送信") : "送信済み。エージェントの反映待ちです" }),
          )
        : null,
    );
  }

  function answerLabel(q) {
    const chosen = Number.isInteger(q.answer?.choice) ? q.options[q.answer.choice] : "";
    const other = q.answer?.other || "";
    if (chosen && other) return `${chosen}（${other}）`;
    return chosen || other || "回答なし";
  }

  function itemsFor(key, assumptions, questions, assumptionTitle, questionTitle, decisions = []) {
    const open = questions.filter((q) => !q.closed);
    const closed = questions.filter((q) => q.closed);
    if (!assumptions.length && !questions.length && !decisions.length) return null;
    return h(
      "div",
      { class: "sb-items" },
      assumptions.length ? h("div", { class: "sb-group" }, h("h3", { text: assumptionTitle }), h("ul", {}, assumptions.map(assumptionItem)), acceptRest(key, assumptions)) : null,
      open.length ? h("div", { class: "sb-group" }, h("h3", { text: questionTitle }), h("ul", {}, open.map(questionItem))) : null,
      decisions.length ? h("div", { class: "sb-group" }, h("h3", { text: "この図の、確かめていない決定" }), h("ul", { class: "sb-plain-list" }, decisions.map((d) => decisionRow(d, false)))) : null,
      closed.length
        ? details(
            `closed:${key}`,
            "sb-closed",
            `反映済みの質問 ${closed.length} 件`,
            h("ul", {}, closed.map((q) => h("li", {}, h("strong", { text: answerLabel(q) }), ` ← ${q.text}`))),
          )
        : null,
    );
  }

  function looseBlock() {
    const loose = looseItems();
    const items = itemsFor("loose", loose.assumptions, loose.questions, "図をまたぐ仮定", "図をまたぐ質問");
    return items ? h("div", { class: "sb-block" }, items) : null;
  }

  // ---------- Diagram tabs ----------

  function diagramBlock(diagram) {
    const { assumptions, questions, decisions, open, waiting, settled, bare, checked } = diagramState(diagram);
    // A drawing read from the existing code is a reading, not a proposal.
    const lead = diagram.asIs ? "読み取り" : "叩き台";
    // A reading of the code with nothing hung on it is a fact with sources, not a hypothesis:
    // there is nothing for the person to settle, so it is not drawn in pencil.
    const reading = diagram.asIs && !settled && open === 0 && waiting === 0;
    const state = settled
      ? { tone: "ok", text: "未確認なし" }
      : reading
        ? { tone: undefined, text: "コードからの読み取り" }
        : { tone: "pencil", text: [lead, open ? `未確認 ${open}` : null, waiting ? `反映待ち ${waiting}` : null].filter(Boolean).join(" ") };
    const rawTitle = diagram.title || diagram.id;
    const title = diagram.asIs && !rawTitle.startsWith("現状") ? `現状: ${rawTitle}` : rawTitle;
    const figure = h(
      "section",
      { class: "sb-figure", "aria-label": title, dataset: { settled: String(settled), reading: reading ? "true" : undefined, fresh: fresh.has(diagram.id) ? "true" : undefined } },
      h("div", { class: "sb-figure-head" }, h("h2", { text: title }), h("span", { class: "sb-state", dataset: { tone: state.tone }, text: state.text })),
      diagram.caption ? h("p", { class: "sb-caption", text: diagram.caption }) : null,
      h("div", { class: "sb-frame" }, diagramBody(diagram)),
      h(
        "div",
        { class: "sb-figure-foot" },
        details(`source:${diagram.id}`, "sb-source", "Mermaid を見る", h("pre", { text: diagram.mermaid })),
        h("span", { class: "sb-scroll-hint", hidden: true, text: "横にスクロールできます" }),
        h("button", {
          class: "sb-link sb-zoom",
          type: "button",
          hidden: true,
          text: "拡大する",
          dataset: { key: `zoom:${diagram.id}` },
          onclick: (event) => {
            sizeChoice.set(diagram.id, event.currentTarget.dataset.next);
            sizeDiagrams();
          },
        }),
      ),
    );
    const items = itemsFor(diagram.id, assumptions, questions, "この図に置いた仮定", "この図への質問", decisions);
    // A reading of the code stays quiet; a check not yet sent stays in sight even once
    // the agent has hung something on the drawing.
    const check = (bare && !diagram.asIs) || diagram.unsent ? checkBlock(diagram, title, checked) : null;
    return h("div", { class: items || check ? "sb-block sb-with-items" : "sb-block", dataset: { block: diagram.id } }, figure, check, items);
  }

  // A drawing that came with no assumption and no question still asks something of the
  // person: is it right? Say so, and give them the two ways to answer.
  function checkBlock(diagram, title, checked) {
    const lead = diagram.asIs ? "コードから読み取った現状の図です。" : "この図には、確かめてほしい仮定や質問が付いていません。";
    return h(
      "div",
      { class: "sb-items" },
      h(
        "div",
        { class: "sb-group sb-check" },
        h("h3", { text: "この図の確認" }),
        h("p", { class: "sb-item-note", text: `${lead}合っていれば「この図で合っている」を、違うところや足りないところがあれば「直したいところを書く」を押して、最後に「回答を送る」で送ってください。` }),
        h(
          "div",
          { class: "sb-item-row" },
          h("button", {
            class: "sb-choice",
            type: "button",
            text: "この図で合っている",
            "aria-pressed": String(checked),
            dataset: { verdict: "confirmed", key: `d:${diagram.id}:ok` },
            onclick: () => saveDiagramCheck(diagram.id, !checked, diagram.rev),
          }),
          h("button", {
            class: "sb-choice",
            type: "button",
            text: "直したいところを書く",
            dataset: { key: `d:${diagram.id}:fix` },
            onclick: () => startComment(`${title}（${diagram.id} の図）`),
          }),
          diagram.unsent
            ? h("span", { class: "sb-tag", dataset: { tone: "action" }, text: checked ? "未送信" : "取り消しが未送信" })
            : checked
              ? h("span", { class: "sb-tag", text: "送信済み" })
              : null,
        ),
      ),
    );
  }

  function kindView(kind) {
    const info = KINDS[kind];
    // The current state (as-is) reads first, the proposal after it.
    const ofKind = board.diagrams.filter((d) => d.kind === kind);
    const diagrams = [...ofKind.filter((d) => d.asIs), ...ofKind.filter((d) => !d.asIs)];
    if (diagrams.length) return [diagrams.map(diagramBlock), looseBlock()];
    return [
      h(
        "div",
        { class: "sb-empty" },
        h("strong", { text: `${info.name}（${kind}）はまだありません。` }),
        info.hint,
        board.diagrams.length ? "エージェントがこの工程に進むと、ここに叩き台が出ます。" : "チャットで「〇〇の要望を整理したい」と伝えると、ここに叩き台の図が出ます。",
      ),
      looseBlock(),
    ];
  }

  // ---------- Glossary, summary ----------

  function termsView() {
    const head = h("div", { class: "sb-view-head" }, h("h2", { text: "用語" }), h("p", { text: "会話・図・コードで同じ言葉を使うための一覧です。" }));
    if (!board.glossary.length) {
      return [head, h("div", { class: "sb-empty" }, h("strong", { text: "用語はまだありません。" }), "図に出てきた言葉を、エージェントがここにまとめます。")];
    }
    return [
      head,
      h(
        "table",
        { class: "sb-terms" },
        h("thead", {}, h("tr", {}, h("th", { scope: "col", text: "用語" }), h("th", { scope: "col", text: "英語名" }), h("th", { scope: "col", text: "意味" }))),
        h(
          "tbody",
          {},
          board.glossary.map((entry) =>
            h(
              "tr",
              { dataset: { status: entry.status } },
              h("td", { class: "sb-term" }, entry.term, entry.status === "candidate" ? h("span", { class: "sb-nowrap", text: "（候補）" }) : null),
              h("td", { class: "sb-en", text: entry.en || "" }),
              h("td", { text: entry.definition || "" }),
            ),
          ),
        ),
      ),
    ];
  }

  function jumpButton(ref) {
    const diagram = ref ? board.diagrams.find((d) => d.id === ref) : null;
    if (!diagram) return null;
    return h("button", { class: "sb-link sb-jump", type: "button", text: `${diagram.kind} の図を見る`, onclick: () => selectTab(diagram.kind, diagram.id) });
  }

  function summaryRow(label, tone, text, who, ref) {
    return h("li", {}, h("span", { class: "sb-label", dataset: { tone }, text: label }), h("span", { class: "sb-item-text" }, text, who ? h("span", { class: "sb-who", text: who }) : null), jumpButton(ref));
  }

  function decisionRow(d, withJump = true) {
    const c = CONFIDENCE[d.confidence] || CONFIDENCE.unverified;
    return summaryRow(c.label, c.tone, d.text, d.by, withJump ? d.ref : null);
  }

  function summaryView() {
    const ids = diagramIds();
    const hypotheses = board.assumptions.filter((a) => a.status === "hypothesis" && ids.has(a.ref));
    const unanswered = board.questions.filter((q) => !q.closed && !q.answer && ids.has(q.ref));
    const loose = looseBlock();
    // A decision is only decided once a person confirmed it. Until then it belongs up here.
    const undecided = board.decisions.filter((d) => d.confidence !== "confirmed");
    const decided = board.decisions.filter((d) => d.confidence === "confirmed");
    const bareDrafts = board.diagrams.filter((d) => !d.asIs && diagramState(d).bare && !diagramState(d).checked);
    const openList = [
      ...bareDrafts.map((d) => summaryRow("図", "pencil", `${d.title || d.id}（${d.id}）が合っているか`, null, d.id)),
      ...hypotheses.map((a) => summaryRow("仮説", "pencil", a.text, null, a.ref)),
      ...unanswered.map((q) => summaryRow("質問", "action", q.text, null, q.ref)),
      ...undecided.map((d) => decisionRow(d)),
    ];
    return [
      h("div", { class: "sb-view-head" }, h("h2", { text: "まだ決まっていないこと" }), h("p", { text: "人が確かめていないことの一覧です。ここが空になるまで、図は叩き台です。" })),
      openList.length
        ? h("ul", { class: "sb-plain-list" }, openList)
        : loose
          ? null
          : h("div", { class: "sb-empty" }, h("strong", { text: "未確認の項目はありません。" }), "新しい図や質問が届くと、ここに並びます。"),
      loose,
      h(
        "div",
        { class: "sb-block" },
        h("div", { class: "sb-view-head" }, h("h2", { text: "決まったこと" }), h("p", { text: "人が確かめたことを、誰が確かめたかと一緒に残します。" })),
        decided.length
          ? h("ul", { class: "sb-plain-list" }, decided.map((d) => decisionRow(d)))
          : h("div", { class: "sb-empty" }, h("strong", { text: "確かめた決定はまだありません。" }), "質問に答えて送ると、エージェントがここに記録します。"),
      ),
    ];
  }

  // ---------- Handoff spec ----------

  const SPEC_ID = /^\s*(?:[-*]\s+|\d+\.\s+)?(?:\*\*)?\[?([A-Z]{1,3}\d+)\b/;

  // The spec is plain text for an implementing agent. It is shown as written,
  // line by line, so that what a person approves is exactly what gets handed over.
  function specLines(text) {
    let fenced = false;
    return text.split("\n").map((line) => {
      if (/^\s*```/.test(line)) {
        fenced = !fenced;
        return h("p", { class: "sb-spec-line sb-spec-code", text: line });
      }
      if (fenced) return h("p", { class: "sb-spec-line sb-spec-code", text: line || " " });
      const heading = /^(#{1,4})\s+(.*)$/.exec(line);
      if (heading) return h("p", { class: "sb-spec-line sb-spec-heading", dataset: { level: String(heading[1].length) } }, h("span", { class: "sb-spec-mark", text: `${heading[1]} ` }), heading[2]);
      if (!line.trim()) return h("p", { class: "sb-spec-line sb-spec-gap", text: " " });
      const id = SPEC_ID.exec(line)?.[1];
      // A numbered item can be commented on, with the mouse or the keyboard.
      return h("p", { class: "sb-spec-line", dataset: { specId: id }, tabindex: id ? "0" : undefined, role: id ? "button" : undefined, title: id ? `${id} にコメントする` : undefined, text: line });
    });
  }

  // Copies the text itself, never the way it is laid out on screen: what is pasted has to
  // be the spec character for character.
  function copyBySelection(text) {
    const area = h("textarea", { readonly: true, tabindex: "-1", "aria-hidden": "true" });
    // Off screen, and with white space kept as written: a collapsing style would strip the
    // indentation out of what gets copied.
    area.style.cssText = "position: fixed; top: 0; left: -9999px; width: 1px; height: 1px; opacity: 0; white-space: pre;";
    area.value = text;
    document.body.append(area);
    const active = document.activeElement;
    area.select();
    let copied = false;
    try {
      copied = document.execCommand("copy");
    } catch {
      copied = false;
    }
    area.remove();
    active?.focus?.({ preventScroll: true });
    return copied;
  }

  async function copySpec() {
    const text = board?.spec?.text || "";
    let copied = false;
    try {
      await navigator.clipboard.writeText(text);
      copied = true;
    } catch {
      // Clipboard access can be blocked inside an embedded panel.
      copied = copyBySelection(text);
    }
    if (copied) showLocal("仕様をコピーしました。");
    else showLocal(board?.spec?.path ? `コピーできませんでした。仕様のファイル（${board.spec.path}）を開いてください。` : "コピーできませんでした。", "error");
  }

  async function approveSpec() {
    if (approvingSpec || !board?.spec) return;
    const rev = board.spec.rev;
    const hadInputs = inputs.pending();
    approvingSpec = true;
    confirmingSpec = false;
    renderMain();
    const saved = await inputs.flushPendingInputs();
    if (!saved || hadInputs || pendingCount() || board?.spec?.rev !== rev) {
      approvingSpec = false;
      if (saved) showLocal("最新の仕様と未送信の回答・コメントを確認してください。", "error");
      render();
      return;
    }
    const result = await post("/api/approve-spec", { rev }, 30000);
    approvingSpec = false;
    if (result.ok === false) showLocal(result.message || "確定できませんでした。", "error");
    else localMessage = null;
    render();
  }

  function specControls(spec, open, unsent) {
    const waiting = board.counts.waiting;
    const copy = h("button", { class: "sb-choice", type: "button", text: "コピーする", dataset: { key: "spec:copy" }, onclick: copySpec });
    if (spec.status === "confirmed") {
      return h(
        "div",
        { class: "sb-spec-bar" },
        h("span", { class: "sb-state", dataset: { tone: "ok" }, text: "確定" }),
        h("span", { class: "sb-tag", text: `${spec.approvedBy === "user" ? "このボードで確定しました" : "チャットでの確定を反映しました"}${open ? `。未確認の ${open} 件は「10. 未確定事項と仮定」に載せたうえでの確定です` : ""}` }),
        copy,
      );
    }
    if (confirmingSpec) {
      return h(
        "div",
        { class: "sb-spec-confirm" },
        h("p", {
          class: "sb-item-text",
          text: [
            open ? `未確認が ${open} 件残っています。そのすべてが、仕様の「未確定事項と仮定」に載っていますか？` : null,
            waiting ? `答えたのに、まだ反映されていないものが ${waiting} 件あります。仕様に反映されていますか？` : null,
          ].filter(Boolean).join(" "),
        }),
        h(
          "div",
          { class: "sb-item-row" },
          h("button", { class: "sb-primary", type: "button", text: "確かめたので確定する", disabled: approvingSpec || unsent > 0, dataset: { key: "spec:yes" }, onclick: approveSpec }),
          h("button", {
            class: "sb-choice",
            type: "button",
            text: "やめる",
            dataset: { key: "spec:no" },
            onclick: () => {
              confirmingSpec = false;
              renderMain();
            },
          }),
        ),
      );
    }
    return h(
      "div",
      { class: "sb-spec-bar" },
      h("span", { class: "sb-state", dataset: { tone: "pencil" }, text: "下書き" }),
      h("span", { class: "sb-tag", hidden: !unsent, dataset: { tone: "action", unsent: "" }, text: "送っていない回答やコメントがあります。先に送るか、消してください。" }),
      copy,
      h("button", {
        class: "sb-primary",
        type: "button",
        text: approvingSpec ? "確定を伝えています…" : "この仕様で確定する",
        disabled: approvingSpec || unsent > 0,
        dataset: { key: "spec:approve" },
        onclick: () => {
          if (open > 0 || waiting > 0) {
            confirmingSpec = true;
            renderMain();
          } else {
            approveSpec();
          }
        },
      }),
    );
  }

  // ---------- A spec part way through ("仕様を出す") ----------

  function clock(iso) {
    const date = new Date(iso);
    return Number.isNaN(date.getTime()) ? "" : date.toLocaleTimeString("ja-JP", { hour: "2-digit", minute: "2-digit" });
  }

  async function requestSpec() {
    if (requestingSpec || !board) return;
    const jira = (jiraValue ?? "").trim();
    requestingSpec = true;
    renderMain();
    if (!(await inputs.flushPendingInputs())) {
      requestingSpec = false;
      render();
      return;
    }
    // What is written in the comment field goes with the request, like the unsent answers.
    const comment = el.comment.value.trim();
    const result = await post("/api/request-spec", { jira, comment, context: TAB_LABEL.spec }, 30000);
    requestingSpec = false;
    if (result.result === "requested" && el.comment.value.trim() === comment) el.comment.value = "";
    if (result.ok === false) showLocal(result.message || "依頼できませんでした。", "error");
    else if (result.result === "unavailable") showLocal("いまの内容では、仕様は生成不可です。", "error");
    else localMessage = null;
    render();
  }

  const carriedNote = (count) => `未送信の回答やコメント ${count} 件も、一緒に送ります。`;

  function specRequestBlock(spec) {
    if (spec?.status === "confirmed") return null;
    const request = board.specRequest;
    if (jiraValue === null) jiraValue = request?.jira || "";
    const waitingForAgent = request?.state === "requested";
    const carried = pendingCount();
    const input = h("input", {
      class: "sb-text-input sb-jira",
      id: "spec-jira",
      type: "text",
      placeholder: "ABC-123 または NO-JIRA",
      maxlength: "40",
      autocomplete: "off",
      spellcheck: "false",
      dataset: { key: "spec:jira" },
    });
    input.value = jiraValue;
    input.addEventListener("input", () => {
      jiraValue = input.value;
      localMessage = null;
      renderSend();
    });
    input.addEventListener("keydown", (event) => {
      if (event.key === "Enter") requestSpec();
    });
    return h(
      "div",
      { class: "sb-spec-request" },
      request?.state === "unavailable"
        ? h(
            "div",
            { class: "sb-spec-unavailable", role: "status" },
            h("p", {}, h("strong", { text: "仕様は生成不可" }), h("span", { class: "sb-tag", text: ` ${request.by === "agent" ? "エージェント" : "ボード"}の判定（${clock(request.at)}）` })),
            request.reasons.length ? h("ul", {}, request.reasons.map((reason) => h("li", { text: reason }))) : null,
            h("p", { class: "sb-item-note", text: "足りないところを壁打ちで埋めてから、もう一度押してください。" }),
          )
        : null,
      waitingForAgent
        ? h("p", { class: "sb-item-note", dataset: { tone: "action" }, text: "仕様の出力を依頼しました。エージェントが、出せるかを判定しています。" })
        : h("p", {
            class: "sb-item-note",
            text: spec
              ? "いまのモデルで、仕様の下書きを出し直せます。"
              : "モデリングの途中でも、いまの内容で仕様の下書きを出せます。情報が足りないときや、保留が多すぎるときは「生成不可」と表示します。",
          }),
      h(
        "div",
        { class: "sb-item-row" },
        h("label", { class: "sb-tag", for: "spec-jira", text: "JIRA ID（確認済みなら空欄）" }),
        input,
        h("button", {
          class: spec ? "sb-choice" : "sb-primary",
          type: "button",
          text: requestingSpec ? "依頼しています…" : spec ? "いまの内容で出し直す" : "仕様を出す",
          disabled: requestingSpec || waitingForAgent,
          dataset: { key: "spec:request" },
          onclick: requestSpec,
        }),
      ),
      waitingForAgent ? null : h("p", { class: "sb-item-note", hidden: !carried, dataset: { carried: "" }, text: carriedNote(carried) }),
    );
  }

  // Whether the text on screen is the text of the file: the file is what gets handed over.
  function specSourceNote(spec) {
    if (spec.inSync) return "このファイルの内容を表示しています";
    if (spec.source !== "file") return "エージェントが送った本文です。ファイルとは照合していません";
    return "ファイルへの反映を確かめているところです";
  }

  // At handoff the board stands on this tab, so a question asked then (the JIRA ID, the few
  // open points worth settling first) has to be answerable here, wherever it points.
  function openQuestionsBlock() {
    const open = board.questions.filter((q) => !q.closed);
    if (!open.length) return null;
    const ids = diagramIds();
    // Away from its drawing, a question says which drawing it is about.
    const item = (q) => {
      const node = questionItem(q);
      if (q.ref && ids.has(q.ref)) node.querySelector(".sb-item-text")?.prepend(h("span", { class: "sb-tag", text: `図 ${q.ref}` }), " ");
      return node;
    };
    return h("div", { class: "sb-block" }, h("div", { class: "sb-items" }, h("div", { class: "sb-group" }, h("h3", { text: "答えてほしい質問" }), h("ul", {}, open.map(item)))));
  }

  function specView() {
    const head = h("div", { class: "sb-view-head" }, h("h2", { text: "引き渡し仕様" }), h("p", { text: "実装するエージェントに渡す、文字だけの仕様です。" }));
    const spec = board.spec;
    if (!spec) {
      return [
        head,
        h("div", { class: "sb-empty" }, h("strong", { text: "仕様はまだありません。" }), "モデルが固まったら、チャットで「仕様にまとめて」と頼むと、ここに下書きが出ます。途中でも、下の「仕様を出す」で出せます。"),
        specRequestBlock(null),
        openQuestionsBlock(),
      ];
    }
    const open = totalOpen();
    return [
      head,
      spec.path ? h("p", { class: "sb-spec-path" }, "保存先 ", h("code", { text: spec.path }), `（${specSourceNote(spec)}）`) : null,
      specControls(spec, open, pendingCount()),
      spec.status === "draft" && open > 0 && !confirmingSpec
        ? h("p", { class: "sb-spec-note", text: `未確認が ${open} 件残っています。確定する前に「まとめ」で確かめるか、仕様の「未確定事項と仮定」に載っていることを確かめてください。` })
        : null,
      specRequestBlock(spec),
      openQuestionsBlock(),
      h("div", { class: "sb-spec-text" }, specLines(spec.text)),
    ];
  }

  // ---------- Render ----------

  function stageTab() {
    return STAGE_TAB[board.stage.current] || board.stage.current;
  }

  function renderHeader() {
    el.title.textContent = board.title || "sudoボード";
    document.title = `sudoボード: ${board.title || boardId}`;
    const note = board.stage.note;
    el.stageNote.hidden = !note;
    el.stageNote.replaceChildren(...(note ? [h("span", { class: "sb-here", "aria-hidden": "true" }), `いま: ${note}`] : []));
    const open = totalOpen();
    const confirmed = board.counts.decisions.confirmed;
    el.meter.hidden = !board.diagrams.length;
    el.meter.replaceChildren(h("span", { class: "sb-count", dataset: { tone: open ? "pencil" : undefined }, text: `未確認 ${open}` }), h("span", { class: "sb-count", text: `確認済み ${confirmed}` }));
    // "仕様を出す" from any tab, as long as there is something to write up and it is not settled yet.
    el.specRequest.hidden = !board.diagrams.length || board.spec?.status === "confirmed";
    el.specRequest.textContent = board.specRequest?.state === "requested" ? "仕様を依頼中" : "仕様を出す";
  }

  function tabButton(tab, here) {
    const selected = tab === activeTab;
    const isHere = tab === here && board.diagrams.length > 0;
    const kind = KINDS[tab];
    const open = kind ? openCountOfKind(tab) : 0;
    const name = kind ? `${tab} ${kind.name}` : TAB_LABEL[tab];
    const label = [name, open ? `未確認 ${open} 件` : null, isHere ? "エージェントが作業中" : null].filter(Boolean).join("、");
    return h(
      "button",
      {
        class: kind ? "sb-tab sb-kind" : "sb-tab",
        type: "button",
        role: "tab",
        id: `tab-${tab}`,
        title: kind ? kind.name : undefined,
        "aria-label": label,
        "aria-selected": String(selected),
        "aria-controls": "main",
        tabindex: selected ? "0" : "-1",
        dataset: { tab },
        onclick: () => selectTab(tab),
      },
      kind
        ? [
            h("span", { class: "sb-letter" }, tab, open ? h("span", { class: "sb-open-count", "aria-hidden": "true", text: `未${open}` }) : null),
            // A break opportunity between the two halves, so a narrow panel wraps the name there and nowhere else.
            h("span", { class: "sb-word" }, kind.lines[0], h("wbr"), kind.lines[1]),
          ]
        : h("span", { class: "sb-word", text: TAB_LABEL[tab] }),
      isHere ? h("span", { class: "sb-here", "aria-hidden": "true" }) : null,
    );
  }

  function renderTabs() {
    const here = stageTab();
    const hadFocus = el.tabs.contains(document.activeElement);
    // The four figures are the working surface; glossary, summary and spec are records of it.
    el.tabs.replaceChildren(
      // Each set is kept together, so that on a very narrow panel the second set moves to a row of its own.
      h("span", { class: "sb-tab-group", role: "none" }, ...TABS.filter((tab) => tab in KINDS).map((tab) => tabButton(tab, here))),
      h("span", { class: "sb-tab-gap", "aria-hidden": "true" }),
      h("span", { class: "sb-tab-group", role: "none" }, ...TABS.filter((tab) => !(tab in KINDS)).map((tab) => tabButton(tab, here))),
    );
    if (hadFocus) document.getElementById(`tab-${activeTab}`)?.focus();
    el.main.setAttribute("aria-labelledby", `tab-${activeTab}`);
  }

  function renderMain() {
    const active = document.activeElement;
    const key = el.main.contains(active) ? active.dataset?.key : null;
    const selection = key && "selectionStart" in active ? [active.selectionStart, active.selectionEnd] : null;
    const scroll = el.main.scrollTop;

    syncChoices.clear();
    const view = activeTab in KINDS ? kindView(activeTab) : activeTab === "terms" ? termsView() : activeTab === "spec" ? specView() : summaryView();
    // Figures take the whole width; the text views keep to a readable line length.
    el.main.dataset.view = activeTab in KINDS ? "figures" : "text";
    el.main.replaceChildren(...[view].flat(Infinity).filter(Boolean));

    el.main.scrollTop = scroll;
    if (key) {
      const next = [...el.main.querySelectorAll("[data-key]")].find((node) => node.dataset.key === key);
      if (next) {
        next.focus({ preventScroll: true });
        if (selection) {
          try {
            next.setSelectionRange(selection[0], selection[1]);
          } catch {
            // Not a text field.
          }
        }
      }
    }
    fresh.clear();
    sizeDiagrams();
  }

  function pendingCount() {
    if (!board) return 0;
    return Math.max(unsentCount(), inputs.pending() ? 1 : 0) + (el.comment.value.trim() ? 1 : 0);
  }

  function renderSend() {
    el.comment.placeholder = activeTab === "spec" ? "仕様への指摘や補足（R3 のような行をクリックすると、その ID が入ります）" : "指摘や補足（図の要素をクリックすると、その名前が入ります）";
    const count = pendingCount();
    if (activeTab === "spec") {
      const approve = el.main.querySelector('[data-key="spec:approve"], [data-key="spec:yes"]');
      if (approve) approve.disabled = approvingSpec || count > 0;
      const warning = el.main.querySelector("[data-unsent]");
      if (warning) warning.hidden = !count;
      const carried = el.main.querySelector("[data-carried]");
      if (carried) {
        carried.hidden = !count;
        carried.textContent = carriedNote(count);
      }
    }
    el.send.disabled = sending || lost || count === 0;
    el.send.textContent = count ? `回答を送る（${count}）` : "回答を送る";
    const failed = inputs.failure();
    if (failed) {
      const { key, path, body, label, message, status } = failed;
      const disabled = inputs.busy(key);
      const remaining = inputs.failureCount() - 1;
      const countText = remaining ? `（ほか ${remaining} 件）` : "";
      if (shownFailure?.failed === failed && shownFailure.disabled === disabled) {
        if (shownFailure.countNode.textContent !== countText) shownFailure.countNode.textContent = countText;
        return;
      }
      const countNode = h("span", { text: countText });
      shownFailure = { failed, disabled, countNode };
      el.status.dataset.state = "error";
      el.status.replaceChildren(
        `${message} 未保存の入力`, countNode,
        h("input", { class: "sb-text-input", type: "text", readonly: true, value: label, "aria-label": "未保存の入力" }),
        h("button", { class: "sb-choice", type: "button", text: "再保存", disabled: disabled || lost || status === 404 || status === 409, onclick: () => inputs.save(key, path, body, label) }),
        h("button", { class: "sb-choice", type: "button", text: "破棄", disabled, onclick: () => {
          inputs.discard(key);
          drafts.delete(key);
          render();
        } }),
      );
      return;
    }
    shownFailure = null;
    const shown = lost ? { message: LOST_MESSAGE, state: "error" } : localMessage || serverStatus;
    el.status.textContent = shown.message || (count ? "送るまでエージェントには届きません。" : "");
    el.status.dataset.state = shown.state || "idle";
  }

  // ---------- The agent at work ----------

  // The words are a live region and change only when the work does; the clock beside them
  // ticks every second and is kept from screen readers, which would read it out each time.
  function renderBusy() {
    const busy = Boolean(agent.busy);
    el.busy.hidden = !busy;
    if (!busy) {
      clearInterval(busyTicker);
      busyTicker = null;
      el.busyText.textContent = "";
      return;
    }
    const words = agent.intent ? `エージェント: ${agent.intent}` : "エージェントが考えています…";
    if (el.busyText.textContent !== words) el.busyText.textContent = words;
    tickBusy();
    busyTicker ??= setInterval(tickBusy, 1000);
  }

  function tickBusy() {
    const seconds = agent.since ? Math.max(0, Math.floor((Date.now() - agent.since) / 1000)) : 0;
    el.busyTime.textContent = `（${seconds >= 60 ? `${Math.floor(seconds / 60)} 分 ${seconds % 60} 秒` : `${seconds} 秒`}）`;
  }

  function showLocal(message, state = "idle") {
    localMessage = message ? { message, state } : null;
    renderSend();
  }

  function render() {
    if (!board) return;
    renderHeader();
    renderTabs();
    renderMain();
    renderSend();
  }

  function selectTab(tab, scrollToDiagram) {
    activeTab = tab;
    // A tab the person picks wins over a move that was held back while they typed.
    if (board) lastStage = stageTab();
    askedIds.clear();
    confirmingSpec = false;
    renderTabs();
    renderMain();
    renderSend();
    el.main.scrollTop = 0;
    if (scrollToDiagram) {
      const block = [...el.main.querySelectorAll("[data-block]")].find((node) => node.dataset.block === scrollToDiagram);
      block?.scrollIntoView({ block: "start" });
    }
  }

  function applyBoard(next) {
    const first = !board;
    for (const diagram of next.diagrams) {
      const seen = seenRevs.get(diagram.id);
      if (!first && seen !== diagram.rev) fresh.add(diagram.id);
      seenRevs.set(diagram.id, diagram.rev);
    }
    if (board && next.spec?.rev !== board.spec?.rev) confirmingSpec = false;
    board = next;

    // Draw what the server has no result for yet, whichever tab it is on, so that a
    // syntax error in it reaches the agent without anyone opening that tab.
    for (const diagram of board.diagrams) {
      if (!diagram.render || diagram.render.rev !== diagram.rev) queueRender(diagram);
    }

    // Questions the agent has just asked (new, or asked anew under the same id).
    for (const q of board.questions) {
      const wording = JSON.stringify([q.text, q.options, q.ref]);
      if (!first && seenQuestions.get(q.id) !== wording) askedIds.add(q.id);
      seenQuestions.set(q.id, wording);
    }

    // Follow the agent to the stage it is working on, unless the person is typing. A move
    // held back while they type is made at the next update instead of being lost.
    const stage = stageTab();
    const active = document.activeElement;
    // Typing: a field in use with something in it. An empty field that merely kept the focus
    // after a choice was clicked does not hold the board back.
    const typing = Boolean(active?.matches?.("input, textarea")) && active.value.trim() !== "";
    if (first) {
      activeTab = board.diagrams.length ? stage : "S";
      lastStage = stage;
    } else if (!typing) {
      if (stage !== lastStage) activeTab = stage;
      lastStage = stage;
      // A question the person cannot see is a question nobody answers: go to it.
      const asked = board.questions.filter((q) => askedIds.has(q.id) && !q.closed && !q.answer);
      if (asked.length && !asked.some((q) => showsQuestion(activeTab, q))) activeTab = questionTab(asked[0]) || stage;
      askedIds.clear();
    }
    render();
  }

  // ---------- Events ----------

  el.tabs.addEventListener("keydown", (event) => {
    const index = TABS.indexOf(activeTab);
    const target = { ArrowRight: (index + 1) % TABS.length, ArrowLeft: (index + TABS.length - 1) % TABS.length, Home: 0, End: TABS.length - 1 }[event.key];
    if (target === undefined) return;
    const next = TABS[target];
    event.preventDefault();
    selectTab(next);
    document.getElementById(`tab-${next}`)?.focus();
  });

  function nodeLabel(node) {
    const labelNode = node.querySelector(".label-group, .cluster-label, .nodeLabel, .label, text") || node;
    return (labelNode.textContent || "").replace(/\s+/g, " ").replace(/«[^»]*»/g, "").trim().slice(0, 40);
  }

  function startComment(label) {
    const lead = `「${label}」について: `;
    el.comment.value = el.comment.value.trim() ? `${el.comment.value.trimEnd()}\n${lead}` : lead;
    el.comment.focus();
    el.comment.setSelectionRange(el.comment.value.length, el.comment.value.length);
    renderSend();
  }

  // Clicking a numbered item of the spec (R3, UC2, ...) starts a comment about it.
  el.main.addEventListener("click", (event) => {
    const line = event.target.closest?.(".sb-spec-line[data-spec-id]");
    if (!line || getSelection().toString()) return;
    startComment(line.dataset.specId);
  });

  // Clicking an element of a diagram starts a comment about it.
  el.main.addEventListener("click", (event) => {
    if (!event.target.closest?.(".sb-diagram-svg")) return;
    const node = event.target.closest("g.node, g.cluster");
    const label = node ? nodeLabel(node) : "";
    if (label) startComment(label);
  });

  // The same with the keyboard: Enter or Space on a spec item or on an element of a diagram.
  // A drawing is one stop for Tab; the arrow keys move between its elements.
  el.main.addEventListener("keydown", (event) => {
    if (["ArrowRight", "ArrowDown", "ArrowLeft", "ArrowUp"].includes(event.key) && event.target.matches?.("g.node, g.cluster")) {
      const nodes = [...event.target.ownerSVGElement.querySelectorAll('g.node[tabindex], g.cluster[tabindex]')];
      const step = event.key === "ArrowRight" || event.key === "ArrowDown" ? 1 : -1;
      const next = nodes[(nodes.indexOf(event.target) + step + nodes.length) % nodes.length];
      for (const node of nodes) node.setAttribute("tabindex", node === next ? "0" : "-1");
      next.focus();
      event.preventDefault();
      return;
    }
    if (event.key !== "Enter" && event.key !== " ") return;
    const line = event.target.closest?.(".sb-spec-line[data-spec-id]");
    const node = event.target.matches?.("g.node, g.cluster") ? event.target : null;
    const label = line ? line.dataset.specId : node ? nodeLabel(node) : "";
    if (!label) return;
    event.preventDefault();
    startComment(label);
  });

  el.comment.addEventListener("input", () => {
    localMessage = null;
    renderSend();
  });

  el.comment.addEventListener("keydown", (event) => {
    if (event.key === "Enter" && (event.ctrlKey || event.metaKey) && !el.send.disabled) el.send.click();
  });

  el.send.addEventListener("click", async () => {
    if (sending) return;
    sending = true;
    showLocal("送信中…");
    if (!(await inputs.flushPendingInputs())) {
      sending = false;
      showLocal(null);
      return;
    }
    const context = activeTab in KINDS ? `${activeTab} ${KINDS[activeTab].name}` : TAB_LABEL[activeTab];
    const comment = el.comment.value.trim();
    const result = await post("/api/submit", { comment, context }, 30000);
    sending = false;
    if (result.ok) {
      // Keep whatever was typed while the send was under way.
      if (el.comment.value.trim() === comment) el.comment.value = "";
      localMessage = null;
      if (activeTab === "spec") renderMain();
    } else {
      localMessage = { message: result.message || "送信できませんでした。", state: "error" };
    }
    renderSend();
  });

  el.specRequest.addEventListener("click", () => {
    selectTab("spec");
    const field = document.getElementById("spec-jira");
    if (field && !field.value.trim()) field.focus();
    else el.main.querySelector('[data-key="spec:request"]')?.focus();
  });

  matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => {
    theme = currentTheme();
    svgCache.clear();
    render();
  });

  window.addEventListener("resize", sizeDiagrams);

  // ---------- Start ----------

  function connect() {
    const source = new EventSource(`/events?${query}`);
    let failures = 0;
    source.addEventListener("board", (event) => {
      failures = 0;
      if (localMessage?.state === "error" && localMessage.message.includes("接続")) localMessage = null;
      applyBoard(JSON.parse(event.data));
    });
    source.addEventListener("status", (event) => {
      serverStatus = JSON.parse(event.data);
      renderSend();
    });
    source.addEventListener("agent", (event) => {
      agent = JSON.parse(event.data);
      renderBusy();
    });
    source.onerror = () => {
      failures += 1;
      // Cut off from the board, the panel cannot know when the agent finishes: do not
      // keep saying it is working. A reconnect brings the true state back.
      if (agent.busy) {
        agent = { busy: false, intent: "", since: null };
        renderBusy();
      }
      // Refused (403 after a switch), the browser gives up at once and never retries.
      if (source.readyState === EventSource.CLOSED) {
        lost = true;
        renderSend();
      } else if (failures >= 3) showLocal("ボードとの接続が切れました。パネルを開き直してください。", "error");
    };
  }

  connect();
})();
