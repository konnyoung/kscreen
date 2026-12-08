// Motion: Discord-mobile-like animations on top of the app, without touching its logic.
// - Exits: when a modal / the settings window gets `.hidden`, it is kept on screen (inline
//   display + .m-leave) until its CSS exit animation ends. Reopening meanwhile cancels it.
// - Chat panel: closing keeps it drawn for its slide-out (body.m-chat-leave).
// - Tiles: new cards pop in (staggered); any layout change (joins, chat opening, spotlight
//   resize) makes the cards glide to their new place; clicking a card merges it into the
//   focused one, and back.
// - Chat: like iMessage, the conversation slides up by the new message's height.
// - Press: buttons and cards shrink while pressed and spring back on release.
// Styles in motion.css; prefers-reduced-motion turns all of it off.
import './motion.css';

const reduced = matchMedia('(prefers-reduced-motion: reduce)');
const SPRING = getComputedStyle(document.documentElement).getPropertyValue('--m-spring').trim() || 'cubic-bezier(0.34, 1.36, 0.64, 1)';
const SMOOTH = getComputedStyle(document.documentElement).getPropertyValue('--m-smooth').trim() || 'cubic-bezier(0.16, 1, 0.3, 1)';

// ---- exits --------------------------------------------------------------------------------------

const LEAVING = [
  { sel: '.modal-backdrop', ms: 240 },
  { sel: '.set-backdrop', ms: 260 },
  { sel: '.chat-lightbox', ms: 340 },
];
const leaveTimers = new WeakMap();

function leaveRule(el) {
  return LEAVING.find(r => el.matches(r.sel));
}

function startLeave(el, rule) {
  const display = el.dataset.mDisplay;
  if (!display || display === 'none' || reduced.matches) return;
  el.style.setProperty('display', display, 'important');
  el.classList.add('m-leave');
  el.inert = true;
  clearTimeout(leaveTimers.get(el));
  leaveTimers.set(el, setTimeout(() => endLeave(el), rule.ms));
}

function endLeave(el) {
  clearTimeout(leaveTimers.get(el));
  leaveTimers.delete(el);
  if (!el.classList.contains('m-leave')) return;
  el.classList.remove('m-leave');
  el.style.removeProperty('display');
  el.inert = false;
}

function onClassChange(el, oldValue) {
  const wasHidden = /(^|\s)hidden(\s|$)/.test(oldValue || '');
  const isHidden = el.classList.contains('hidden');
  if (wasHidden === isHidden) return;
  const rule = leaveRule(el);
  if (!rule) return;
  if (!isHidden) {
    endLeave(el); // reopened while closing
    el.dataset.mDisplay = getComputedStyle(el).display;
    if (el.matches('.chat-lightbox')) openImage(el);
    if (el.matches('.set-backdrop')) openSettingsAtList(el);
  } else {
    startLeave(el, rule);
    if (el.matches('.chat-lightbox') && el.classList.contains('m-leave')) closeImage(el);
  }
}

// Settings on a phone: settings.js goes back to the list as it opens. Reopened right after
// closing from a section, that page -> list slide ran together with the window sliding in (two
// motions at once). The list just appears; the inner slide is only for moving inside.
function openSettingsAtList(root) {
  const shell = root.querySelector('.set-shell');
  if (!shell) return;
  shell.classList.add('m-instant');
  requestAnimationFrame(() => requestAnimationFrame(() => shell.classList.remove('m-instant')));
}

// ---- chat panel ---------------------------------------------------------------------------------

let chatLeaveTimer = 0;
function onBodyClass(oldValue) {
  const was = /(^|\s)chat-open(\s|$)/.test(oldValue || '');
  const is = document.body.classList.contains('chat-open');
  if (was === is) return;
  clearTimeout(chatLeaveTimer);
  if (is) {
    document.body.classList.remove('m-chat-leave');
    watchChatList();
  } else if (!reduced.matches) {
    document.body.classList.add('m-chat-leave');
    chatLeaveTimer = setTimeout(() => document.body.classList.remove('m-chat-leave'), 260);
  }
}

// ---- chat messages ------------------------------------------------------------------------------

