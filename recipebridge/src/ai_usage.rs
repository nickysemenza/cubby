//! AI-usage accounting for gateway calls (`ai-usage`): the Worker's gateway
//! forwarder records each call's provider and tokens directly from the
//! provider response JSON (OpenAI Responses/Chat, Anthropic Messages, Google
//! Gemini, and Workers AI) with zero `cookbook` crate dependency. Pricing is
//! TypeScript's (`models.dev`), not Rust's.

use serde::{Deserialize, Serialize};
use serde_json::Value;
#[cfg(feature = "wasm")]
use tsify_next::Tsify;
#[cfg(feature = "wasm")]
use wasm_bindgen::prelude::*;

/// Token counts for one model call.
#[derive(Serialize, Deserialize, Debug, Clone, Copy, PartialEq, Eq)]
#[cfg_attr(feature = "wasm", derive(Tsify), tsify(into_wasm_abi))]
pub struct WUsage {
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub cache_read_input_tokens: u64,
    pub cache_creation_input_tokens: u64,
    pub reasoning_tokens: u64,
}

/// What a host records per gateway call: the provider and the token usage.
#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "wasm", derive(Tsify), tsify(into_wasm_abi))]
pub struct WGatewayCallUsage {
    pub provider: String,
    pub usage: WUsage,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Provider {
    Anthropic,
    OpenAi,
    GoogleAiStudio,
    WorkersAi,
}

impl Provider {
    fn as_str(self) -> &'static str {
        match self {
            Provider::Anthropic => "anthropic",
            Provider::OpenAi => "openai",
            Provider::GoogleAiStudio => "google-ai-studio",
            Provider::WorkersAi => "workers-ai",
        }
    }
}

fn is_openai_o_series(lower: &str) -> bool {
    for prefix in ["o1", "o3", "o4"] {
        if let Some(rest) = lower.strip_prefix(prefix)
            && (rest.is_empty() || rest.starts_with('-') || rest.starts_with('.'))
        {
            return true;
        }
    }
    false
}

/// Infer the gateway provider from a bare or provider-prefixed model id.
/// Unknown ids return `None` so unrecognized models are never mis-attributed.
fn provider_for_model(model: &str) -> Option<Provider> {
    let lower = model.trim().to_ascii_lowercase();
    if lower.is_empty() {
        return None;
    }
    if lower.starts_with("anthropic/")
        || lower.starts_with("claude-")
        || lower.starts_with("claude-cli/")
    {
        return Some(Provider::Anthropic);
    }
    if lower.starts_with("openai/")
        || lower.starts_with("gpt-")
        || lower.starts_with("chatgpt-")
        || lower.starts_with("codex-cli/")
        || is_openai_o_series(&lower)
    {
        return Some(Provider::OpenAi);
    }
    if lower.starts_with("google-ai-studio/")
        || lower.starts_with("google/")
        || lower.starts_with("gemini-")
    {
        return Some(Provider::GoogleAiStudio);
    }
    if lower.starts_with("workers-ai/") || lower.starts_with("@cf/") {
        return Some(Provider::WorkersAi);
    }
    None
}

fn u64_field(obj: &Value, key: &str) -> u64 {
    obj.get(key).and_then(Value::as_u64).unwrap_or(0)
}

fn nested_u64_field(obj: &Value, parent: &str, key: &str) -> u64 {
    obj.get(parent)
        .and_then(|inner| inner.get(key))
        .and_then(Value::as_u64)
        .unwrap_or(0)
}

fn parse_anthropic_usage(usage: &Value) -> WUsage {
    WUsage {
        input_tokens: u64_field(usage, "input_tokens"),
        output_tokens: u64_field(usage, "output_tokens"),
        cache_read_input_tokens: u64_field(usage, "cache_read_input_tokens"),
        cache_creation_input_tokens: u64_field(usage, "cache_creation_input_tokens"),
        reasoning_tokens: 0,
    }
}

fn parse_openai_chat_usage(usage: &Value) -> WUsage {
    let cached = nested_u64_field(usage, "prompt_tokens_details", "cached_tokens");
    WUsage {
        input_tokens: u64_field(usage, "prompt_tokens").saturating_sub(cached),
        output_tokens: u64_field(usage, "completion_tokens"),
        cache_read_input_tokens: cached,
        cache_creation_input_tokens: 0,
        reasoning_tokens: nested_u64_field(usage, "completion_tokens_details", "reasoning_tokens"),
    }
}

fn parse_openai_responses_usage(usage: &Value) -> WUsage {
    let cached = nested_u64_field(usage, "input_tokens_details", "cached_tokens");
    let written = nested_u64_field(usage, "input_tokens_details", "cache_write_tokens");
    WUsage {
        input_tokens: u64_field(usage, "input_tokens")
            .saturating_sub(cached.saturating_add(written)),
        output_tokens: u64_field(usage, "output_tokens"),
        cache_read_input_tokens: cached,
        cache_creation_input_tokens: written,
        reasoning_tokens: nested_u64_field(usage, "output_tokens_details", "reasoning_tokens"),
    }
}

fn parse_gemini_usage_metadata(meta: &Value) -> WUsage {
    let cached = u64_field(meta, "cachedContentTokenCount");
    WUsage {
        input_tokens: u64_field(meta, "promptTokenCount").saturating_sub(cached),
        output_tokens: u64_field(meta, "candidatesTokenCount"),
        cache_read_input_tokens: cached,
        cache_creation_input_tokens: 0,
        reasoning_tokens: u64_field(meta, "thoughtsTokenCount"),
    }
}

