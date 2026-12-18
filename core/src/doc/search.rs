use super::*;

impl Doc {
    pub fn search_snapshot(&self) -> crate::buffer::TextSnapshot {
        self.buf.search_snapshot()
    }

    // 1回で完了させた結果を返す (テスト/小ファイル向けの簡易 API)。
    pub fn find(
        &self,
        pat: &str,
        from: PosC,
        forward: bool,
        match_case: bool,
    ) -> Option<FindResult> {
        self.find_with_options(
            pat,
            from,
            forward,
            DocSearchOptions::case_sensitive(match_case),
        )
        .ok()
        .flatten()
    }

    pub fn find_with_options(
        &self,
        pat: &str,
        from: PosC,
        forward: bool,
        options: DocSearchOptions,
    ) -> Result<Option<FindResult>, String> {
        let snap = self.buf.search_snapshot();
        let cancel = std::sync::atomic::AtomicBool::new(false);
        match crate::huge_search::find_in_snapshot(
            &snap,
            pat,
            from,
            forward,
            options,
            true,
            &cancel,
            &|_, _, _, _| {},
        )? {
            crate::document_types::DocFindOutcome::Found { start, end } => {
                Ok(Some(FindResult { start, end }))
            }
            _ => Ok(None),
        }
    }

    pub fn find_all_in_range(
        &self,
        pat: &str,
        first_line: usize,
        last_line: usize,
        options: DocSearchOptions,
        max_matches: usize,
    ) -> Result<Vec<FindResult>, String> {
        let snap = self.buf.search_snapshot();
        let cancel = std::sync::atomic::AtomicBool::new(false);
        crate::huge_search::find_all_in_range_snapshot(
            &snap,
            pat,
            first_line,
            last_line,
            options,
            max_matches,
            &cancel,
        )
        .map(|matches| {
            matches
                .into_iter()
                .map(|(start, end)| FindResult { start, end })
                .collect()
        })
    }

    // チャンク分割前方検索: 1回の呼び出しで最大 budget 行だけ走査する。
    // 続きがあれば FindOutcome::More{cursor} を返すので、呼び出し側 (フロント) は
    // Found/NotFound になるまでこれをループ呼び出しする。巨大ファイルで一致が
    // 見つからない/末尾付近にある場合でも、1呼び出しあたりの Mutex 保持時間を
    // 一定に抑えられるため、その間にスクロール/入力の IPC が割り込める。
    pub fn find_step(
        &self,
        pat: &str,
        from: PosC,
        match_case: bool,
        cursor: Option<FindCursor>,
        budget: usize,
    ) -> FindOutcome {
        self.find_step_with_options(
            pat,
            from,
            DocSearchOptions::case_sensitive(match_case),
            cursor,
            budget,
        )
        .unwrap_or(FindOutcome::NotFound)
    }

    pub fn find_step_with_options(
        &self,
        pat: &str,
        from: PosC,
        options: DocSearchOptions,
        cursor: Option<FindCursor>,
        budget: usize,
    ) -> Result<FindOutcome, String> {
        if options.use_regex || options.whole_word {
            crate::search::build_matcher(pat, options)?;
        }
        let start = self.to_byte(from);
        Ok(
            match search_replace::find_step(&self.buf, pat, start, options, cursor, budget) {
                FindStep::Found(s, e) => FindOutcome::Found {
                    start: self.to_char(s),
                    end: self.to_char(e),
                },
                FindStep::More(cursor) => FindOutcome::More { cursor },
                FindStep::NotFound => FindOutcome::NotFound,
            },
        )
    }

    // チャンク分割全置換: 1回の呼び出しで最大 budget 件だけ置換する (内部の一致探索
    // 自体もチャンク分割されるため、一致がまばら/皆無でも1呼び出しの走査量は一定)。
    // 完了時 (done=true) に初めて1つの UndoEntry としてコミットする。
    pub fn replace_all_chunk(
        &mut self,
        pat: &str,
        rep: &str,
        match_case: bool,
        budget: usize,
    ) -> Result<ReplaceChunkResult, String> {
        self.replace_all_chunk_with_options(
            pat,
            rep,
            DocSearchOptions::case_sensitive(match_case),
            budget,
        )
    }

    pub fn replace_all_chunk_with_options(
        &mut self,
        pat: &str,
        rep: &str,
        options: DocSearchOptions,
        budget: usize,
    ) -> Result<ReplaceChunkResult, String> {
        if options.use_regex || options.whole_word {
            crate::search::build_matcher(pat, options)?;
        }
        if self.is_view_only() || pat.is_empty() {
            return Ok(ReplaceChunkResult {
                done: true,
                count: 0,
                caret: PosC { line: 0, col: 0 },
                line_count: self.buf.line_count(),
            });
        }
        if !self.buf.is_index_complete() {
            self.buf.wait_for_index().map_err(|e| e.to_string())?;
        }
        let rep = normalize_newlines(rep);
        let result = search_replace::replace_all_chunk(
            &mut self.buf,
            &mut self.undo,
            &mut self.replace_progress,
            pat,
            &rep,
            options,
            budget,
        )?;
        if result.count > 0 {
            self.pending_merge = None;
            self.bump_edit_seq();
        }
        Ok(ReplaceChunkResult {
            done: result.done,
            count: result.count,
            caret: self.to_char(result.caret),
            line_count: self.buf.line_count(),
        })
    }

    // 進行中の全置換を打ち切り、ここまでの変更を1つの UndoEntry としてコミットする
    // (ユーザーがヒット数超過の確認ダイアログでキャンセルした場合など)。
    pub fn replace_all_cancel(&mut self) -> EditResult {
        let caret = search_replace::replace_all_cancel(&mut self.undo, &mut self.replace_progress);
        self.pending_merge = None;
        EditResult {
            caret: self.to_char(caret),
            line_count: self.buf.line_count(),
        }
    }

    // 保存。tempへ全量書出し後、排他とmmapを短時間だけ解放して差し替え、即座に再取得する。
    // 保存先が外部で変更されていた場合は本体を上書きせず、退避ファイルへ保存して知らせる。
}
