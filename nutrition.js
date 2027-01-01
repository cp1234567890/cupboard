/* =========================================================================
 * Food tracker
 *
 * Files in the repo:
 *   Nutrition.json          — targets, nutrition per 100 g for recipe
 *                             ingredients, saved foods (My foods), combos,
 *                             and how many slices each bake makes.
 *   FoodLog-YYYY-MM.json    — one file per month: what was eaten each day.
 *
 * Dinners come from the Dinners planner: today's planned dinner is shown and
 * counted as "planned", and the morning after it's logged for you unless you
 * tapped "Didn't have it". Packaged food comes from a barcode scan (Open Food
 * Facts), a search, or the label typed in by hand.
 * ========================================================================= */

const NU_PATH = "Nutrition.json";
const NU_KEYS = ["kcal", "protein", "carbs", "sugar", "fat", "sat", "fibre", "salt"];
const NU_LABEL = {kcal: "Calories", protein: "Protein", carbs: "Carbs", sugar: "Sugar",
  fat: "Fat", sat: "Saturates", fibre: "Fibre", salt: "Salt"};
const NU_LIMIT = {sugar: true, sat: true, salt: true};         // targets that are a maximum
const NU_MEALS = ["breakfast", "lunch", "dinner", "snacks"];
const NU_SHORT = {protein: "protein", carbs: "carbs", sugar: "sugar", fat: "fat", sat: "sat fat", fibre: "fibre", salt: "salt"};
const NU_SHOW_MAX = 3;
const NU_MEAL_LABEL = {breakfast: "Breakfast", lunch: "Lunch", dinner: "Dinner", snacks: "Snacks"};
const NU_SPOON = {ml: 1, l: 1000, tsp: 5, tbsp: 15, cups: 250};
const NU_PIECE_DEFAULT = {clove: 5, pinch: 0.4, handful: 30};
const NU_SERVE_LABELS = ["pack", "serving", "item", "bar", "bottle", "can", "slice", "portion", "pot", "bag"];
const NU_OFF = "https://world.openfoodfacts.org";
const NU_OFF_FIELDS = "code,product_name,product_name_en,generic_name,brands,quantity,product_quantity,product_quantity_unit,serving_size,serving_quantity,nutriments";

let nuData = {version: 1, targets: {}, ingredients: {}, foods: [], combos: [], bakes: {}, show: ["protein"]};
let nuSha = null;
let nuLogs = {};           // "2027-01" -> {days: {"2027-01-05": {entries: [], auto: "logged"|"skip"}}}
let nuLogSha = {};
let nuSaveTimers = {};
let nuLoaded = false;
let nuDate = null;         // the day being shown (ISO)
let nuScanReader = null;   // live ZXing reader while scanning

/* ---------------- Small helpers ---------------- */

function nuIso(d){ return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`; }
function nuFromIso(iso){ const [y, m, d] = iso.split("-").map(Number); return new Date(y, m - 1, d); }
function nuToday(){ return nuIso(new Date()); }
function nuAddDays(iso, n){ const d = nuFromIso(iso); d.setDate(d.getDate() + n); return nuIso(d); }
function nuMonday(iso){ const d = nuFromIso(iso); d.setDate(d.getDate() - ((d.getDay() + 6) % 7)); return nuIso(d); }
function nuMonthOf(iso){ return iso.slice(0, 7); }
function nuLogPath(month){ return `FoodLog-${month}.json`; }
function nuId(){ return Date.now().toString(36) + Math.random().toString(36).slice(2, 6); }
function nuZero(){ const o = {}; NU_KEYS.forEach(k => o[k] = 0); return o; }
function nuScale(n, f){ const o = {}; NU_KEYS.forEach(k => o[k] = (Number(n && n[k]) || 0) * f); return o; }
function nuAddTo(t, n, f = 1){ NU_KEYS.forEach(k => t[k] += (Number(n && n[k]) || 0) * f); return t; }
function nuNum(v){ const x = parseFloat(String(v ?? "").replace(",", ".")); return isFinite(x) ? x : null; }
function nuRound(v, k){
  if(k === "kcal") return Math.round(v);
  if(k === "salt") return Math.round(v * 100) / 100;
  return Math.round(v * 10) / 10;
}
function nuFmt(v, k){
  const r = nuRound(v, k);
  return k === "kcal" ? `${r.toLocaleString("en-GB")} kcal` : `${r} g`;
}
function nuEsc(s){ return typeof escapeHtml === "function" ? escapeHtml(s) : String(s ?? "").replace(/[&<>"']/g, c => ({"&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"}[c])); }
function nuPretty(iso){
  const d = nuFromIso(iso);
  const today = nuToday();
  const rel = iso === today ? "Today" : iso === nuAddDays(today, -1) ? "Yesterday" : iso === nuAddDays(today, 1) ? "Tomorrow" : null;
  const txt = d.toLocaleDateString("en-GB", {weekday: "short", day: "numeric", month: "short"});
  return rel ? `${rel} · ${txt}` : txt;
}
function nuCanon(name){ return typeof canonicalName === "function" ? canonicalName(name) : String(name || "").trim().toLowerCase(); }
function nuNorm(name){ return String(name || "").trim().toLowerCase().replace(/\s+/g, " "); }

/* ---------------- Loading and saving ---------------- */

function nuNormaliseData(raw){
  const d = raw && typeof raw === "object" ? raw : {};
  return {
    version: 1,
    startedOn: typeof d.startedOn === "string" ? d.startedOn : undefined,
    targets: d.targets && typeof d.targets === "object" ? d.targets : {},
    ingredients: d.ingredients && typeof d.ingredients === "object" ? d.ingredients : {},
    foods: Array.isArray(d.foods) ? d.foods : [],
    combos: Array.isArray(d.combos) ? d.combos : [],
    bakes: d.bakes && typeof d.bakes === "object" ? d.bakes : {},
    show: Array.isArray(d.show) ? d.show.filter(k => NU_KEYS.includes(k) && k !== "kcal") : ["protein"]
  };
}

async function nuFetchMonth(month){
  const f = await getGithubFile(nuLogPath(month));
  nuLogSha[month] = f ? f.sha : null;
  let log = {days: {}};
  if(f){
    try{ log = JSON.parse(f.text); }catch(e){ throw new Error(`${nuLogPath(month)} is not valid JSON`); }
  }
  if(!log.days || typeof log.days !== "object") log.days = {};
  nuLogs[month] = log;
}

async function nuFetchAll(){
  const today = nuToday();
  const months = [...new Set([nuMonthOf(nuAddDays(today, -20)), nuMonthOf(today)])];
  const [data] = await Promise.all([getGithubFile(NU_PATH), ...months.map(nuFetchMonth)]);
  nuSha = data ? data.sha : null;
  try{ nuData = nuNormaliseData(data ? JSON.parse(data.text) : null); }
  catch(e){ throw new Error("Nutrition.json is not valid JSON"); }
  nuLoaded = true;
  nuFinalisePastDinners();
  if(typeof currentView !== "undefined" && currentView === "food") renderFood();
}

// Months older than the ones loaded at start are fetched when you go back to them.
async function nuEnsureMonth(iso){
  const m = nuMonthOf(iso);
  if(nuLogs[m]) return;
  nuLogs[m] = {days: {}};                       // placeholder while it loads
  try{ await nuFetchMonth(m); }catch(e){ setStatus("err", `Couldn't load ${nuLogPath(m)}`); }
  if(currentView === "food") renderFood();
}

async function nuPush(path, obj, shaKey, message){
  setStatus("busy", "Saving…");
  const getSha = () => shaKey === "data" ? nuSha : nuLogSha[shaKey];
  const setSha = v => { if(shaKey === "data") nuSha = v; else nuLogSha[shaKey] = v; };
  try{
    const body = {message, content: b64EncodeUtf8(JSON.stringify(obj, null, 2) + "\n"), branch: BRANCH};
    if(getSha()) body.sha = getSha();
    const send = () => fetch(apiUrl(path), {method: "PUT", headers: authHeaders(), body: JSON.stringify(body)});
    let res = await send();
    if(res.status === 409 || res.status === 422){
      const fresh = await fetch(apiUrl(path), {headers: authHeaders()});
      if(fresh.ok){ setSha((await fresh.json()).sha); body.sha = getSha(); }
      res = await send();
    }
    if(!res.ok) throw new Error(`GitHub error ${res.status}`);
    setSha((await res.json()).content.sha);
    setStatus("ok", "Synced");
    return true;
  }catch(e){
    setStatus("err", `${path} save failed`);
    return false;
  }
}

// which: "data" or a month ("2027-01").
function nuQueueSave(which, message){
  clearTimeout(nuSaveTimers[which]);
  nuSaveTimers[which] = setTimeout(() => {
    if(which === "data") nuPush(NU_PATH, nuData, "data", message);
    else nuPush(nuLogPath(which), nuLogs[which], which, message);
  }, 700);
}

function nuSnapshot(){ return JSON.parse(JSON.stringify({data: nuData, logs: nuLogs})); }
function nuRestore(snap){
  if(!snap) return;
  if(JSON.stringify(snap.data) !== JSON.stringify(nuData)){ nuData = snap.data; nuQueueSave("data", "Undo"); }
  Object.keys(snap.logs).forEach(m => {
    if(JSON.stringify(snap.logs[m]) !== JSON.stringify(nuLogs[m])){ nuLogs[m] = snap.logs[m]; nuQueueSave(m, "Undo"); }
  });
  if(currentView === "food") renderFood();
}
function nuUndoPoint(label){ if(typeof pushUndo === "function") pushUndo(label); }

/* ---------------- The log ---------------- */

function nuDay(iso, create){
  const m = nuMonthOf(iso);
  if(!nuLogs[m]){ if(!create) return null; nuLogs[m] = {days: {}}; }
  const days = nuLogs[m].days;
  if(!days[iso]){ if(!create) return null; days[iso] = {entries: []}; }
  if(!Array.isArray(days[iso].entries)) days[iso].entries = [];
  return days[iso];
}
function nuSaveDay(iso, message){ nuQueueSave(nuMonthOf(iso), message); }
function nuEntryN(e){ return nuScale(e.u, Number(e.qty) || 0); }

function nuMarkStarted(){
  if(nuData.startedOn) return;
  nuData.startedOn = nuToday();
  nuQueueSave("data", "Start food tracking");
}

function nuAddEntry(iso, entry, message){
  nuMarkStarted();
  const day = nuDay(iso, true);
  day.entries.push(Object.assign({id: nuId()}, entry));
  nuSaveDay(iso, message || `Ate ${entry.name}`);
}

/* ---------------- Nutrition of ingredients and recipes ---------------- */

// The nutrition record for a recipe ingredient (per 100 g), or null.
function nuIngredient(name){
  const ing = nuData.ingredients;
  const n = nuNorm(name);
  const canon = nuCanon(name);
  const tries = [canon, n, n.replace(/ies$/, "y"), n.replace(/es$/, ""), n.replace(/s$/, ""),
    n.replace(/^(fresh|frozen|ground|dried|chopped|minced|grated|large|small|medium) /, ""),
    n.replace(/ (paste|sauce|fillets?|steaks?)$/, "")];
  for(const t of tries) if(t && ing[t]) return {key: t, d: ing[t]};
  for(const k of Object.keys(ing)) if(nuCanon(k) === canon) return {key: k, d: ing[k]};
  return null;
}

// The recommended portion for an ingredient ({qty, unit: "g"}), or null.
// Only set for things you weigh (rice, pasta, veg, mince…), never for
// things counted by the piece or the tin.
function nuPortionOf(name){
  if(!nuLoaded) return null;
  const f = nuIngredient(name);
  return f && Number(f.d.portion) > 0 ? {qty: Number(f.d.portion), unit: "g"} : null;
}

// Grams of an amount of an ingredient, or null if we can't tell.
function nuGrams(name, qty, unit, d){
  unit = unit || "pcs";
  if(unit === "g") return qty;
  if(unit === "kg") return qty * 1000;
  if(unit === "portion" && d && Number(d.portion) > 0) return qty * Number(d.portion);
  if(unit in NU_SPOON) return qty * NU_SPOON[unit] * ((d && Number(d.ml)) || 1);
  if(unit === "pcs" && typeof portionOf === "function"){
    const p = portionOf(name);                 // the cupboard's "1 portion = 80 g"
    if(p) return qty * p.qty * (p.unit === "kg" || p.unit === "l" ? 1000 : 1);
  }
  if(d && Number(d[unit]) > 0) return qty * Number(d[unit]);
  if((unit === "tin" || unit === "pack") && d && Number(d.pcs) > 0) return qty * Number(d.pcs);
  if(NU_PIECE_DEFAULT[unit]) return qty * NU_PIECE_DEFAULT[unit];
  return null;
}

// Totals for a list of recipe ingredients. serves multiplies "per portion" lines.
function nuRecipeTotals(ingredients, serves = 1){
  const n = nuZero();
  const missing = [];
  (ingredients || []).forEach(i => {
    const q = (Number(i.quantity) || 0) * (i.perPortion ? serves : 1);
    if(!q) return;                                   // "to taste"
    const f = nuIngredient(i.name);
    if(!f){ missing.push({name: i.name, unit: i.unit, why: "no data"}); return; }
    const g = nuGrams(i.name, q, i.unit, f.d);
    if(g === null){ missing.push({name: i.name, unit: i.unit, key: f.key, why: "weight"}); return; }
    nuAddTo(n, f.d, g / 100);
  });
  return {n, missing};
}

function nuDinnerPortion(din){
  const serves = Number(din.serves) || 1;
  const r = nuRecipeTotals(din.ingredients, serves);
  return {n: nuScale(r.n, 1 / serves), missing: r.missing};
}

function nuBakeSlices(name){ return Number(nuData.bakes[name]) || 12; }
function nuBakeSlice(recipe){
  const r = nuRecipeTotals(recipe.ingredients);
  return {n: nuScale(r.n, 1 / nuBakeSlices(recipe.name)), missing: r.missing};
}

function nuLine(n, keys = ["kcal", "protein", "carbs", "fat", "fibre"]){
  return keys.map(k => k === "kcal" ? nuFmt(n.kcal, "kcal") : `${nuFmt(n[k], k)} ${NU_LABEL[k].toLowerCase()}`).join(" · ");
}
function nuMissingText(missing){
  if(!missing.length) return "";
  const names = [...new Set(missing.map(m => m.name))];
  return `Not counted: ${names.join(", ")} (no nutrition data yet)`;
}

// Shown on a dinner's recipe in the Dinners tab.
function nuDinnerHtml(din){
  if(!nuLoaded) return "";
  const p = nuDinnerPortion(din);
  return `<p class="nu-recipe-line"><b>Per portion:</b> ${nuEsc(nuLine(p.n))}</p>` +
    (p.missing.length ? `<p class="nu-recipe-miss">${nuEsc(nuMissingText(p.missing))}</p>` : "");
}

// Shown on a baking recipe in the Recipes tab.
function nuBakeBlock(recipe){
  const block = document.createElement("div");
  block.className = "recipe-block nu-bake";
  if(!nuLoaded) return block;
  const slices = nuBakeSlices(recipe.name);
  const p = nuBakeSlice(recipe);
  block.innerHTML = `<div class="recipe-block-title">Nutrition</div>
    <p class="nu-recipe-line"><b>Per slice</b> (makes <button type="button" class="nu-slices-btn">${slices} slices</button>): ${nuEsc(nuLine(p.n))}</p>
    ${p.missing.length ? `<p class="nu-recipe-miss">${nuEsc(nuMissingText(p.missing))}</p>` : ""}`;
  block.querySelector(".nu-slices-btn").onclick = ev => {
    ev.stopPropagation();
    const v = prompt(`How many slices does ${recipe.name} make?`, String(slices));
    const n = Math.round(nuNum(v) || 0);
    if(n > 0 && n !== slices){
      nuUndoPoint(`slices for ${recipe.name}`);
      nuData.bakes[recipe.name] = n;
      nuQueueSave("data", `${recipe.name}: ${n} slices`);
      if(typeof renderRecipes === "function") renderRecipes();
    }
  };
  return block;
}

/* ---------------- Planned dinners ---------------- */

// The dinner planned for a date (cooked or leftovers), or null.
function nuPlannedDinner(iso){
  if(typeof dnPlans === "undefined" || !dnPlans || !Array.isArray(dnPlans.weeks)) return null;
  const week = dnPlans.weeks.find(w => w.start === nuMonday(iso));
  if(!week) return null;
  const idx = Math.round((nuFromIso(iso) - nuFromIso(week.start)) / 86400000);
  const day = week.days[idx];
  if(!day || day.skipped || !day.dinner || (day.mode !== "cook" && day.mode !== "leftover")) return null;
  const din = (typeof dnByName === "function" ? dnByName() : new Map()).get(day.dinner);
  return din ? {din, leftover: day.mode === "leftover"} : null;
}