let chatList = null;
let chatScroller = null;
let seenCount = 0;
let chatShift = null;
let contentH = 0;
let pinned = true; // the reader was at the bottom before the last change
// When each of the last messages started fading in (index 0 = newest). chat.js re-renders a
// message right after a send (pending -> sent), so a rebuilt node picks the fade up where the
// old one was instead of jumping to the end.
let tailStarts = [];
const MSG_MS = 320;

function px(value, i) {
  if (!value || value === 'none') return 0;
  return parseFloat(value.split(' ')[i] ?? 0) || 0;
}

const atBottom = () => chatScroller.scrollHeight - chatScroller.scrollTop - chatScroller.clientHeight <= 4;

// Height of what the list shows (the list itself never shrinks below the panel).
function measureContent() {
  const first = chatList.firstElementChild;
  const last = chatList.lastElementChild;
  return first && last ? last.offsetTop + last.offsetHeight - first.offsetTop : 0;
}

// iMessage: everything slides up by what was added at the bottom, with a spring. A new message,
// an image or GIF that finished loading, an embed that arrived later: all the same slide.
function shiftBy(delta) {
  // A change during the previous slide continues from where the messages are now.
  const still = chatShift?.playState === 'running' ? parseFloat(getComputedStyle(chatList).getPropertyValue('--m-shift')) || 0 : 0;
  chatShift?.cancel();
  // The messages move through --m-shift (motion.css), not the list itself: a moved list would
  // grow the scroll area and chat.js's scrollToBottom would cut the slide short.
  chatList.classList.add('m-shifting');
  const shift = chatList.animate([{ '--m-shift': `${delta + still}px` }, { '--m-shift': '0px' }], { duration: 560, easing: SPRING });
  chatShift = shift;
  shift.finished.then(() => { if (chatShift === shift) chatList.classList.remove('m-shifting'); }, () => {});
}

function checkGrowth(animate) {
  const h = measureContent();
  const grow = h - contentH;
  contentH = h;
  const wasPinned = pinned;
  if (grow > 0 && wasPinned && !atBottom()) chatScroller.scrollTop = chatScroller.scrollHeight; // stay at the bottom
  pinned = atBottom();
  if (!animate || grow <= 0 || !wasPinned || grow > chatScroller.clientHeight || reduced.matches) return;
  shiftBy(grow);
}

// The last messages are watched for growing (images and GIFs loading, embeds).
const msgRO = 'ResizeObserver' in window ? new ResizeObserver(() => checkGrowth(document.body.classList.contains('chat-open'))) : null;
function watchTail() {
  if (!msgRO) return;
  msgRO.disconnect();
  [...chatList.children].slice(-3).forEach(m => msgRO.observe(m));
}

function scanChat(animate) {
  const msgs = [...chatList.querySelectorAll('.chat-msg[data-id]')];
  const grew = msgs.length - seenCount;
  const now = performance.now();
  seenCount = msgs.length;
  watchTail();
  // A shorter list is another room (or a reset); more than a few is history loading.
  if (grew < 0 || grew > 3 || !animate || reduced.matches) {
    tailStarts = [];
    contentH = measureContent();
    pinned = atBottom();
    return;
  }
  if (grew > 0) tailStarts = [...Array(grew).fill(now), ...tailStarts].slice(0, 6);
  checkGrowth(true);
  tailStarts.forEach((start, k) => {
    const m = msgs[msgs.length - 1 - k];
    const elapsed = now - start;
    if (!m || elapsed >= MSG_MS || m.classList.contains('m-msg-new')) return;
    m.style.animationDelay = `${-elapsed}ms`;
    m.classList.add('m-msg-new');
  });
}

function watchChatList() {
  const list = document.querySelector('.chat-panel .chat-list');
  if (!list) return;
  if (list === chatList) { scanChat(false); return; } // reopened: measure again, no slide
  chatList = list;
  chatScroller = list.parentElement;
  seenCount = 0;
  scanChat(false);
  new MutationObserver(() => scanChat(document.body.classList.contains('chat-open'))).observe(list, { childList: true });
  chatScroller.addEventListener('scroll', () => { pinned = atBottom(); }, { passive: true });
  // The class only plays the fade once; drop it so a rebuild of the same node can't replay it.
  list.addEventListener('animationend', (e) => {
    if (!e.target.classList?.contains('m-msg-new')) return;
    e.target.classList.remove('m-msg-new');
    e.target.style.animationDelay = '';
  });
}

