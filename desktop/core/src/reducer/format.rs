// The small pieces of ThreadbearCore that turn numbers into the words a
// transcript row shows: SafeNumbers.swift, RelativeTime.duration, CostText,
// TurnTokens and TokenText.
use serde_json::{json, Value};

/// `Int(checked:)`: rounding toward zero as `as` does, or nil where Swift's
/// `Int(_:)` would stop the app.
pub fn int_checked(value: f64) -> Option<i64> {
    if value.is_finite()
        && (-9_223_372_036_854_775_808.0..9_223_372_036_854_775_808.0).contains(&value)
    {
        Some(value as i64)
    } else {
        None
    }
}

/// `Int(saturating:)`. Rust's `as` already saturates and makes NaN 0.
pub fn int_saturating(value: f64) -> i64 {
    value as i64
}

/// `Double.wholeCount(atMost:)`: a whole, finite number from 0 up to `most`.
pub fn whole_count(value: f64, most: f64) -> Option<i64> {
    if value.is_finite() && value >= 0.0 && value <= most && value.trunc() == value {
        int_checked(value)
    } else {
        None
    }
}

/// 2^53 - 1, as `wholeCount` and `lenientInt` allow by default: every number
/// here comes from JavaScript.
pub const MAX_SAFE_INTEGER: f64 = 9_007_199_254_740_991.0;

/// `RelativeTime.duration`: "1m 12s", "850 ms", "2h 4m".
pub fn duration(milliseconds: f64) -> String {
    if milliseconds < 1000.0 {
        return format!("{} ms", int_saturating(milliseconds));
    }
    let total = int_saturating(milliseconds / 1000.0);
    if total < 60 {
        return format!("{total}s");
    }
    if total < 3600 {
        return format!("{}m {}s", total / 60, total % 60);
    }
    format!("{}h {}m", total / 3600, (total % 3600) / 60)
}

/// `CostText.format`: small models cost well under a cent a turn.
pub fn cost_text(cost: Option<f64>) -> Option<String> {
    let cost = cost.filter(|c| *c > 0.0)?;
    if cost >= 0.01 {
        Some(format!("${cost:.2}"))
    } else if cost >= 0.001 {
        Some(format!("${cost:.3}"))
    } else {
        Some("<$0.001".to_string())
    }
}

/// `usage.outputTokens` when it can be a provider token count: a whole,
/// finite number in the range JavaScript counts exactly. The footer's token
/// line stays lenient about what it draws; a bad count only has no rate.
pub fn output_token_count(usage: Option<&Value>) -> Option<i64> {
    whole_count(usage?.get("outputTokens")?.as_f64()?, MAX_SAFE_INTEGER)
}

/// Output tokens per second over the turn's whole measured elapsed time,
/// tool waits included. Both sides have to be usable: a positive finite
/// duration and a provider output count. A positive count divided down to
/// zero, or up to a non-finite rate, is left out rather than drawn as fact.
pub fn output_rate(duration_ms: f64, usage: Option<&Value>) -> Option<f64> {
    let output = output_token_count(usage)?;
    if !duration_ms.is_finite() || duration_ms <= 0.0 {
        return None;
    }
    let seconds = duration_ms / 1000.0;
    if !seconds.is_finite() || seconds <= 0.0 {
        return None;
    }
    let rate = output as f64 / seconds;
    if rate.is_finite() && (output == 0 || rate > 0.0) {
        Some(rate)
    } else {
        None
    }
}

/// The number part of the footer's rate, compact in the same shape as the
/// token counts: whole over 10, one decimal under it, and two under 1. A
/// positive rate that would round all the way to "0" is None: drawing it as
/// zero would say the model wrote nothing when it did.
pub fn output_rate_number(rate: f64) -> Option<String> {
    if !rate.is_finite() || rate < 0.0 {
        return None;
    }
    if rate == 0.0 {
        return Some("0".to_string());
    }
    let trim = |mut text: String| {
        while text.contains('.') && text.ends_with('0') {
            text.pop();
        }
        if text.ends_with('.') {
            text.pop();
        }
        text
    };
    if rate >= 10.0 {
        Some(int_checked(rate.round())?.to_string())
    } else if rate >= 1.0 {
        Some(trim(format!("{rate:.1}")))
    } else {
        let text = trim(format!("{rate:.2}"));
        (text != "0").then_some(text)
    }
}

