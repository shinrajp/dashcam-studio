/* custom-redact.js — custom redaction regions (tag custom-redact).
 * A region is a user-drawn box or freehand shape on ONE camera's picture, hidden with a strong blur or an opaque black fill, for the whole
 * clip or a time range. It is for what the automatic redaction misses (a curved plate in the rear fisheye, a house number, a face).
 *
 *   region = { id, cam, shape: "rect" | "poly", x, y, w, h (bounding box), pts: [x0, y0, x1, y1, …] (poly only),
 *              mode: "blur" | "remove" | "mark", start: seconds | null, end: seconds | null, on: true, v: 1,
 *              shape "ellipse": the circle tool (x, y, w, h is the box round it). mark: the shape's outline is drawn in mc ("#rrggbb"), nothing hidden,
 *              ci: colour index of the region on the timeline and in the list, link: id shared by the regions of one object followed across cameras }
 *   Coordinates are 0..1 of the camera's RAW picture (the frame, without the black bars of the tile, before any mirroring). Times are seconds
 *   on the event timeline (the same t the player and the exporter use, so trimmed / joined sections need no special case).
 *
 * One painter (paint) serves the viewer's redact layer (redact.js paintLive → G.live: the layer is mirrored and zoomed together with the video by
 * CSS, so raw coordinates land on the same pixels) and the exporter (compositor.drawFrame → G.burn, inside the flipped cell of a mirrored camera).
 * Blur uses redact.js' own shrink-and-enlarge blur (no canvas filter: Safari has none) with a radius tied to the region's short side, so text
 * inside can't be read; Remove fills the shape with opaque black. 360 (flat equirect) export: the regions are burned into the camera frames
 * before they are projected (prepareFrames). Not covered: the live 360 "look around" view.
 * tap-redact: no camera dropdown. "Draw region" asks you to TAP the camera (several cameras on screen) and then draws on it: a tap enlarges that
 * camera and arms the drag, a drag starting on a camera draws right there. One camera on screen: it is the camera, no question asked. The draw bar
 * shows the chosen camera as a chip; tapping the chip picks again.
 * Storage: localStorage "tdc.regions.v1" keyed by a hash of the event's file names and sizes (nothing leaves the device); JSON file import / export.
 * Track (tag track-v2): a tracked region also carries `path` (js/patch-track.js: flat keys t, x, y, w, h; w = h = 0 is "lost from here"). The path is
 *   what the viewer, scrubbing and the exporter read (G.at resolves the region's box at time t from it), so the region follows its object everywhere,
 *   not only while playing. Playback writes the keys; an export fills any stretch nobody played by tracking forward on the frames it decodes. The
 *   shape fields (x, y, w, h, pts) stay "where it is at the player's time" (G.sync) so Move, the list and the editor keep working on what you see. */