// ---- tiles --------------------------------------------------------------------------------------
// FLIP: every card remembers where layout put it. When the layout changes (someone joins or
// leaves, the chat opens, the strip shows, the spotlight is resized) the card is drawn where it
// was and glides to its new place. A change in the middle of a glide continues from where the
// card is on screen. Cards move with `translate`/`scale`, never `transform`, so they don't fight
// the hover lift or the zoom.

const TILE = '.grid-participant-card, .strip-participant-card';
const layouts = new WeakMap(); // card -> where layout puts it (viewport, without our animation)
const flips = new WeakMap();   // card -> its running glide (the move)
const scaleFlips = new WeakMap(); // card -> the scale half of that glide
let gridView = null;
let strip = null;
let spotView = null;
let spotCard = null;
let skipFlipUntil = 0;

const shown = el => !!el && el.offsetParent !== null;

// main.js centers an incomplete last row with an inline `translate` on those cards. Our glide
// adds to it (composite: 'add') and every measure counts it, or the card would glide to the
// left-aligned place and jump to the center when the glide ends.
function baseTranslate(el) {
  const t = el.style.translate;
  return { x: px(t, 0), y: px(t, 1) };
}

function flipOffset(el) {
  const a = flips.get(el);
  if (!a || a.playState !== 'running') return null;
  const cs = getComputedStyle(el);
  const base = baseTranslate(el);
  const sx = cs.scale === 'none' ? 1 : px(cs.scale, 0) || 1;
  const sy = cs.scale === 'none' ? 1 : (cs.scale.includes(' ') ? px(cs.scale, 1) : sx) || 1;
  return { tx: px(cs.translate, 0) - base.x, ty: px(cs.translate, 1) - base.y, sx, sy };
}

// Where layout puts the card, from offsets: unlike getBoundingClientRect this ignores every
// transform (our glide, the join pop, the press, the stage zooming in), except main.js's own
// centering translate, which is part of the layout.
function layoutRect(el) {
  let left = 0;
  let top = 0;
  for (let n = el; n; n = n.offsetParent) { left += n.offsetLeft; top += n.offsetTop; }
  for (let p = el.parentElement; p && p !== document.body; p = p.parentElement) { left -= p.scrollLeft; top -= p.scrollTop; }
  const base = baseTranslate(el);
  return { left: left + base.x, top: top + base.y, width: el.offsetWidth, height: el.offsetHeight };
}

// Where the card is on screen right now, from its last layout and its running glide.
function screenRect(el, last) {
  const o = flipOffset(el);
  if (!o) return last;
  return { left: last.left + o.tx, top: last.top + o.ty, width: last.width * o.sx, height: last.height * o.sy };
}

function glide(el, from, to, { duration = 480, easing = SMOOTH } = {}) {
  if (!from || !to || !to.width || !to.height || !from.width) return;
  const dx = from.left - to.left;
  const dy = from.top - to.top;
  const sx = from.width / to.width;
  const sy = from.height / to.height;
  if (Math.abs(dx) < 0.5 && Math.abs(dy) < 0.5 && Math.abs(sx - 1) < 0.005 && Math.abs(sy - 1) < 0.005) return;
  flips.get(el)?.cancel();
  scaleFlips.get(el)?.cancel();
  startGliding();
  // Two animations: the move adds to main.js's centering translate; the scale (and its origin,
  // which must not be added to the card's own) replaces.
  const a = el.animate([{ translate: `${dx}px ${dy}px` }, { translate: '0px 0px' }], { duration, easing, composite: 'add' });
  const b = el.animate([
    { scale: `${sx} ${sy}`, transformOrigin: '0 0' },
    { scale: '1 1', transformOrigin: '0 0' },
  ], { duration, easing });
  flips.set(el, a);
  scaleFlips.set(el, b);
  const done = () => stopGliding();
  a.finished.then(done, done);
}