fn usage_from_response(provider: Provider, value: &Value) -> Option<WUsage> {
    if let Some(usage) = value.get("usage").filter(|v| v.is_object()) {
        // OpenAI Chat Completions and `/compat/chat/completions` (Google, Workers AI)
        // carry `prompt_tokens` / `completion_tokens`.
        if usage.get("prompt_tokens").is_some() || usage.get("completion_tokens").is_some() {
            return Some(parse_openai_chat_usage(usage));
        }
        return Some(match provider {
            Provider::Anthropic => parse_anthropic_usage(usage),
            Provider::OpenAi => parse_openai_responses_usage(usage),
            Provider::GoogleAiStudio | Provider::WorkersAi => parse_openai_chat_usage(usage),
        });
    }

    if provider == Provider::GoogleAiStudio
        && let Some(meta) = value.get("usageMetadata").filter(|v| v.is_object())
    {
        return Some(parse_gemini_usage_metadata(meta));
    }

    None
}

/// Usage from a raw provider response body; `None` for an unknown model
/// or a body without usage.
#[cfg_attr(feature = "wasm", wasm_bindgen)]
pub fn gateway_call_usage(model: &str, body: &str) -> Option<WGatewayCallUsage> {
    let provider = provider_for_model(model)?;
    let value: Value = serde_json::from_str(body).ok()?;
    let usage = usage_from_response(provider, &value)?;
    Some(WGatewayCallUsage {
        provider: provider.as_str().to_string(),
        usage,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_usage_from_a_compat_chat_body() {
        let call = gateway_call_usage(
            "gemini-2.5-flash",
            r#"{"usage":{"prompt_tokens":10,"completion_tokens":3}}"#,
        )
        .unwrap();
        assert_eq!(call.provider, "google-ai-studio");
        assert_eq!((call.usage.input_tokens, call.usage.output_tokens), (10, 3));
        assert!(gateway_call_usage("no-such-model", "{}").is_none());
    }

    #[test]
    fn parses_openai_responses_usage() {
        let call = gateway_call_usage(
            "gpt-6-luna",
            r#"{"usage":{"input_tokens":100,"output_tokens":9,"input_tokens_details":{"cached_tokens":10,"cache_write_tokens":5},"output_tokens_details":{"reasoning_tokens":4}}}"#,
        )
        .unwrap();
        assert_eq!(call.provider, "openai");
        assert_eq!(
            call.usage,
            WUsage {
                input_tokens: 85,
                output_tokens: 9,
                cache_read_input_tokens: 10,
                cache_creation_input_tokens: 5,
                reasoning_tokens: 4,
            }
        );
    }

    #[test]
    fn parses_openai_chat_usage() {
        let call = gateway_call_usage(
            "gpt-6-luna",
            r#"{"usage":{"prompt_tokens":100,"completion_tokens":7,"prompt_tokens_details":{"cached_tokens":40},"completion_tokens_details":{"reasoning_tokens":2}}}"#,
        )
        .unwrap();
        assert_eq!(call.provider, "openai");
        assert_eq!(
            call.usage,
            WUsage {
                input_tokens: 60,
                output_tokens: 7,
                cache_read_input_tokens: 40,
                cache_creation_input_tokens: 0,
                reasoning_tokens: 2,
            }
        );
    }

    #[test]
    fn parses_anthropic_messages_usage() {
        let call = gateway_call_usage(
            "claude-haiku-4-5",
            r#"{"usage":{"input_tokens":10,"output_tokens":5,"cache_read_input_tokens":3,"cache_creation_input_tokens":2}}"#,
        )
        .unwrap();
        assert_eq!(call.provider, "anthropic");
        assert_eq!(
            call.usage,
            WUsage {
                input_tokens: 10,
                output_tokens: 5,
                cache_read_input_tokens: 3,
                cache_creation_input_tokens: 2,
                reasoning_tokens: 0,
            }
        );
    }

    #[test]
    fn parses_native_google_gemini_usage_metadata() {
        let call = gateway_call_usage(
            "gemini-2.5-flash",
            r#"{"usageMetadata":{"promptTokenCount":50,"candidatesTokenCount":12,"cachedContentTokenCount":20,"thoughtsTokenCount":6}}"#,
        )
        .unwrap();
        assert_eq!(call.provider, "google-ai-studio");
        assert_eq!(
            call.usage,
            WUsage {
                input_tokens: 30,
                output_tokens: 12,
                cache_read_input_tokens: 20,
                cache_creation_input_tokens: 0,
                reasoning_tokens: 6,
            }
        );
    }

    #[test]
    fn parses_workers_ai_usage_and_rejects_missing_usage() {
        let call = gateway_call_usage(
            "@cf/zai-org/glm-5.3-flash",
            r#"{"usage":{"prompt_tokens":25,"completion_tokens":8}}"#,
        )
        .unwrap();
        assert_eq!(call.provider, "workers-ai");
        assert_eq!((call.usage.input_tokens, call.usage.output_tokens), (25, 8));

        assert!(gateway_call_usage("gpt-6-luna", "{}").is_none());
        assert!(gateway_call_usage("gpt-6-luna", r#"{"usage":null}"#).is_none());
        assert!(gateway_call_usage("no-such-model", r#"{"usage":{"input_tokens":1}}"#).is_none());
    }
}
