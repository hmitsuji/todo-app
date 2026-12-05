// イシュー・コメントの Markdown を、安全な HTML にする小さな変換器。
// 中身はメールなど外から来た文章を含むので、まず全部エスケープしてから、決まった書式だけをタグに戻す。
// 生の HTML は <details><summary> だけ通す（todo-run が下書きの本文を折りたたむのに使う）。
(function () {
  const ESC = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ESC[c]);

  function shortUrl(u) {
    const raw = u.replace(/&amp;/g, "&");
    try {
      const x = new URL(raw);
      if (x.hostname === "mail.google.com") return "Gmail で開く";
      if (x.hostname === "github.com") return x.pathname.replace(/^\//, "");
      const s = x.hostname + x.pathname;
      return esc(s.length > 40 ? s.slice(0, 38) + "…" : s);
    } catch (_) {
      return u;
    }
  }

  function inline(s) {
    // s はエスケープ済み
    const codes = [];
    s = s.replace(/`([^`]+)`/g, (_, c) => {
      codes.push(c);
      return `\u0000${codes.length - 1}\u0000`;
    });
    const links = [];
    const keep = (html) => {
      links.push(html);
      return `\u0002${links.length - 1}\u0002`;
    };
    s = s.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, (_, t, u) => keep(`<a href="${u}" target="_blank" rel="noopener">${t}</a>`));
    s = s.replace(/https?:\/\/[^\s<>）)」』、。]+/g, (u) => keep(`<a href="${u}" target="_blank" rel="noopener">${shortUrl(u)}</a>`));
    s = s.replace(/\*\*([^*]+?)\*\*/g, "<strong>$1</strong>");
    s = s.replace(/~~([^~]+?)~~/g, "<del>$1</del>");
    // 「makimaki-ops の #14」のような別リポジトリの番号はリンクにしない
    s = s.replace(/(^|[\s(（、:：])(?<![\w-]\s?(?:の\s?)?)#(\d+)\b/g, '$1<a href="#/i/$2">#$2</a>');
    s = s.replace(/\u0002(\d+)\u0002/g, (_, i) => links[i]);
    s = s.replace(/\u0000(\d+)\u0000/g, (_, i) => `<code>${codes[i]}</code>`);
    return s;
  }

  function md(src) {
    src = String(src || "")
      .replace(/\r/g, "")
      .replace(/<!--[\s\S]*?-->/g, "")
      .replace(/<details>\s*<summary>([\s\S]*?)<\/summary>/g, (_, t) => `\n\u0001DS${t.replace(/\n/g, " ").trim()}\u0001\n`)
      .replace(/<\/details>/g, "\n\u0001DE\u0001\n");
    const out = [];
    let para = [];
    let table = null;
    let fence = null;
    const flush = () => {
      if (para.length) out.push(`<p>${para.join("<br>")}</p>`);
      para = [];
      if (table) {
        out.push("<div class=tbl><table>" + table.map((r, i) =>
          "<tr>" + r.map((c) => (i ? `<td>${inline(esc(c))}</td>` : `<th>${inline(esc(c))}</th>`)).join("") + "</tr>").join("") + "</table></div>");
        table = null;
      }
    };
    for (const line of src.split("\n")) {
      if (fence !== null) {
        if (/^\s*```/.test(line)) {
          out.push(`<pre>${esc(fence.join("\n"))}</pre>`);
          fence = null;
        } else fence.push(line);
        continue;
      }
      if (/^\s*```/.test(line)) {
        flush();
        fence = [];
        continue;
      }
      let m;
      if ((m = line.match(/^\u0001DS(.*)\u0001$/))) {
        flush();
        out.push(`<details><summary>${inline(esc(m[1]))}</summary>`);
        continue;
      }
      if (line === "\u0001DE\u0001") {
        flush();
        out.push("</details>");
        continue;
      }
      if (/^\s*\|.*\|\s*$/.test(line)) {
        if (para.length) flush();
        const cells = line.trim().replace(/^\||\|$/g, "").split("|").map((c) => c.trim());
        if (cells.every((c) => /^:?-{2,}:?$/.test(c))) continue;
        (table = table || []).push(cells);
        continue;
      }
      if (table) flush();
      if (!line.trim()) {
        flush();
        continue;
      }
      if ((m = line.match(/^(#{1,6})\s+(.*)/))) {
        flush();
        const h = Math.min(6, m[1].length + 2);
        out.push(`<h${h}>${inline(esc(m[2]))}</h${h}>`);
        continue;
      }
      if ((m = line.match(/^(\s*)([-*+]|\d+[.)])\s+(.*)/))) {
        flush();
        const depth = Math.min(4, Math.floor(m[1].replace(/\t/g, "  ").length / 2));
        const mark = /\d/.test(m[2]) ? esc(m[2]) : "•";
        let text = m[3];
        let box = "";
        const cb = text.match(/^\[( |x)\]\s+(.*)/i);
        if (cb) {
          box = cb[1] === " " ? "☐ " : "☑ ";
          text = cb[2];
        }
        out.push(`<div class="li" style="--d:${depth}"><span class=mk>${box ? "" : mark}</span><span>${box}${inline(esc(text))}</span></div>`);
        continue;
      }
      if ((m = line.match(/^>\s?(.*)/))) {
        flush();
        out.push(`<blockquote>${inline(esc(m[1]))}</blockquote>`);
        continue;
      }
      para.push(inline(esc(line)));
    }
    if (fence !== null) out.push(`<pre>${esc(fence.join("\n"))}</pre>`);
    flush();
    // 開いたままの <details> を閉じる
    const open = out.filter((x) => x.startsWith("<details>")).length - out.filter((x) => x === "</details>").length;
    for (let i = 0; i < open; i++) out.push("</details>");
    return out.join("\n");
  }

  window.md = md;
  window.esc = esc;
})();