// The stage, the grid, the focus view and the strip clip what overflows them, which cut the
// cards gliding in from outside their new box. While anything glides they let it show
// (motion.css, body.m-gliding); a grid or strip that really scrolls keeps clipping, since
// dropping its overflow would lose its scroll position.
let gliding = 0;
function startGliding() {
  if (gliding++ > 0) return;
  // The grid keeps a band for its scrollbar (scrollbar-gutter: stable) that overflow: visible
  // drops; motion.css puts it back as padding. Without it the cards shift by half the band when
  // the overflow changes, which starts another glide, and so on forever.
  if (gridView && !document.body.classList.contains('m-gliding')) {
    gridView.style.setProperty('--m-gutter', `${gridView.offsetWidth - gridView.clientWidth}px`);
  }
  document.body.classList.add('m-gliding');
}

// Whether a grid or strip really scrolls, from where layout puts its cards: scrollHeight would
// count the gliding cards' offsets too, and it was measured before main.js resized the cards.
function markScrollers() {
  for (const box of [gridView, strip]) {
    if (!box || !shown(box)) continue;
    const b = layoutRect(box);
    const scrolls = box.scrollTop > 0 || box.scrollLeft > 0 || [...box.children].some(c => {
      const r = layoutRect(c);
      return r.width && (r.left + r.width > b.left + box.clientWidth + 1 || r.top + r.height > b.top + box.clientHeight + 1);
    });
    box.classList.toggle('m-scrolls', scrolls);
  }
}
function stopGliding() {
  if (--gliding > 0) return;
  gliding = 0;
  document.body.classList.remove('m-gliding');
}

function tracked() {
  const list = [];
  if (gridView) list.push(...gridView.children);
  if (strip) list.push(...strip.children);
  if (spotCard) list.push(spotCard);
  return list;
}

const popTimers = new WeakMap();
function popIn(cards) {
  cards.forEach((c, i) => {
    const delay = Math.min(i, 6) * 40;
    c.style.setProperty('--m-delay', `${delay}ms`);
    c.classList.remove('m-tile-new');
    void c.offsetWidth; // restart
    c.classList.add('m-tile-new');
    // By time, not animationend: a card hidden mid-pop never ends it, and the class left
    // behind would replay the pop the next time the card is shown.
    clearTimeout(popTimers.get(c));
    popTimers.set(c, setTimeout(() => c.classList.remove('m-tile-new'), 520 + delay));
  });
}

// Measure every card; the ones that moved glide from where they were.
function relayout(added = new Set()) {
  const animate = !reduced.matches && performance.now() > skipFlipUntil
    && !document.body.classList.contains('chat-resizing');
  const fresh = [];
  for (const el of tracked()) {
    if (!shown(el)) { layouts.delete(el); el.classList.remove('m-tile-new'); continue; }
    const before = layouts.get(el);
    const now = layoutRect(el);
    layouts.set(el, now);
    if (!animate) continue;
    if (added.has(el) && !before) fresh.push(el);
    else if (before) glide(el, screenRect(el, before), now);
  }
  popIn(fresh);
  markScrollers();
}

const ro = 'ResizeObserver' in window ? new ResizeObserver(() => relayout()) : null;

function watchTiles() {
  gridView = document.getElementById('stage-grid-view');
  strip = document.getElementById('participants-strip');
  spotView = document.getElementById('stage-spotlight-view');
  spotCard = document.getElementById('spotlight-main-card');
  for (const box of [gridView, strip]) {
    if (!box) continue;
    new MutationObserver((records) => {
      const added = new Set();
      for (const r of records) {
        for (const n of r.addedNodes) if (n.nodeType === 1 && n.matches(TILE)) { added.add(n); ro?.observe(n); }
        for (const n of r.removedNodes) if (n.nodeType === 1 && !n.isConnected) ro?.unobserve(n);
      }
      relayout(added);
    }).observe(box, { childList: true });
    for (const c of box.children) ro?.observe(c);
  }
  for (const el of [gridView, strip, spotView, spotCard, document.getElementById('kennyy-stage')]) if (el) ro?.observe(el);
  // Scrolling the strip moves its cards without a layout change.
  strip?.addEventListener('scroll', () => { for (const c of strip.children) if (shown(c)) layouts.set(c, layoutRect(c)); }, { passive: true });
  // Dragging the window edge: follow it directly, no glide.
  window.addEventListener('resize', () => { skipFlipUntil = performance.now() + 250; });
  relayout();
}

