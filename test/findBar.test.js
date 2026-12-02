import assert from "node:assert/strict";
import { test } from "node:test";
import { countLabel, findMatches, joinPieces, locate, stepMatch } from "../src/terminal/findBar.js";

test("matches ignore case, and overlapping ones all count", () => {
  assert.deepEqual(findMatches("Error: error", "error"), [[0, 5], [7, 12]]);
  assert.deepEqual(findMatches("aaa", "aa"), [[0, 2], [1, 3]]);
  assert.deepEqual(findMatches("anything", ""), []);
});

test("the query is literal text, not a pattern", () => {
  assert.deepEqual(findMatches("a.b axb", "a.b"), [[0, 3]]);
  assert.deepEqual(findMatches("f(x) [1]", "(x) ["), [[1, 6]]);
});

test("pieces of one block join as they are; blocks are kept apart by a line break", () => {
  const a = {};
  const b = {};
  const { text, starts } = joinPieces([{ text: "npm ", block: a }, { text: "ERR", block: a }, { text: "OR", block: b }]);
  assert.equal(text, "npm ERR\nOR");
  assert.deepEqual(starts, [0, 4, 8]);
  assert.deepEqual(findMatches(text, "error"), []); // doesn't run from one block into the next
  assert.deepEqual(findMatches(text, "m er"), [[2, 6]]); // runs across styled pieces of one block
});

test("a match maps back to the pieces it covers", () => {
  const starts = [0, 4, 8];
  const lengths = [4, 3, 2];
  // "m ER" in "npm ERR": starts in the first piece, ends inside the second
  assert.deepEqual(locate(starts, lengths, 2), [0, 2]);
  assert.deepEqual(locate(starts, lengths, 6, true), [1, 2]);
  // a match that starts exactly where a piece does starts in that piece
  assert.deepEqual(locate(starts, lengths, 4), [1, 0]);
  // one that ends exactly where a piece ends ends in it, not at the start of the next
  assert.deepEqual(locate(starts, lengths, 7, true), [1, 3]);
  assert.deepEqual(locate(starts, lengths, 10, true), [2, 2]);
});

test("moving between matches wraps around, and starts from the end going up", () => {
  assert.equal(stepMatch(0, -1, 3), 2);
  assert.equal(stepMatch(2, 1, 3), 0);
  assert.equal(stepMatch(1, -1, 3), 0);
  assert.equal(stepMatch(-1, -1, 3), 2);
  assert.equal(stepMatch(-1, 1, 3), 0);
  assert.equal(stepMatch(0, 1, 0), -1);
});

test("the count says where you are, or that nothing matched", () => {
  assert.equal(countLabel(0, 12, "x"), "1 of 12");
  assert.equal(countLabel(-1, 0, "x"), "No results");
  assert.equal(countLabel(-1, 0, ""), "");
});
