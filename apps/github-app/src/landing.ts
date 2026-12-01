import { createHash } from 'node:crypto';

/**
 * The page served at `GET /` (codewarden.jagratarora.com): what codewarden is, how a review works,
 * the measured results, how to use it and where to read more. Fixed text only: nothing from the
 * request, the configuration or the environment is ever written into it. No scripts, no external
 * files and no `style` attributes; the Content-Security-Policy below allows exactly this
 * stylesheet (by hash) and data: images.
 */

const REPO = 'https://github.com/JagratArora1/codewarden';
const BLOB = `${REPO}/blob/main`;
const BLOG = 'https://www.jagratarora.com/blog/codewarden-ai-security-reviewer';

const STYLE = `
:root{color-scheme:dark;--bg:#05060a;--ink:#f4f5fb;--muted:#a3a8bd;--faint:#6d7290;--line:rgba(255,255,255,.09);--glass:rgba(17,19,30,.62);--glass2:rgba(255,255,255,.035);--v:#8b5cf6;--c:#22d3ee;--g:#34d399;--p:#f472b6;--a:#fbbf24;--grad:linear-gradient(100deg,#a78bfa 0%,#22d3ee 50%,#34d399 100%)}
*{box-sizing:border-box}
html{scroll-behavior:smooth;-webkit-text-size-adjust:100%}
body{margin:0;background:var(--bg);color:var(--ink);font:16px/1.65 Inter,ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,Helvetica,Arial,sans-serif;overflow-x:hidden}
body::before{content:"";position:fixed;inset:0;z-index:-2;background:radial-gradient(60rem 40rem at 12% -10%,rgba(139,92,246,.36),transparent 60%),radial-gradient(50rem 36rem at 95% 5%,rgba(34,211,238,.18),transparent 60%),radial-gradient(46rem 40rem at 60% 110%,rgba(52,211,153,.14),transparent 60%)}
body::after{content:"";position:fixed;inset:0;z-index:-1;background-image:linear-gradient(rgba(255,255,255,.035) 1px,transparent 1px),linear-gradient(90deg,rgba(255,255,255,.035) 1px,transparent 1px);background-size:56px 56px;mask-image:radial-gradient(ellipse at 50% 0%,#000 30%,transparent 75%);-webkit-mask-image:radial-gradient(ellipse at 50% 0%,#000 30%,transparent 75%)}
a{color:#c4b5fd;text-decoration:none}
a:hover{color:#ffffff}
a:focus-visible{outline:2px solid var(--c);outline-offset:3px;border-radius:8px}
code,pre{font-family:"JetBrains Mono",ui-monospace,SFMono-Regular,Consolas,Menlo,monospace}
code{font-size:.88em;background:rgba(139,92,246,.14);border:1px solid rgba(139,92,246,.25);padding:.08em .4em;border-radius:6px;color:#ddd6fe}
.wrap{max-width:1120px;margin:0 auto;padding:0 22px}
.hero>*,.bento>*,.steps>*,.stats>*,.cards3>*,.links>*,.term .body>*{min-width:0}
h1,h2,.lead,.sub{overflow-wrap:anywhere}
.grad{background:var(--grad);-webkit-background-clip:text;background-clip:text;color:transparent}
.nav{position:sticky;top:0;z-index:10;backdrop-filter:blur(14px);-webkit-backdrop-filter:blur(14px);background:rgba(5,6,10,.6);border-bottom:1px solid var(--line)}
.nav .wrap{display:flex;align-items:center;justify-content:space-between;gap:18px;height:64px}
.brand{display:flex;align-items:center;gap:10px;color:var(--ink);font-weight:750;font-size:18px;letter-spacing:-.01em}
.brand svg{filter:drop-shadow(0 0 12px rgba(52,211,153,.45))}
.nav nav{display:flex;align-items:center;gap:26px;font-size:14px}
.nav nav a{color:var(--muted)}
.nav nav a:hover{color:var(--ink)}
.chip-btn{border:1px solid var(--line);background:var(--glass2);padding:7px 14px;border-radius:999px;color:var(--ink)!important}
.hero{display:grid;grid-template-columns:1.2fr .8fr;gap:44px;align-items:center;padding:88px 0 64px}
.badge{display:inline-flex;align-items:center;gap:8px;padding:6px 12px 6px 8px;border-radius:999px;border:1px solid var(--line);background:var(--glass2);font-size:13px;color:var(--muted)}
.badge i{width:8px;height:8px;border-radius:50%;background:var(--g);box-shadow:0 0 0 4px rgba(52,211,153,.18)}
h1{font-size:clamp(36px,4.4vw,56px);line-height:1.04;letter-spacing:-.035em;margin:20px 0 18px;font-weight:800}
.lead{font-size:clamp(17px,1.9vw,19px);color:var(--muted);margin:0;max-width:600px}
.cta{display:flex;flex-wrap:wrap;gap:12px;margin-top:30px}
.btn{display:inline-flex;align-items:center;gap:9px;padding:12px 20px;border-radius:12px;font-weight:650;font-size:15px;color:var(--ink);border:1px solid var(--line);background:var(--glass2);transition:transform .15s ease,border-color .15s ease,box-shadow .15s ease}
.btn:hover{transform:translateY(-1px);border-color:rgba(255,255,255,.22);color:var(--ink)}
.btn.primary{border:0;color:#07080d;background:var(--grad);box-shadow:0 10px 30px -10px rgba(34,211,238,.55)}
.btn.primary:hover{color:#07080d;box-shadow:0 14px 36px -10px rgba(34,211,238,.7)}
.trust{display:flex;flex-wrap:wrap;gap:8px 18px;margin-top:26px;font-size:13.5px;color:var(--faint)}
.trust b{color:var(--ink);font-weight:650}
.window{position:relative;border-radius:18px;padding:1px;background:linear-gradient(140deg,rgba(167,139,250,.6),rgba(34,211,238,.25) 40%,rgba(255,255,255,.06) 70%,rgba(52,211,153,.45))}
.window::before{content:"";position:absolute;inset:-30px;z-index:-1;background:radial-gradient(closest-side,rgba(139,92,246,.35),transparent);filter:blur(20px)}
.win{border-radius:17px;background:rgba(12,13,22,.92);overflow:hidden}
.bar{display:flex;align-items:center;gap:7px;padding:12px 14px;border-bottom:1px solid var(--line);font-size:12.5px;color:var(--faint)}
.bar i{width:11px;height:11px;border-radius:50%;background:#2a2d3d}
.bar i:nth-child(1){background:#ff5f57}.bar i:nth-child(2){background:#febc2e}.bar i:nth-child(3){background:#28c840}
.bar span{margin-left:8px}
.comment{padding:16px 18px 18px}
.who{display:flex;align-items:center;gap:10px;font-size:13.5px;color:var(--muted)}
.ava{width:26px;height:26px;border-radius:8px;display:grid;place-items:center;background:var(--grad);color:#07080d}
.sev{margin-left:auto;font-size:12px;font-weight:700;padding:3px 9px;border-radius:999px;background:rgba(244,114,182,.15);color:#f9a8d4;border:1px solid rgba(244,114,182,.35)}
.ctitle{font-weight:700;margin:12px 0 10px;font-size:15.5px}
.code{font:13px/1.7 "JetBrains Mono",ui-monospace,Consolas,monospace;background:rgba(255,255,255,.03);border:1px solid var(--line);border-radius:10px;padding:8px 0;overflow-x:auto}
.code div{padding:0 14px;white-space:pre;color:#c9cbe0}
.code .n{display:inline-block;width:28px;color:#555a75}
.code .hl{background:linear-gradient(90deg,rgba(244,114,182,.18),rgba(244,114,182,.04));box-shadow:inset 2px 0 #f472b6}
.k{color:#c4b5fd}.s{color:#86efac}
.verdict{display:grid;grid-template-columns:auto 1fr;gap:6px 12px;margin-top:12px;font-size:13.5px}
.verdict dt{color:var(--faint)}
.verdict dd{margin:0;color:var(--ink)}
.tag{display:inline-block;padding:1px 8px;border-radius:6px;background:rgba(52,211,153,.14);color:#6ee7b7;font-size:12.5px;font-weight:650}
.caption{text-align:center;color:var(--faint);font-size:12.5px;margin-top:10px}
.tools{display:flex;flex-wrap:wrap;justify-content:center;gap:10px;padding:8px 0 70px}
.tools span{font-size:13px;color:var(--muted);border:1px solid var(--line);background:var(--glass2);padding:6px 13px;border-radius:999px}
section{padding:84px 0;position:relative}
.eyebrow{font-size:13px;font-weight:700;letter-spacing:.14em;text-transform:uppercase;color:#67e8f9;margin:0 0 10px}
h2{font-size:clamp(28px,3.6vw,42px);letter-spacing:-.03em;line-height:1.1;margin:0 0 14px;font-weight:800}
.sub{color:var(--muted);max-width:680px;margin:0 0 40px;font-size:17px}
.bento{display:grid;grid-template-columns:repeat(6,1fr);gap:16px}
.tile{grid-column:span 2;border-radius:18px;padding:24px;background:var(--glass);border:1px solid var(--line);backdrop-filter:blur(10px);-webkit-backdrop-filter:blur(10px);transition:border-color .2s ease,transform .2s ease}
.tile:hover{border-color:rgba(167,139,250,.45);transform:translateY(-2px)}
.tile.wide{grid-column:span 3}
.tile h3{margin:14px 0 8px;font-size:18px;letter-spacing:-.01em}
.tile p{margin:0;color:var(--muted);font-size:15px}
.ico{width:42px;height:42px;border-radius:12px;display:grid;place-items:center;border:1px solid var(--line)}
.ico.v{background:rgba(139,92,246,.16);color:#c4b5fd}.ico.c{background:rgba(34,211,238,.14);color:#67e8f9}.ico.g{background:rgba(52,211,153,.14);color:#6ee7b7}.ico.p{background:rgba(244,114,182,.14);color:#f9a8d4}.ico.a{background:rgba(251,191,36,.14);color:#fcd34d}
.steps{list-style:none;margin:0;padding:0;display:grid;grid-template-columns:repeat(3,1fr);gap:16px;counter-reset:s}
.steps li{counter-increment:s;position:relative;border-radius:18px;padding:22px 22px 22px;background:var(--glass);border:1px solid var(--line)}
.steps li::before{content:counter(s,decimal-leading-zero);display:block;font:800 30px/1 Inter,system-ui,sans-serif;letter-spacing:-.03em;background:var(--grad);-webkit-background-clip:text;background-clip:text;color:transparent;margin-bottom:12px}
.steps b{display:block;font-size:16.5px;margin-bottom:6px}
.steps span{color:var(--muted);font-size:14.5px}
.stats{display:grid;grid-template-columns:repeat(4,1fr);gap:16px}
.stat{border-radius:18px;padding:24px;background:var(--glass);border:1px solid var(--line)}
.stat .v{font-size:clamp(30px,3.6vw,42px);font-weight:800;letter-spacing:-.03em;line-height:1.1}
.stat .k{color:var(--muted);font-size:14px;margin-top:8px}
.fine{color:var(--faint);font-size:14.5px;margin:22px 0 0;max-width:860px}
.cards3{display:grid;grid-template-columns:repeat(3,1fr);gap:16px}
.term{border-radius:18px;background:var(--glass);border:1px solid var(--line);display:flex;flex-direction:column;overflow:hidden}
.term .body{padding:22px;display:flex;flex-direction:column;gap:12px;flex:1}
.term h3{margin:0;font-size:18px}
.term p{margin:0;color:var(--muted);font-size:14.5px}
.term pre{margin:0;background:rgba(0,0,0,.35);border:1px solid var(--line);border-radius:12px;padding:12px 14px;font-size:12.5px;line-height:1.65;color:#d6d8ea;overflow-x:auto}
.term pre .p{color:#6ee7b7;user-select:none}
.byok{margin-top:22px;border-radius:18px;padding:1px;background:linear-gradient(120deg,rgba(251,191,36,.7),rgba(244,114,182,.45),rgba(139,92,246,.5))}
.byok div{border-radius:17px;background:rgba(14,12,20,.94);padding:20px 22px;color:var(--muted);font-size:15px}
.byok b{color:#fcd34d}
.links{display:grid;grid-template-columns:repeat(3,1fr);gap:14px}
.links a{display:flex;flex-direction:column;gap:4px;border-radius:16px;padding:18px 20px;background:var(--glass);border:1px solid var(--line);color:var(--ink);font-weight:650;transition:border-color .2s ease,transform .2s ease}
.links a span{color:var(--muted);font-weight:400;font-size:14px}
.links a:hover{border-color:rgba(34,211,238,.5);transform:translateY(-2px);color:var(--ink)}
.links a em{font-style:normal;color:#67e8f9}
footer{border-top:1px solid var(--line);padding:34px 0 46px;color:var(--faint);font-size:14px}
footer .wrap{display:flex;flex-wrap:wrap;justify-content:space-between;gap:12px}
@keyframes drift{0%,100%{transform:translate(0,0)}50%{transform:translate(0,-8px)}}
@media (prefers-reduced-motion:no-preference){.window{animation:drift 7s ease-in-out infinite}}
@media (prefers-reduced-motion:reduce){*{transition:none!important;scroll-behavior:auto!important}}
@media (max-width:960px){.hero{grid-template-columns:1fr;padding-top:56px}.bento{grid-template-columns:1fr 1fr}.tile,.tile.wide{grid-column:span 1}.steps,.cards3{grid-template-columns:1fr 1fr}.stats{grid-template-columns:1fr 1fr}.links{grid-template-columns:1fr 1fr}}
@media (max-width:620px){.nav nav a:not(.chip-btn){display:none}.bento,.steps,.cards3,.links{grid-template-columns:1fr}section{padding:60px 0}}
`;