// ---- merge: the clicked card becomes the focused one (and back) --------------------------------

let mergeFrom = null;

function onClickCapture(e) {
  const media = e.target.closest?.('.chat-media-item');
  if (media) lastThumb = { src: media.dataset.full, rect: media.getBoundingClientRect(), t: performance.now() };
  const card = e.target.closest?.(`${TILE}, .spotlight-main-card`);
  mergeFrom = card && !e.target.closest('button, a, input') && !reduced.matches
    ? { el: card, id: card.dataset.id, rect: card.getBoundingClientRect() }
    : null;
}

function onClickDone() {
  const from = mergeFrom;
  mergeFrom = null;
  if (!from) return;
  // Right away, before the new view is painted. If main.js sizes the spotlight a frame later,
  // the resize glide picks up from wherever the merge is.
  merge(from);
}

function merge(from) {
  let target = null;
  const focusing = shown(spotView) && spotCard.dataset.id === from.id && from.el !== spotCard;
  if (focusing) target = spotCard;
  else if (shown(gridView)) target = gridView.querySelector(`[data-id="${CSS.escape(from.id)}"]`);
  if (!target || target === from.el || !shown(target)) return;
  const to = layoutRect(target);
  layouts.set(target, to);
  glide(target, from.rect, to, { duration: 560, easing: SPRING });
  // Back to the grid (from the big card or its outlined card in the strip): everyone else pops
  // in around the card coming home.
  if (!focusing) popIn([...gridView.children].filter(c => c !== target));
}

// ---- image viewer: the chat picture grows into the viewer and shrinks back -------------------

let lastThumb = null; // the chat picture just clicked
let viewerSrc = '';

function thumbFor(src) {
  for (const b of document.querySelectorAll('.chat-panel .chat-media-item')) {
    if (b.dataset.full !== src || !shown(b)) continue;
    // Only if it is in view in the chat; otherwise the viewer just fades.
    const r = b.getBoundingClientRect();
    const box = b.closest('.chat-scroller')?.getBoundingClientRect();
    if (!box || r.bottom < box.top || r.top > box.bottom) return null;
    return b;
  }
  return null;
}

// The viewer's picture drawn over the chat picture: same center, scaled to cover it, and clipped
// to its shape (the chat crops pictures into squares in a group), so the morph is exact.
function coverFrame(to, from, radius = 8) {
  const k = Math.max(from.width / to.width, from.height / to.height);
  const tx = from.left + from.width / 2 - to.width * k / 2 - to.left;
  const ty = from.top + from.height / 2 - to.height * k / 2 - to.top;
  const ix = Math.max(0, (to.width - from.width / k) / 2);
  const iy = Math.max(0, (to.height - from.height / k) / 2);
  return { translate: `${tx}px ${ty}px`, scale: `${k}`, clipPath: `inset(${iy}px ${ix}px round ${radius / k}px)` };
}
const FULL_FRAME = { translate: '0px 0px', scale: '1', clipPath: 'inset(0px 0px round 0px)' };

function openImage(box) {
  const img = box.querySelector('img');
  viewerSrc = box.querySelector('a')?.getAttribute('href') || img?.getAttribute('src') || '';
  const thumb = lastThumb && performance.now() - lastThumb.t < 800 && lastThumb.src === viewerSrc ? lastThumb : null;
  lastThumb = null;
  img?.getAnimations().forEach(a => a.cancel()); // the last closing, held on its last frame
  if (!img || reduced.matches) return;
  const grow = () => {
    img.style.opacity = '';
    const to = layoutRect(img);
    if (!thumb || !to.width) {
      img.animate([{ opacity: 0, scale: '0.9' }, { opacity: 1, scale: '1' }], { duration: 360, easing: SPRING });
      return;
    }
    img.animate([coverFrame(to, thumb.rect), FULL_FRAME], { duration: 520, easing: SPRING });
  };
  if (img.complete && img.naturalWidth) { grow(); return; }
  // The full picture is still loading: show it (and grow it) once it is there.
  img.style.opacity = '0';
  const done = () => { img.removeEventListener('load', done); img.removeEventListener('error', done); if (!box.classList.contains('hidden')) grow(); else img.style.opacity = ''; };
  img.addEventListener('load', done);
  img.addEventListener('error', done);
}

