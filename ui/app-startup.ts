export interface AppStartupPorts {
  createTabs: () => void;
  syncWindowState: () => Promise<void>;
  showWindow: () => Promise<void>;
  initTabs: () => Promise<void>;
  initFallbackTabs: () => Promise<void>;
  initFavbar: () => Promise<void>;
  bindPostStartupListeners: () => Promise<void>;
  finish: () => void;
  reportError: (title: string, error: unknown) => Promise<void>;
}

/**
 * 起動順序を構造的に固定する。
 * TabManager をウィンドウ表示より先に同期生成し、表示後にタブ復元 → お気に入り読込 → 外部リスナ登録の順で初期化する。
 */
export async function runAppStartup(ports: AppStartupPorts): Promise<void> {
  ports.createTabs();
  try {
    await ports.syncWindowState();
  } catch (error) {
    await ports.reportError("ウィンドウ状態を取得できませんでした", error);
  }
  // 以降はファイルエラーなどでユーザー操作待ちになるため、先に操作可能な画面を出す。
  try {
    await ports.showWindow();
  } catch (error) {
    await ports.reportError("ウィンドウを表示できませんでした", error);
  }
  try {
    await ports.initTabs();
  } catch (error) {
    await ports.reportError("タブを復元できませんでした", error);
    try {
      await ports.initFallbackTabs();
    } catch (fallbackError) {
      await ports.reportError("空の文書を開始できませんでした", fallbackError);
    }
  }
  try {
    await ports.initFavbar();
  } catch (error) {
    await ports.reportError("お気に入りを読み込めませんでした", error);
  }
  try {
    await ports.bindPostStartupListeners();
  } catch (error) {
    await ports.reportError("外部からの起動要求を受信できませんでした", error);
  }
  ports.finish();
}