const icon = (path: string): string =>
  `<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">${path}</svg>`;

const SHIELD = `<svg width="28" height="28" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><defs><linearGradient id="cw" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#a78bfa"/><stop offset=".5" stop-color="#22d3ee"/><stop offset="1" stop-color="#34d399"/></linearGradient></defs><path d="M12 2 4 5v6c0 5 3.4 9.3 8 11 4.6-1.7 8-6 8-11V5l-8-3Z" fill="url(#cw)"/><path d="m8.5 12 2.4 2.4 4.6-4.8" fill="none" stroke="#05060a" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>`;

const FAVICON =
  "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24'%3E%3Cpath d='M12 2 4 5v6c0 5 3.4 9.3 8 11 4.6-1.7 8-6 8-11V5l-8-3Z' fill='%2322d3ee'/%3E%3Cpath d='m8.5 12 2.4 2.4 4.6-4.8' fill='none' stroke='%2305060a' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'/%3E%3C/svg%3E";

const I = {
  scan: icon('<circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/><path d="M8 11h6"/>'),
  brain: icon(
    '<path d="M12 3v18"/><path d="M8 7a3 3 0 1 1 4-2.8"/><path d="M16 7a3 3 0 1 0-4-2.8"/><path d="M6 12a3 3 0 0 0 6 0"/><path d="M18 12a3 3 0 0 1-6 0"/><path d="M8 17a3 3 0 0 0 4 2.8"/><path d="M16 17a3 3 0 0 1-4 2.8"/>',
  ),
  box: icon('<path d="m21 8-9-5-9 5 9 5 9-5Z"/><path d="M3 8v8l9 5 9-5V8"/><path d="M12 13v8"/>'),
  coin: icon(
    '<circle cx="12" cy="12" r="9"/><path d="M15 9.5c-.5-1-1.6-1.5-3-1.5-1.7 0-3 .8-3 2s1.3 1.7 3 2 3 .8 3 2-1.3 2-3 2c-1.4 0-2.5-.5-3-1.5"/><path d="M12 6v2M12 16v2"/>',
  ),
  chart: icon('<path d="M3 3v18h18"/><path d="m7 14 4-4 3 3 5-6"/>'),
  reply: icon('<path d="M9 14 4 9l5-5"/><path d="M4 9h11a5 5 0 0 1 5 5v6"/>'),
};

