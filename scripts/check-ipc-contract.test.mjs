import { describe, expect, it } from "vitest";
import { blockAfter, rustStructFields } from "./check-ipc-contract.mjs";

describe("Feature: IPC契約検査のblockAfterパーサ堅牢化", () => {
  // Scenario: 行コメントやブロックコメント内の波括弧を無視する
  // Given: Rustブロック内に `// }`, `/* } */`, ネストした `/* /* } */ */` を含む
  // When: blockAfter でブロック本文を抽出する
  // Then: コメント内の波括弧で早期終了せず、構造体の末尾まで正しく抽出する
  it("Scenario: skips braces inside line and nested block comments", () => {
    const source = `
pub struct Sample {
    // closing brace in line comment }
    pub first: String,
    /* closing brace in block comment }
       /* nested comment { } } */
       still comment }
    */
    pub second: u32,
}
`;
    expect(rustStructFields(source, "Sample")).toEqual(["first", "second"]);
  });

  // Scenario: 文字列リテラル・raw文字列・文字リテラル内の波括弧を無視する
  // Given: Rustブロック内に `"}"`, `"\\\"}\\\""`, `r#"}"#`, `'}'` を含む
  // When: blockAfter でブロック本文を抽出する
  // Then: リテラル内の波括弧で誤判定せず、関数本体の末尾まで正しく抽出する
  it("Scenario: skips braces inside strings, raw strings, and char literals", () => {
    const source = `
fn viewer_label(id: usize) -> String {
    let a = "}";
    let b = "\\"}\\"";
    let c = r#"} not the end {"#;
    let d = '}';
    format!("viewer-{}", id)
}
`;
    const body = blockAfter(source, "fn viewer_label");
    expect(body).toContain('format!("viewer-{}", id)');
  });

  // Scenario: Rustのライフタイム注釈を文字リテラルと誤認しない
  // Given: `'a` や `'static` のライフタイム参照を含む構造体定義
  // When: rustStructFields でフィールド一覧を抽出する
  // Then: ライフタイムを文字リテラルと誤解釈せず全フィールドを抽出する
  it("Scenario: does not confuse Rust lifetimes with char literals", () => {
    const source = `
pub struct Borrowed<'a> {
    pub name: &'a str,
    pub label: &'static str,
}
`;
    expect(rustStructFields(source, "Borrowed<'a>")).toEqual(["name", "label"]);
  });
});
