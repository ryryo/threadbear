use threadbear_core::i18n::{interpolate, LanguageSetting, Locale};

#[test]
fn follows_the_first_supported_system_language() {
    assert_eq!(
        LanguageSetting::System.resolve(["zh-Hant", "ja-JP", "en-US"]),
        Locale::Japanese
    );
    assert_eq!(
        LanguageSetting::System.resolve([" EN_us ", "ja"]),
        Locale::English
    );
    assert_eq!(
        LanguageSetting::System.resolve(["zh-Hant", "unknown"]),
        Locale::English
    );
    assert_eq!(LanguageSetting::Japanese.resolve(["en"]), Locale::Japanese);
    assert_eq!(LanguageSetting::English.resolve(["ja"]), Locale::English);
    assert_eq!(
        LanguageSetting::parse("unknown").unwrap_or_default(),
        LanguageSetting::System
    );
}

#[test]
fn fallback_and_formatting_preserve_english_and_caller_data() {
    assert_eq!(
        Locale::Japanese.message("Never translated", "Never translated"),
        "Never translated"
    );
    assert_eq!(Locale::English.message("General", "General"), "General");
    assert_eq!(
        interpolate(
            "{name} / {pid} / {missing}",
            &[("name", &"{pid}"), ("pid", &12345)]
        ),
        "{pid} / 12345 / {missing}"
    );
    assert_eq!(
        threadbear_core::trn!("{count} thread", "{count} threads", 1),
        "1 thread"
    );
    assert_eq!(
        threadbear_core::trn!("{count} thread", "{count} threads", 12345),
        "12345 threads"
    );
}

#[test]
fn japanese_catalog_resolves_context_and_unmarked_input_can_stay_english() {
    assert_eq!(Locale::Japanese.message("General", "General"), "一般");
    assert_eq!(
        Locale::Japanese.message("closes a window\u{4}Close", "Close"),
        "閉じる"
    );
    assert_eq!(Locale::Japanese.message("Close", "Close"), "Close");
}

#[test]
fn japanese_activity_bar_labels_are_short_without_renaming_the_librarian() {
    assert_eq!(
        Locale::Japanese.message("sidebar view\u{4}Scheduled", "Scheduled"),
        "スケジュール"
    );
    assert_eq!(
        Locale::Japanese.message("activity bar\u{4}Librarian", "Librarian"),
        "ライブラリ"
    );
    assert_eq!(
        Locale::Japanese.message("Librarian", "Librarian"),
        "ライブラリアン"
    );
    assert_eq!(Locale::Japanese.message("Updates", "Updates"), "更新");
    assert_eq!(
        Locale::English.message("sidebar view\u{4}Scheduled", "Scheduled"),
        "Scheduled"
    );
    assert_eq!(
        Locale::English.message("activity bar\u{4}Librarian", "Librarian"),
        "Librarian"
    );
    assert_eq!(
        Locale::English.message("Librarian", "Librarian"),
        "Librarian"
    );
    assert_eq!(Locale::English.message("Updates", "Updates"), "Updates");
}

#[test]
fn japanese_output_rate_copy_keeps_the_number_slot_and_explains_the_average() {
    let rate_key = "~{rate} tok/s";
    assert_eq!(
        interpolate(
            Locale::Japanese.message(rate_key, rate_key),
            &[("rate", &"21")]
        ),
        "約21 tok/s"
    );
    let tip_key = "The rate averages the output tokens over the full measured elapsed time of the turn, including waits for tools. The token count may include output not shown in the transcript.";
    let tip = Locale::Japanese.message(tip_key, tip_key);
    assert!(tip.contains("ターン全体の経過時間"), "{tip}");
    assert!(tip.contains("ツールの待ち時間"), "{tip}");
    assert!(tip.contains("表示されない出力"), "{tip}");
}