export const LANDING_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>codewarden: an AI security reviewer for pull requests</title>
<meta name="description" content="codewarden reviews pull requests for security issues: Semgrep, gitleaks and OSV-Scanner run in a Docker sandbox, a model triages every finding as validated output, and one review is posted per commit. Open source, MIT.">
<meta name="theme-color" content="#05060a">
<meta property="og:title" content="codewarden: an AI security reviewer for pull requests">
<meta property="og:description" content="Scanners in a sandbox, AI triage as validated output, measured on hand-labelled findings.">
<meta property="og:url" content="https://codewarden.jagratarora.com/">
<link rel="icon" href="${FAVICON}">
<style>${STYLE}</style>
</head>
<body>
<header class="nav"><div class="wrap">
  <a class="brand" href="/">${SHIELD}codewarden</a>
  <nav aria-label="Sections">
    <a href="#features">Features</a><a href="#how">How it works</a><a href="#results">Results</a><a href="#use">Use it</a>
    <a class="chip-btn" href="${REPO}">GitHub</a>
  </nav>
</div></header>

<main>
<div class="wrap">
  <div class="hero">
    <div>
      <span class="badge"><i></i>v0.1.0 · open source · reviewing pull requests live</span>
      <h1>Security review for every pull request, <span class="grad">triaged by AI.</span></h1>
      <p class="lead">codewarden runs Semgrep, gitleaks and OSV-Scanner in a locked-down Docker sandbox, asks a model whether each finding is real, how severe it is and how to fix it, and posts one clean review with inline comments. Also a command-line tool and an MCP server for AI coding assistants.</p>
      <div class="cta">
        <a class="btn primary" href="${REPO}">Get it on GitHub →</a>
        <a class="btn" href="${BLOB}/docs/INSTALL.md">Install guide</a>
        <a class="btn" href="${BLOG}">Read the write-up</a>
      </div>
      <div class="trust"><span><b>90.5%</b> F1 on 59 hand-labelled findings</span><span><b>1 min 22 s</b> for a measured hosted review</span><span><b>MIT</b> licensed</span></div>
    </div>
    <div>
      <div class="window"><div class="win">
        <div class="bar"><i></i><i></i><i></i><span>src/search.js · pull request review</span></div>
        <div class="comment">
          <div class="who"><span class="ava">${icon('<path d="m8.5 12 2.4 2.4 4.6-4.8"/>')}</span>codewarden-review <span class="sev">HIGH</span></div>
          <div class="ctitle">Request input reaches the text of a SQL query</div>
          <div class="code" role="img" aria-label="Example code: a SQL query built from a query-string value">
