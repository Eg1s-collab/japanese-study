/**
 * Daily Words — a curated mini-set of N words for the day.
 *
 * Composition: first up to 30% from words one Flash Card pass away from a
 * higher mastery tier (FlashcardsMastery.upgradeOnPass — e.g. their 3rd
 * study day makes them Rare), then up to 30% faded words (Magic+ but not
 * reviewed for FADE_DAYS — oldest gap first), then up to 80% from words
 * that are currently "still unknown" (most recently swiped "ยังไม่ได้"
 * without a follow-up pass), the rest from any other studied word (in seenIds, completedIds
 * or with a mastery record). These review picks must have been studied at
 * least once in Flash Cards, Learn or ฟังเขียน.
 *
 * Optionally (newEnabled) up to `newCount` never-studied words from the
 * selected decks are added after the review words. They have their own
 * quota, never taking slots from goalCount, and carry `isNew: true`.
 *
 * Each item moves through states as the user progresses:
 *   pending     → ยังไม่ได้ทำการ์ดวันนี้
 *   cardsKnown  → กด "ผ่าน" ในรอบ Flash Card วันนี้
 *   cardsUnknown→ กด "ยังไม่ได้" ในรอบ Flash Card วันนี้ — เข้าไปทำ Learn ต่อ
 *   learnDone   → ตอบ Learn ถูก ต่อมาในวันนี้
 *
 * Pool is rebuilt automatically when the Thailand date changes. A
 * "regenerate" call also rebuilds in-place, e.g. when the user changes
 * the daily count or finishes the current pool early.
 *
 * Shape:
 *   {
 *     goalCount: 100,
 *     date: "YYYY-MM-DD",
 *     items: [{ deckId, wordId, state, isNew? }],
 *     deckIds: [deckId, ...],   // [] = ทุกชุดคำ; else เฉพาะ ids ที่ระบุ
 *     newEnabled: false,        // เพิ่มคำที่ยังไม่เคยเรียนด้วยไหม
 *     newCount: 10,             // จำนวนคำใหม่ต่อวัน (แยกจาก goalCount)
 *     updatedAt
 *   }
 */
