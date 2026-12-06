// 添付ファイル: to-do リポジトリ（非公開）の attachments ブランチの attachments/<イシュー番号>/<日時>-<ファイル名> に置く。
// Contents API で1ファイル1コミット。ブランチがなければ、中身が README だけの別系統のブランチとして作る。
// 読むのは Air の todo-run（gh api で ~/.cache/todo-attachments/<番号>/ に落とす）。
window.Attach = (() => {
  const REF = "attachments";
  const MAX = 25 * 1024 * 1024; // 1ファイルの上限
  let branchOk = false;

  const size = (b) => (b >= 1048576 ? `${(b / 1048576).toFixed(1).replace(/\.0$/, "")}MB` : `${Math.max(1, Math.round(b / 1024))}KB`);
  const pad = (x) => String(x).padStart(2, "0");
  const stamp = (d = new Date()) =>
    `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;

  // パスに使えない文字を _ にする。iPhone の名前（濁点が分かれていることがある）は NFC にそろえる
  function safeName(name) {
    let s = (name || "").normalize("NFC").replace(/[\/\\:*?"<>|#%\u0000-\u001f]/g, "_").replace(/^[.\s]+|\s+$/g, "");
    if (!s) s = "file";
    if (s.length > 100) {
      const m = s.match(/(\.[^.]{1,10})$/);
      const ext = m ? m[1] : "";
      s = s.slice(0, 100 - ext.length) + ext;
    }
    return s;
  }
  const withSuffix = (name, i) => {
    const m = name.match(/^(.*?)(\.[^.]+)?$/);
    return `${m[1]}-${i}${m[2] || ""}`;
  };
  const encPath = (p) => p.split("/").map(encodeURIComponent).join("/");

  function toBase64(file) {
    return new Promise((res, rej) => {
      const r = new FileReader();
      r.onload = () => res(String(r.result).replace(/^data:[^,]*,/, ""));
      r.onerror = () => rej(new Error(`${file.name} を読み込めませんでした`));
      r.readAsDataURL(file);
    });
  }

  async function ensureBranch(api, repo) {
    if (branchOk) return;
    try {
      await api(`/repos/${repo}/git/ref/heads/${REF}`);
      branchOk = true;
      return;
    } catch (e) {
      if (e.status !== 404) throw e;
    }
    const tree = await api(`/repos/${repo}/git/trees`, {
      method: "POST",
      body: JSON.stringify({ tree: [{ path: "README.md", mode: "100644", type: "blob", content: "# 添付ファイル置き場\n\nTo Do アプリ（todo-app）から添付したファイル。`attachments/<イシュー番号>/<日時>-<ファイル名>`\n" }] }),
    });
    const commit = await api(`/repos/${repo}/git/commits`, { method: "POST", body: JSON.stringify({ message: "添付ファイル置き場を作る", tree: tree.sha, parents: [] }) });
    try {
      await api(`/repos/${repo}/git/refs`, { method: "POST", body: JSON.stringify({ ref: `refs/heads/${REF}`, sha: commit.sha }) });
    } catch (e) {
      if (e.status !== 422) throw e; // 同時に作られた
    }
    branchOk = true;
  }

  // 大きすぎるものを除いて返す。除いたものは rejected に
  function check(files) {
    const ok = [], rejected = [];
    for (const f of files) (f.size > MAX ? rejected : ok).push(f);
    return { ok, rejected };
  }

  // files を順に置く。済んだものは f._att に結果を覚えるので、途中で失敗してやり直しても二重に置かない。
  // onProgress(i, total, file) で進み具合を知らせる。返り値は [{ name, path, url, size }]
  async function upload(api, repo, n, files, onProgress = () => {}) {
    await ensureBranch(api, repo);
    const t = stamp();
    const used = new Set(files.filter((f) => f._att).map((f) => f._att.path));
    const out = [];
    for (let i = 0; i < files.length; i++) {
      const f = files[i];
      onProgress(i, files.length, f);
      if (f._att) {
        out.push(f._att);
        continue;
      }
      if (f.size > MAX) throw new Error(`${f.name} は ${size(f.size)} あります（1ファイル ${size(MAX)} まで）`);
      const content = await toBase64(f);
      const base = `${t}-${safeName(f.name)}`;
      let name = base;
      for (let k = 2; used.has(`attachments/${n}/${name}`); k++) name = withSuffix(base, k);
      let res = null;
      for (let tries = 0; tries < 5 && !res; tries++) {
        const path = `attachments/${n}/${name}`;
        try {
          const j = await api(`/repos/${repo}/contents/${encPath(path)}`, {
            method: "PUT",
            body: JSON.stringify({ message: `#${n} に ${f.name} を添付`, branch: REF, content }),
          });
          res = { name: f.name.normalize("NFC"), path, url: j.content.html_url, size: f.size };
        } catch (e) {
          if (e.status === 422) name = withSuffix(base, tries + 2); // 同じ名前がもうある
          else if (e.status !== 409) throw e; // 409 は同時にコミットされた → やり直す
        }
      }
      if (!res) throw new Error(`${f.name} を置けませんでした`);
      used.add(res.path);
      f._att = res;
      out.push(res);
    }
    onProgress(files.length, files.length, null);
    return out;
  }

  // コメント・本文に足す 📎 の段落
  const markdown = (list) => (list.length ? `📎 添付\n${list.map((a) => `- [${a.name.replace(/[\[\]]/g, "")}](${a.url})（${size(a.size)}）`).join("\n")}` : "");

  return { MAX, size, check, upload, markdown, safeName };
})();