/// `TurnTokens`, as far as the footer rows need: a stretch's footer adds up
/// its turns' tokens, and shows them as Claude's `usage` shape.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct TurnTokens {
    pub input: i64,
    pub output: i64,
    pub cache_read: i64,
    pub cache_write: i64,
}

impl TurnTokens {
    /// `TurnTokens(usage:)`. Claude's `{inputTokens, outputTokens,
    /// cacheReadTokens, cacheWriteTokens}`, or Codex's, whose inputTokens
    /// includes its cachedInputTokens. None with no tokens at all.
    pub fn from_usage(usage: Option<&Value>) -> Option<TurnTokens> {
        let usage = usage?.as_object()?;
        let count = |key: &str| {
            int_saturating(usage.get(key).and_then(Value::as_f64).unwrap_or(0.0)).max(0)
        };
        let (input, cache_read) = if usage.contains_key("cachedInputTokens") {
            let cached = count("cachedInputTokens");
            ((count("inputTokens") - cached).max(0), cached)
        } else {
            (count("inputTokens"), count("cacheReadTokens"))
        };
        let tokens = TurnTokens {
            input,
            output: count("outputTokens"),
            cache_read,
            cache_write: count("cacheWriteTokens"),
        };
        if tokens.read() > 0 || tokens.output > 0 {
            Some(tokens)
        } else {
            None
        }
    }

    /// Everything the model read, the cache included.
    pub fn read(self) -> i64 {
        self.input
            .saturating_add(self.cache_read)
            .saturating_add(self.cache_write)
    }

    /// Claude's shape, which `from_usage` reads back the same.
    pub fn usage(self) -> Value {
        json!({
            "inputTokens": self.input,
            "outputTokens": self.output,
            "cacheReadTokens": self.cache_read,
            "cacheWriteTokens": self.cache_write,
        })
    }

    /// The footer's tip (`TurnTokens.tip`): "1.7k tokens out, 381k in (337k
    /// cache reads, 44k cache writes, 16 uncached). $0.45 at API prices, not
    /// what a subscription charges."
    pub fn tip(self, cost_usd: Option<f64>) -> String {
        let parts: Vec<String> = [
            (self.cache_read, crate::tr!("cache reads")),
            (self.cache_write, crate::tr!("cache writes")),
            (self.input, crate::tr!("uncached")),
        ]
        .into_iter()
        .filter(|(n, _)| *n > 0)
        .map(|(n, what)| format!("{} {what}", short_tokens(n)))
        .collect();
        let mut text = crate::trf!(
            "{output} tokens out, {input} in",
            output = short_tokens(self.output),
            input = short_tokens(self.read())
        );
        if parts.len() > 1 {
            text += &format!(" ({})", parts.join(", "));
        }
        text.push('.');
        if let Some(cost) = cost_text(cost_usd) {
            text += &crate::trf!(
                " {cost} at API prices, not what a subscription charges.",
                cost = cost
            );
        }
        text
    }
}

/// A stretch's footer adds its turns up, each count saturating.
impl std::ops::Add for TurnTokens {
    type Output = TurnTokens;

    fn add(self, other: TurnTokens) -> TurnTokens {
        TurnTokens {
            input: self.input.saturating_add(other.input),
            output: self.output.saturating_add(other.output),
            cache_read: self.cache_read.saturating_add(other.cache_read),
            cache_write: self.cache_write.saturating_add(other.cache_write),
        }
    }
}

/// `UsageStatsMath.tokens`: 950, "1.7k", "381k", "4.2M".
pub fn short_tokens(n: i64) -> String {
    let value = n as f64;
    let short = |v: f64, suffix: &str| {
        let text = if v < 10. {
            format!("{v:.1}")
        } else {
            format!("{}", v.round() as i64)
        };
        format!("{}{suffix}", text.strip_suffix(".0").unwrap_or(&text))
    };
    if value >= 1e9 {
        short(value / 1e9, "B")
    } else if value >= 1e6 {
        short(value / 1e6, "M")
    } else if value >= 1e3 {
        short(value / 1e3, "k")
    } else {
        n.to_string()
    }
}