function nuDinnerEntry(plan, qty = 1){
  const p = nuDinnerPortion(plan.din);
  return {meal: "dinner", kind: "dinner", ref: plan.din.name, name: plan.din.name,
    unit: "portion", qty, u: p.n, planned: true};
}

// The morning after, a planned dinner you didn't skip counts as eaten.
function nuFinalisePastDinners(){
  if(!nuData.startedOn) return;
  const today = nuToday();
  let iso = nuData.startedOn > nuAddDays(today, -20) ? nuData.startedOn : nuAddDays(today, -20);
  const changed = new Set();
  for(; iso < today; iso = nuAddDays(iso, 1)){
    if(!nuLogs[nuMonthOf(iso)]) continue;
    const day = nuDay(iso, false);
    if(day && day.auto) continue;
    const plan = nuPlannedDinner(iso);
    if(!plan) continue;
    const d = nuDay(iso, true);
    if(!d.entries.some(e => e.kind === "dinner")) d.entries.push(Object.assign({id: nuId()}, nuDinnerEntry(plan)));
    d.auto = "logged";
    changed.add(nuMonthOf(iso));
  }
  changed.forEach(m => nuQueueSave(m, "Log planned dinners"));
}

/* ---------------- Updating entries already logged ---------------- */

// Logged entries (in the months loaded) that match.
function nuPastEntries(match){
  const out = [];
  Object.keys(nuLogs).forEach(m => Object.entries(nuLogs[m].days || {}).forEach(([iso, d]) =>
    (d.entries || []).forEach(e => { if(match(e)) out.push({m, iso, e}); })));
  return out;
}

// After a food's or ingredient's numbers change, offer to redo past entries.
function nuOfferUpdatePast(found, label, recompute){
  if(!found.length) return;
  const days = new Set(found.map(x => x.iso)).size;
  if(!confirm(`Update the ${found.length} time${found.length === 1 ? "" : "s"} you've logged ${label} (on ${days} day${days === 1 ? "" : "s"}) to the new numbers too?`)) return;
  const months = new Set();
  found.forEach(x => { recompute(x.e); months.add(x.m); });
  months.forEach(m => nuQueueSave(m, `Update past ${label}`));
}

/* ---------------- Day totals ---------------- */

// Entries for a day, with today's/future planned dinner added as "pending".
function nuDayEntries(iso){
  const day = nuDay(iso, false);
  const list = day ? day.entries.slice() : [];
  const pending = (!day || !day.auto) && !list.some(e => e.kind === "dinner") && iso >= nuToday() ? nuPlannedDinner(iso) : null;
  if(pending) list.push(Object.assign({id: "pending", pending: true}, nuDinnerEntry(pending)));
  return list;
}
// A day counts towards averages once you've logged something yourself.
// A day holding only the planned dinner (logged for you the next morning,
// or tapped "Had it") isn't a tracked day.
function nuDayTracked(iso){
  const day = nuDay(iso, false);
  return !!day && day.entries.some(e => !(e.kind === "dinner" && e.planned));
}

function nuDayTotal(iso){
  const t = nuZero();
  nuDayEntries(iso).forEach(e => nuAddTo(t, nuEntryN(e)));
  return t;
}

/* ---------------- Searching what you can log ---------------- */

function nuFood(id){ return nuData.foods.find(f => f.id === id) || null; }
function nuCombo(id){ return nuData.combos.find(c => c.id === id) || null; }
function nuFoodTitle(f){ return f.brand ? `${f.name} (${f.brand})` : f.name; }
function nuServeText(f){
  const s = f.serve || {label: "serving"};
  return s.g ? `1 ${s.label} (${Math.round(s.g)} g)` : `1 ${s.label}`;
}

function nuCandidates(){
  const out = [];
  nuData.combos.forEach(c => {
    const n = nuComboTotal(c);
    out.push({type: "combo", ref: c.id, name: c.name, sub: `Combo · ${c.items.length} items · ${nuFmt(n.kcal, "kcal")}`});
  });
  nuData.foods.forEach(f => out.push({type: "food", ref: f.id, name: nuFoodTitle(f),
    sub: `${nuServeText(f)} · ${nuFmt((f.per || {}).kcal || 0, "kcal")}`}));
  if(typeof dnData !== "undefined") dnData.dinners.forEach(d => out.push({type: "dinner", ref: d.name, name: d.name,
    sub: `Dinner · 1 portion · ${nuFmt(nuDinnerPortion(d).n.kcal, "kcal")}`}));
  if(typeof recipes !== "undefined") recipes.forEach(r => out.push({type: "bake", ref: r.name, name: r.name,
    sub: `Bake · 1 slice · ${nuFmt(nuBakeSlice(r).n.kcal, "kcal")}`}));
  Object.keys(nuData.ingredients).sort().forEach(k => out.push({type: "ingredient", ref: k,
    name: k.replace(/^./, c => c.toUpperCase()), sub: `Ingredient · per 100 g · ${nuFmt(nuData.ingredients[k].kcal || 0, "kcal")}`}));
  return out;
}

function nuRecent(limit = 12){
  const seen = new Set();
  const out = [];
  const days = [];
  Object.values(nuLogs).forEach(l => Object.entries(l.days || {}).forEach(([iso, d]) => days.push([iso, d])));
  days.sort((a, b) => a[0] < b[0] ? 1 : -1);
  for(const [, d] of days){
    for(const e of (d.entries || []).slice().reverse()){
      if(e.kind === "quick" || !e.ref || (e.combo && nuData.combos.some(c => c.name === e.combo))) continue;
      const type = e.kind === "food" ? "food" : e.kind;
      if(type === "food" && !nuFood(e.ref)) continue;
      const key = type + "|" + e.ref;
      if(seen.has(key)) continue;
      seen.add(key);
      out.push({type, ref: e.ref, name: e.name, sub: "Recent"});
      if(out.length >= limit) return out;
    }
  }
  return out;
}

// A combo item is a saved food ({food, qty, unit: "serve"|"g"}) or an
// ingredient ({ing, qty, unit: "g"|"each"|"portion"}), e.g. a shake + 400 g milk.
function nuComboItemOk(it){ return it.ing ? !!nuData.ingredients[it.ing] : !!nuFood(it.food); }
function nuComboItemName(it){
  if(it.ing) return it.ing.replace(/^./, c => c.toUpperCase());
  const f = nuFood(it.food); return f ? nuFoodTitle(f) : "?";
}
function nuComboItemUnit(it){
  if(it.ing || it.unit === "g") return it.unit === "g" ? "g" : it.unit;
  const f = nuFood(it.food); return (f && f.serve && f.serve.label) || "serving";
}
// Nutrition of one unit of a combo item.
function nuComboItemN(it){
  if(it.ing){
    const e = nuBuildEntry({type: "ingredient", ref: it.ing, name: nuComboItemName(it)}, it.unit === "each" ? "pcs" : it.unit, 1, null);
    return e ? e.u : nuZero();
  }
  const f = nuFood(it.food);
  return f ? nuFoodUnitN(f, it.unit) : nuZero();
}
function nuComboEntry(it, meal, comboName){
  const name = nuComboItemName(it);
  if(it.ing) return {meal, kind: "ingredient", ref: it.ing, name, combo: comboName, unit: it.unit, qty: it.qty, u: nuComboItemN(it)};
  return {meal, kind: "food", ref: it.food, name, combo: comboName, unit: nuComboItemUnit(it), qty: it.qty, u: nuComboItemN(it)};
}
// Logged entries that can go into a combo: saved foods and ingredients.
function nuComboable(e){ return (e.kind === "food" && nuFood(e.ref)) || (e.kind === "ingredient" && nuData.ingredients[e.ref]); }

function nuComboTotal(c){
  const t = nuZero();
  c.items.forEach(it => { if(nuComboItemOk(it)) nuAddTo(t, nuComboItemN(it), it.qty); });
  return t;
}

// Nutrition of one unit of a food: "serve" (one pack/serving) or "g".
function nuFoodUnitN(f, unit){
  if(unit === "g") return f.per100 ? nuScale(f.per100, 1 / 100) : nuScale(f.per, 1 / ((f.serve && f.serve.g) || 100));
  return f.per || (f.per100 && f.serve && f.serve.g ? nuScale(f.per100, f.serve.g / 100) : nuZero());
}

/* ---------------- Barcode lookups (Open Food Facts) ---------------- */

function nuFromOff(p, code){
  if(!p) return null;
  const m = p.nutriments || {};
  const pick = (...keys) => { for(const k of keys){ const v = nuNum(m[k]); if(v !== null) return v; } return null; };
  let kcal = pick("energy-kcal_100g");
  if(kcal === null){ const kj = pick("energy-kj_100g", "energy_100g"); if(kj !== null) kcal = kj / 4.184; }
  const per100 = {kcal, protein: pick("proteins_100g"), carbs: pick("carbohydrates_100g"), sugar: pick("sugars_100g"),
    fat: pick("fat_100g"), sat: pick("saturated-fat_100g"), fibre: pick("fiber_100g"), salt: pick("salt_100g")};
  const hasValues = NU_KEYS.some(k => per100[k] !== null);
  const packG = nuNum(p.product_quantity);
  const servingG = nuNum(p.serving_quantity);
  const unitIsMl = /ml|l/i.test(p.product_quantity_unit || "") && !/g/i.test(p.product_quantity_unit || "");
  return {
    barcode: code || p.code || "",
    name: (p.product_name_en || p.product_name || p.generic_name || "").trim(),
    brand: String(p.brands || "").split(",")[0].trim(),
    per100: hasValues ? per100 : null,
    packG: packG && packG < 5000 ? packG : null,
    servingG: servingG && servingG < 5000 ? servingG : null,
    servingText: p.serving_size || "",
    quantityText: p.quantity || "",
    liquid: unitIsMl
  };
}

async function nuOffProduct(code){
  const res = await fetch(`${NU_OFF}/api/v2/product/${encodeURIComponent(code)}.json?fields=${NU_OFF_FIELDS}`);
  if(res.status === 404) return null;
  if(!res.ok) throw new Error(`Open Food Facts error ${res.status}`);
  const j = await res.json();
  if(!j.product || j.status === 0) return null;
  return nuFromOff(j.product, code);
}

async function nuOffSearch(q){
  const url = `${NU_OFF}/cgi/search.pl?search_terms=${encodeURIComponent(q)}&search_simple=1&action=process&json=1&page_size=20` +
    `&tagtype_0=countries&tag_contains_0=contains&tag_0=united-kingdom&fields=${NU_OFF_FIELDS}`;
  const res = await fetch(url);
  if(!res.ok) throw new Error(`Open Food Facts error ${res.status}`);
  const j = await res.json();
  return (j.products || []).map(p => nuFromOff(p)).filter(p => p && p.name && p.per100);
}

/* ---------------- Barcode reader (ZXing, loaded only when needed) ---------------- */

function nuLoadZXing(){
  if(window.ZXing) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const s = document.createElement("script");
    s.src = "zxing.min.js";
    s.onload = () => resolve();
    s.onerror = () => reject(new Error("Couldn't load the barcode reader (zxing.min.js)"));
    document.head.appendChild(s);
  });
}
function nuNewReader(){
  const Z = window.ZXing;
  const hints = new Map();
  hints.set(Z.DecodeHintType.POSSIBLE_FORMATS, [Z.BarcodeFormat.EAN_13, Z.BarcodeFormat.EAN_8,
    Z.BarcodeFormat.UPC_A, Z.BarcodeFormat.UPC_E]);
  hints.set(Z.DecodeHintType.TRY_HARDER, true);
  return new Z.BrowserMultiFormatReader(hints, 250);
}
// Reads frames from the camera every 200 ms until a barcode is found.
async function nuStartLiveScan(video, onCode){
  const Z = window.ZXing;
  const stream = await navigator.mediaDevices.getUserMedia({audio: false,
    video: {facingMode: {ideal: "environment"}, width: {ideal: 1280}, height: {ideal: 720}}});
  video.setAttribute("playsinline", "");
  video.muted = true;
  video.srcObject = stream;
  try{ await video.play(); }catch(e){ /* autoplay is allowed for muted video */ }
  const reader = new Z.MultiFormatReader();
  const hints = new Map();
  hints.set(Z.DecodeHintType.POSSIBLE_FORMATS, [Z.BarcodeFormat.EAN_13, Z.BarcodeFormat.EAN_8, Z.BarcodeFormat.UPC_A, Z.BarcodeFormat.UPC_E]);
  hints.set(Z.DecodeHintType.TRY_HARDER, true);
  reader.setHints(hints);
  const canvas = document.createElement("canvas");
  const ctx = canvas.getContext("2d", {willReadFrequently: true});
  let stopped = false, timer = null;
  const stop = () => {
    stopped = true;
    clearTimeout(timer);
    stream.getTracks().forEach(t => t.stop());
    video.srcObject = null;
  };
  const tick = () => {
    if(stopped) return;
    const w = video.videoWidth, h = video.videoHeight;
    if(video.readyState >= 2 && w && h){
      // The middle band of the picture, where the on-screen box is.
      const sw = Math.round(w * 0.9), sh = Math.round(h * 0.6);
      canvas.width = sw; canvas.height = sh;
      ctx.drawImage(video, (w - sw) / 2, (h - sh) / 2, sw, sh, 0, 0, sw, sh);
      try{
        const bmp = new Z.BinaryBitmap(new Z.HybridBinarizer(new Z.HTMLCanvasElementLuminanceSource(canvas)));
        const res = reader.decodeWithState(bmp);
        if(res && res.getText()){ stop(); onCode(res.getText()); return; }
      }catch(e){ /* nothing found in this frame */ }
    }
    timer = setTimeout(tick, 200);
  };
  timer = setTimeout(tick, 150);
  return {reset: stop};
}

function nuStopScan(){
  if(nuScanReader){ try{ nuScanReader.reset(); }catch(e){} nuScanReader = null; }
}

// Shrinks a photo (iPhone photos are 12 MP) and reads a barcode from it.
async function nuDecodePhoto(file){
  await nuLoadZXing();
  const url = URL.createObjectURL(file);
  try{
    const img = await new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = rej; i.src = url; });
    const tries = [1600, 1000, 2400];
    for(const max of tries){
      const scale = Math.min(1, max / Math.max(img.naturalWidth, img.naturalHeight));
      const c = document.createElement("canvas");
      c.width = Math.round(img.naturalWidth * scale);
      c.height = Math.round(img.naturalHeight * scale);
      c.getContext("2d").drawImage(img, 0, 0, c.width, c.height);
      try{
        const r = await nuNewReader().decodeFromImageUrl(c.toDataURL("image/jpeg", 0.92));
        if(r) return r.getText();
      }catch(e){ /* try the next size */ }
    }
    return null;
  }finally{ URL.revokeObjectURL(url); }
}

/* ---------------- The Food tab ---------------- */

function nuDefaultMeal(){
  if(nuDate !== nuToday()) return "snacks";
  const h = new Date().getHours();
  return h < 11 ? "breakfast" : h < 15 ? "lunch" : h >= 17 && h < 22 ? "dinner" : "snacks";
}

function nuBar(value, target, limit){
  if(!target) return "";
  const pct = Math.min(100, value / target * 100);
  const cls = limit ? (value > target ? "over" : "") : (value >= target ? "met" : "");
  return `<div class="nu-bar ${cls}"><i style="width:${pct.toFixed(1)}%"></i></div>`;
}

