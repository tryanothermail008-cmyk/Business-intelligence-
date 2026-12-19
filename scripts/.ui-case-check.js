const { JSDOM } = require("jsdom");
const fs = require("fs");
(async () => {
  const html = fs.readFileSync("public/index.html", "utf8")
    .replace(/<script type="module">[\s\S]*?<\/script>/g, "")
    .replace(/<script src="\/cases.js" defer><\/script>/, "");
  const dom = new JSDOM(html, { url: "http://localhost:4100/#/cases", runScripts: "dangerously", pretendToBeVisual: true });
  const w = dom.window;
  w.fetch = (url, o = {}) => fetch(new URL(url, "http://localhost:4100"), { method: o.method || "GET",
    headers: Object.assign({ "content-type": "application/json", origin: "http://localhost:4100",
      cookie: w.document.cookie }, o.headers || {}), body: o.body });
  w.print = () => {};
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  // login and plant the session cookie into jsdom
  const r = await fetch("http://localhost:4100/api/auth/login", { method: "POST",
    headers: { "content-type": "application/json", origin: "http://localhost:4100" },
    body: JSON.stringify({ email: "admin@aurora-demo.com", password: "ChangeMe!2026" }) });
  const set = (r.headers.getSetCookie ? r.headers.getSetCookie() : [r.headers.get("set-cookie")]).filter(Boolean);
  for (const s of set) w.document.cookie = s.split(";")[0];
  w.eval(fs.readFileSync("public/app.js", "utf8"));
  w.eval(fs.readFileSync("public/cases.js", "utf8"));
  const fails = [];
  const ok = (n, c, e) => { if (!c) fails.push(n + " :: " + String(e === undefined ? "" : e).slice(0, 160)); };

  await sleep(900);
  ok("empty state on waiting", /waiting on you|Nothing is waiting/i.test(w.document.querySelector("#view").textContent));
  w.location.hash = "#/cases?tab=all"; await sleep(900);
  ok("cards on All", w.document.querySelectorAll(".case-card").length === 3, w.document.querySelectorAll(".case-card").length);

  w.location.hash = "#/cases/1"; await sleep(1000);
  const strip = [...w.document.querySelectorAll(".tab-strip button")].map(b => b.dataset.goto);
  ok("admin sees 9 tabs", strip.length === 9, strip.join(","));
  ok("stage bar", !!w.document.querySelector(".stage-bar"));
  ok("overview kpis", w.document.querySelectorAll(".kpi").length >= 3, w.document.querySelectorAll(".kpi").length);
  ok("top flags", /Top flags/.test(w.document.body.textContent));

  w.location.hash = "#/cases/1/findings"; await sleep(900);
  ok("findings rows>=5", w.document.querySelectorAll("table.data tbody tr").length >= 5, w.document.querySelectorAll("table.data tbody tr").length);

  w.location.hash = "#/cases/1/ledger"; await sleep(900);
  ok("ledger content", /Expected value/.test(w.document.body.textContent) && /Received/.test(w.document.body.textContent));

  w.location.hash = "#/cases/1/analysis"; await sleep(1100);
  ok("analysis kpis>=5", w.document.querySelectorAll(".kpi").length >= 5, w.document.querySelectorAll(".kpi").length);
  ok("what-if", /What-if runs/.test(w.document.body.textContent) && /never paid/.test(w.document.body.textContent));

  w.location.hash = "#/cases/1/actions"; await sleep(900);
  ok("actions list", /Actions/.test(w.document.body.textContent) && /Waiting for approval|Approved|In progress/.test(w.document.body.textContent));

  w.location.hash = "#/cases/1/activity"; await sleep(900);
  ok("history+composer", !!w.document.querySelector("#cm-go") && w.document.querySelectorAll("[data-handoff]").length === 4);

  w.location.hash = "#/cases/1/team"; await sleep(900);
  ok("team+matrix", w.document.querySelectorAll("table.data tbody tr").length >= 4 && /Who can see and do what/.test(w.document.body.textContent));

  w.location.hash = "#/cases/1/report"; await sleep(900);
  ok("report", /Case report/.test(w.document.body.textContent) && /Exported by/.test(w.document.body.textContent));

  w.location.hash = "#/admin/matrix"; await sleep(900);
  ok("matrix editor 36", w.document.querySelectorAll("select[data-tab]").length === 36, w.document.querySelectorAll("select[data-tab]").length);

  console.log(fails.length ? "FAILURES:\n" + fails.join("\n") : "ALL CASE UI DOM CHECKS PASSED");
  process.exit(fails.length ? 1 : 0);
})().catch(e => { console.error("ERR", e); process.exit(1); });
