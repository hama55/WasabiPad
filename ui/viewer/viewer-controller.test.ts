// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { ViewerSessionManager, type ViewerActiveSession } from "./viewer-controller";

describe("Feature: プレビューセッションのライフサイクル管理", () => {
  // Given: 遅延コミット型（disposeBeforeNextRender 未設定）の HTML セッションがアクティブである
  // When: 次レンダー開始時に disposeBeforeNextRender を呼んだ後、コミットせずに終了する
  // Then: 旧セッションの dispose は呼ばれずアクティブ状態が維持される
  it("Scenario: 遅延コミット型表示中に次の表示が失敗しても旧セッションを破棄しない", () => {
    const manager = new ViewerSessionManager();
    const disposeHtml = vi.fn();
    const htmlSession: ViewerActiveSession = { id: "html", dispose: disposeHtml };

    manager.commit(htmlSession);
    manager.disposeBeforeNextRender();

    expect(disposeHtml).not.toHaveBeenCalled();
    expect(manager.current()).toBe(htmlSession);
  });

  // Given: セッション A がアクティブである
  // When: セッション B を commit し、続けて同じセッション B を再 commit する
  // Then: A の dispose は 1 回だけ呼ばれ、B の dispose は同インスタンス再コミットでは呼ばれない
  it("Scenario: 新しいセッションのコミット時に旧セッションを1回だけ破棄する", () => {
    const manager = new ViewerSessionManager();
    const disposeA = vi.fn();
    const disposeB = vi.fn();
    const sessionA: ViewerActiveSession = { id: "image", dispose: disposeA };
    const sessionB: ViewerActiveSession = { id: "csv", dispose: disposeB };

    manager.commit(sessionA);
    manager.commit(sessionB);
    manager.commit(sessionB);

    expect(disposeA).toHaveBeenCalledTimes(1);
    expect(disposeB).not.toHaveBeenCalled();
    expect(manager.current()).toBe(sessionB);
  });

  // Given: 即時停止型（disposeBeforeNextRender: true）の動画セッションがアクティブである
  // When: 次レンダー開始時に disposeBeforeNextRender を呼ぶ
  // Then: 次形式のロード完了を待たずに旧セッションの dispose が呼ばれる
  it("Scenario: 即時停止型表示中の次レンダー開始時は即座に旧セッションを破棄する", () => {
    const manager = new ViewerSessionManager();
    const disposeVideo = vi.fn();
    const videoSession: ViewerActiveSession = {
      id: "video",
      disposeBeforeNextRender: true,
      dispose: disposeVideo,
    };

    manager.commit(videoSession);
    manager.disposeBeforeNextRender();

    expect(disposeVideo).toHaveBeenCalledTimes(1);
    expect(manager.current()).toBeNull();
  });

  // Given: 形式固有セッション（office / binary / git）がアクティブである
  // When: 別形式または同一形式のソース変更で disposeIfDifferentFormat を呼ぶ
  // Then: 再利用不可な場合のみ旧セッションが破棄される
  it("Scenario: 形式切替やソース変更時に再利用不可のセッションだけを事前破棄する", () => {
    const manager = new ViewerSessionManager();
    const disposeOffice = vi.fn();
    manager.commit({ id: "office", disposeBeforeNextRender: true, dispose: disposeOffice });

    manager.disposeIfDifferentFormat("office", false);
    expect(disposeOffice).not.toHaveBeenCalled();

    manager.disposeIfDifferentFormat("office", true);
    expect(disposeOffice).toHaveBeenCalledTimes(1);
    expect(manager.current()).toBeNull();
  });
});