function renderFood(){
  const host = document.getElementById("nuBody");
  if(!host) return;
  if(!nuDate) nuDate = nuToday();
  document.getElementById("nuDateLabel").textContent = nuPretty(nuDate);
  if(!nuLoaded){ host.innerHTML = `<div class="empty">Loading…</div>`; return; }
  if(!nuLogs[nuMonthOf(nuDate)]) nuEnsureMonth(nuDate);
  const startOfWeek = nuMonday(nuDate);
  if(!nuLogs[nuMonthOf(startOfWeek)]) nuEnsureMonth(startOfWeek);

  const entries = nuDayEntries(nuDate);
  const total = nuDayTotal(nuDate);
  const t = nuData.targets || {};
  const hasTargets = NU_KEYS.some(k => Number(t[k]) > 0);
  const pending = entries.find(e => e.pending);

  const kcalT = Number(t.kcal) || 0;
  const left = kcalT ? kcalT - total.kcal : null;
  const macroRow = k => {
    const tv = Number(t[k]) || 0;
    return `<div class="nu-macro" data-act="drivers" data-k="${k}" role="button" aria-label="What's in today's ${NU_LABEL[k].toLowerCase()}"><div class="nu-macro-top"><span>${NU_LABEL[k]}</span>
      <span>${nuFmt(total[k], k)}${tv ? ` <small>/ ${nuFmt(tv, k)}${NU_LIMIT[k] ? " max" : ""}</small>` : ""}</span></div>
      ${nuBar(total[k], tv, NU_LIMIT[k])}</div>`;
  };

  let html = `<div class="nu-card nu-summary">
    <div class="nu-kcal" data-act="drivers" data-k="kcal" role="button" aria-label="What's in today's calories"><span class="big">${Math.round(total.kcal).toLocaleString("en-GB")}</span>
      <span class="of">${kcalT ? `/ ${kcalT.toLocaleString("en-GB")} kcal` : "kcal"}</span>
      ${left !== null ? `<span class="left ${left < 0 ? "over" : ""}">${Math.abs(Math.round(left)).toLocaleString("en-GB")} ${left < 0 ? "over" : "left"}</span>` : ""}</div>
    ${nuBar(total.kcal, kcalT, false)}
    <div class="nu-macros">${["protein", "carbs", "fat", "fibre"].map(macroRow).join("")}</div>
    <div class="nu-macros minor">${["sugar", "sat", "salt"].map(macroRow).join("")}</div>
    ${pending ? `<p class="nu-note">Includes the planned dinner (${nuEsc(pending.name)})</p>` : ""}
    ${nuDate === nuToday() && hasTargets ? `<button type="button" class="nu-gap-btn" data-act="gap">What fills the gap?</button>` : ""}
    ${hasTargets ? "" : `<button type="button" class="nu-link" data-act="targets">Set daily targets</button>`}
  </div>`;

  html += nuShowPicker();
  const day = nuDay(nuDate, false);
  NU_MEALS.forEach(meal => {
    const list = entries.filter(e => e.meal === meal);
    const mt = nuZero(); list.forEach(e => nuAddTo(mt, nuEntryN(e)));
    const skipped = meal === "dinner" && day && day.auto === "skip" && nuPlannedDinner(nuDate);
    const foodsInMeal = list.filter(nuComboable);
    const last = list.length ? null : nuLastMeal(nuDate, meal);
    html += `<div class="nu-meal">
      <div class="nu-meal-head"><span class="t">${NU_MEAL_LABEL[meal]}</span>
        <span class="k">${list.length ? [nuFmt(mt.kcal, "kcal"), ...nuShown().map(k => `${nuFmt(mt[k], k)} ${NU_SHORT[k]}`)].map(nuEsc).join(" · ") : ""}</span>
        <button type="button" class="nu-meal-add" data-act="add" data-meal="${meal}" aria-label="Add to ${NU_MEAL_LABEL[meal]}">+</button></div>
      ${list.map(e => nuEntryRow(e)).join("")}
      ${last ? `<button type="button" class="nu-repeat" data-act="repeat" data-meal="${meal}" data-from="${last.iso}">
        <span>Same as ${nuEsc(last.label)}</span><small>${nuEsc(last.entries.map(e => e.name).join(", "))} · ${nuEsc(nuFmt(last.total.kcal, "kcal"))}</small></button>` : ""}
      ${skipped ? `<div class="nu-skipped">Skipped the planned dinner · <button type="button" class="nu-link" data-act="unskip">undo</button></div>` : ""}
      ${foodsInMeal.length >= 2 ? `<button type="button" class="nu-link nu-combo-link" data-act="savecombo" data-meal="${meal}">Save ${NU_MEAL_LABEL[meal].toLowerCase()} as a combo</button>` : ""}
    </div>`;
  });

  html += nuWeekHtml();
  html += `<div class="nu-links">
    <button type="button" data-act="targets">Targets</button>
    <button type="button" data-act="foods">My foods &amp; combos</button>
    <button type="button" data-act="data">Ingredient nutrition</button></div>`;
  host.innerHTML = html;
}

// The nutrients you picked to show under calories ("31 g protein", "12 g fat").
function nuShown(){ return (nuData.show || ["protein"]).filter(k => NU_SHORT[k]); }
function nuShownLines(n){ return nuShown().map(k => `<small>${nuEsc(`${nuFmt(n[k], k)} ${NU_SHORT[k]}`)}</small>`).join(""); }

function nuShowPicker(){
  const on = nuShown();
  return `<div class="nu-show"><span>Show</span>${Object.keys(NU_SHORT).map(k =>
    `<button type="button" class="nu-show-chip ${on.includes(k) ? "on" : ""}" data-act="show" data-k="${k}" aria-pressed="${on.includes(k)}">${NU_SHORT[k]}</button>`).join("")}</div>`;
}