<div><span class="n">13</span><span class="k">router</span>.get(<span class="s">'/search'</span>, (req, res) =&gt; {</div>
<div class="hl"><span class="n">14</span>  db.query(<span class="s">"SELECT * FROM items WHERE name = '"</span> + req.query.q + <span class="s">"'"</span>)</div>
<div><span class="n">15</span>    .then((rows) =&gt; res.json(rows));</div>
          </div>
          <dl class="verdict">
            <dt>Verdict</dt><dd><span class="tag">true positive</span> · exploitable</dd>
            <dt>Fix</dt><dd>Pass <code>req.query.q</code> as a query parameter instead of concatenating it.</dd>
          </dl>
        </div>
      </div></div>
      <p class="caption">An example of the comment codewarden posts on a changed line.</p>
    </div>
  </div>
  <div class="tools" aria-label="Built with"><span>Semgrep</span><span>gitleaks</span><span>OSV-Scanner</span><span>Docker sandbox</span><span>Claude or OpenAI</span><span>GitHub Actions</span><span>TypeScript</span><span>MCP</span></div>
</div>

<section id="features" aria-labelledby="f-h"><div class="wrap">
  <p class="eyebrow">Features</p>
  <h2 id="f-h">Scanners find candidates. <span class="grad">codewarden decides what matters.</span></h2>
  <p class="sub">And it measures how often it is right, what it costs and how fast it is.</p>
  <div class="bento">
    <div class="tile wide"><div class="ico c">${I.scan}</div><h3>Three scanners, one finding model</h3><p>Semgrep for code (with 27 codewarden rules for JavaScript and TypeScript), gitleaks for secrets and OSV-Scanner for vulnerable dependencies, merged into one model and filtered to the lines the pull request changed.</p></div>
    <div class="tile wide"><div class="ico v">${I.brain}</div><h3>AI triage you can check</h3><p>A verdict, severity, exploitability, an explanation and a minimal fix for every finding, validated against a schema. Claude by default, OpenAI as an option. Secrets and scanner-critical findings can never be dismissed.</p></div>
    <div class="tile"><div class="ico g">${I.box}</div><h3>Built for hostile code</h3><p>No network, read-only files, a non-root user and CPU, memory and time limits. The model gets no tools.</p></div>
    <div class="tile"><div class="ico a">${I.coin}</div><h3>Spending under control</h3><p>Per-PR, per-day and lifetime budgets. Pull requests from forks are scanned without triage.</p></div>
    <div class="tile"><div class="ico p">${I.reply}</div><h3>Learns from replies</h3><p>Reply <code>/codewarden fp</code> or <code>tp</code> to a finding, and the feedback becomes candidate evaluation cases for a person to label.</p></div>
  </div>
</div></section>

<section id="how" aria-labelledby="h-h"><div class="wrap">
  <p class="eyebrow">How it works</p>
  <h2 id="h-h">From pull request to review, <span class="grad">without a server to run</span></h2>
  <p class="sub">This page is served by codewarden's webhook receiver on Vercel. Each review then runs as one GitHub Actions job; a measured hosted review took 1 min 22 s end to end.</p>
  <ol class="steps">
    <li><b>Webhook verified</b><span>GitHub sends the pull request event; the signature is checked on the raw body and the delivery is de-duplicated.</span></li>
    <li><b>Checked out safely</b><span>No git hooks, no symlinks followed, and the scanned code is never built or run.</span></li>
    <li><b>Scanned in a sandbox</b><span>The three scanners run in a locked-down Docker container with no network access.</span></li>
    <li><b>Narrowed and redacted</b><span>Only findings on changed lines are kept, and every detected secret is masked.</span></li>
    <li><b>Triaged by a model</b><span>Each verdict is validated before use; without an API key, findings are marked unreviewed.</span></li>
    <li><b>One review posted</b><span>Inline comments on the changed lines plus a check run, never repeated on retries.</span></li>
  </ol>
</div></section>

<section id="results" aria-labelledby="r-h"><div class="wrap">
  <p class="eyebrow">Measured, not claimed</p>
  <h2 id="r-h">Results on hand-labelled findings</h2>
  <p class="sub">Held-out test split of 59 findings labelled by a person, from 182 labels on OWASP Juice Shop, OWASP NodeGoat and hand-made diffs. 2026-11-28, model <code>gpt-6-luna</code>.</p>
  <div class="stats">
    <div class="stat"><div class="v grad">90.5%</div><div class="k">F1 · precision 84.3%, recall 97.7%</div></div>
    <div class="stat"><div class="v grad">3 of 3</div><div class="k">prompt-injection pairs resisted (11 of 11 across all labels)</div></div>
    <div class="stat"><div class="v grad">$0.0007</div><div class="k">US dollars per finding triaged</div></div>
    <div class="stat"><div class="v grad">8.5 s</div><div class="k">median time per triage call</div></div>
  </div>
  <p class="fine">The verdicts were identical across three repeated runs and at low, medium and high effort. A larger model, <code>gpt-6.1-terra</code>, scored F1 88.2% at about eight times the cost; with 59 cases, small differences are within noise. On two real apps, 24 trial pull requests were reviewed: the 20 genuine changes got no findings, and each of the 4 planted issues was found where it was planted. <a href="${REPO}#results-2026-11-28">See every number and how it is computed →</a></p>
</div></section>

<section id="use" aria-labelledby="u-h"><div class="wrap">
  <p class="eyebrow">Use it</p>
  <h2 id="u-h">Three ways to run it</h2>
  <p class="sub">All from the same repository. You need Node.js 24 and the three scanners, or Docker.</p>
  <div class="cards3">
    <div class="term"><div class="bar"><i></i><i></i><i></i><span>GitHub App</span></div><div class="body">
      <h3>On your pull requests</h3>
      <p>Register your own GitHub App in one step and run the reviewer for your repositories.</p>
<pre><span class="p">$ </span>git clone ${REPO}.git
<span class="p">$ </span>cd codewarden &amp;&amp; npm ci
<span class="p">$ </span>npm run setup:app</pre>
      <p>Then follow part C of the <a href="${BLOB}/docs/INSTALL.md">install guide</a>.</p>
    </div></div>
    <div class="term"><div class="bar"><i></i><i></i><i></i><span>CLI</span></div><div class="body">
      <h3>From the command line</h3>
      <p>Scan a folder, or only the lines a diff changes, as text, JSON or SARIF.</p>
<pre><span class="p">$ </span>npm run dev:cli -- scan ./repo
<span class="p">$ </span>npm run dev:cli -- scan pr.diff \\
    --root ./repo --format sarif</pre>
      <p>Exit 0 is clean, 1 means a finding reached <code>--fail-on</code>, 2 is an error or an incomplete scan.</p>
    </div></div>
    <div class="term"><div class="bar"><i></i><i></i><i></i><span>MCP server</span></div><div class="body">
      <h3>In an AI coding assistant</h3>
      <p><code>scan_repo</code>, <code>scan_diff</code>, <code>explain_finding</code> and <code>list_findings</code> for Claude Code or Cursor, limited to folders you allow.</p>
<pre><span class="p">$ </span>npm run build
<span class="p"># </span>register packages/mcp-server/dist/bin.js</pre>
      <p>Setup for each client: <a href="${BLOB}/docs/MCP.md">docs/MCP.md</a>.</p>
    </div></div>
  </div>
  <div class="byok"><div><b>Bring your own API key.</b> codewarden ships with no model access. Set <code>ANTHROPIC_API_KEY</code>, or <code>OPENAI_API_KEY</code> with <code>CODEWARDEN_TRIAGE_PROVIDER=openai</code>; every call is billed to that key's account. Without a key it still scans and reports every finding as unreviewed. The App behind this site is private and reviews only the maintainer's repositories.</div></div>
</div></section>

<section id="links" aria-labelledby="l-h"><div class="wrap">
  <p class="eyebrow">Learn more</p>
  <h2 id="l-h">Links</h2>
  <div class="links">
    <a href="${REPO}">Source code <span>github.com/JagratArora1/codewarden</span></a>
    <a href="${BLOB}/docs/INSTALL.md">Install guide <span>The CLI, the MCP server and the GitHub App</span></a>
    <a href="${BLOG}">Write-up <span>How it was built and what the evaluation showed</span></a>
    <a href="${REPO}#readme">Demo video <span>A pull request reviewed end to end, in the README</span></a>
    <a href="${REPO}/releases/tag/v0.1.0">Release v0.1.0 <span>Release notes and changelog</span></a>
    <a href="${REPO}/tree/main/evals/results/published">Evaluation results <span>Every published run, with raw files</span></a>
    <a href="${BLOB}/docs/ARCHITECTURE.md">Architecture <span>Pipeline, threat model and decisions</span></a>
    <a href="${BLOB}/SECURITY.md">Security policy <span>Report a vulnerability privately</span></a>
    <a href="/healthz">Health check <span>Status of this webhook receiver</span></a>
  </div>
</div></section>
</main>

<footer><div class="wrap">
  <span>codewarden v0.1.0 · MIT licence · built by <a href="https://www.jagratarora.com/">Jagrat Arora</a></span>
  <span>This service only receives GitHub webhooks and collects nothing from visitors.</span>
</div></footer>
</body>
</html>
`;

/** The headers sent with the page: a CSP that allows only its own stylesheet, by hash. */
export const LANDING_HEADERS: Readonly<Record<string, string>> = {
  'Content-Security-Policy': [
    "default-src 'none'",
    `style-src 'sha256-${createHash('sha256').update(STYLE).digest('base64')}'`,
    'img-src data:',
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
  ].join('; '),
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'Cache-Control': 'public, max-age=3600',
};
