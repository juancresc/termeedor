// Find in the output: a bar over the terminal area that tints every match and scrolls to one.
// Nothing in the output changes: matches are CSS highlights (::highlight(findMatch), and
// ::highlight(findCurrent) for the one scrolled to), as in the settings search.
//
// Styled output is split into many text nodes, so the text is searched as one string and each
// match mapped back to the nodes it covers. Blocks are joined by a line break, so a match can't run
// from one command's output into the next. Full-screen programs (vim, less) have their own search.
//
// Enter goes up, to older output, as terminals search from the bottom; Shift+Enter goes down.

const REFRESH_MS = 100; // how long output has to settle before the matches are looked for again

/** Where the query appears in the text, ignoring case, as [start, end] pairs. Overlapping ones too. */
export function findMatches(text, query) {
  if (!query) return [];
  const haystack = text.toLowerCase();
  const needle = query.toLowerCase();
  const found = [];
  for (let at = haystack.indexOf(needle); at !== -1; at = haystack.indexOf(needle, at + 1)) {
    found.push([at, at + needle.length]);
  }
  return found;
}

/**
 * The pieces as one text, with where each piece starts in it. A piece is { text, block }: a line
 * break goes between pieces of different blocks, and belongs to neither.
 */
export function joinPieces(pieces) {
  let text = "";
  const starts = [];
  pieces.forEach((piece, index) => {
    if (index > 0 && piece.block !== pieces[index - 1].block) text += "\n";
    starts.push(text.length);
    text += piece.text;
  });
  return { text, starts };
}

/** The piece an offset in the joined text falls in, and the offset inside it. `end` puts a boundary at the end of the piece before. */
export function locate(starts, lengths, offset, end = false) {
  let low = 0;
  let high = starts.length - 1;
  while (low < high) { // the last piece that starts at or before offset (before it, for an end)
    const mid = (low + high + 1) >> 1;
    if (end ? starts[mid] < offset : starts[mid] <= offset) low = mid;
    else high = mid - 1;
  }
  return [low, Math.min(offset - starts[low], lengths[low])];
}

/** Which match to go to, from `current`, `step` places on, wrapping around. -1 when there are none. */
export function stepMatch(current, step, count) {
  if (!count) return -1;
  if (current < 0) return step < 0 ? count - 1 : 0;
  return (((current + step) % count) + count) % count;
}

/** "3 of 12", "No results", or nothing before anything is typed. */
export const countLabel = (current, count, query) => (!query ? "" : count ? `${current + 1} of ${count}` : "No results");

// ---------- the bar ----------
let bar;
let input;
let count;
let output;
let scroller;
let onClose = () => {};
let isAvailable = () => true;
let currentTab = () => null;
let searchedTab = null;
let ranges = [];
let current = -1;
let observer = null;
let refreshTimer;

/**
 * `focusInput` is called on closing; `available` says whether the active tab shows its output (not
 * a full-screen program); `activeTabId` is which tab that is, so switching tabs starts over.
 */
export function initFindBar({ focusInput, available, activeTabId }) {
  bar = document.getElementById("findBar");
  input = document.getElementById("findInput");
  count = document.getElementById("findCount");
  output = document.getElementById("output");
  scroller = document.getElementById("termScroll");
  onClose = focusInput;
  isAvailable = available;
  currentTab = activeTabId;

  input.addEventListener("input", () => search({ fromBottom: true }));
  input.addEventListener("keydown", (event) => {
    if (event.key === "Enter" && !event.isComposing) {
      event.preventDefault();
      go(event.shiftKey ? 1 : -1);
    } else if (event.key === "Escape") {
      event.preventDefault();
      closeFindBar();
    }
  });
  document.getElementById("findPrev").onclick = () => go(-1);
  document.getElementById("findNext").onclick = () => go(1);
  document.getElementById("findClose").onclick = () => closeFindBar();
  if (typeof MutationObserver === "function") observer = new MutationObserver(refreshSoon);
}

export const isFindBarOpen = () => !!bar && !bar.hidden;

/** Shows the bar, or selects what is in it if it is showing, ready for a new search. */
export function openFindBar() {
  if (!isAvailable()) return;
  if (!isFindBarOpen()) {
    bar.hidden = false;
    observer?.observe(output, { childList: true, subtree: true, characterData: true });
    search({ fromBottom: true });
  }
  input.focus();
  input.select();
}

/** `refocus`: put the keys back in the input, unless something else is taking them (a full-screen program). */
export function closeFindBar({ refocus = true } = {}) {
  if (!isFindBarOpen()) return;
  bar.hidden = true;
  observer?.disconnect();
  clearTimeout(refreshTimer);
  ranges = [];
  current = -1;
  CSS.highlights.delete("findMatch");
  CSS.highlights.delete("findCurrent");
  if (refocus) onClose();
}

/** The output's text nodes, each with the block it is in. */
function pieces() {
  const found = [];
  const walker = document.createTreeWalker(output, NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) {
    const node = walker.currentNode;
    found.push({ node, text: node.data, block: node.parentElement.closest(".block") });
  }
  return found;
}

function matchRanges(query) {
  const all = pieces();
  if (!all.length) return [];
  const { text, starts } = joinPieces(all);
  const lengths = all.map((p) => p.text.length);
  return findMatches(text, query).map(([start, end]) => {
    const [startPiece, startOffset] = locate(starts, lengths, start);
    const [endPiece, endOffset] = locate(starts, lengths, end, true);
    const range = new Range();
    range.setStart(all[startPiece].node, startOffset);
    range.setEnd(all[endPiece].node, endOffset);
    return range;
  });
}

/** Looks again. A new query starts from the last match above the bottom of the view; new output keeps the one shown. */
function search({ fromBottom }) {
  const previous = searchedTab === currentTab() ? ranges[current] : undefined;
  searchedTab = currentTab();
  ranges = matchRanges(input.value);
  if (fromBottom || !previous) {
    const bottom = scroller.getBoundingClientRect().bottom;
    current = ranges.findLastIndex((range) => range.getBoundingClientRect().top < bottom);
    if (current < 0) current = ranges.length - 1;
    paint();
    reveal();
  } else {
    // the same place if it is still there (output can be dropped from the top as scrollback runs out)
    const same = ranges.findIndex((range) => range.compareBoundaryPoints(Range.START_TO_START, previous) >= 0);
    current = same < 0 ? ranges.length - 1 : same;
    paint();
  }
}

function go(step) {
  current = stepMatch(current, step, ranges.length);
  paint();
  reveal();
}

function paint() {
  CSS.highlights.set("findMatch", new Highlight(...ranges));
  if (current >= 0) CSS.highlights.set("findCurrent", new Highlight(ranges[current]));
  else CSS.highlights.delete("findCurrent");
  count.textContent = countLabel(current, ranges.length, input.value);
}

/** Scrolls the current match into the middle of the view when it is out of sight. */
function reveal() {
  const range = ranges[current];
  if (!range) return;
  const match = range.getBoundingClientRect();
  const view = scroller.getBoundingClientRect();
  const margin = bar.offsetHeight + 8; // the bar covers the top of the view
  if (match.top >= view.top + margin && match.bottom <= view.bottom) return;
  scroller.scrollTop += match.top - view.top - (view.height - match.height) / 2;
}

/** Output changed (a command printing, or another tab shown): look again once it settles. */
function refreshSoon() {
  clearTimeout(refreshTimer);
  refreshTimer = setTimeout(() => {
    if (!isAvailable()) closeFindBar({ refocus: false });
    else search({ fromBottom: false });
  }, REFRESH_MS);
}