function nuEntryRow(e){
  const n = nuEntryN(e);
  const amount = e.unit === "g" ? `${nuRound(e.qty, "protein")} g` : `${nuRound(e.qty, "protein")} ${e.unit}${Number(e.qty) === 1 || /s$/.test(e.unit) ? "" : "s"}`;
  let gap = null;
  if(e.kind === "dinner" && typeof dnByName === "function"){
    const din = dnByName().get(e.ref);
    const miss = din ? nuDinnerPortion(din).missing.length : 0;
    if(miss) gap = `${miss} ingredient${miss === 1 ? "" : "s"} not counted`;
  }
  const sub = [amount, e.combo ? e.combo : null, e.edits || null, e.pending ? "planned · tap to change what's in it" : null, gap].filter(Boolean).join(" · ");
  return `<div class="nu-entry ${e.pending ? "pending" : ""}" data-act="${e.pending ? "planned" : "entry"}" data-id="${e.id}">
    <div class="nm">${nuEsc(e.name)}<small>${nuEsc(sub)}</small></div>
    <div class="kc">${nuFmt(n.kcal, "kcal")}${nuShownLines(n)}</div>
    ${e.pending ? `<div class="nu-pending-btns"><button type="button" data-act="hadit">Had it</button><button type="button" data-act="skipdinner">Didn't have it</button></div>` : ""}
  </div>`;
}

function nuWeekHtml(){
  const start = nuMonday(nuDate);
  const t = nuData.targets || {};
  const kcalT = Number(t.kcal) || 0;
  const today = nuToday();
  let logged = 0, dinnerOnly = 0;
  const avg = nuZero();
  const cols = [];
  for(let i = 0; i < 7; i++){
    const iso = nuAddDays(start, i);
    const day = nuDay(iso, false);
    const has = day && day.entries.length > 0;
    const tot = iso > today ? nuZero() : nuDayTotal(iso);       // future days only hold plans
    const tracked = nuDayTracked(iso);
    if(tracked && iso <= today){ logged++; nuDayEntries(iso).filter(e => !e.pending).forEach(e => nuAddTo(avg, nuEntryN(e))); }
    else if(has && iso < today) dinnerOnly++;
    const pct = kcalT ? Math.min(100, tot.kcal / kcalT * 100) : 0;
    cols.push(`<button type="button" class="nu-wday ${iso === nuDate ? "sel" : ""} ${iso === today ? "today" : ""} ${has && !tracked && iso < today ? "partial" : ""}" data-act="goto" data-date="${iso}">
      <span class="d">${nuFromIso(iso).toLocaleDateString("en-GB", {weekday: "short"})}</span>
      <span class="v">${tot.kcal ? Math.round(tot.kcal) : "–"}</span>
      ${kcalT ? `<span class="wb"><i style="height:${pct.toFixed(0)}%" class="${tot.kcal > kcalT * 1.05 ? "over" : ""}"></i></span>` : ""}
    </button>`);
  }
  const skipped = dinnerOnly ? ` (${dinnerOnly} day${dinnerOnly === 1 ? "" : "s"} with only dinner left out)` : "";
  const avgText = logged ? `Average over ${logged} tracked day${logged === 1 ? "" : "s"}: ${nuLine(nuScale(avg, 1 / logged), ["kcal", "protein", "fibre"])}${skipped}`
    : `Nothing tracked this week yet${skipped}`;
  return `<div class="nu-card nu-week"><div class="nu-week-cols">${cols.join("")}</div><p class="nu-note">${nuEsc(avgText)}</p></div>`;
}

/* ---------------- Repeat a meal ---------------- */

// The most recent day in the last week with something logged for this meal.
function nuLastMeal(iso, meal){
  for(let i = 1; i <= 7; i++){
    const d = nuAddDays(iso, -i);
    const day = nuDay(d, false);
    const entries = day ? day.entries.filter(e => e.meal === meal) : [];
    if(entries.length){
      const total = nuZero(); entries.forEach(e => nuAddTo(total, nuEntryN(e)));
      const label = i === 1 ? "yesterday" : nuFromIso(d).toLocaleDateString("en-GB", {weekday: "long"});
      return {iso: d, entries, total, label};
    }
  }
  return null;
}

function nuRepeatMeal(meal, fromIso){
  const from = nuDay(fromIso, false);
  const entries = from ? from.entries.filter(e => e.meal === meal) : [];
  if(!entries.length) return;
  nuUndoPoint(`repeat ${NU_MEAL_LABEL[meal].toLowerCase()}`);
  nuMarkStarted();
  const day = nuDay(nuDate, true);
  entries.forEach(e => {
    const copy = JSON.parse(JSON.stringify(e));
    copy.id = nuId();
    delete copy.planned; delete copy.pending;
    day.entries.push(copy);
  });
  if(entries.some(e => e.kind === "dinner")) day.auto = "logged";
  nuSaveDay(nuDate, `Same ${NU_MEAL_LABEL[meal].toLowerCase()} as ${fromIso}`);
  renderFood();
}

/* ---------------- What's driving a nutrient ---------------- */

function nuShowDrivers(k, scope = "day", all = false){
  const today = nuToday();
  let isos = [nuDate];
  if(scope === "week"){
    const start = nuMonday(nuDate);
    isos = Array.from({length: 7}, (_, i) => nuAddDays(start, i)).filter(d => d <= today);
  }
  const byName = new Map();
  let total = 0, daysLogged = 0;
  isos.forEach(iso => {
    // The week counts only what was eaten; a single day also shows tonight's plan.
    const entries = scope === "week" ? (nuDayTracked(iso) ? nuDayEntries(iso).filter(e => !e.pending) : []) : nuDayEntries(iso);
    if(entries.length) daysLogged++;
    entries.forEach(e => {
      const v = Number(nuEntryN(e)[k]) || 0;
      if(v <= 0) return;
      total += v;
      const key = e.name;
      const row = byName.get(key) || {name: e.name, v: 0, times: 0, pending: false};
      row.v += v; row.times++; if(e.pending) row.pending = true;
      byName.set(key, row);
    });
  });
  const rows = [...byName.values()].sort((a, b) => b.v - a.v);
  const TOP = 5;
  const top = all ? rows : rows.slice(0, TOP), others = all ? [] : rows.slice(TOP), rest = others.reduce((s, r) => s + r.v, 0);
  const t = Number((nuData.targets || {})[k]) || 0;
  const avg = scope === "week" && daysLogged ? total / daysLogged : null;
  const unitOf = v => nuFmt(v, k);
  const pct = v => total ? Math.round(v / total * 100) : 0;
  const headline = scope === "day"
    ? `${unitOf(total)}${t ? ` of ${unitOf(t)}${NU_LIMIT[k] ? " max" : ""}` : ""} on ${nuPretty(nuDate).replace(/^.* · /, "")}`
    : `${unitOf(total)} this week${avg !== null ? ` · ${unitOf(avg)} a day on average${t ? ` (target ${unitOf(t)})` : ""}` : ""}`;
  const keys = ["kcal", "protein", "carbs", "sugar", "fat", "sat", "fibre", "salt"];
  nuOpen(`<h2>What's in your ${NU_LABEL[k].toLowerCase()}</h2>
    <div class="chips nu-mode">
      <button type="button" class="chip ${scope === "day" ? "active" : ""}" data-scope="day">${nuDate === today ? "Today" : "This day"}</button>
      <button type="button" class="chip ${scope === "week" ? "active" : ""}" data-scope="week">This week</button>
    </div>
    <div class="chips nu-mode nu-drv-keys">${keys.map(x => `<button type="button" class="chip ${x === k ? "active" : ""}" data-k="${x}">${x === "kcal" ? "calories" : NU_SHORT[x]}</button>`).join("")}</div>
    <p class="nu-drv-head">${nuEsc(headline)}</p>
    <div class="nu-drv">${top.length ? top.map(r => `<div class="nu-drv-row">
        <div class="nu-drv-top"><span>${nuEsc(r.name)}${r.times > 1 ? ` <small>×${r.times}</small>` : ""}${r.pending ? ` <small>planned</small>` : ""}</span><span>${nuEsc(unitOf(r.v))} <small>${pct(r.v)}%</small></span></div>
        <div class="nu-bar"><i style="width:${(r.v / top[0].v * 100).toFixed(1)}%"></i></div></div>`).join("")
      + (others.length ? `<button type="button" class="nu-drv-rest" data-act="all"><span>${others.length} other item${others.length === 1 ? "" : "s"} <small>Show all</small></span><span>${nuEsc(unitOf(rest))} <small>${pct(rest)}%</small></span></button>` : "")
      + (all && rows.length > TOP ? `<button type="button" class="nu-link" data-act="less">Show top ${TOP} only</button>` : "")
      : `<p class="nu-empty">Nothing logged with any ${NU_LABEL[k].toLowerCase()} ${scope === "day" ? "on this day" : "this week"}.</p>`}</div>
    <div class="modal-actions"><button type="button" class="btn-secondary" data-act="close">Done</button></div>`, box => {
    box.querySelector('[data-act="close"]').onclick = nuClose;
    box.querySelectorAll("[data-scope]").forEach(b => b.onclick = () => nuShowDrivers(k, b.dataset.scope));
    const more = box.querySelector('[data-act="all"]'), less = box.querySelector('[data-act="less"]');
    if(more) more.onclick = () => nuShowDrivers(k, scope, true);
    if(less) less.onclick = () => nuShowDrivers(k, scope, false);
    box.querySelectorAll(".nu-drv-keys [data-k]").forEach(b => b.onclick = () => nuShowDrivers(b.dataset.k, scope));
  });
}

/* ---------------- What fills the gap? ---------------- */

// Things you could eat now: saved foods, bake slices, and cupboard ingredients
// that have a portion or piece size. Each is one serving.
function nuGapCandidates(){
  const out = [];
  // A saved food is suggested in the amount you last logged it (5 g of chia,
  // not the 200 g pack), or one serving if you never have.
  const lastAmount = new Map();
  Object.keys(nuLogs).sort().forEach(m => Object.keys(nuLogs[m].days || {}).sort().forEach(iso =>
    (nuLogs[m].days[iso].entries || []).forEach(e => { if(e.kind === "food" && e.ref && Number(e.qty) > 0) lastAmount.set(e.ref, e); })));
  nuData.foods.forEach(f => {
    const last = lastAmount.get(f.id);
    const unit = last && last.unit === "g" ? "g" : "serve";
    const qty = last ? Number(last.qty) : 1;
    out.push({c: {type: "food", ref: f.id, name: nuFoodTitle(f)}, name: nuFoodTitle(f), unit, qty,
      amount: unit === "g" ? `${nuRound(qty, "protein")} g` : qty === 1 ? nuServeText(f) : `${nuRound(qty, "protein")} ${(f.serve && f.serve.label) || "serving"}s`,
      n: nuScale(nuFoodUnitN(f, unit), qty)});
  });
  if(typeof recipes !== "undefined") recipes.forEach(r => {
    const n = nuBakeSlice(r).n;
    if(n.kcal > 0) out.push({c: {type: "bake", ref: r.name, name: r.name}, name: r.name, unit: "slice", qty: 1, amount: "1 slice", n});
  });
  if(typeof items !== "undefined"){
    // Leave out what the next week's planned dinners need (the salmon for Sunday).
    const seen = new Set();
    for(let i = 0; i < 7; i++){
      const plan = nuPlannedDinner(nuAddDays(nuToday(), i));
      if(plan) plan.din.ingredients.forEach(x => { const f = nuIngredient(x.name); if(f) seen.add(f.key); });
    }
    items.filter(i => i.staple || Number(i.quantity) > 0).forEach(i => {
      const f = nuIngredient(i.name);
      if(!f || seen.has(f.key)) return;
      const g = Number(f.d.portion) > 0 ? Number(f.d.portion) : nuGrams(f.key, 1, "pcs", f.d);
      if(!g) return;
      seen.add(f.key);
      const per = {}; NU_KEYS.forEach(k => per[k] = (Number(f.d[k]) || 0) * g / 100);
      out.push({c: {type: "ingredient", ref: f.key, name: i.name}, name: i.name, unit: Number(f.d.portion) > 0 ? "portion" : "pcs", qty: 1,
        amount: Number(f.d.portion) > 0 ? `1 portion (${Math.round(g)} g)` : `1 (${Math.round(g)} g)`, n: per});
    });
  }
  return out.filter(x => x.n.kcal >= 30);
}

// How well one serving fits what's left: protein and fibre count towards
// their gaps; going over the calories left or the sugar/sat/salt limits costs.
function nuGapScore(n, left){
  let s = 0;
  if(left.protein > 0) s += 3 * Math.min(n.protein, left.protein) / left.protein;
  if(left.fibre > 0) s += Math.min(n.fibre, left.fibre) / left.fibre;
  s += 0.15 * n.protein / Math.max(n.kcal, 1) * 10;              // protein per 100 kcal
  if(n.kcal > left.kcal) s -= 2 * (n.kcal - Math.max(left.kcal, 0)) / 100;
  ["sugar", "sat", "salt"].forEach(k => { if(left[k] !== null && n[k] > left[k]) s -= (n[k] - Math.max(left[k], 0)) / (k === "salt" ? 1 : 10); });
  return s;
}

function nuGapLeft(total){
  const t = nuData.targets || {};
  const left = {};
  left.kcal = (Number(t.kcal) || total.kcal + 600) - total.kcal;
  left.protein = Math.max(0, (Number(t.protein) || 0) - total.protein);
  left.fibre = Math.max(0, (Number(t.fibre) || 0) - total.fibre);
  ["sugar", "sat", "salt"].forEach(k => left[k] = Number(t[k]) ? Number(t[k]) - total[k] : null);
  return left;
}

function nuShowGap(){
  const total = nuDayTotal(nuDate);
  const left = nuGapLeft(total);
  const cands = nuGapCandidates();
  const ranked = cands.map(x => Object.assign({score: nuGapScore(x.n, left)}, x)).sort((a, b) => b.score - a.score);
  const top = ranked.filter(x => x.score > 0).slice(0, 5);
  // The best pair: the top pick, then the best fit for what it leaves.
  let pair = null;
  if(top.length >= 2 && (left.protein > 0 || left.fibre > 0)){
    const a = top[0];
    const after = nuGapLeft(nuAddTo(Object.assign({}, total), a.n));
    const b = ranked.filter(x => x !== a).map(x => Object.assign({}, x, {score: nuGapScore(x.n, after)})).sort((p, q) => q.score - p.score)[0];
    if(b && b.score > 0) pair = [a, b];
  }
  const leftBits = [`${nuFmt(Math.max(left.kcal, 0), "kcal")} left`];
  if(left.kcal < 0) leftBits[0] = `${nuFmt(-left.kcal, "kcal")} over`;
  if(left.protein > 0) leftBits.push(`${nuFmt(left.protein, "protein")} protein to go`);
  if(left.fibre > 0) leftBits.push(`${nuFmt(left.fibre, "fibre")} fibre to go`);
  ["sugar", "sat", "salt"].forEach(k => { if(left[k] !== null && left[k] < 0) leftBits.push(`${NU_SHORT[k]} already over`); });
  const nLine = n => `${nuFmt(n.kcal, "kcal")} · ${nuFmt(n.protein, "protein")} protein${n.fibre >= 1 ? ` · ${nuFmt(n.fibre, "fibre")} fibre` : ""}`;
  const done = left.protein <= 0 && left.fibre <= 0;
  nuOpen(`<h2>What fills the gap?</h2>
    <p class="nu-drv-head">${nuEsc(leftBits.join(" · "))}${nuDayEntries(nuDate).some(e => e.pending) ? `<br><small class="nu-tight">Counting tonight's planned dinner.</small>` : ""}</p>
    ${left.kcal <= 0 ? `<p class="hint">You're already at your calories for today, so nothing is suggested.</p>` : ""}
    ${done && left.kcal > 0 ? `<p class="hint">Protein and fibre are both hit for today.${left.kcal > 0 ? ` These fit the ${nuFmt(left.kcal, "kcal")} you have left without going over your limits.` : ""}</p>` : ""}
    ${pair ? `<div class="nu-sub-title">Best together</div>
      <div class="nu-gap-pair"><div><b>${nuEsc(pair[0].name)}</b> + <b>${nuEsc(pair[1].name)}</b>
        <small>${nuEsc(nLine(nuAddTo(nuAddTo(nuZero(), pair[0].n), pair[1].n)))}</small></div>
        <button type="button" class="btn-primary nu-gap-add">Add both</button></div>` : ""}
    ${left.kcal > 0 ? `<div class="nu-sub-title">On their own</div>` : ""}
    <div class="nu-results">${top.length ? top.map((x, i) => `<button type="button" class="nu-result" data-i="${i}"><span>${nuEsc(x.name)}</span>
      <small>${nuEsc(x.amount)} · ${nuEsc(nLine(x.n))}</small></button>`).join("")
      : left.kcal <= 0 ? "" : `<p class="nu-empty">Nothing saved fits well. Foods you scan or save, and cupboard items with a portion size, are what this picks from.</p>`}</div>
    <p class="hint">From your saved foods, bakes and what's in the cupboard. Tap one to choose how much.</p>
    <div class="modal-actions"><button type="button" class="btn-secondary" data-act="close">Close</button></div>`, box => {
    box.querySelector('[data-act="close"]').onclick = nuClose;
    box.querySelectorAll(".nu-results .nu-result").forEach(b => b.onclick = () => nuShowAmount(top[Number(b.dataset.i)].c, nuDefaultMeal()));
    const add = box.querySelector(".nu-gap-add");
    if(add) add.onclick = () => {
      nuUndoPoint("fill the gap");
      const meal = nuDefaultMeal() === "breakfast" ? "breakfast" : "snacks";
      pair.forEach(x => {
        const e = nuBuildEntry(x.c, x.unit, x.qty, null);
        if(e){ e.meal = meal; nuAddEntry(nuDate, e); }
      });
      nuClose(); renderFood();
    };
  });
}

/* ---------------- Modal ---------------- */

function nuModalEl(){ return document.getElementById("nuModal"); }
function nuOpen(html, wire){
  nuStopScan();
  const m = nuModalEl();
  const box = m.querySelector(".modal");
  box.innerHTML = html;
  m.classList.remove("hidden");
  box.scrollTop = 0;
  if(wire) wire(box);
}
function nuClose(){ nuStopScan(); nuModalEl().classList.add("hidden"); }
function nuMealSelect(meal){
  return `<select class="nu-meal-sel">${NU_MEALS.map(m => `<option value="${m}" ${m === meal ? "selected" : ""}>${NU_MEAL_LABEL[m]}</option>`).join("")}</select>`;
}
function nuPreview(n){ return `<div class="nu-preview">${nuEsc(nuLine(n, ["kcal", "protein", "carbs", "fat", "fibre"]))}<small>${nuEsc(nuLine(n, ["sugar", "sat", "salt"]).replace("saturates", "sat fat"))}</small></div>`; }

/* --- Add: search your foods --- */

function nuShowAdd(meal, query = ""){
  meal = meal || nuDefaultMeal();
  nuOpen(`<h2>Add to ${nuMealSelect(meal)}</h2>
    <p class="hint">${nuEsc(nuPretty(nuDate))}</p>
    <div class="nu-tools">
      <button type="button" data-act="scan">Scan barcode</button>
      <button type="button" data-act="label">Enter from label</button>
      <button type="button" data-act="quick">Quick calories</button>
    </div>
    <input type="search" class="nu-search" placeholder="Search your foods, combos, dinners, bakes" value="${nuEsc(query)}" autocomplete="off">
    <div class="nu-results"></div>
    <div class="modal-actions"><button type="button" class="btn-secondary" data-act="close">Close</button></div>`, box => {
    const input = box.querySelector(".nu-search");
    const getMeal = () => box.querySelector(".nu-meal-sel").value;
    const draw = () => {
      const q = nuNorm(input.value);
      let list;
      if(!q){
        const cands = nuCandidates();
        const combos = cands.filter(c => c.type === "combo").map(c => Object.assign({group: "Combos"}, c));
        const recent = nuRecent().map(r => Object.assign({group: "Recent"}, cands.find(c => c.type === r.type && c.ref === r.ref) || r));
        list = [...combos, ...recent];
      }else{
        // Combos, then your saved foods, then dinners, bakes and ingredients.
        const rank = {combo: 0, food: 1, dinner: 2, bake: 3, ingredient: 4};
        const words = q.split(" ");
        list = nuCandidates().filter(c => words.every(w => nuNorm(c.name).includes(w)))
          .sort((a, b) => (nuNorm(a.name).startsWith(q) ? 0 : 1) - (nuNorm(b.name).startsWith(q) ? 0 : 1) || rank[a.type] - rank[b.type])
          .slice(0, 40);
      }
      const res = box.querySelector(".nu-results");
      res.innerHTML = (list.length ? list.map((c, i) => (c.group && (i === 0 || list[i - 1].group !== c.group) ? `<div class="nu-sub-title">${c.group}</div>` : "") +
          `<button type="button" class="nu-result" data-i="${i}">
          <span>${nuEsc(c.name)}</span><small>${nuEsc(c.sub)}</small></button>`).join("")
        : `<p class="nu-empty">${q ? "Nothing saved matches." : "Foods you log will show here for one-tap adding."}</p>`) +
        (q.length >= 3 ? `<button type="button" class="nu-link nu-online-btn">Search Open Food Facts for “${nuEsc(input.value.trim())}”</button>` : "");
      res.querySelectorAll(".nu-result").forEach(b => b.onclick = () => nuShowAmount(list[Number(b.dataset.i)], getMeal()));
      const on = res.querySelector(".nu-online-btn");
      if(on) on.onclick = () => nuShowOnline(input.value.trim(), getMeal());
    };
    input.oninput = draw;
    draw();
    box.querySelector('[data-act="scan"]').onclick = () => nuShowScan(getMeal());
    box.querySelector('[data-act="label"]').onclick = () => nuShowFoodForm({}, getMeal());
    box.querySelector('[data-act="quick"]').onclick = () => nuShowQuick(getMeal());
    box.querySelector('[data-act="close"]').onclick = nuClose;
  });
}

/* --- How much? --- */

function nuShowAmount(c, meal){
  if(c.type === "dinner"){
    const din = typeof dnByName === "function" ? dnByName().get(c.ref) : null;
    if(din) return nuShowDinner({din, meal});
  }
  let title = c.name, units = [], extra = "", defaultQty = 1;
  if(c.type === "food"){
    const f = nuFood(c.ref);
    if(!f) return;
    title = nuFoodTitle(f);
    units.push({v: "serve", label: (f.serve && f.serve.label) || "serving", sub: f.serve && f.serve.g ? `${Math.round(f.serve.g)} g each` : ""});
    if(f.per100 || (f.serve && f.serve.g)) units.push({v: "g", label: "g"});
  }else if(c.type === "dinner"){
    units.push({v: "portion", label: "portion"});
  }else if(c.type === "bake"){
    units.push({v: "slice", label: "slice"});
    extra = `<div class="field"><label>This bake makes … slices</label><input type="number" class="nu-slices" min="1" step="1" inputmode="numeric" value="${nuBakeSlices(c.ref)}"></div>`;
  }else if(c.type === "ingredient"){
    const d = nuData.ingredients[c.ref];
    const portionG = Number(d.portion) > 0 ? Number(d.portion) : null;
    const pcsG = portionG ? null : nuGrams(c.ref, 1, "pcs", d);
    if(portionG) units.push({v: "portion", label: "portion", sub: `${portionG} g`});
    if(pcsG) units.push({v: "pcs", label: "each", sub: `${Math.round(pcsG)} g`});
    units.push({v: "g", label: "g"});
    defaultQty = portionG || pcsG ? 1 : 100;
  }else if(c.type === "combo"){
    return nuShowComboAdd(c.ref, meal);
  }

  nuOpen(`<h2>${nuEsc(title)}</h2>
    <div class="field"><label>Meal</label>${nuMealSelect(meal)}</div>
    <div class="nu-amount">
      <input type="number" class="nu-qty" min="0" step="any" inputmode="decimal" value="${defaultQty}">
      <select class="nu-unit">${units.map(u => `<option value="${u.v}">${nuEsc(u.label)}${u.sub ? ` (${nuEsc(u.sub)})` : ""}</option>`).join("")}</select>
    </div>
    <div class="nu-quick-qty">${[0.5, 1, 1.5, 2].map(q => `<button type="button" data-q="${q}">${q}</button>`).join("")}</div>
    ${extra}
    <div class="nu-prev-host"></div>
    <div class="modal-actions"><button type="button" class="btn-secondary" data-act="back">Back</button>
      <button type="button" class="btn-primary" data-act="ok">Add</button></div>`, box => {
    const qtyEl = box.querySelector(".nu-qty"), unitEl = box.querySelector(".nu-unit");
    const build = () => nuBuildEntry(c, unitEl.value, nuNum(qtyEl.value) || 0, box);
    const draw = () => { const e = build(); box.querySelector(".nu-prev-host").innerHTML = e ? nuPreview(nuEntryN(e)) : ""; };
    unitEl.onchange = () => {
      if(unitEl.value === "g" && (nuNum(qtyEl.value) || 0) < 10){
        const f = c.type === "food" ? nuFood(c.ref) : null;
        qtyEl.value = f && f.serve && f.serve.g ? Math.round(f.serve.g) : 100;
      }else if(unitEl.value !== "g" && (nuNum(qtyEl.value) || 0) >= 10) qtyEl.value = 1;
      draw();
    };
    qtyEl.oninput = draw;
    const sl = box.querySelector(".nu-slices");
    if(sl) sl.oninput = draw;
    box.querySelectorAll(".nu-quick-qty button").forEach(b => b.onclick = () => {
      const f = c.type === "food" ? nuFood(c.ref) : null;
      const gBase = f && f.serve && f.serve.g ? f.serve.g : c.type === "ingredient" && Number(nuData.ingredients[c.ref].portion) > 0 ? Number(nuData.ingredients[c.ref].portion) : 100;
      qtyEl.value = unitEl.value === "g" ? Math.round(Number(b.dataset.q) * gBase) : b.dataset.q;
      draw();
    });
    box.querySelector('[data-act="back"]').onclick = () => nuShowAdd(box.querySelector(".nu-meal-sel").value);
    box.querySelector('[data-act="ok"]').onclick = () => {
      const e = build();
      if(!e || !(e.qty > 0)) return;
      nuUndoPoint(`add ${e.name}`);
      if(c.type === "bake" && sl){
        const n = Math.round(nuNum(sl.value) || 0);
        if(n > 0 && n !== nuBakeSlices(c.ref)){ nuData.bakes[c.ref] = n; nuQueueSave("data", `${c.ref}: ${n} slices`); }
      }
      e.meal = box.querySelector(".nu-meal-sel").value;
      nuAddEntry(nuDate, e);
      nuClose();
      renderFood();
    };
    draw();
  });
}

function nuBuildEntry(c, unit, qty, box){
  if(c.type === "food"){
    const f = nuFood(c.ref);
    return {kind: "food", ref: f.id, name: nuFoodTitle(f), unit: unit === "g" ? "g" : ((f.serve && f.serve.label) || "serving"),
      qty, u: nuFoodUnitN(f, unit === "g" ? "g" : "serve")};
  }
  if(c.type === "dinner"){
    const d = dnByName().get(c.ref);
    return d ? {kind: "dinner", ref: d.name, name: d.name, unit: "portion", qty, u: nuDinnerPortion(d).n} : null;
  }
  if(c.type === "bake"){
    const r = recipes.find(x => x.name === c.ref);
    if(!r) return null;
    const slices = Math.round(nuNum(box && box.querySelector(".nu-slices") ? box.querySelector(".nu-slices").value : null) || nuBakeSlices(r.name));
    const whole = nuRecipeTotals(r.ingredients).n;
    return {kind: "bake", ref: r.name, name: r.name, unit: "slice", qty, u: nuScale(whole, 1 / Math.max(1, slices))};
  }
  if(c.type === "ingredient"){
    const d = nuData.ingredients[c.ref];
    const per = {}; NU_KEYS.forEach(k => per[k] = Number(d[k]) || 0);
    const g = unit === "pcs" ? nuGrams(c.ref, 1, "pcs", d) : unit === "portion" ? Number(d.portion) : 1;
    return {kind: "ingredient", ref: c.ref, name: c.name, unit: unit === "pcs" ? "each" : unit, qty, u: nuScale(per, g / 100)};
  }
  return null;
}

function nuShowComboAdd(id, meal){
  const combo = nuCombo(id);
  if(!combo) return;
  nuOpen(`<h2>${nuEsc(combo.name)}</h2>
    <div class="field"><label>Meal</label>${nuMealSelect(meal)}</div>
    <p class="hint">Untick anything you didn't have, or change an amount. Add a swap afterwards with +.</p>
    <div class="nu-combo-items">${combo.items.map((it, i) => {
      if(!nuComboItemOk(it)) return "";
      const n = nuScale(nuComboItemN(it), it.qty);
      return `<div class="nu-check"><label class="nu-check-l"><input type="checkbox" checked data-i="${i}"><span>${nuEsc(nuComboItemName(it))}<small>${nuFmt(n.kcal, "kcal")}</small></span></label>
        <input type="number" class="nu-combo-q" data-i="${i}" min="0" step="any" inputmode="decimal" value="${it.qty}"><span class="u">${nuEsc(nuComboItemUnit(it))}</span></div>`;
    }).join("")}</div>
    <div class="nu-prev-host"></div>
    <div class="modal-actions"><button type="button" class="btn-secondary" data-act="back">Back</button>
      <button type="button" class="btn-primary" data-act="ok">Add</button></div>`, box => {
    const chosen = () => [...box.querySelectorAll('.nu-combo-items input[type="checkbox"]:checked')].map(i => {
      const it = combo.items[Number(i.dataset.i)];
      const q = nuNum(box.querySelector(`.nu-combo-q[data-i="${i.dataset.i}"]`).value);
      return Object.assign({}, it, {qty: q === null ? it.qty : q});
    }).filter(it => nuComboItemOk(it) && it.qty > 0);
    const draw = () => { const t = nuZero(); chosen().forEach(it => nuAddTo(t, nuComboItemN(it), it.qty)); box.querySelector(".nu-prev-host").innerHTML = nuPreview(t); };
    box.querySelectorAll(".nu-combo-items input").forEach(i => { i.onchange = draw; i.oninput = draw; });
    box.querySelector('[data-act="back"]').onclick = () => nuShowAdd(box.querySelector(".nu-meal-sel").value);
    box.querySelector('[data-act="ok"]').onclick = () => {
      const items = chosen();
      if(!items.length) return;
      const m = box.querySelector(".nu-meal-sel").value;
      nuUndoPoint(`add ${combo.name}`);
      items.forEach(it => nuAddEntry(nuDate, nuComboEntry(it, m, combo.name), `Ate ${combo.name}`));
      nuClose();
      renderFood();
    };
    draw();
  });
}

/* --- A dinner: change what's in your portion --- */

// The recipe's ingredients for ONE portion.
function nuPortionIngs(din){
  const serves = Number(din.serves) || 1;
  return din.ingredients.filter(i => Number(i.quantity) > 0).map(i => ({
    name: i.name, unit: i.unit || "pcs",
    quantity: Math.round((i.perPortion ? Number(i.quantity) : Number(i.quantity) / serves) * 100) / 100}));
}

function nuIngsTotal(ings){ return nuRecipeTotals(ings.map(i => ({name: i.name, quantity: i.quantity, unit: i.unit})), 1); }

function nuUnitText(unit, q){
  if(unit === "pcs") return "pcs";
  if(["g", "ml", "kg", "l", "tsp", "tbsp", "cups"].includes(unit)) return unit;
  return q === 1 ? unit : (unit === "pinch" ? "pinches" : unit + "s");
}

// "no courgette · + spinach · rice 100 g"
function nuEditsText(base, ings){
  const key = n => nuCanon(n);
  const out = [];
  base.forEach(b => { if(!ings.some(i => key(i.name) === key(b.name))) out.push(`no ${b.name.toLowerCase()}`); });
  ings.forEach(i => {
    const b = base.find(x => key(x.name) === key(i.name));
    if(!b) out.push(`+ ${i.name.toLowerCase()}`);
    else if(Math.abs(b.quantity - i.quantity) > 1e-6 || b.unit !== i.unit) out.push(`${i.name.toLowerCase()} ${nuRound(i.quantity, "protein")} ${nuUnitText(i.unit, i.quantity)}`);
  });
  return out.join(" · ");
}

// opts: {din, meal, entry?, planned?}
function nuShowDinner(opts){
  const din = opts.din;
  const base = din ? nuPortionIngs(din) : [];
  let ings = JSON.parse(JSON.stringify(opts.entry && opts.entry.ings ? opts.entry.ings : base));
  const name = din ? din.name : opts.entry.name;
  const editing = !!opts.entry;
  nuOpen(`<h2>${nuEsc(name)}</h2>
    <div class="field"><label>Meal</label>${nuMealSelect(opts.meal || "dinner")}</div>
    <div class="nu-amount"><input type="number" class="nu-qty" min="0" step="any" inputmode="decimal" value="${editing ? opts.entry.qty : 1}"><span class="nu-unit-text">portion(s)</span></div>
    <div class="nu-sub-title">In one portion <button type="button" class="nu-link nu-reset hidden">Reset to the recipe</button></div>
    <div class="nu-cmp" role="group" aria-label="Compare ingredients by">${NU_KEYS.map(k => `<button type="button" class="nu-show-chip ${k === "kcal" ? "on" : ""}" data-cmp="${k}">${k === "kcal" ? "calories" : NU_SHORT[k]}</button>`).join("")}
      <button type="button" class="nu-link nu-all-btn" aria-pressed="false">Show everything</button></div>
    <div class="nu-ings"></div>
    <button type="button" class="nu-link nu-ing-add-btn">+ Add an ingredient</button>
    <div class="nu-ing-add hidden"><input type="search" class="nu-ing-search" placeholder="e.g. spinach" autocomplete="off"><div class="nu-results"></div></div>
    <div class="nu-prev-host"></div>
    <div class="modal-actions">${editing ? `<button type="button" class="btn-secondary nu-danger" data-act="del">Remove</button>` : `<button type="button" class="btn-secondary" data-act="back">Back</button>`}
      <button type="button" class="btn-primary" data-act="ok">${editing ? "Save" : opts.planned ? "Had it" : "Add"}</button></div>`, box => {
    const qtyEl = box.querySelector(".nu-qty");
    const draw = () => {
      const list = box.querySelector(".nu-ings");
      list.innerHTML = ings.map((i, k) => {
        return `<div class="nu-ing-row" data-row="${k}"><span class="n"><button type="button" class="nu-ing-name" aria-expanded="false">${nuEsc(i.name.replace(/^./, c => c.toUpperCase()))}</button><small></small><span class="nu-ing-bar"><i></i></span><span class="nu-ing-all hidden"></span></span>
          <input type="number" class="nu-ing-q" data-k="${k}" min="0" step="any" inputmode="decimal" value="${i.quantity}">
          <span class="u">${nuEsc(nuUnitText(i.unit, i.quantity))}</span>
          <button type="button" class="nu-ing-x" data-k="${k}" aria-label="Remove ${nuEsc(i.name)}">✕</button></div>`;
      }).join("") || `<p class="nu-empty">Nothing left. Add an ingredient or reset to the recipe.</p>`;
      list.querySelectorAll(".nu-ing-q").forEach(inp => inp.oninput = () => {
        const i = ings[Number(inp.dataset.k)];
        i.quantity = nuNum(inp.value) || 0;
        rows();
        preview();
      });
      list.querySelectorAll(".nu-ing-x").forEach(b => b.onclick = () => { ings.splice(Number(b.dataset.k), 1); draw(); });
      // Tap a name to see everything in that ingredient, at its amount.
      list.querySelectorAll(".nu-ing-name").forEach(b => b.onclick = () => {
        const all = b.parentNode.querySelector(".nu-ing-all");
        all.classList.toggle("hidden");
        b.setAttribute("aria-expanded", String(!all.classList.contains("hidden")));
      });
      if(showAll) list.querySelectorAll(".nu-ing-all").forEach(x => x.classList.remove("hidden"));
      rows();
      sortRows();
      box.querySelector(".nu-reset").classList.toggle("hidden", !din || !nuEditsText(base, ings));
      preview();
    };
    // Each row: its amount of the nutrient being compared, its share of the
    // portion, and a bar against the biggest one (which is shown in bold).
    let cmp = "kcal", showAll = false;
    const rows = () => {
      const each = ings.map(i => {
        const f = nuIngredient(i.name), g = f ? nuGrams(i.name, i.quantity, i.unit, f.d) : null;
        return f && g !== null ? nuScale(f.d, g / 100) : null;
      });
      const vals = each.map(n => n ? n[cmp] : null);
      const total = vals.reduce((s, v) => s + (v || 0), 0), max = Math.max(0, ...vals.map(v => v || 0));
      box.querySelectorAll(".nu-ing-row").forEach(row => {
        const k = Number(row.dataset.row), v = vals[k];
        row.querySelector("small").textContent = v === null ? "not counted"
          : `${nuFmt(v, cmp)}${cmp === "kcal" ? "" : " " + NU_SHORT[cmp]}${total > 0 ? ` · ${Math.round(v / total * 100)}%` : ""}`;
        row.querySelector(".nu-ing-bar i").style.width = `${max > 0 && v ? (v / max * 100).toFixed(1) : 0}%`;
        row.classList.toggle("big", max > 0 && v === max);
        const n = each[k];
        row.querySelector(".nu-ing-all").innerHTML = n ? NU_KEYS.map(x =>
          `<span${x === cmp ? ' class="on"' : ""}><b>${nuEsc(x === "kcal" ? "Kcal" : NU_LABEL[x])}</b> ${nuEsc(x === "kcal" ? String(Math.round(n[x])) : nuFmt(n[x], x))}</span>`).join("") : "No nutrition data";
      });
    };
    box.querySelector(".nu-all-btn").onclick = ev => {
      showAll = !showAll;
      ev.target.textContent = showAll ? "Hide details" : "Show everything";
      ev.target.setAttribute("aria-pressed", String(showAll));
      box.querySelectorAll(".nu-ing-all").forEach(x => x.classList.toggle("hidden", !showAll));
      box.querySelectorAll(".nu-ing-name").forEach(b => b.setAttribute("aria-expanded", String(showAll)));
    };
    // Largest first for the nutrient being compared. Rows are only reordered
    // when the list is drawn or a nutrient is picked, not while you type.
    const sortRows = () => {
      const list = box.querySelector(".nu-ings");
      const val = row => { const i = ings[Number(row.dataset.row)], f = i && nuIngredient(i.name), g = f ? nuGrams(i.name, i.quantity, i.unit, f.d) : null;
        return f && g !== null ? (Number(f.d[cmp]) || 0) * g / 100 : -1; };
      [...list.querySelectorAll(".nu-ing-row")].map(r => [r, val(r)]).sort((a, b) => b[1] - a[1]).forEach(([r]) => list.appendChild(r));
    };
    box.querySelectorAll("[data-cmp]").forEach(b => b.onclick = () => {
      cmp = b.dataset.cmp;
      box.querySelectorAll("[data-cmp]").forEach(x => x.classList.toggle("on", x === b));
      rows();
      sortRows();
    });
    const preview = () => {
      const r = nuIngsTotal(ings);
      box.querySelector(".nu-prev-host").innerHTML = nuPreview(nuScale(r.n, nuNum(qtyEl.value) || 0)) +
        (r.missing.length ? `<p class="nu-recipe-miss">${nuEsc(nuMissingText(r.missing))}</p>` : "");
      box.querySelector(".nu-reset").classList.toggle("hidden", !din || !nuEditsText(base, ings));
    };
    qtyEl.oninput = preview;
    box.querySelector(".nu-reset").onclick = () => { ings = JSON.parse(JSON.stringify(base)); draw(); };

    // Adding an ingredient: anything with nutrition data.
    const addBox = box.querySelector(".nu-ing-add"), search = box.querySelector(".nu-ing-search");
    box.querySelector(".nu-ing-add-btn").onclick = () => { addBox.classList.toggle("hidden"); search.focus(); drawSearch(); };
    const drawSearch = () => {
      const q = nuNorm(search.value);
      const keys = Object.keys(nuData.ingredients).filter(k => !q || q.split(" ").every(w => k.includes(w))).sort().slice(0, q ? 20 : 8);
      const res = addBox.querySelector(".nu-results");
      res.innerHTML = keys.map(k => {
        const d = nuData.ingredients[k];
        const def = Number(d.portion) > 0 ? `1 portion (${d.portion} g)` : nuGrams(k, 1, "pcs", d) ? `1 each (${Math.round(nuGrams(k, 1, "pcs", d))} g)` : "100 g";
        return `<button type="button" class="nu-result" data-k="${nuEsc(k)}"><span>${nuEsc(k.replace(/^./, c => c.toUpperCase()))}</span><small>Adds ${nuEsc(def)}</small></button>`;
      }).join("") || `<p class="nu-empty">No ingredient with that name. Add it under Ingredient nutrition first.</p>`;
      res.querySelectorAll(".nu-result").forEach(b => b.onclick = () => {
        const k = b.dataset.k, d = nuData.ingredients[k];
        const label = k.replace(/^./, c => c.toUpperCase());
        const existing = ings.find(i => nuCanon(i.name) === nuCanon(k));
        if(!existing){
          if(Number(d.portion) > 0) ings.push({name: label, quantity: Number(d.portion), unit: "g"});
          else if(nuGrams(k, 1, "pcs", d)) ings.push({name: label, quantity: 1, unit: "pcs"});
          else ings.push({name: label, quantity: 100, unit: "g"});
        }
        search.value = "";
        addBox.classList.add("hidden");
        draw();
        const idx = ings.findIndex(i => nuCanon(i.name) === nuCanon(k));
        const row = box.querySelector(`.nu-ing-row[data-row="${idx}"]`);
        if(row){ row.scrollIntoView({block: "nearest"}); row.querySelector(".nu-ing-q").select(); }
      });
    };
    search.oninput = drawSearch;

    if(!editing) box.querySelector('[data-act="back"]').onclick = () => opts.planned ? nuClose() : nuShowAdd(box.querySelector(".nu-meal-sel").value);
    else box.querySelector('[data-act="del"]').onclick = () => {
      const day = nuDay(nuDate, false);
      nuUndoPoint(`remove ${name}`);
      day.entries = day.entries.filter(x => x !== opts.entry);
      nuSaveDay(nuDate, `Remove ${name}`);
      nuClose(); renderFood();
    };
    box.querySelector('[data-act="ok"]').onclick = () => {
      const qty = nuNum(qtyEl.value);
      if(!(qty > 0)) return;
      const clean = ings.filter(i => i.quantity > 0);
      const edits = din ? nuEditsText(base, clean) : (opts.entry.edits || "");
      const fields = {meal: box.querySelector(".nu-meal-sel").value, qty, u: nuIngsTotal(clean).n};
      if(edits){ fields.ings = clean; fields.edits = edits; }
      nuUndoPoint(editing ? `change ${name}` : `add ${name}`);
      if(editing){
        Object.assign(opts.entry, fields);
        if(!edits){ delete opts.entry.ings; delete opts.entry.edits; }
        nuSaveDay(nuDate, `Change ${name}`);
      }else{
        nuAddEntry(nuDate, Object.assign({kind: "dinner", ref: din.name, name: din.name, unit: "portion"}, fields, opts.planned ? {planned: true} : {}),
          `Ate ${din.name}`);
        if(opts.planned) nuDay(nuDate, true).auto = "logged";
      }
      nuClose(); renderFood();
    };
    draw();
  });
}

/* --- Edit a logged entry --- */

function nuShowEntry(id){
  const day = nuDay(nuDate, false);
  const e = day && day.entries.find(x => x.id === id);
  if(!e) return;
  if(e.kind === "dinner"){
    const din = typeof dnByName === "function" ? dnByName().get(e.ref) : null;
    if(din || e.ings) return nuShowDinner({din, entry: e, meal: e.meal});
  }
  nuOpen(`<h2>${nuEsc(e.name)}</h2>
    <div class="field"><label>Meal</label>${nuMealSelect(e.meal)}</div>
    <div class="nu-amount"><input type="number" class="nu-qty" min="0" step="any" inputmode="decimal" value="${e.qty}"><span class="nu-unit-text">${nuEsc(e.unit)}</span></div>
    <div class="nu-prev-host"></div>
    <div class="modal-actions"><button type="button" class="btn-secondary nu-danger" data-act="del">Remove</button>
      <button type="button" class="btn-primary" data-act="ok">Save</button></div>`, box => {
    const qtyEl = box.querySelector(".nu-qty");
    const draw = () => { box.querySelector(".nu-prev-host").innerHTML = nuPreview(nuScale(e.u, nuNum(qtyEl.value) || 0)); };
    qtyEl.oninput = draw;
    box.querySelector('[data-act="del"]').onclick = () => {
      nuUndoPoint(`remove ${e.name}`);
      day.entries = day.entries.filter(x => x.id !== id);
      nuSaveDay(nuDate, `Remove ${e.name}`);
      nuClose(); renderFood();
    };
    box.querySelector('[data-act="ok"]').onclick = () => {
      const q = nuNum(qtyEl.value);
      if(!(q > 0)) return;
      nuUndoPoint(`change ${e.name}`);
      e.qty = q;
      e.meal = box.querySelector(".nu-meal-sel").value;
      nuSaveDay(nuDate, `Change ${e.name}`);
      nuClose(); renderFood();
    };
    draw();
  });
}

/* --- Quick calories (one-off, not saved) --- */

function nuShowQuick(meal){
  nuOpen(`<h2>Quick add</h2><p class="hint">A one-off without saving it to My foods.</p>
    <div class="field"><label>Meal</label>${nuMealSelect(meal)}</div>
    <div class="field"><label>What was it?</label><input type="text" class="nu-q-name" placeholder="e.g. Coffee shop flapjack"></div>
    <div class="nu-grid2">
      <div class="field"><label>Calories (kcal)</label><input type="number" class="nu-q-kcal" inputmode="decimal"></div>
      <div class="field"><label>Protein (g)</label><input type="number" class="nu-q-protein" inputmode="decimal"></div>
    </div>
    <div class="modal-actions"><button type="button" class="btn-secondary" data-act="back">Back</button>
      <button type="button" class="btn-primary" data-act="ok">Add</button></div>`, box => {
    box.querySelector('[data-act="back"]').onclick = () => nuShowAdd(box.querySelector(".nu-meal-sel").value);
    box.querySelector('[data-act="ok"]').onclick = () => {
      const kcal = nuNum(box.querySelector(".nu-q-kcal").value);
      if(kcal === null) return;
      const u = nuZero(); u.kcal = kcal; u.protein = nuNum(box.querySelector(".nu-q-protein").value) || 0;
      const name = box.querySelector(".nu-q-name").value.trim() || "Quick add";
      nuUndoPoint(`add ${name}`);
      nuAddEntry(nuDate, {meal: box.querySelector(".nu-meal-sel").value, kind: "quick", name, unit: "item", qty: 1, u});
      nuClose(); renderFood();
    };
  });
}

/* --- Scan a barcode --- */

function nuShowScan(meal){
  nuOpen(`<h2>Scan a barcode</h2>
    <div class="nu-video-wrap"><video class="nu-video" playsinline muted autoplay></video><div class="nu-frame"></div></div>
    <p class="hint nu-scan-msg">Starting the camera…</p>
    <label class="nu-photo-btn">Take a photo of the barcode instead<input type="file" accept="image/*" capture="environment" hidden></label>
    <div class="nu-code-row"><input type="text" class="nu-code" inputmode="numeric" placeholder="Or type the number under the barcode">
      <button type="button" data-act="lookup">Look up</button></div>
    <div class="modal-actions"><button type="button" class="btn-secondary" data-act="back">Back</button></div>`, async box => {
    const msg = t => { const el = box.querySelector(".nu-scan-msg"); if(el) el.textContent = t; };
    box.querySelector('[data-act="back"]').onclick = () => nuShowAdd(meal);
    box.querySelector('[data-act="lookup"]').onclick = () => {
      const code = box.querySelector(".nu-code").value.replace(/\D/g, "");
      if(code.length >= 6) nuHandleCode(code, meal);
    };
    box.querySelector('input[type="file"]').onchange = async ev => {
      const file = ev.target.files && ev.target.files[0];
      if(!file) return;
      nuStopScan();
      msg("Reading the photo…");
      try{
        const code = await nuDecodePhoto(file);
        if(code) nuHandleCode(code, meal);
        else msg("Couldn't find a barcode in that photo. Try again closer up, with the barcode flat and in focus, or type the number.");
      }catch(e){ msg(e.message || "Couldn't read that photo."); }
    };
    if(!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia){
      msg("Live camera isn't available here. Take a photo instead, or type the number.");
      box.querySelector(".nu-video-wrap").classList.add("hidden");
      return;
    }
    try{
      await nuLoadZXing();
      if(nuModalEl().classList.contains("hidden") || !box.contains(box.querySelector(".nu-video"))) return;
      const video = box.querySelector(".nu-video");
      const scanner = await nuStartLiveScan(video, code => {
        if(nuScanReader !== scanner) return;
        nuStopScan();
        if(navigator.vibrate) navigator.vibrate(60);
        nuHandleCode(code, meal);
      });
      if(!box.isConnected || nuModalEl().classList.contains("hidden")){ scanner.reset(); return; }
      nuScanReader = scanner;
      msg("Hold the barcode inside the box, about a hand's width away.");
    }catch(e){
      nuStopScan();
      box.querySelector(".nu-video-wrap").classList.add("hidden");
      msg(/Permission|NotAllowed/i.test(String(e && (e.name || e.message))) ?
        "Camera access was blocked. Allow it in Settings › Safari › Camera, or take a photo instead." :
        "Couldn't start the camera. Take a photo instead, or type the number.");
    }
  });
}

async function nuHandleCode(code, meal){
  code = String(code).replace(/\D/g, "");
  const local = nuData.foods.find(f => f.barcode === code);
  if(local) return nuShowAmount({type: "food", ref: local.id, name: nuFoodTitle(local)}, meal);
  nuOpen(`<h2>Looking up ${nuEsc(code)}…</h2><p class="hint">Checking Open Food Facts.</p>`);
  let p = null, failed = false;
  try{ p = await nuOffProduct(code); }catch(e){ failed = true; }
  if(nuModalEl().classList.contains("hidden")) return;
  if(p && p.name) nuShowFoodForm(Object.assign({source: "off"}, p), meal);
  else nuShowFoodForm({barcode: code, notice: failed ? "Couldn't reach Open Food Facts. Enter the details from the label." :
    "This barcode isn't on Open Food Facts yet. Enter the details from the label and it'll be saved for next time."}, meal);
}

/* --- Search Open Food Facts by name --- */

function nuShowOnline(q, meal){
  nuOpen(`<h2>Open Food Facts</h2><p class="hint">Searching UK products for “${nuEsc(q)}”…</p>
    <div class="nu-results"></div>
    <div class="modal-actions"><button type="button" class="btn-secondary" data-act="back">Back</button></div>`, async box => {
    box.querySelector('[data-act="back"]').onclick = () => nuShowAdd(meal, q);
    let list = [];
    try{ list = await nuOffSearch(q); }
    catch(e){ box.querySelector(".hint").textContent = "Couldn't reach Open Food Facts. Try again, or enter the label by hand."; return; }
    if(!box.isConnected) return;
    box.querySelector(".hint").textContent = list.length ? "Pick the closest match. You can check the numbers against the pack next." : "No matches. Try fewer words, or enter the label by hand.";
    const res = box.querySelector(".nu-results");
    res.innerHTML = list.map((p, i) => `<button type="button" class="nu-result" data-i="${i}"><span>${nuEsc(p.name)}</span>
      <small>${nuEsc([p.brand, p.quantityText, p.per100.kcal !== null ? `${Math.round(p.per100.kcal)} kcal per 100 g` : ""].filter(Boolean).join(" · "))}</small></button>`).join("");
    res.querySelectorAll(".nu-result").forEach(b => b.onclick = () => nuShowFoodForm(Object.assign({source: "off"}, list[Number(b.dataset.i)]), meal));
  });
}

/* --- Enter or check a food's label --- */

// pre: {id?, name, brand, barcode, per100, packG, servingG, servingText, notice, source}
function nuShowFoodForm(pre, meal, opts = {}){
  pre = pre || {};
  const editing = pre.id ? nuFood(pre.id) : null;
  const serveG = editing ? (editing.serve && editing.serve.g) : (pre.packG || pre.servingG || null);
  const serveLabel = editing ? ((editing.serve && editing.serve.label) || "serving") : (pre.packG ? "pack" : pre.servingG ? "serving" : "pack");
  const per100 = editing ? editing.per100 : pre.per100;
  const mode = per100 ? "100" : "serve";
  const vals = mode === "100" ? per100 : (editing ? editing.per : null);
  const sizeHint = pre.packG && pre.servingG && pre.packG !== pre.servingG ? `Pack ${Math.round(pre.packG)} g · serving ${Math.round(pre.servingG)} g` :
    (pre.quantityText || pre.servingText || "");
  const showSize = sizeHint && sizeHint.replace(/\s/g, "") !== `${Math.round(serveG || 0)}g`;
  nuOpen(`<h2>${editing ? "Edit food" : pre.source === "off" ? "Check the details" : "Enter from the label"}</h2>
    ${pre.notice ? `<p class="hint">${nuEsc(pre.notice)}</p>` : pre.source === "off" ? `<p class="hint">From Open Food Facts. Check it against the pack; anything blank wasn't listed.</p>` : ""}
    <div class="field"><label>Name</label><input type="text" class="nu-f-name" value="${nuEsc(editing ? editing.name : pre.name || "")}" placeholder="e.g. Chicken & Bacon Sandwich"></div>
    <div class="field"><label>Brand or shop (optional)</label><input type="text" class="nu-f-brand" value="${nuEsc(editing ? editing.brand || "" : pre.brand || "")}" placeholder="e.g. Tesco"></div>
    <div class="nu-grid2">
      <div class="field"><label>You eat it by the</label><select class="nu-f-label">${NU_SERVE_LABELS.map(l => `<option ${l === serveLabel ? "selected" : ""}>${l}</option>`).join("")}</select></div>
      <div class="field"><label>Weight of one (g)</label><input type="number" class="nu-f-g" inputmode="decimal" value="${serveG ? Math.round(serveG * 10) / 10 : ""}" placeholder="e.g. 180"></div>
    </div>
    ${showSize ? `<p class="hint nu-tight">On the pack: ${nuEsc(sizeHint)}</p>` : ""}
    <div class="chips nu-mode">
      <button type="button" class="chip ${mode === "100" ? "active" : ""}" data-mode="100">Values per 100 g</button>
      <button type="button" class="chip ${mode === "serve" ? "active" : ""}" data-mode="serve">Values per pack/serving</button>
    </div>
    <div class="nu-grid2 nu-vals">${NU_KEYS.map(k => `<div class="field"><label>${NU_LABEL[k]} (${k === "kcal" ? "kcal" : "g"})</label>
      <input type="number" class="nu-f-v" data-k="${k}" inputmode="decimal" step="any" value="${vals && vals[k] !== null && vals[k] !== undefined ? nuRound(Number(vals[k]), k) : ""}"></div>`).join("")}</div>
    <p class="error-text nu-f-err"></p>
    <div class="modal-actions"><button type="button" class="btn-secondary" data-act="back">${editing ? "Cancel" : "Back"}</button>
      <button type="button" class="btn-primary" data-act="ok">${editing ? "Save" : "Save & choose amount"}</button></div>`, box => {
    let m = mode;
    box.querySelectorAll(".nu-mode .chip").forEach(c => c.onclick = () => {
      if(c.dataset.mode === m) return;
      // Convert what's already typed, so switching doesn't mix up the two.
      const g = nuNum(box.querySelector(".nu-f-g").value);
      if(g > 0){
        const f = c.dataset.mode === "serve" ? g / 100 : 100 / g;
        box.querySelectorAll(".nu-f-v").forEach(i => { const x = nuNum(i.value); if(x !== null) i.value = nuRound(x * f, i.dataset.k); });
      }
      m = c.dataset.mode;
      box.querySelectorAll(".nu-mode .chip").forEach(x => x.classList.toggle("active", x === c));
    });
    box.querySelector('[data-act="back"]').onclick = () => opts.back ? opts.back() : editing ? nuShowFoods() : nuShowAdd(meal);
    box.querySelector('[data-act="ok"]').onclick = () => {
      const err = t => { const el = box.querySelector(".nu-f-err"); el.textContent = t; el.style.display = "block"; };
      const name = box.querySelector(".nu-f-name").value.trim();
      if(!name) return err("Give it a name.");
      const g = nuNum(box.querySelector(".nu-f-g").value);
      const v = {};
      let any = false;
      box.querySelectorAll(".nu-f-v").forEach(i => { const x = nuNum(i.value); v[i.dataset.k] = x === null ? 0 : x; if(x !== null) any = true; });
      if(!any || v.kcal === 0 && !box.querySelector('.nu-f-v[data-k="kcal"]').value) return err("Fill in at least the calories.");
      let food;
      if(m === "100"){
        food = {per100: v, serve: {label: box.querySelector(".nu-f-label").value, g: g || 100}};
        food.per = nuScale(v, food.serve.g / 100);
        if(!g) food.serve.label = "100 g";
      }else{
        food = {per: v, serve: {label: box.querySelector(".nu-f-label").value, g: g || null}, per100: g ? nuScale(v, 100 / g) : null};
      }
      Object.assign(food, {name, brand: box.querySelector(".nu-f-brand").value.trim(), barcode: editing ? editing.barcode || "" : pre.barcode || ""});
      nuUndoPoint(editing ? `edit ${name}` : `save ${name}`);
      if(editing){
        Object.assign(editing, food);
        nuQueueSave("data", `Edit food: ${name}`);
        nuOfferUpdatePast(nuPastEntries(e => e.kind === "food" && e.ref === editing.id), nuFoodTitle(editing), e => {
          e.u = nuFoodUnitN(editing, e.unit === "g" ? "g" : "serve");
          e.name = nuFoodTitle(editing);
          if(e.unit !== "g") e.unit = (editing.serve && editing.serve.label) || "serving";
        });
        return nuShowFoods();
      }
      food.id = nuId();
      if(pre.source === "off") food.src = "off";
      nuData.foods.push(food);
      nuQueueSave("data", `Save food: ${name}`);
      nuShowAmount({type: "food", ref: food.id, name}, meal);
    };
  });
}

/* --- Targets --- */

function nuShowTargets(){
  const t = nuData.targets || {};
  nuOpen(`<h2>Daily targets</h2>
    <p class="hint">Leave any blank to just track it. Sugar, saturates and salt are upper limits; the rest are goals to reach.</p>
    <div class="nu-grid2">${NU_KEYS.map(k => `<div class="field"><label>${NU_LABEL[k]}${NU_LIMIT[k] ? " (max)" : ""} (${k === "kcal" ? "kcal" : "g"})</label>
      <input type="number" class="nu-t" data-k="${k}" inputmode="decimal" step="any" value="${t[k] || ""}"></div>`).join("")}</div>
    <div class="modal-actions"><button type="button" class="btn-secondary" data-act="close">Cancel</button>
      <button type="button" class="btn-primary" data-act="ok">Save</button></div>`, box => {
    box.querySelector('[data-act="close"]').onclick = nuClose;
    box.querySelector('[data-act="ok"]').onclick = () => {
      const nt = {};
      box.querySelectorAll(".nu-t").forEach(i => { const x = nuNum(i.value); if(x > 0) nt[i.dataset.k] = x; });
      nuUndoPoint("targets");
      nuData.targets = nt;
      nuQueueSave("data", "Update food targets");
      nuClose(); renderFood();
    };
  });
}

/* --- My foods and combos --- */

function nuShowFoods(){
  const foods = nuData.foods.slice().sort((a, b) => nuFoodTitle(a).localeCompare(nuFoodTitle(b)));
  nuOpen(`<h2>My foods &amp; combos</h2>
    <div class="nu-sub-title">Combos</div>
    ${nuData.combos.length ? nuData.combos.map(c => `<div class="nu-list-row"><div><b>${nuEsc(c.name)}</b>
      <small>${nuEsc(c.items.map(it => it.ing ? nuComboItemName(it) : nuFood(it.food) ? nuFood(it.food).name : "?").join(" + "))} · ${nuFmt(nuComboTotal(c).kcal, "kcal")}</small></div>
      <button type="button" class="nu-mini" data-combo-del="${c.id}">Delete</button></div>`).join("")
      : `<p class="nu-empty">Log the parts of a meal deal once, then tap “Save lunch as a combo” on the Food tab. Or build one here.</p>`}
    <button type="button" class="nu-link" data-act="newcombo">+ New combo</button>
    <div class="nu-sub-title">Foods</div>
    ${foods.length ? foods.map(f => `<div class="nu-list-row"><div><b>${nuEsc(nuFoodTitle(f))}</b>
      <small>${nuEsc(nuServeText(f))} · ${nuFmt((f.per || {}).kcal || 0, "kcal")}${f.barcode ? " · barcode saved" : ""}</small></div>
      <button type="button" class="nu-mini" data-food-edit="${f.id}">Edit</button><button type="button" class="nu-mini" data-food-del="${f.id}">Delete</button></div>`).join("")
      : `<p class="nu-empty">Nothing saved yet. Scanned and entered foods appear here.</p>`}
    <button type="button" class="nu-link" data-act="newfood">+ New food from a label</button>
    <div class="modal-actions"><button type="button" class="btn-secondary" data-act="close">Done</button></div>`, box => {
    box.querySelector('[data-act="close"]').onclick = () => { nuClose(); renderFood(); };
    box.querySelector('[data-act="newcombo"]').onclick = () => nuShowComboBuilder();
    box.querySelector('[data-act="newfood"]').onclick = () => nuShowFoodForm({}, nuDefaultMeal(), {back: nuShowFoods});
    box.querySelectorAll("[data-food-edit]").forEach(b => b.onclick = () => nuShowFoodForm({id: b.dataset.foodEdit}, nuDefaultMeal()));
    box.querySelectorAll("[data-food-del]").forEach(b => b.onclick = () => {
      const f = nuFood(b.dataset.foodDel);
      const inCombo = nuData.combos.filter(c => c.items.some(it => it.food === f.id));
      if(!confirm(`Delete ${nuFoodTitle(f)}?${inCombo.length ? ` It's also removed from ${inCombo.map(c => c.name).join(", ")}.` : ""} Days you've already logged keep their numbers.`)) return;
      nuUndoPoint(`delete ${f.name}`);
      nuData.foods = nuData.foods.filter(x => x !== f);
      nuData.combos.forEach(c => c.items = c.items.filter(it => it.food !== f.id));
      nuData.combos = nuData.combos.filter(c => c.items.length);
      nuQueueSave("data", `Delete food: ${f.name}`);
      nuShowFoods();
    });
    box.querySelectorAll("[data-combo-del]").forEach(b => b.onclick = () => {
      const c = nuCombo(b.dataset.comboDel);
      if(!confirm(`Delete the combo ${c.name}? The foods in it stay saved.`)) return;
      nuUndoPoint(`delete ${c.name}`);
      nuData.combos = nuData.combos.filter(x => x !== c);
      nuQueueSave("data", `Delete combo: ${c.name}`);
      nuShowFoods();
    });
  });
}

