import { describe, expect, it } from "vitest";

import { comparePos } from "./pos";

describe("Feature: テキスト位置の比較", () => {
  it("Scenario: 行番号と列番号の順で大小を比較する", () => {
    // Given: 異なる行・同じ行・同一座標のPos
    // When: comparePos で比較する
    // Then: 行優先・列次点の符号付き差を返す
    expect(comparePos({ line: 1, col: 5 }, { line: 2, col: 0 })).toBeLessThan(0);
    expect(comparePos({ line: 2, col: 0 }, { line: 1, col: 5 })).toBeGreaterThan(0);
    expect(comparePos({ line: 3, col: 2 }, { line: 3, col: 7 })).toBeLessThan(0);
    expect(comparePos({ line: 3, col: 7 }, { line: 3, col: 2 })).toBeGreaterThan(0);
    expect(comparePos({ line: 3, col: 2 }, { line: 3, col: 2 })).toBe(0);
  });
});
