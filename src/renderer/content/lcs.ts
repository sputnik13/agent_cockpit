/**
 * Standard O(n*m) longest common subsequence via a DP table and a backtrack, matching items with `same`.
 * Returns the matched index pairs `[indexInA, indexInB]`, strictly increasing on both sides. The table is
 * quadratic: callers bound `a.length`/`b.length` first (word diff caps its tokens; a markdown document's
 * list/prose units are tens to low hundreds). This repo has no diff library and must not gain one for this.
 */
export function lcsIndexPairs<T>(a: readonly T[], b: readonly T[], same: (x: T, y: T) => boolean): Array<[number, number]> {
  const n = a.length;
  const m = b.length;
  const dp: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i][j] = same(a[i], b[j]) ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const pairs: Array<[number, number]> = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (same(a[i], b[j])) {
      pairs.push([i, j]);
      i++;
      j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      i++;
    } else {
      j++;
    }
  }
  return pairs;
}