function nuShowComboBuilder(){
  if(!nuData.foods.length){ alert("Save some foods first (scan or enter them), then combine them here."); return; }
  const foods = nuData.foods.slice().sort((a, b) => nuFoodTitle(a).localeCompare(nuFoodTitle(b)));
  nuOpen(`<h2>New combo</h2>
    <div class="field"><label>Name</label><input type="text" class="nu-c-name" placeholder="e.g. Meal deal – usual"></div>
    <div class="nu-combo-items">${foods.map(f => `<label class="nu-check"><input type="checkbox" value="${f.id}"><span>${nuEsc(nuFoodTitle(f))}<small>${nuEsc(nuServeText(f))}</small></span></label>`).join("")}</div>
    <div class="modal-actions"><button type="button" class="btn-secondary" data-act="back">Back</button>
      <button type="button" class="btn-primary" data-act="ok">Save combo</button></div>`, box => {
    box.querySelector('[data-act="back"]').onclick = nuShowFoods;
    box.querySelector('[data-act="ok"]').onclick = () => {
      const name = box.querySelector(".nu-c-name").value.trim();
      const ids = [...box.querySelectorAll(".nu-combo-items input:checked")].map(i => i.value);
      if(!name || ids.length < 2){ alert("Give it a name and tick at least two foods."); return; }
      nuUndoPoint(`combo ${name}`);
      nuData.combos.push({id: nuId(), name, items: ids.map(id => ({food: id, qty: 1, unit: "serve"}))});
      nuQueueSave("data", `New combo: ${name}`);
      nuShowFoods();
    };
  });
}

