import assert from "node:assert/strict";
import test from "node:test";
import {
  isBidInBounds,
  isStrictlyHigherBid,
  validateBid,
} from "../src/index.ts";
import { must, mustErr } from "./helpers.ts";

test("bid ordering: strictly higher by quantity, then face", () => {
  assert.equal(isStrictlyHigherBid({ quantity: 3, face: 1 }, { quantity: 2, face: 6 }), true);
  assert.equal(isStrictlyHigherBid({ quantity: 2, face: 4 }, { quantity: 2, face: 3 }), true);
  assert.equal(isStrictlyHigherBid({ quantity: 2, face: 3 }, { quantity: 2, face: 3 }), false);
  assert.equal(isStrictlyHigherBid({ quantity: 2, face: 2 }, { quantity: 2, face: 3 }), false);
  assert.equal(isStrictlyHigherBid({ quantity: 1, face: 6 }, { quantity: 2, face: 1 }), false);
});

test("bid bounds", () => {
  assert.equal(isBidInBounds({ quantity: 1, face: 1 }, 10), true);
  assert.equal(isBidInBounds({ quantity: 10, face: 6 }, 10), true);
  assert.equal(isBidInBounds({ quantity: 0, face: 6 }, 10), false);
  assert.equal(isBidInBounds({ quantity: 11, face: 6 }, 10), false);
  assert.equal(isBidInBounds({ quantity: 1, face: 0 }, 10), false);
  assert.equal(isBidInBounds({ quantity: 1, face: 7 }, 10), false);
  assert.equal(isBidInBounds({ quantity: 1.5, face: 3 }, 10), false);
  assert.equal(isBidInBounds({ quantity: 2, face: Number.NaN }, 10), false);
});

test("validateBid returns canonical copy and precise errors", () => {
  const valid = must(validateBid({ quantity: 3, face: 4 }, 10, { quantity: 2, face: 6 }));
  assert.deepEqual(valid, { quantity: 3, face: 4 });
  mustErr(validateBid({ quantity: 0, face: 2 }, 10, null), "BID_OUT_OF_BOUNDS");
  mustErr(validateBid({ quantity: 11, face: 2 }, 10, null), "BID_OUT_OF_BOUNDS");
  mustErr(validateBid({ quantity: 2, face: 0 }, 10, null), "BID_OUT_OF_BOUNDS");
  mustErr(validateBid({ quantity: 2, face: 7 }, 10, null), "BID_OUT_OF_BOUNDS");
  mustErr(validateBid({ quantity: 1.2, face: 2 }, 10, null), "BID_OUT_OF_BOUNDS");
  mustErr(validateBid({ quantity: 2, face: 3 }, 10, { quantity: 2, face: 3 }), "BID_NOT_HIGHER");
  mustErr(validateBid({ quantity: 2, face: 2 }, 10, { quantity: 2, face: 3 }), "BID_NOT_HIGHER");
  mustErr(validateBid({ quantity: 1, face: 6 }, 10, { quantity: 2, face: 1 }), "BID_NOT_HIGHER");
});
