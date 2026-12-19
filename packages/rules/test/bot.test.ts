import assert from "node:assert/strict";
import test from "node:test";
import {
  binomialCoefficient,
  challengeWinProbability,
  chanceAtLeast,
  expectedFaceCount,
  probabilityBidFalse,
  probabilityBidTrue,
} from "../src/index.ts";

function close(actual: number, expected: number, eps = 1e-12): void {
  assert.ok(
    Math.abs(actual - expected) <= eps,
    `expected ${expected}, got ${actual} (diff ${Math.abs(actual - expected)})`
  );
}

test("binomialCoefficient small values", () => {
  assert.equal(binomialCoefficient(5, 0), 1);
  assert.equal(binomialCoefficient(5, 5), 1);
  assert.equal(binomialCoefficient(5, 2), 10);
  assert.equal(binomialCoefficient(10, 3), 120);
  assert.equal(binomialCoefficient(30, 15), 155117520);
  assert.equal(binomialCoefficient(3, 4), 0);
  assert.equal(binomialCoefficient(3, -1), 0);
});

test("chanceAtLeast edge cases", () => {
  assert.equal(chanceAtLeast(10, 1 / 6, 0), 1);
  assert.equal(chanceAtLeast(10, 1 / 6, -2), 1);
  assert.equal(chanceAtLeast(10, 1 / 6, 11), 0);
  assert.equal(chanceAtLeast(10, 0, 1), 0);
  assert.equal(chanceAtLeast(10, 1, 1), 1);
  assert.equal(chanceAtLeast(10, 1, 10), 1);
  assert.equal(chanceAtLeast(0, 0.5, 1), 0);
  assert.equal(chanceAtLeast(0, 0.5, 0), 1);
  assert.throws(() => chanceAtLeast(-1, 0.5, 1));
  assert.throws(() => chanceAtLeast(3, 1.2, 1));
  assert.throws(() => chanceAtLeast(3, Number.NaN, 1));
});

test("chanceAtLeast matches exact binomial formulas", () => {
  const p = 1 / 6;
  close(chanceAtLeast(1, p, 1), p);
  close(chanceAtLeast(5, p, 1), 1 - Math.pow(5 / 6, 5));
  close(chanceAtLeast(5, p, 5), Math.pow(1 / 6, 5));
  close(chanceAtLeast(2, p, 2), 1 / 36);
  close(chanceAtLeast(2, p, 1), 1 - (25 / 36));
  // P(X>=2) for n=3 = 3 p^2 (1-p) + p^3
  close(chanceAtLeast(3, p, 2), 3 * p * p * (1 - p) + p * p * p);
  // full distribution sums to 1
  for (let n = 1; n <= 30; n++) {
    let total = 0;
    for (let k = 0; k <= n; k++) {
      total += binomialCoefficient(n, k) * Math.pow(p, k) * Math.pow(1 - p, n - k);
    }
    close(total, 1, 1e-10);
  }
});

test("probabilityBidTrue conditions on own dice", () => {
  const p = 1 / 6;
  // 2-player start: 10 dice total. Own hand has 5 dice.
  // Bid 1x3, own hand [3,1,2,4,5]: one known 3, no unknown needed -> 1.
  assert.equal(probabilityBidTrue({ quantity: 1, face: 3 }, [3, 1, 2, 4, 5], 10), 1);
  // Bid 2x3 with one known 3: need 1 from 5 unknown dice -> 1-(5/6)^5
  close(
    probabilityBidTrue({ quantity: 2, face: 3 }, [3, 1, 2, 4, 5], 10),
    1 - Math.pow(5 / 6, 5)
  );
  // Bid 7x3 with one known 3: need 6 from 5 unknown -> 0
  close(probabilityBidTrue({ quantity: 7, face: 3 }, [3, 1, 2, 4, 5], 10), 0);
  // No own dice: total 10 unknown
  close(
    probabilityBidTrue({ quantity: 2, face: 6 }, [], 10),
    chanceAtLeast(10, p, 2)
  );
  // ownCount 0 with 10 total own 5: need 3 from 5 unknown
  close(
    probabilityBidTrue({ quantity: 3, face: 6 }, [1, 2, 3, 4, 5], 10),
    chanceAtLeast(5, p, 3)
  );
  // max table: 30 dice, own 5, bid 30x6 impossible unless own has 5 sixes -> need 25 from 25 unknown
  close(
    probabilityBidTrue({ quantity: 30, face: 6 }, [6, 6, 6, 6, 6], 30),
    Math.pow(1 / 6, 25)
  );
});

test("probabilityBidFalse and challenge probability complement true probability", () => {
  const bid = { quantity: 4, face: 2 };
  const own = [2, 2, 3, 4, 5];
  const total = 15;
  const t = probabilityBidTrue(bid, own, total);
  assert.ok(t >= 0 && t <= 1);
  close(probabilityBidFalse(bid, own, total), 1 - t);
  close(challengeWinProbability(bid, own, total), 1 - t);
  close(t, chanceAtLeast(10, 1 / 6, 4 - 2));
});

test("expectedFaceCount and input validation", () => {
  close(expectedFaceCount(12), 2);
  close(expectedFaceCount(0), 0);
  assert.throws(() => expectedFaceCount(-1));
  assert.throws(() => expectedFaceCount(1.5));
  assert.throws(() => probabilityBidTrue({ quantity: 0, face: 1 }, [1], 5));
  assert.throws(() => probabilityBidTrue({ quantity: 1, face: 0 }, [1], 5));
  assert.throws(() => probabilityBidTrue({ quantity: 1, face: 7 }, [1], 5));
  assert.throws(() => probabilityBidTrue({ quantity: 1, face: 1 }, [1, 2, 3, 4, 5, 6], 10));
  assert.throws(() => probabilityBidTrue({ quantity: 1, face: 1 }, [1], 0));
  assert.throws(() => probabilityBidTrue({ quantity: 1, face: 1 }, [1], 31));
  assert.throws(() => probabilityBidTrue({ quantity: 1, face: 1 }, [7], 5));
});