/// `TokenText.line`: "24,177 in (12,032 cached), 310 out, 120 reasoning",
/// from either provider's `usage`.
pub fn token_line(usage: Option<&Value>) -> Option<String> {
    let usage = usage?;
    let count = |key: &str| {
        usage
            .get(key)
            .and_then(Value::as_f64)
            .and_then(|v| whole_count(v, MAX_SAFE_INTEGER))
    };
    let mut parts = Vec::new();
    if let Some(input) = count("inputTokens") {
        let mut part = format!("{} in", thousands(input));
        if let Some(cached) = count("cachedInputTokens").or_else(|| count("cacheReadTokens")) {
            if cached > 0 {
                part.push_str(&format!(" ({} cached)", thousands(cached)));
            }
        }
        parts.push(part);
    }
    if let Some(written) = count("cacheWriteTokens") {
        if written > 0 {
            parts.push(format!("{} cache written", thousands(written)));
        }
    }
    if let Some(output) = count("outputTokens") {
        parts.push(format!("{} out", thousands(output)));
    }
    if let Some(reasoning) = count("reasoningTokens") {
        if reasoning > 0 {
            parts.push(format!("{} reasoning", thousands(reasoning)));
        }
    }
    if parts.is_empty() {
        None
    } else {
        Some(parts.join(", "))
    }
}

fn thousands(n: i64) -> String {
    let digits = n.unsigned_abs().to_string();
    let mut out = String::new();
    for (i, c) in digits.chars().rev().enumerate() {
        if i > 0 && i % 3 == 0 {
            out.push(',');
        }
        out.push(c);
    }
    let body: String = out.chars().rev().collect();
    if n < 0 {
        format!("-{body}")
    } else {
        body
    }
}

#[cfg(test)]
mod tip_tests {
    use super::*;

    #[test]
    fn the_footer_tip_breaks_the_tokens_out_with_the_dollars() {
        let t = TurnTokens {
            input: 16,
            output: 1_700,
            cache_read: 337_000,
            cache_write: 44_000,
        };
        assert_eq!(t.tip(Some(0.45)), "1.7k tokens out, 381k in (337k cache reads, 44k cache writes, 16 uncached). $0.45 at API prices, not what a subscription charges.");
        let plain = TurnTokens {
            input: 900,
            output: 40,
            ..TurnTokens::default()
        };
        assert_eq!(
            plain.tip(None),
            "40 tokens out, 900 in.",
            "one kind of input isn't broken out"
        );
    }
}

#[cfg(test)]
mod rate_tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn output_rate_divides_raw_output_tokens_by_elapsed_seconds() {
        let usage = json!({"inputTokens": 900, "outputTokens": 300});
        assert_eq!(output_rate(12_000.0, Some(&usage)), Some(25.0));
        assert_eq!(output_rate(1_500.0, Some(&usage)), Some(200.0));
        let silent = json!({"outputTokens": 0});
        assert_eq!(output_rate(12_000.0, Some(&silent)), Some(0.0));
    }

    #[test]
    fn output_rate_needs_a_strictly_counted_output_token_count() {
        assert_eq!(
            output_token_count(Some(&json!({"outputTokens": 310}))),
            Some(310)
        );
        for usage in [
            json!({}),
            json!({"outputTokens": null}),
            json!({"outputTokens": true}),
            json!({"outputTokens": "310"}),
            json!({"outputTokens": -1}),
            json!({"outputTokens": 310.5}),
            json!({"outputTokens": 1e16}),
        ] {
            assert_eq!(output_token_count(Some(&usage)), None, "{usage}");
            assert_eq!(output_rate(1_000.0, Some(&usage)), None, "{usage}");
        }
    }

    #[test]
    fn output_rate_rejects_unusable_durations_and_rates() {
        let usage = json!({"outputTokens": 100});
        for duration in [0.0, -1.0, f64::NAN, f64::INFINITY, f64::NEG_INFINITY] {
            assert_eq!(output_rate(duration, Some(&usage)), None, "{duration}");
        }
        let most = json!({"outputTokens": MAX_SAFE_INTEGER});
        assert_eq!(output_rate(1e-300, Some(&most)), None);
    }

    #[test]
    fn output_rate_numbers_stay_compact_without_rounding_life_down_to_zero() {
        assert_eq!(output_rate_number(25.8).as_deref(), Some("26"));
        assert_eq!(output_rate_number(9.94).as_deref(), Some("9.9"));
        assert_eq!(output_rate_number(1.0).as_deref(), Some("1"));
        assert_eq!(output_rate_number(0.249).as_deref(), Some("0.25"));
        assert_eq!(output_rate_number(0.2).as_deref(), Some("0.2"));
        assert_eq!(output_rate_number(0.0).as_deref(), Some("0"));
        assert_eq!(output_rate_number(0.004), None);
        assert_eq!(output_rate_number(-0.1), None);
        assert_eq!(output_rate_number(f64::NAN), None);
        assert_eq!(output_rate_number(f64::INFINITY), None);
    }
}