// Kept to its last frame (fill) until the viewer is hidden; the next opening clears it.
function closeImage(box) {
  const img = box.querySelector('img');
  if (!img || !img.naturalWidth) return;
  // chat.js resets the zoom as it closes; jump straight to the unzoomed place, no transition.
  img.style.transition = 'none';
  setTimeout(() => { img.style.transition = ''; }, 400);
  const to = layoutRect(img);
  const thumb = thumbFor(viewerSrc);
  if (thumb && to.width) {
    img.animate([FULL_FRAME, coverFrame(to, thumb.getBoundingClientRect())], { duration: 320, easing: SMOOTH, fill: 'forwards' });
  } else {
    img.animate([{ opacity: 1, scale: '1' }, { opacity: 0, scale: '0.92' }], { duration: 220, easing: 'ease-in', fill: 'forwards' });
  }
}

// ---- press --------------------------------------------------------------------------------------

const PRESSABLE = 'button, [role="button"], a.home-link-btn, .home-link-btn';
// Rows in lists and menus only get the hover color, like Discord.
const NOT_PRESSABLE = '.ctx-item, .device-row, .share-menu-item, .set-nav-link, .chat-msg *, .chat-emoji, [data-no-press], input, .chat-panel .chat-list button';

function pressTarget(e) {
  if (e.button !== 0 || reduced.matches) return null;
  const el = e.target.closest?.(PRESSABLE);
  if (!el || el.disabled || el.matches(NOT_PRESSABLE) || el.closest('[inert]')) return null;
  return el;
}

function pressScale(el) {
  const r = el.getBoundingClientRect();
  const size = Math.max(r.width, r.height);
  if (el.matches(TILE) || size > 260) return 0.98;
  if (size <= 64) return 0.9;
  return 0.96;
}

let pressed = null;
let pressAnim = null;
function pressDown(e) {
  const el = pressTarget(e);
  if (!el) return;
  pressUp();
  pressed = el;
  pressAnim = el.animate([{ scale: String(pressScale(el)) }], { duration: 110, easing: 'cubic-bezier(0.2, 0, 0, 1)', fill: 'forwards' });
}
function pressUp() {
  const el = pressed;
  if (!el) return;
  pressed = null;
  const from = getComputedStyle(el).scale;
  pressAnim?.cancel();
  pressAnim = null;
  el.animate([{ scale: !from || from === 'none' ? '1' : from }, { scale: '1' }], { duration: 480, easing: SPRING });
}

// ---- start --------------------------------------------------------------------------------------

export function initMotion() {
  // Elements that are open right now need their display remembered for their exit.
  for (const r of LEAVING) {
    for (const el of document.querySelectorAll(r.sel)) {
      if (!el.classList.contains('hidden')) el.dataset.mDisplay = getComputedStyle(el).display;
    }
  }

  new MutationObserver((records) => {
    for (const r of records) {
      if (r.target === document.body) onBodyClass(r.oldValue);
      else onClassChange(r.target, r.oldValue);
    }
  }).observe(document.body, { subtree: true, attributes: true, attributeFilter: ['class'], attributeOldValue: true });

  watchTiles();
  document.addEventListener('click', onClickCapture, true);
  window.addEventListener('click', onClickDone);
  if (document.body.classList.contains('chat-open')) watchChatList();

  document.addEventListener('pointerdown', pressDown, true);
  document.addEventListener('pointerup', pressUp, true);
  document.addEventListener('pointercancel', pressUp, true);
  window.addEventListener('blur', pressUp);
}
