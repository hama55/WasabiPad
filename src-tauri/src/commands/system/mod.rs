mod app_settings;
mod external_command;
mod launcher;

pub(crate) use app_settings::*;
pub(crate) use external_command::*;
pub(crate) use launcher::*;

#[cfg(all(test, target_os = "windows"))]
mod tests {
    // Feature: 登録コマンドの外部実行
    // Scenario: 完成したコマンドラインをそのまま起動する
    // Given: すぐ終了するcmd.exeコマンドがある
    // When: 登録コマンドの実行処理を呼ぶ
    // Then: シェルを追加せずに起動できる
    #[test]
    fn runs_the_complete_command_line_without_adding_a_shell() {
        super::spawn_command_line("cmd.exe /D /C exit 0").unwrap();
    }
}