function nuSaveMealAsCombo(meal){
  const day = nuDay(nuDate, false);
  const items = (day ? day.entries : []).filter(e => e.meal === meal && nuComboable(e));
  if(items.length < 2) return;
  const name = prompt("Name this combo (e.g. Meal deal – chicken club)", items.map(e => e.kind === "food" ? nuFood(e.ref).name : e.name).join(" + ").slice(0, 60));
  if(!name || !name.trim()) return;
  nuUndoPoint(`combo ${name}`);
  nuData.combos.push({id: nuId(), name: name.trim(), items: items.map(e => e.kind === "ingredient"
    ? {ing: e.ref, qty: e.qty, unit: e.unit === "each" || e.unit === "portion" ? e.unit : "g"}
    : {food: e.ref, qty: e.qty, unit: e.unit === "g" ? "g" : "serve"})});
  items.forEach(e => e.combo = name.trim());
  nuQueueSave("data", `New combo: ${name.trim()}`);
  nuSaveDay(nuDate, `Combo: ${name.trim()}`);
  renderFood();
}

/* --- Ingredient nutrition (for dinners and bakes) --- */

// Every ingredient used by a dinner or bake, with the units it's used in.
function nuUsedIngredients(){
  const map = new Map();
  const add = (name, unit, where) => {
    const key = nuCanon(name);
    if(!map.has(key)) map.set(key, {name, units: new Set(), where: new Set()});
    const e = map.get(key);
    if(unit) e.units.add(unit);
    e.where.add(where);
  };
  if(typeof dnData !== "undefined") dnData.dinners.forEach(d => d.ingredients.forEach(i => { if(Number(i.quantity)) add(i.name, i.unit, d.name); }));
  if(typeof recipes !== "undefined") recipes.forEach(r => (r.ingredients || []).forEach(i => add(i.name, i.unit, r.name)));
  return [...map.values()].map(e => {
    const f = nuIngredient(e.name);
    const needs = f ? [...e.units].filter(u => nuGrams(e.name, 1, u, f.d) === null) : [];
    return Object.assign(e, {f, needs, status: !f ? "missing" : needs.length ? "weight" : (f.d.src === "est" ? "est" : "ok")});
  }).sort((a, b) => a.name.localeCompare(b.name));
}