window.FlashcardsDaily = (function () {
  const KEY = "jp_flashcards_daily_v1";
  const DEFAULT_COUNT = 100;
  const MIN_COUNT = 10;
  const MAX_COUNT = 500;
  const DEFAULT_NEW = 10;
  const MIN_NEW = 1;
  const MAX_NEW = 200;
  const UNKNOWN_RATIO = 0.8;
  const NEAR_RATIO = 0.3;
  const FADED_RATIO = 0.3;

  function thailandDate() {
    if (window.FlashcardsStreak) return window.FlashcardsStreak.thailandDate();
    try {
      return new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Bangkok" });
    } catch (e) {
      const now = new Date();
      const th = new Date(now.getTime() + now.getTimezoneOffset() * 60000 + 7 * 3600 * 1000);
      return th.toISOString().slice(0, 10);
    }
  }
  function clampCount(n) {
    const v = Math.floor(Number(n));
    if (!Number.isFinite(v)) return DEFAULT_COUNT;
    return Math.min(MAX_COUNT, Math.max(MIN_COUNT, v));
  }
  function clampNew(n) {
    const v = Math.floor(Number(n));
    if (!Number.isFinite(v) || v < MIN_NEW) return DEFAULT_NEW;
    return Math.min(MAX_NEW, v);
  }
  function cleanDeckIds(arr) {
    if (!Array.isArray(arr)) return [];
    const out = [];
    const seen = new Set();
    for (const id of arr) {
      if (typeof id !== "string" || !id) continue;
      if (seen.has(id)) continue;
      seen.add(id);
      out.push(id);
    }
    return out;
  }
  function emptyState() {
    return { goalCount: DEFAULT_COUNT, date: "", items: [], deckIds: [], newEnabled: false, newCount: DEFAULT_NEW, settingsAt: 0, poolAt: 0, updatedAt: 0 };
  }
  // Settings (goalCount, deckIds, newEnabled, newCount) and the daily pool (date + items) carry
  // independent timestamps so they can be cloud-merged separately. Legacy
  // docs only had `updatedAt` — backfill both clocks from it so an old
  // settings change isn't silently lost on the first field-level merge.
  function normalize(raw) {
    if (!raw || typeof raw !== "object") return emptyState();
    const updatedAt = raw.updatedAt || 0;
    return {
      goalCount: clampCount(raw.goalCount),
      date: raw.date || "",
      items: Array.isArray(raw.items) ? raw.items : [],
      deckIds: cleanDeckIds(raw.deckIds),
      newEnabled: raw.newEnabled === true,
      newCount: clampNew(raw.newCount),
      settingsAt: raw.settingsAt || updatedAt,
      poolAt: raw.poolAt || updatedAt,
      updatedAt
    };
  }
  function load() {
    try {
      return normalize(JSON.parse(localStorage.getItem(KEY)));
    } catch (e) { return emptyState(); }
  }
  // `touch` selects which clock(s) to bump: "settings", "pool", or "both".
  function save(state, touch, opts) {
    const now = Date.now();
    if (touch === "settings" || touch === "both") state.settingsAt = now;
    if (touch === "pool" || touch === "both") state.poolAt = now;
    state.updatedAt = now;
    localStorage.setItem(KEY, JSON.stringify(state));
    if (!opts || !opts.skipCloud) {
      if (window.CloudSync) window.CloudSync.notifyChange();
    }
    notify();
  }

  /* ---------- subscribers ---------- */
  const listeners = new Set();
  function subscribe(fn) {
    if (typeof fn !== "function") return () => {};
    listeners.add(fn);
    return () => listeners.delete(fn);
  }
  function notify() {
    listeners.forEach((fn) => { try { fn(); } catch (e) { /* ignore */ } });
  }

  function shuffle(arr) {
    const a = arr.slice();
    for (let i = a.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [a[i], a[j]] = [a[j], a[i]];
    }
    return a;
  }

  // Every "has this word ever been studied" check goes through here.
  function studiedChecker(d, recs) {
    const p = d.progress || {};
    const ids = new Set([].concat(
      (p.cards && p.cards.seenIds) || [],
      (p.cards && p.cards.stillUnknownIds) || [],
      (p.learn && p.learn.completedIds) || []
    ));
    return (wordId) => ids.has(wordId) || !!recs[wordId];
  }

  // Pull all words across all decks and bucket by candidate status.
  // near:    one Flash Card pass today raises its mastery tier
  // faded:   Magic+ but not reviewed for FADE_DAYS ({ ref, days })
  // unknown: currently in stillUnknownIds (sticky tag, see storage)
  // passed:  studied at least once (seenIds, completedIds or a mastery
  //          record) and NOT currently in stillUnknownIds.
  // A near word is also left in its unknown/passed bucket; buildPool
  // dedupes.
  // If `allowDeckIds` is a non-empty Set, only decks whose id is in it
  // contribute candidates.
  function gatherCandidates(allowDeckIds) {
    const FS = window.FlashcardsStorage;
    if (!FS) return { near: [], faded: [], unknown: [], passed: [] };
    const M = window.FlashcardsMastery;
    const data = FS.load();
    const filter = (allowDeckIds && allowDeckIds.size) ? allowDeckIds : null;
    const near = [];
    const faded = [];
    const unknown = [];
    const passed = [];
    for (const d of (data.decks || [])) {
      if (filter && !filter.has(d.id)) continue;
      const stillU = new Set(d.progress && d.progress.cards ? (d.progress.cards.stillUnknownIds || []) : []);
      const recs = M ? M.deckRecords(d.id) : {};
      const isStudied = studiedChecker(d, recs);
      for (const w of (d.words || [])) {
        const mastered = !!recs[w.id];
        if (!isStudied(w.id)) continue;
        const ref = { deckId: d.id, wordId: w.id };
        if (mastered && M.upgradeOnPass(d.id, w, recs) > 0) near.push(ref);
        const fd = mastered ? M.fadedDays(recs[w.id]) : 0;
        if (fd) faded.push({ ref, days: fd });
        if (stillU.has(w.id)) unknown.push(ref);
        else passed.push(ref);
      }
    }
    return { near, faded, unknown, passed };
  }

  function buildPool(goalCount, deckIds) {
    const allow = new Set(cleanDeckIds(deckIds));
    const { near, faded, unknown, passed } = gatherCandidates(allow);
    const target = clampCount(goalCount);
    const taken = new Set();
    const key = (ref) => ref.deckId + "::" + ref.wordId;
    function take(list, max, keepOrder) {
      const out = [];
      for (const ref of (keepOrder ? list : shuffle(list))) {
        if (out.length >= max) break;
        if (taken.has(key(ref))) continue;
        taken.add(key(ref));
        out.push(ref);
      }
      return out;
    }
    const pickedNear = take(near, Math.floor(target * NEAR_RATIO));
    // Longest-forgotten first.
    const fadedRefs = faded.sort((a, b) => b.days - a.days).map((f) => f.ref);
    const pickedFaded = take(fadedRefs, Math.floor(target * FADED_RATIO), true);
    const picked = pickedNear.length + pickedFaded.length;
    const pickedUnknown = take(unknown, Math.min(Math.floor(target * UNKNOWN_RATIO), target - picked));
    const pickedPassed = take(passed, target - picked - pickedUnknown.length);
    // Mix them so the user doesn't see all unknowns in a block first.
    const merged = shuffle(pickedNear.concat(pickedFaded, pickedUnknown, pickedPassed));
    return merged.map((ref) => ({ deckId: ref.deckId, wordId: ref.wordId, state: "pending" }));
  }

  // Never-studied words per allowed deck, in deck order: [[ref, ...], ...]
  function gatherNew(deckIds) {
    const FS = window.FlashcardsStorage;
    if (!FS) return [];
    const M = window.FlashcardsMastery;
    const allow = new Set(cleanDeckIds(deckIds));
    const lists = [];
    for (const d of (FS.load().decks || [])) {
      if (allow.size && !allow.has(d.id)) continue;
      const isStudied = studiedChecker(d, M ? M.deckRecords(d.id) : {});
      const list = (d.words || [])
        .filter((w) => !isStudied(w.id))
        .map((w) => ({ deckId: d.id, wordId: w.id }));
      if (list.length) lists.push(list);
    }
    return lists;
  }

  // Returns `items` with its new-word part matching the current settings.
  // Review items and new words already answered today are kept (the latter
  // count toward the quota); only untouched new words are replaced. Decks
  // take turns so every selected deck contributes, each in its own order.
  function withNewWords(items, s) {
    const out = items.filter((it) => !it.isNew || it.state !== "pending");
    if (!s.newEnabled) return out;
    const key = (ref) => ref.deckId + "::" + ref.wordId;
    const taken = new Set(out.map(key));
    let need = clampNew(s.newCount) - out.filter((it) => it.isNew).length;
    const lists = shuffle(gatherNew(s.deckIds));
    for (let i = 0; need > 0 && lists.some((l) => i < l.length); i++) {
      for (const list of lists) {
        if (need <= 0) break;
        const ref = list[i];
        if (!ref || taken.has(key(ref))) continue;
        out.push({ deckId: ref.deckId, wordId: ref.wordId, state: "pending", isNew: true });
        need--;
      }
    }
    return out;
  }
  function buildItems(s) {
    return withNewWords(buildPool(s.goalCount, s.deckIds), s);
  }

  function ensureToday(opts) {
    const today = thailandDate();
    const s = load();
    if (s.date === today && s.items.length && !(opts && opts.force)) return s;
    const items = buildItems(s);
    // Still nothing to show: don't save, or save → notify → redraw → here
    // would loop.
    if (s.date === today && !s.items.length && !items.length) return s;
    s.date = today;
    s.items = items;
    save(s, "pool", opts);
    return s;
  }

  /* ---------- reads ---------- */
  function getGoalCount() { return clampCount(load().goalCount); }
  function getDeckIds() { return cleanDeckIds(load().deckIds); }
  function getNewSettings() {
    const s = load();
    return { enabled: s.newEnabled, count: s.newCount };
  }
  // Never-studied words left in the selected decks.
  function countNewAvailable() {
    return gatherNew(load().deckIds).reduce((n, l) => n + l.length, 0);
  }
  function getState(opts) { return ensureToday(opts); }
  function getItems() { return ensureToday().items.slice(); }
  function counts() {
    const s = ensureToday();
    let pending = 0, cardsKnown = 0, cardsUnknown = 0, learnDone = 0, newTotal = 0;
    for (const it of s.items) {
      if (it.isNew) newTotal++;
      if (it.state === "cardsKnown") cardsKnown++;
      else if (it.state === "cardsUnknown") cardsUnknown++;
      else if (it.state === "learnDone") learnDone++;
      else pending++;
    }
    return {
      total: s.items.length,
      newTotal,
      reviewTotal: s.items.length - newTotal,
      pending, cardsKnown, cardsUnknown, learnDone,
      cardsRemaining: pending,                           // not yet touched in flash-card phase
      learnRemaining: cardsUnknown,                      // unknowns waiting on learn phase
      cardsDone: s.items.length - pending,
      allDone: pending === 0 && cardsUnknown === 0
    };
  }

  /* ---------- writes ---------- */
  function setGoalCount(n) {
    const s = load();
    s.goalCount = clampCount(n);
    // Regenerate today's pool to the new size (best UX = honor latest goal).
    s.date = thailandDate();
    s.items = buildItems(s);
    save(s, "both");
    return s.goalCount;
  }
  function setDeckIds(ids) {
    const s = load();
    s.deckIds = cleanDeckIds(ids);
    // Selection drives which words can appear — regenerate today's pool
    // so the user sees the new filter take effect immediately.
    s.date = thailandDate();
    s.items = buildItems(s);
    save(s, "both");
    return s.deckIds.slice();
  }
  // Changing the new-word settings only touches the new-word part of today's
  // pool, so review progress survives.
  function setNewSettings(patch) {
    const s = load();
    if (patch && "enabled" in patch) s.newEnabled = !!patch.enabled;
    if (patch && "count" in patch) s.newCount = clampNew(patch.count);
    const today = thailandDate();
    s.items = s.date === today && s.items.length ? withNewWords(s.items, s) : buildItems(s);
    s.date = today;
    save(s, "both");
    return { enabled: s.newEnabled, count: s.newCount };
  }
  function regenerate() {
    const s = ensureToday({ force: true });
    return s;
  }
  // Note: doesn't call ensureToday — a mid-session midnight crossing
  // shouldn't wipe the active pool. Home panel reads (via counts /
  // getState) handle the date-based rebuild on next visit.
  function setItemState(deckId, wordId, nextState) {
    const s = load();
    const it = (s.items || []).find((x) => x.deckId === deckId && x.wordId === wordId);
    if (!it) return;
    if (it.state === nextState) return;
    it.state = nextState;
    save(s, "pool");
  }

  /* ---------- cloud hooks ---------- */
  function getForCloud() { return load(); }
  function setFromCloud(state) {
    if (!state || typeof state !== "object") return;
    localStorage.setItem(KEY, JSON.stringify(normalize(state)));
    notify();
  }
  // Field-level last-write-wins: settings (goalCount, deckIds, new-word
  // options) and the
  // daily pool (date + items) are merged on their own clocks. This keeps a
  // count/deck-set change on one device from being clobbered by unrelated
  // progress writes — or by another device's nightly pool rebuild.
  function mergeForCloud(localState, cloudState) {
    const a = normalize(localState);
    const b = normalize(cloudState);
    const settings = (b.settingsAt || 0) > (a.settingsAt || 0) ? b : a;
    const pool = (b.poolAt || 0) > (a.poolAt || 0) ? b : a;
    return {
      goalCount: settings.goalCount,
      deckIds: settings.deckIds,
      newEnabled: settings.newEnabled,
      newCount: settings.newCount,
      date: pool.date,
      items: pool.items,
      settingsAt: Math.max(a.settingsAt || 0, b.settingsAt || 0),
      poolAt: Math.max(a.poolAt || 0, b.poolAt || 0),
      updatedAt: Math.max(a.updatedAt || 0, b.updatedAt || 0)
    };
  }

  return {
    DEFAULT_COUNT, MIN_COUNT, MAX_COUNT, MIN_NEW, MAX_NEW, UNKNOWN_RATIO,
    getGoalCount, setGoalCount,
    getDeckIds, setDeckIds,
    getNewSettings, setNewSettings, countNewAvailable,
    getState, getItems, counts,
    regenerate, setItemState,
    subscribe,
    getForCloud, setFromCloud, mergeForCloud
  };
})();