(function () {
  "use strict";
  const T = window.TDC;
  const R = T.redact;
  const PT = T.patchTrack || null;   // js/patch-track.js (a stale cache without it just leaves tracking out)
  const $ = (id) => document.getElementById(id);
  const G = (T.regions = { list: [], key: null, MAX: 40, MAX_PTS: 96, KEY: "tdc.regions.v1", ui: { cam: null, shape: "rect", tool: "rect", mode: "blur", mc: "#ffd400", whole: true, from: 0, to: 0, draft: null, editId: null, drawing: false, pick: false } });
  const EMPTY = [];
  let byCam = {};

  // ── model ──────────────────────────────────────────────────────────────────────────────────────────────────────
  const clamp01 = (v) => Math.min(1, Math.max(0, +v || 0));
  /** Highlight colours (mark mode) and the colours that tell regions apart on the timeline lanes and in the list. */
  const MARK_COLORS = (G.MARK_COLORS = ["#ffd400", "#ff3b30", "#34c759", "#0a84ff", "#ffffff"]);
  const LANE_COLORS = (G.LANE_COLORS = ["#e6b450", "#4fb3ff", "#ff6b9a", "#7ee787", "#c39bff", "#ff9f43", "#3fd0c9", "#f778ba"]);
  /** The region's colour on the timeline (stored ci; older regions: from the id). */
  G.color = (r) => LANE_COLORS[r && Number.isInteger(r.ci) ? r.ci : r ? (parseInt(fnvLite(r.id), 16) % LANE_COLORS.length) : 0];
  function fnvLite(s) { let h = 2166136261; s = String(s || ""); for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); } return (h >>> 0).toString(16); }
  /** The next colour not used yet (a hand-off copy keeps its object's colour instead). */
  const nextCi = () => { const used = new Set(G.list.map((r) => r.ci)); for (let i = 0; i < LANE_COLORS.length; i++) if (!used.has(i)) return i; return G.list.length % LANE_COLORS.length; };
  const isNum = (v) => typeof v === "number" && isFinite(v);
  /** Validate / clamp one region (from storage, a file or the editor). Returns null when it is unusable. */
  G.clean = (o, keepId) => {
    if (!o || typeof o !== "object" || !T.GRID.includes(o.cam)) return null;
    const r = { id: keepId && o.id ? String(o.id) : "r" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6), cam: o.cam, shape: o.shape === "poly" ? "poly" : o.shape === "ellipse" ? "ellipse" : "rect",
      mode: o.mode === "remove" ? "remove" : o.mode === "mark" ? "mark" : "blur", start: isNum(o.start) && o.start > 0 ? o.start : null, end: isNum(o.end) && o.end >= 0 ? o.end : null, on: o.on !== false, sticky: !!o.sticky, global: !!o.global, v: 1 };
    if (r.end != null && r.start != null && r.end < r.start) { const s = r.start; r.start = r.end; r.end = s; }
    if (r.mode === "mark") { r.mc = /^#[0-9a-f]{6}$/i.test(o.mc || "") ? o.mc.toLowerCase() : MARK_COLORS[0]; if (o.mk === "ring" && r.shape === "rect") r.shape = "ellipse"; }   // (older highlight regions kept a separate box / circle choice: the shape says it now)
    if (Number.isInteger(o.ci) && o.ci >= 0 && o.ci < LANE_COLORS.length) r.ci = o.ci;
    if (o.link && typeof o.link === "string") r.link = o.link.slice(0, 40);
    if (r.shape === "poly") {
      let p = Array.isArray(o.pts) ? o.pts.map(Number) : [];
      if (p.length % 2) p.pop();
      if (p.length < 6 || p.some((v) => !isFinite(v))) return null;
      p = p.map(clamp01);
      if (p.length > G.MAX_PTS * 2) { const q = []; const n = p.length / 2, st = n / G.MAX_PTS; for (let i = 0; i < G.MAX_PTS; i++) { const j = Math.floor(i * st); q.push(p[j * 2], p[j * 2 + 1]); } p = q; }
      let x0 = 1, y0 = 1, x1 = 0, y1 = 0;
      for (let i = 0; i < p.length; i += 2) { x0 = Math.min(x0, p[i]); x1 = Math.max(x1, p[i]); y0 = Math.min(y0, p[i + 1]); y1 = Math.max(y1, p[i + 1]); }
      r.pts = p.map((v) => Math.round(v * 10000) / 10000); r.x = x0; r.y = y0; r.w = x1 - x0; r.h = y1 - y0;
    } else { r.x = clamp01(o.x); r.y = clamp01(o.y); r.w = Math.min(1 - r.x, clamp01(o.w)); r.h = Math.min(1 - r.y, clamp01(o.h)); }
    if (r.w < 0.004 || r.h < 0.004) return null;
    for (const k of ["x", "y", "w", "h"]) r[k] = Math.round(r[k] * 10000) / 10000;
    if (PT && o.path) { const tp = PT.cleanPath(o.path); if (tp) r.path = tp; }
    return r;
  };
  function rebuild() {
    byCam = {};
    for (const r of G.list) if (r.on) (byCam[r.cam] = byCam[r.cam] || []).push(r);
  }
  /** Regions that apply to this camera at event time t (shared empty array when none: no cost on the playback path). */
  G.at = (cam, t) => {
    const l = byCam[cam];
    if (!l) return EMPTY;
    let out = null;
    for (const r of l) {
      if ((r.start != null && t < r.start - 1e-6) || (r.end != null && t > r.end + 1e-6)) continue;
      if (r.path && PT) { const v = PT.view(r, t); if (!v) continue; (out = out || []).push(v); }   // tracked: where the object is at t (nothing while it is lost)
      else (out = out || []).push(r);
    }
    return out || EMPTY;
  };
  /** Make each tracked region's shape the one it has at time t (default: the player's time), so Move / the editor work on what is on screen. */
  G.sync = (t) => {
    if (!PT) return false;
    if (t == null) t = T.player ? T.player.time || 0 : 0;
    let changed = false;
    for (const r of G.list) {
      if (!r.path) continue;
      const b = PT.pathAt(r.path, t);
      if (b && (Math.abs(b.x - r.x) > 1e-6 || Math.abs(b.y - r.y) > 1e-6 || Math.abs(b.w - r.w) > 1e-6 || Math.abs(b.h - r.h) > 1e-6)) { PT.mapShape(r, b); changed = true; }
    }
    return changed;
  };
  G.any = () => G.list.some((r) => r.on);

  /** The style fields of a new region from the form (mark: its shape and colour). */
  const styleOf = () => (G.ui.mode === "mark" ? { mode: "mark", mc: G.ui.mc } : { mode: G.ui.mode });
  // ── storage ────────────────────────────────────────────────────────────────────────────────────────────────────
  const mem = {};
  function fnv(str) { let h = 2166136261; for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 16777619); } return (h >>> 0).toString(16); }
  /** Fingerprint of an event: its file names and sizes and length (not the footage itself, not shown anywhere). */
  G.eventKey = (ev) => {
    if (!ev) return null;
    let s = (ev.id || "") + "|" + Math.round(ev.duration || 0);
    try { for (const c of ev.clips || []) for (const cam of Object.keys(c.files || {})) { const f = c.files[cam]; s += "|" + cam + ":" + (f && (f.name || f.path) || "") + ":" + (f && f.size || 0); } } catch (_) {}
    return "e" + fnv(s) + "-" + (s.length % 997);
  };
  function readAll() { try { const o = JSON.parse(localStorage.getItem(G.KEY) || "null"); return o && o.events ? o : { v: 1, events: {} }; } catch (_) { return { v: 1, events: {} }; } }
  G.save = () => {
    if (!G.key) return;
    mem[G.key] = JSON.parse(JSON.stringify(G.list));
    try {
      const all = readAll();
      if (G.list.length) all.events[G.key] = { at: Date.now(), regions: G.list }; else delete all.events[G.key];
      const keys = Object.keys(all.events).sort((a, b) => all.events[b].at - all.events[a].at);
      keys.slice(60).forEach((k) => delete all.events[k]);
      localStorage.setItem(G.KEY, JSON.stringify(all));
      G.storeOk = true;
    } catch (_) { G.storeOk = false; }
  };
  function readGlobal() { try { return JSON.parse(localStorage.getItem("tdc.regions.global") || "[]"); } catch (_) { return []; } }
  function sameRegion(a, b) {
    if (a.id && a.id === b.id) return true;
    if (a.cam !== b.cam || a.mode !== b.mode || a.shape !== b.shape) return false;
    if (Math.abs(a.x - b.x) > 0.002 || Math.abs(a.y - b.y) > 0.002 || Math.abs(a.w - b.w) > 0.002 || Math.abs(a.h - b.h) > 0.002) return false;
    return a.shape !== "poly" || JSON.stringify(a.pts) === JSON.stringify(b.pts);
  }
  function uniqueRegions(list) {
    const out = [];
    for (const r of list) if (r && !out.some((q) => sameRegion(q, r))) out.push(r);
    return out;
  }
  function saveGlobal() {
    const g = uniqueRegions(G.list.filter((r) => r.global));
    try { localStorage.setItem("tdc.regions.global", JSON.stringify(g)); } catch (_) {}
  }
  G.load = () => {
    const ev = T.player && T.player.ev;
    G.key = G.eventKey(ev);
    let l = [];
    if (G.key) {
      l = mem[G.key] || (readAll().events[G.key] || {}).regions || [];
    }
    const eventPins = l.map((o) => G.clean(o, true)).filter((r) => r && r.sticky && !r.global);
    const globalPins = readGlobal().map((o) => G.clean(o, true)).filter((r) => r && r.global);
    const merged = uniqueRegions(globalPins.concat(eventPins));
    const dup = eventPins.length + globalPins.length - merged.length;
    G.list = merged.slice(0, G.MAX);
    if (dup > 0) { saveGlobal(); G.save(); }
    G.resetHistory();
    rebuild();
    // repaint after videos have real dimensions so pinned regions land correctly
    const repaint = () => { if (R && R.paint) R.paint(); };
    setTimeout(repaint, 100);
    setTimeout(repaint, 500);
    setTimeout(repaint, 1500);
    if (typeof ResizeObserver !== "undefined" && T.player && T.player.tiles) {
      const ro = new ResizeObserver(repaint);
      for (const cam of Object.keys(T.player.tiles)) {
        const tile = T.player.tiles[cam];
        if (tile && tile.tile) ro.observe(tile.tile);
      }
      setTimeout(() => ro.disconnect(), 3000);
    }
    if (T.player && T.player.tiles) {
      for (const cam of Object.keys(T.player.tiles)) {
        const tile = T.player.tiles[cam];
        const v = tile && (tile.video || (tile.vids && tile.vids[T.player.active]));
        if (v && !v.videoWidth) v.addEventListener("loadedmetadata", repaint, { once: true });
      }
    }
  };
  /* ui-glass-7: undo / redo of region changes (add, edit, move, delete, on/off, clear, load from file) for this session and this event.
     Snapshots of the list (at most 40 small objects); the stored format and the burn-in are untouched. A new event starts a fresh history. */
  const H = (G.hist = { u: [], r: [], MAX: 60 });
  const RH = {};   // per-region undo/redo: RH[id] = { u: [snapshots], r: [snapshots] }
  const snap = () => JSON.stringify(G.list);
  function record() { H.u.push(snap()); if (H.u.length > H.MAX) H.u.shift(); H.r.length = 0; }
  G.canUndo = () => H.u.length > 0;
  G.canRedo = () => H.r.length > 0;
  function restore(json) { G.list = JSON.parse(json).map((o) => G.clean(o, true)).filter(Boolean).slice(0, G.MAX); changed(); }
  G.undo = () => { if (!H.u.length) return false; H.r.push(snap()); restore(H.u.pop()); return true; };
  G.redo = () => { if (!H.r.length) return false; H.u.push(snap()); restore(H.r.pop()); return true; };
  G.resetHistory = () => { H.u.length = 0; H.r.length = 0; };
  function changed(keepUi) {
    rebuild(); G.save();
    try { if (T.ui && T.ui.drawTimeline) T.ui.drawTimeline(); } catch (_) {}   // (the region bars, and the sections lane's hint, follow)
    if (R && R.paint) R.paint();
    if (UI.sync) UI.sync(keepUi);
    if (T.emit) T.emit("regions", G.list.length);
  }
  G.add = (o) => {
    const r = G.clean(o);
    if (!r) return null;
    if (r.ci == null) r.ci = nextCi();
    if (G.list.length >= G.MAX) return null;
    record(); G.list.push(r); changed(); return r;
  };
  G.update = (id, o) => {
    const i = G.list.findIndex((r) => r.id === id);
    if (i < 0) return null;
    const r = G.clean(Object.assign({}, G.list[i], o, { id }), true);
    if (!r) return null;
    const old = G.list[i];
    // (only a change of the shape itself: switching it on / off, its time range or its style must not touch the path; the stored shape is
    //  rounded to 1e-4, so a re-save alone would look like a tiny move and, where the object is out of sight, wipe the path)
    const shapeEdit = ["x", "y", "w", "h", "pts", "shape"].some((k) => k in o);
    let rearm = null;
    if (PT && shapeEdit && old.path && r.path && (Math.abs(r.x - old.x) > 2e-4 || Math.abs(r.y - old.y) > 2e-4 || Math.abs(r.w - old.w) > 2e-4 || Math.abs(r.h - old.h) > 2e-4)) {
      // the user moved / resized a tracked region at this moment: keep its offset from the object (every key moves the same way); where it was lost, start the path here
      const t = T.player ? T.player.time || 0 : 0, shown = PT.pathAt(old.path, t), nb = { x: r.x, y: r.y, w: r.w, h: r.h };
      if (shown) PT.pathRebase(r.path, shown, nb); else { r.path = []; PT.pathAdd(r.path, t, nb); }
      if (S.patches && S.patches[id]) rearm = t;   // tracked: followed again from here, on the new box
    }
    if (JSON.stringify(r) === JSON.stringify(old)) return r;   // nothing changed: no history step
    record();
    if (!RH[id]) RH[id] = { u: [], r: [] };
    RH[id].u.push(JSON.stringify(G.list[i])); if (RH[id].u.length > 20) RH[id].u.shift(); RH[id].r.length = 0;
    G.list[i] = r; changed();
    if (rearm != null) armRegion(r, rearm);
    return r;
  };
  G.undoRegion = (id) => {
    const h = RH[id]; if (!h || !h.u.length) return false;
    const cur = G.list.find((r) => r.id === id); if (!cur) return false;
    h.r.push(JSON.stringify(cur));
    const prev = JSON.parse(h.u.pop());
    const i = G.list.findIndex((r) => r.id === id);
    if (i >= 0) G.list[i] = G.clean(Object.assign(prev, { id }), true);
    changed(); return true;
  };
  G.redoRegion = (id) => {
    const h = RH[id]; if (!h || !h.r.length) return false;
    const cur = G.list.find((r) => r.id === id); if (!cur) return false;
    h.u.push(JSON.stringify(cur));
    const next = JSON.parse(h.r.pop());
    const i = G.list.findIndex((r) => r.id === id);
    if (i >= 0) G.list[i] = G.clean(Object.assign(next, { id }), true);
    changed(); return true;
  };
  G.canUndoRegion = (id) => !!(RH[id] && RH[id].u.length);
  G.canRedoRegion = (id) => !!(RH[id] && RH[id].r.length);
  G.remove = (id) => { if (!G.list.some((r) => r.id === id)) return; record(); delete RH[id]; G.list = G.list.filter((r) => r.id !== id); if (S.trackIds) { S.trackIds = S.trackIds.filter((x) => x !== id); delete S.patches[id]; } changed(); };
  G.sticky = (id, mode) => {
    const r = G.list.find((x) => x.id === id); if (!r) return;
    if (mode === "global") { r.sticky = true; r.global = true; }
    else if (mode === "event") { r.sticky = true; r.global = false; }
    else { r.sticky = false; r.global = false; }
    saveGlobal(); changed(); return r.sticky ? (r.global ? "global" : "event") : "off";
  };
  /** When a region is on: from a to z (seconds), or the whole clip (null, null; also when a..z covers it all). One undo step. */
  G.setTimes = (id, a, z) => {
    const d = dur();
    if (a != null && z != null && a <= 0.05 && (!d || z >= d - 0.05)) { a = null; z = null; }
    const r = G.update(id, { start: a == null ? null : Math.max(0, a), end: z == null ? null : Math.max(0, z) });
    // a tracked region whose start was moved before its first tracked frame: follow it back in time to there
    let inf = r && S.patches[id]; const first = r && r.path && r.path.length ? r.path[0] : null;
    if (r && !inf && first != null && (a == null ? 0 : a) < first - 0.15) { inf = S.patches[id] = { lost: 0, passTok: {} }; if (!S.trackIds.includes(id)) S.trackIds.push(id); }   // (tracked in an earlier visit: its path is kept, the tracker isn't)
    if (inf && first != null && (a == null ? 0 : a) < first - 0.15 && !(inf.back && !inf.back.done)) { runBack(id, inf, first, a == null ? 0 : a); msg("Following it back to " + fmt(a || 0) + "…"); }
    // ... and its end moved past where the forward tracking stopped (it stopped at the old end): follow it on from its last seen frame
    const ev = T.player && T.player.ev, endNow = z == null ? (ev ? ev.duration : 0) : z;
    if (r && r.path && r.path.length && (!inf || !inf.pass || inf.pass.done || inf.pass.err || !inf.passTok)) {
      const P = r.path, n = P.length / 5; let k = -1;
      for (let i = n - 1; i >= 0; i--) if (P[i * 5 + 3] > 0) { k = i; break; }
      const lastT = k >= 0 ? P[k * 5] : null, lostAfter = k >= 0 && k < n - 1;   // (lost after it: it left the picture, the forward pass knows that already)
      if (lastT != null && !lostAfter && endNow > lastT + 0.2) {
        if (!inf) { inf = S.patches[id] = { lost: 0, passTok: {} }; if (!S.trackIds.includes(id)) S.trackIds.push(id); }
        inf.autoEnd = false;
        runPass(id, inf, lastT, { x: P[k * 5 + 1], y: P[k * 5 + 2], w: P[k * 5 + 3], h: P[k * 5 + 4] });
        msg("Following it on to " + fmt(endNow) + "…");
      }
    }
    return r;
  };
  G.clear = () => { if (G.list.length) { record(); G.list = []; changed(); } };
  G.toJSON = () => JSON.stringify({ type: "dashcam-studio-regions", version: 1, regions: G.list.map((r) => { const o = Object.assign({}, r); delete o.id; return o; }) }, null, 2);
  /** Add regions from a JSON file's text. Returns { added, skipped } or throws a plain-English Error. */
  G.fromJSON = (text) => {
    let o; try { o = JSON.parse(text); } catch (_) { throw new Error("That file is not a Dashcam Studio marks file."); }
    const arr = Array.isArray(o) ? o : o && o.type === "dashcam-studio-regions" && Array.isArray(o.regions) ? o.regions : null;
    if (!arr) throw new Error("That file is not a Dashcam Studio marks file.");
    let added = 0, skipped = 0; const before = snap();
    for (const x of arr) { const r = G.clean(x); if (r && G.list.length < G.MAX) { G.list.push(r); added++; } else skipped++; }
    if (added) { H.u.push(before); if (H.u.length > H.MAX) H.u.shift(); H.r.length = 0; changed(); }
    return { added, skipped };
  };

  // ── painter ────────────────────────────────────────────────────────────────────────────────────────────────────
  /** Trace the region's outline (pixel rect of the contain-fit `fit`). Rectangles snap OUTWARD to whole pixels so Remove leaves no seam. */
  function trace(ctx, fit, r) {
    if (r.shape === "ellipse") { const w = r.w * fit.w, h = r.h * fit.h; ctx.ellipse(fit.x + r.x * fit.w + w / 2, fit.y + r.y * fit.h + h / 2, Math.max(1, w / 2), Math.max(1, h / 2), 0, 0, Math.PI * 2); return; }
    if (r.shape === "poly" && r.pts) {
      ctx.moveTo(fit.x + r.pts[0] * fit.w, fit.y + r.pts[1] * fit.h);
      for (let i = 2; i < r.pts.length; i += 2) ctx.lineTo(fit.x + r.pts[i] * fit.w, fit.y + r.pts[i + 1] * fit.h);
      ctx.closePath();
    } else {
      const x0 = Math.floor(fit.x + r.x * fit.w), y0 = Math.floor(fit.y + r.y * fit.h), x1 = Math.ceil(fit.x + (r.x + r.w) * fit.w), y1 = Math.ceil(fit.y + (r.y + r.h) * fit.h);
      ctx.rect(x0, y0, x1 - x0, y1 - y0);
    }
  }
  /** Blur strength: cells about 40% of the region's short side, never smaller than 6 px. A 200 × 30 px plate becomes ~17 × 2 cells: no stroke survives. */
  G.radius = (dw, dh) => Math.max(6, Math.round(Math.min(dw, dh) * 0.4));
  /** Highlight (mark mode): nothing is hidden; a box, a circle or the shape's outline is drawn round the object, with a dark edge so it reads on
   *  any background. Line width from the picture size, so the viewer and the export look alike. */
  function mark(ctx, fit, r) {
    const lw = Math.max(2, Math.min(fit.w, fit.h) * 0.007), x0 = fit.x + r.x * fit.w, y0 = fit.y + r.y * fit.h, w = r.w * fit.w, h = r.h * fit.h;
    ctx.save(); ctx.lineJoin = "round"; ctx.lineCap = "round";
    ctx.beginPath();
    if (r.shape === "ellipse") ctx.ellipse(x0 + w / 2, y0 + h / 2, Math.max(2, w / 2), Math.max(2, h / 2), 0, 0, Math.PI * 2);
    else if (r.shape === "poly" && r.pts) trace(ctx, fit, r);
    else { const p = lw, rad = Math.min(w, h) * 0.12; T.draw && T.draw.rr ? T.draw.rr(ctx, x0 - p, y0 - p, w + 2 * p, h + 2 * p, rad) : ctx.rect(x0 - p, y0 - p, w + 2 * p, h + 2 * p); }
    ctx.strokeStyle = "rgba(0,0,0,0.55)"; ctx.lineWidth = lw * 2.2; ctx.stroke();
    ctx.strokeStyle = r.mc || MARK_COLORS[0]; ctx.lineWidth = lw; ctx.stroke();
    ctx.restore();
  }
  G.mark = mark;
  function paint(ctx, img, iw, ih, fit, r) {
    if (r.mode === "mark") { mark(ctx, fit, r); return; }
    ctx.save();
    ctx.beginPath(); trace(ctx, fit, r);
    if (r.mode === "remove") {
      ctx.fillStyle = "#000"; ctx.globalAlpha = 1; ctx.fill();
      if (r.shape === "poly") { ctx.strokeStyle = "#000"; ctx.lineWidth = 1.5; ctx.lineJoin = "round"; ctx.stroke(); }   // the anti-aliased edge: no light fringe
    } else {
      ctx.clip();
      if (typeof VideoFrame !== "undefined" && img instanceof VideoFrame) img = R.frameCanvas(img, iw, ih);   // WebKit ignores the source rect of a decoded frame
      const dx = fit.x + r.x * fit.w, dy = fit.y + r.y * fit.h, dw = Math.max(2, r.w * fit.w), dh = Math.max(2, r.h * fit.h);
      const sx = r.x * iw, sy = r.y * ih, sw = r.w * iw, sh = r.h * ih, pad = 0.25;
      R.softBlur(ctx, img, iw, ih, sx - sw * pad, sy - sh * pad, sw * (1 + 2 * pad), sh * (1 + 2 * pad), dx - dw * pad, dy - dh * pad, dw * (1 + 2 * pad), dh * (1 + 2 * pad), G.radius(dw, dh));
    }
    ctx.restore();
  }
  G.paint = paint;
  /** Export: draw this camera's regions at time t into cell `cell` (ctx is already flipped for a mirrored camera). */
  /** perf-1: the time of the decoded frame an export draws (its own timestamp; a frame is shown from its start until the next one), so a tracked
   *  box is looked up for that frame, as in the viewer and the tracking pass. Unknown: t. */
  const frameT = (t, img) => {
    try {
      if (typeof VideoFrame === "undefined" || !(img instanceof VideoFrame) || !isFinite(img.timestamp)) return t;
      const P = T.player, ev = P && P.ev, c = ev && ev.clips[P.clipIndexAt(t)]; if (!c) return t;
      const ft = c.start + img.timestamp / 1e6;
      return ft <= t + 1e-3 && ft > t - 0.1 ? +ft.toFixed(4) : t;
    } catch (_) { return t; }
  };
  G.frameT = frameT;
  G.burn = (ctx, cam, t, cell, iw, ih, img) => {
    t = frameT(t, img);
    if (S.trackIds && S.trackIds.length) { try { exportTrack(cam, t, iw, ih, img); } catch (e) { console.warn("track (export)", e); } }
    const rs = G.at(cam, t);
    if (!rs.length || !iw || !ih) return;
    const fit = R.contain(iw, ih, cell);
    for (const r of rs) paint(ctx, img, iw, ih, fit, r);
  };
  /** Viewer: the redact layer of this camera (tile tw × th css px); video is the <video>. */
  G.live = (ctx, cam, t, video, tw, th) => {
    const rs = G.at(cam, t);
    if (!rs.length) return;
    const iw = video.videoWidth, ih = video.videoHeight, fit = R.contain(iw, ih, { x: 0, y: 0, w: tw, h: th });
    for (const r of rs) {
      paint(ctx, video, iw, ih, fit, r);
      if (S.trackIds && S.trackIds.includes(r.id) && r.mode !== "mark") {
        const lostIt = (S.patches[r.id] && S.patches[r.id].lost >= 6);   // not seen for a moment: the blur coasts on, outlined red (it goes when the object leaves the picture)
        ctx.save(); ctx.strokeStyle = lostIt ? "#e5534b" : "#e6b450"; ctx.lineWidth = 2; ctx.setLineDash(lostIt ? [3, 5] : [6, 4]);
        ctx.beginPath(); trace(ctx, fit, r); ctx.stroke(); ctx.restore();
      }
      if (r.mode === "blur" && R.tintLike) { ctx.save(); ctx.beginPath(); trace(ctx, fit, r); ctx.clip(); R.tintLike(ctx, fit, [{ x: r.x, y: r.y, w: r.w, h: r.h }], cam); ctx.restore(); }
    }
  };
  const pf = {};
  /** 360 equirect export: frames with the regions burned in (a copy per camera that has an active region; the others pass through untouched). */
  G.prepareFrames = (frames, t) => {
    let out = frames;
    for (const cam of Object.keys(frames || {})) {
      const f = frames[cam], ft = f && f.img ? frameT(t, f.img) : t;
      if (f && f.img && S.trackIds && S.trackIds.length) { try { exportTrack(cam, ft, f.w, f.h, f.img); } catch (e) { console.warn("track (export)", e); } }
      const rs = f && f.img ? G.at(cam, ft) : EMPTY;
      if (!rs.length) continue;
      if (out === frames) out = Object.assign({}, frames);
      const c = pf[cam] || (pf[cam] = document.createElement("canvas"));
      if (c.width !== f.w || c.height !== f.h) { c.width = f.w; c.height = f.h; }
      const x = c.getContext("2d"); x.drawImage(f.img, 0, 0, f.w, f.h);
      const fit = { x: 0, y: 0, w: f.w, h: f.h };
      for (const r of rs) paint(x, c, f.w, f.h, fit, r);
      out[cam] = Object.assign({}, f, { img: c });
    }
    return out;
  };

  // ── screen mapping (editor) ────────────────────────────────────────────────────────────────────────────────────
  /** Where the camera's raw picture is on screen right now (client px), after the tile's contain-fit, zoom and mirror. */
  G.screenFit = (cam) => {
    const tile = T.player && T.player.tiles && T.player.tiles[cam];
    if (!tile) return null;
    const v = tile.vids[T.player.active];
    if (!v || !v.videoWidth) return null;
    const tr = tile.tile.getBoundingClientRect();
    const tw = tile.tile.clientWidth, th = tile.tile.clientHeight;
    if (!tw || !th) return null;
    const s = Math.min(tw / v.videoWidth, th / v.videoHeight), w = v.videoWidth * s, h = v.videoHeight * s;
    const f = { x: tr.left + (tw - w) / 2, y: tr.top + (th - h) / 2, w, h, mirrored: !!(T.layout && T.layout.mirrored(cam)), tile: tile.tile };
    // digital zoom (focus.js): the video and the redact layer are scaled by z about the tile's centre and shifted by (x, y) as seen on screen
    // (a mirrored camera is flipped after its own shift, so on screen it is the same plain zoom). Drawn points must go through it too, or a box
    // drawn zoomed in lands z times too big and off to the side once you zoom out.
    const F = T.focus;
    if (F && F.cam === cam && F.z > 1.001) {
      const cx = tr.left + tw / 2, cy = tr.top + th / 2;
      f.x = cx + F.x + (f.x - cx) * F.z; f.y = cy + F.y + (f.y - cy) * F.z; f.w *= F.z; f.h *= F.z; f.z = F.z;
    }
    return f;
  };
  /** client px → raw 0..1 (mirror undone); and back. */
  G.toRaw = (f, cx, cy) => { let u = (cx - f.x) / f.w; const v = (cy - f.y) / f.h; if (f.mirrored) u = 1 - u; return [clamp01(u), clamp01(v)]; };
  G.toScreen = (f, u, v) => [f.x + (f.mirrored ? 1 - u : u) * f.w, f.y + v * f.h];
  /** Ramer–Douglas–Peucker on a flat [x, y, …] list (iterative). */
  G.simplify = (p, eps) => {
    const n = p.length / 2;
    if (n < 3) return p.slice();
    const keep = new Uint8Array(n); keep[0] = keep[n - 1] = 1;
    const st = [[0, n - 1]];
    while (st.length) {
      const [a, b] = st.pop(); let md = 0, mi = -1;
      const ax = p[a * 2], ay = p[a * 2 + 1], bx = p[b * 2], by = p[b * 2 + 1], dx = bx - ax, dy = by - ay, L = Math.hypot(dx, dy);
      for (let i = a + 1; i < b; i++) { const d = L < 1e-6 ? Math.hypot(p[i * 2] - ax, p[i * 2 + 1] - ay) : Math.abs((p[i * 2] - ax) * dy - (p[i * 2 + 1] - ay) * dx) / L; if (d > md) { md = d; mi = i; } }   // (a closed loop: its ends meet, so the distance from that end)
      if (md > eps && mi > 0) { keep[mi] = 1; st.push([a, mi], [mi, b]); }
    }
    const out = []; for (let i = 0; i < n; i++) if (keep[i]) out.push(p[i * 2], p[i * 2 + 1]);
    return out;
  };

  // ── editor UI ──────────────────────────────────────────────────────────────────────────────────────────────────
  const UI = (G.UI = {});
  const S = G.ui;
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
  const camName = (c) => (T.CAM_LABEL && T.CAM_LABEL[c]) || c;
  const CAM_CONE = { front: "M10 4.5L6.2 0h7.6z", back: "M10 15.5L6.2 20h7.6z", left_pillar: "M7.4 9.5L1 5.2v8.6z", right_pillar: "M12.6 9.5L19 5.2v8.6z", left_repeater: "M7.4 6.5L.6 12.4l3.3 5.4z", right_repeater: "M12.6 6.5l6.8 5.9-3.3 5.4z" };
  const camIco = (c) => '<svg class="cam-ico" viewBox="0 0 20 20" aria-hidden="true"><path class="cone" d="' + (CAM_CONE[c] || "") + '"/><rect class="car" x="7" y="3.5" width="6" height="13" rx="2.6"/></svg>';
  const eventCams = () => T.GRID.filter((c) => T.player && T.player.ev && T.player.ev.cams && T.player.ev.cams.includes(c));
  function clearCamHover() { document.querySelectorAll(".tile.cr-cam-hover").forEach((t) => t.classList.remove("cr-cam-hover")); }
  function hoverCam(cam) {
    clearCamHover();
    const tile = T.player && T.player.tiles && T.player.tiles[cam] && T.player.tiles[cam].tile;
    if (tile) tile.classList.add("cr-cam-hover");
  }
  /* ── objects (ho-ids): marks of the same thing, on any cameras, share one object id (`link`); a mark without one is an object of its
     own. Numbered #1, #2, … in the order of the list; the same object keeps one colour. Set by a hand-off, or by hand (the Object button
     of a mark, or the Object chip while drawing). ── */
  const objKey = (r) => r.link || r.id;
  G.objects = () => { const m = new Map(); for (const r of G.list) { const k = objKey(r); if (!m.has(k)) m.set(k, { key: k, n: m.size + 1, marks: [] }); m.get(k).marks.push(r); } return [...m.values()]; };
  const objOf = (r) => G.objects().find((o) => o.key === objKey(r));
  const objLabel = (o) => "#" + o.n + " · " + [...new Set(o.marks.map((x) => camName(x.cam)))].join(", ");
  /** Make mark `id` part of object `key` (another mark's object), or (key null) an object of its own. Undoable, one colour per object. */
  G.setObject = (id, key) => {
    const r = G.list.find((x) => x.id === id); if (!r) return false;
    if (!key) {
      if (!r.link) return true;
      const old = r.link; G.update(id, { link: "" });
      const rest = G.list.filter((x) => x.link === old); if (rest.length === 1) G.update(rest[0].id, { link: "" });   // (one left on its own)
      return true;
    }
    const o = G.objects().find((x) => x.key === key); if (!o || o.key === objKey(r)) return !!o;
    const head = o.marks[0];
    if (!head.link) G.update(head.id, { link: head.id });
    const was = r.link; G.update(id, { link: head.link || head.id, ci: head.ci });
    LAB.push({ obj: head.link || head.id, cam: r.cam, label: "it", source: "linked", mark: id });
    if (was) { const rest = G.list.filter((x) => x.link === was); if (rest.length === 1) G.update(rest[0].id, { link: "" }); }
    return true;
  };
  function openObjMenu(btn, r) {
    let pop = document.getElementById("crObjPop");
    if (pop && !pop.hidden && pop.dataset.for === (r ? r.id : "draw")) { pop.hidden = true; return; }
    if (!pop) {
      pop = document.createElement("div"); pop.id = "crObjPop"; pop.className = "cr-campop cr-objpop"; pop.setAttribute("role", "listbox"); document.body.appendChild(pop);
      pop.addEventListener("click", (e) => {
        const opt = e.target.closest("[data-obj]"); if (!opt) return;
        pop.hidden = true; const key = opt.dataset.obj || null;
        if (pop.dataset.for === "draw") { S.linkTo = key; syncObjChip(); msg(key ? "The next mark you draw is " + objLabel(G.objects().find((o) => o.key === key)).split(" · ")[0] + " (the same object)." : "The next mark you draw is a new object."); return; }
        const reg = G.list.find((x) => x.id === pop.dataset.for); if (!reg) return;
        G.setObject(reg.id, key); const o = objOf(reg);
        msg(key ? camName(reg.cam) + " mark is now object #" + o.n + " (the same object as its other marks, same colour)." : camName(reg.cam) + " mark is now an object of its own (#" + o.n + ").");
        UI.sync(); drawLanes(); kick();
      });
      document.addEventListener("pointerdown", (e) => { if (!pop.hidden && !e.target.closest("#crObjPop") && !e.target.closest("[data-act='obj']") && !e.target.closest("#crBarObj")) pop.hidden = true; });
    }
    pop.dataset.for = r ? r.id : "draw";
    const cur = r ? objKey(r) : S.linkTo || null, objs = G.objects().filter((o) => !r || o.key !== objKey(r) || o.marks.length > 1);
    pop.innerHTML = '<div class="cr-objh">' + (r ? "This mark shows object…" : "The next mark is object…") + "</div>" +
      objs.map((o) => '<button type="button" class="cr-camopt cr-objopt' + (o.key === cur ? " on" : "") + '" data-obj="' + esc(o.key) + '" role="option" style="--lane:' + G.color(o.marks[0]) + '"><i class="cr-lane-dot"></i><span>' + esc(objLabel(o)) + "</span></button>").join("") +
      '<button type="button" class="cr-camopt cr-objopt' + (r && !r.link ? " on" : !r && !cur ? " on" : "") + '" data-obj="" role="option"><span>' + (r ? "Its own object (unlink)" : "A new object") + "</span></button>";
    pop.hidden = false;
    const box = btn.getBoundingClientRect(), w = pop.offsetWidth, h = pop.offsetHeight;
    pop.style.left = Math.max(8, Math.min(box.left, innerWidth - w - 8)) + "px";
    let top = box.bottom + 6; if (top + h > innerHeight - 8) top = Math.max(8, box.top - h - 6); pop.style.top = top + "px";
  }
  function syncObjChip() {
    const b = $("crBarObj"); if (!b) return;
    if (S.linkTo && !G.objects().some((o) => o.key === S.linkTo)) S.linkTo = null;
    const o = S.linkTo && G.objects().find((x) => x.key === S.linkTo);
    b.hidden = !G.list.length; b.innerHTML = '<span class="t">' + (o ? "Object #" + o.n : "New object") + "</span> ▾";
    b.style.setProperty("--lane", o ? G.color(o.marks[0]) : "transparent");
  }
  function openCamMenu(btn, r) {
    let pop = document.getElementById("crCamPop");
    if (pop && !pop.hidden && pop.dataset.for === r.id) { pop.hidden = true; clearCamHover(); return; }
    if (!pop) {
      pop = document.createElement("div");
      pop.id = "crCamPop"; pop.className = "cr-campop"; pop.setAttribute("role", "listbox");
      document.body.appendChild(pop);
      pop.addEventListener("pointerover", (e) => { const opt = e.target.closest("[data-cam]"); if (opt) hoverCam(opt.dataset.cam); });
      pop.addEventListener("pointerout", (e) => { if (!pop.contains(e.relatedTarget)) clearCamHover(); });
      pop.addEventListener("click", (e) => {
        const opt = e.target.closest("[data-cam]"); if (!opt) return;
        const reg = G.list.find((x) => x.id === pop.dataset.for), next = opt.dataset.cam;
        pop.hidden = true; clearCamHover();
        if (reg && next && next !== reg.cam) { G.update(reg.id, { cam: next }); msg("Moved to " + camName(next) + "."); }
      });
    }
    pop.dataset.for = r.id;
    pop.innerHTML = eventCams().map((c) => '<button type="button" class="cr-camopt' + (c === r.cam ? " on" : "") + '" data-cam="' + c + '" role="option" title="' + esc(camName(c)) + '">' + camIco(c) + '<span>' + esc(camName(c)) + '</span></button>').join("");
    pop.hidden = false;
    const box = btn.getBoundingClientRect(), w = pop.offsetWidth, h = pop.offsetHeight;
    let left = Math.max(8, Math.min(box.left, window.innerWidth - w - 8));
    let top = box.bottom + 6;
    if (top + h > window.innerHeight - 8) top = Math.max(8, box.top - h - 6);
    pop.style.left = left + "px"; pop.style.top = top + "px";
  }
  const fmt = (t) => { t = Math.max(0, t || 0); const m = Math.floor(t / 60), s = t - m * 60; return m + ":" + (s < 10 ? "0" : "") + s.toFixed(1); };
  const parseT = (s) => { s = String(s || "").trim(); if (!s) return NaN; const m = s.split(":").map(Number); if (m.some((x) => !isFinite(x) || x < 0) || m.length > 3) return NaN; return m.reduce((a, x) => a * 60 + x, 0); };
  const dur = () => (T.player && T.player.ev ? T.player.ev.duration || 0 : 0);
  function msg(text, bad) {
    const m = $("crMsg"), b = $("crBarMsg");
    if (m) { m.textContent = text || ""; m.classList.toggle("bad", !!bad); }
    if (b) { b.textContent = text || ""; b.classList.toggle("bad", !!bad); }
  }
  const overlays = {};
  function overlayFor(cam) {
    const tile = T.player.tiles[cam]; if (!tile) return null;
    let o = overlays[cam];
    if (!o || o.cv.parentNode !== tile.tile) {
      const cv = document.createElement("canvas"); cv.className = "cr-overlay"; cv.setAttribute("aria-hidden", "true");
      tile.tile.appendChild(cv); o = overlays[cam] = { cv, sig: "" };
      wirePointer(cam, cv);
    }
    return o;
  }
  function removeOverlays() { for (const c of Object.keys(overlays)) { overlays[c].cv.remove(); delete overlays[c]; } syncPicks([]); }
  /** Cameras showing on screen right now (present in the event, tile not hidden, laid out). */
  function visibleCams() {
    const P = T.player, ev = P && P.ev; if (!ev || !P.tiles) return [];
    return T.GRID.filter((c) => { const t = P.tiles[c]; if (!t || !(ev.cams || []).includes(c) || t.tile.classList.contains("off")) return false; const r = t.tile.getBoundingClientRect(); return r.width > 4 && r.height > 4; });
  }
  /** Several cameras on screen (grid / 6-up): the user has to say which one. One big camera: that one is it. */
  const isMulti = () => !(T.focus && T.focus.cam) && visibleCams().length > 1;
  // the pick layer: one real <button> per camera tile (Tab / Enter work, a label says what to do). It lets the pointer through: the tile's drawing canvas takes the tap or the drag.
  const picks = {};
  function syncPicks(want) {
    for (const c of Object.keys(picks)) if (!want.includes(c) || picks[c].parentNode !== (T.player.tiles[c] || {}).tile) { picks[c].remove(); delete picks[c]; }
    for (const c of want) {
      if (picks[c]) continue;
      const tile = T.player.tiles[c]; if (!tile) continue;
      const b = document.createElement("button"); b.type = "button"; b.className = "cr-pick"; b.dataset.cam = c;
      b.setAttribute("aria-label", "Draw on the " + camName(c) + " camera");
      b.innerHTML = '<span class="cr-pick-n">' + esc(camName(c)) + '</span><span class="cr-pick-h">Tap to draw here</span>';
      b.addEventListener("click", (e) => { e.stopPropagation(); choose(c, "key"); });   // keyboard Enter / Space (a pointer tap lands on the canvas instead)
      tile.tile.appendChild(b); picks[c] = b;
    }
  }
  const hot = (cam, on) => { const b = picks[cam]; if (b) b.classList.toggle("hot", !!on); };
  function shapeOf(o) { return o ? (o.shape === "poly" ? { shape: "poly", pts: o.pts } : { shape: o.shape === "ellipse" ? "ellipse" : "rect", x: o.x, y: o.y, w: o.w, h: o.h }) : null; }

  function drawOutline(ctx, f, tr, sh, strong, label) {
    ctx.beginPath();
    if (sh.shape === "poly") { sh.pts.forEach((v, i) => { if (i % 2) return; const [x, y] = G.toScreen(f, v, sh.pts[i + 1]); i ? ctx.lineTo(x - tr.left, y - tr.top) : ctx.moveTo(x - tr.left, y - tr.top); }); ctx.closePath(); }
    else { const [xa, ya] = G.toScreen(f, sh.x, sh.y), [xb, yb] = G.toScreen(f, sh.x + sh.w, sh.y + sh.h), x = Math.min(xa, xb) - tr.left, y = Math.min(ya, yb) - tr.top, w = Math.abs(xb - xa), h = Math.abs(yb - ya);
      if (sh.shape === "ellipse") ctx.ellipse(x + w / 2, y + h / 2, Math.max(1, w / 2), Math.max(1, h / 2), 0, 0, Math.PI * 2); else ctx.rect(x, y, w, h); }
    if (strong) { ctx.fillStyle = "rgba(230,180,80,0.18)"; ctx.fill(); }
    ctx.lineWidth = strong ? 2.5 : 1.5; ctx.strokeStyle = "rgba(0,0,0,0.75)"; ctx.setLineDash([]); ctx.stroke();
    ctx.lineWidth = strong ? 1.5 : 1; ctx.strokeStyle = strong ? "#ffd27a" : "rgba(255,255,255,0.8)"; ctx.setLineDash(strong ? [] : [5, 4]); ctx.stroke(); ctx.setLineDash([]);
  }
  /** ui-glass-7: the selected region in Move: corner handles (a box can be resized from them) and a small tag ("Blur · Box"). */
  function bboxOf(sh) {
    if (sh.shape !== "poly") return { x: sh.x, y: sh.y, w: sh.w, h: sh.h };
    let x0 = 1, y0 = 1, x1 = 0, y1 = 0; const p = sh.pts;
    for (let i = 0; i < p.length; i += 2) { x0 = Math.min(x0, p[i]); x1 = Math.max(x1, p[i]); y0 = Math.min(y0, p[i + 1]); y1 = Math.max(y1, p[i + 1]); }
    return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
  }
  function cornersOf(f, sh) {   // screen corners of a box: [raw corner, anchor (the opposite corner), screen point]
    const b = bboxOf(sh), c = [[b.x, b.y], [b.x + b.w, b.y], [b.x, b.y + b.h], [b.x + b.w, b.y + b.h]];
    return c.map((k, i) => ({ k, a: c[3 - i], s: G.toScreen(f, k[0], k[1]) }));
  }
  function drawHandles(ctx, f, tr, sh, tag) {
    if (sh.shape !== "poly") for (const c of cornersOf(f, sh)) { ctx.fillStyle = "#ffd27a"; ctx.strokeStyle = "rgba(0,0,0,.8)"; ctx.lineWidth = 1.5; ctx.beginPath(); ctx.rect(c.s[0] - tr.left - 5, c.s[1] - tr.top - 5, 10, 10); ctx.fill(); ctx.stroke(); }
    const cs = cornersOf(f, sh), x = Math.min(...cs.map((c) => c.s[0])) - tr.left, y = Math.min(...cs.map((c) => c.s[1])) - tr.top;
    ctx.font = "600 11px -apple-system, system-ui, sans-serif"; const w = ctx.measureText(tag).width + 12, ty = y > 22 ? y - 20 : y + 4;
    ctx.fillStyle = "rgba(20,24,32,.85)"; ctx.beginPath(); if (ctx.roundRect) ctx.roundRect(x, ty, w, 16, 8); else ctx.rect(x, ty, w, 16); ctx.fill();
    ctx.fillStyle = "#ffe3a3"; ctx.fillText(tag, x + 6, ty + 12);
  }
  let raf = 0;
  const drawClass = () => { document.body.classList.toggle("cr-drawing", !!(S.drawing || S.pick || S.move)); document.body.classList.toggle("cr-picking", !!S.pick); };   // while you draw, the HUD / map / car-view panels let the pointer through (they used to grab a stroke that began over them)
  function frame() {
    raf = 0; drawClass();
    const cams = new Set();
    let multi = false;
    if (S.pick || S.drawing) {
      multi = isMulti();
      if (S.pick && !multi) { const one = (T.focus && T.focus.cam) || visibleCams()[0]; if (one) choose(one, "auto"); }   // the user showed one camera some other way (camera bar, number key): that is the camera
    }
    if (multi) visibleCams().forEach((c) => cams.add(c));
    if (S.cam && (S.drawing || S.draft || S.editId || S.move)) cams.add(S.cam);
    if (S.peek) cams.add(S.peek.cam);
    syncPicks(S.pick && multi ? [...cams] : []);
    for (const c of Object.keys(overlays)) if (!cams.has(c)) { const o = overlays[c]; if (o.sig !== "") { const x = o.cv.getContext("2d"); x.clearRect(0, 0, o.cv.width, o.cv.height); o.sig = ""; } o.cv.style.pointerEvents = "none"; }
    for (const cam of cams) {
      const o = overlayFor(cam), f = G.screenFit(cam); if (!o) continue;
      const tr = f ? f.tile.getBoundingClientRect() : o.cv.parentNode.getBoundingClientRect();
      const dpr = Math.min(2, window.devicePixelRatio || 1), w = Math.max(1, Math.round(tr.width * dpr)), h = Math.max(1, Math.round(tr.height * dpr));
      const live = S.live;   // the shape being dragged
      const sig = [w, h, f ? [f.x, f.y, f.w, f.h, f.mirrored].map((v) => Math.round(v)).join(",") : "x", JSON.stringify(shapeOf(S.draft)), S.peek ? JSON.stringify(S.peek.sh) : "", live ? live.pts.length + ":" + live.pts[live.pts.length - 1] + live.pts[live.pts.length - 2] : "", G.list.map((r) => r.id + r.x + r.y + r.w + r.h + r.mode).join(), S.editId, S.drawing, S.pick, S.cam, S.move, S.sel, S.mv ? JSON.stringify(S.mv.sh) : ""].join("|");
      o.cv.style.pointerEvents = (S.pick && multi) || (S.drawing && f && (cam === S.cam || multi)) || (S.move && f && cam === S.cam) ? "auto" : "none";
      if (o.sig === sig) continue;
      o.sig = sig;
      if (o.cv.width !== w || o.cv.height !== h) { o.cv.width = w; o.cv.height = h; }
      const ctx = o.cv.getContext("2d"); ctx.setTransform(dpr, 0, 0, dpr, 0, 0); ctx.clearRect(0, 0, tr.width, tr.height);
      if (!f) continue;
      for (const r of G.list) if (r.cam === cam && r.id !== S.editId && !(S.move && r.id === S.sel)) drawOutline(ctx, f, tr, shapeOf(r), false);
      if (S.move && S.sel && cam === S.cam) { const r = G.list.find((x) => x.id === S.sel); if (r) { const sh = S.mv && S.mv.id === r.id ? S.mv.sh : shapeOf(r); drawOutline(ctx, f, tr, sh, true); drawHandles(ctx, f, tr, sh, (MODE_NAME[r.mode] || "Blur") + " · " + SHAPE_NAME[r.shape] + (isTracked(r) ? " · tracking" : "")); } }
      if (S.draft && cam === S.cam) drawOutline(ctx, f, tr, shapeOf(S.draft), true);
      if (S.peek && S.peek.cam === cam) drawOutline(ctx, f, tr, S.peek.sh, true);
      if (live) {
        const sh = S.shape === "free" ? { shape: "poly", pts: live.pts.length >= 4 ? live.pts : null } : { shape: S.tool === "circle" ? "ellipse" : "rect", x: Math.min(live.pts[0], live.pts[live.pts.length - 2]), y: Math.min(live.pts[1], live.pts[live.pts.length - 1]), w: Math.abs(live.pts[live.pts.length - 2] - live.pts[0]), h: Math.abs(live.pts[live.pts.length - 1] - live.pts[1]) };
        if (sh.shape === "rect" || sh.pts) drawOutline(ctx, f, tr, sh, true);
        else { ctx.beginPath(); live.pts.forEach((v, i) => { if (i % 2) return; const [x, y] = G.toScreen(f, v, live.pts[i + 1]); i ? ctx.lineTo(x - tr.left, y - tr.top) : ctx.moveTo(x - tr.left, y - tr.top); }); ctx.lineWidth = 2; ctx.strokeStyle = "#ffd27a"; ctx.stroke(); }
        // freehand: show only key points (start, end, and tap points) — not every intermediate sample
        if (S.shape === "free" && live.pts.length >= 2) {
          ctx.fillStyle = "#ffd27a"; ctx.strokeStyle = "rgba(0,0,0,.8)"; ctx.lineWidth = 1.5;
          const marks = new Set([0, live.pts.length - 2]);
          if (live.strokes) for (const s of live.strokes) marks.add(s);
          for (const i of marks) {
            if (i < 0 || i >= live.pts.length) continue;
            const [x, y] = G.toScreen(f, live.pts[i], live.pts[i + 1]);
            ctx.beginPath(); ctx.arc(x - tr.left, y - tr.top, 5, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
          }
        }
      }
    }
    if ((S.drawing || S.pick || S.draft || S.editId || S.peek || S.move) && !raf) raf = requestAnimationFrame(frame);
  }
  function kick() { if (!raf) raf = requestAnimationFrame(frame); }

  function wirePointer(cam, cv) {
    let id = null, pend = null;
    const stop = (e) => { e.stopPropagation(); };
    const SLOP = (e) => (e.pointerType === "mouse" ? 6 : 12);
    cv.addEventListener("click", stop); cv.addEventListener("dblclick", stop);
    /** A stroke begins at client point (x, y) on this camera: raw coordinates, mirror undone. */
    function begin(x, y) {
      const f = G.screenFit(cam); if (!f) return false;
      const [u, v] = G.toRaw(f, x, y);
      // freehand: single point; box: two points for the rect
      S.live = { pts: S.shape === "free" ? [u, v] : [u, v, u, v], strokes: [0], f, c0: [x, y], cb: [x, y, x, y] };
      UI.avoidBar(x, y, S.live.cb);
      kick(); return true;
    }
    cv.addEventListener("pointerover", (e) => { if (S.pick && e.pointerType === "mouse") hot(cam, true); });
    cv.addEventListener("pointerout", (e) => { if (e.pointerType === "mouse" && id === null) hot(cam, false); });
    cv.addEventListener("pointerdown", (e) => {
      e.stopPropagation();
      if (id !== null || (e.pointerType === "mouse" && e.button !== 0)) return;
      if (S.move && cam === S.cam) { moveDown(cam, e); return; }
      if (S.pick || (S.drawing && S.cam !== cam)) {   // no camera chosen yet (or another camera of the grid): wait to see whether this is a tap or a drag
        if (!S.pick && !S.drawing) return;
        e.preventDefault(); id = e.pointerId; try { cv.setPointerCapture(id); } catch (_) {}
        pend = { x: e.clientX, y: e.clientY }; hot(cam, true); return;
      }
      if (!S.drawing) return;
      const f = G.screenFit(cam); if (!f) return;
      e.preventDefault(); id = e.pointerId;
      try { cv.setPointerCapture(id); } catch (_) {}
      // freehand: press on a key point moves it; otherwise short press adds a point, drag continues
      if (S.shape === "free") {
        if (S.live && S.live.pts.length >= 2) {
          const f2 = G.screenFit(cam) || S.live.f;
          const R = e.pointerType === "mouse" ? 14 : 24;
          const marks = new Set([0, S.live.pts.length - 2]);
          if (S.live.strokes) for (const s of S.live.strokes) marks.add(s);
          for (const i of [...marks].reverse()) {
            if (i < 0 || i >= S.live.pts.length) continue;
            const [sx, sy] = G.toScreen(f2, S.live.pts[i], S.live.pts[i + 1]);
            if (Math.hypot(sx - e.clientX, sy - e.clientY) <= R) {
              S.live.dragIdx = i; S.live.dragFrom = { x: e.clientX, y: e.clientY, moved: false };   // (it moves once the pointer does; a tap is a tap)
              return;
            }
          }
        }
        pend = { x: e.clientX, y: e.clientY, freeTap: true };
        return;
      }
      begin(e.clientX, e.clientY);
    });
    cv.addEventListener("pointermove", (e) => {
      if (id !== e.pointerId) return;
      if (S.live && S.live.dragIdx != null) {
        e.stopPropagation(); e.preventDefault();
        const df = S.live.dragFrom; if (df && !df.moved) { if (Math.hypot(e.clientX - df.x, e.clientY - df.y) < 5) return; df.moved = true; }
        const f = G.screenFit(cam) || S.live.f, [u, v] = G.toRaw(f, e.clientX, e.clientY);
        S.live.pts[S.live.dragIdx] = u; S.live.pts[S.live.dragIdx + 1] = v;
        S.live.last = [u, v];
        kick(); return;
      }
      if (pend) {   // a drag that starts on a camera: that camera is the one, and the stroke goes on right there
        e.stopPropagation(); e.preventDefault();
        const dist = Math.hypot(e.clientX - pend.x, e.clientY - pend.y);
        // freehand: a short move stays a tap; a drag continues the same shape
        const need = pend.freeTap ? 12 : SLOP(e);
        if (dist < need) return;
        const p0 = pend; pend = null;
        S.cam = cam; S.pick = false; S.draft = null; S.drawing = true; hot(cam, false);
        UI.sync();
        if (S.shape === "free" && S.live) {
          // continue the same shape: add the drag start point, then pointermove adds more
          const f = G.screenFit(cam) || S.live.f, [u, v] = G.toRaw(f, p0.x, p0.y);
          const pts = S.live.pts;
          if (pts.length < 4000) { if (!S.live.strokes) S.live.strokes = [0]; S.live.strokes.push(pts.length); pts.push(u, v); S.live.redo = []; }
          S.live.last = [u, v];
        } else if (!begin(p0.x, p0.y)) { id = null; try { cv.releasePointerCapture(e.pointerId); } catch (_) {} return; }
      }
      if (!S.live) return;
      e.stopPropagation(); e.preventDefault();
      const f = G.screenFit(cam) || S.live.f, [u, v] = G.toRaw(f, e.clientX, e.clientY), p = S.live.pts;
      if (S.shape === "free") {
        const lx = p[p.length - 2], ly = p[p.length - 1];
        if (Math.hypot((u - lx) * f.w, (v - ly) * f.h) >= 3 && p.length < 4000) p.push(u, v);
      } else { p[2] = u; p[3] = v; }
      S.live.last = [u, v];
      const L = S.live, c = L.cb, c0 = L.c0;
      if (S.shape === "free") { c[0] = Math.min(c[0], e.clientX); c[1] = Math.min(c[1], e.clientY); c[2] = Math.max(c[2], e.clientX); c[3] = Math.max(c[3], e.clientY); }
      else { c[0] = Math.min(c0[0], e.clientX); c[1] = Math.min(c0[1], e.clientY); c[2] = Math.max(c0[0], e.clientX); c[3] = Math.max(c0[1], e.clientY); }
      UI.avoidBar(e.clientX, e.clientY, c);
    });
    const end = (e) => {
      if (id !== e.pointerId) return;
      e.stopPropagation(); id = null;
      try { cv.releasePointerCapture(e.pointerId); } catch (_) {}
      if (S.live && S.live.dragIdx != null) {
        const i = S.live.dragIdx, df = S.live.dragFrom, pts = S.live.pts; S.live.dragIdx = null; S.live.dragFrom = null;
        if (df && !df.moved && e.type !== "pointercancel" && S.drawing) {
          // a tap on a point: the first one closes the shape; the last one tapped twice finishes it
          const now = Date.now(), dbl = now - (S.live.lastTap || 0) < 400 && i === pts.length - 2; S.live.lastTap = now;
          const first = i === 0 || (Math.abs(pts[i] - pts[0]) < 1e-6 && Math.abs(pts[i + 1] - pts[1]) < 1e-6);
          if (pts.length >= 6 && (first || dbl)) { finishShape(cam, S.live); return; }
        }
        kick(); return;
      }
      if (pend) {   // a tap
        const wasFreeTap = pend.freeTap;
        pend = null; hot(cam, false);
        if (e.type === "pointercancel") return;
        // freehand: tap adds a point (non-continuous); double-tap or close to start completes
        if (S.drawing && S.shape === "free" && (wasFreeTap || S.cam === cam)) {
          const fresh = !S.live;   // (this tap starts the shape: its point is already the first one)
          if (!S.live) begin(e.clientX, e.clientY);
          if (!S.live) return;
          const f = G.screenFit(cam) || S.live.f, [u, v] = G.toRaw(f, e.clientX, e.clientY);
          const pts = S.live.pts;
          const lx = pts[pts.length - 2], ly = pts[pts.length - 1];
          const nearStart = pts.length >= 6 && Math.hypot((u - pts[0]) * f.w, (v - pts[1]) * f.h) < 20;
          const nearLast = Math.hypot((u - lx) * f.w, (v - ly) * f.h) < 8;
          const now = Date.now(), last = S.live.lastTap || 0;
          const isDbl = (now - last) < 400 && nearLast;
          S.live.lastTap = now;
          if (nearStart || (isDbl && pts.length >= 6)) {
            finishShape(cam, S.live);
            return;
          }
          // always add the point; nearLast only skips if it's truly the same spot and we already have points
          if (!fresh && pts.length < 4000 && !(nearLast && pts.length > 2)) { if (!S.live.strokes) S.live.strokes = [0]; S.live.strokes.push(pts.length); pts.push(u, v); S.live.redo = []; }
          S.live.last = [u, v];
          msg("Tap to add points. Double-tap or tap near the start to finish.");
          UI.sync(); kick();
          if (R && R.paint) R.paint();
          return;
        }
        if (!S.drawing || S.cam !== cam) choose(cam, "tap");
        return;
      }
      const live = S.live;
      if (!live || e.type === "pointercancel") return;
      // Freehand (lasso): one stroke, closed when you let go. Outline: the shape stays open for more taps / drags; double-tap, the first point or Done closes it
      if (S.shape === "free" && S.tool === "free" && live.pts.length >= 6) { S.live = null; finishShape(cam, live); return; }
      if (S.shape === "free") {
        msg("Tap or drag to add. Double-tap or tap near the start to finish.");
        UI.sync(); kick();
        if (R && R.paint) R.paint();
        return;
      }
      S.live = null;
      finishShape(cam, live);
    };
    cv.addEventListener("pointerup", end); cv.addEventListener("pointercancel", end);
    cv.addEventListener("touchmove", (e) => { if (S.drawing || S.pick || S.move) e.preventDefault(); }, { passive: false });   // iOS Safari: no page scroll / rubber band while drawing or picking
    cv.addEventListener("contextmenu", (e) => e.preventDefault());
  }
  /* ---- ui-glass-7: Move / adjust a saved region ----
     A press on a region of the camera selects it; a drag moves it, a drag from a corner handle of a box resizes it. One history step per drag.
     No pointer capture (Mac Safari): the drag follows window pointermove / pointerup. */
  const rawOf = (f, cx, cy) => { let u = (cx - f.x) / f.w; if (f.mirrored) u = 1 - u; return [u, (cy - f.y) / f.h]; };
  function regionAt(cam, f, cx, cy) {
    const [u, v] = rawOf(f, cx, cy), pad = 8 / Math.max(1, Math.min(f.w, f.h));
    const shown = new Set(G.at(cam, nowT()).map((r) => r.id));   // only what is on the picture now (not one switched off, out of its time range or out of sight)
    const sel = G.list.find((r) => r.id === S.sel && r.cam === cam && shown.has(r.id));
    const list = G.list.filter((r) => r.cam === cam && shown.has(r.id)).reverse();
    if (sel) list.unshift(sel);
    return list.find((r) => u >= r.x - pad && u <= r.x + r.w + pad && v >= r.y - pad && v <= r.y + r.h + pad) || null;
  }
  function moveDown(cam, e) {
    const f = G.screenFit(cam); if (!f) return;
    e.preventDefault();
    const R0 = e.pointerType === "mouse" ? 10 : 22;
    let r = G.list.find((x) => x.id === S.sel && x.cam === cam), kind = "move", anchor = null;
    if (r && r.shape !== "poly") { const c = cornersOf(f, r).find((k) => Math.hypot(k.s[0] - e.clientX, k.s[1] - e.clientY) <= R0); if (c) { kind = "size"; anchor = c.a; } }
    if (kind === "move") r = regionAt(cam, f, e.clientX, e.clientY);
    if (!r) { S.sel = null; msg("Press a mark to select it, then drag it. Drag a box's corner to resize it.", false); UI.sync(); kick(); return; }
    S.sel = r.id; const pid = e.pointerId, p0 = rawOf(f, e.clientX, e.clientY), sh0 = shapeOf(r), bb = bboxOf(sh0);
    S.mv = { id: r.id, sh: sh0 };
    const mv = (ev) => {
      if (ev.pointerId !== pid) return; ev.preventDefault();
      const ff = G.screenFit(cam) || f, p = rawOf(ff, ev.clientX, ev.clientY);
      if (kind === "size") {
        const q = [clamp01(p[0]), clamp01(p[1])], x = Math.min(anchor[0], q[0]), y = Math.min(anchor[1], q[1]);
        S.mv.sh = { shape: sh0.shape === "ellipse" ? "ellipse" : "rect", x, y, w: Math.max(0.01, Math.abs(q[0] - anchor[0])), h: Math.max(0.01, Math.abs(q[1] - anchor[1])) };
      } else {
        const du = Math.min(1 - bb.x - bb.w, Math.max(-bb.x, p[0] - p0[0])), dv = Math.min(1 - bb.y - bb.h, Math.max(-bb.y, p[1] - p0[1]));
        S.mv.sh = sh0.shape === "poly" ? { shape: "poly", pts: sh0.pts.map((t, i) => t + (i % 2 ? dv : du)) } : { shape: sh0.shape, x: sh0.x + du, y: sh0.y + dv, w: sh0.w, h: sh0.h };
      }
      UI.avoidBar(ev.clientX, ev.clientY, null); kick();
    };
    const up = (ev) => {
      if (ev.pointerId !== pid) return;
      removeEventListener("pointermove", mv, true); removeEventListener("pointerup", up, true); removeEventListener("pointercancel", up, true);
      const m = S.mv; S.mv = null;
      if (m && ev.type !== "pointercancel") { const { shape, ...rest } = m.sh; void shape; G.update(m.id, rest); }
      UI.sync(); kick();
    };
    addEventListener("pointermove", mv, true); addEventListener("pointerup", up, true); addEventListener("pointercancel", up, true);
    UI.sync(); kick();
  }
  /** Move mode on / off. On: the drawing pauses, the regions of this camera can be pressed and dragged. Off: back to drawing on the same camera. */
  let moveCap = null;
  function armMoveCapture() {
    if (moveCap) return;
    moveCap = (e) => {
      if (!S.move || e.button !== 0) return;
      const tile = e.target.closest && e.target.closest(".tile");
      if (!tile) return;
      const cam = tile.dataset && tile.dataset.cam;
      if (!cam) return;
      if (cam !== S.cam) {   // a region on another camera: select that one
        const f = G.screenFit(cam), r = f && regionAt(cam, f, e.clientX, e.clientY); if (!r) return;
        S.cam = cam; S.sel = r.id;
      }
      e.preventDefault(); e.stopPropagation();
      moveDown(cam, e);
    };
    document.addEventListener("pointerdown", moveCap, true);
  }
  /* Any region can be pressed and dragged while the Redact panel (or the tray) is open, without pressing Move first: the press selects it
     (the tray shows it: its style, Track for it, Delete), the drag moves it, a box's or circle's corner resizes it. */
  const redactOpen = () => { const U = T.searchUI; return !!(U && U.open && U.tab === "redact") || !!($("crBar") && !$("crBar").hidden); };
  document.addEventListener("pointerdown", (e) => {
    if ((e.pointerType === "mouse" && e.button !== 0) || S.move || S.pick || !redactOpen()) return;
    const tile = e.target.closest && e.target.closest(".tile"), cam = tile && tile.dataset && tile.dataset.cam; if (!cam) return;
    if (S.drawing && S.live) return;   // (a stroke is under way)
    const f = G.screenFit(cam); if (!f) return;
    G.sync();
    const r = regionAt(cam, f, e.clientX, e.clientY); if (!r) return;
    if (S.drawing) return;   // drawing a new region: a press inside an old one still draws (Move, or Done first, picks it)
    e.preventDefault(); e.stopPropagation();
    addEventListener("pointerup", () => setTimeout(hidePanelForDrawing, 0), { once: true, capture: true });   // after the drag: the tray takes over (the panel comes back with Done), so the two don't sit on top of each other
    S.sel = r.id; S.cam = cam; UI.move(true);
    msg(camName(cam) + " · " + (MODE_NAME[r.mode] || "Blur") + " · " + SHAPE_NAME[r.shape] + " selected. Drag it to move it; Track follows it" + (isTracked(r) ? " (on)" : "") + "; Delete removes it.");
    moveDown(cam, e);
  }, true);
  function disarmMoveCapture() { if (moveCap) { document.removeEventListener("pointerdown", moveCap, true); moveCap = null; } }
  UI.move = (on) => {
    on = on === undefined ? !S.move : !!on;
    if (on) {
      const sel = S.sel && G.list.find((r) => r.id === S.sel);
      const cam = (sel && sel.cam) || S.cam;
      if (!cam) { msg("Select a mark first.", true); return false; }
      const mine = G.list.filter((r) => r.cam === cam);
      if (!mine.length) { msg("No marks on the " + camName(cam).toLowerCase() + " camera.", true); return false; }
      G.sync();
      S.cam = cam; S.move = true; S.drawing = false; S.live = null; S.pick = false; S.draft = null; S.editId = null;
      if (!mine.some((r) => r.id === S.sel)) S.sel = mine[mine.length - 1].id;
      armMoveCapture();
      msg("Move: drag to move, drag a corner to resize.");
    } else { S.move = false; S.sel = null; S.mv = null; disarmMoveCapture(); }
    UI.sync(); kick(); return true;
  };
  UI.nudge = (dx, dy) => {
    const r = G.list.find((x) => x.id === S.sel); if (!r) return;
    const sh = shapeOf(r), bb = bboxOf(sh), du = Math.min(1 - bb.x - bb.w, Math.max(-bb.x, dx)), dv = Math.min(1 - bb.y - bb.h, Math.max(-bb.y, dy));
    G.update(r.id, sh.shape === "poly" ? { pts: sh.pts.map((t, i) => t + (i % 2 ? dv : du)) } : { x: r.x + du, y: r.y + dv });
  };
  /** Undo / redo: an unsaved shape first (it is not in the list yet), then the region history. */
  UI.canUndo = () => !!(S.draft && !S.editId) || (S.shape === "free" && S.live && S.live.pts && S.live.pts.length > 2) || G.canUndo();
  UI.canRedo = () => !!(S.undone && !S.draft) || (S.live && S.live.redo && S.live.redo.length) || G.canRedo();
  UI.undo = () => {
    // while drawing freehand: undo removes the last stroke (tap or drag segment)
    if (S.shape === "free" && S.live && S.live.pts && S.live.pts.length > 2 && S.drawing) {
      const st = S.live.strokes || [0];
      const cut = st.length > 1 ? st.pop() : 0;
      const removed = S.live.pts.slice(cut);
      if (!S.live.redo) S.live.redo = [];
      S.live.redo.push({ cut, pts: removed });
      S.live.pts.length = Math.max(2, cut);
      if (S.live.pts.length <= 2) {
        // keep the shape restorable: stash it so redo can bring it back
        S.undone = { shape: "poly", pts: removed, cam: S.cam, mode: S.mode };
        S.live = null; msg("Shape undone. Redo to restore.");
      } else msg("Last point undone.");
      UI.sync(); kick();
      if (R && R.paint) R.paint();
      return true;
    }
    if (S.draft && !S.editId && !S.move) { S.undone = S.draft; S.draft = null; S.drawing = !!S.cam; msg("Shape undone. Redo to restore."); UI.sync(); kick(); return true; }
    if (S.sel && G.undoRegion && G.undoRegion(S.sel)) { msg("Mark undone."); kick(); return true; }
    if (S.editId && G.undoRegion && G.undoRegion(S.editId)) { msg("Mark undone."); kick(); return true; }
    if (G.undo()) { msg("Undone."); kick(); if (R && R.paint) R.paint(); return true; }   // (also while drawing: the box / circle / highlight just saved goes)
    return false;
  };
  UI.redo = () => {
    // freehand shape was fully undone: restore it as a draft
    if (S.undone && S.undone.shape === "poly" && !S.draft && !S.live && S.drawing) {
      S.draft = S.undone; S.undone = null; S.drawing = false;
      msg("Shape restored."); UI.sync(); kick();
      if (R && R.paint) R.paint();
      return true;
    }
    // while drawing freehand: redo restores the last undone stroke
    if (S.shape === "free" && S.live && S.live.redo && S.live.redo.length && S.drawing) {
      const r = S.live.redo.pop();
      if (!S.live.strokes) S.live.strokes = [0];
      S.live.strokes.push(S.live.pts.length);
      S.live.pts.push(...r.pts);
      msg("Point redone.");
      UI.sync(); kick();
      if (R && R.paint) R.paint();
      return true;
    }
    if (S.undone && !S.draft && !S.move) { S.draft = S.undone; S.undone = null; S.drawing = false; msg("Shape back."); UI.sync(); kick(); return true; }
    if (G.redo()) { msg("Redone."); kick(); return true; }
    return false;
  };
  /** Track (tag track-v2). Two ways in:
   *  · a region is selected (press it while the Redact panel is open): Track switches following on / off for that region, from the frame on screen;
   *  · nothing selected: Track is a drawing mode. Every region you draw is followed; a "Track drawing" pill stays on screen (also in the six-camera
   *    view) while it is on, and turning it off ends the drawing completely. */
  S.track = false;
  S.trackIds = [];
  S.patches = {};
  UI.track = (on) => {
    const sel = S.move && S.sel && G.list.find((r) => r.id === S.sel);
    if (sel && on === undefined) return UI.trackRegion(sel.id);
    S.track = on === undefined ? !S.track : !!on;
    if (S.track) {
      if (S.draft && !S.editId) UI.save();   // a drawn, unsaved shape: saved now, and followed
      if (S.move) UI.move(false);
      if (!S.drawing && !S.pick) UI.draw();
      msg("Track: draw round an object on any camera. It is followed from this frame on.");
    } else { stopTrackDrawing(); msg("Track off."); }
    UI.sync(); kick(); syncTrackPill(); return true;
  };
  function stopTrackDrawing() {
    S.track = false; S.armOnSave = false;
    if (S.drawing || S.pick || S.draft) { resetForm(); reopenPanel(true); }
    syncTrackPill();
  }
  /** Follow / stop following one region (it stays where it is on screen now when following stops). */
  UI.trackRegion = (id, on) => {
    const r = G.list.find((x) => x.id === id); if (!r || !PT) return false;
    const now = isTracked(r);
    on = on === undefined ? !now : !!on;
    if (on && !now) { const info = armRegion(r, nowT()); msg(info ? "Tracking this mark from " + fmt(nowT()) + ". The bar under the timeline fills as it is followed." : "Couldn't read the picture here. Seek a little, then press Track again.", !info); }
    else if (!on && now) { untrack(r); msg("Tracking off. The mark stays where it is now."); }
    UI.sync(); kick(); if (R && R.paint) R.paint(); return true;
  };
  function untrack(r) {
    const inf = S.patches[r.id]; if (inf) { inf.passTok = null; closeReader(inf); }
    delete S.patches[r.id]; S.trackIds = S.trackIds.filter((x) => x !== r.id);
    const b = r.path && PT.pathAt(r.path, nowT()); if (b) PT.mapShape(r, b);
    delete r.path; rebuild(); G.save(); drawLanes();
  }
  /** (tests) forget the session's tracker of a region but keep its path, as after a reload */
  G.untrackSession = (id) => { const inf = S.patches[id]; if (inf) { inf.passTok = null; closeReader(inf); } delete S.patches[id]; S.trackIds = S.trackIds.filter((x) => x !== id); };
  G.untrack = (id) => { const r = G.list.find((x) => x.id === id); if (r) untrack(r); };
  /** The pill that says Track drawing is on (every camera view, the six-up grid included), with a button to turn it off. */
  function syncTrackPill() {
    let p = $("crTrackPill");
    if (!S.track) { if (p) p.hidden = true; document.body.classList.remove("cr-track-on"); return; }
    if (!p) {
      p = document.createElement("div"); p.id = "crTrackPill"; p.className = "cr-track-pill"; p.setAttribute("role", "status");
      p.innerHTML = '<span class="dot" aria-hidden="true"></span><span class="t">Track drawing is on: drag round an object on any camera</span><button type="button" class="btn small" id="crTrackOff">Turn off</button>';
      document.body.appendChild(p);
      $("crTrackOff").addEventListener("click", () => UI.track(false));
    }
    p.hidden = false; document.body.classList.add("cr-track-on");
  }
  function videoOf(cam) {
    const tile = T.player && T.player.tiles && T.player.tiles[cam];
    if (!tile) return null;
    const v = tile.vids && T.player ? tile.vids[T.player.active] : null;
    return v && v.videoWidth ? v : (tile.video && tile.video.videoWidth ? tile.video : null);
  }
  function iou(a, b) {
    const x1 = Math.max(a.x, b.x), y1 = Math.max(a.y, b.y), x2 = Math.min(a.x + a.w, b.x + b.w), y2 = Math.min(a.y + a.h, b.y + b.h);
    const inter = Math.max(0, x2 - x1) * Math.max(0, y2 - y1);
    const u = a.w * a.h + b.w * b.h - inter;
    return u > 0 ? inter / u : 0;
  }
  function detBoxes(cam) {
    const D = T.detect; if (!D || !D.trackedLive || !T.player) return [];
    return D.trackedLive(cam, T.player.time || 0) || [];
  }
  function lockDet(cam, r) {
    let best = null, sc = 0.22;
    for (const b of detBoxes(cam)) {
      const o = iou(r, b);
      const cx = r.x + r.w / 2, cy = r.y + r.h / 2;
      const inside = cx >= b.x && cx <= b.x + b.w && cy >= b.y && cy <= b.y + b.h;
      const s = Math.max(o, inside ? 0.36 : 0);
      if (s > sc) { sc = s; best = b; }
    }
    return best;
  }
  function rememberAnchor(r, hit) {
    return { cx: hit.x + hit.w / 2, cy: hit.y + hit.h / 2, hw: hit.w || 0.01, hh: hit.h || 0.01, rx: r.x, ry: r.y, rw: r.w, rh: r.h, pts: r.pts ? r.pts.slice() : null };
  }
  function placeOnHit(r, a, hit) {
    const sx = hit.w / a.hw, sy = hit.h / a.hh, ncx = hit.x + hit.w / 2, ncy = hit.y + hit.h / 2;
    if (a.pts) {
      const pts = [];
      for (let i = 0; i < a.pts.length; i += 2) pts.push(ncx + (a.pts[i] - a.cx) * sx, ncy + (a.pts[i + 1] - a.cy) * sy);
      r.pts = pts;
      let x0 = 1, y0 = 1, x1 = 0, y1 = 0;
      for (let i = 0; i < pts.length; i += 2) { x0 = Math.min(x0, pts[i]); x1 = Math.max(x1, pts[i]); y0 = Math.min(y0, pts[i + 1]); y1 = Math.max(y1, pts[i + 1]); }
      r.x = x0; r.y = y0; r.w = Math.max(0.01, x1 - x0); r.h = Math.max(0.01, y1 - y0);
    } else {
      r.w = Math.max(0.01, a.rw * sx); r.h = Math.max(0.01, a.rh * sy);
      r.x = ncx + (a.rx + a.rw / 2 - a.cx) * sx - r.w / 2;
      r.y = ncy + (a.ry + a.rh / 2 - a.cy) * sy - r.h / 2;
    }
    r.x = Math.max(0, Math.min(1 - r.w, r.x));
    r.y = Math.max(0, Math.min(1 - r.h, r.y));
  }
  // ── tracker glue (tag track-v2) ──────────────────────────────────────────────────────────────────────────────────
  // js/patch-track.js does the matching (motion model, scale, ambiguity test, sub-pixel). This part feeds it frames, keeps the region's PATH
  // (r.path) and handles the detector lock, seeks, replays and the exporter. A lost object keeps its blur while it coasts (behind a pole, a
  // red dashed outline says it is not seen); when it leaves the picture, or stays unseen for PT.DEFAULTS.coastT, the blur goes ("lost" key in the
  // path) and the whole frame is searched for any of its kept looks every 0.3 s: when it shows up again the blur comes back and tracking goes on.
  const grabCv = document.createElement("canvas");
  /** Grey raster of the part `plan` (0..1 of the picture) of a video / canvas / bitmap / decoded frame of size iw × ih. */
  function grabGrey(src, iw, ih, plan) {
    if (!src || !iw || !ih) return null;
    if (typeof VideoFrame !== "undefined" && src instanceof VideoFrame && R.frameCanvas) src = R.frameCanvas(src, iw, ih);   // WebKit ignores the source rect of a decoded frame
    grabCv.width = plan.SW; grabCv.height = plan.SH;
    const ctx = grabCv.getContext("2d", { willReadFrequently: true });
    ctx.imageSmoothingEnabled = true; ctx.imageSmoothingQuality = plan.nw * iw > 3 * plan.SW ? "high" : "low";   // a big shrink (the whole-frame search): average, don't alias
    let d;
    try { ctx.drawImage(src, plan.nx * iw, plan.ny * ih, plan.nw * iw, plan.nh * ih, 0, 0, plan.SW, plan.SH); d = ctx.getImageData(0, 0, plan.SW, plan.SH).data; } catch (_) { return null; }
    const g = new Float32Array(plan.SW * plan.SH);
    for (let i = 0; i < g.length; i++) g[i] = d[i * 4] * 0.299 + d[i * 4 + 1] * 0.587 + d[i * 4 + 2] * 0.114;
    return { g, W: plan.SW, H: plan.SH, ox: plan.nx, oy: plan.ny, ow: plan.nw, oh: plan.nh };
  }
  const nowT = () => (T.player && T.player.time) || 0;
  const boxOf = (r) => ({ x: r.x, y: r.y, w: r.w, h: r.h });
  // ── the tracking pass (track-v2) ─────────────────────────────────────────────────────────────────────────────────
  // Following an object does not depend on playback: a hidden <video> of the region's camera is stepped through the clip 0.1 s at a time
  // (seek, wait for the frame, look), from the moment tracking starts to the end of the clip, faster than real time. Each look writes the
  // region's path, which the viewer, scrubbing and the export read. The same result on every browser and every run (it used to depend on
  // how fast the page could keep up while playing: on a busy Mac the box fell behind). The region's bar under the timeline fills as it goes.
  // With Object detection on, the app's fast YOLO looks at a crop round the object every 0.5 s (0.25 s while the match is weak) and puts the
  // box right (PT assist). When the object leaves the picture its blur goes, the whole frame is searched every 0.3 s, and the neighbouring
  // camera is searched for it (hand-off, below).
  const PASS_DT = 0.1;
  const readerHost = (() => { let h = null; return () => { if (!h || !h.isConnected) { h = document.createElement("div"); h.className = "cr-readers"; h.setAttribute("aria-hidden", "true"); h.style.cssText = "position:fixed;left:-10000px;top:0;width:320px;height:200px;overflow:hidden;opacity:0;pointer-events:none"; document.body.appendChild(h); } return h; }; })();
  const once = (el, ev, ms) => new Promise((res) => { let done = false; const f = () => { if (done) return; done = true; el.removeEventListener(ev, f); clearTimeout(tm); res(true); }; const tm = setTimeout(() => { if (!done) { done = true; el.removeEventListener(ev, f); res(false); } }, ms); el.addEventListener(ev, f); });
  /** A hidden video of one camera that gives the frame at event time t (null when the camera has no footage there). */
  function makeReader(cam) {
    const v = document.createElement("video"); v.muted = true; v.playsInline = true; v.preload = "auto"; v.setAttribute("playsinline", ""); v.style.cssText = "width:320px;height:200px";
    readerHost().appendChild(v);
    let ci = -1, busy = Promise.resolve(), rvfcOk = true, rvfcMiss = 0;
    const at = async (t) => {
      const P = T.player, ev = P && P.ev; if (!ev) return null;
      const i = P.clipIndexAt(t), c = ev.clips[i], it = c && c.files && c.files[cam];
      if (!it || !it.blob) return null;
      if (ci !== i) { ci = i; v.src = it.url || (it.url = URL.createObjectURL(it.blob)); if (v.readyState < 2) await once(v, "loadeddata", 4000); }
      const lt = Math.max(0, Math.min((isFinite(v.duration) ? v.duration : c.dur || 60) - 0.04, t - c.start));
      if (Math.abs(v.currentTime - lt) > 0.0005) {
        const fr = v.requestVideoFrameCallback && rvfcOk ? new Promise((res) => { try { v.requestVideoFrameCallback((now, m) => res(m && isFinite(m.mediaTime) ? m.mediaTime : true)); } catch (_) { res(false); } }) : null;
        v.currentTime = lt; await once(v, "seeked", 4000); v._ft = null;
        if (fr) {   // (the decoded frame is really there, not the previous one). A browser that never calls back for a hidden video: seeked only, after twice
          const got = await Promise.race([fr, new Promise((res) => setTimeout(() => res(false), 120))]);
          if (got) rvfcMiss = 0; else if (++rvfcMiss >= 2) rvfcOk = false;
          // perf-1: the time of the frame that was decoded. A seek to t shows the frame that STARTS at or before t (up to one frame earlier):
          // a key stamped t but measured on that frame put the box one frame behind on every other key, a judder while playing
          if (typeof got === "number" && got <= lt + 1e-3 && got > lt - 0.1) v._ft = +(c.start + got).toFixed(4);
        }
      }
      return v.videoWidth && v.readyState >= 2 ? v : null;
    };
    return { cam, v, at: (t) => (busy = busy.then(() => at(t), () => at(t))), close: () => { try { v.removeAttribute("src"); v.load(); } catch (_) {} v.remove(); } };
  }
  G._mk = (cam) => makeReader(cam);   // (tests: time the hidden-video reader)
  function closeReader(info) { if (info && info.rd) { info.rd.close(); info.rd = null; } }
  /** The kept path up to (not including) time t: re-tracking from t replaces what came after. */
  function dropKeys(path, a, b) { for (let i = path.length - 5; i >= 0; i -= 5) if (path[i] > a && path[i] < b) path.splice(i, 5); }
  function cutPath(path, t) { for (let i = 0; i < path.length; i += 5) if (path[i] >= t - 1e-6) { path.length = i; return; } }
  let saveTimer = 0;
  const saveSoon = () => { clearTimeout(saveTimer); saveTimer = setTimeout(() => G.save(), 1200); };
  /** Start following region r from time t (default now): a key at t where the region is drawn, then the pass. */
  function armRegion(r, t, opt) {
    if (!r || !PT) return null;
    if (t == null) t = nowT();
    let back = !(opt && opt.noBack);
    if (S.hoPending && S.hoPending.to === r.cam) {   // drawn after "Draw it myself": linked to the region it came from, its style and colour
      const src = G.list.find((x) => x.id === S.hoPending.from); S.hoPending = null;
      if (src) { const link = src.link || src.id; src.link = link; r.link = link; r.ci = src.ci; if (r.start == null) r.start = Math.max(0, t - 0.05); back = false; }
    }
    const old = S.patches[r.id]; if (old) { old.passTok = null; closeReader(old); }
    const info = { lost: 0, t0: t };
    if (!r.path) r.path = []; else cutPath(r.path, t);
    PT.pathAdd(r.path, t, boxOf(r));
    // a tracked region is on from where it was put on the object (before that the box is not on anything); its bar's left end can be
    // dragged back. An end it already has stays.
    if (t > 0.05 && (r.start == null || r.start < t - 0.05)) r.start = +t.toFixed(3);
    info.autoEnd = r.end == null;
    S.patches[r.id] = info; if (!S.trackIds.includes(r.id)) S.trackIds.push(r.id);
    rebuild(); G.save();
    runPass(r.id, info, t);
    if (t > 0.15 && back) runBack(r.id, info, t, 0);   // and back in time from there, to where the object came into view (not for a hand-off: it came from the other camera then)
    return info;
  }
  G.arm = (id, t) => armRegion(G.list.find((x) => x.id === id), t);
  /** One detector look round the tracker's box on frame v at time t; the box it puts right (or null). */
  async function assistAt(tr, v, cam, t, weak) {
    const D = T.detect, b = tr.box, cw = Math.min(1, b.w * 2.2), ch = Math.min(1, b.h * 2.2);
    const crop = { x: Math.max(0, Math.min(1 - cw, b.x + b.w / 2 - cw / 2)), y: Math.max(0, Math.min(1 - ch, b.y + b.h / 2 - ch / 2)), w: cw, h: ch };
    let dets = null;
    try { dets = await D.detectImage(v, v.videoWidth, v.videoHeight, { conf: 0.3, noFix: true, cam, slot: "fast", crops: [crop], tilesOnly: true, cropConf: 0.3 }); } catch (_) { return null; }
    return tr.assist(dets, t, Object.assign({}, b), weak);
  }
  const detOn = () => { const D = T.detect; return !!(D && D.detectImage && D.enabled && D.enabled()); };
  /** The time of the frame a look at the playing video sees: its own presentation time (R.camTime), not the player's clock. */
  const process_ft = (lv) => (R && R.camTime ? R.camTime(null, lv) : T.player.time);
  /** The pass itself: from t0 to the end of the clip (or of the region's time range). Stops when the region is removed, re-armed or untracked. */
  async function runPass(id, info, t0, boxStart) {
    const tok = (info.passTok = {}), ev = T.player && T.player.ev; if (!ev) return;
    const cur = () => { const r = G.list.find((x) => x.id === id); return r && r.path && S.patches[id] === info && info.passTok === tok ? r : null; };
    let r = cur(); if (!r) return;
    const rd = (info.rd = makeReader(r.cam));
    info.pass = { t0, t: t0, end: ev.duration, done: false };
    drawLanes();
    try {
      let v = await rd.at(t0); r = cur(); if (!r) return;
      if (!v) throw new Error("no picture at " + t0.toFixed(1) + " s");
      const o = { fw: v.videoWidth, fh: v.videoHeight }, box0 = boxStart || boxOf(r), im0 = grabGrey(v, o.fw, o.fh, PT.createPlan(box0, o));
      if (!im0) throw new Error("the picture can't be read");
      let tr = (info.tr = PT.create(im0, box0, t0, o));
      info.col = colorSig(v, box0);
      const det = detOn();
      if (det) { try { if (T.detect.loadFast) await T.detect.loadFast(); } catch (_) {} await assistAt(tr, v, r.cam, t0, false); }   // the first look: which detection is it?
      let hidden = false, lastSearch = -9, lastDet = t0, n = 0, tPrev = t0, lastK = t0, liveFrom = null, redoTo = -1;
      const P = T.player, sleep = (ms) => new Promise((res) => setTimeout(res, ms));
      for (;;) {
        r = cur(); if (!r) return;
        const end = Math.min(ev.duration, r.end != null ? r.end : ev.duration); info.pass.end = end;
        // the frame to look at: while the video plays and has caught up with the pass, the picture on screen (its exact frame time; no
        // second decoder busy seeking); otherwise the hidden video, 0.1 s on from the last look (paused, or ahead of playback)
        // (fallen far behind playback, e.g. seeked forward: carry on from the picture on screen; the tracker searches wider after a gap)
        // (while it plays, never the hidden video: a second decoder seeking beside six playing ones is slow on many machines)
        if (P && P.playing && P.time < tPrev + 0.04) { await sleep(30); continue; }
        // paused again after following it on the playing picture (looks at uneven times, a busy machine): that stretch is done again on the
        // hidden video, every 0.1 s, from where it began. What is saved, scrubbed and exported is the careful result.
        if (liveFrom != null && !(P && P.playing)) {
          const b0 = PT.pathAt(r.path, liveFrom);
          // a fresh tracker from the frame where that stretch began (what it learnt on the playing picture may have drifted), the keys of the
          // stretch replaced one by one as it is redone (the path stays whole meanwhile)
          const vf = b0 ? await rd.at(liveFrom) : null; r = cur(); if (!r) return;
          const imf = vf && grabGrey(vf, o.fw, o.fh, PT.createPlan(b0, o));
          if (imf) { redoTo = tPrev; tr = info.tr = PT.create(imf, b0, liveFrom, o); const vv = PT.pathVelocity ? PT.pathVelocity(r.path, liveFrom) : null; if (vv) tr.rewind(b0, liveFrom, vv); hidden = false; info.hidden = false; tPrev = liveFrom; lastK = liveFrom; lastDet = liveFrom - 1; lastSearch = -9; if (det) await assistAt(tr, vf, r.cam, liveFrom, false); }
          liveFrom = null; continue;
        }
        let t, lv = P && P.playing ? videoOf(r.cam) : null;
        if (lv) {
          const ft = process_ft(lv);
          if (!(ft > tPrev + 0.03)) { await sleep(25); continue; }   // the same frame as last time: wait for the next one
          t = +ft.toFixed(3); v = lv; if (liveFrom == null) liveFrom = tPrev;
          if (t - tPrev < 0.08) { await sleep(Math.round((0.08 - (t - tPrev)) * 1000)); continue; }   // about 10 looks a second
        } else {
          t = +(tPrev + PASS_DT).toFixed(3);
          if (t > end + 1e-6) break;
          v = await rd.at(t);
        }
        if (t > end + 1e-6) { if (liveFrom != null) { while (P && P.playing && cur()) await sleep(200); continue; } break; }   // (the end reached while playing: redo that stretch once paused)
        r = cur(); if (!r) return; if (!v) break;
        if (t <= redoTo + 1e-6 || (redoTo > 0 && tPrev < redoTo)) dropKeys(r.path, tPrev + 1e-6, Math.min(t + 0.044, redoTo + 0.044));   // redoing: the live keys up to here go
        tPrev = t;
        const tk = !lv && v._ft != null && v._ft > lastK + 1e-4 && v._ft <= t + 1e-3 ? v._ft : t;   // the decoded frame's own time (perf-1)
        if (tk === lastK) continue; lastK = tk;
        if (hidden) {
          if (t - lastSearch >= 0.3 - 1e-6) { lastSearch = t; const im = grabGrey(v, o.fw, o.fh, tr.searchPlan()); if (im && tr.reacquire(im, tk)) { hidden = false; info.hidden = false; } }   // (keys again once two more looks confirm it)
        } else {
          const im = grabGrey(v, o.fw, o.fh, tr.plan(tk));
          if (im) {
            const res = tr.update(im, tk);
            let box = res.ok && res.probation ? null : res.ok || !res.hide ? res.box : null;
            const weak = !res.ok || res.score < 0.75;
            if (det && !res.hide && t - lastDet >= (weak || tr.assistSoon ? 0.25 : 0.5) - 1e-6) { lastDet = t; const nb = await assistAt(tr, v, r.cam, tk, weak); r = cur(); if (!r) return; if (nb && box) box = nb; }
            if (res.ok && res.probation) { /* found again, not confirmed yet: nothing drawn */ }
            else if (box) { PT.pathAdd(r.path, tk, box); info.lost = 0; if (res.ok && res.score >= 0.7 && t - (info.colT || -9) > 0.8) { info.col = colorSig(v, tr.box); info.colT = t; } }
            else if (res.hide) {
              hidden = true; info.hidden = true; lastSearch = t;
              if (!PT.pathLostAt(r.path, tk)) PT.pathAdd(r.path, tk, null);   // "lost from here": nothing is drawn
              if (res.gone && !info.hoDone) { info.hoDone = true; handoffFind(id, info, tr, tk); }   // (looked for in the next camera, alongside)
            }
          }
        }
        info.pass.t = t;
        if (++n % 4 === 0) { drawLanes(); saveSoon(); passBadge(id, info); if (Math.abs(nowT() - t) < 1 && R && R.paint) R.paint(); await new Promise((res) => setTimeout(res, 0)); }
      }
      info.pass.done = true;
      // and it ends where the object left for good (it was lost and not found again before the end): the bar shows the stretch it is on
      r = cur();
      if (r && info.autoEnd && r.end == null && r.path.length >= 10) {
        const P = r.path, n = P.length;
        if (P[n - 2] === 0 && P[n - 1] === 0) { const tl = P[n - 5]; if (tl > (r.start || 0) + 0.2 && tl < ev.duration - 0.2) { r.end = +tl.toFixed(3); rebuild(); } }
      }
    } catch (e) { console.warn("track pass", e); if (info.pass) info.pass.err = String((e && e.message) || e); msg("Tracking stopped: " + ((e && e.message) || e) + ".", true); }
    finally {
      if (info.rd === rd) closeReader(info);
      if (info.passTok === tok) { G.save(); drawLanes(); if (R && R.paint) R.paint(); try { UI.sync(); } catch (_) {} }
    }
  }
  function passBadge(id, info) {
    const el = document.querySelector('#crList li[data-id="' + id + '"] .cr-trk-t'); if (!el || !info.pass) return;
    const pct = Math.round(100 * Math.max(0, Math.min(1, (info.pass.t - info.pass.t0) / Math.max(0.1, info.pass.end - info.pass.t0))));
    el.textContent = "Tracking " + pct + " %";
  }
  /** Tracking BACK in time from t0 (the moment it was drawn, or the earliest key) down to `until` (default the start of the clip): the same
   *  tracker on frames taken in reverse order (its own clock runs t0 − t, so its motion model just sees the object move the other way).
   *  It stops where the object is lost (it came into view, or was hidden), and the region's start moves back to the earliest frame it was
   *  seen in. Runs beside the forward pass (its own hidden video). */
  async function runBack(id, info, t0, until) {
    const btok = (info.backTok = {}), ev = T.player && T.player.ev; if (!ev || !PT) return;   // (its own token: the forward pass may be restarted beside it)
    const cur = () => { const r = G.list.find((x) => x.id === id); return r && r.path && S.patches[id] === info && info.backTok === btok && info.passTok ? r : null; };
    let r = cur(); if (!r) return;
    const box0 = PT.pathAt(r.path, t0); if (!box0) return;
    const rd = makeReader(r.cam), lo = Math.max(0, until || 0);
    info.back = { t0, t: t0, lo, done: false }; drawLanes();
    let earliest = t0;
    try {
      let v = await rd.at(t0); r = cur(); if (!r || !v) return;
      const o = { fw: v.videoWidth, fh: v.videoHeight }, im0 = grabGrey(v, o.fw, o.fh, PT.createPlan(box0, o)); if (!im0) return;
      const tr = PT.create(im0, box0, 0, o), det = detOn();
      if (det) await assistAt(tr, v, r.cam, 0, false);
      let lastDet = 0, n = 0, lastK = t0;
      for (let t = +(t0 - PASS_DT).toFixed(3); t >= lo - 1e-6; t = +(t - PASS_DT).toFixed(3)) {
        v = await rd.at(t); r = cur(); if (!r) return; if (!v) break;
        const tk = v._ft != null && v._ft < lastK - 1e-4 && v._ft <= t + 1e-3 ? v._ft : t; if (tk >= lastK - 1e-4) continue; lastK = tk;   // the decoded frame's own time (perf-1)
        const tau = +(t0 - tk).toFixed(4), im = grabGrey(v, o.fw, o.fh, tr.plan(tau)); if (!im) break;
        const res = tr.update(im, tau), weak = !res.ok || res.score < 0.75;
        let box = res.ok && res.probation ? null : res.ok || !res.hide ? res.box : null;
        if (det && !res.hide && tau - lastDet >= (weak || tr.assistSoon ? 0.25 : 0.5) - 1e-6) { lastDet = tau; const nb = await assistAt(tr, v, r.cam, tau, weak); r = cur(); if (!r) return; if (nb && box) box = nb; }
        if (res.hide || !box) break;   // lost going back: this is where it came into view (or was hidden)
        if (!res.ok) continue;         // coasting a look or two: no key, go on
        PT.pathAdd(r.path, tk, box); earliest = tk; info.back.t = t;
        if (++n % 4 === 0) { drawLanes(); saveSoon(); await new Promise((res2) => setTimeout(res2, 0)); }
      }
    } catch (e) { console.warn("track back", e); }
    finally {
      rd.close();
      r = cur();
      if (r && info.back) {
        info.back.done = true;
        // on from where it was first seen: earlier than that the box would sit on nothing (also when its start was dragged further back)
        const first = r.path.length ? r.path[0] : earliest, st = first <= 0.15 ? null : +first.toFixed(3);
        if ((r.start == null ? 0 : r.start) !== (st == null ? 0 : st)) { r.start = st; if (until > 0.15 && st != null && st > until + 0.2) msg("Followed it back to " + fmt(st) + ": before that it isn't in the picture (or can't be told apart)."); }
        rebuild(); G.save(); drawLanes(); if (R && R.paint) R.paint(); try { UI.sync(); } catch (_) {}
      }
    }
  }
  G.trackBack = (id, until) => { const r = G.list.find((x) => x.id === id), info = S.patches[id]; if (!r || !r.path || !info) return false; runBack(id, info, r.path[0], until); return true; };
  /** Export: wait for the regions still being tracked (the export pauses the player, so a stretch followed while playing is redone first). */
  G.whenTracked = async (status, cancelled) => {
    const busy = () => S.trackIds.filter((id) => { const inf = S.patches[id]; return inf && inf.passTok && ((inf.pass && !inf.pass.done && !inf.pass.err) || (inf.back && !inf.back.done)); });
    if (!busy().length) return;
    if (status) status("Finishing the tracking of " + busy().length + " mark" + (busy().length === 1 ? "" : "s") + "…");
    for (let i = 0; i < 3000 && busy().length && !(cancelled && cancelled()); i++) await new Promise((r) => setTimeout(r, 100));
  };
  /** Wait for a region's pass to finish (tests and tools). */
  G.passDone = (id) => new Promise((res) => { const chk = () => { const inf = S.patches[id]; if (!inf || !inf.passTok || ((!inf.pass || inf.pass.done || inf.pass.err) && (!inf.back || inf.back.done))) res(inf && inf.pass); else setTimeout(chk, 100); }; chk(); });
  /** Where the regions sit at the player's time (Move, the list and the editor act on what is shown), and hand-off questions that are due. */
  function followPatches() {
    if (!T.player || !PT) return;
    const t = nowT();
    if (HO.queue.length || HO.active) { try { handoffTick(t); } catch (e) { console.warn("hand-off", e); } }
    if (!S.trackIds.length) return;
    S.trackIds = S.trackIds.filter((id) => G.list.some((r) => r.id === id));
    if (G.sync(t)) { if (R && R.paint) R.paint(); kick(); }
  }
  // ── camera hand-off (track-v2) ──────────────────────────────────────────────────────────────────────────────────────
  // A tracked object that leaves one camera's picture through a side edge goes into the neighbouring camera (js/handoff.js: front → right
  // pillar → right repeater → back → left repeater → left pillar → front). The pass then looks at that camera (its own hidden video) for
  // up to 4 s: the app's detector on the half of the picture it comes in on, the same kind of thing (car / person / bike …), a similar colour.
  // When playback reaches the moment it was found, the video pauses with a purple box: "Is this it?". Yes starts a tracked region there in
  // the same style and colour, linked to the first (1/2, 2/2 in the list). Not this one looks on; Draw it myself lets you point it out;
  // Stop ends it. Nothing is handed over without a yes. Off with the panel's "Follow into the next camera".
  const HOK = "tdc.regions.handoff";
  G.handoffOn = () => { try { return localStorage.getItem(HOK) !== "0"; } catch (_) { return true; } };
  G.setHandoff = (on) => { try { localStorage.setItem(HOK, on ? "1" : "0"); } catch (_) {} if (!on) { HO.queue.length = 0; handoffEnd(); } UI.sync(); };
  const HO = (G.ho = { active: null, queue: [] });
  const colCv = document.createElement("canvas"); colCv.width = colCv.height = 12;
  /** Colour of the middle of a box (mean red, green, blue, 0..255), from a video or decoded frame. */
  function colorSig(src, b) {
    if (!src || !b || !src.videoWidth) return null;
    const iw = src.videoWidth, ih = src.videoHeight, c = 0.6, x = (b.x + b.w * (1 - c) / 2) * iw, y = (b.y + b.h * (1 - c) / 2) * ih, w = Math.max(2, b.w * c * iw), h = Math.max(2, b.h * c * ih);
    try {
      const ctx = colCv.getContext("2d", { willReadFrequently: true }); ctx.drawImage(src, x, y, w, h, 0, 0, 12, 12);
      const d = ctx.getImageData(0, 0, 12, 12).data; let r = 0, g = 0, bl = 0; for (let i = 0; i < d.length; i += 4) { r += d[i]; g += d[i + 1]; bl += d[i + 2]; }
      const n = d.length / 4; return [r / n, g / n, bl / n];
    } catch (_) { return null; }
  }
  /** 0..1: how alike two colours are (hue and brightness; cameras differ in exposure, so brightness counts less). */
  function colorLike(a, b) {
    if (!a || !b) return 0.5;
    const la = (a[0] + a[1] + a[2]) / 3 + 1, lb = (b[0] + b[1] + b[2]) / 3 + 1;
    const ca = a.map((v) => v / la), cb = b.map((v) => v / lb), dc = Math.hypot(ca[0] - cb[0], ca[1] - cb[1], ca[2] - cb[2]), dl = Math.abs(Math.log(la / lb));
    // grey cars differ by brightness alone (a dark grey car is not a white one): brightness counts more when neither colour has much hue
    const grey = Math.max(Math.hypot(ca[0] - 1, ca[1] - 1, ca[2] - 1), Math.hypot(cb[0] - 1, cb[1] - 1, cb[2] - 1)) < 0.15;
    return Math.max(0, 1 - dc * 1.6 - dl * (grey ? 0.7 : 0.35));
  }
  const KIND = { car: "vehicle", truck: "vehicle", bus: "vehicle", motorcycle: "vehicle", bicycle: "bike", person: "person" }, kindOf = (l) => KIND[l] || l;
  const KIND_NAME = { vehicle: "vehicle", bike: "bike", person: "person" };
  /** The object left region `id`'s camera at time t: which neighbour, and is it there? (runs alongside the pass) */
  function handoffFind(id, info, tr, t) {
    const r = G.list.find((x) => x.id === id);
    if (!r || !G.handoffOn() || !T.handoff || !T.handoff.entryFor) return;
    const b = tr.box, u = tr._u, cx = u ? u.cx : b.x + b.w / 2;
    const side = b.x + b.w >= 0.9 || cx > 0.85 ? "right" : b.x <= 0.1 || cx < 0.15 ? "left" : null;
    if (!side) return;   // it went out at the top or bottom, or faded away in the middle: no neighbour to look in
    const e = T.handoff.entryFor(r.cam, side), ev = T.player && T.player.ev;
    if (!e || !ev || !(ev.cams || []).includes(e.to)) return;
    const h = { from: id, cam: r.cam, to: e.to, entry: e.entry, side, t0: t, at: t, kind: tr._anchor ? tr._anchor.group : null, col: info.col, skip: [], cand: null, state: "search" };
    HO.queue.push(h); drawLanes();
    handoffSearch(h, t);
  }
  /* ── following it across ALL the cameras (Object detection on) ──
     From the camera it left, the next one (js/handoff.js) is searched from 1 s BEFORE it left (neighbouring cameras overlap: a car close by is
     seen by two at once) to 2.5 s after, every 0.1 s, with the detector on the whole picture: something of the same kind near the edge it
     comes in on, with a similar colour, that then moves on into the picture. That detection is followed from frame to frame (where its speed
     says it should be, a similar size), back to where it first showed and on until it is gone. If it leaves through a side edge, the next
     camera is searched the same way, and so on (each camera once). Fast and close objects (a car passing the pillar camera in half a
     second, huge in the picture) are followed by their detections, which the look-matching tracker can't do. One question for all of them. */
  const CHAIN_DT = 0.1;
  const isKind = (h, d) => (h.kind ? kindOf(d.label) === h.kind : !!KIND[d.label]) && !(d.w > 0.9 && d.h > 0.7) && d.w * d.h > 0.002;   // (not the car's own body across the whole rear fisheye; a car right next to you can fill most of a picture)
  /* ho-perf: what the hand-off costs. The detector is the expensive part (one run per look); the looks are cut down four ways:
     · a shared cache of detections per camera, frame and crop (the search window, the following back and on, and every candidate tried
       look at the same frames: each frame is run once);
     · the window is searched in the strip the object comes in through (a zoomed look: small cars far off are found better too), first
       round the moment it left, the rest of the window only when nothing good was there;
     · a frame of that strip that hasn't changed since the last look (parked, waiting at a light) is not looked at again;
     · once found, it is followed by the look-matching tracker, with the detector checking every 0.4 s and whenever the tracker is unsure
       or the object changes size fast (a car passing close by), on a crop round where it should be. */
  const DC = new Map(), DC_MAX = 500;
  HO.stats = { calls: 0, cached: 0, gated: 0 };
  G.hoStats = () => Object.assign({}, HO.stats);
  const cropKey = (c) => (c ? [c.x, c.y, c.w, c.h].map((v) => v.toFixed(3)).join(",") : "all");
  /** Detections on camera `cam` at time t (the whole picture, or a zoomed look at `crop`), each frame and crop run once. → { v, dets } */
  async function detAt(rd, cam, t, crop) {
    const ev = T.player && T.player.ev; if (DC.ev !== ev) { DC.clear(); DC.ev = ev; }
    const v = await rd.at(t); if (!v) return null;
    const k = cam + "|" + t.toFixed(3) + "|" + cropKey(crop);
    if (DC.has(k)) { HO.stats.cached++; return { v, dets: DC.get(k) }; }
    let dets = [];
    HO.stats.calls++;
    try { dets = await T.detect.detectImage(v, v.videoWidth, v.videoHeight, crop ? { conf: 0.3, noFix: true, cam, slot: "fast", crops: [crop], tilesOnly: true, cropConf: 0.3 } : { conf: 0.3, noFix: true, cam, slot: "fast" }); } catch (_) { dets = []; }
    dets = dets || []; DC.set(k, dets); if (DC.size > DC_MAX) DC.delete(DC.keys().next().value);
    return { v, dets };
  }
  const detAll = (rd, cam, t) => detAt(rd, cam, t, null);
  /** A crop round box b, `k` times its size (null: as good as the whole picture). */
  function cropRound(b, k) {
    const cw = Math.min(1, Math.max(0.12, b.w * k)), ch = Math.min(1, Math.max(0.12, b.h * k));
    if (cw > 0.8 && ch > 0.8) return null;
    return { x: Math.max(0, Math.min(1 - cw, b.x + b.w / 2 - cw / 2)), y: Math.max(0, Math.min(1 - ch, b.y + b.h / 2 - ch / 2)), w: cw, h: ch };
  }
  /** A tiny grey copy of part of the picture (motion gating: has anything changed there since the last look?). */
  const gateCv = document.createElement("canvas"); gateCv.width = 24; gateCv.height = 18;
  function thumbOf(v, c) {
    try {
      const iw = v.videoWidth, ih = v.videoHeight, x = gateCv.getContext("2d", { willReadFrequently: true });
      x.drawImage(v, c.x * iw, c.y * ih, c.w * iw, c.h * ih, 0, 0, 24, 18);
      const d = x.getImageData(0, 0, 24, 18).data, g = new Float32Array(24 * 18);
      for (let i = 0; i < g.length; i++) g[i] = 0.299 * d[i * 4] + 0.587 * d[i * 4 + 1] + 0.114 * d[i * 4 + 2];
      return g;
    } catch (_) { return null; }
  }
  const thumbDiff = (a, b) => { if (!a || !b) return Infinity; let s = 0; for (let i = 0; i < a.length; i++) s += Math.abs(a[i] - b[i]); return s / a.length; };
  /** How different two colours are in hue alone (brightness left out: sun and shade change it on the same car). 0 = same. */
  function hueOff(a, b) {
    if (!a || !b) return 0;
    const la = (a[0] + a[1] + a[2]) / 3 + 1, lb = (b[0] + b[1] + b[2]) / 3 + 1;
    return Math.hypot(a[0] / la - b[0] / lb, a[1] / la - b[1] / lb, a[2] / la - b[2] / lb);
  }
  /* vreid-1: what the object looks like (vehicle re-identification, js/detect.js loadVehReid). Each object keeps, for this session, the looks
     that are it (the tracked mark itself, and every camera you said Yes to or that was found for it) and the ones that are not ("Not it").
     A candidate's likeness = its best match with the "it" looks, held down by its best match with the "not it" ones. Without the model
     (it couldn't load on this device): the old colour comparison. */
  const OBJAPP = new Map();   // object key (link or id) → { pos: [Float32Array], neg: [Float32Array] }
  const VE = new Map(), VE_MAX = 300;
  const vcv = document.createElement("canvas"); vcv.width = vcv.height = 208;
  const vreidOn = () => !!(T.detect && T.detect.vreidInfo && T.detect.vreidInfo());
  async function vembed(v, b, key) {
    if (!vreidOn() || !v || !b || !v.videoWidth) return null;
    if (key && VE.has(key)) return VE.get(key);
    const iw = v.videoWidth, ih = v.videoHeight, x0 = Math.max(0, b.x) * iw, y0 = Math.max(0, b.y) * ih, x1 = Math.min(1, b.x + b.w) * iw, y1 = Math.min(1, b.y + b.h) * ih;
    if (x1 - x0 < 6 || y1 - y0 < 6) return null;
    let e = null;
    try {
      const x = vcv.getContext("2d", { willReadFrequently: true }); x.drawImage(v, x0, y0, x1 - x0, y1 - y0, 0, 0, 208, 208);
      const px = x.getImageData(0, 0, 208, 208).data; HO.stats.embeds = (HO.stats.embeds || 0) + 1;
      const r = await T.detect.embedVehicle(px.buffer.slice(0)); e = r.emb; HO.stats.embMs = (HO.stats.embMs || 0) + (r.ms || 0);
    } catch (_) { e = null; }
    if (key && e) { VE.set(key, e); if (VE.size > VE_MAX) VE.delete(VE.keys().next().value); }
    return e;
  }
  const dot = (a, b) => { let s = 0; for (let i = 0; i < a.length; i++) s += a[i] * b[i]; return s; };
  /** 0..1 likeness of embedding e to the object (null: no model or no looks yet). */
  function appLike(app, e) {
    if (!app || !e || !app.pos.length) return null;
    const p = Math.max(...app.pos.map((q) => dot(q, e))), n = app.neg.length ? Math.max(...app.neg.map((q) => dot(q, e))) : -1;
    // (cosines of the same car seen by two cameras ~0.35-0.6, of other cars ~0.1-0.3: mapped onto 0..1; a closer "not it" look pulls it down)
    const lp = Math.max(0, Math.min(1, (p - 0.15) / 0.4)), ln = Math.max(0, Math.min(1, (n - 0.15) / 0.4));
    return n > p ? lp * 0.3 : Math.max(0, lp - 0.5 * ln);
  }
  G.appOf = (key) => OBJAPP.get(key) || null;   // (tests)
  /** The looks of the object a hand-off is for: from the tracked mark's own path (a few frames where it was whole in the picture). */
  async function appInit(h) {
    const D = T.detect; if (!D || !D.loadVehReid) return null;
    if (h.kind && h.kind !== "vehicle") return null;
    await D.loadVehReid();
    if (!vreidOn()) return null;
    const src = G.list.find((x) => x.id === h.from); if (!src) return null;
    const key = src.link || src.id, app = OBJAPP.get(key) || { pos: [], neg: [] }; OBJAPP.set(key, app); h.app = app; h.appKey = key;
    if (app.pos.length >= 3 || !src.path) return app;
    const P = src.path, ts = [];
    for (let i = 0; i < P.length; i += 5) { const t = P[i], x = P[i + 1], w = P[i + 3]; if (w > 0 && t <= h.t0 + 0.05 && t >= h.t0 - 3 && x > 0.02 && x + w < 0.98 && w > 0.04) ts.push(i); }
    const pick = ts.length <= 3 ? ts : [ts[ts.length - 1], ts[Math.floor(ts.length / 2)], ts[0]];
    const rd = makeReader(src.cam);
    try {
      for (const i of pick) { const v = await rd.at(P[i]); const e = await vembed(v, { x: P[i + 1], y: P[i + 2], w: P[i + 3], h: P[i + 4] }, src.cam + "|" + P[i].toFixed(3) + "|src"); if (e) app.pos.push(e); }
    } finally { rd.close(); }
    return app;
  }
  /** The keys of a stretch that show it best: whole in the picture (not cut off by an edge), neither tiny nor filling it; up to n, spread out. */
  function bestViews(keys, n) {
    const ok = keys.filter(([, b]) => b.x > 0.015 && b.x + b.w < 0.985 && b.y > 0.01 && b.y + b.h < 0.99 && b.w >= 0.05 && b.w <= 0.55);
    const pool = ok.length ? ok : keys.filter(([, b]) => b.w >= 0.04).sort((a, b) => Math.min(b[1].x + b[1].w, 1) - Math.max(b[1].x, 0) - (Math.min(a[1].x + a[1].w, 1) - Math.max(a[1].x, 0))).slice(0, 2);
    const by = pool.slice().sort((a, b) => b[1].w - a[1].w), out = [];
    for (const k of by) { if (out.length >= n) break; if (out.every((q) => Math.abs(q[0] - k[0]) >= 0.25)) out.push(k); }
    return out;
  }
  /** How much a found stretch looks like the object: its best looks (two), the best match → { like 0..1 | null, emb }. */
  async function stretchLook(h, sg) {
    const views = bestViews(sg.keys, 2); if (!views.length) return { like: null, emb: null };
    const app = { pos: h.app.pos.concat(h.chain.map((q) => q.emb).filter(Boolean)), neg: h.app.neg };
    const rd = makeReader(sg.cam); let best = null, emb = null;
    try {
      for (const [t, b] of views) { const v = await rd.at(t); const e = await vembed(v, b, sg.cam + "|" + t.toFixed(3) + "|" + cropKey(b)); const l = appLike(app, e); if (l != null && (best == null || l > best)) { best = l; emb = e; } }
    } finally { rd.close(); }
    return { like: best, emb };
  }
  /** One look of a found stretch (its best view). */
  async function segEmbed(sg) {
    const k = bestViews(sg.keys, 1)[0]; if (!k) return null;
    const rd = makeReader(sg.cam);
    try { const v = await rd.at(k[0]); return await vembed(v, k[1], sg.cam + "|" + k[0].toFixed(3) + "|" + cropKey(k[1])); } finally { rd.close(); }
  }
  /* ho-geo: where the cameras point (js/pano.js calibration: direction, field of view, lens) turns a place in a picture into a direction round
     the car. From how fast the object turns round the car as it leaves one camera, the moment it should come into the next one follows
     (cameras that overlap: before it has left). A soft guide for the search, not a rule: a car close by is seen from cameras a metre or two
     apart, so the directions don't quite agree. */
  /* ho-3d: the road round the car. Each camera's direction, tilt and field of view, and where it is mounted (metres: x right, y up,
     z forward); a point in a picture is a ray from the camera, and where a vehicle's box touches the road (its bottom middle) is a place on
     the road round the car. The same vehicle seen by two cameras lands on the same place, and a vehicle moves smoothly from one camera's
     part of the road into the next: the hand-off checks both.
     HW4 cameras (pictures about 3:2): fitted on a real minute of footage (2026-10-19 10:53:18, 500 vehicles seen by two cameras at once;
     their positions agree to ~2.4 m, directions to ~3.7°), left and right kept symmetric. Other cameras: js/pano.js's defaults.
     Pixels are square: a vertical offset is measured in picture widths (h/w), as horizontally. */
  const GEO0 = { front: { yaw: 0, pitch: -3, fov: 70, model: "rect", pos: [0, 1.3, 0.6] }, back: { yaw: 180, pitch: -18, fov: 125, model: "kb", pos: [0, 1.0, -2.3] },
    left_pillar: { yaw: -58, pitch: -6, fov: 90, model: "kb", pos: [-0.85, 1.2, -0.1] }, right_pillar: { yaw: 58, pitch: -6, fov: 90, model: "kb", pos: [0.85, 1.2, -0.1] },
    left_repeater: { yaw: -132, pitch: -8, fov: 85, model: "kb", pos: [-0.95, 0.9, 1.2] }, right_repeater: { yaw: 132, pitch: -8, fov: 85, model: "kb", pos: [0.95, 0.9, 1.2] } };
  const GEO_HW4 = { front: { yaw: 0, pitch: -6.1, fov: 127.1, model: "rect", pos: [0, 1.3, 0.6] }, back: { yaw: 180, pitch: -36, fov: 176.1, model: "kb", pos: [0, 1.0, -2.3] },
    left_pillar: { yaw: -70.1, pitch: -5.6, fov: 76.3, model: "kb", pos: [-0.85, 1.2, -0.1] }, right_pillar: { yaw: 70.1, pitch: -5.6, fov: 76.3, model: "kb", pos: [0.85, 1.2, -0.1] },
    left_repeater: { yaw: -128.8, pitch: -6.1, fov: 94.8, model: "kb", pos: [-0.95, 0.9, 1.2] }, right_repeater: { yaw: 128.8, pitch: -6.1, fov: 94.8, model: "kb", pos: [0.95, 0.9, 1.2] } };
  /** Which camera set made this event: HW4 (pictures about 3:2, e.g. 1448 × 938, front 2896 × 1876) or older (4:3, 1280 × 960); by shape,
   *  so a scaled-down copy is recognised too. */
  function camSet() {
    try {
      const P = T.player; if (P && P.tiles) for (const c of ["front", "left_pillar", "back"]) { const v = P.tiles[c] && P.tiles[c].vids[P.active]; if (v && v.videoWidth) return v.videoWidth / v.videoHeight > 1.45 ? "hw4" : "hw3"; }
    } catch (_) {}
    return S.camSet || "hw3";
  }
  /* ho-rig: the measured rig (js/rig.js: lens, mounting, the road under each camera). Where the object stands on the road and how it moves
     round the car give when AND where it comes into the next camera and how big it is there; each file's own telemetry gives its clock (the
     six files of a clip don't start together: on the measured drive the back file is 0.35 s off the front). Used for pictures of the
     measured shape (HW4); the direction-only guess below stays for others and for objects whose feet can't be placed. */
  function rigOk(cam, t) {
    const RG = T.rig, P = T.player, ev = P && P.ev; if (!RG || !RG.ok || !ev) return false;
    const c = ev.clips[P.clipIndexAt(t)], inf = c && c.files && c.files[cam] && c.files[cam].info;
    return !!(inf && RG.ok(cam, inf.width, inf.height));
  }
  async function rigClocks(t) {
    const RG = T.rig, P = T.player; if (!RG || !RG.clocksFor || !P || !P.ev) return {};
    try { return (await RG.clocksFor(P.ev, P.clipIndexAt(t))) || {}; } catch (_) { return {}; }
  }
  /** predictEntry, from the road when it can be: → { t, sigma, box?, hM?, src } with t in camera `to`'s clip time, or null. */
  async function predictEntryRig(cam, keys, to, entry) {
    const RG = T.rig, last = keys && keys.length ? keys[keys.length - 1][0] : null;
    if (last != null && rigOk(cam, last) && rigOk(to, last)) {
      const clk = await rigClocks(last), shift = RG.clock(cam, clk) - RG.clock(to, clk);
      const p = RG.predictEntry(cam, keys, to);
      if (p) return { t: p.t + shift, sigma: p.sigma, box: p.box, hM: p.hM, dist: p.dist, shift, src: "rig" };
      const q = predictEntry(cam, keys, to, entry); if (q) return Object.assign(q, { t: q.t + shift, shift, src: "bearing" });
      return shift ? { t: null, shift, src: "clock" } : null;
    }
    const q = predictEntry(cam, keys, to, entry); return q && Object.assign(q, { src: "bearing" });
  }
  G.predictEntryRig = predictEntryRig;   // (tests)
  function camGeo(cam) {
    const set = camSet(); S.camSet = set;
    const k = (set === "hw4" ? GEO_HW4 : GEO0)[cam];
    return k && isFinite(k.yaw) && isFinite(k.fov) ? k : null;
  }
  function camAspect(cam) {
    try { const P = T.player, v = P.tiles[cam].vids[P.active]; if (v && v.videoWidth) return v.videoHeight / v.videoWidth; } catch (_) {}
    return camSet() === "hw4" ? (cam === "front" ? 1876 / 2896 : 938 / 1448) : 0.75;
  }
  const rd2 = (d) => (d * Math.PI) / 180;
  /** The ray (unit vector, car frame) through picture point (u, v) of camera `cam`. */
  function rayOf(cam, u, v) {
    const g = camGeo(cam); if (!g) return null;
    const asp = camAspect(cam), dx = (u - 0.5) * 2, dy = -(v - 0.5) * 2 * asp, r = Math.hypot(dx, dy), half = rd2(g.fov / 2);
    const th = g.model === "rect" ? Math.atan(r * Math.tan(half)) : r * half, s = r > 1e-9 ? Math.sin(th) / r : 0;
    const p = [dx * s, dy * s, Math.cos(th)];
    const cy = Math.cos(rd2(g.yaw)), sy = Math.sin(rd2(g.yaw)), cp = Math.cos(rd2(g.pitch)), sp = Math.sin(rd2(g.pitch));
    // R = Ry(yaw)·Rx(pitch) (no roll): x' = cy·x + sy·(sp·y + cp·z), y' = cp·y − sp·z, z' = −sy·x + cy·(sp·y + cp·z)
    const yz = sp * p[1] + cp * p[2];
    return [cy * p[0] + sy * yz, cp * p[1] - sp * p[2], -sy * p[0] + cy * yz];
  }
  /** Where a vehicle's box (0..1 of camera `cam`'s picture) stands on the road: { x, z, r } metres round the car, or null (its bottom is
   *  above the horizon / too far to place). A box cut off by a side of the picture gives a rougher place (cut: true). */
  function groundOf(cam, b) {
    if (!b) return null;
    if (rigOk(cam, 0)) {   // (the measured rig: lens, height and mounting; its own origin, used the same way for every camera)
      const g = (T.rig.boxGround || T.rig.ground)(cam, Math.max(0, Math.min(1, b.x + b.w / 2)), Math.min(1, b.y + b.h), 70);
      return g ? { x: g.x, z: g.z, r: g.dist, cut: b.x < 0.004 || b.x + b.w > 0.996 } : null;
    }
    const d = rayOf(cam, Math.max(0, Math.min(1, b.x + b.w / 2)), Math.min(1, b.y + b.h), cam); if (!d || d[1] > -0.012) return null;
    const g = camGeo(cam), P = g.pos, t = -P[1] / d[1], x = P[0] + t * d[0], z = P[2] + t * d[2], r = Math.hypot(x, z);
    return r < 70 ? { x, z, r, cut: b.x < 0.004 || b.x + b.w > 0.996 } : null;
  }
  G.groundOf = groundOf; G.camSet = camSet;   // (tests)
  /** How the object was moving on the road as it left: its place and speed (metres, m/s, car frame) from its last ~0.8 s. */
  function roadState(cam, keys) {
    if (!keys || !keys.length) return null;
    const tl = keys[keys.length - 1][0], pts = [];
    for (const [t, b] of keys) if (t >= tl - 0.8) { const g = groundOf(cam, b); if (g && !g.cut) pts.push([t, g.x, g.z]); }
    if (!pts.length) { const g = groundOf(cam, keys[keys.length - 1][1]); return g ? { t: tl, x: g.x, z: g.z, vx: 0, vz: 0, n: 1 } : null; }
    const n = pts.length, mt = pts.reduce((a, q) => a + q[0], 0) / n, mx = pts.reduce((a, q) => a + q[1], 0) / n, mz = pts.reduce((a, q) => a + q[2], 0) / n;
    let stt = 0, stx = 0, stz = 0; for (const [t, x, z] of pts) { stt += (t - mt) ** 2; stx += (t - mt) * (x - mx); stz += (t - mt) * (z - mz); }
    const vx = stt > 1e-4 ? stx / stt : 0, vz = stt > 1e-4 ? stz / stt : 0, lim = 45;   // (m/s: a bad fit can't fling it across the map)
    const cvx = Math.max(-lim, Math.min(lim, vx)), cvz = Math.max(-lim, Math.min(lim, vz));
    return { t: tl, x: mx + cvx * (tl - mt), z: mz + cvz * (tl - mt), vx: cvx, vz: cvz, n };
  }
  /** 0..1: does a vehicle at box b on camera cam at time t continue that movement on the road? (null: can't tell) */
  function roadLike(rs, cam, b, t) {
    if (!rs) return null; const g = groundOf(cam, b); if (!g) return null;
    const dt = t - rs.t - (rs.shift || 0), px = rs.x + rs.vx * dt, pz = rs.z + rs.vz * dt, d = Math.hypot(g.x - px, g.z - pz);
    const sg = (g.cut ? 4 : 2.5) + 0.15 * Math.max(g.r, Math.hypot(px, pz)) + 1.5 * Math.abs(dt) + (rs.n < 2 ? 2 : 0);
    return Math.exp(-(d * d) / (2 * sg * sg));
  }
  G.roadState = roadState; G.roadLike = roadLike;   // (tests)
  /** The direction round the car (degrees, + = clockwise / to the right) of picture position x (0..1, raw picture) on camera `cam`. */
  function bearingOf(cam, x) {
    const P = T.player;
    if (T.rig && P && P.ev && rigOk(cam, 0)) { const b = T.rig.bearing(cam, x, 0.5); if (b != null) return b; }   // (the measured lens)
    const d = rayOf(cam, x, 0.5); return d ? Math.atan2(d[0], d[2]) * 180 / Math.PI : null;
  }
  const angDiff = (a, b) => { let d = a - b; while (d > 180) d -= 360; while (d < -180) d += 360; return d; };
  /** When should the object, last seen on `keys` (camera `cam`), come into camera `to` through its `entry` edge? → { t, sigma } or null */
  function predictEntry(cam, keys, to, entry) {
    if (!keys || keys.length < 2) return null;
    const last = keys[keys.length - 1]; let first = null;
    for (let i = keys.length - 2; i >= 0; i--) { first = keys[i]; if (last[0] - first[0] >= 0.25) break; }
    const dt = last[0] - first[0]; if (!(dt > 0.05)) return null;
    const cx = (k) => Math.max(0, Math.min(1, k[1].x + k[1].w / 2));
    const b0 = bearingOf(cam, cx(first)), b1 = bearingOf(cam, cx(last)), g = camGeo(to); if (b0 == null || b1 == null || !g) return null;
    const om = angDiff(b1, b0) / dt; if (Math.abs(om) < 3) return null;   // (hardly turning round the car: no telling when)
    const edge = g.yaw + (entry === "left" ? -1 : 1) * g.fov / 2, inner = edge + (entry === "left" ? 1 : -1) * 4;   // (a little inside: its middle in the picture)
    const dtp = angDiff(inner, b1) / om;
    if (!isFinite(dtp) || dtp < -2 || dtp > 6) return null;
    return { t: last[0] + dtp, sigma: Math.max(0.45, Math.abs(dtp) * 0.6) };
  }
  G.predictEntry = predictEntry;   // (tests)
  /* ho-labels: your answers as training data. Every Yes / Not it / untick of a hand-off, and every mark you link by hand, is noted (which
     object, which camera, when, where); "Export training data" turns them, with the marks you keep, into small pictures of the object
     labelled it / not it, in one file on this device (for fine-tuning the models later; it holds pictures of cars, so plates may be
     readable: it goes nowhere unless you send it). */
  const LAB = [];
  function labelSeg(obj, cam, keys, label, source) {
    if (!obj || !cam || !keys || !keys.length) return;
    LAB.push({ obj, cam, label, source, keys: bestViews(keys, 3).map(([t, b]) => [+t.toFixed(3), { x: b.x, y: b.y, w: b.w, h: b.h }]) });
    if (LAB.length > 400) LAB.shift();
  }
  G.labels = () => LAB.slice();   // (tests)
  /** The training-data file: labelled pictures of each object (it / not it) from this event. */
  async function exportTraining() {
    const ev = T.player && T.player.ev; if (!ev) { msg("Open an event first.", true); return; }
    const items = [];
    // the marks you keep: each is its object on its camera ("it"), a few of its best views along its path
    for (const r of G.list) {
      if (!r.on) continue;
      const keys = []; if (r.path) for (let i = 0; i < r.path.length; i += 5) if (r.path[i + 3] > 0) keys.push([r.path[i], { x: r.path[i + 1], y: r.path[i + 2], w: r.path[i + 3], h: r.path[i + 4] }]);
      const views = keys.length ? bestViews(keys, 3) : [[r.start || 0, { x: r.x, y: r.y, w: r.w, h: r.h }]];
      for (const [t, b] of views) items.push({ obj: r.link || r.id, cam: r.cam, t, box: b, label: "it", source: r.path ? "mark" : "mark-still" });
    }
    for (const L of LAB) for (const [t, b] of L.keys || []) items.push({ obj: L.obj, cam: L.cam, t, box: b, label: L.label, source: L.source });
    if (!items.length) { msg("Nothing to export yet: track a mark, answer a hand-off or link marks first.", true); return; }
    msg("Exporting " + items.length + " pictures…");
    const objs = G.objects(), num = (k) => { const o = objs.find((x) => x.key === k); return o ? o.n : null; };
    const cv = document.createElement("canvas"), x = cv.getContext("2d"), rds = {}, out = [];
    try {
      items.sort((a, b) => (a.cam < b.cam ? -1 : a.cam > b.cam ? 1 : a.t - b.t));
      for (const it of items) {
        const rd = rds[it.cam] || (rds[it.cam] = makeReader(it.cam)), v = await rd.at(it.t); if (!v || !v.videoWidth) continue;
        const iw = v.videoWidth, ih = v.videoHeight, b = it.box, px = b.w * 0.1, py = b.h * 0.1;
        const x0 = Math.max(0, b.x - px), y0 = Math.max(0, b.y - py), x1 = Math.min(1, b.x + b.w + px), y1 = Math.min(1, b.y + b.h + py);
        const sw = (x1 - x0) * iw, sh = (y1 - y0) * ih; if (sw < 8 || sh < 8) continue;
        const k = Math.min(1, 256 / Math.max(sw, sh)); cv.width = Math.max(1, Math.round(sw * k)); cv.height = Math.max(1, Math.round(sh * k));
        x.drawImage(v, x0 * iw, y0 * ih, sw, sh, 0, 0, cv.width, cv.height);
        out.push({ object: it.obj, objectNo: num(it.obj), label: it.label, source: it.source, cam: it.cam, t: +(+it.t).toFixed(3), box: { x: +b.x.toFixed(4), y: +b.y.toFixed(4), w: +b.w.toFixed(4), h: +b.h.toFixed(4) }, crop: { x: +x0.toFixed(4), y: +y0.toFixed(4), w: +(x1 - x0).toFixed(4), h: +(y1 - y0).toFixed(4) }, image: cv.toDataURL("image/jpeg", 0.85) });
      }
    } finally { for (const k in rds) rds[k].close(); }
    const file = { format: "dashcam-studio-reid-v1", created: new Date().toISOString(), event: { dir: ev.dir || null, source: ev.source || null, time: ev.time ? new Date(ev.time).toISOString() : null, duration: ev.duration, cams: ev.cams || [] },
      note: "Labelled pictures of tracked objects for training re-identification / detection models. label: it = this object, not = not this object (a hand-off answer). Pictures of vehicles: number plates may be readable.",
      objects: objs.map((o) => ({ key: o.key, n: o.n, cams: [...new Set(o.marks.map((m) => m.cam))] })), samples: out };
    const a = document.createElement("a"), u = URL.createObjectURL(new Blob([JSON.stringify(file)], { type: "application/json" })), nm = "dashcam-training-" + (String((ev.dir || "").split("/").pop() || "event").replace(/[^\w.-]+/g, "_")) + ".json";
    a.href = u; a.download = nm; document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(u), 8000);
    const nIt = out.filter((q) => q.label === "it").length;
    msg("Saved " + nm + ": " + out.length + " pictures (" + nIt + " it, " + (out.length - nIt) + " not it) of " + objs.length + " object" + (objs.length === 1 ? "" : "s") + ". It stays on this device unless you send it.");
    return file;
  }
  G.exportTraining = exportTraining;   // (tests)
  /** "Not this one": a rejected stretch (or candidate) is not offered again, at any moment it was seen (where it was then). */
  function skipped(h, cam, t, d) {
    return h.skip.some((q) => {
      if (q.cam && q.cam !== cam) return false;
      if (q.keys) { const b = segBoxAt(q, t); return !!b && t >= q.keys[0][0] - 0.3 && t <= q.keys[q.keys.length - 1][0] + 0.3 && iou(b, d) > 0.25; }
      return iou(q, d) > 0.3;
    });
  }
  /** The detection that continues a followed object: where its speed says it should be, a similar size. */
  function nextDet(h, dets, prev, vel, dt) {
    const pcx = prev.x + prev.w / 2 + vel.x * dt, pcy = prev.y + prev.h / 2 + vel.y * dt;
    let best = null, bs = Infinity;
    for (const d of dets) {
      if (!isKind(h, d)) continue;
      const sr = d.w / prev.w; if (sr < 0.5 || sr > 2.2) continue;
      const dist = Math.hypot(d.x + d.w / 2 - pcx, d.y + d.h / 2 - pcy) / Math.max(prev.w, d.w, 0.05); if (dist > 0.75) continue;
      const sc = dist + 0.6 * Math.abs(Math.log(sr)) - 0.3 * iou(d, prev);
      if (sc < bs) { bs = sc; best = d; }
    }
    return bs <= 0.55 ? best : null;   // (a poor fit is another object: rather a missed frame than a jump onto it)
  }
  /** Follow a detection from time t0 in one direction (dir 1 forward, −1 back) until it is gone; [[t, box], …] in time order of following.
   *  Between detector checks (every FOLLOW_DET s) the look-matching tracker carries it; the detector looks (round where it should be)
   *  when the tracker is unsure, when it grows or shrinks fast, and to confirm it is still the same kind of thing. */
  const FOLLOW_DET = 0.4;
  async function followDets(h, rd, cam, t0, box0, dir, maxT) {
    const keys = []; let prev = box0, vel = { x: 0, y: 0 }, miss = 0, lastT = t0, lastDet = t0, tr = null, o = null, offCol = 0, col0 = null;
    const tauOf = (t) => +(dir > 0 ? t - t0 : t0 - t).toFixed(3);   // the tracker's clock always runs forwards
    const startTr = (v, b, t) => { o = { fw: v.videoWidth, fh: v.videoHeight }; const im = grabGrey(v, o.fw, o.fh, PT.createPlan(b, o)); tr = im ? PT.create(im, b, tauOf(t), o) : null; };
    { const v0 = await rd.at(t0); if (v0) { if (PT) startTr(v0, box0, t0); col0 = colorSig(v0, box0); } }
    for (let t = +(t0 + dir * CHAIN_DT).toFixed(3); dir > 0 ? t <= maxT + 1e-6 : t >= maxT - 1e-6; t = +(t + dir * CHAIN_DT).toFixed(3)) {
      if (!HO.queue.includes(h)) return keys;
      const v = await rd.at(t); if (!v) break;
      const dt = t - lastT;
      let d = null;
      // (close or fast: a car passing right by, big in the picture or crossing it in a second, changes too much between frames for the
      // look-matching tracker; the detector follows it every frame, as before)
      const close = prev.w > 0.28 || prev.h > 0.4 || Math.hypot(vel.x, vel.y) > 0.8 || keys.length < 2;
      if (tr && !close && Math.abs(t - lastDet) < FOLLOW_DET - 1e-6) {
        try {
          const im = grabGrey(v, o.fw, o.fh, tr.plan(tauOf(t))), res = im ? tr.update(im, tauOf(t)) : null;
          const sr = res && res.box ? res.box.w / prev.w : 0;
          // (a box at the edge: about to leave or coming in, half of it outside: the detector judges that better)
          if (res && res.ok && !res.probation && res.score >= 0.75 && sr > 0.75 && sr < 1.35 && res.box.x > 0.01 && res.box.x + res.box.w < 0.99) d = res.box;
        } catch (_) { d = null; }
      }
      if (!d) {
        const pred = { x: prev.x + vel.x * dt, y: prev.y + vel.y * dt, w: prev.w, h: prev.h };
        let fr = await detAt(rd, cam, t, cropRound(pred, 2.6));
        d = fr && nextDet(h, fr.dets, prev, vel, dt);
        if (!d && fr && cropRound(pred, 2.6)) { fr = await detAll(rd, cam, t); d = fr && nextDet(h, fr.dets, prev, vel, dt); }   // (not round where it should be: the whole picture)
        lastDet = t;
        if (d) { d = { x: d.x, y: d.y, w: d.w, h: d.h }; if (PT) startTr(v, d, t); }   // the tracker starts again on the detector's box
        else tr = null;
      }
      if (!d) { if (++miss >= 3) break; continue; }
      // a jump onto something else (a parked car it drove past): its colour no longer matches what it was when this stretch began, in this
      // same camera (same exposure), at two detector looks in a row → stop there
      if (lastDet === t) {
        const cs = colorSig(v, d);
        if (!col0) col0 = cs;
        else if (cs && hueOff(col0, cs) > 0.45) { if (++offCol >= 2) break; continue; }
        else offCol = 0;
      }
      // gone off into the distance (a few pixels): no use following it on, and the easiest moment to slip onto another one
      if (d.w < 0.035 && d.h < 0.05) break;
      const nv = { x: (d.x + d.w / 2 - prev.x - prev.w / 2) / dt, y: (d.y + d.h / 2 - prev.y - prev.h / 2) / dt };
      vel = keys.length ? { x: 0.5 * vel.x + 0.5 * nv.x, y: 0.5 * vel.y + 0.5 * nv.y } : nv;
      prev = { x: d.x, y: d.y, w: d.w, h: d.h }; lastT = t; miss = 0; keys.push([t, prev]);
    }
    h._vel = vel;
    return keys;
  }
  /** Where (which side) the followed object left the picture, from its last boxes; null when it faded away inside it. */
  function exitSideOf(keys) {
    if (!keys.length) return null;
    const [t1, b] = keys[keys.length - 1], k0 = keys[Math.max(0, keys.length - 4)], vx = keys.length > 1 && t1 > k0[0] ? ((b.x + b.w / 2) - (k0[1].x + k0[1].w / 2)) / (t1 - k0[0]) : 0, cx = b.x + b.w / 2;
    if (b.x < 0.03 || (cx < 0.3 && vx < -0.15)) return "left";
    if (b.x + b.w > 0.97 || (cx > 0.7 && vx > 0.15)) return "right";
    return null;
  }
  /** Find it coming into camera `cam` (through its `entry` edge) round time tExit, and follow it there. → { cam, keys, exit } or null */
  async function chainSeg(h, cam, entry, tExit, pred, rs) {
    const ev = T.player.ev, rd = makeReader(cam);
    // the window round the moment it left, widened to take in the moment the camera layout predicts
    const lo = Math.max(0, Math.min(tExit - 1.0, pred ? pred.t - 1.0 : Infinity)), hi = Math.min(ev.duration, Math.max(tExit + 2.5, pred ? Math.min(tExit + 5, pred.t + 1.2) : -Infinity));
    try {
      // every frame of the window first: the best candidate overall (another car coming in a second earlier must not win just by being first)
      const cands = [], strip = entry === "left" ? { x: 0, y: 0, w: 0.65, h: 1 } : { x: 0.35, y: 0, w: 0.65, h: 1 };
      if (pred && pred.box) { const x0 = Math.max(0, Math.min(strip.x, pred.box.x - 0.05)), x1 = Math.min(1, Math.max(strip.x + strip.w, pred.box.x + pred.box.w + 0.05)); strip.x = x0; strip.w = x1 - x0; }   // (the rig says where it comes in: that is looked at too)
      const RG = rigOk(cam, tExit) ? T.rig : null;
      // ho-look: with the appearance model, how it looks decides and place / time break ties (measured on 92 hand-labelled hand-offs of two
      // real drives: 55 % right by place and time alone, 63-68 % right and half the wrong ones by look first; tools/rig/README.md)
      const lookFirst = !!(h.app && vreidOn()) && G.hoLookFirst !== false;
      /* where and when it is against where the object should be: the edge it comes in on, the moment, the rig's predicted box, and whether it
         carries on the object's path on the road; each term only when known, the weights shared out among those present (sum 0.65) */
      const placeOf = (c) => {
        const nr = Math.max(0, 1 - c.near / 0.2), parts = [[0.3, nr], [0.2, c.when]];
        if (c.where != null) parts.push([0.25, c.where]);
        if (c.road != null) parts.push([0.25, c.road]);
        const wsum = parts.reduce((a, q) => a + q[0], 0);
        return 0.65 * parts.reduce((a, q) => a + q[0] * q[1], 0) / wsum;
      };
      const scoreOf = (c) => (c.where == null && c.road == null ? 0.3 * Math.max(0, 1 - c.near / 0.2) + 0.15 * c.d.conf + 0.2 * c.when + 0.35 * c.look   // (as before: no geometry known)
        : placeOf(c) + 0.1 * c.d.conf + 0.25 * c.look) * c.fits;
      let lastThumb = null, lastHad = true, gatedRun = 0;
      const scan = async (t) => {
        const v = await rd.at(t); if (!v) return;
        // motion gating: the strip looks just as it did at the last look, which found nothing coming in: nothing new there now
        const th = thumbOf(v, strip);
        // (at most two looks in a row are skipped: something dark coming into a dark corner changes little)
        if (!lastHad && gatedRun < 2 && thumbDiff(th, lastThumb) < 2.5) { HO.stats.gated++; gatedRun++; return; }
        lastThumb = th; gatedRun = 0;
        const fr = await detAt(rd, cam, t, strip); if (!fr) return;
        lastHad = false;
        for (const d of fr.dets) {
          if (!isKind(h, d) || skipped(h, cam, t, d)) continue;
          if (RG && RG.bodyShare(cam, d) > 0.5) continue;   // (the car's own bodywork: a reflection, not a car)
          lastHad = true;
          const near = entry === "left" ? d.x : 1 - (d.x + d.w);   // how far its edge is from the edge it comes in on
          // where the rig says it comes in (its middle against the predicted box's), and whether it is the object's size where it stands
          const where = pred && pred.box ? Math.exp(-(((d.x + d.w / 2) - (pred.box.x + pred.box.w / 2)) ** 2 + ((d.y + d.h / 2) - (pred.box.y + pred.box.h / 2)) ** 2) / (2 * 0.12 * 0.12)) : null;
          if (near > (lookFirst ? 0.45 : 0.2) && !(where != null && where > 0.5)) continue;   // (look-first: also one already well inside; its look decides)
          let fits = 1; if (RG && pred && pred.hM) { const f = RG.footprint(cam, d); if (f && f.hM > 0 && (f.hM / pred.hM < 0.6 || f.hM / pred.hM > 1.6)) fits = 0.7; }
          const when = pred ? Math.max(0.6 * Math.max(0, 1 - Math.abs(t - tExit) / 1.5), Math.exp(-((t - pred.t) ** 2) / (2 * pred.sigma * pred.sigma)))   // about when the layout says (or, near enough, when it left)
            : Math.max(0, 1 - Math.abs(t - tExit) / 1.5);   // about when it left the other camera
          cands.push({ t, d, v: fr.v, look: colorLike(h.col, colorSig(fr.v, d)), near, when, where, fits, road: roadLike(rs, cam, d, t) });   // (does it carry on where the object was going on the road?)
        }
      };
      // round the moment it left first (cameras overlap: a little before, to a second after); the rest of the window only if nothing good was there
      const grid = []; for (let t = +lo.toFixed(3); t <= hi + 1e-6; t = +(t + 2 * CHAIN_DT).toFixed(3)) grid.push(t);   // (every 0.2 s: the following then goes frame by frame, back and on)
      const near0 = (t) => (t >= tExit - 0.6 - 1e-6 && t <= tExit + 1.2 + 1e-6) || (pred && Math.abs(t - pred.t) <= Math.max(0.6, pred.sigma) + 1e-6);
      const core = grid.filter(near0), rest = grid.filter((t) => !core.includes(t));
      for (const t of core) { if (!HO.queue.includes(h)) return null; await scan(t); }
      if (!cands.some((c) => scoreOf(c) >= 0.6)) { lastThumb = null; lastHad = true; for (const t of rest) { if (!HO.queue.includes(h)) return null; await scan(t); } }
      // place and time first; how it looks: the colour now, the appearance model below on the stretch it is followed along (a single
      // frame where it comes in is often cut off by the edge or huge and close: a poor look)
      for (const c of cands) { c.sc = scoreOf(c); c.v = null; }
      cands.sort((a, b) => b.sc - a.sc);
      if (G.hoDebug) G.hoDebug.push({ cam, cands: cands.slice(0, 8).map((c) => ({ t: c.t, cx: +(c.d.x + c.d.w / 2).toFixed(2), w: +c.d.w.toFixed(2), near: +c.near.toFixed(2), app: c.app == null ? null : +c.app.toFixed(2), look: +c.look.toFixed(2), road: c.road == null ? null : +c.road.toFixed(2), sc: +c.sc.toFixed(2) })) });
      const tried = [], found = [], withApp = !!(h.app && vreidOn());
      for (const c of cands) {
        if (lookFirst ? c.sc < 0.3 || tried.length >= 6 : c.sc < 0.45 || tried.length >= 4 || (withApp && found.length >= 3)) break;
        if (tried.some((q) => Math.abs(q.t - c.t) < 0.45 && iou(q.d, c.d) > 0.2)) continue;   // (the same object a frame later)
        tried.push(c);
        {
          const t = c.t; let box0 = { x: c.d.x, y: c.d.y, w: c.d.w, h: c.d.h };
          { // the strip is a zoomed look: a car that reaches past it is cut off there. Its whole box, from a look at the whole picture
            const fa = await detAll(rd, cam, t); let bo = 0;
            for (const d of (fa && fa.dets) || []) { if (!isKind(h, d)) continue; const x1 = Math.max(d.x, box0.x), x2 = Math.min(d.x + d.w, box0.x + box0.w), y1 = Math.max(d.y, box0.y), y2 = Math.min(d.y + d.h, box0.y + box0.h), inter = Math.max(0, x2 - x1) * Math.max(0, y2 - y1), cov = inter / Math.max(1e-6, box0.w * box0.h); if (cov > 0.6 && cov > bo) { bo = cov; box0 = { x: d.x, y: d.y, w: d.w, h: d.h }; } }
          }
          // with the model, a candidate is first followed only a little (enough to see it whole); the one chosen is followed on afterwards
          const fwd = await followDets(h, rd, cam, t, box0, 1, Math.min(ev.duration, t + (withApp ? 1.5 : 12)));
          // it must come INTO the picture (away from the edge it came in on, or grow as it comes closer): a car parked at the edge doesn't
          const last = fwd.length ? fwd[fwd.length - 1][1] : box0, moved = entry === "left" ? (last.x + last.w / 2) - (box0.x + box0.w / 2) : (box0.x + box0.w / 2) - (last.x + last.w / 2);
          if (fwd.length < 2 || (moved < 0.08 && last.w < box0.w * 1.3)) continue;
          if (!withApp) {
            const back = await followDets(h, rd, cam, t, box0, -1, Math.max(0, t - 1.5));
            const keys = back.reverse().concat([[t, box0]], fwd);
            return { cam, keys, exit: exitSideOf(keys), score: c.sc, entry, tExit };
          }
          // its best looks so far (whole in the picture, not tiny, not huge) against the object's looks
          const part = { cam, keys: [[t, box0]].concat(fwd) }, lk = await stretchLook(h, part);
          const pl = c.where == null && c.road == null ? (0.3 * Math.max(0, 1 - c.near / 0.2) + 0.15 * c.when) / 0.45 : placeOf(c) / 0.65;   // place and time, 0..1
          const f = { c, t, box0, fwd, like: lk.like, emb: lk.emb, final: lk.like == null ? c.sc : lookFirst ? 0.3 * pl + 0.7 * lk.like : 0.45 * pl + 0.55 * lk.like };
          found.push(f);
          if (G.hoDebug) G.hoDebug.push({ cam, tried: { t, cx: +(box0.x + box0.w / 2).toFixed(2), w: +box0.w.toFixed(2), road: c.road == null ? null : +c.road.toFixed(2), like: lk.like == null ? null : +lk.like.toFixed(2), final: +f.final.toFixed(2) } });
          if (lk.like != null && lk.like >= (lookFirst ? 0.75 : 0.55)) break;   // clearly it: no need to look at the others
        }
      }
      if (!found.length) return null;
      found.sort((a, b) => b.final - a.final);
      const w = found[0];
      // look-first: the best one doesn't look like it (the same car in two cameras scores 0.35-0.6 cosine, others 0.1-0.3): rather "not
      // found, show me" than a wrong car
      if (lookFirst && G.hoRefuse && w.like != null && w.like < 0.45) { if (G.hoDebug) G.hoDebug.push({ cam, refused: +w.like.toFixed(2) }); return null; }
      // the chosen one: followed on to where it leaves, and back to where it came in
      let fwd = w.fwd;
      if (fwd.length && w.t + 1.5 < ev.duration - 0.05) { const [tl, bl] = fwd[fwd.length - 1]; fwd = fwd.concat(await followDets(h, rd, cam, tl, bl, 1, Math.min(ev.duration, w.t + 12))); }
      const back = await followDets(h, rd, cam, w.t, w.box0, -1, Math.max(0, w.t - 1.5));
      const keys = back.reverse().concat([[w.t, w.box0]], fwd);
      return { cam, keys, exit: exitSideOf(keys), score: w.c.sc, entry, tExit, emb: w.emb, app: w.like };
    } finally { rd.close(); }
  }
  /** (tests) run one hand-off search to the end: h = { from, cam, to, entry, side, t0, kind, col }; → h (state "ask" with h.chain, or "none") */
  G.hoRun = async (h) => { h = Object.assign({ at: h.t0, skip: [], cand: null, state: "search" }, h); HO.queue.push(h); await chainSearch(h); const i = HO.queue.indexOf(h); if (i >= 0) HO.queue.splice(i, 1); drawLanes(); return h; };
  async function chainSearch(h, resume) {
    const ev = T.player.ev, seen = new Set([h.cam]); let cam = h.to, entry = h.entry, tExit = h.t0;
    if (resume) { h.chain = h.chain.slice(0, resume.at); for (const sg of h.chain) seen.add(sg.cam); cam = resume.cam; entry = resume.entry; tExit = resume.tExit; }
    else h.chain = [];
    h.state = "search"; drawLanes();
    try { await appInit(h); } catch (_) {}
    let exitKeys = null;
    if (resume && resume.at > 0) exitKeys = h.chain[resume.at - 1].keys;
    else { const src = G.list.find((x) => x.id === h.from); if (src && src.path) { exitKeys = []; const P = src.path; for (let i = 0; i < P.length; i += 5) if (P[i + 3] > 0 && P[i] >= h.t0 - 0.8 && P[i] <= h.t0 + 0.05) exitKeys.push([P[i], { x: P[i + 1], y: P[i + 2], w: P[i + 3], h: P[i + 4] }]); } }
    let fromCam = resume && resume.at > 0 ? h.chain[resume.at - 1].cam : h.cam;
    for (let hop = 0; hop < 5 && cam && !seen.has(cam) && (ev.cams || []).includes(cam); hop++) {
      const pr = await predictEntryRig(fromCam, exitKeys, cam, entry), pred = pr && pr.t != null ? pr : null, rs = roadState(fromCam, exitKeys);
      const tx = tExit + ((pr && pr.shift) || 0);   // the moment it left, on this camera's clock
      if (rs) rs.shift = (pr && pr.shift) || 0;
      if (G.hoDebug) G.hoDebug.push({ cam, pred: pred && { t: +pred.t.toFixed(2), sigma: +pred.sigma.toFixed(2), src: pred.src, box: pred.box && [+(pred.box.x + pred.box.w / 2).toFixed(2), +(pred.box.y + pred.box.h / 2).toFixed(2)] }, tExit, shift: pr && pr.shift, road: rs && { x: +rs.x.toFixed(1), z: +rs.z.toFixed(1), vx: +rs.vx.toFixed(1), vz: +rs.vz.toFixed(1), n: rs.n }, set: camSet() });
      const seg = await chainSeg(h, cam, entry, tx, pred, rs);
      if (seg) { seg.pred = pred; exitKeys = seg.keys; fromCam = cam; }
      if (seg && h.app && !seg.emb) { try { seg.emb = await segEmbed(seg); } catch (_) {} }   // (kept: Yes adds it to the object's looks, Not it to the "not it" ones)
      if (!HO.queue.includes(h)) return;
      if (!seg) break;
      h.chain.push(seg); seen.add(cam); drawLanes();
      if (!seg.exit) break;
      const e = T.handoff.entryFor(cam, seg.exit); if (!e) break;
      cam = e.to; entry = e.entry; tExit = seg.keys[seg.keys.length - 1][0];
    }
    if (!h.chain.length) {
      h.state = "none"; const qi = HO.queue.indexOf(h); if (qi >= 0) HO.queue.splice(qi, 1); drawLanes();
      msg("The object left the " + camName(h.cam).toLowerCase() + " camera; it wasn't found in the " + camName(h.to).toLowerCase() + " camera. Draw a mark there if it shows up.");
      return;
    }
    const ri = resume ? Math.min(resume.at, h.chain.length - 1) : 0, s0 = h.chain[ri];   // (after Not it: the camera that was searched again is shown first)
    h.to = s0.cam; h.at = s0.keys[0][0]; h.cand = Object.assign({ t: h.at }, s0.keys[0][1]); h.pick = h.chain.map((_, i) => (h.pick && h.pick[i] === false ? false : true)); h.show = ri;
    h.state = "ask"; drawLanes();
  }
  /** Look for it in the neighbour camera from time `from`, every 0.3 s, for up to 4 s after it left. No detector: ask the user at once. */
  async function handoffSearch(h, from) {
    if (!detOn()) { h.state = "ask"; h.cand = null; h.at = h.t0; return; }
    if (!h.single) return chainSearch(h);
    const ev = T.player.ev, rd = makeReader(h.to), until = Math.min(ev.duration, h.t0 + 4);
    h.state = "search";
    try {
      for (let tt = from; tt <= until + 1e-6; tt = +(tt + 0.3).toFixed(3)) {
        if (!HO.queue.includes(h)) return;
        const v = await rd.at(tt); if (!v) continue;
        const half = h.entry === "left" ? { x: 0, y: 0, w: 0.62, h: 1 } : { x: 0.38, y: 0, w: 0.62, h: 1 };
        let dets = [];
        try { dets = await T.detect.detectImage(v, v.videoWidth, v.videoHeight, { conf: 0.3, noFix: true, cam: h.to, slot: "fast", crops: [half], tilesOnly: true, cropConf: 0.3 }); } catch (_) { dets = []; }
        let best = null, bs = 0.35;
        for (const d of dets || []) {
          if (h.kind && kindOf(d.label) !== h.kind) continue;
          if (!h.kind && !KIND[d.label]) continue;   // unknown kind: only things that move about (vehicles, bikes, people)
          if (h.skip.some((q) => iou(q, d) > 0.3)) continue;
          const cx = d.x + d.w / 2, edge = h.entry === "left" ? cx : 1 - cx;   // near the edge it comes in on
          if (edge > 0.62 || d.w * d.h < 0.002) continue;
          const sc = 0.45 * (1 - edge / 0.62) + 0.35 * colorLike(h.col, colorSig(v, d)) + 0.2 * d.conf;
          if (sc > bs) { bs = sc; best = d; }
        }
        if (best) { h.cand = { x: best.x, y: best.y, w: best.w, h: best.h, label: best.label, score: bs, t: tt }; h.at = tt; h.state = "ask"; drawLanes(); return; }
      }
      h.state = "none"; HO.queue.splice(HO.queue.indexOf(h), 1); drawLanes();
      msg("The object left the " + camName(h.cam).toLowerCase() + " camera; it wasn't found in the " + camName(h.to).toLowerCase() + " camera. Draw a mark there if it shows up.");
    } finally { rd.close(); }
  }
  /** Ask when playback reaches the moment (or at once when paused: the player goes there). */
  function handoffTick(t) {
    if (HO.active) return;
    const h = HO.queue.find((q) => q.state === "ask"); if (!h) return;
    const P = T.player;
    if (P.playing) { if (t < h.at - 0.06) return; }
    else if (Math.abs(t - h.at) > 0.06) { P.seek(h.at); setTimeout(() => handoffTick(h.at), 400); return; }
    HO.active = h; handoffAsk(h);
  }
  G.handoffTick = () => handoffTick(nowT());
  function handoffEnd(text) {
    const h = HO.active; HO.active = null;
    if (h) { const i = HO.queue.indexOf(h); if (i >= 0) HO.queue.splice(i, 1); }
    const c = $("crHo"); if (c) c.hidden = true;
    document.querySelectorAll(".cr-ho-box").forEach((x) => x.remove());
    if (text) msg(text);
    drawLanes();
  }
  function hoCard() {
    let c = $("crHo"); if (c) return c;
    c = document.createElement("div"); c.id = "crHo"; c.className = "cr-handoff"; c.hidden = true; c.setAttribute("role", "dialog"); c.setAttribute("aria-live", "polite"); c.setAttribute("aria-label", "Follow into the next camera");
    c.innerHTML = '<p id="crHoText"></p><div class="row"><button type="button" class="btn small primary" id="crHoYes">Yes, keep tracking</button><button type="button" class="btn small" id="crHoNo">Not this one</button><button type="button" class="btn small ghost" id="crHoDraw">Draw it myself</button><button type="button" class="btn small ghost" id="crHoStop">Stop</button></div>';
    document.body.appendChild(c);
    $("crHoYes").addEventListener("click", () => handoffAccept());
    $("crHoNo").addEventListener("click", () => {   // look on from just after this one
      const h = HO.active; if (!h) return;
      if (h.chain && h.chain.length) { hoReject(Math.min(h.chain.length - 1, h.show || 0)); return; }
      if (h.cand) { h.skip.push(h.cand); const src = G.list.find((x) => x.id === h.from); if (src) labelSeg(src.link || src.id, h.to, [[h.cand.t, h.cand]], "not", "notit"); }
      const from = (h.cand ? h.cand.t : h.t0) + 0.3, was = h.wasPlaying; h.cand = null; HO.active = null;
      c.hidden = true; document.querySelectorAll(".cr-ho-box").forEach((x) => x.remove());
      msg("Still looking in the " + camName(h.to).toLowerCase() + " camera…");
      handoffSearch(h, from);
      if (was && T.player) T.player.play();
    });
    $("crHoDraw").addEventListener("click", () => handoffDraw());
    c.addEventListener("click", (e) => {
      const b = e.target.closest("[data-show]"); if (b) { e.preventDefault(); hoShow(+b.dataset.show); return; }
      const n = e.target.closest("[data-not]"); if (n) { e.preventDefault(); hoReject(+n.dataset.not); }
    });
    c.addEventListener("change", (e) => { const x = e.target.closest("[data-seg]"), h = HO.active; if (x && h && h.pick) { h.pick[+x.dataset.seg] = x.checked; $("crHoYes").disabled = !h.pick.some(Boolean); } });
    $("crHoStop").addEventListener("click", () => { const h = HO.active; handoffEnd("Hand-off stopped."); if (h && h.wasPlaying && T.player) T.player.play(); });
    return c;
  }
  /** Show the candidate (or, with no detector, ask the user to point it out), paused. */
  function handoffAsk(h) {
    const P = T.player, cand = h.cand; h.wasPlaying = !!(P && P.playing); if (h.wasPlaying) P.pause();
    if (T.focus && T.focus.cam && T.focus.cam !== h.to && T.focus.focus) T.focus.focus(h.to);   // one big camera on screen: show the one it went into
    const src = G.list.find((x) => x.id === h.from), what = h.kind ? KIND_NAME[h.kind] || h.kind : "object";
    const c = hoCard();
    $("crHoText").innerHTML = h.chain && h.chain.length
      ? "The tracked " + esc(what) + " left the <b>" + esc(camName(h.cam)) + "</b> camera. It was followed into " + (h.chain.length === 1 ? "the <b>" + esc(camName(h.chain[0].cam)) + "</b> camera" : h.chain.length + " more cameras") + ". Check each camera: <b>Show</b> (or play) puts the numbered purple box on it, and it follows it; untick one to leave it out, or <b>Not it</b> to look for another object there:" +
        '<span class="cr-ho-list">' + h.chain.map((sg, i) => '<span class="cr-ho-row"><label><input type="checkbox" data-seg="' + i + '"' + (h.pick[i] ? " checked" : "") + '> <i class="cr-ho-n">' + (i + 1) + "</i> <b>" + esc(camName(sg.cam)) + "</b> " + fmt(sg.keys[0][0]) + "–" + fmt(sg.keys[sg.keys.length - 1][0]) + '</label><span class="cr-ho-acts"><button type="button" class="btn small ghost" data-show="' + i + '">Show</button><button type="button" class="btn small ghost" data-not="' + i + '" title="Not the same object: look for another one in this camera (and the cameras after it)">Not it</button></span></span>').join("") + "</span>"
      : cand
      ? "The tracked " + esc(what) + " left the <b>" + esc(camName(h.cam)) + "</b> camera. Is this it in the <b>" + esc(camName(h.to)) + "</b> camera (purple box)?"
      : "The tracked " + esc(what) + " left the <b>" + esc(camName(h.cam)) + "</b> camera towards the <b>" + esc(camName(h.to)) + "</b> camera. Object detection is off, so it can't be found there for you: press <b>Draw it myself</b> and drag round it.";
    $("crHoYes").hidden = !cand; $("crHoNo").hidden = !cand || !!(h.chain && h.chain.length);   // (a chain: Not it on each camera's row)
    $("crHoYes").textContent = h.chain && h.chain.length > 1 ? "Yes, track it in these" : "Yes, keep tracking";
    c.style.borderColor = src ? G.color(src) : "";
    c.hidden = false;
    document.querySelectorAll(".cr-ho-box").forEach((x) => x.remove());
    if (cand) for (const ms of [60, 250, 600, 1200]) setTimeout(placeHoBox, ms);   // (after the layout settles: the camera may just have been enlarged)
    try { $(cand ? "crHoYes" : "crHoDraw").focus({ preventScroll: true }); } catch (_) {}
  }
  function placeHoBox() {
    const h = HO.active; if (!h || !h.cand || !T.player || !T.player.tiles) return;
    const put = (cam, bx, label, key) => {
      const f = G.screenFit(cam), tile = T.player.tiles[cam]; if (!f || !tile) return;
      const tr = tile.tile.getBoundingClientRect(), a = G.toScreen(f, bx.x, bx.y), b = G.toScreen(f, bx.x + bx.w, bx.y + bx.h);
      let el = tile.tile.querySelector('.cr-ho-box[data-k="' + key + '"]'); if (!el) { el = document.createElement("div"); el.className = "cr-ho-box"; el.dataset.k = key; el.innerHTML = "<span></span>"; tile.tile.appendChild(el); }
      el.firstChild.textContent = label; el.hidden = false;
      el.style.left = Math.min(a[0], b[0]) - tr.left + "px"; el.style.top = Math.min(a[1], b[1]) - tr.top + "px"; el.style.width = Math.abs(b[0] - a[0]) + "px"; el.style.height = Math.abs(b[1] - a[1]) + "px";
    };
    if (!h.chain || !h.chain.length) { put(h.to, h.cand, "Same one?", "c"); return; }
    // every camera it was followed into: its box at the moment on screen, numbered as in the card (where the stretch isn't on now: none, so
    // a box never sits on something else at another moment)
    const t = nowT();
    h.chain.forEach((sg, i) => {
      const on = h.pick[i] !== false && t >= sg.keys[0][0] - 0.06 && t <= sg.keys[sg.keys.length - 1][0] + 0.06, bx = on ? segBoxAt(sg, t) : null;
      if (bx) put(sg.cam, bx, (i + 1) + " · same one?", "s" + i);
      else document.querySelectorAll('.cr-ho-box[data-k="s' + i + '"]').forEach((x) => (x.hidden = true));
    });
  }
  if (T.on) T.on("time", () => { if (HO.active && HO.active.chain) placeHoBox(); });
  /** "Not it" for one camera of a chain: that stretch is never offered again; that camera (and the ones after it) is searched for another. */
  function hoReject(i) {
    const h = HO.active; if (!h || !h.chain || !h.chain[i]) return;
    const sg = h.chain[i], was = h.wasPlaying, c = $("crHo");
    h.skip.push({ cam: sg.cam, keys: sg.keys });
    if (h.app && sg.emb) h.app.neg.push(sg.emb);   // (learns: this look is not it)
    { const src = G.list.find((x) => x.id === h.from); if (src) labelSeg(src.link || src.id, sg.cam, sg.keys, "not", "notit"); }
    HO.active = null; if (c) c.hidden = true; document.querySelectorAll(".cr-ho-box").forEach((x) => x.remove());
    if (!HO.queue.includes(h)) HO.queue.push(h);
    msg("Still looking in the " + camName(sg.cam).toLowerCase() + " camera…");
    h.pick = h.pick.slice(0, i);
    chainSearch(h, { at: i, cam: sg.cam, entry: sg.entry, tExit: sg.tExit });
    if (was && T.player) T.player.play();
  }
  G.placeHoBox = placeHoBox;
  const segBoxAt = (sg, t) => { let k = null; for (const q of sg.keys) if (q[0] <= t + 0.051) k = q[1]; return k; };
  /** Show one found stretch: the player goes to its middle, that camera is shown, the purple box on it. */
  function hoShow(i) {
    const h = HO.active; if (!h || !h.chain || !h.chain[i]) return;
    const sg = h.chain[i], tm = sg.keys[Math.min(sg.keys.length - 1, 2)][0];   // just after it came in (all of it in the picture, easiest to recognise)
    h.show = i; document.querySelectorAll(".cr-ho-box").forEach((x) => x.remove());
    if (T.focus && T.focus.cam && T.focus.cam !== sg.cam && T.focus.focus) T.focus.focus(sg.cam);
    T.player.seek(tm);
    for (const ms of [120, 400, 900]) setTimeout(placeHoBox, ms);
  }
  /** A region on the neighbour camera round `box` at time t, in the source's style and colour, linked to it, tracked from t. */
  function handoffMake(h, box, t) {
    const src = G.list.find((x) => x.id === h.from); if (!src) return null;
    const tr = S.patches[src.id] && S.patches[src.id].tr, A = tr && tr._anchor, rw = A ? A.rw : src.mode === "mark" ? 1.15 : 1.25, rh = A ? A.rh : rw;
    const w = Math.min(1, box.w * rw), hh = Math.min(1, box.h * rh), nb = { x: Math.max(0, Math.min(1 - w, box.x + box.w / 2 - w / 2)), y: Math.max(0, Math.min(1 - hh, box.y + box.h / 2 - hh / 2)), w, h: hh };
    const link = src.link || src.id;
    if (!src.link) { src.link = link; G.save(); }
    const o = { cam: h.to, shape: src.shape === "ellipse" ? "ellipse" : "rect", x: nb.x, y: nb.y, w: nb.w, h: nb.h, mode: src.mode, mc: src.mc, ci: src.ci != null ? src.ci : LANE_COLORS.indexOf(G.color(src)), link, start: Math.max(0, t - 0.05), end: null, on: true };   // (its own end: the first region ends where the object left ITS camera, which is when this one starts)
    const r = G.add(o); if (!r) return null;
    armRegion(r, t, { noBack: true });
    UI.sync(); kick();
    return r;
  }
  /** A region for one followed stretch: its path is the detections (grown by the first region's room round the object), no tracker needed. */
  function chainMake(h, sg) {
    const src = G.list.find((x) => x.id === h.from); if (!src) return null;
    const tr = S.patches[src.id] && S.patches[src.id].tr, A = tr && tr._anchor, rw = A ? A.rw : src.mode === "mark" ? 1.15 : 1.25, rh = A ? A.rh : rw;
    const grow = (b) => { const w = Math.min(1, b.w * rw), hh = Math.min(1, b.h * rh); return { x: Math.max(0, Math.min(1 - w, b.x + b.w / 2 - w / 2)), y: Math.max(0, Math.min(1 - hh, b.y + b.h / 2 - hh / 2)), w, h: hh }; };
    const link = src.link || src.id; if (!src.link) { src.link = link; G.save(); }
    const b0 = grow(sg.keys[0][1]), t0 = sg.keys[0][0], t1 = sg.keys[sg.keys.length - 1][0];
    const r = G.add({ cam: sg.cam, shape: src.shape === "ellipse" ? "ellipse" : "rect", x: b0.x, y: b0.y, w: b0.w, h: b0.h, mode: src.mode, mc: src.mc, ci: src.ci != null ? src.ci : LANE_COLORS.indexOf(G.color(src)), link, start: t0 > 0.15 ? Math.max(0, t0 - 0.05) : null, end: Math.min(dur() || t1 + 0.15, t1 + 0.15), on: true });
    if (!r) return null;
    r.path = []; for (const [t, b] of sg.keys) PT.pathAdd(r.path, t, grow(b));
    if (t1 + 0.15 < (dur() || 0) - 0.05) PT.pathAdd(r.path, t1 + 0.1, null);   // gone from here
    if (!S.trackIds.includes(r.id)) S.trackIds.push(r.id);
    rebuild(); G.save();
    return r;
  }
  function handoffAccept() {
    const h = HO.active; if (!h || !h.cand) return;
    if (h.chain && h.chain.length) {
      if (h.app) h.chain.forEach((sg, i) => { if (sg.emb) (h.pick[i] ? h.app.pos : h.app.neg).push(sg.emb); });   // (learns: these looks are it / unticked: not it)
      { const src = G.list.find((x) => x.id === h.from), ok = src ? src.link || src.id : null; h.chain.forEach((sg, i) => labelSeg(ok, sg.cam, sg.keys, h.pick[i] ? "it" : "not", h.pick[i] ? "yes" : "untick")); }
      if (h.app) { h.app.pos = h.app.pos.slice(-12); h.app.neg = h.app.neg.slice(-24); }
      const made = h.chain.filter((sg, i) => h.pick[i]).map((sg) => chainMake(h, sg)).filter(Boolean), was = h.wasPlaying;
      handoffEnd(made.length ? "Tracking it in " + made.map((r) => camName(r.cam).toLowerCase()).join(", ") + " too (linked, same colour)." : "Nothing added.");
      UI.sync(); kick(); if (R && R.paint) R.paint();
      if (was && T.player) T.player.play();
      return;
    }
    { const src = G.list.find((x) => x.id === h.from); if (src) labelSeg(src.link || src.id, h.to, [[h.cand.t, h.cand]], "it", "yes"); }
    const r = handoffMake(h, h.cand, h.cand.t), was = h.wasPlaying;
    handoffEnd(r ? "Tracking continues in the " + camName(h.to).toLowerCase() + " camera (linked to the first mark, same colour)." : "Couldn't add the mark there.");
    if (r && was && T.player) T.player.play();
  }
  /** No detector, or the wrong one shown: the user drags round it on the neighbour camera; that region is linked like a found one. */
  function handoffDraw() {
    const h = HO.active; if (!h) return;
    handoffEnd();
    S.hoPending = { from: h.from, to: h.to }; S.hoDraw = true;
    const src = G.list.find((x) => x.id === h.from);
    if (src) { S.mode = src.mode; if (src.mode === "mark") S.mc = src.mc; }
    UI.setShape(src && src.shape === "ellipse" ? "circle" : "rect");
    S.track = true; syncTrackPill();
    if (T.focus && T.focus.focus) T.focus.focus(h.to);
    choose(h.to, "auto");
    msg(camName(h.to) + ": drag round it. It will be tracked and linked to the first mark.");
  }
  /** Export: carry the tracker forward on the frames the exporter decodes, for stretches nobody played (the keys it writes are the region's path from then on). */
  const XT = {};
  function exportTrack(cam, t, iw, ih, src) {
    if (!PT) return;
    for (const id of S.trackIds) {
      const r = G.list.find((x) => x.id === id), info = S.patches[id];
      if (!r || !r.on || r.cam !== cam || !r.path || !info || !info.tr) continue;
      if ((r.start != null && t < r.start) || (r.end != null && t > r.end) || !PT.pathBefore(r.path, t)) continue;
      const ahead = PT.pathAhead(r.path, t);
      if (ahead - t <= 0.3 || (ahead < Infinity && PT.pathLostAt(r.path, t))) { delete XT[id]; continue; }   // already tracked (or out of sight until a later key)
      let x = XT[id];
      if (!x || t < x.t - 0.05 || t - x.t > 1.0) {
        const b = (!PT.pathLostAt(r.path, t) && PT.pathAt(r.path, t)) || PT.lastBox(r.path, t); if (!b) continue;   // (where the path puts it on THIS frame: the last key can be a frame earlier)
        // a tracker of its own: a copy of the session's (it keeps every look of the object it has learnt, which is what finds it again after
        // a pole or a look-alike; a fresh one from this single frame lost it there, perf-1), put where the path has it on THIS frame, at the
        // speed the path shows; the first look comes 0.1 s later
        const tr0 = info.tr.fork();
        x = XT[id] = { tr: tr0, t, hidden: PT.pathLostAt(r.path, t), last: -9 }; x.tr.rewind(b, t, PT.pathVelocity(r.path, t)); continue;
      }
      if (x.hidden) {   // out of sight: look for it every 0.3 s on the exporter's frames
        if (t - x.last < 0.3) { x.t = t; continue; }
        x.last = t; x.t = t;
        const im = grabGrey(src, iw, ih, x.tr.searchPlan()), found = im && x.tr.reacquire(im, t);
        if (found) x.hidden = false;   // (keys again once two more looks confirm it)
        continue;
      }
      if (t - x.t < 0.1) continue;
      const im = grabGrey(src, iw, ih, x.tr.plan(t)); if (!im) continue;
      const res = x.tr.update(im, t); x.t = t;
      if (res.ok && res.probation) continue;
      const box = res.ok || !res.hide ? res.box : null;
      if (box) { PT.pathAdd(r.path, t, box); saveSoon(); }
      else { x.hidden = true; x.last = t; if (!PT.pathLostAt(r.path, t)) { PT.pathAdd(r.path, t, null); saveSoon(); } }   // left the picture / lost for good: the blur goes until it is found
    }
  }
  if (T.on) T.on("time", followPatches);
  setInterval(followPatches, 180);


    /** Done: saves a drawn shape; in Move it simply closes the tray (the moves are already saved, and undoable). */
  UI.done = () => {
    const pendingShape = S.draft || (S.shape === "free" && S.live && S.live.pts && S.live.pts.length >= 6);
    if (S.track && !pendingShape) { stopTrackDrawing(); UI.sync(); kick(); msg(S.trackIds.length ? S.trackIds.length + " mark" + (S.trackIds.length === 1 ? "" : "s") + " tracking." : "Done."); return true; }   // Done ends Track drawing too
    if (S.trackIds && S.trackIds.length && !pendingShape && !S.move) {
      const n = S.trackIds.length;
      S.drawing = false; S.pick = false;
      const b = $("crBar"); if (b) b.hidden = true;
      document.body.classList.remove("cr-bar-on");
      reopenPanel(true); UI.sync(); kick();
      msg(n + " mark" + (n === 1 ? "" : "s") + " tracking in the background.");
      return true;
    }
    if (S.shape === "free" && S.live && S.live.pts && S.live.pts.length >= 6 && S.cam) {
      finishShape(S.cam, S.live);
    }
    if (S.draft) return UI.save();
    if (S.move) { resetForm(); reopenPanel(true); UI.sync(); kick(); msg("Done."); return true; }
    return null;
  };
  /** A camera was chosen (tap, key, drag or the only one on screen): enlarge it when it was a tap / key (not a drag, which draws in place), arm the drag. */
  function choose(cam, how) {
    if (!cam) return;
    S.cam = cam; S.pick = false; S.draft = S.editId ? S.draft : null; S.live = null;
    if ((how === "tap" || how === "key") && T.focus && T.focus.focus && T.focus.cam !== cam) T.focus.focus(cam);
    S.drawing = true;
    for (const c of Object.keys(picks)) hot(c, false);
    syncPicks([]);
    hidePanelForDrawing();
    msg(camName(cam) + ": " + (S.tool === "points" ? "click point by point round it. Click the first point, double-click or press Done to close." : S.shape === "free" ? "drag round it in one stroke (or tap points; tap the first point to close)." : "drag on the picture to draw a box."));
    UI.sync(); kick();
    setTimeout(() => { if (S.drawing && S.cam === cam && !G.screenFit(cam)) msg("The camera picture isn't showing yet. Play or seek the video, then press Draw mark again.", true); }, 600);
  }
  /** The drag ended: turn the points into a rectangle or a simplified freehand polygon. */
  function finishShape(cam, live) {
    const f = G.screenFit(cam) || live.f, p = live.pts;
    let sh = null;
    if (S.shape === "free") {
      const q = G.simplify(p, 1.8 / Math.max(1, Math.min(f.w, f.h)));
      const r = G.clean({ cam, shape: "poly", pts: q, mode: "blur" });
      if (r && r.w * f.w >= 8 && r.h * f.h >= 8) sh = { shape: "poly", pts: r.pts };
    } else {
      const x = Math.min(p[0], p[2]), y = Math.min(p[1], p[3]), w = Math.abs(p[2] - p[0]), h = Math.abs(p[3] - p[1]);
      if (w * f.w >= 8 && h * f.h >= 8) sh = { shape: S.tool === "circle" ? "ellipse" : "rect", x, y, w, h };
    }
    if (!sh) { S.drawing = true; msg("That was too small. Drag a bigger " + (S.shape === "free" ? "shape" : S.tool === "circle" ? "circle" : "box") + " on the picture.", true); UI.sync(); kick(); return; }
    S.drawing = false;
    S.draft = sh; S.undone = null;
    if (S.track && !S.editId) { UI.save(); return; }   // Track is on: the region is saved and followed right away, and you can draw the next one
    msg(S.editId ? "Shape changed. Press Save changes." : "Shape drawn. Press Save mark (or Draw again).");
    UI.sync(); kick();
    if (R && R.paint) R.paint();
  }

  function readTimes() {
    if (S.whole) return { start: null, end: null };
    let a = parseT($("crFrom").value), b = parseT($("crTo").value);
    if (!isFinite(a)) a = 0;
    if (!isFinite(b)) b = dur();
    if (b < a) { const x = a; a = b; b = x; }
    return { start: a, end: Math.min(b, dur() || b) };
  }
  function resetForm() {
    S.drawing = false; S.pick = false; S.cam = null; S.draft = null; S.editId = null; S.live = null; S.peek = null; S.move = false; S.sel = null; S.mv = null; S.undone = null;
    S.whole = true; syncPicks([]);
    if ($("crWhole")) $("crWhole").checked = true;
    msg("");
  }
  /** The Redact panel steps aside while you draw (any screen size), so the whole picture is free, and a small bar (Save / Draw again / Cancel / Options) sits over the video instead. The Redact button, Save and Cancel bring it back. */
  function hidePanelForDrawing() {
    const U = T.searchUI;
    if (U && U.ok && U.open && U.hide) { U.hide(); S.reopen = true; S.hid = true; }
  }
  function reopenPanel(busy) {
    const U = T.searchUI;
    if ((S.reopen || S.hid || (busy && !S.track)) && U && U.show) {   // Save / Cancel of a drawing always bring the panel back (also after Options, then the panel's X), not while Track drawing is on (that is drawn without the panel)
      S.reopen = false; S.hid = false; U.show(false, "redact"); const s = $("crSec"); if (s) s.open = true; }
  }
  /* ---- ui-glass-7: the Redact tray (the draw bar, rebuilt like the iOS markup pen tray) ----
     camera chip · Box / Freehand · Blur / Remove · Undo · Redo · Move · Draw again · Options · Cancel · Done.
     Same ids as the bar-fix draw bar (crBar, crBarGrip, crBarCam, crBarSave = Done, crBarAgain, crBarCancel, crBarOpts, crBarMsg). Real <button>s with
     click handlers (Mac Safari mouse / trackpad clicks); icons only on phones; 44 px targets on touch (CSS). */
  const ICON = {
    rect: '<rect x="4" y="6" width="16" height="12" rx="2"/>',
    free: '<path d="M4 15c2-6 5-8 7-5s3 6 5 3 3-6 4-6"/>',
    blur: '<circle cx="12" cy="12" r="7" stroke-dasharray="2.5 2.5"/><circle cx="12" cy="12" r="2.5"/>',
    remove: '<rect x="5" y="7" width="14" height="10" rx="1.5" fill="currentColor"/>',
    undo: '<path d="M9 7 4 12l5 5"/><path d="M4 12h10a6 6 0 0 1 0 12h-3" transform="translate(0 -6)"/>',
    redo: '<path d="m15 7 5 5-5 5"/><path d="M20 12H10a6 6 0 0 0 0 12h3" transform="translate(0 -6)"/>',
    move: '<path d="M12 3v18M3 12h18M12 3l-3 3m3-3 3 3M12 21l-3-3m3 3 3-3M3 12l3-3m-3 3 3 3M21 12l-3-3m3 3-3 3"/>',
    again: '<path d="M4 20h4L19 9l-4-4L4 16z"/><path d="m13 7 4 4"/>',
    opts: '<path d="M4 7h10M18 7h2M4 17h4M12 17h8"/><circle cx="16" cy="7" r="2"/><circle cx="10" cy="17" r="2"/>',
    cancel: '<path d="M6 6l12 12M18 6 6 18"/>',
    del: '<path d="M5 7h14M10 7V4h4v3M7 7l1 13h8l1-13"/>',
    done: '<path d="m5 12.5 4.5 4.5L19 7"/>',
    track: '<circle cx="12" cy="12" r="3"/><path d="M12 2a10 10 0 0 1 7 17M12 2a10 10 0 0 0-7 17"/>',
    mark: '<path d="M4 18 14.5 7.5l2 2L6 20H4z"/><path d="m13 9 2 2"/><path d="M15.5 6.5 17.5 4.5l2 2-2 2"/>',
    circle: '<ellipse cx="12" cy="12" rx="8" ry="6.5"/>',
    outline: '<path d="M5 17 8 6l7 2 4 8-9 3z"/><circle cx="5" cy="17" r="1.6" fill="currentColor"/><circle cx="8" cy="6" r="1.6" fill="currentColor"/><circle cx="15" cy="8" r="1.6" fill="currentColor"/><circle cx="19" cy="16" r="1.6" fill="currentColor"/>',
  };
  const ico = (k) => '<svg class="cr-ico" viewBox="0 0 24 24" aria-hidden="true">' + ICON[k] + "</svg>";
  const tb = (id, k, label, extra) => '<button type="button" class="btn small cr-tb' + (extra || "") + '" id="' + id + '" title="' + label + '" aria-label="' + label + '">' + ico(k) + '<span class="t">' + label + "</span></button>";
  function ensureBar() {
    let b = $("crBar");
    if (b) return b;
    b = document.createElement("div"); b.id = "crBar"; b.className = "cr-bar cr-tray"; b.hidden = true; b.setAttribute("role", "toolbar"); b.setAttribute("aria-label", "Markup tray");
    const mac = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent || ""), mod = mac ? "⌘" : "Ctrl+";
    b.innerHTML = '<button type="button" class="cr-grip" id="crBarGrip" aria-label="Move this tray (drag, or press Up / Down)" title="Drag to move this tray"><svg viewBox="0 0 14 22" aria-hidden="true"><circle cx="4" cy="4" r="1.7"/><circle cx="10" cy="4" r="1.7"/><circle cx="4" cy="11" r="1.7"/><circle cx="10" cy="11" r="1.7"/><circle cx="4" cy="18" r="1.7"/><circle cx="10" cy="18" r="1.7"/></svg></button>' +
      '<button type="button" class="btn small cr-chip" id="crBarCam" hidden></button>' +
      '<button type="button" class="btn small cr-chip cr-objchip" id="crBarObj" hidden aria-haspopup="listbox" title="Which object the next mark shows: pick one to give it the same object number on this camera"></button>' +
      '<span class="cr-bar-btns">' +
      '<span class="seg cr-tseg" id="crBarShape" role="group" aria-label="Shape">' + tb("crBarBox", "rect", "Box", " cr-sv").replace("<button", '<button data-v="rect" aria-pressed="true"') + tb("crBarCircle", "circle", "Circle", " cr-sv").replace("<button", '<button data-v="circle" aria-pressed="false"') +
        tb("crBarFree", "free", "Freehand", " cr-sv").replace("<button", '<button data-v="free" aria-pressed="false" title="Freehand: drag round it in one stroke (it closes when you let go)"') +
        tb("crBarPts", "outline", "Points", " cr-sv").replace("<button", '<button data-v="points" aria-pressed="false" title="Points: click point by point round it; click the first point, double-click or press Done to close"') + "</span>" +
      '<span class="seg cr-tseg" id="crBarMode" role="group" aria-label="How to hide">' + tb("crBarBlur", "blur", "Blur", " cr-sv").replace("<button", '<button data-v="blur" aria-pressed="true"') + tb("crBarRemove", "remove", "Black", " cr-sv").replace("<button", '<button data-v="remove" aria-pressed="false"') + tb("crBarMark", "mark", "Highlight", " cr-sv").replace("<button", '<button data-v="mark" aria-pressed="false"') + "</span>" +
      tb("crBarUndo", "undo", "Undo (" + mod + "Z)", " ghost cr-io").replace('<span class="t">Undo (' + mod + "Z)", '<span class="t">Undo') +
      tb("crBarRedo", "redo", "Redo (" + (mac ? "⇧⌘Z" : "Ctrl+Shift+Z") + ")", " ghost cr-io").replace(/<span class="t">Redo[^<]*/, '<span class="t">Redo') +
      tb("crBarTrack", "track", "Track", " ghost").replace("<button", '<button aria-pressed="false"') +
      '<button type="button" class="btn small ghost cr-tb" id="crBarResetTrack" title="Reset tracking to default">' + ico("undo") + '<span class="t">Reset</span></button>' +
      tb("crBarMove", "move", "Move", " ghost").replace("<button", '<button aria-pressed="false"') +
      tb("crBarDel", "del", "Delete", " ghost").replace("<button", "<button hidden") +
      tb("crBarAgain", "again", "Draw again", "") +
      '<button type="button" class="btn small ghost cr-tb" id="crBarOpts" title="Back to the Redact panel" aria-expanded="false">' + ico("opts") + '<span class="t">Options</span></button>' +
      tb("crBarCancel", "cancel", "Cancel", " ghost") +
      '<button type="button" class="btn small primary cr-tb cr-done" id="crBarSave" title="Save mark" aria-label="Done: save mark">' + ico("done") + '<span class="t">Done</span></button>' +
      "</span>" +
      '<span class="cr-bar-msg" id="crBarMsg" aria-live="polite"></span>' +
      '<span class="cr-markrow cr-bar-mark" id="crBarMarkRow" hidden>' + markRowHtml("crBarMk") + "</span>";
    document.body.appendChild(b);
    $("crBarSave").addEventListener("click", () => UI.done());
    $("crBarAgain").addEventListener("click", () => UI.draw());
    $("crBarCancel").addEventListener("click", () => UI.cancel());
    $("crBarUndo").addEventListener("click", () => UI.undo());
    $("crBarRedo").addEventListener("click", () => UI.redo());
    $("crBarMove").addEventListener("click", () => UI.move());
    $("crBarDel").addEventListener("click", () => { if (S.sel) { const id = S.sel; G.remove(id); S.sel = null; msg("Mark deleted. Undo brings it back."); if (!G.list.length) UI.move(false); UI.sync(); kick(); } });
    $("crBarTrack").addEventListener("click", () => UI.track());
    $("crBarResetTrack").addEventListener("click", () => {
      for (const r of G.list.slice()) if (isTracked(r)) untrack(r);   // the regions stay where they are now; they stop following
      HO.queue.length = 0; handoffEnd(); stopTrackDrawing();
      msg("Tracking reset.");
      UI.sync(); kick();
    });
    $("crBarShape").addEventListener("click", (e) => { const x = e.target.closest("button"); if (x && !x.disabled) UI.setShape(x.dataset.v); });
    $("crBarMode").addEventListener("click", (e) => { const x = e.target.closest("button"); if (x && !x.disabled) UI.setMode(x.dataset.v); });
    wireMarkRow($("crBarMarkRow"));
    $("crBarCam").addEventListener("click", () => UI.draw(true));   // the chip names the camera; tapping it picks another one (no dropdown)
    $("crBarObj").addEventListener("click", (e) => openObjMenu(e.currentTarget, null));
    $("crBarOpts").addEventListener("click", () => {   // a toggle: Options opens the Redact panel, "Back to drawing" tucks it away again (the picture is never left covered with no way back)
      const U = T.searchUI;
      if (U && U.open) { if (U.hide) U.hide(); S.reopen = true; } else { S.reopen = true; reopenPanel(); }
      optsLabel();
    });
    wireGrip(b);
    return b;
  }
  /** Tool (Box / Freehand) and mode (Blur / Remove), shared by the tray and the panel. In Move, Blur / Remove changes the selected region (one undo step). */
  /** Highlight style: box / circle / outline, and its colour (the region being edited or moved changes with it). */
  UI.setMark = (mk, mc) => {
    if (mc) S.mc = mc;
    S.mode = "mark";
    const id = S.move ? S.sel : null; if (id) G.update(id, styleOf());
    UI.sync(); kick(); if (R && R.paint) R.paint();
  };
  UI.setShape = (v) => {
    if (S.move) return;
    // Points: click point by point, the shape stays open until you click the first point, double-click or press Done (also "outline", its old
    // name). Freehand: one stroke round it, closed when you let go. Both are outlines to the drawing code (S.shape "free").
    S.tool = v === "outline" ? "points" : ["rect", "circle", "free", "points"].includes(v) ? v : "rect";
    S.shape = S.tool === "points" || S.tool === "free" ? "free" : "rect";
    if (!S.editId && S.draft) { S.draft = null; S.undone = null; if (S.cam) S.drawing = true; }   // a new tool: draw the shape again with it
    if (S.drawing) UI.draw();
    UI.sync();
  };
  UI.setMode = (v) => {
    S.mode = v === "remove" ? "remove" : v === "mark" ? "mark" : "blur";
    if (S.move && S.sel) G.update(S.sel, styleOf());
    UI.sync(); kick();
  };
  /* ---- draw bar position (bar-fix) ----
     The bar is click-through (only its grip and buttons catch the pointer). It sits above the transport bar at the bottom; when a stroke starts or
     grows near it, or the shape being drawn reaches it, it glides to the opposite screen edge (never under the finger). The grip drags it anywhere;
     the position is remembered for the session. */
  const POSKEY = "dcs.crBarPos.v1", NEAR = 28;
  const bp = { edge: "bottom", free: null };
  try { const j = JSON.parse(sessionStorage.getItem(POSKEY) || "null"); if (j && (j.edge === "top" || j.edge === "bottom")) { bp.edge = j.edge; if (j.free && isFinite(j.free.x) && isFinite(j.free.y)) bp.free = { x: +j.free.x, y: +j.free.y }; } } catch (_) {}
  const savePos = () => { try { sessionStorage.setItem(POSKEY, JSON.stringify(bp)); } catch (_) {} };
  let probe = null;
  function safe() {   // iOS safe-area insets in px (0 elsewhere)
    try {
      if (!probe) { probe = document.createElement("div"); probe.setAttribute("aria-hidden", "true"); probe.style.cssText = "position:fixed;left:0;top:0;width:0;height:0;visibility:hidden;pointer-events:none;padding-top:env(safe-area-inset-top,0px);padding-bottom:env(safe-area-inset-bottom,0px)"; document.body.appendChild(probe); }
      const cs = getComputedStyle(probe); return { t: parseFloat(cs.paddingTop) || 0, b: parseFloat(cs.paddingBottom) || 0 };
    } catch (_) { return { t: 0, b: 0 }; }
  }
  function bottomGap() {
    const tp = $("transport"), fs = document.body.classList.contains("fs");
    return (tp && !fs ? tp.offsetHeight : 0) + 8 + (fs || !tp ? safe().b : 0);
  }
  function edgeRect(edge, W, H) {   // where the bar would sit pinned to an edge (centred)
    const sf = safe(), l = Math.max(8, (innerWidth - W) / 2), t = edge === "top" ? sf.t + 8 : innerHeight - bottomGap() - H;
    return { l, t, r: l + W, b: t + H };
  }
  function clampFree(x, y, W, H) {
    const sf = safe();
    return { x: Math.min(Math.max(4, x), Math.max(4, innerWidth - W - 4)), y: Math.min(Math.max(sf.t + 4, y), Math.max(sf.t + 4, innerHeight - H - sf.b - 4)) };
  }
  function applyPos(animate) {
    const b = $("crBar"); if (!b || b.hidden) return;
    const before = animate ? b.getBoundingClientRect() : null;
    if (bp.free) {
      const W = b.offsetWidth, H = b.offsetHeight, c = clampFree(bp.free.x, bp.free.y, W, H);
      b.classList.add("free"); b.style.left = c.x + "px"; b.style.top = c.y + "px"; b.style.bottom = "auto";
      b.dataset.edge = c.y + H / 2 < innerHeight / 2 ? "top" : "bottom";
    } else {
      b.classList.remove("free"); b.style.left = ""; b.dataset.edge = bp.edge;
      if (bp.edge === "top") { b.style.top = "calc(env(safe-area-inset-top, 0px) + 8px)"; b.style.bottom = "auto"; }
      else { b.style.top = "auto"; b.style.bottom = bottomGap() + "px"; }
    }
    if (before && b.animate && !(window.matchMedia && matchMedia("(prefers-reduced-motion: reduce)").matches)) {
      const a = b.getBoundingClientRect(), dx = before.left - a.left, dy = before.top - a.top;
      if (Math.abs(dx) > 2 || Math.abs(dy) > 2) { try { b.animate([{ transform: "translate(" + dx + "px," + dy + "px)" }, { transform: "none" }], { duration: 200, easing: "ease-out" }); } catch (_) {} }
    }
  }
  const hit = (r, x0, y0, x1, y1, m) => !(x1 < r.l - m || x0 > r.r + m || y1 < r.t - m || y0 > r.b + m);
  /** A stroke is at (x, y) with client bounds bb = [x0, y0, x1, y1]: step the bar out of the way if it is close. Returns true when it moved. */
  UI.avoidBar = (x, y, bb) => {
    const b = $("crBar"); if (!b || b.hidden || !(S.drawing || S.move)) return false;
    const W = b.offsetWidth, H = b.offsetHeight, rc = b.getBoundingClientRect();
    const cur = bp.free ? { l: rc.left, t: rc.top, r: rc.left + W, b: rc.top + H } : edgeRect(bp.edge, W, H);
    const pt = hit(cur, x, y, x, y, NEAR), box = !!bb && hit(cur, bb[0], bb[1], bb[2], bb[3], NEAR);
    if (!pt && !box) return false;
    const edge = y > innerHeight / 2 ? "top" : "bottom";
    if (!bp.free && edge === bp.edge) return false;
    const to = edgeRect(edge, W, H);
    if (hit(to, x, y, x, y, NEAR)) return false;                       // the other edge is just as close to the finger: stay
    if (!pt && bb && hit(to, bb[0], bb[1], bb[2], bb[3], NEAR)) return false;   // only the shape's bounds are near, and they reach the other edge too
    bp.free = null; bp.edge = edge; savePos(); applyPos(true);
    return true;
  };
  function wireGrip(b) {
    const g = b.querySelector("#crBarGrip"); let id = null, ox = 0, oy = 0;
    g.addEventListener("pointerdown", (e) => {
      if (id !== null || (e.pointerType === "mouse" && e.button !== 0)) return;
      e.preventDefault(); e.stopPropagation(); id = e.pointerId;   // ui-glass-7: no pointer capture (Mac Safari); the drag follows the window
      const r = b.getBoundingClientRect(); ox = e.clientX - r.left; oy = e.clientY - r.top; g.classList.add("on");
      addEventListener("pointermove", mv, true); addEventListener("pointerup", end, true); addEventListener("pointercancel", end, true);
    });
    const mv = (e) => {
      if (id !== e.pointerId) return; e.preventDefault();
      bp.free = { x: e.clientX - ox, y: e.clientY - oy }; applyPos(false);
    };
    const end = (e) => {
      if (id !== e.pointerId) return; id = null; g.classList.remove("on");
      removeEventListener("pointermove", mv, true); removeEventListener("pointerup", end, true); removeEventListener("pointercancel", end, true);
      if (bp.free) { const c = clampFree(bp.free.x, bp.free.y, b.offsetWidth, b.offsetHeight); bp.free = c; savePos(); applyPos(false); }
    };
    g.addEventListener("click", (e) => e.stopPropagation());
    g.addEventListener("keydown", (e) => {   // keyboard: Up / Down pins the bar to the top / bottom edge
      if (e.key !== "ArrowUp" && e.key !== "ArrowDown") return;
      e.preventDefault(); bp.free = null; bp.edge = e.key === "ArrowUp" ? "top" : "bottom"; savePos(); applyPos(true);
    });
  }
  UI.barReset = () => { bp.free = null; bp.edge = "bottom"; savePos(); applyPos(false); };   // back to the default spot (bottom edge)
  let rsz = 0;
  addEventListener("resize", () => { clearTimeout(rsz); rsz = setTimeout(() => applyPos(false), 80); });
  addEventListener("orientationchange", () => setTimeout(() => applyPos(false), 250));
  function optsLabel() {
    const o = $("crBarOpts"), U = T.searchUI; if (!o) return;
    const open = !!(U && U.open);
    const t = o.querySelector(".t"); (t || o).textContent = open ? "Back to drawing" : "Options"; o.setAttribute("aria-expanded", String(open)); o.setAttribute("aria-label", open ? "Back to drawing" : "Options");
    o.title = open ? "Hide the panel so you can draw" : "Back to the Redact panel";
  }
  function syncBar() {
    try { syncObjChip(); } catch (_) {}
    const b = ensureBar(), show = !!(S.drawing || S.draft || S.pick || S.move || (S.live && S.live.pts && S.live.pts.length));
    drawClass();
    b.hidden = !show; document.body.classList.toggle("cr-bar-on", !!show);
    if (!show) return;
    applyPos(false);
    const sv = $("crBarSave"), what = S.move ? "Done moving" : S.editId ? "Save changes" : "Save mark";
    const freeReady = S.shape === "free" && S.live && S.live.pts && S.live.pts.length >= 6;
    sv.disabled = !(S.move || (S.draft && !S.drawing) || freeReady || S.trackId); sv.title = what; sv.setAttribute("aria-label", "Done: " + what.toLowerCase());
    sv.hidden = !!S.pick && !S.trackId;
    if (S.trackIds && S.trackIds.length) { sv.disabled = false; sv.style.opacity = "1"; }
    $("crBarAgain").hidden = !!S.drawing || !!S.pick || !!S.move;
    const setSeg = (id, v, dis) => document.querySelectorAll("#" + id + " button").forEach((x) => { x.setAttribute("aria-pressed", String(x.dataset.v === v)); x.classList.toggle("on", x.dataset.v === v); x.disabled = dis; });
    const selR = S.move && G.list.find((r) => r.id === S.sel);
    setSeg("crBarShape", selR ? (selR.shape === "poly" ? "free" : selR.shape === "ellipse" ? "circle" : "rect") : S.tool, !!S.move || !!S.pick);
    setSeg("crBarMode", selR ? selR.mode : S.mode, !!S.pick || (!!S.move && !selR));
    const u = $("crBarUndo"), r = $("crBarRedo");
    u.hidden = false; r.hidden = false;
    u.disabled = !UI.canUndo(); r.disabled = !UI.canRedo();
    u.classList.toggle("on", UI.canUndo()); r.classList.toggle("on", UI.canRedo());
    const trb = $("crBarTrack");
    if (trb) {   // with a region selected, Track is that region's following; otherwise the Track drawing mode
      const on = selR ? isTracked(selR) : !!S.track, t = trb.querySelector(".t");
      trb.classList.toggle("on", on); trb.setAttribute("aria-pressed", String(on));
      const lab = selR ? (on ? "Tracking" : "Track it") : "Track"; if (t) t.textContent = lab;
      trb.title = selR ? (on ? "Following this mark's object. Press to stop following (it stays where it is now)." : "Follow this mark's object from this frame on") : on ? "Track drawing is on: every mark you draw follows its object. Press to turn it off." : "Track drawing: every mark you draw follows its object";
    }
    const dlb = $("crBarDel"); if (dlb) dlb.hidden = !selR;
    const mvb = $("crBarMove"), canMove = G.list.length > 0;
    mvb.hidden = !!S.pick; mvb.disabled = !S.move && !canMove; mvb.setAttribute("aria-pressed", String(!!S.move)); mvb.classList.toggle("on", !!S.move);
    b.classList.toggle("moving", !!S.move);
    const chip = $("crBarCam"), has = !!S.cam && !S.pick;
    chip.hidden = !has;
    if (has) { chip.textContent = camName(S.cam); chip.disabled = !!S.editId; chip.title = S.editId ? "The camera of the mark you are editing" : "Redacting the " + camName(S.cam) + " camera. Tap to pick a different camera"; chip.setAttribute("aria-label", chip.title); }
    b.classList.toggle("picking", !!S.pick);
    syncMarkRows();
    optsLabel();
  }
  UI.save = () => {
    if (!S.draft) { msg("Draw a mark first.", true); return null; }
    const t = readTimes();
    const o = Object.assign({ cam: S.cam, start: t.start, end: t.end }, styleOf(), S.draft);
    let r;
    if (S.editId) r = G.update(S.editId, o);
    else { if (G.list.length >= G.MAX) { msg("That is the most marks for one event (" + G.MAX + "). Delete one first.", true); return null; } r = G.add(o); }
    if (!r) { msg("Couldn't save that mark. Draw it again.", true); return null; }
    if (!S.editId && S.linkTo && G.objects().some((ob) => ob.key === S.linkTo && ob.key !== r.id)) { G.setObject(r.id, S.linkTo); r = G.list.find((x) => x.id === r.id) || r; }   // drawn as an object already marked on another camera
    const was = S.editId;
    let tracking = false;
    if (!was && (S.track || S.armOnSave)) { tracking = !!armRegion(r); S.armOnSave = false; }   // Track was on when this was drawn: it follows the object
    if (!was && S.track && !S.hoDraw) {   // Track drawing stays on: draw the next one right away (same camera; in the grid any camera)
      const cam = r.cam; resetForm(); S.cam = isMulti() ? null : cam; S.drawing = !isMulti(); S.pick = isMulti(); changed();
      msg("Tracking it. Draw round another object, or turn Track off.");
      return r;
    }
    if (S.hoDraw) { S.hoDraw = false; S.track = false; syncTrackPill(); }
    resetForm(); changed(); reopenPanel(true);
    msg(was ? "Mark updated." : tracking ? "Mark saved and tracking. The bar under the timeline fills as it is followed." : MODE_NAME[r.mode] === "Highlight" ? "Mark saved. It is outlined in the viewer and in the export." : "Mark saved. It is hidden in the viewer and in the export.");
    return r;
  };
  /** Draw region. With several cameras on screen: "tap the camera you want to redact" (a tap enlarges it and arms the drag, a drag starts drawing on it).
   *  With one camera on screen: that is the camera. `repick` (the chip) forgets the camera and asks again. */
  UI.draw = (repick) => {
    if (!T.player || !T.player.ev) { msg("Open an event first.", true); return; }
    repick = repick === true && !S.editId;
    if (repick) { S.draft = null; S.live = null; S.cam = null; S.drawing = false; }
    const redo = !repick && !!S.cam && (S.editId || S.draft || (S.drawing && !S.pick));   // Draw again / a shape change keeps the camera
    if (redo) {
      if (T.player.ev.cams && !T.player.ev.cams.includes(S.cam)) { msg("This event has no " + camName(S.cam).toLowerCase() + " footage.", true); return; }
      if (!isMulti() && T.focus && T.focus.focus && T.focus.cam !== S.cam) T.focus.focus(S.cam);
      S.pick = false; S.drawing = true; S.draft = S.editId ? S.draft : null; S.live = null; S.undone = null;
      hidePanelForDrawing();
      msg(camName(S.cam) + ": " + (S.shape === "free" ? "drag on the picture to draw around the area (freehand)." : "drag on the picture to draw a box."));
      UI.sync(); kick();
      return;
    }
    if (repick && T.focus && T.focus.cam && T.focus.grid) T.focus.grid();   // back to all the cameras, so there is something to tap
    hidePanelForDrawing();   // first: a docked panel (landscape phone) squeezes the pictures to nothing, and we need to see which cameras are really on screen
    const one = T.focus && T.focus.cam, vis = visibleCams();
    if (!vis.length && !one) { reopenPanel(); msg("The cameras aren't showing yet. Play or seek the video, then press Draw mark again.", true); return; }
    S.cam = null; S.draft = null; S.live = null; S.drawing = false;
    if (isMulti()) {
      S.pick = true;
      hidePanelForDrawing();
      msg("Tap the camera you want to draw on", false);
      UI.sync(); kick();
      const fp = (n) => {   // the camera buttons appear on the next painted frame: wait for them (up to ~1 s on a busy page) instead of giving up
        if (!S.pick) return;
        const b = document.querySelector(".cr-pick"), a = document.activeElement;
        if (!b) { if (n < 12) setTimeout(() => fp(n + 1), 80); return; }
        if (!(a && a.classList && a.classList.contains("cr-pick"))) { try { b.focus({ preventScroll: true }); } catch (_) {} }
      };
      setTimeout(() => fp(0), 120);   // keyboard: Tab moves between the cameras, Enter picks, Esc cancels
    } else choose(one || vis[0], "auto");
  };
  UI.cancel = () => { const busy = !!(S.drawing || S.pick || S.draft || S.editId || S.move); if (S.track) { S.track = false; S.armOnSave = false; syncTrackPill(); } resetForm(); reopenPanel(busy); UI.sync(); kick(); if (R && R.paint) R.paint(); };
  UI.edit = (id) => {
    const r = G.list.find((x) => x.id === id); if (!r) return;
    S.pick = false; syncPicks([]);
    S.editId = id; S.cam = r.cam; S.shape = r.shape === "poly" ? "free" : "rect"; S.mode = r.mode; if (r.mode === "mark") S.mc = r.mc; S.tool = r.shape === "poly" ? "free" : r.shape === "ellipse" ? "circle" : "rect"; S.draft = shapeOf(r); S.drawing = false;
    S.whole = r.start == null && r.end == null;
    $("crWhole").checked = S.whole; $("crFrom").value = fmt(r.start || 0); $("crTo").value = fmt(r.end == null ? dur() : r.end);
    if (T.focus && T.focus.focus && T.focus.cam !== r.cam) T.focus.focus(r.cam);
    msg("Editing the " + camName(r.cam).toLowerCase() + " mark. Change the settings, or press Draw mark to redraw the shape, then Save changes.");
    UI.sync(); kick();
  };
  const MODE_NAME = { blur: "Blur", remove: "Black", mark: "Highlight" }, SHAPE_NAME = { rect: "box", ellipse: "circle", poly: "freehand" };
  /** Is this region following an object? (tracking now, or it has a tracked path from before) */
  const isTracked = (r) => !!(r.path || (S.trackIds && S.trackIds.includes(r.id)));
  function trackState(r) {
    const inf = S.patches && S.patches[r.id];
    if (!inf || !S.trackIds || !S.trackIds.includes(r.id)) return "path";
    if (inf.pass && !inf.pass.done && !inf.pass.err && inf.passTok) return "pass";
    return "on";
  }
  function listHtml() {
    return G.list.map((r, i) => {
      const when = r.start == null && r.end == null ? "whole clip" : fmt(r.start || 0) + " to " + (r.end == null ? "end" : fmt(r.end));
      const tracked = isTracked(r), st = tracked ? trackState(r) : "", link = r.link ? G.list.filter((q) => q.link === r.link) : [];
      const inf = S.patches && S.patches[r.id], pct = st === "pass" ? Math.round(100 * Math.max(0, Math.min(1, (inf.pass.t - inf.pass.t0) / Math.max(0.1, inf.pass.end - inf.pass.t0)))) : 0;
      const badge = tracked ? '<span class="cr-badge trk ' + st + '" title="' + (st === "pass" ? "Following the object through the clip (" + pct + " %)" : "Follows its object (the bar under the timeline is solid where it is seen)") + '">' + ico("track") + (st === "pass" ? "Tracking " + pct + " %" : "Tracking") + "</span>" : "";
      const ob = objOf(r), linkB = '<button type="button" class="cr-badge lnk cr-objbtn" data-act="obj" aria-haspopup="listbox" title="Which object this mark shows: marks of the same object on other cameras share its number and colour. Click to change">#' + ob.n + (link.length > 1 ? " · " + (link.indexOf(r) + 1) + "/" + link.length : "") + " ▾</button>";
      const style = r.mode === "mark" ? 'Highlight <i class="cr-dot" style="--sw:' + esc(r.mc) + '"></i>' : MODE_NAME[r.mode] || "Blur";
      const open = S.timeOpen === r.id, whole = r.start == null && r.end == null;
      return '<li class="cr-item' + (r.on ? "" : " off") + (r.id === S.editId ? " editing" : "") + (tracked ? " tracked" : "") + (r.id === S.laneSel ? " sel" : "") + '" data-id="' + esc(r.id) + '" style="--lane:' + G.color(r) + '">' +
        '<label class="cr-on" title="Switch this mark on or off (off: not hidden in the viewer or the export)"><input type="checkbox" data-act="on"' + (r.on ? " checked" : "") + ' aria-label="Mark ' + (i + 1) + ' on"></label>' +
        '<span class="cr-desc"><b><i class="cr-lane-dot" aria-hidden="true"></i>' + esc(camName(r.cam)) + "</b> · " + style + " · " + SHAPE_NAME[r.shape] +
        '<br><button type="button" class="cr-when" data-act="time" aria-expanded="' + open + '" title="Change when this mark is on">' + esc(when) + " ▾</button>" + linkB + "</span>" +
        '<span class="cr-acts">' +
        '<button type="button" class="btn small ghost icon cr-cambtn" data-act="camopen" title="Move from ' + esc(camName(r.cam)) + '" aria-label="Choose camera" aria-haspopup="listbox">' + camIco(r.cam) + '</button>' +
        '<button type="button" class="btn small ghost cr-trkbtn' + (tracked ? " on" : "") + '" data-act="track" aria-pressed="' + tracked + '" title="' + (tracked ? "Stop following the object (the mark stays where it is now)" : "Follow the object in this mark from the frame on screen") + '">' + ico("track") + '<span class="cr-trk-t">' + (st === "pass" ? "Tracking " + pct + " %" : tracked ? "Tracking" : "Track") + "</span></button>" +
        '<button type="button" class="btn small ghost" data-act="go" title="Show this mark in the video">Show</button>' +
        '<button type="button" class="btn small ghost icon" data-act="sticky" title="' + (r.global ? 'Global pin' : (r.sticky ? 'Event pin' : 'Pin')) + '" aria-label="Pin" style="opacity:' + (r.sticky ? '1' : '0.4') + '">' +
        '<svg viewBox="0 0 24 24" width="16" height="16" fill="' + (r.sticky ? '#e6b450' : 'none') + '" stroke="' + (r.sticky ? '#e6b450' : '#666') + '" stroke-width="2"><path d="M12 17v5M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z"/>' + (r.global ? '<circle cx="19" cy="5" r="3" fill="#e6b450" stroke="none"/>' : (r.sticky ? '<path d="M19 3l.5 1.5L21 5l-1.5.5L19 7l-.5-1.5L17 5l1.5-.5z" fill="#fff" stroke="none"/>' : '')) + '</svg></button>' +
        '<button type="button" class="btn small ghost" data-act="edit">Edit</button>' +
        '<button type="button" class="btn small ghost icon cr-delbtn" data-act="del" title="Delete this mark (Undo brings it back)" aria-label="Delete mark ' + (i + 1) + '">' + ico("del") + "</button></span>" +
        (open ? '<div class="cr-when-ed" data-ed="1"><label class="cr-chk"><input type="checkbox" data-act="whole"' + (whole ? " checked" : "") + '> Whole clip</label>' +
          '<span class="cr-when-t"' + (whole ? " hidden" : "") + '><label>From <input type="text" data-k="start" inputmode="decimal" autocomplete="off" spellcheck="false" value="' + fmt(r.start || 0) + '" aria-label="Start time"></label><button type="button" class="btn small ghost" data-act="tnow" data-k="start">Now</button>' +
          '<label>to <input type="text" data-k="end" inputmode="decimal" autocomplete="off" spellcheck="false" value="' + fmt(r.end == null ? dur() : r.end) + '" aria-label="End time"></label><button type="button" class="btn small ghost" data-act="tnow" data-k="end">Now</button>' +
          '<button type="button" class="btn small primary" data-act="tapply">Apply</button></span>' +
          '<small class="cr-when-tip">Or drag the ends of its bar under the timeline.</small></div>' : "") +
        "</li>";
    }).join("");
  }
  UI.sync = () => {
    const sec = $("crSec"); if (!sec) return;
    const ev = T.player && T.player.ev, cams = ev && ev.cams ? T.GRID.filter((c) => ev.cams.includes(c)) : [];
    if (S.cam && !cams.includes(S.cam)) S.cam = null;
    if (S.editId && !G.list.some((r) => r.id === S.editId)) { S.editId = null; S.draft = null; }   // ui-glass-7: an undo took away the region being edited
    if (S.sel && !G.list.some((r) => r.id === S.sel)) S.sel = null;
    document.querySelectorAll("#crShape button").forEach((b) => { b.setAttribute("aria-pressed", String(b.dataset.v === S.tool)); b.classList.toggle("on", b.dataset.v === S.tool); });
    document.querySelectorAll("#crMode button").forEach((b) => { b.setAttribute("aria-pressed", String(b.dataset.v === S.mode)); b.classList.toggle("on", b.dataset.v === S.mode); });
    syncMarkRows();
    $("crTimes").hidden = S.whole;
    if ($("crHandoff")) $("crHandoff").checked = G.handoffOn();
    $("crTrim").hidden = !(T.ui && T.ui.activeSegs && T.ui.activeSegs().length);
    $("crDraw").textContent = S.pick ? "Tap a camera…" : S.drawing ? "Drawing… drag on the picture" : S.draft ? "Draw again" : "Draw mark";
    $("crDraw").disabled = !ev || !cams.length;
    $("crSave").disabled = !S.draft || S.drawing;
    $("crSave").textContent = S.editId ? "Save changes" : "Save mark";
    $("crCancel").hidden = !(S.drawing || S.pick || S.draft || S.editId);
    syncBar();
    const n = G.list.length, on = G.list.filter((r) => r.on).length;
    $("crCount").textContent = n ? "(" + n + ")" : "";
    const rb = $("crRegBtn"); if (rb) { $("crRegN").textContent = "(" + n + ")"; rb.hidden = !n; if (!n && sec.classList.contains("list-open")) { sec.classList.remove("list-open"); rb.setAttribute("aria-expanded", "false"); } }
    if (!($("crList").contains(document.activeElement) && document.activeElement.matches("input[data-k]"))) $("crList").innerHTML = listHtml();   // (not while a time is being typed)
    $("crList").hidden = !n;
    try { drawLanes(); } catch (_) {}
    const cu = $("crUndo"), cr = $("crRedo");
    if (cu) { cu.disabled = !UI.canUndo(); cu.classList.toggle("on", UI.canUndo()); }
    if (cr) { cr.disabled = !UI.canRedo(); cr.classList.toggle("on", UI.canRedo()); }
    $("crFileRow").hidden = false; $("crExportFile").disabled = !n;
    $("crStore").hidden = G.storeOk !== false;
    // Export dialog note
    const note = $("exportRegionsNote");
    if (note) { note.hidden = !on; note.textContent = on ? on + " mark" + (on === 1 ? "" : "s") + " will be hidden in the export (Markup ▸ Marks)." : ""; }
    if (S.drawing || S.pick || S.draft || S.editId || S.peek) kick();
  };
  function bind() {
    const sec = $("crSec");
    sec.addEventListener("toggle", () => { if (!sec.open) sec.open = true; });   // the section never folds away
    const sm = sec.querySelector("summary"); if (sm) sm.addEventListener("click", (e) => e.preventDefault());
    const pop = (id, cls) => { const b = $(id); if (b) b.addEventListener("click", () => { const U = T.searchUI, on = !sec.classList.contains(cls); if (U && U.closePops) U.closePops(id); sec.classList.toggle(cls, on); b.setAttribute("aria-expanded", String(on)); }); };
    pop("crInfo", "hint-open"); pop("crRegBtn", "list-open");
    $("crShape").addEventListener("click", (e) => { const b = e.target.closest("button"); if (!b) return; UI.setShape(b.dataset.v); });
    $("crMode").addEventListener("click", (e) => { const b = e.target.closest("button"); if (!b) return; UI.setMode(b.dataset.v); });
    wireMarkRow($("crMarkRow"));
    $("crWhole").addEventListener("change", () => {
      S.whole = $("crWhole").checked;
      if (!S.whole) { const t = T.player ? T.player.time || 0 : 0; if (!$("crFrom").value) $("crFrom").value = fmt(t); if (!$("crTo").value) $("crTo").value = fmt(Math.min(dur(), t + 5)); }
      UI.sync();
    });
    $("crHandoff").addEventListener("change", (e) => G.setHandoff(e.target.checked));
    $("crFromNow").addEventListener("click", () => { $("crFrom").value = fmt(T.player.time || 0); });
    $("crToNow").addEventListener("click", () => { $("crTo").value = fmt(T.player.time || 0); });
    $("crTrim").addEventListener("click", () => { try { const r = T.ui.range(); $("crFrom").value = fmt(r[0]); $("crTo").value = fmt(r[1]); } catch (_) {} });
    $("crDraw").addEventListener("click", () => UI.draw());
    $("crSave").addEventListener("click", UI.save);
    $("crCancel").addEventListener("click", UI.cancel);
    $("crUndo").addEventListener("click", () => UI.undo());
    $("crRedo").addEventListener("click", () => UI.redo());
    $("crList").addEventListener("click", (e) => {
      const b = e.target.closest("[data-act]"), li = e.target.closest("li[data-id]"); if (!b || !li) return;
      const id = li.dataset.id, r = G.list.find((x) => x.id === id); if (!r) return;
      if (b.dataset.act === "del") { if (S.editId === id) resetForm(); G.remove(id); msg("Mark deleted. Undo brings it back."); }
      else if (b.dataset.act === "track") { setTimeout(() => UI.trackRegion(id), 0); }
      else if (b.dataset.act === "time") { S.timeOpen = S.timeOpen === id ? null : id; S.laneSel = id; UI.sync(); }
      else if (b.dataset.act === "tnow") { const inp = li.querySelector('input[data-k="' + b.dataset.k + '"]'); if (inp) inp.value = fmt(nowT()); }
      else if (b.dataset.act === "tapply") {
        let a = parseT(li.querySelector('input[data-k="start"]').value), z = parseT(li.querySelector('input[data-k="end"]').value);
        if (!isFinite(a)) a = 0; if (!isFinite(z)) z = dur(); if (z < a) { const q = a; a = z; z = q; }
        G.setTimes(id, a, z); msg("Mark on from " + fmt(a) + " to " + fmt(z) + ".");
      }
      else if (b.dataset.act === "camopen") openCamMenu(b, r);
      else if (b.dataset.act === "obj") openObjMenu(b, r);
      else if (b.dataset.act === "sticky") {
        const cur = r.global ? "global" : (r.sticky ? "event" : "off");
        const next = cur === "off" ? "event" : (cur === "event" ? "global" : "off");
        G.sticky(id, next);
        msg(next === "global" ? "Pinned globally — applies to every event." : (next === "event" ? "Pinned to this event." : "Unpinned."));
        UI.sync();
      }
      else if (b.dataset.act === "edit") { const U = T.searchUI; if (U && U.closePops) U.closePops(); UI.edit(id); }
      else if (b.dataset.act === "go") {
        if (T.focus && T.focus.focus && T.focus.cam !== r.cam) T.focus.focus(r.cam);
        if (T.player && r.start != null && (T.player.time < r.start || (r.end != null && T.player.time > r.end))) T.player.seek(r.start);
        S.peek = { cam: r.cam, sh: shapeOf(r) }; clearTimeout(S.peekT); S.peekT = setTimeout(() => { S.peek = null; kick(); }, 3500); kick();
      }
    });
    $("crList").addEventListener("change", (e) => {
      const li = e.target.closest("li[data-id]"); if (!li) return;
      if (e.target.dataset.act === "on") G.update(li.dataset.id, { on: e.target.checked });
      else if (e.target.dataset.act === "whole") {
        const r = G.list.find((x) => x.id === li.dataset.id); if (!r) return;
        if (e.target.checked) { G.setTimes(r.id, null, null); msg("Mark on for the whole clip."); }
        else { const t = nowT(), a = Math.max(0, t - 2), z = Math.min(dur() || t + 5, t + 5); G.setTimes(r.id, a, z); msg("Mark on from " + fmt(a) + " to " + fmt(z) + ". Drag its bar's ends under the timeline, or type the times."); }
      }
    });
    $("crList").addEventListener("keydown", (e) => { if (e.key === "Enter" && e.target.matches("input[data-k]")) { const ap = e.target.closest("li").querySelector('[data-act="tapply"]'); if (ap) { e.preventDefault(); ap.click(); } } });
    document.addEventListener("pointerdown", (e) => {
      const pop = document.getElementById("crCamPop");
      if (!pop || pop.hidden) return;
      if (e.target.closest && (e.target.closest("#crCamPop") || e.target.closest("[data-act='camopen']"))) return;
      pop.hidden = true; clearCamHover();
    });
    $("crClearPinned").addEventListener("click", () => {
      const pinned = G.list.filter((r) => r.sticky);
      if (!pinned.length) { msg("No pinned marks."); return; }
      for (const r of pinned) G.remove(r.id);
      msg(pinned.length + " pinned mark" + (pinned.length === 1 ? "" : "s") + " cleared.");
      UI.sync();
    });
    $("crExportFile").addEventListener("click", () => {
      try {
        const a = document.createElement("a"), u = URL.createObjectURL(new Blob([G.toJSON()], { type: "application/json" }));
        a.href = u; a.download = "dashcam-regions.json"; document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(u), 4000);
        msg("Saved dashcam-regions.json.");
      } catch (e) { msg("Couldn't save the file: " + (e.message || e), true); }
    });
    $("crTrainFile").addEventListener("click", () => exportTraining());
    $("crImportFile").addEventListener("click", () => $("crFile").click());
    $("crFile").addEventListener("change", async () => {
      const f = $("crFile").files && $("crFile").files[0]; $("crFile").value = "";
      if (!f) return;
      try { const r = G.fromJSON(await f.text()); msg(r.added ? "Added " + r.added + " mark" + (r.added === 1 ? "" : "s") + (r.skipped ? " (" + r.skipped + " skipped)" : "") + "." : "Nothing usable in that file.", !r.added); }
      catch (e) { msg(e.message || String(e), true); }
    });
  }
  /** Highlight options: Box / Circle / Outline and a few colours (shared by the panel and the tray). */
  function markRowHtml(pre) {
    return '<span class="cr-swatches" role="group" aria-label="Highlight colour">' + MARK_COLORS.map((c, i) => '<button type="button" class="cr-sw" data-mc="' + c + '" style="--sw:' + c + '" aria-label="Colour ' + (i + 1) + '" id="' + pre + i + '"></button>').join("") +
      '<label class="cr-sw cr-sw-any" title="Any colour" aria-label="Pick any colour"><input type="color" data-pick="1" value="#ff9500"></label></span>';
  }
  function wireMarkRow(el) {
    if (!el) return;
    el.addEventListener("click", (e) => { const b = e.target.closest("button"); if (b && b.dataset.mc) UI.setMark(null, b.dataset.mc); });
    el.addEventListener("input", (e) => { if (e.target.dataset.pick) UI.setMark(null, e.target.value.toLowerCase()); });
  }
  function syncMarkRows() {
    const selR = S.move && G.list.find((r) => r.id === S.sel), on = selR ? selR.mode === "mark" : S.mode === "mark", mc = selR && selR.mode === "mark" ? selR.mc : S.mc;
    for (const id of ["crMarkRow", "crBarMarkRow"]) {
      const el = $(id); if (!el) continue;
      el.hidden = !on;
      let known = false;
      el.querySelectorAll("[data-mc]").forEach((b) => { const o = b.dataset.mc === mc; known = known || o; b.classList.toggle("on", o); b.setAttribute("aria-pressed", String(o)); });
      const any = el.querySelector(".cr-sw-any"); if (any) { any.classList.toggle("on", !known); any.style.setProperty("--sw", known ? "conic-gradient(red, yellow, lime, cyan, blue, magenta, red)" : mc); const inp = any.querySelector("input"); if (!known && inp && inp.value !== mc) inp.value = mc; }
    }
  }
  function build() {
    const sec = document.createElement("details");
    sec.className = "cr-sec us-t-redact"; sec.id = "crSec"; sec.open = true;   // always open: no accordion click needed (redact-button)
    sec.innerHTML =
      '<summary>Marks <span id="crCount"></span></summary>' +
      '<p class="cr-hint" id="crHint">Hide what auto-redact misses (a curved plate, a house number), or highlight something to point it out. Press <b>Draw mark</b>, tap the camera, drag round it; <b>Track</b> follows it. Marks are burned into the export.</p>' +
      '<div class="cr-grid">' +
      '<div class="cr-f cr-row"><span>Shape</span><div class="seg cr-seg" id="crShape" role="group" aria-label="Shape">' +
        '<button type="button" data-v="rect" aria-pressed="true" title="Box: drag a box">' + ico("rect") + "<span>Box</span></button>" +
        '<button type="button" data-v="circle" aria-pressed="false" title="Circle: drag round it">' + ico("circle") + "<span>Circle</span></button>" +
        '<button type="button" data-v="free" aria-pressed="false" title="Freehand: drag round it in one stroke (it closes when you let go)">' + ico("free") + "<span>Freehand</span></button>" +
        '<button type="button" data-v="points" aria-pressed="false" title="Points: click point by point round it; click the first point, double-click or press Done to close">' + ico("outline") + "<span>Points</span></button></div></div>" +
      '<div class="cr-f cr-row"><span>Style</span><div class="seg cr-seg" id="crMode" role="group" aria-label="Style">' +
        '<button type="button" data-v="blur" aria-pressed="true" title="Blur: a strong blur, the text can\'t be read">' + ico("blur") + "<span>Blur</span></button>" +
        '<button type="button" data-v="remove" aria-pressed="false" title="Black: a solid black shape">' + ico("remove") + "<span>Black</span></button>" +
        '<button type="button" data-v="mark" aria-pressed="false" title="Highlight: nothing hidden, the shape is drawn round it in a colour to point it out">' + ico("mark") + "<span>Highlight</span></button></div></div>" +
      '<div class="cr-f cr-row cr-markrow" id="crMarkRow" hidden><span>Colour</span>' + markRowHtml("crMk") + "</div>" +
      '<div class="cr-f cr-row cr-opts"><span>Options</span><div class="cr-optbox"><label class="cr-chk"><input type="checkbox" id="crWhole" checked> Whole clip</label>' +
        '<label class="cr-chk" title="When a tracked object drives out of one camera, look for it in the next ones and ask you before following it there"><input type="checkbox" id="crHandoff" checked> Follow into other cameras</label></div></div>' +
      "</div>" +
      // ui-glass-6: the thin docked strip folds the help behind (i) and the saved regions behind "Regions (n)" (popovers; hidden by CSS elsewhere)
      '<button type="button" class="cr-info" id="crInfo" aria-expanded="false" aria-controls="crHint" aria-label="How marks work" title="How marks work">i</button>' +
      '<button type="button" class="btn small cr-regbtn" id="crRegBtn" aria-expanded="false" aria-controls="crList" hidden>Marks <span id="crRegN"></span></button>' +
      '<div class="cr-times" id="crTimes" hidden><label>From <input id="crFrom" type="text" inputmode="decimal" autocomplete="off" spellcheck="false" placeholder="0:00.0" aria-label="Start time"></label><button type="button" class="btn small ghost" id="crFromNow" title="Use the current position">Now</button>' +
      '<label>to <input id="crTo" type="text" inputmode="decimal" autocomplete="off" spellcheck="false" placeholder="0:05.0" aria-label="End time"></label><button type="button" class="btn small ghost" id="crToNow" title="Use the current position">Now</button>' +
      '<button type="button" class="btn small ghost" id="crTrim" hidden title="Use the time span of your sections">Use my sections</button></div>' +
      '<div class="cr-actions" id="crActions"><button type="button" class="btn primary small" id="crDraw">Draw mark</button><button type="button" class="btn small" id="crSave" disabled>Save mark</button><button type="button" class="btn ghost small" id="crCancel" hidden>Cancel</button></div>' +
      '<div class="cr-msg" id="crMsg" aria-live="polite"></div>' +
      '<ul class="cr-list" id="crList" hidden></ul>' +
      '<div class="cr-actions" id="crHistRow"><button type="button" class="btn ghost small" id="crUndo" disabled>Undo</button><button type="button" class="btn ghost small" id="crRedo" disabled>Redo</button></div>' +
      '<div class="cr-actions" id="crFileRow"><button type="button" class="btn ghost small" id="crExportFile" title="Save the marks as a small file">Save as file</button><button type="button" class="btn ghost small" id="crImportFile" title="Add marks from a file">Load from file</button><button type="button" class="btn ghost small" id="crTrainFile" title="Save your hand-off answers and linked marks as labelled pictures (it / not it) for training the models later. Pictures of cars: plates may be readable. It stays on this device unless you send it">Export training data</button><button type="button" class="btn ghost small" id="crClearPinned" title="Remove all pinned marks">Clear pinned</button><input type="file" id="crFile" accept=".json,application/json" hidden></div>' +
      '<p class="cr-hint" id="crStore" hidden>This browser is not keeping the marks between visits (storage is blocked). Use Save as file.</p>';
    return sec;
  }
  // ── region lanes under the timeline (one colour-coded bar per region: when it is on; for a tracked region, solid where the object is
  //    followed and faint where it is out of sight). Drag a bar's ends to trim it; tap a bar to select the region and jump there. ──
  // Where: inside the timeline's lower lane while it holds no sections (no extra bar under the timeline); below the timeline, thin, otherwise.
  const GRAB = 9;
  let lanesEl = null, lanesCv = null, laneDrag = null, laneRows = [];
  /** The empty sections lane can hold the region bars. */
  G.lanesInLane = () => { try { const g = T.ui && T.ui.tlGeom && T.ui.tlGeom(); return !!(g && g.laneH && !g.sections && G.list.length && T.player && T.player.ev); } catch (_) { return false; } };
  function ensureLanes() {
    if (!lanesEl) {
      lanesEl = document.createElement("div"); lanesEl.className = "cr-lanes"; lanesEl.id = "crLanes"; lanesEl.hidden = true;
      lanesEl.setAttribute("role", "group"); lanesEl.setAttribute("aria-label", "Marks on the timeline: drag the ends of a bar to change when that mark is on");
      lanesCv = document.createElement("canvas"); lanesCv.id = "crLanesCanvas";
      lanesEl.appendChild(lanesCv);
      wireLanes();
    }
    const tl = $("timeline"), scrub = document.querySelector(".tp-scrub"), inLane = G.lanesInLane();
    const want = inLane ? tl : scrub && scrub.parentNode;
    if (want && lanesEl.parentNode !== want) { if (inLane) want.appendChild(lanesEl); else want.insertBefore(lanesEl, scrub.nextSibling); }
    lanesEl.classList.toggle("in-lane", !!inLane);
    return want ? lanesEl : null;
  }
  /** Seen / out-of-sight stretches of a tracked region's path: [[t0, t1, seen], …] (flat keys t, x, y, w, h; w = 0 is "lost from here"). */
  function pathSpans(r, d) {
    const p = r.path; if (!p || p.length < 5) return null;
    const out = []; let t0 = p[0], seen = p[3] > 0;
    for (let i = 5; i < p.length; i += 5) { const sn = p[i + 3] > 0; if (sn !== seen) { out.push([t0, p[i], seen]); t0 = p[i]; seen = sn; } }
    out.push([t0, seen ? Math.min(d, p[p.length - 5] + 0.15) : d, seen]);
    return out;
  }
  const laneList = () => G.list.slice(0, 40);
  /** ho-rows: the timeline rows. One per object (its cameras side by side along the row; a gap is where it wasn't marked on any
   *  camera); a second line for an object only where two of its cameras overlap for more than 0.3 s. → [{ obj, marks: [r…] }] */
  function laneLines() {
    const list = laneList(), ids = new Set(list.map((r) => r.id)), d = dur() || 0, lines = [];
    for (const o of G.objects()) {
      const ms = o.marks.filter((r) => ids.has(r.id)).sort((a, b) => (a.start || 0) - (b.start || 0)), subs = [];
      for (const r of ms) {
        const a = r.start || 0, z = r.end == null ? d : r.end;
        let sub = subs.find((q) => q.end <= a + 0.3);
        if (!sub) { sub = { obj: o, marks: [], end: -Infinity }; subs.push(sub); }
        sub.marks.push(r); sub.end = Math.max(sub.end, z);
      }
      lines.push(...subs);
    }
    return lines;
  }
  const CAM_SHORT = { front: "F", right_pillar: "RP", right_repeater: "RR", back: "B", left_repeater: "LR", left_pillar: "LP" };
  function laneGeom() {
    const U = T.ui; if (!U || !U.tlGeom || !lanesCv) return null;
    const g = U.tlGeom(), host = lanesCv.getBoundingClientRect();
    return { left: g.left - host.left, w: g.w, X: (t) => g.left - host.left + ((t - g.v0) / g.span) * g.w, T: (x) => g.v0 + ((x - (g.left - host.left)) / g.w) * g.span, g };
  }
  function drawLanes() {
    const el = ensureLanes(); if (!el) return;
    const ev = T.player && T.player.ev, list = laneList(), show = !!ev && list.length > 0 && !document.body.classList.contains("mb-slim");
    if (el.hidden === show) el.hidden = !show;
    if (!show) { if (T.ui && T.ui.drawTimeline && el._was) { el._was = false; } return; }
    const lines = laneLines(), inLane = el.classList.contains("in-lane"), n = lines.length, tg = T.ui.tlGeom();
    let H, rows = [];
    if (inLane) {   // inside the empty sections lane: bars share its height
      const top = tg.laneTop, lh = tg.laneH, bh = Math.max(3, Math.min(10, (lh - 4) / n - 2)), gap = Math.max(1, Math.min(3, (lh - n * bh) / (n + 1)));
      el.style.top = top + "px"; el.style.height = lh + "px"; H = lh;
      for (let i = 0; i < n; i++) rows.push({ y: gap + i * (bh + gap), h: bh });
    } else {
      const bh = 7, gap = 2; H = n * (bh + gap) + gap; el.style.top = ""; el.style.height = Math.min(H, 5 * (bh + gap) + gap) + "px";
      for (let i = 0; i < n; i++) rows.push({ y: gap + i * (bh + gap), h: bh });
    }
    laneRows = [];   // one per mark: its line's place
    lines.forEach((ln, i) => { for (const r of ln.marks) laneRows.push({ r, y: rows[i].y, h: rows[i].h, line: i, obj: ln.obj }); });
    const W = el.clientWidth, dpr = Math.min(2, window.devicePixelRatio || 1);
    if (!W) return;
    lanesCv.style.height = H + "px"; lanesCv.style.width = W + "px";
    if (lanesCv.width !== Math.round(W * dpr) || lanesCv.height !== Math.round(H * dpr)) { lanesCv.width = Math.round(W * dpr); lanesCv.height = Math.round(H * dpr); }
    const ctx = lanesCv.getContext("2d"); ctx.setTransform(dpr, 0, 0, dpr, 0, 0); ctx.clearRect(0, 0, W, H);
    const g = laneGeom(); if (!g) return;
    const d = dur() || 0, X = (t) => Math.max(g.left - 2, Math.min(g.left + g.w + 2, g.X(t)));
    if (!inLane) for (const q of rows) { ctx.fillStyle = "rgba(255,255,255,0.05)"; T.draw.rr(ctx, g.left, q.y, g.w, q.h, q.h / 2); ctx.fill(); }
    laneRows.forEach(({ r, y, h: LH, obj }) => {
      const col = G.color(r), rad = LH / 2;
      const live = laneDrag && laneDrag.id === r.id ? laneDrag : null;
      const a = live ? live.a : r.start == null ? 0 : r.start, z = live ? live.z : r.end == null ? d : r.end;
      const x0 = X(a), x1 = Math.max(x0 + 4, X(z));
      ctx.globalAlpha = r.on ? 1 : 0.35;
      const spans = isTracked(r) ? pathSpans(r, d) : null, inf = S.patches && S.patches[r.id], pass = inf && inf.pass && !inf.pass.done && inf.passTok ? inf.pass : null;
      if (spans) {   // the range faint, the stretches where the object is followed solid
        ctx.fillStyle = col + "40"; T.draw.rr(ctx, x0, y, x1 - x0, LH, rad); ctx.fill();
        ctx.save(); T.draw.rr(ctx, x0, y, x1 - x0, LH, rad); ctx.clip(); ctx.fillStyle = col;
        const upTo = pass ? pass.t : Infinity;
        for (const [s0, s1, seen] of spans) if (seen) { const sa = X(Math.max(a, s0)), sb = X(Math.min(z, s1, upTo)); if (sb > sa) ctx.fillRect(sa, y, Math.max(1.5, sb - sa), LH); }
        if (pass) {   // still being followed: stripes from where the pass is
          const px = X(pass.t); ctx.fillStyle = "rgba(255,255,255,0.18)";
          for (let x = px - (Date.now() / 40) % 8; x < x1; x += 8) ctx.fillRect(x, y, 3, LH);
          ctx.fillStyle = "#fff"; ctx.fillRect(px - 1, y, 2, LH);
        }
        ctx.restore();
      } else { ctx.fillStyle = col + (r.mode === "mark" ? "c0" : "e0"); T.draw.rr(ctx, x0, y, x1 - x0, LH, rad); ctx.fill(); }
      if (r.id === S.laneSel || r.id === S.sel || live) { ctx.strokeStyle = "#fff"; ctx.lineWidth = 1.2; T.draw.rr(ctx, x0 + 0.6, y + 0.6, x1 - x0 - 1.2, LH - 1.2, rad); ctx.stroke(); }
      if (LH >= 5) { ctx.fillStyle = "rgba(255,255,255,0.92)"; ctx.fillRect(x0 + 2, y + 1.5, 2, LH - 3); ctx.fillRect(x1 - 4, y + 1.5, 2, LH - 3); }   // the trim handles
      if (obj.marks.length > 1 && LH >= 7 && x1 - x0 >= 26) {   // an object on several cameras: each stretch says which camera
        ctx.save(); ctx.font = "700 " + Math.min(10, LH - 1) + "px system-ui, sans-serif"; ctx.textBaseline = "middle"; ctx.fillStyle = "rgba(0,0,0,0.75)";
        ctx.fillText(CAM_SHORT[r.cam] || "", x0 + 7, y + LH / 2 + 0.5); ctx.restore();
      }
      ctx.globalAlpha = 1;
      for (const h of HO.queue) if (h.from === r.id && (h.state === "ask" || h.state === "search")) {   // a hand-off question waiting (purple)
        const hx = X(h.at), cy = y + LH / 2, s2 = Math.max(4, LH / 2 + 1.5);
        ctx.fillStyle = h.state === "ask" ? "#c39bff" : "rgba(195,155,255,0.45)"; ctx.beginPath(); ctx.moveTo(hx, cy - s2); ctx.lineTo(hx + s2, cy); ctx.lineTo(hx, cy + s2); ctx.lineTo(hx - s2, cy); ctx.closePath(); ctx.fill();
      }
    });
    const px = g.X(nowT());   // the playhead
    if (!inLane && px >= g.left && px <= g.left + g.w) { ctx.fillStyle = "rgba(255,255,255,0.85)"; ctx.fillRect(Math.round(px) - 0.5, 0, 1, H); }
    if (list.some((r) => { const inf = S.patches && S.patches[r.id]; return inf && inf.pass && !inf.pass.done && inf.passTok; }) && !lanesEl._anim) { lanesEl._anim = setTimeout(() => { lanesEl._anim = 0; drawLanes(); }, 120); }
  }
  G.drawLanes = drawLanes;
  /** Which region / end is under the pointer (client coords); a hand-off marker too. */
  function laneHit(e) {
    const g = laneGeom(); if (!g) return null;
    const rc = lanesCv.getBoundingClientRect(), x = e.clientX - rc.left, y = e.clientY - rc.top, list = laneList();
    const d = dur() || 0, on = laneRows.filter((q) => y >= q.y - 2 && y <= q.y + q.h + 2); if (!on.length) return null;
    const span = (q) => { const a = q.r.start == null ? 0 : q.r.start, z = q.r.end == null ? d : q.r.end; return [g.X(a), g.X(z)]; };
    // the bar the pointer is on (or whose end it is nearest), on that row
    let hit = null, hd = Infinity;
    for (const q of on) { const [a, b] = span(q), dd = x >= a && x <= b ? 0 : Math.min(Math.abs(x - a), Math.abs(x - b)); if (dd < hd || (dd === hd && dd === 0 && Math.min(Math.abs(x - a), Math.abs(x - b)) < 6)) { hd = dd; hit = q; } }
    const r = hit && hit.r; if (!r) return null;
    const [x0, x1] = span(hit);
    const ho = HO.queue.find((h) => h.from === r.id && h.state === "ask" && Math.abs(g.X(h.at) - x) <= 7);
    if (ho) return { r, end: "ho", ho, g };
    const end = Math.abs(x - x0) <= GRAB && Math.abs(x - x0) <= Math.abs(x - x1) ? "a" : Math.abs(x - x1) <= GRAB ? "z" : x > x0 && x < x1 ? "mid" : "out";
    return { r, end, t: Math.max(0, Math.min(d, g.T(x))), g };
  }
  function wireLanes() {
    lanesCv.addEventListener("pointermove", (e) => {
      if (laneDrag) return;
      const h = laneHit(e);
      lanesCv.style.cursor = h && (h.end === "a" || h.end === "z") ? "ew-resize" : h && (h.end === "mid" || h.end === "ho") ? "pointer" : "";
      lanesCv.title = !h ? "" : h.end === "ho" ? "Hand-off: the object may be in the " + camName(h.ho.to) + " camera here. Click to check." : (objOf(h.r) ? "Object #" + objOf(h.r).n + " · " : "") + camName(h.r.cam) + " · " + (MODE_NAME[h.r.mode] || "Blur") + (isTracked(h.r) ? " · tracking" : "") + " · " + (h.r.start == null && h.r.end == null ? "whole clip" : fmt(h.r.start || 0) + " to " + fmt(h.r.end == null ? dur() : h.r.end)) + ". Drag the ends to trim.";
    });
    lanesCv.addEventListener("pointerdown", (e) => {
      if (e.pointerType === "mouse" && e.button !== 0) return;
      const h = laneHit(e); if (!h || h.end === "out") return;   // (anywhere else: the timeline scrubs as usual)
      e.preventDefault(); e.stopPropagation();
      S.laneSel = h.r.id;
      if (h.end === "ho") { if (T.player.playing) T.player.pause(); T.player.seek(h.ho.at); setTimeout(() => handoffTick(h.ho.at), 350); return; }
      if (h.end === "a" || h.end === "z") {
        const d = dur() || 0;
        laneDrag = { id: h.r.id, end: h.end, a: h.r.start == null ? 0 : h.r.start, z: h.r.end == null ? d : h.r.end, pid: e.pointerId };
        try { lanesCv.setPointerCapture(e.pointerId); } catch (_) {}
      } else if (h.end === "mid") { if (T.player && T.player.seek) T.player.seek(h.t); UI.sync(); }
      drawLanes();
    });
    const move = (e) => {
      if (!laneDrag || e.pointerId !== laneDrag.pid) return;
      e.stopPropagation();
      const g = laneGeom(); if (!g) return;
      const rc = lanesCv.getBoundingClientRect(), d = dur() || 0, t = Math.max(0, Math.min(d, g.T(e.clientX - rc.left)));
      if (laneDrag.end === "a") laneDrag.a = Math.min(t, laneDrag.z - 0.2); else laneDrag.z = Math.max(t, laneDrag.a + 0.2);
      if (T.player && T.player.seek) T.player.seek(laneDrag.end === "a" ? laneDrag.a : laneDrag.z);   // see the frame where it starts / ends
      drawLanes();
    };
    const up = (e) => {
      if (!laneDrag || e.pointerId !== laneDrag.pid) return;
      e.stopPropagation();
      const L = laneDrag; laneDrag = null;
      G.setTimes(L.id, L.a, L.z);
      const r = G.list.find((x) => x.id === L.id);
      msg(r && r.start == null && r.end == null ? "Mark on for the whole clip." : "Mark on from " + fmt(L.a) + " to " + fmt(L.z) + ".");
      drawLanes();
    };
    lanesCv.addEventListener("pointermove", move); lanesCv.addEventListener("pointerup", up); lanesCv.addEventListener("pointercancel", up);
    for (const ev of ["click", "dblclick"]) lanesCv.addEventListener(ev, (e) => { if (laneHit(e)) e.stopPropagation(); });
  }
  /** Put the section where the Redact controls are: inside the floating search panel when it exists, else under the classic Redact bar. */
  UI.place = () => {
    let sec = $("crSec"), fresh = false;
    const panel = $("usPanel");
    if (!sec) { sec = build(); fresh = true; }
    const acts = sec.querySelector("#crActions") || $("crActions");
    if (panel && T.searchUI && T.searchUI.ok) {
      // the Redact tab: Draw region / Save / Cancel on top, then the Custom regions form (always open), then the automatic controls
      let row = $("usDrawRow");
      if (!row) { row = document.createElement("div"); row.id = "usDrawRow"; row.className = "us-drawrow us-t-redact"; }
      const head = $("usHead");
      if (row.parentNode !== panel) panel.insertBefore(row, head ? head.nextSibling : panel.firstChild);
      if (sec.parentNode !== panel) panel.insertBefore(sec, row.nextSibling);
      if (acts && acts.parentNode !== row) row.appendChild(acts);
      sec.classList.add("us-t-redact");
    } else {
      const st = $("redactStatus");
      if (st && sec.parentNode !== st.parentNode) st.parentNode.insertBefore(sec, st.nextSibling);
      sec.classList.remove("us-t-redact");
      if (acts && acts.parentNode !== sec) { const msgEl = $("crMsg"); sec.insertBefore(acts, msgEl); }
    }
    if (fresh) bind();
    return sec;
  };
  UI.init = () => {
    try {
      UI.place();
      if (T.on) {
        T.on("player-open", () => {   // another event: its own regions; the passes and hand-off questions of the last one stop
          for (const id of Object.keys(S.patches)) { const inf = S.patches[id]; inf.passTok = null; closeReader(inf); }
          S.patches = {}; S.trackIds = []; HO.queue.length = 0; handoffEnd(); if (S.track) { S.track = false; syncTrackPill(); }
          resetForm(); removeOverlays(); G.load(); UI.sync();
        });
        T.on("layout", () => { if (R && R.paintSoon && G.any()) R.paintSoon(); kick(); if (HO.active && HO.active.cand) setTimeout(placeHoBox, 50); });   // only with regions: with none the viewer paints exactly as before
      }
      window.addEventListener("resize", () => { if (R && R.paintSoon && G.any()) R.paintSoon(); kick(); });
      window.addEventListener("keydown", (e) => { if (e.key === "Escape" && (S.drawing || S.pick || S.draft || S.editId || S.move) && !(e.target.matches && e.target.matches("input, textarea, select"))) { UI.cancel(); } });
      // ui-glass-7: Cmd/Ctrl+Z undo, Shift+Cmd/Ctrl+Z (or Ctrl+Y) redo; in Move the arrow keys nudge the selected region and Delete removes it
      window.addEventListener("keydown", (e) => {
        const tg = e.target; if (tg && tg.matches && (tg.matches("input, textarea, select, #crBarGrip") || tg.isContentEditable)) return;
        const k = (e.key || "").toLowerCase(), mod = e.metaKey || e.ctrlKey;
        if (mod && !e.altKey && (k === "z" || (k === "y" && e.ctrlKey && !e.metaKey))) {
          const redo = k === "y" || e.shiftKey;
          if (redo ? !UI.canRedo() : !UI.canUndo()) return;
          e.preventDefault(); e.stopImmediatePropagation(); redo ? UI.redo() : UI.undo(); return;
        }
        if (!S.move || !S.sel || mod || e.altKey) return;
        const st = e.shiftKey ? 0.02 : 0.004, d = { arrowleft: [-st, 0], arrowright: [st, 0], arrowup: [0, -st], arrowdown: [0, st] }[k];
        if (d) { e.preventDefault(); e.stopImmediatePropagation(); const f = G.screenFit(S.cam); UI.nudge(f && f.mirrored ? -d[0] : d[0], d[1]); }
        else if (k === "delete" || k === "backspace") { e.preventDefault(); e.stopImmediatePropagation(); G.remove(S.sel); msg("Mark deleted. " + (navigator.platform && /Mac/.test(navigator.platform) ? "⌘Z" : "Ctrl+Z") + " brings it back."); }
      }, true);
      G.load(); UI.sync();
      // the lanes follow the timeline (zoom, pan, resize) and the playhead
      if (T.ui && T.ui.drawTimeline && !T.ui.drawTimeline._cr) { const dt0 = T.ui.drawTimeline; T.ui.drawTimeline = function () { const v = dt0.apply(this, arguments); try { drawLanes(); } catch (_) {} return v; }; T.ui.drawTimeline._cr = true; }
      if (T.on) { T.on("time", () => { try { drawLanes(); } catch (_) {} }); T.on("regions", () => { try { drawLanes(); } catch (_) {} }); }
      window.addEventListener("resize", () => { try { drawLanes(); } catch (_) {} });
      G.ready = true;
    } catch (err) { G.error = String((err && err.message) || err); console.warn("[custom-redact] UI failed; regions still burn in:", err); }
  };
})();