function nuShowData(){
  const list = nuUsedIngredients();
  const missing = list.filter(e => e.status === "missing").length;
  const weight = list.filter(e => e.status === "weight").length;
  const est = list.filter(e => e.status === "est").length;
  const label = {missing: "No data yet", weight: "Needs a weight", est: "Typical values", ok: "Your values"};
  nuOpen(`<h2>Ingredient nutrition</h2>
    <p class="hint">Used to work out your dinners and bakes. “Typical values” are standard UK figures I filled in; tap one to swap in the numbers from your own packet.
      ${missing || weight ? `<b>${missing ? `${missing} without data` : ""}${missing && weight ? ", " : ""}${weight ? `${weight} need a weight` : ""}.</b>` : ""}</p>
    <input type="search" class="nu-search" placeholder="Filter ingredients" autocomplete="off">
    <div class="nu-data-list">${list.map((e, i) => `<button type="button" class="nu-result nu-data-${e.status}" data-i="${i}">
      <span>${nuEsc(e.name.replace(/^./, c => c.toUpperCase()))}</span>
      <small>${label[e.status]}${e.status === "weight" ? `: 1 ${nuEsc(e.needs.join(", 1 "))}` : ""}${e.f ? ` · ${Math.round(Number(e.f.d.kcal) || 0)} kcal per 100 g` : ""} · ${e.where.size} recipe${e.where.size === 1 ? "" : "s"}</small></button>`).join("")}</div>
    <div class="modal-actions"><button type="button" class="btn-secondary" data-act="close">Done</button></div>`, box => {
    box.querySelector('[data-act="close"]').onclick = () => { nuClose(); renderFood(); };
    box.querySelectorAll(".nu-data-list .nu-result").forEach(b => b.onclick = () => nuShowIngredient(list[Number(b.dataset.i)]));
    const input = box.querySelector(".nu-search");
    input.oninput = () => {
      const q = nuNorm(input.value);
      box.querySelectorAll(".nu-data-list .nu-result").forEach(b => b.classList.toggle("hidden", !!q && !nuNorm(list[Number(b.dataset.i)].name).includes(q)));
    };
  });
}

function nuShowIngredient(e){
  const key = e.f ? e.f.key : nuCanon(e.name);
  const d = e.f ? e.f.d : {};
  const pieceUnits = [...new Set(["pcs", ...[...e.units].filter(u => !(u in NU_SPOON) && u !== "g" && u !== "kg")])];
  const usesSpoon = [...e.units].some(u => u in NU_SPOON && u !== "ml" && u !== "l");
  const pcsFromCupboard = typeof portionOf === "function" ? portionOf(e.name) : null;
  const unitName = u => u === "pcs" ? "One (each)" : `1 ${u}`;
  nuOpen(`<h2>${nuEsc(e.name.replace(/^./, c => c.toUpperCase()))}</h2>
    <p class="hint">Per 100 g as bought (raw or dry). Used in ${e.where.size === 1 ? nuEsc([...e.where][0]) : `${e.where.size} recipes, including ${nuEsc([...e.where][0])}`}.</p>
    <button type="button" class="nu-link" data-act="off">Fill in from Open Food Facts</button>
    <div class="nu-off-host"></div>
    <div class="nu-grid2">${NU_KEYS.map(k => `<div class="field"><label>${NU_LABEL[k]} (${k === "kcal" ? "kcal" : "g"})</label>
      <input type="number" class="nu-i-v" data-k="${k}" inputmode="decimal" step="any" value="${d[k] !== undefined ? d[k] : ""}"></div>`).join("")}</div>
    <div class="nu-sub-title">Weights</div>
    <div class="nu-grid2">
      ${pieceUnits.map(u => u === "pcs" && pcsFromCupboard ? `<div class="field"><label>One (each)</label><p class="nu-tight">${nuEsc(`${pcsFromCupboard.qty} ${pcsFromCupboard.unit}`)} — set in Cupboard as the portion size</p></div>` :
        `<div class="field"><label>${nuEsc(unitName(u))} weighs (g)</label><input type="number" class="nu-i-w" data-u="${u}" inputmode="decimal" step="any" value="${d[u] || (u === "pcs" ? "" : "")}" placeholder="${NU_PIECE_DEFAULT[u] || ""}"></div>`).join("")}
      ${d.portion || (!pieceUnits.some(u => u !== "pcs") && !e.units.has("pcs")) ? `<div class="field"><label>1 portion (g)</label><input type="number" class="nu-i-portion" inputmode="decimal" step="any" value="${d.portion || ""}" placeholder="e.g. 80"></div>` : ""}
      ${usesSpoon ? `<div class="field"><label>1 tbsp weighs (g)</label><input type="number" class="nu-i-tbsp" inputmode="decimal" step="any" value="${Math.round((Number(d.ml) || 1) * 15 * 10) / 10}"></div>` : ""}
    </div>
    <div class="modal-actions"><button type="button" class="btn-secondary" data-act="back">Back</button>
      <button type="button" class="btn-primary" data-act="ok">Save</button></div>`, box => {
    box.querySelector('[data-act="back"]').onclick = nuShowData;
    box.querySelector('[data-act="off"]').onclick = async () => {
      const host = box.querySelector(".nu-off-host");
      host.innerHTML = `<p class="hint">Searching…</p>`;
      let list = [];
      try{ list = await nuOffSearch(e.name); }catch(err){ host.innerHTML = `<p class="hint">Couldn't reach Open Food Facts.</p>`; return; }
      host.innerHTML = list.length ? list.slice(0, 8).map((p, i) => `<button type="button" class="nu-result" data-i="${i}"><span>${nuEsc(p.name)}</span>
        <small>${nuEsc([p.brand, `${Math.round(p.per100.kcal || 0)} kcal per 100 g`].filter(Boolean).join(" · "))}</small></button>`).join("") : `<p class="hint">No matches.</p>`;
      host.querySelectorAll(".nu-result").forEach(b => b.onclick = () => {
        const p = list[Number(b.dataset.i)];
        box.querySelectorAll(".nu-i-v").forEach(i => { const v = p.per100[i.dataset.k]; i.value = v === null || v === undefined ? "" : nuRound(v, i.dataset.k); });
        host.innerHTML = `<p class="hint">Filled in from ${nuEsc(p.name)}. Check and save.</p>`;
      });
    };
    box.querySelector('[data-act="ok"]').onclick = () => {
      const rec = Object.assign({}, d);
      let any = false;
      box.querySelectorAll(".nu-i-v").forEach(i => { const x = nuNum(i.value); rec[i.dataset.k] = x === null ? 0 : x; if(x !== null) any = true; });
      if(!any){ alert("Fill in at least the calories."); return; }
      box.querySelectorAll(".nu-i-w").forEach(i => { const x = nuNum(i.value); if(x > 0) rec[i.dataset.u] = x; else delete rec[i.dataset.u]; });
      const po = box.querySelector(".nu-i-portion");
      if(po){ const x = nuNum(po.value); if(x > 0) rec.portion = x; else delete rec.portion; }
      const tb = box.querySelector(".nu-i-tbsp");
      if(tb){ const x = nuNum(tb.value); if(x > 0) rec.ml = Math.round(x / 15 * 1000) / 1000; }
      rec.src = "you";
      nuUndoPoint(`nutrition for ${e.name}`);
      nuData.ingredients[key] = rec;
      nuQueueSave("data", `Nutrition for ${e.name}`);
      nuOfferUpdatePast(nuPastEntries(x => x.kind === "ingredient" && x.ref === key), e.name.toLowerCase(), x => {
        const unit = x.unit === "each" ? "pcs" : x.unit === "portion" ? "portion" : "g";
        const built = nuBuildEntry({type: "ingredient", ref: key, name: x.name}, unit, 1, null);
        if(built) x.u = built.u;
      });
      nuShowData();
    };
  });
}

/* ---------------- Setup ---------------- */

