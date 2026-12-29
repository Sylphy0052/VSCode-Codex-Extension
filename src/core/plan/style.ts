/** 計画のHTMLの見た目。画面の見本（docs/design/rewrite-front-mock.html）の配色に合わせる。 */
export const PLAN_CSS = `
:root{color-scheme:dark;--bg:#1f1f1f;--surface:#262626;--text:#e4e4e4;--muted:#a8a8a8;--border:#3a3a3a;--accent:#4daafc;--accent-soft:#1d3347;--warn:#f0c060;--warn-soft:#3b2f14}
:root[data-theme=light]{color-scheme:light;--bg:#fff;--surface:#f4f4f4;--text:#1f1f1f;--muted:#5a5a5a;--border:#d8d8d8;--accent:#005fb8;--accent-soft:#e3f0fb;--warn:#7a4f00;--warn-soft:#fcf0d3}
@media print{:root{color-scheme:light;--bg:#fff;--surface:#f4f4f4;--text:#1f1f1f;--muted:#5a5a5a;--border:#d8d8d8;--accent:#005fb8;--accent-soft:#e3f0fb;--warn:#7a4f00;--warn-soft:#fcf0d3}}
*{box-sizing:border-box}
body{margin:0 auto;max-width:60em;padding:32px;background:var(--bg);color:var(--text);font:16px/1.8 system-ui,"Segoe UI","Hiragino Sans","Noto Sans JP","Yu Gothic UI",sans-serif;overflow-wrap:anywhere}
h1{margin:0;font-size:1.5rem;line-height:1.4}
h2{margin:0 0 8px;font-size:1.1rem}
h2 small{font-weight:400;color:var(--muted);font-size:.8rem}
h3,h4,h5,h6{margin:16px 0 4px;font-size:1rem}
p,ul,ol,pre,table{margin:0 0 12px}
.eyebrow{margin:0;color:var(--accent);font-weight:700;font-size:.875rem}
.meta,.legend,.none{color:var(--muted);font-size:.875rem}
section{padding:20px 0;border-top:1px solid var(--border)}
.s-conclusion{font-size:1.1rem}
.s-questions{border:1px solid var(--warn);border-radius:4px;background:var(--warn-soft);padding:16px 20px;margin-top:8px}
.s-questions h2{color:var(--warn)}
.chg{box-shadow:-3px 0 0 var(--accent);background:var(--accent-soft)}
code,pre{font-family:ui-monospace,"Cascadia Code",Consolas,monospace;font-size:.9em}
code{background:var(--surface);padding:1px 4px;border-radius:3px}
pre{background:var(--surface);border:1px solid var(--border);border-radius:4px;padding:12px;overflow-x:auto}
pre code{background:none;padding:0}
table{border-collapse:collapse;display:block;overflow-x:auto}
th,td{border:1px solid var(--border);padding:4px 10px;text-align:left}
blockquote{margin:0 0 12px;padding-left:12px;border-left:3px solid var(--border);color:var(--muted)}
.link{text-decoration:underline}
.url,.image{color:var(--muted);font-size:.875em}
.removed{margin-top:20px;border:1px solid var(--border);border-radius:4px;padding:8px 16px;color:var(--muted)}
`.trim();
