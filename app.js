// To Do アプリ: GitHub Issues（hmitsuji/to-do）と Projects「to-do」を、スマホから見て動かす。
// データはすべて GitHub API から直接読む（サーバーなし）。トークンはこの端末の localStorage にだけ置く。
// 送信・完了・Claude への依頼は、イシューに `/送って` `/完了` `/c <指示>` とコメントして、
// 常時オン端末 (Air) のディスパッチャ（3分ごと）に処理させる。Status・期限の変更だけは直接書き換える。
(() => {
  const OWNER = "hmitsuji";
  const REPO = "to-do";
  const PROJECT_NO = 2;
  const STATE_REF = "app-state"; // ディスパッチャが app-state.json（セッションのリンク）を書くブランチ
  const TYPES = ["makimaki", "BAO", "ミッツンジー", "株部", "プライベート", "その他"];
  const PRIOS = ["優先度:高", "優先度:中", "優先度:低"];
  const STATUS_ORDER = ["In Progress(Hot)", "In Progress", "確認待ち", "Claude", "Todo", "Backlog"];
  const STATUS_LABEL = { "In Progress(Hot)": "🔥 Hot", "In Progress": "着手中", "確認待ち": "👀 確認待ち", Claude: "🤖 Claude", Todo: "Todo", Backlog: "後回し" };
  const PREP = "🤖 Claude の下準備";
  const VERSION = "2026-12-24.2"; // 設定画面の下に出す（新しい版になったかの確認用）
  const KBD = matchMedia("(pointer: fine)").matches; // マウス・トラックパッドの端末（MBP）。⌘+Enter の案内を出す
  // 通知（Web Push）の送信者の公開鍵。秘密鍵は Air の ~/.config/todo-push/vapid.pem（claude-dotfiles の always-on/todo-runner/push.py）
  const VAPID_PUBLIC = "BEIZoKiK1hUQV-nG3C6ReNCQe4uXVWR2-Lc89rI4MqsSU_rBXzkWybbtQUBx-TpIjI8UYDTCLlTQqTtGcp5LcDY";
  const SUBS_PATH = "push-subscriptions.json"; // 端末ごとの購読。app-state ブランチに置き、Air が読んで送る

  const $ = (s, el = document) => el.querySelector(s);
  const view = $("#view");
  const ls = {
    get: (k, d = null) => {
      try {
        const v = localStorage.getItem(k);
        return v === null ? d : JSON.parse(v);
      } catch (_) {
        return d;
      }
    },
    set: (k, v) => localStorage.setItem(k, JSON.stringify(v)),
  };

  let token = ls.get("token", "");
  let data = ls.get("cache", null); // { items: [...], meta: {...}, sessions: {...}, at }
  let loading = null;
  // 手元での動作確認（127.0.0.1 で開いたとき）は、読み取り専用の中継（/gh）を通す
  const DEV = location.hostname === "127.0.0.1";
  const API = DEV ? `${location.origin}/gh` : "https://api.github.com";
  if (DEV && !token) token = "dev";

  // ---- GitHub API ---------------------------------------------------------------
  async function api(path, opts = {}) {
    const r = await fetch(path.startsWith("http") ? path : `${API}${path}`, {
      ...opts,
      headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json", ...(opts.body ? { "Content-Type": "application/json" } : {}), ...(opts.headers || {}) },
    });
    if (r.status === 401) throw new Error("トークンが無効です。設定で入れ直してください");
    const j = r.status === 204 ? null : await r.json().catch(() => null);
    if (!r.ok) {
      const e = new Error((j && j.message) || `HTTP ${r.status}`);
      e.status = r.status;
      throw e;
    }
    return j;
  }
  async function gql(query, variables = {}) {
    const j = await api("/graphql", { method: "POST", body: JSON.stringify({ query, variables }) });
    if (j.errors) throw new Error(j.errors.map((e) => e.message).join(" / "));
    return j.data;
  }

  const ITEM_FIELDS = `
    id number title body url state createdAt updatedAt
    labels(first: 10) { nodes { name color } }
    projectItems(first: 5) { nodes { id project { number }
      status: fieldValueByName(name: "Status") { ... on ProjectV2ItemFieldSingleSelectValue { name } }
      due: fieldValueByName(name: "期限") { ... on ProjectV2ItemFieldDateValue { date } }
      time: fieldValueByName(name: "時刻") { ... on ProjectV2ItemFieldTextValue { text } } } }`;

  function toItem(n) {
    const pi = (n.projectItems.nodes || []).find((p) => p.project && p.project.number === PROJECT_NO) || {};
    return {
      node: n.id, n: n.number, title: n.title, body: n.body || "", url: n.url, state: n.state,
      createdAt: n.createdAt, updatedAt: n.updatedAt,
      labels: n.labels.nodes.map((l) => l.name),
      itemId: pi.id || null,
      status: (pi.status && pi.status.name) || (pi.id ? null : "Todo"),
      due: (pi.due && pi.due.date) || null,
      time: (pi.time && pi.time.text) || null,
      comments: n.comments ? n.comments.nodes.map((c) => ({ by: c.author && c.author.login, body: c.body, at: c.createdAt })) : null,
    };
  }

  async function loadMeta() {
    const d = await gql(`query { user(login: "${OWNER}") { projectV2(number: ${PROJECT_NO}) { id
      fields(first: 40) { nodes {
        ... on ProjectV2SingleSelectField { id name options { id name color description } }
        ... on ProjectV2Field { id name dataType } } } } } }`);
    const p = d.user.projectV2;
    const f = (name) => p.fields.nodes.find((x) => x && x.name === name) || {};
    return { projectId: p.id, status: f("Status"), due: f("期限"), time: f("時刻") };
  }

  async function loadSessions() {
    try {
      const j = await api(`/repos/${OWNER}/${REPO}/contents/app-state.json?ref=${STATE_REF}`);
      const bin = atob(j.content.replace(/\n/g, ""));
      const txt = new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)));
      return JSON.parse(txt);
    } catch (e) {
      return { sessions: {} };
    }
  }

  async function loadAll() {
    const items = [];
    let after = null;
    for (let page = 0; page < 5; page++) {
      const d = await gql(
        `query($after: String) { repository(owner: "${OWNER}", name: "${REPO}") {
          issues(states: OPEN, first: 100, after: $after, orderBy: { field: UPDATED_AT, direction: DESC }) {
            pageInfo { hasNextPage endCursor }
            nodes { ${ITEM_FIELDS} comments(last: 6) { nodes { author { login } body createdAt } } } } } }`,
        { after }
      );
      const c = d.repository.issues;
      items.push(...c.nodes.map(toItem));
      if (!c.pageInfo.hasNextPage) break;
      after = c.pageInfo.endCursor;
    }
    // カンバンの列は Project の Status の色・説明も使うので、それを持たない古い控えは読み直す
    const metaOk = data && data.meta && data.meta.projectId && data.meta.status && (data.meta.status.options || []).every((o) => "color" in o);
    const [meta, st, stats] = await Promise.all([metaOk ? data.meta : loadMeta(), loadSessions(), loadStats()]);
    data = { items, meta, sessions: st.sessions || {}, sessionsAt: st.updatedAt || null, usage: st.usage || null, stats, at: new Date().toISOString() };
    ls.set("cache", data);
    updateBadge();
    renderUsage();
    return data;
  }

  // ミツバのセリフ（今日は何件クリアしたか）用: 今日 completed で閉じた数。やめたもの（not planned）は数えない
  async function loadStats() {
    const t = new Date();
    const day = `${t.getFullYear()}-${String(t.getMonth() + 1).padStart(2, "0")}-${String(t.getDate()).padStart(2, "0")}`;
    try {
      const d = await gql(`query($q: String!) { today: search(type: ISSUE, query: $q, first: 0) { issueCount } }`,
        { q: `repo:${OWNER}/${REPO} is:issue is:closed reason:completed closed:>=${day}` });
      return { today: d.today.issueCount, day };
    } catch (e) {
      return (data && data.stats) || null;
    }
  }

  async function loadIssue(n) {
    const d = await gql(
      `query($n: Int!) { repository(owner: "${OWNER}", name: "${REPO}") { issue(number: $n) {
        ${ITEM_FIELDS} comments(first: 100) { nodes { author { login } body createdAt } } } } }`,
      { n }
    );
    return toItem(d.repository.issue);
  }

  function refresh(force = false) {
    if (!token) return Promise.resolve();
    if (!force && data && Date.now() - new Date(data.at) < 30000) return Promise.resolve(data);
    if (!loading) {
      $("#reload").classList.add("spin");
      const had = !!data;
      loading = loadAll()
        .then(() => {
          // 詳細・登録・設定の画面は、入力中の文字を消さないよう、裏の更新では描き直さない
          const h = location.hash;
          if (!had || !/^#\/(i\/|new|settings)/.test(h)) render();
        })
        .catch((e) => toast(e.message, true))
        .finally(() => {
          loading = null;
          $("#reload").classList.remove("spin");
        });
    }
    return loading;
  }

  // ---- 操作 ---------------------------------------------------------------------
  async function postComment(n, body) {
    await api(`/repos/${OWNER}/${REPO}/issues/${n}/comments`, { method: "POST", body: JSON.stringify({ body }) });
    const p = ls.get("pending", {});
    p[n] = { cmd: body.split(/\s/)[0], at: Date.now() };
    ls.set("pending", p);
  }

  async function ensureItem(it) {
    if (it.itemId) return it.itemId;
    const d = await gql(`mutation($p: ID!, $c: ID!) { addProjectV2ItemById(input: { projectId: $p, contentId: $c }) { item { id } } }`, { p: data.meta.projectId, c: it.node });
    it.itemId = d.addProjectV2ItemById.item.id;
    return it.itemId;
  }

  async function setStatus(it, name) {
    const opt = data.meta.status.options.find((o) => o.name === name);
    if (!opt) throw new Error(`Status「${name}」が Project にありません`);
    const itemId = await ensureItem(it);
    await gql(`mutation($p: ID!, $i: ID!, $f: ID!, $o: String!) { updateProjectV2ItemFieldValue(input: { projectId: $p, itemId: $i, fieldId: $f, value: { singleSelectOptionId: $o } }) { projectV2Item { id } } }`,
      { p: data.meta.projectId, i: itemId, f: data.meta.status.id, o: opt.id });
  }

  async function setField(it, field, kind, value) {
    const itemId = await ensureItem(it);
    if (!value) {
      await gql(`mutation($p: ID!, $i: ID!, $f: ID!) { clearProjectV2ItemFieldValue(input: { projectId: $p, itemId: $i, fieldId: $f }) { projectV2Item { id } } }`,
        { p: data.meta.projectId, i: itemId, f: field.id });
    } else {
      await gql(`mutation($p: ID!, $i: ID!, $f: ID!, $v: ${kind === "date" ? "Date" : "String"}!) { updateProjectV2ItemFieldValue(input: { projectId: $p, itemId: $i, fieldId: $f, value: { ${kind}: $v } }) { projectV2Item { id } } }`,
        { p: data.meta.projectId, i: itemId, f: field.id, v: value });
    }
  }

  async function createTodo(text) {
    const lines = text.trim().split("\n");
    const title = lines[0].slice(0, 120);
    const body = lines.slice(1).join("\n").trim();
    const iss = await api(`/repos/${OWNER}/${REPO}/issues`, { method: "POST", body: JSON.stringify({ title, body, labels: ["未整理"] }) });
    if (!data || !data.meta) data = { ...(data || {}), meta: await loadMeta() };
    await gql(`mutation($p: ID!, $c: ID!) { addProjectV2ItemById(input: { projectId: $p, contentId: $c }) { item { id } } }`, { p: data.meta.projectId, c: iss.node_id });
    return iss;
  }

  // 本文の最後に 📎 添付を足す（登録したあとで番号が決まってから置くため）
  async function appendBody(iss, extra) {
    const body = `${(iss.body || "").trim()}\n\n${extra}`.trim();
    await api(`/repos/${OWNER}/${REPO}/issues/${iss.number}`, { method: "PATCH", body: JSON.stringify({ body }) });
    iss.body = body;
  }

  // ---- 添付（attach.js） ---------------------------------------------------------------
  // 選んだファイルは画面を描き直しても残るよう、イシュー番号（登録画面は "new"）ごとに持つ
  const picked = {};
  const pickerHtml = () => `<div class="attach">
      <label class="pick">📎 写真・ファイルを添付${KBD ? "<small>ここにドラッグ・⌘+V で貼り付けても付けられます</small>" : ""}<input type="file" id="files" multiple></label>
      <ul class="files" id="flist"></ul>
    </div>`;
  function bindPicker(key) {
    const list = (picked[key] = picked[key] || []);
    const draw = () => {
      $("#flist").innerHTML = list.map((f, i) => `<li class="${f._att ? "up" : ""}"><span class="fn">${esc(f.name)}</span><span class="fs">${Attach.size(f.size)}${f._att ? " ✓" : ""}</span>
        <button type="button" class="rm" data-i="${i}" aria-label="外す">×</button></li>`).join("");
      $("#flist").querySelectorAll(".rm").forEach((b) => (b.onclick = () => {
        list.splice(+b.dataset.i, 1);
        draw();
      }));
    };
    const add = (files) => {
      const { ok, rejected } = Attach.check(files);
      list.push(...ok);
      if (rejected.length) toast(`${rejected.map((f) => f.name).join("・")} は大きすぎます（1ファイル ${Attach.size(Attach.MAX)} まで）`, true);
      draw();
    };
    $("#files").onchange = (e) => {
      add([...e.target.files]);
      e.target.value = "";
    };
    $("#files")._add = add; // ドラッグ・貼り付け（下の document のリスナー）から使う
    draw();
    return { list, draw };
  }
  // ドラッグ＆ドロップ: 添付欄のある画面なら、画面のどこに落としても添付に足す（欄を光らせる）。
  // 添付欄のない画面でも、落としたファイルをブラウザが開いて画面が切り替わらないよう止める
  const hasFiles = (e) => e.dataTransfer && [...e.dataTransfer.types].includes("Files");
  let dragDepth = 0;
  const dragMark = (on) => {
    const a = $(".attach");
    if (a) a.classList.toggle("drag", on);
  };
  document.addEventListener("dragenter", (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    dragDepth++;
    dragMark(true);
  });
  document.addEventListener("dragover", (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = $("#files") ? "copy" : "none";
  });
  document.addEventListener("dragleave", (e) => {
    if (!hasFiles(e)) return;
    if (--dragDepth <= 0) {
      dragDepth = 0;
      dragMark(false);
    }
  });
  document.addEventListener("drop", (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    dragDepth = 0;
    dragMark(false);
    const inp = $("#files");
    if (inp && inp._add && e.dataTransfer.files.length) inp._add([...e.dataTransfer.files]);
  });
  // 貼り付け: スクリーンショットや Finder でコピーしたファイルを ⌘+V で添付に足す（文字だけのときはふつうに貼る）
  document.addEventListener("paste", (e) => {
    const inp = $("#files");
    const files = e.clipboardData ? [...e.clipboardData.files] : [];
    if (!inp || !inp._add || !files.length) return;
    e.preventDefault();
    inp._add(files);
  });

  // 選んだファイルを置いて、📎 の段落を返す（なければ ""）。btn に進み具合を出す
  async function uploadPicked(key, n, btn) {
    const list = picked[key] || [];
    if (!list.length) return "";
    const label = btn.textContent;
    try {
      const out = await Attach.upload((p, o) => api(p, o), `${OWNER}/${REPO}`, n, list, (i, total) => {
        btn.textContent = i < total ? `📎 アップロード中 ${i + 1}/${total}…` : label;
      });
      return Attach.markdown(out);
    } finally {
      btn.textContent = label;
    }
  }

  // ---- 通知（Web Push） --------------------------------------------------------------
  const b64ToBytes = (s) => {
    const b = atob((s + "=".repeat((4 - (s.length % 4)) % 4)).replace(/-/g, "+").replace(/_/g, "/"));
    return Uint8Array.from(b, (c) => c.charCodeAt(0));
  };
  const pushSupported = () => "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;

  async function readSubs() {
    try {
      const j = await api(`/repos/${OWNER}/${REPO}/contents/${SUBS_PATH}?ref=${STATE_REF}`);
      const bin = atob(j.content.replace(/\n/g, ""));
      return { list: JSON.parse(new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0))) || "[]"), sha: j.sha };
    } catch (e) {
      if (e.status === 404) return { list: [], sha: null };
      throw e;
    }
  }
  async function writeSubs(change, message) {
    for (let i = 0; i < 3; i++) {
      const { list, sha } = await readSubs();
      const next = change(list);
      const bytes = new TextEncoder().encode(JSON.stringify(next, null, 1));
      let bin = "";
      bytes.forEach((b) => (bin += String.fromCharCode(b)));
      try {
        await api(`/repos/${OWNER}/${REPO}/contents/${SUBS_PATH}`, {
          method: "PUT",
          body: JSON.stringify({ message, branch: STATE_REF, content: btoa(bin), ...(sha ? { sha } : {}) }),
        });
        return;
      } catch (e) {
        if (e.status !== 409 && e.status !== 422) throw e; // 同時に書かれた → 読み直してやり直す
      }
    }
    throw new Error("通知の登録を保存できませんでした");
  }
  function deviceName() {
    const ua = navigator.userAgent;
    return /iPhone/.test(ua) ? "iPhone" : /iPad/.test(ua) ? "iPad" : /Android/.test(ua) ? "Android" : /Mac/.test(ua) ? "Mac" : "端末";
  }
  async function currentSub() {
    if (!pushSupported()) return null;
    const reg = await navigator.serviceWorker.ready;
    return reg.pushManager.getSubscription();
  }
  async function enablePush() {
    if (!pushSupported()) throw new Error("この画面では通知を使えません。ホーム画面に追加したアプリから開いてください");
    const perm = await Notification.requestPermission();
    if (perm !== "granted") throw new Error("通知が許可されませんでした（設定アプリ → 通知 → To Do で許可できます）");
    const reg = await navigator.serviceWorker.ready;
    let sub = await reg.pushManager.getSubscription();
    if (!sub) sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64ToBytes(VAPID_PUBLIC) });
    const j = sub.toJSON();
    await writeSubs((list) => [...list.filter((x) => x.endpoint !== j.endpoint), { endpoint: j.endpoint, keys: j.keys, ua: deviceName(), addedAt: new Date().toISOString() }],
      `push: ${deviceName()} を登録`);
  }
  async function disablePush() {
    const sub = await currentSub();
    if (!sub) return;
    const ep = sub.endpoint;
    await sub.unsubscribe();
    await writeSubs((list) => list.filter((x) => x.endpoint !== ep), `push: ${deviceName()} を外す`);
  }

  // ---- 判定 ---------------------------------------------------------------------
  const today = () => {
    const d = new Date();
    return new Date(d.getFullYear(), d.getMonth(), d.getDate());
  };
  const daysTo = (due) => (due ? Math.round((new Date(due + "T00:00:00") - today()) / 86400000) : null);
  const typeOf = (it) => it.labels.find((l) => TYPES.includes(l)) || (it.labels.includes("未整理") ? "未整理" : "その他");
  const prioOf = (it) => it.labels.find((l) => PRIOS.includes(l)) || null;
  const isBot = (c) => /^🤖/.test(c.body || "");
  const lastPrep = (it) => (it.comments || []).filter((c) => (c.body || "").startsWith(PREP)).pop() || null;
  const canSend = (it) => {
    const p = lastPrep(it);
    return it.status === "確認待ち" && p && /<!--\s*reply:/.test(p.body);
  };
  function pendingOf(n) {
    const p = ls.get("pending", {})[n];
    return p && Date.now() - p.at < 6 * 60000 ? p : null;
  }
  function lastStep(it) {
    const p = lastPrep(it);
    if (!p) return "";
    const m = p.body.match(/\*\*最後にやること\*\*\s*\n([\s\S]*?)(?:\n\s*\n|\n\*\*|\n<details|\n<!--|$)/);
    const t = (m ? m[1] : "").split("\n").map((l) => l.replace(/^\s*[-*]\s*/, "").trim()).filter(Boolean)[0] || "";
    return t
      .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
      .replace(/\*\*|`/g, "")
      .replace(/<?https?:\/\/[^\s）)>]+>?/g, "")
      .replace(/[、,]?\s*draft=[\w-]+/g, "")
      .replace(/[（(][\s、,／/]*[）)]/g, "")
      .replace(/^\d+[.)]\s*/, "")
      .replace(/\s{2,}/g, " ")
      .trim();
  }
  function dueText(it) {
    const d = daysTo(it.due);
    if (d === null) return "";
    const [, mo, da] = it.due.split("-");
    const md = `${+mo}/${+da}`;
    const t = it.time ? ` ${it.time.replace(/\s*Meet/i, "")}` : "";
    if (d < 0) return `<span class="due over">${md} 期限切れ</span>`;
    if (d === 0) return `<span class="due today">今日${t}</span>`;
    if (d === 1) return `<span class="due soon">明日${t}</span>`;
    return `<span class="due ${d <= 3 ? "soon" : ""}">${md}${t}</span>`;
  }
  function sortKey(it) {
    const s = STATUS_ORDER.indexOf(it.status);
    const p = PRIOS.indexOf(prioOf(it));
    return [s < 0 ? 9 : s, p < 0 ? 9 : p, it.due || "9999"];
  }
  // 最後に動いた時刻: いちばん新しいコメント（Claude の下準備・📩 返信・メモ）。自分の `/c` などの指示コメントは数えない
  const activityAt = (it) =>
    (it.comments || []).filter((c) => !/^\s*\/\S/.test(c.body || "")).reduce((m, c) => (c.at > m ? c.at : m), "");
  // 開いて見た時刻（端末ごと）。これより後に動いたものを「新着」にする
  function seenMap() {
    let m = ls.get("seen", null);
    if (!m && data) {
      // 初めてのときは、今あるものを全部「見た」にする（全部が新着にならないように）
      m = {};
      for (const it of data.items) m[it.n] = activityAt(it) || new Date().toISOString();
      ls.set("seen", m);
    }
    return m || {};
  }
  const isNew = (it) => {
    const a = activityAt(it);
    return !!a && a > (seenMap()[it.n] || "");
  };
  function markSeen(n) {
    if (!data && !ls.get("seen", null)) return;
    const m = seenMap();
    m[n] = new Date().toISOString();
    ls.set("seen", m);
  }
  // 確認待ちの並び: 新着（下準備が戻ってきた・返信やコメントが付いた）を上に、その中も新しく動いた順
  const byFresh = (a, b) => (isNew(b) - isNew(a)) || (activityAt(a) < activityAt(b) ? 1 : activityAt(a) > activityAt(b) ? -1 : bySort(a, b));
  const bySort = (a, b) => {
    const x = sortKey(a), y = sortKey(b);
    for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1;
    return 0;
  };

  function updateBadge() {
    if (!data || !navigator.setAppBadge) return;
    const n = data.items.filter((it) => it.status === "確認待ち" || (daysTo(it.due) !== null && daysTo(it.due) < 0)).length;
    (n ? navigator.setAppBadge(n) : navigator.clearAppBadge()).catch(() => {});
  }

  // ---- 表示 ---------------------------------------------------------------------
  // 上部の使用量（Claude・Codex の 5時間・週の枠）。Air のディスパッチャが app-state.json の usage に書く。
  // ふだんは閉じて各サービスのいちばん高い使用率だけを出し、押すと枠ごとのバー・リセットの時刻を開く（開閉は端末に覚える）
  function renderUsage() {
    const el = $("#usage");
    const u = data && data.usage;
    const rows = [["Claude", u && u.claude], ["Codex", u && u.codex]].filter(([, x]) => x && x.windows && x.windows.length);
    el.hidden = !rows.length;
    if (!rows.length) return fitTop();
    const open = ls.get("usageOpen", false);
    const hm = (iso) => {
      const d = new Date(iso);
      const sameDay = d.toDateString() === new Date().toDateString();
      return `${sameDay ? "" : `${d.getMonth() + 1}/${d.getDate()} `}${d.getHours()}:${String(d.getMinutes()).padStart(2, "0")}`;
    };
    const lvl = (pct) => (pct >= 80 ? "bad" : pct >= 50 ? "warn" : "");
    const groups = rows.map(([name, x]) => {
      const ws = x.windows.map((w) => {
        const past = w.resetsAt && new Date(w.resetsAt) < new Date(); // リセット済み（Air が古い値のまま）
        return { ...w, pct: past ? 0 : w.pct, reset: w.resetsAt && !past ? hm(w.resetsAt) : "" };
      });
      return { name, ws, at: x.at, stale: Date.now() - new Date(x.at) > 6 * 3600e3, max: Math.max(...ws.map((w) => w.pct)) };
    });
    el.classList.toggle("open", open);
    el.innerHTML = open
      ? `<div class="ugrid">${groups
          .map((g) => g.ws
            .map((w, i) => `<span class="un${g.stale ? " stale" : ""}">${i ? "" : `<b>${g.name}</b>`}</span><span class="ul">${esc(w.label)}</span>`
              + `<span class="ub ${lvl(w.pct)}"><i style="width:${Math.min(100, w.pct)}%"></i></span><span class="up ${lvl(w.pct)}">${w.pct}%</span>`
              + `<span class="ur">${w.reset ? `${w.reset} リセット` : ""}</span>`)
            .join(""))
          .join("")}</div><div class="uat">${groups.map((g) => `${g.name} ${ago(g.at)}`).join("・")}の値<span class="utg">▴</span></div>`
      : groups.map((g) => `<span class="ug${g.stale ? " stale" : ""}"><b>${g.name}</b><span class="up ${lvl(g.max)}">${g.max}%</span></span>`).join("") + `<span class="utg">▾</span>`;
    el.setAttribute("role", "button");
    el.setAttribute("aria-expanded", String(open));
    el.onclick = () => {
      ls.set("usageOpen", !open);
      renderUsage();
    };
    fitTop();
  }
  // 一覧の絞り込み欄はヘッダーの下に貼り付くので、使用量の行の分だけヘッダーが高くなったら合わせる
  function fitTop() {
    document.documentElement.style.setProperty("--toph", `${$("#top").offsetHeight}px`);
  }
  window.addEventListener("resize", fitTop);

  function ago(iso) {
    const s = (Date.now() - new Date(iso)) / 1000;
    if (s < 60) return "たった今";
    if (s < 3600) return `${Math.floor(s / 60)}分前`;
    if (s < 86400) return `${Math.floor(s / 3600)}時間前`;
    const d = new Date(iso);
    return `${d.getMonth() + 1}/${d.getDate()}`;
  }

  // 新着のカードに出す「何があったか」の1行
  function newsLine(it) {
    const c = (it.comments || []).filter((x) => !/^\s*\/\S/.test(x.body || "")).pop();
    if (!c) return "";
    const first = (c.body || "").replace(/<!--[\s\S]*?-->/g, "").split("\n").map((l) => l.replace(/[*`#>]/g, "").trim()).find(Boolean) || "";
    const cut = (t) => (t.length > 60 ? t.slice(0, 58) + "…" : t);
    const what = c.body.startsWith(PREP) ? "🤖 下準備が戻ってきました"
      : /^📩/.test(first) ? cut(first)
      : /^🤖/.test(first) ? cut(first)
      : `💬 ${cut(first)}`;
    return `<span class="what">${esc(what)}</span><span class="when">${ago(c.at)}</span>`;
  }

  function card(it, opts = {}) {
    const s = data.sessions[it.n];
    const fresh = isNew(it);
    const chips = [
      `<span class="chip t">${esc(typeOf(it))}</span>`,
      prioOf(it) ? `<span class="chip p${PRIOS.indexOf(prioOf(it))}">${esc(prioOf(it).replace("優先度:", ""))}</span>` : "",
      opts.status !== false && it.status && it.status !== "Todo" ? `<span class="chip s">${esc(STATUS_LABEL[it.status] || it.status)}</span>` : "",
      dueText(it),
      s && s.blocked ? `<span class="chip warn">✋ 答え待ち</span>` : "",
      pendingOf(it.n) ? `<span class="chip pend">⏳ ${esc(pendingOf(it.n).cmd)} 処理待ち</span>` : "",
    ].join("");
    const step = opts.step ? lastStep(it) : "";
    return `<a class="card${fresh ? " fresh" : ""}" href="#/i/${it.n}">
      ${fresh ? `<span class="newst" aria-hidden="true">NEW!</span>` : ""}
      ${fresh ? `<div class="news"><span class="dot"></span>${newsLine(it)}</div>` : ""}
      <div class="ttl"><span class="num">#${it.n}</span> ${esc(it.title)}</div>
      <div class="meta">${chips}</div>
      ${step ? `<div class="step">→ ${esc(step)}</div>` : ""}
      ${opts.send && canSend(it) ? `<div class="hint">📤 送れる下書きあり</div>` : ""}
    </a>`;
  }

  // ---- ゲーム表示: ナビゲーター（ミツバ）・クリアの演出 ----------------
  const THEME = () => ls.get("theme", "game");
  const GAME = () => THEME() === "game";
  const KAIZOU = () => THEME() === "kaizou";
  const NAVI_ON = () => GAME() || KAIZOU(); // ホーム（ナビゲーターの画面）がある見た目
  // 今日の完了の数（ミツバのセリフ用）。「完了」を押してから Air が閉じるまでの分を先に足しておく
  function clears() {
    const st = data && data.stats;
    if (!st) return null;
    const bonus = ls.get("clearBonus", { day: "", n: 0 });
    const extra = bonus.day === st.day ? Math.max(0, bonus.n - st.today) : 0;
    return { today: st.today + extra };
  }
  // ナビゲーター「ミツバ」: ホームの上で、今の状況をひとこと話す。押すと次のセリフ
  const NAVI = "ミツバ";
  const charaSrc = (face) => `chara/${face}.webp`;
  function naviLines(items) {
    const L = clears() || { today: 0 };
    const over = items.filter((it) => daysTo(it.due) !== null && daysTo(it.due) < 0).sort((a, b) => (a.due < b.due ? -1 : 1));
    const todayDue = items.filter((it) => daysTo(it.due) === 0);
    const review = items.filter((it) => it.status === "確認待ち");
    const fresh = items.filter(isNew);
    const blocked = items.filter((it) => data.sessions[it.n] && data.sessions[it.n].blocked);
    const h = new Date().getHours();
    const hello = h < 5 ? "夜ふかしですね…！無理しないでくださいね" : h < 11 ? "おはようございます！今日もいっしょにがんばりましょう" : h < 18 ? "おつかれさまです！" : "今日もおつかれさまです。";
    const t = (it) => `「#${it.n} ${esc(it.title.length > 22 ? it.title.slice(0, 21) + "…" : it.title)}」`;
    const out = [];
    if (L.today >= 3) out.push(["joy", `今日はもう <b>${L.today}件</b> クリアしてます！すごいです〜！`]);
    if (over.length) out.push(["worry", `期限切れが <b>${over.length}件</b> あります…。いちばん前のは ${t(over[0])} です。いっしょに片付けましょう？`]);
    if (todayDue.length) out.push(["normal", `今日が期限なのは <b>${todayDue.length}件</b>。まずは ${t(todayDue[0])} からどうですか？`]);
    if (fresh.length) out.push(["normal", `新しい動きが <b>${fresh.length}件</b> ありますよ。カードの「NEW!」が目印です！`]);
    if (blocked.length) out.push(["worry", `Claude さんが答えを待ってます（<b>${blocked.length}件</b>）。${t(blocked[0])} を見てあげてください`]);
    if (review.length) out.push(["normal", `確認待ちが <b>${review.length}件</b>。下書きはできてるので、見て送るだけです！`]);
    if (!out.length) out.push(["joy", "やることは片付いてます！ゆっくり休んでくださいね"]);
    out.unshift([out[0][0] === "worry" ? "normal" : out[0][0], hello]);
    return out;
  }
  function naviHtml(items) {
    const lines = naviLines(items);
    let i = Math.min(1, lines.length - 1); // あいさつの次の、いちばん大事なひとことから
    const draw = (swap) => `<img class="chara${swap ? " swap" : ""}" src="${charaSrc(lines[i][0])}" alt="${NAVI}"><a class="scroll" href="#/todo">やることを見る ›</a>
      <div class="bubble"><span class="who">${NAVI}</span>${lines[i][1]}${lines.length > 1 ? `<span class="next">タップで次へ（${i + 1}/${lines.length}）</span>` : ""}</div>`;
    // 表情の画像を先に読んでおく（切り替えでちらつかないように）
    for (const f of new Set(lines.map((l) => l[0]))) new Image().src = charaSrc(f);
    setTimeout(() => {
      const el = $("#navi");
      if (!el) return;
      el.onclick = (e) => {
        if (e.target.closest("a")) return; // 「やることを見る」はふつうにリンクとして動かす
        const prev = lines[i][0];
        i = (i + 1) % lines.length;
        el.innerHTML = draw(lines[i][0] !== prev);
      };
    });
    return `<div id="navi" role="button" aria-label="${NAVI}のひとこと（押すと次へ）">${draw()}</div>`;
  }
  function celebrate(it) {
    if (!NAVI_ON()) return;
    const st = data && data.stats;
    if (st) {
      const b = ls.get("clearBonus", { day: "", n: 0 });
      ls.set("clearBonus", { day: st.day, n: (b.day === st.day ? Math.max(b.n, st.today) : st.today) + 1 });
    }
    const ov = document.createElement("div");
    ov.className = "clear";
    const bits = Array.from({ length: 28 }, (_, i) => `<i style="--x:${Math.random() * 100}vw;--d:${(Math.random() * 0.6).toFixed(2)}s;--h:${(i * 47) % 360}"></i>`).join("");
    const pick = (a) => a[Math.floor(Math.random() * a.length)];
    ov.innerHTML = KAIZOU()
      ? `<div class="cbox">${Chara.src("joy") ? `<img src="${Chara.src("joy")}" alt="">` : ""}<div class="ctitle">改造完了！！</div>
      <div class="csay"><span class="who">${KZ.navi}</span>${pick(KZ.clear)}</div><div class="cname">#${it.n} ${esc(it.title)}</div><div class="chint">タップで閉じる（Air が3分以内に閉じます）</div></div>`
      : `${bits}<div class="cbox"><img src="${charaSrc("joy")}" alt=""><div class="ctitle">QUEST CLEAR!</div>
      <div class="csay">${NAVI}「${pick(["おつかれさまです！", "やりましたね！", "さすがです〜！", "その調子です！"])}」</div><div class="cname">#${it.n} ${esc(it.title)}</div><div class="chint">タップで閉じる（Air が3分以内に閉じます）</div></div>`;
    ov.onclick = () => ov.remove();
    document.body.appendChild(ov);
    setTimeout(() => ov.remove(), 3800);
  }
  function applyTheme() {
    document.body.classList.toggle("game", GAME());
    document.body.classList.toggle("kaizou", KAIZOU());
    document.body.classList.toggle("navi-on", NAVI_ON());
    document.querySelector('meta[name="theme-color"]').content = GAME() ? "#6fcdb3" : KAIZOU() ? "#2f4f3e" : "#0f8a73";
  }

  // ---- 改蔵の見た目: 漫画の紙面と黒板。ナビゲーターは地丹くん -------------
  // セリフ・黒板の文句はここだけにまとめる（好きに書き換えてよい）
  const KZ = {
    navi: "地丹",
    hello: (h) => h < 5 ? "こんな時間まで起きてるんですか…。ボクは寝たいんですけど"
      : h < 11 ? "朝からなんですか…。で、今日は何をボクに押しつけるんです？"
      : h < 18 ? "どうせボクなんか、話しかけても無視されるんでしょう？"
      : "夜ですよ。今日やり残したこと、ボクのせいにしないでくださいね",
    many: (n) => `今日もう <b>${n}件</b> も片付けたんですか…。ボクの立場がないじゃないですか`,
    over: (n, t) => `期限切れが <b>${n}件</b>…。いちばん古いのは ${t} ですよ。放っておくと、結局ボクのせいになるんですから`,
    today: (n, t) => `今日が期限なのが <b>${n}件</b>。${t} をやらないと、またボクのせいにされるんでしょう？`,
    fresh: (n) => `新しい動きが <b>${n}件</b>。カードの「NEW!」のやつです。どうせボクには関係ないですけど`,
    blocked: (n, t) => `Claude が答えを待ってます（<b>${n}件</b>）。ボクより大事にされてますよね… ${t}`,
    review: (n) => `確認待ちが <b>${n}件</b>。下書きはできてるんで、見て送るだけです。ボクがやったことにしていいですか？`,
    none: "やること、ないです。…ボクの出番もないってことですね",
    clear: ["…ボクの手柄にしておいていいですか？", "やればできるじゃないですか。ボクは何もしてませんけど", "これで一つ、ボクのせいにされることが減りました"],
    empty: "今やることはありません。地丹くんが全部やっておきました（嘘）",
    // 下に出す黒板の落書き（開くたびに3つ）
    board: [
      "「あとでやる」の「あと」は来ない",
      "To Do を並べ替えているときが いちばん働いた気がする",
      "優先度:高が7件ある時点で 何も優先されていない",
      "完了ボタンより 先に押される 更新ボタン",
      "確認待ち ＝ 確認する人（自分）待ち",
      "「今日が期限」は 明日も 今日が期限",
      "Claude に回した時点で 終わった気になる",
      "やることリストに「やることリストを作る」",
      "新しいアプリを入れると 生産性が上がった気がする",
    ],
  };
  // 地丹くんの絵: 自分で選んだ絵を、この端末の IndexedDB にだけ置く。公開の Pages・リポジトリ・GitHub には上げない
  // 表情は ふつう・心配・喜び の3つ。ふつうだけあれば、ほかの表情にもそれを使う
  const FACES = [["normal", "ふつう"], ["worry", "心配"], ["joy", "喜び"]];
  const Chara = {
    urls: {},
    db() {
      return new Promise((ok, ng) => {
        const r = indexedDB.open("todo-chara", 1);
        r.onupgradeneeded = () => r.result.createObjectStore("img");
        r.onsuccess = () => ok(r.result);
        r.onerror = () => ng(r.error);
      });
    },
    async tx(mode, f) {
      const db = await this.db();
      return new Promise((ok, ng) => {
        const t = db.transaction("img", mode);
        const req = f(t.objectStore("img"));
        t.oncomplete = () => ok(req.result);
        t.onerror = () => ng(t.error);
      });
    },
    show(k, blob) {
      if (this.urls[k]) URL.revokeObjectURL(this.urls[k]);
      this.urls[k] = blob ? URL.createObjectURL(blob) : "";
    },
    async load() {
      for (const [k] of FACES) this.show(k, await this.tx("readonly", (st) => st.get(k)).catch(() => null));
    },
    async put(k, file) {
      const blob = await shrink(file);
      await this.tx("readwrite", (st) => st.put(blob, k));
      this.show(k, blob);
      if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {}); // 勝手に消されないように頼む
    },
    async del(k) {
      await this.tx("readwrite", (st) => st.delete(k));
      this.show(k, null);
    },
    src(face) { return this.urls[face] || this.urls.normal || ""; },
  };
  // 大きな絵は長い辺 1400px に縮める（透過を残すため PNG はそのまま PNG、写真は JPEG）
  async function shrink(file) {
    const MAX = 1400;
    let bmp;
    try { bmp = await createImageBitmap(file); } catch (_) { throw new Error("この画像は読めませんでした"); }
    const r = Math.min(1, MAX / Math.max(bmp.width, bmp.height));
    if (r === 1 && file.size <= 3e6) return file;
    const c = document.createElement("canvas");
    c.width = Math.round(bmp.width * r);
    c.height = Math.round(bmp.height * r);
    c.getContext("2d").drawImage(bmp, 0, 0, c.width, c.height);
    const png = file.type === "image/png" || file.type === "image/webp" || file.type === "image/gif";
    return new Promise((ok) => c.toBlob(ok, png ? "image/png" : "image/jpeg", 0.9));
  }

  function kaizouNaviHtml(items) {
    const L = clears() || { today: 0 };
    const over = items.filter((it) => daysTo(it.due) !== null && daysTo(it.due) < 0).sort((a, b) => (a.due < b.due ? -1 : 1));
    const todayDue = items.filter((it) => daysTo(it.due) === 0);
    const review = items.filter((it) => it.status === "確認待ち");
    const fresh = items.filter(isNew);
    const blocked = items.filter((it) => data.sessions[it.n] && data.sessions[it.n].blocked);
    const t = (it) => `「#${it.n} ${esc(it.title.length > 22 ? it.title.slice(0, 21) + "…" : it.title)}」`;
    const out = [];
    if (L.today >= 3) out.push(["joy", KZ.many(L.today)]);
    if (over.length) out.push(["worry", KZ.over(over.length, t(over[0]))]);
    if (todayDue.length) out.push(["normal", KZ.today(todayDue.length, t(todayDue[0]))]);
    if (fresh.length) out.push(["normal", KZ.fresh(fresh.length)]);
    if (blocked.length) out.push(["worry", KZ.blocked(blocked.length, t(blocked[0]))]);
    if (review.length) out.push(["normal", KZ.review(review.length)]);
    if (!out.length) out.push(["joy", KZ.none]);
    out.unshift([out[0][0], KZ.hello(new Date().getHours())]);
    let i = Math.min(1, out.length - 1);
    const draw = () => `<div class="panel ${out[i][0]}${Chara.src("normal") ? " has-chara" : ""}"><div class="speed"></div>
        ${Chara.src(out[i][0]) ? `<img class="kchara" src="${Chara.src(out[i][0])}" alt="${KZ.navi}">`
          : `<div class="noimg"><span class="nm">${KZ.navi}</span><a href="#/settings">設定で絵を入れると、ここに立ちます ›</a></div>`}
        <a class="scroll" href="#/todo">やることを見る ›</a>
        <div class="bubble"><span class="who">${KZ.navi}</span>${out[i][1]}${out.length > 1 ? `<span class="next">タップで次へ（${i + 1}/${out.length}）</span>` : ""}</div></div>
      ${boardHtml()}`;
    setTimeout(() => {
      const el = $("#navi");
      if (!el) return;
      el.onclick = (e) => {
        if (e.target.closest("a")) return;
        i = (i + 1) % out.length;
        el.innerHTML = draw();
      };
    });
    return `<div id="navi" class="kz" role="button" aria-label="${KZ.navi}のひとこと（押すと次へ）">${draw()}</div>`;
  }
  // 黒板の落書き（その日のうちは同じ3つ）
  function boardHtml() {
    const d = new Date();
    let seed = d.getFullYear() * 400 + d.getMonth() * 32 + d.getDate();
    const pool = [...KZ.board], pick = [];
    while (pick.length < 3 && pool.length) {
      seed = (seed * 9301 + 49297) % 233280;
      pick.push(pool.splice(seed % pool.length, 1)[0]);
    }
    return `<div class="board"><span class="bt">本日の黒板</span>${pick.map((x) => `<p>${esc(x)}</p>`).join("")}</div>`;
  }

  function section(title, list, opts = {}) {
    const cls = opts.cls ? ` class="${opts.cls}"` : "";
    if (!list.length) return "";
    return `<section${cls}><h2>${title}<span class="cnt">${list.length}</span></h2>${list.map((it) => card(it, opts)).join("")}</section>`;
  }

  // ホーム（ゲーム表示のとき）: ミツバだけの画面。やることのリスト・カンバンは「やること」のタブに
  function renderHome() {
    if (!NAVI_ON()) return renderTodo();
    view.innerHTML = KAIZOU() ? kaizouNaviHtml(data.items) : naviHtml(data.items);
  }

  function renderTodo() {
    const items = data.items;
    const used = new Set();
    const take = (f) => items.filter((it) => !used.has(it.n) && f(it)).map((it) => (used.add(it.n), it));
    const review = take((it) => it.status === "確認待ち").sort(byFresh);
    const blocked = take((it) => data.sessions[it.n] && data.sessions[it.n].blocked);
    const running = take((it) => it.status === "Claude");
    const urgent = take((it) => daysTo(it.due) !== null && daysTo(it.due) <= 3).sort((a, b) => (a.due < b.due ? -1 : 1));
    const doing = take((it) => it.status === "In Progress(Hot)" || it.status === "In Progress").sort(bySort);
    const high = take((it) => prioOf(it) === "優先度:高" && it.status !== "Backlog").sort(bySort);
    const groups = [
      ["👀 確認待ち", review, { cls: "s-review", step: true, send: true, status: false }],
      ["✋ Claude が答えを待っている", blocked, { cls: "s-blocked" }],
      ["⚠️ 期限が近い", urgent, { cls: "s-urgent" }],
      ["🔥 着手中", doing, { cls: "s-doing", status: false }],
      ["🔺 優先度:高", high, { cls: "s-high" }],
      ["🤖 Claude が作業中", running, { cls: "s-run", status: false }],
    ].filter((g) => g[1].length);
    const kanban = ls.get("homeView", "list") === "kanban";
    // カンバンは GitHub の Project のボードと同じ（Status の列）。リストだけがやることの区分で分ける
    const body = kanban
      ? kanbanHtml(items, "home")
      : !groups.length
        ? `<p class="empty">${KAIZOU() ? KZ.empty : "今やることはありません 🎉"}</p>`
        : groups.map(([title, list, opts]) => section(title, list, opts)).join("");
    view.innerHTML = `<div class="vbar">${viewToggle(kanban)}</div>${body}${footer()}`;
    view.querySelectorAll(".vtoggle button").forEach((b) => (b.onclick = () => {
      ls.set("homeView", b.dataset.view);
      renderTodo();
    }));
    if (kanban) bindKanban(renderTodo);
  }

  const viewToggle = (kanban) => `<div class="vtoggle" role="group" aria-label="表示">
      <button class="${kanban ? "" : "on"}" data-view="list">☰ リスト</button><button class="${kanban ? "on" : ""}" data-view="kanban">▥ カンバン</button>
    </div>`;

  function footer() {
    return `${KAIZOU() && data ? boardHtml() : ""}<p class="foot">${data ? `更新 ${ago(data.at)}・Open ${data.items.length}件` : ""}</p>`;
  }

  function renderAll(q = ls.get("filter", { type: "", text: "" })) {
    const types = ["", ...TYPES, "未整理"];
    const text = (q.text || "").trim().toLowerCase();
    const list = data.items.filter((it) => (!q.type || typeOf(it) === q.type) && (!text || (`#${it.n} ${it.title}`).toLowerCase().includes(text)));
    const groups = {};
    for (const it of list) (groups[typeOf(it)] = groups[typeOf(it)] || []).push(it);
    const order = [...TYPES, "未整理"].filter((t) => groups[t]);
    const kanban = q.view === "kanban";
    view.innerHTML = `
      <div class="filters">
        ${viewToggle(kanban)}
        <input id="q" type="search" placeholder="検索" value="${esc(q.text || "")}">
        <div class="chips">${types.map((t) => `<button class="fchip ${t === (q.type || "") ? "on" : ""}" data-type="${esc(t)}">${t || "すべて"}</button>`).join("")}</div>
      </div>
      ${kanban ? kanbanHtml(list) : order.map((t) => {
        const g = groups[t].sort(bySort);
        const back = g.filter((it) => it.status === "Backlog" || prioOf(it) === "優先度:低");
        const main = g.filter((it) => !back.includes(it));
        return `<section><h2>${esc(t)}<span class="cnt">${g.length}</span></h2>${main.map((it) => card(it)).join("")}
          ${back.length ? `<details class="more"><summary>後回し・優先度:低 ${back.length}件</summary><div class="dgrid">${back.map((it) => card(it)).join("")}</div></details>` : ""}</section>`;
      }).join("") || `<p class="empty">該当なし</p>`}
      ${footer()}`;
    view.querySelectorAll(".vtoggle button").forEach((b) => (b.onclick = () => save({ view: b.dataset.view })));
    if (kanban) bindKanban(() => renderAll(ls.get("filter", q)));
    const save = (patch) => {
      const nq = { ...q, ...patch };
      ls.set("filter", nq);
      renderAll(nq);
    };
    view.querySelectorAll(".fchip").forEach((b) => (b.onclick = () => save({ type: b.dataset.type })));
    const qi = $("#q");
    qi.oninput = () => {
      clearTimeout(qi._t);
      qi._t = setTimeout(() => {
        const pos = qi.selectionStart;
        save({ text: qi.value });
        const ni = $("#q");
        ni.focus();
        ni.setSelectionRange(pos, pos);
      }, 250);
    };
  }

  // ---- カンバン（ホーム・一覧の表示の切り替え）: GitHub の Project のボードと同じ構成 ----
  // 列は Project の Status の選択肢（名前・並び・色・説明）そのまま。Status のないものは先頭の「No Status」に。
  // PC ではカードを別の列にドラッグして Status を変える（Done へは動かさない。完了は詳細の「完了」で）
  const GH_COLORS = ["GRAY", "BLUE", "GREEN", "YELLOW", "ORANGE", "RED", "PINK", "PURPLE"];
  function kanbanHtml(list, kind = "") {
    const opts = (data.meta && data.meta.status && data.meta.status.options) || STATUS_ORDER.map((name) => ({ name, color: "GRAY" }));
    const cols = [{ name: "", label: "No Status", color: "GRAY", description: "Status が入っていないもの" }, ...opts];
    for (const it of list) if (it.status && !cols.some((c) => c.name === it.status)) cols.push({ name: it.status, color: "GRAY" });
    const by = {};
    for (const it of list) (by[it.status || ""] = by[it.status || ""] || []).push(it);
    return `<div class="kanban${kind ? ` ${kind}` : ""}">${cols.filter((c) => c.name || by[""]).map((c) => {
      const g = (by[c.name] || []).sort(c.name === "確認待ち" ? byFresh : bySort);
      const col = GH_COLORS.includes(c.color) ? c.color : "GRAY";
      const review = c.name === "確認待ち";
      return `<div class="kcol" data-status="${esc(c.name)}" style="--kc: var(--gh-${col})">
        <h2><span class="kdot"></span><span class="kname">${esc(c.label || c.name)}</span><span class="cnt">${g.length}</span></h2>
        ${c.description ? `<p class="kdesc" title="${esc(c.description)}">${esc(c.description)}</p>` : ""}
        <div class="kbody">${g.map((it) => card(it, { status: false, step: review, send: review })).join("") || `<p class="kempty">${c.name === "Done" ? "完了は To Do の詳細から" : "なし"}</p>`}</div></div>`;
    }).join("")}</div>${KBD ? `<p class="hint kh">カードを別の列にドラッグすると Status を変えられます</p>` : ""}`;
  }

  function bindKanban(redraw) {
    let dragN = null;
    view.querySelectorAll(".kanban .card").forEach((a) => {
      a.draggable = true;
      a.addEventListener("dragstart", (e) => {
        dragN = parseInt(a.getAttribute("href").slice(4), 10);
        e.dataTransfer.effectAllowed = "move";
        e.dataTransfer.setData("text/plain", `#${dragN}`);
        a.classList.add("dragging");
      });
      a.addEventListener("dragend", () => {
        a.classList.remove("dragging");
        view.querySelectorAll(".kcol.over").forEach((c) => c.classList.remove("over"));
      });
    });
    view.querySelectorAll(".kcol").forEach((col) => {
      col.addEventListener("dragover", (e) => {
        if (dragN === null) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = "move";
        col.classList.add("over");
      });
      col.addEventListener("dragleave", (e) => {
        if (!col.contains(e.relatedTarget)) col.classList.remove("over");
      });
      col.addEventListener("drop", async (e) => {
        if (dragN === null) return;
        e.preventDefault();
        col.classList.remove("over");
        const it = data.items.find((x) => x.n === dragN);
        const to = col.dataset.status;
        dragN = null;
        if (!it || (it.status || "") === to) return;
        if (to === "Done") return toast("完了は To Do の詳細の「完了」からにしてください（送信や後片付けも一緒に行うため）", true);
        const from = it.status;
        it.status = to || null; // 先に動かして見せ、失敗したら戻す
        redraw();
        try {
          if (to) await setStatus(it, to);
          else await setField(it, data.meta.status, "singleSelectOptionId", null);
          ls.set("cache", data);
          toast(`#${it.n} を「${to || "No Status"}」に`);
        } catch (err) {
          it.status = from;
          redraw();
          toast(err.message, true);
        }
      });
    });
  }

  function commentHtml(c) {
    const body = c.body || "";
    let kind = "me";
    if (body.startsWith(PREP)) kind = "prep";
    else if (/^📩/.test(body)) kind = "mail";
    else if (isBot(c)) kind = "bot";
    else if (/^\//.test(body)) kind = "cmd";
    if (kind === "cmd") {
      const att = (body.match(/^- \[[^\]]*\]\(https:\/\/github\.com\/[^)]+\/blob\/attachments\//gm) || []).length;
      return `<div class="cm cmd"><span>${esc(body.split("\n")[0].slice(0, 80))}${att ? `　📎 ${att}件` : ""}</span><time>${ago(c.at)}</time></div>`;
    }
    return `<div class="cm ${kind}"><time>${ago(c.at)}</time><div class="md">${md(body)}</div></div>`;
  }

  async function renderIssue(n) {
    markSeen(n);
    let it = data.items.find((x) => x.n === n);
    if (it) drawIssue(it, true);
    else view.innerHTML = `<p class="empty">読み込み中…</p>`;
    try {
      const full = await loadIssue(n);
      if (location.hash !== `#/i/${n}`) return;
      const i = data.items.findIndex((x) => x.n === n);
      if (i >= 0 && full.state === "OPEN") data.items[i] = full;
      drawIssue(full, false);
    } catch (e) {
      if (!it) view.innerHTML = `<p class="empty">${esc(e.message)}</p>`;
      else toast(e.message, true);
    }
  }

  function drawIssue(it, partial) {
    $("#title").textContent = `#${it.n}`;
    const s = data.sessions[it.n];
    const prep = lastPrep(it);
    const closed = it.state !== "OPEN";
    const pend = pendingOf(it.n);
    const comments = (it.comments || []).filter((c) => c !== prep);
    const statuses = data.meta.status.options.map((o) => o.name).filter((x) => x !== "Done");
    const prevAsk = $("#ask") && $("#ask").dataset.n === String(it.n) ? $("#ask").value : ""; // 読み込み後の描き直しで消さない
    view.innerHTML = `
      <article class="issue">
        <h2 class="ititle">${esc(it.title)}</h2>
        <div class="meta">
          <span class="chip t">${esc(typeOf(it))}</span>
          ${prioOf(it) ? `<span class="chip p${PRIOS.indexOf(prioOf(it))}">${esc(prioOf(it))}</span>` : ""}
          ${closed ? `<span class="chip s">閉じています</span>` : ""}
          ${pend ? `<span class="chip pend">⏳ ${esc(pend.cmd)} を Air が処理待ち（3分ごと）</span>` : ""}
        </div>
        <div class="cols"><div class="side">
        ${s ? `<a class="session ${s.blocked ? "blocked" : ""}" href="${esc(s.url)}" target="_blank" rel="noopener">
            ${s.blocked ? "✋ Claude が答えを待っています" : it.status === "Claude" ? "🟢 Claude が作業中" : "💬 下準備のセッションが開いています"}
            <small>Code タブで${it.status === "Claude" ? "途中を見る" : "続きを話す"} ›</small></a>` : ""}
        ${closed ? "" : `
        <div class="actions">
          ${canSend(it) ? `<button class="big send" id="send">📤 このまま送って完了にする</button>` : ""}
          <textarea id="ask" data-n="${it.n}" rows="2" placeholder="Claude にやってほしいこと（空なら『やって』）${KBD ? "　⌘+Enter で送る" : ""}"></textarea>
          ${pickerHtml()}
          <button class="big claude" id="claude">🤖 Claude にやってもらう</button>
          <div class="row">
            <button id="done">✅ 完了</button>
            <button id="drop">🗑 やめる</button>
          </div>
          <div class="row fields">
            <label>Status<select id="status">${(it.status ? [] : ["—"]).concat(statuses).map((x) => `<option ${x === it.status ? "selected" : ""}>${esc(x)}</option>`).join("")}</select></label>
            <label>期限<input type="date" id="due" value="${esc(it.due || "")}"></label>
            <label>時刻<input id="time" placeholder="14:00-15:00 Meet" value="${esc(it.time || "")}"></label>
          </div>
        </div>`}
        </div><div class="main">
        ${prep ? `<section class="prep"><h3>最新の下準備 <time>${ago(prep.at)}</time></h3><div class="md">${md(prep.body.replace(/^🤖 Claude の下準備[^\n]*\n/, ""))}</div></section>` : ""}
        ${it.body.trim() ? `<section class="body"><h3>メモ</h3><div class="md">${md(it.body)}</div></section>` : ""}
        <section class="thread"><h3>やり取り${partial ? "（読み込み中…）" : ""}</h3>
          ${comments.length > 8 ? `<details class="more"><summary>前の ${comments.length - 8} 件</summary>${comments.slice(0, -8).map(commentHtml).join("")}</details>` : ""}
          ${comments.slice(-8).map(commentHtml).join("") || `<p class="empty sm">なし</p>`}
        </section>
        </div></div>
        <p class="foot"><a href="${esc(it.url)}" target="_blank" rel="noopener">GitHub で開く</a></p>
      </article>`;
    if (closed) return;

    const run = async (btn, fn, msg) => {
      btn.disabled = true;
      try {
        await fn();
        toast(msg);
        refresh(true);
        renderIssue(it.n);
      } catch (e) {
        toast(e.message, true);
        btn.disabled = false;
      }
    };
    const twoTap = (btn, label, fn) => {
      btn.onclick = () => {
        if (btn.dataset.armed) return fn();
        const orig = btn.textContent;
        btn.dataset.armed = "1";
        btn.textContent = label;
        btn.classList.add("armed");
        setTimeout(() => {
          delete btn.dataset.armed;
          btn.textContent = orig;
          btn.classList.remove("armed");
        }, 4000);
      };
    };
    $("#ask").value = prevAsk;
    bindPicker(it.n);
    const send = $("#send");
    if (send) twoTap(send, "もう一度押すと送ります", () => run(send, () => postComment(it.n, "/送って"), "送信を頼みました。3分以内に Air が送ります"));
    $("#claude").onclick = () => {
      const t = $("#ask").value.trim();
      run($("#claude"), async () => {
        const att = await uploadPicked(it.n, it.n, $("#claude"));
        await postComment(it.n, (t ? `/c ${t}` : "/c") + (att ? `\n\n${att}` : ""));
        delete picked[it.n];
        $("#ask").value = "";
      }, "Claude に回しました。3分以内に Air で始まります");
    };
    // ⌘+Enter（Windows・Android のキーボードは Ctrl+Enter）で、ボタンを押したのと同じにする。変換中の Enter は除く
    $("#ask").addEventListener("keydown", (e) => {
      if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && !e.isComposing) {
        e.preventDefault();
        $("#claude").click();
      }
    });
    twoTap($("#done"), "もう一度押すと完了", () => run($("#done"), async () => {
      await postComment(it.n, "/完了");
      celebrate(it);
    }, "完了にします（3分以内）"));
    twoTap($("#drop"), "もう一度押すと取りやめ", () => run($("#drop"), () => postComment(it.n, "/やめ"), "取りやめにします（3分以内）"));
    $("#status").onchange = (e) => run(e.target, () => setStatus(it, e.target.value), `Status を ${e.target.value} にしました`);
    $("#due").onchange = (e) => run(e.target, () => setField(it, data.meta.due, "date", e.target.value), e.target.value ? "期限を変えました" : "期限を消しました");
    $("#time").onchange = (e) => run(e.target, () => setField(it, data.meta.time, "text", e.target.value.trim()), "時刻を変えました");
  }

  function renderNew() {
    view.innerHTML = `
      <section class="new">
        <h2>To Do を登録</h2>
        <textarea id="text" rows="5" placeholder="一言でよい（例: 金曜までに BAO の請求書確認）&#10;2行目以降はメモ"></textarea>
        ${pickerHtml()}
        <button class="big claude" id="add">登録する</button>
        <p class="hint">書いたまま「未整理」で登録し、数分で Claude がタイトル・種類・期限を整えます。</p>
        <div id="added"></div>
      </section>`;
    const ta = $("#text");
    ta.value = ls.get("draft", "");
    ta.oninput = () => ls.set("draft", ta.value);
    const pk = bindPicker("new");
    const add = $("#add");
    // 登録できたのに添付だけ失敗したときは、同じイシューに添付だけやり直す（二重に登録しない）
    let made = null;
    const label = () => (add.textContent = made ? `📎 添付をやり直す（#${made.number}）` : "登録する");
    add.onclick = async () => {
      const t = ta.value.trim();
      if (!made && !t) return ta.focus();
      add.disabled = true;
      try {
        if (!made) {
          made = await createTodo(t);
          ta.value = "";
          ls.set("draft", "");
          $("#added").insertAdjacentHTML("afterbegin", `<a class="card" href="#/i/${made.number}"><div class="ttl"><span class="num">#${made.number}</span> ${esc(made.title)}</div><div class="meta"><span class="chip">未整理</span></div></a>`);
        }
        const att = await uploadPicked("new", made.number, add);
        if (att) await appendBody(made, att);
        toast(att ? `登録しました（添付 ${pk.list.length}件）` : "登録しました");
        pk.list.length = 0;
        pk.draw();
        made = null;
        refresh(true);
      } catch (e) {
        toast(made ? `登録はできました。添付に失敗: ${e.message}` : e.message, true);
        pk.draw();
      }
      label();
      add.disabled = false;
    };
  }

  function renderSettings(first = false) {
    view.innerHTML = `
      <section class="settings">
        <h2>${first ? "はじめに" : "設定"}</h2>
        <p>GitHub のトークンを入れてください。この端末の中にだけ保存し、GitHub 以外には送りません。</p>
        <ol>
          <li><a href="https://github.com/settings/tokens/new?scopes=repo,project&description=To%20Do%20app" target="_blank" rel="noopener">トークンの作成画面</a>を開く（権限 <code>repo</code> と <code>project</code> が選ばれた状態で開きます）</li>
          <li>期限を選んで「Generate token」→ 表示された <code>ghp_…</code> をコピー</li>
          <li>下に貼って保存</li>
        </ol>
        <input id="tok" type="password" autocomplete="off" placeholder="ghp_…" value="${esc(token)}">
        <button class="big claude" id="save">保存</button>
        ${token ? `<button id="logout">この端末からトークンを消す</button>` : ""}
        <p class="hint">ホーム画面に追加すると、アプリとして開けます（Safari の共有ボタン →「ホーム画面に追加」）。</p>
        <h2>見た目</h2>
        <div class="vtoggle theme" role="group" aria-label="見た目">
          ${[["game", "🎮 ゲーム"], ["kaizou", "📓 改蔵"], ["plain", "🌿 若葉"]].map(([k, l]) => `<button class="${THEME() === k ? "on" : ""}" data-theme="${k}">${l}</button>`).join("")}
        </div>
        ${KAIZOU() ? `<h2>地丹くんの絵（この端末だけ）</h2>
        <p class="hint">選んだ絵はこの端末の中にだけ保存します。GitHub にもどこにも上げないので、ほかの人からは見えません（端末ごとに入れる）。背景を抜いた PNG がおすすめ。「ふつう」だけ入れれば、心配・喜びにもそれを使います。</p>
        <div class="faces">${FACES.map(([k, l]) => `<div class="face">
          <label><span class="fimg">${Chara.urls[k] ? `<img src="${Chara.urls[k]}" alt="">` : "＋"}</span><b>${l}</b><input type="file" accept="image/*" data-face="${k}" hidden></label>
          ${Chara.urls[k] ? `<button data-del="${k}">消す</button>` : ""}</div>`).join("")}</div>` : ""}
        ${token && !first ? `<h2>通知</h2>
        <p class="hint">確認待ちになったとき・Claude が答えを待っているとき・返信が来たとき・送信したとき・朝のまとめ（8:30）に届きます。</p>
        <div id="push"><p class="hint">確認中…</p></div>` : ""}
        ${data && data.sessionsAt ? `<p class="hint">Air のセッション情報: ${ago(data.sessionsAt)}に更新</p>` : ""}
        <p class="hint">版 ${VERSION}</p>
      </section>`;
    $("#save").onclick = async () => {
      const t = $("#tok").value.trim();
      if (!t) return;
      token = t;
      try {
        const u = await api("/user");
        ls.set("token", t);
        toast(`${u.login} で接続しました`);
        data = null;
        ls.set("cache", null);
        location.hash = "#/";
        refresh(true);
      } catch (e) {
        token = ls.get("token", "");
        toast(e.message, true);
      }
    };
    view.querySelectorAll(".theme button").forEach((b) => (b.onclick = () => {
      ls.set("theme", b.dataset.theme);
      applyTheme();
      render(); // タブ（ホームの有無）も合わせて描き直す
    }));
    view.querySelectorAll(".face input").forEach((inp) => (inp.onchange = async () => {
      const f = inp.files[0];
      if (!f) return;
      try {
        await Chara.put(inp.dataset.face, f);
        toast("この端末に保存しました");
      } catch (e) {
        toast(e.message || "保存できませんでした", true);
      }
      renderSettings(first);
    }));
    view.querySelectorAll(".face button[data-del]").forEach((b) => (b.onclick = async () => {
      await Chara.del(b.dataset.del).catch(() => {});
      renderSettings(first);
    }));
    const pushBox = $("#push");
    if (pushBox) {
      const draw = async () => {
        let sub = null;
        try {
          sub = await currentSub();
        } catch (_) {}
        if (!pushSupported()) {
          pushBox.innerHTML = `<p class="hint">この画面では通知を使えません。Safari の共有 →「ホーム画面に追加」したアプリから開くと、ここで通知をオンにできます。</p>`;
          return;
        }
        pushBox.innerHTML = sub && Notification.permission === "granted"
          ? `<p>🔔 この端末で通知を受け取っています</p><button id="pushoff">この端末の通知をオフにする</button>`
          : `<button class="big claude" id="pushon">🔔 この端末で通知を受け取る</button>`;
        const on = $("#pushon"), off = $("#pushoff");
        if (on) on.onclick = async () => {
          on.disabled = true;
          try {
            await enablePush();
            toast("通知をオンにしました");
          } catch (e) {
            toast(e.message, true);
          }
          draw();
        };
        if (off) off.onclick = async () => {
          off.disabled = true;
          try {
            await disablePush();
            toast("通知をオフにしました");
          } catch (e) {
            toast(e.message, true);
          }
          draw();
        };
      };
      draw();
    }
    const lo = $("#logout");
    if (lo) lo.onclick = () => {
      localStorage.clear();
      token = "";
      data = null;
      renderSettings(true);
    };
  }

  function toast(msg, err = false) {
    const t = $("#toast");
    t.textContent = msg;
    t.className = err ? "err" : "";
    t.hidden = false;
    clearTimeout(t._t);
    t._t = setTimeout(() => (t.hidden = true), err ? 6000 : 3000);
  }

  // ---- ルーティング ---------------------------------------------------------------
  function render() {
    const h = location.hash || "#/";
    let tab = h.startsWith("#/todo") ? "todo" : h.startsWith("#/all") ? "all" : h.startsWith("#/new") ? "new" : h.startsWith("#/settings") ? "settings" : h.startsWith("#/i/") ? "" : "home";
    if (tab === "home" && !NAVI_ON()) tab = "todo"; // 若葉の見た目にはホーム（ナビゲーター）が無いので、やることを出す
    document.querySelectorAll("#tabs a").forEach((a) => a.classList.toggle("on", a.dataset.tab === tab));
    $("#back").hidden = !h.startsWith("#/i/");
    $("#title").textContent = { home: "ホーム", todo: "やること", all: "一覧", new: "登録", settings: "設定" }[tab] || "To Do";
    if (!token) return renderSettings(true);
    if (tab === "settings") return renderSettings();
    if (tab === "new") return renderNew();
    if (!data) {
      view.innerHTML = `<p class="empty">読み込み中…</p>`;
      refresh(true);
      return;
    }
    if (h.startsWith("#/i/")) return renderIssue(parseInt(h.slice(4), 10));
    if (tab === "all") return renderAll();
    if (tab === "todo") return renderTodo();
    return renderHome();
  }

  window.addEventListener("hashchange", () => {
    render();
    window.scrollTo(0, 0);
  });
  $("#reload").onclick = () => refresh(true);
  $("#back").onclick = (e) => {
    if (history.length > 1) {
      e.preventDefault();
      history.back();
    }
  };
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") refresh();
  });

  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.register("sw.js").catch(() => {});
    // 通知を押したとき、開いているアプリをその画面に移して最新を読む
    navigator.serviceWorker.addEventListener("message", (e) => {
      if (e.data && e.data.type === "open") {
        location.hash = e.data.hash || "#/";
        refresh(true);
      }
    });
  }
  applyTheme();
  render();
  // 地丹くんの絵は IndexedDB から非同期に読むので、読めたらホーム・設定を描き直す
  Chara.load().then(() => {
    if (Object.values(Chara.urls).some(Boolean) && KAIZOU() && document.querySelector("#navi.kz, .faces")) render();
  }, () => {});
  renderUsage();
  refresh(true);
})();