function nuInit(){
  const css = document.createElement("style");
  css.textContent = `
  #foodFooter:not(.hidden){display:flex; gap:8px;}
  #foodFooter .recipe-footer-btn{flex:1; margin:0;}
  .nu-datebar{display:flex; align-items:center; gap:8px; margin-bottom:12px;}
  .nu-datebar button{border:1px solid var(--line); background:var(--card); color:var(--ink); border-radius:10px; padding:8px 14px; font-size:1rem; cursor:pointer;}
  .nu-datebar #nuDateLabel{flex:1; font-size:0.95rem;}
  .nu-card{background:var(--card); border:1px solid var(--line); border-radius:var(--radius); padding:14px; margin-bottom:12px;}
  .nu-kcal{display:flex; align-items:baseline; gap:6px; margin-bottom:6px;}
  .nu-kcal .big{font-size:1.9rem; font-weight:600; font-variant-numeric:tabular-nums; font-family:Georgia,serif;}
  .nu-kcal .of{color:var(--ink-soft); font-size:0.9rem;}
  .nu-kcal .left{margin-left:auto; font-size:0.85rem; color:var(--herb);}
  .nu-kcal .left.over{color:var(--paprika);}
  .nu-bar{height:7px; border-radius:4px; background:var(--line); overflow:hidden; margin:3px 0 2px;}
  .nu-bar i{display:block; height:100%; background:var(--herb); border-radius:4px;}
  .nu-bar.met i{background:var(--herb-dark);}
  .nu-bar.over i{background:var(--brick);}
  .nu-macros{display:grid; grid-template-columns:1fr 1fr; gap:8px 14px; margin-top:12px;}
  .nu-macros.minor{grid-template-columns:1fr 1fr 1fr; margin-top:8px; font-size:0.85rem;}
  .nu-macro-top{display:flex; justify-content:space-between; gap:6px; font-size:0.85rem; font-variant-numeric:tabular-nums;}
  .nu-macros.minor .nu-macro-top{font-size:0.78rem; flex-direction:column; gap:0;}
  .nu-macro-top small{color:var(--ink-soft);}
  .nu-note{color:var(--ink-soft); font-size:0.8rem; margin:10px 0 0;}
  .nu-link{background:none; border:none; color:var(--herb); font-size:0.88rem; padding:8px 0 2px; cursor:pointer; text-align:left;}
  .nu-show{display:flex; flex-wrap:wrap; align-items:center; gap:5px; margin:0 0 12px; font-size:0.8rem; color:var(--ink-soft);}
  .nu-show > span{margin-right:2px;}
  .nu-show-chip{border:1px solid var(--line); background:var(--card); color:var(--ink-soft); border-radius:999px; padding:4px 10px; font-size:0.78rem; cursor:pointer;}
  .nu-show-chip.on{background:var(--herb); border-color:var(--herb); color:#fff;}
  .nu-meal-head .k{text-align:right;}
  .nu-meal{margin:0 0 12px;}
  .nu-gap-btn{display:block; width:100%; margin-top:12px; padding:9px; border-radius:10px; border:1px solid var(--herb); background:none; color:var(--herb); font-size:0.9rem; cursor:pointer;}
  .nu-gap-pair{display:flex; gap:10px; align-items:center; padding:4px 0 6px; font-size:0.92rem;}
  .nu-gap-pair > div{flex:1; min-width:0; overflow-wrap:anywhere;}
  .nu-gap-pair small{display:block; color:var(--ink-soft); font-size:0.78rem; margin-top:2px;}
  .nu-gap-pair .btn-primary{flex:0 0 auto; padding:9px 14px;}
  .nu-repeat{display:block; width:100%; text-align:left; border:1px dashed var(--line); background:none; color:var(--herb); border-radius:12px; padding:9px 12px; font-size:0.9rem; cursor:pointer;}
  .nu-repeat small{display:block; color:var(--ink-soft); font-size:0.78rem; margin-top:2px; overflow-wrap:anywhere;}
  .nu-macro, .nu-kcal{cursor:pointer;}
  .nu-drv-keys{flex-wrap:wrap;}
  .nu-drv-head{font-size:0.92rem; margin:6px 0 10px; font-variant-numeric:tabular-nums;}
  .nu-drv{display:flex; flex-direction:column; gap:9px; margin-bottom:8px;}
  .nu-drv-top{display:flex; justify-content:space-between; gap:10px; font-size:0.9rem; font-variant-numeric:tabular-nums;}
  .nu-drv-top > span:first-child{min-width:0; overflow-wrap:anywhere;}
  .nu-drv-top > span:last-child{white-space:nowrap;}
  .nu-drv-top small{color:var(--ink-soft); font-size:0.78rem;}
  .nu-drv-rest{display:flex; justify-content:space-between; gap:10px; border:none; border-top:1px solid var(--line); background:none; color:var(--ink-soft); padding:9px 0 0; font-size:0.88rem; cursor:pointer; text-align:left; font-variant-numeric:tabular-nums;}
  .nu-drv-rest small{color:var(--herb); margin-left:4px;}
  .nu-meal-head{display:flex; align-items:center; gap:8px; padding:4px 2px 6px;}
  .nu-meal-head .t{font-weight:600; font-size:0.95rem;}
  .nu-meal-head .k{margin-left:auto; color:var(--ink-soft); font-size:0.85rem; font-variant-numeric:tabular-nums;}
  .nu-meal-add{width:32px; height:32px; border-radius:50%; border:1px solid var(--line); background:var(--card); color:var(--herb); font-size:1.2rem; cursor:pointer; line-height:1;}
  .nu-entry{background:var(--card); border:1px solid var(--line); border-radius:12px; padding:10px 12px; margin-bottom:6px; display:flex; flex-wrap:wrap; gap:8px; cursor:pointer;}
  .nu-entry.pending{border-style:dashed; cursor:default;}
  .nu-entry .nm{flex:1; min-width:0; font-size:0.95rem; overflow-wrap:anywhere;}
  .nu-entry small{display:block; color:var(--ink-soft); font-size:0.78rem; margin-top:2px;}
  .nu-entry .kc{text-align:right; font-size:0.9rem; font-variant-numeric:tabular-nums; white-space:nowrap;}
  .nu-pending-btns{flex-basis:100%; display:flex; gap:6px;}
  .nu-pending-btns button, .nu-tools button, .nu-quick-qty button, .nu-links button, .nu-mini, .nu-code-row button{
    flex:1; padding:8px 6px; border-radius:9px; border:1px solid var(--line); background:var(--card); color:var(--ink); font-size:0.85rem; cursor:pointer;}
  .nu-pending-btns button:first-child{background:var(--herb); color:#fff; border-color:var(--herb);}
  .nu-skipped{font-size:0.82rem; color:var(--ink-soft); padding:2px;}
  .nu-skipped .nu-link{padding:0; font-size:0.82rem;}
  .nu-week-cols{display:flex; gap:4px;}
  .nu-wday{flex:1; display:flex; flex-direction:column; align-items:center; gap:3px; padding:6px 0; border:1px solid transparent; border-radius:10px; background:none; color:var(--ink); cursor:pointer; font-size:0.78rem;}
  .nu-wday.sel{border-color:var(--herb);}
  .nu-wday.today .d{color:var(--herb); font-weight:600;}
  .nu-wday .d{color:var(--ink-soft);}
  .nu-wday .v{font-variant-numeric:tabular-nums;}
  .nu-wday .wb{width:10px; height:38px; border-radius:5px; background:var(--line); display:flex; align-items:flex-end; overflow:hidden;}
  .nu-wday .wb i{display:block; width:100%; background:var(--herb);}
  .nu-wday .wb i.over{background:var(--paprika);}
  .nu-wday.partial .v, .nu-wday.partial .wb{opacity:0.4;}
  .nu-links{display:flex; gap:6px; margin:4px 0 16px; flex-wrap:wrap;}
  #nuModal .modal{max-height:90vh; overflow-y:auto;}
  #nuModal h2 select{font:inherit; font-size:1.05rem; border:1px solid var(--line); border-radius:8px; background:var(--card); color:var(--ink); padding:2px 4px;}
  #nuModal select, #nuModal input[type=text], #nuModal input[type=search], #nuModal input[type=number]{
    width:100%; padding:10px 11px; border-radius:10px; border:1px solid var(--line); font-size:1rem; background:var(--card); color:var(--ink);}
  .nu-tools{display:flex; gap:6px; margin:6px 0 10px;}
  .nu-results, .nu-data-list{margin:10px 0; display:flex; flex-direction:column; gap:6px;}
  .nu-result{text-align:left; border:1px solid var(--line); background:var(--card); color:var(--ink); border-radius:10px; padding:9px 11px; font-size:0.92rem; cursor:pointer;}
  .nu-result small{display:block; color:var(--ink-soft); font-size:0.78rem; margin-top:2px;}
  .nu-data-missing{border-left:4px solid var(--brick);} .nu-data-weight{border-left:4px solid var(--paprika);}
  .nu-data-est{border-left:4px solid var(--line);} .nu-data-ok{border-left:4px solid var(--herb);}
  .nu-empty{color:var(--ink-soft); font-size:0.85rem; margin:8px 0;}
  .nu-amount{display:flex; gap:8px; margin:8px 0;}
  .nu-amount .nu-qty{flex:0 0 38%;}
  .nu-unit-text{align-self:center; color:var(--ink-soft);}
  .nu-quick-qty{display:flex; gap:6px; margin-bottom:12px;}
  .nu-preview{background:var(--oat); border-radius:10px; padding:10px 12px; font-size:0.9rem; margin:6px 0 12px; font-variant-numeric:tabular-nums;}
  .nu-preview small{display:block; color:var(--ink-soft); margin-top:3px; font-size:0.78rem;}
  .nu-grid2{display:grid; grid-template-columns:1fr 1fr; gap:0 10px;}
  .nu-tight{margin:-4px 0 10px; font-size:0.8rem; color:var(--ink-soft);}
  .nu-mode{margin:4px 0 10px;}
  .nu-check{display:flex; gap:10px; align-items:flex-start; padding:8px 0; border-top:1px solid var(--line); font-size:0.92rem;}
  .nu-check input{width:auto !important; margin-top:3px;}
  .nu-check small{display:block; color:var(--ink-soft); font-size:0.78rem;}
  .nu-sub-title{font-size:0.8rem; color:var(--ink-soft); margin:14px 0 4px;}
  .nu-list-row{display:flex; gap:6px; align-items:center; padding:8px 0; border-top:1px solid var(--line); font-size:0.92rem;}
  .nu-list-row > div{flex:1; min-width:0;}
  .nu-list-row small{display:block; color:var(--ink-soft); font-size:0.78rem;}
  .nu-mini{flex:0 0 auto !important; padding:5px 9px !important; font-size:0.78rem !important;}
  .nu-danger{color:var(--brick) !important;}
  .nu-video-wrap{position:relative; border-radius:12px; overflow:hidden; background:#000; aspect-ratio:4/3; margin:8px 0;}
  .nu-video{width:100%; height:100%; object-fit:cover; display:block;}
  .nu-frame{position:absolute; left:12%; right:12%; top:32%; bottom:32%; border:2px solid rgba(255,255,255,0.85); border-radius:8px; box-shadow:0 0 0 999px rgba(0,0,0,0.25);}
  .nu-photo-btn{display:block; text-align:center; padding:11px; border-radius:10px; border:1px solid var(--line); background:var(--card); color:var(--ink); font-size:0.92rem; cursor:pointer; margin:8px 0;}
  .nu-code-row{display:flex; gap:6px; margin-bottom:10px;}
  .nu-code-row button{flex:0 0 auto;}
  .nu-ing-row{display:flex; align-items:center; gap:8px; padding:7px 0; border-top:1px solid var(--line); font-size:0.9rem;}
  .nu-ing-row .n{flex:1; min-width:0; overflow-wrap:anywhere;}
  .nu-ing-row.big .n{font-weight:600;}
  .nu-ing-row.big small{color:var(--ink);}
  .nu-ing-bar{display:block; height:4px; margin-top:4px; border-radius:2px; background:var(--line); overflow:hidden; max-width:160px;}
  .nu-ing-bar i{display:block; height:100%; background:var(--herb); border-radius:2px;}
  .nu-cmp{display:flex; flex-wrap:wrap; gap:5px; margin:2px 0 6px; align-items:center;}
  .nu-cmp .nu-all-btn{padding:4px 6px; font-size:0.8rem;}
  .nu-ing-name{border:none; background:none; padding:0; font:inherit; color:inherit; text-align:left; cursor:pointer; text-decoration:underline dotted var(--line); text-underline-offset:3px;}
  .nu-ing-all{display:grid; grid-template-columns:1fr 1fr; gap:2px 12px; margin-top:6px; font-size:0.76rem; color:var(--ink-soft); font-weight:400; font-variant-numeric:tabular-nums;}
  .nu-ing-all.hidden{display:none;}
  .nu-ing-all b{font-weight:600; color:var(--ink);}
  .nu-ing-all span.on{color:var(--herb);}
  .nu-ing-row small{display:block; color:var(--ink-soft); font-size:0.75rem;}
  #nuModal .nu-ing-row input.nu-ing-q, #nuModal .nu-check input.nu-combo-q{width:74px; flex:0 0 74px; padding:7px 8px; text-align:right;}
  .nu-ing-row .u, .nu-check .u{width:46px; color:var(--ink-soft); font-size:0.82rem;}
  .nu-ing-x{border:none; background:none; color:var(--ink-soft); font-size:1rem; padding:4px; cursor:pointer;}
  .nu-check-l{display:flex; gap:10px; align-items:flex-start; flex:1; min-width:0; cursor:pointer;}
  .nu-check{align-items:center;}
  .nu-sub-title .nu-reset{float:right; padding:0; font-size:0.8rem;}
  .nu-ing-add{margin:4px 0 8px;}
  .nu-entry:not(.pending) .nm small{overflow-wrap:anywhere;}
  .nu-entry.pending{cursor:pointer;}
  .nu-recipe-line{font-size:0.88rem; margin:6px 0 0;}
  .nu-recipe-miss{font-size:0.78rem; color:var(--ink-soft); margin:4px 0 0;}
  .nu-slices-btn{border:none; background:none; color:var(--herb); text-decoration:underline; font:inherit; padding:0; cursor:pointer;}
  `;
  document.head.appendChild(css);

  const main = document.querySelector("main");
  const view = document.createElement("div");
  view.id = "foodView";
  view.className = "hidden";
  view.innerHTML = `<div class="nu-datebar"><button type="button" id="nuPrev" aria-label="Previous day">‹</button>
    <button type="button" id="nuDateLabel">Today</button><button type="button" id="nuNext" aria-label="Next day">›</button></div>
    <div id="nuBody"></div>`;
  main.appendChild(view);

  const footer = document.createElement("div");
  footer.id = "foodFooter";
  footer.className = "adjust-bar hidden";
  footer.innerHTML = `<button type="button" id="nuScanBtn" class="recipe-footer-btn">Scan barcode</button>
    <button type="button" id="nuAddBtn" class="recipe-footer-btn">+ Add food</button>`;
  const after = document.getElementById("dinnerFooter") || main;
  after.parentNode.insertBefore(footer, after.nextSibling);

  const modal = document.createElement("div");
  modal.id = "nuModal";
  modal.className = "modal-backdrop hidden";
  modal.innerHTML = `<div class="modal recipe-modal"></div>`;
  modal.addEventListener("click", ev => { if(ev.target === modal){ nuClose(); renderFood(); } });
  document.body.appendChild(modal);

  document.getElementById("nuPrev").onclick = () => { nuDate = nuAddDays(nuDate || nuToday(), -1); renderFood(); };
  document.getElementById("nuNext").onclick = () => { nuDate = nuAddDays(nuDate || nuToday(), 1); renderFood(); };
  document.getElementById("nuDateLabel").onclick = () => { nuDate = nuToday(); renderFood(); };
  document.getElementById("nuScanBtn").onclick = () => nuShowScan(nuDefaultMeal());
  document.getElementById("nuAddBtn").onclick = () => nuShowAdd(nuDefaultMeal());

  document.getElementById("nuBody").addEventListener("click", ev => {
    const el = ev.target.closest("[data-act]");
    if(!el || !el.dataset.act) return;
    const act = el.dataset.act;
    if(act === "add") nuShowAdd(el.dataset.meal);
    else if(act === "targets") nuShowTargets();
    else if(act === "foods") nuShowFoods();
    else if(act === "data") nuShowData();
    else if(act === "goto"){ nuDate = el.dataset.date; renderFood(); }
    else if(act === "repeat") nuRepeatMeal(el.dataset.meal, el.dataset.from);
    else if(act === "drivers") nuShowDrivers(el.dataset.k);
    else if(act === "gap") nuShowGap();
    else if(act === "show"){
      const k = el.dataset.k;
      let on = nuShown();
      if(on.includes(k)) on = on.filter(x => x !== k);
      else{ on.push(k); if(on.length > NU_SHOW_MAX) on.shift(); }
      on = Object.keys(NU_SHORT).filter(x => on.includes(x));      // keep a steady order
      nuData.show = on;
      nuQueueSave("data", "Food tab: show " + (on.join(", ") || "calories only"));
      renderFood();
    }
    else if(act === "savecombo") nuSaveMealAsCombo(el.dataset.meal);
    else if(act === "entry") nuShowEntry(el.dataset.id);
    else if(act === "planned"){
      const plan = nuPlannedDinner(nuDate);
      if(plan) nuShowDinner({din: plan.din, meal: "dinner", planned: true});
    }
    else if(act === "hadit" || act === "skipdinner"){
      ev.stopPropagation();
      const plan = nuPlannedDinner(nuDate);
      nuUndoPoint(act === "hadit" ? "had dinner" : "skipped dinner");
      const day = nuDay(nuDate, true);
      if(act === "hadit" && plan){ nuMarkStarted(); day.entries.push(Object.assign({id: nuId()}, nuDinnerEntry(plan))); }
      day.auto = act === "hadit" ? "logged" : "skip";
      nuSaveDay(nuDate, act === "hadit" ? `Ate ${plan ? plan.din.name : "dinner"}` : "Skipped planned dinner");
      renderFood();
    }else if(act === "unskip"){
      nuUndoPoint("unskip dinner");
      const day = nuDay(nuDate, true);
      delete day.auto;
      if(nuDate < nuToday()){
        const plan = nuPlannedDinner(nuDate);
        if(plan){ day.entries.push(Object.assign({id: nuId()}, nuDinnerEntry(plan))); day.auto = "logged"; }
      }
      nuSaveDay(nuDate, "Planned dinner back on");
      renderFood();
    }
  });

  // A new day while the app sits open: log last night's dinner and show today.
  let lastDay = nuToday();
  document.addEventListener("visibilitychange", () => {
    if(document.visibilityState !== "visible" || !nuLoaded) return;
    const t = nuToday();
    if(t === lastDay) return;
    if(nuDate === lastDay) nuDate = t;
    lastDay = t;
    nuEnsureMonth(t).then(() => { nuFinalisePastDinners(); if(currentView === "food") renderFood(); });
  });
}

nuInit();
