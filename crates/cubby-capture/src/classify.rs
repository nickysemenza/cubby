//! Generic page inspection: what a page bundle read by the extension's
//! `compactPageBundle` is, which order it names, and what it can tell Cubby,
//! for any store. A line-for-line port of `apps/chrome/src/inspect.ts`.
//!
//! Order identity is ranked, strongest first: JSON-LD `Order.orderNumber`; a
//! labeled heading or line (`Order #501234`) or the page title; an order-id
//! query parameter the page also shows. A query parameter the page does not
//! show, or a path id, is only a weak candidate. Two different strong order
//! numbers on one page are a conflict. An opaque detail path naming another
//! id is a navigation locator, kept apart as `orderLocatorUrl`.

use crate::order_id::{
    add_order_id, extract_order_numbers, normalize_order_key, plausible_order_id,
};
use crate::redact::{decode_strict, secret_value};
use crate::{js, lazy_regex};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::sync::LazyLock;
use url::Url;

#[cfg(feature = "wasm")]
use tsify_next::Tsify;

/// One visible table.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[cfg_attr(feature = "wasm", derive(Tsify))]
#[serde(default)]
pub struct BundleTable {
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "wasm", tsify(optional))]
    pub caption: Option<String>,
    pub rows: Vec<Vec<String>>,
}

/// One order card or row of an order list, with its own detail link.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "wasm", derive(Tsify))]
#[serde(default, rename_all = "camelCase")]
pub struct BundleOrderRow {
    pub order_id: String,
    pub detail_url: String,
    #[cfg_attr(feature = "wasm", tsify(optional))]
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub conflicting_detail: bool,
}

/// An order-number query parameter of the page URL.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[cfg_attr(feature = "wasm", derive(Tsify))]
#[serde(default)]
pub struct QueryOrderId {
    pub value: String,
    /// Whether the page also shows it.
    pub shown: bool,
}

/// One block from `PageBundle.evidenceDoc`, used for collapsed cues and item facts.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[cfg_attr(feature = "wasm", derive(Tsify))]
#[serde(default, rename_all = "camelCase")]
pub struct BundleEvidenceBlock {
    pub text: String,
    #[cfg_attr(feature = "wasm", tsify(optional))]
    pub group_id: Option<String>,
    #[cfg_attr(feature = "wasm", tsify(optional))]
    pub link_ids: Vec<String>,
    #[cfg_attr(feature = "wasm", tsify(optional))]
    pub image_ids: Vec<String>,
    pub collapsed: bool,
    pub priced: bool,
}

/// One indexed link in `PageBundle.evidenceDoc`.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[cfg_attr(feature = "wasm", derive(Tsify))]
#[serde(default, rename_all = "camelCase")]
pub struct BundleEvidenceLink {
    pub id: String,
    pub href: String,
    #[cfg_attr(feature = "wasm", tsify(optional))]
    pub group_id: Option<String>,
}

/// One indexed image in `PageBundle.evidenceDoc`.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[cfg_attr(feature = "wasm", derive(Tsify))]
#[serde(default, rename_all = "camelCase")]
pub struct BundleEvidenceImage {
    pub id: String,
    pub url: String,
    #[cfg_attr(feature = "wasm", tsify(optional))]
    pub group_id: Option<String>,
}

/// View of `PageBundle.evidenceDoc` needed for client classification and fingerprinting.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[cfg_attr(feature = "wasm", derive(Tsify))]
#[serde(default, rename_all = "camelCase")]
pub struct BundleEvidenceDoc {
    pub blocks: Vec<BundleEvidenceBlock>,
    #[cfg_attr(feature = "wasm", tsify(optional))]
    pub links: Vec<BundleEvidenceLink>,
    #[cfg_attr(feature = "wasm", tsify(optional))]
    pub images: Vec<BundleEvidenceImage>,
}

/// Structural provenance measured by the DOM reader so passive receipt
/// eligibility can distinguish a genuine primary receipt from an inbox, feed,
/// search list or unrelated table row without site blocklists.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[cfg_attr(feature = "wasm", derive(Tsify))]
#[serde(default, rename_all = "camelCase")]
pub struct BundlePassiveContext {
    /// Order IDs extracted from primary headings or a primary receipt region.
    pub primary_order_ids: Vec<String>,
    /// True when the page looks like a multi-record inbox, message list, feed,
    /// activity table or search-results view.
    pub multi_record_view: bool,
    /// A printed total label, independent of structured metadata.
    pub has_total_line: bool,
    /// True when the primary region contains completed-transaction language,
    /// placed/order date, fulfillment status, or a subtotal/tax/total summary.
    pub has_transaction_context: bool,
}

/// Deterministic passive-browsing eligibility decision.
/// Generic `PageInspection.kind` still serves explicit saves and Pi runs.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "wasm", derive(Tsify))]
#[serde(tag = "action", rename_all = "camelCase")]
pub enum PassiveDecision {
    Capture {
        #[serde(rename = "orderId")]
        order_id: String,
        basis: String,
    },
    Suggest {
        reason: String,
    },
    Ignore {
        reason: String,
    },
}

impl Default for PassiveDecision {
    fn default() -> Self {
        Self::Ignore {
            reason: "not_a_receipt".to_owned(),
        }
    }
}

/// The post-DOM part of a page bundle that inspection reads. Unknown fields
/// (compact text, recipe HTML, links) are ignored.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[cfg_attr(feature = "wasm", derive(Tsify))]
#[serde(default, rename_all = "camelCase")]
pub struct PageBundle {
    pub page_url: String,
    pub title: String,
    #[cfg_attr(feature = "wasm", tsify(optional))]
    pub headings: Vec<String>,
    /// What the page itself suggests: order, product, recipe, pdf or page.
    pub kind: String,
    pub compact_text: String,
    pub tables: Vec<BundleTable>,
    #[cfg_attr(feature = "wasm", tsify(type = "unknown[]"))]
    pub json_ld: Vec<Value>,
    #[cfg_attr(feature = "wasm", tsify(type = "Record<string, string>"))]
    pub identifiers: Map<String, Value>,
    pub lines: Vec<String>,
    pub has_item_row: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "wasm", tsify(optional))]
    pub evidence_doc: Option<BundleEvidenceDoc>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "wasm", tsify(optional))]
    pub passive_context: Option<BundlePassiveContext>,
    pub order_rows: Vec<BundleOrderRow>,
    pub query_order_ids: Vec<QueryOrderId>,
    pub challenge: bool,
    pub checkout_form: bool,
}

/// A product identifier as the clip contract takes it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "wasm", derive(Tsify))]
pub struct ProductIdentifier {
    pub kind: String,
    pub value: String,
}

/// Normalized facts of one priced item group for client receipt fingerprinting.
/// Never carries positional IDs (`b#`, `g#`, `L#`, `I#`) so unrelated DOM shifts
/// or banners cannot invalidate the fingerprint.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "wasm", derive(Tsify))]
#[serde(default, rename_all = "camelCase")]
pub struct ItemGroupFact {
    pub text: String,
    pub links: Vec<String>,
    pub images: Vec<String>,
}

/// What a page is and what it can tell Cubby.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "wasm", derive(Tsify))]
#[serde(default, rename_all = "camelCase")]
pub struct PageInspection {
    /// pdf, recipe, order, order_list, product or page.
    pub kind: String,
    pub title: String,
    /// The single unambiguous strong order number.
    #[cfg_attr(feature = "wasm", tsify(type = "string | null"))]
    pub order_id: Option<String>,
    /// Strong order numbers, strongest first; more than one is a conflict.
    pub strong_order_ids: Vec<String>,
    pub conflicting_order_ids: bool,
    /// Up to 5 order numbers, strongest first, for Cubby's context lookup.
    pub candidate_order_ids: Vec<String>,
    /// The opaque same-origin detail URL, origin and path only.
    #[cfg_attr(feature = "wasm", tsify(type = "string | null"))]
    pub order_locator_url: Option<String>,
    pub identifiers: Vec<ProductIdentifier>,
    /// Whether the page contains at least one priced order-item row.
    pub has_item_row: bool,
    /// Normalized priced-group facts (order pages only) for receipt fingerprinting.
    pub item_facts: Vec<ItemGroupFact>,
    /// Same-row order numbers and detail links of an order list.
    pub visible_orders: Vec<BundleOrderRow>,
    /// The order's printed total.
    #[cfg_attr(feature = "wasm", tsify(type = "number | null"))]
    pub total: Option<f64>,
    /// The page's store host, without a leading `www.`.
    #[cfg_attr(feature = "wasm", tsify(type = "string | null"))]
    pub store_host: Option<String>,
    /// Refund, return, cancellation, adjustment and status lines, normalized.
    pub status_cues: Vec<String>,
    /// Every JSON-LD Order's and Invoice's facts.
    #[cfg_attr(feature = "wasm", tsify(type = "unknown[]"))]
    pub order_facts: Vec<Value>,
    /// The page reads as a finished receipt: lines, an Order, or a total.
    pub receipt_signals: bool,
    /// Deterministic passive-browsing action (`capture`, `suggest`, or `ignore`).
    pub passive_decision: PassiveDecision,
    pub challenge: bool,
    pub checkout_form: bool,
}

/// The settlement and lifecycle cues a page's text and JSON-LD carry.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "wasm", derive(Tsify))]
#[serde(rename_all = "camelCase")]
pub struct SettlementCues {
    /// Cue kinds in a fixed order: refund, return, cancel, void, chargeback,
    /// split_tender, gift_card, store_credit, points, adjustment, status.
    pub cues: Vec<String>,
    /// A lifecycle, refund or tender word a clean receipt never carries
    /// (Cubby's page-conflict cue); `status` alone never sets it.
    pub conflict: bool,
}

/// A line about what happened to the order after it was placed.
pub(crate) const STATUS_CUE_SOURCE: &str = r"(?i)(?-u:\b)(?:refund(?:ed|s)?|return(?:ed|s)?|cancel(?:l?ed|lations?)?|void(?:ed)?|charge ?back|gift ?cards?|e-?gift|store ?credit|split (?:payment|tender)|promo(?:tional)? credit|reward points|points (?:applied|redeemed)|balance (?:applied|used)|additional charges?|price adjustment|substitut(?:ed|ion)|adjust(?:ed|ment)s?|credit(?:ed)?|replace(?:d|ment)|status|shipped|delivered|partially)(?-u:\b)";
lazy_regex!(STATUS_CUE, STATUS_CUE_SOURCE);

/// Boilerplate store policy phrases that appear on normal receipts and are not
/// active settlement conflicts on the order. Never strips `"order cancellation"`
/// globally (so `"Order cancellation confirmed"` still holds); site navigation
/// and footers are excluded at the DOM reader instead.
pub(crate) const BOILERPLATE_CONFLICT_SOURCE: &str = r"(?i)(?-u:\b)(?:(?:refund|return|cancellation)s?[ \t]+polic(?:y|ies)|no[ \t]+(?:refunds?|returns?(?:[ \t]+or[ \t]+exchanges?)?(?:[ \t]+(?:accepted|allowed|permitted))?)|non-?refundable|(?:will|shall|may)[ \t]+not[ \t]+be[ \t]+refunded|(?:eligible|qualify|qualifies)[ \t]+for[ \t]+a[ \t]+(?:full[ \t]+)?refund|full[ \t]+refund[ \t]+(?:if|when|within)|money-?back[ \t]+guarantee|buyer[ \t]+protection|request[ \t]+a[ \t]+return)(?-u:\b)";
lazy_regex!(BOILERPLATE_CONFLICT, BOILERPLATE_CONFLICT_SOURCE);

/// Points that paid: "points used", or their own row with money taken off,
/// "Rewards Points: -$5.00". Points earned, a row of zero and a discount for
/// members ("Reward Savings -$4.00") do not match.
macro_rules! points_paid {
    () => {
        r"(?:points|pts|rewards) (?:applied|used|redeemed)|(?:rewards?|points|pts)(?:[ \t]+(?:points|pts|credits?|payment|redemption))*(?:[ \t]*\([^)\n]{0,30}\))?[ \t]*:?[ \t\n\u{a0}]*(?:[-−–(][ \t]*(?:US|CA|AU)?[$€£]|(?:US|CA|AU)?[$€£][ \t]*[-−–])[ \t]*[0-9,.]*[1-9][0-9]*"
    };
}

/// Lifecycle, refund and tender words a receipt page should not carry clean.
/// Matches singular `gift card` as well as plural `gift cards` when followed
/// by a payment/redemption verb or a monetary amount (`Gift Cards: -$5.00`),
/// while letting bare plural site-nav links like `"Gift Cards"` pass clean.
pub(crate) const PAGE_CONFLICT_SOURCE: &str = concat!(
    r"(?i)(?-u:\b)(?:cancel(?:l)?ed|cancellations?|refund(?:ed|s)?|returned|returns? (?:started|initiated|received|processed)|void(?:ed)?|charge ?back|gift ?card|gift ?cards(?:[ \t]+(?:applied|used|redeemed|balance|payment|credit)|[ \t]*:?[ \t]*-?[ \t]*(?:(?:[$€£]|(?:US|CA|AU)\$)[ \t]*[0-9]+|[0-9][0-9,]*\.[0-9]{2}))|e-?gift|store ?credit|split (?:payment|tender)|promo(?:tional)? credit|reward points|",
    points_paid!(),
    r"|balance (?:applied|used)|additional charges?|price adjustment)(?-u:\b)"
);
lazy_regex!(PAGE_CONFLICT, PAGE_CONFLICT_SOURCE);

/// Each cue kind and the words that print it.
static CUE_KINDS: LazyLock<Vec<(&'static str, crate::StaticRegex)>> = LazyLock::new(|| {
    [
        ("refund", r"refund(?:ed|s)?"),
        ("return", r"return(?:ed|s)?"),
        ("cancel", r"cancel(?:l?ed|lations?)?"),
        ("void", r"void(?:ed)?"),
        ("chargeback", r"charge ?back"),
        ("split_tender", r"split (?:payment|tender)"),
        ("gift_card", r"gift ?cards?|e-?gift"),
        ("store_credit", r"store ?credit|promo(?:tional)? credit|credit(?:ed)?"),
        (
            "points",
            concat!(r"reward points|", points_paid!(), r"|balance (?:applied|used)"),
        ),
        (
            "adjustment",
            r"additional charges?|price adjustment|substitut(?:ed|ion)|adjust(?:ed|ment)s?|replace(?:d|ment)",
        ),
        ("status", r"status|shipped|delivered|partially"),
    ]
    .into_iter()
    .map(|(kind, words)| (kind, crate::pattern(&format!(r"(?i)(?-u:\b)(?:{words})(?-u:\b)"))))
    .collect()
});

/// A printed `Total` line: sign and amount.
pub(crate) static TOTAL_LINE_SOURCE: LazyLock<String> = LazyLock::new(|| {
    let ws = js::WS;
    format!(
        r"(?i)^(?:order[{ws}]+|grand[{ws}]+)?total(?:[{ws}]+(?:\(?paid\)?))?[{ws}]*:?[{ws}]*(?:USD[{ws}]*)?(-?)[{ws}]*[$€£]?[{ws}]*([0-9][0-9,]*\.[0-9]{{2}})"
    )
});
lazy_regex!(TOTAL_LINE, *TOTAL_LINE_SOURCE);
pub(crate) const TOTAL_LABEL_ONLY_SOURCE: &str =
    r"(?i)^(?:order[ \t]+|grand[ \t]+)?total(?:[ \t]+\(?paid\)?)?[ \t]*:?$";
lazy_regex!(TOTAL_LABEL_ONLY, TOTAL_LABEL_ONLY_SOURCE);
pub(crate) const MONEY_ONLY_SOURCE: &str = r"^(?:USD[ \t]*)?(-?)[ \t]*[$€£]?[ \t]*([0-9][0-9,]*\.[0-9]{2})(?:[ \t]*(?:USD|EUR|GBP|CAD|AUD))?$";
lazy_regex!(MONEY_ONLY, MONEY_ONLY_SOURCE);
lazy_regex!(
    LIST_PATH,
    r"(?i)/(?:orders?|order-history|purchases|purchase-history)/?$|/account/?$"
);
lazy_regex!(
    IDENTITY_PARAM,
    r"(?i)^(?:id|order|orderid|order_id|ordernumber|order_number|number|code)$"
);
lazy_regex!(PATH_ID, r"/orders?/([A-Za-z0-9-]{3,64})/?$");
lazy_regex!(
    ORDER_URL_HINT,
    r"(?i)/(?:orders?|receipts?|invoices?|purchases?|thank[-_]?you|confirmation|order-confirmation|order-details?)(?:/|$)"
);
lazy_regex!(
    RECEIPT_TITLE_HINT,
    r"(?i)(?-u:\b)(?:order|receipt|invoice|confirmation|thank you|thanks for your order|purchase)(?-u:\b)"
);
lazy_regex!(
    ORDER_CONFIRMATION_PATH_HINT,
    r"(?i)order[-_]?(?:confirmation|confirmed|complete|received|success)|checkout/(?:complete|success|confirmation|thank)|thank-?you"
);
lazy_regex!(
    ORDER_CONFIRMATION_TITLE_HINT,
    r"(?i)order (?:confirmed|confirmation|received|complete)|thank you for your (?:order|purchase)|your receipt"
);
lazy_regex!(
    MULTI_RECORD_TITLE_HINT,
    r"(?i)(?-u:\b)(?:inbox|webmail|messages?|unread|threads?|search results|transactions?|activity|statements?)(?-u:\b)"
);
lazy_regex!(TYPE_PREFIX, format!("^{}*[/:#]", js::DOT));
lazy_regex!(SCHEMA_PREFIX, r"^https?://(?:www\.)?schema\.org/");

/// JSON-LD fields followed into nested nodes.
const NESTED: [&str; 4] = ["@graph", "mainEntity", "partOfInvoice", "referencesOrder"];

/// Fields of a JSON-LD order that say what was bought, paid and changed.
const ORDER_FACT_FIELDS: [&str; 35] = [
    "@type",
    "@id",
    "@value",
    "orderNumber",
    "confirmationNumber",
    "orderDate",
    "orderStatus",
    "orderItemStatus",
    "orderItemNumber",
    "orderQuantity",
    "orderedItem",
    "itemOffered",
    "acceptedOffer",
    "paymentMethod",
    "paymentStatus",
    "paymentDueDate",
    "price",
    "totalPrice",
    "priceCurrency",
    "currency",
    "value",
    "totalPaymentDue",
    "priceSpecification",
    "discount",
    "discountCurrency",
    "orderDelivery",
    "deliveryStatus",
    "name",
    "alternateName",
    "url",
    "sku",
    "seller",
    "merchant",
    "partOfInvoice",
    "referencesOrder",
];

/// Every `orderNumber` / `confirmationNumber` of a node tree, plausible only.
fn json_ld_order_numbers(node: &Value, found: &mut Vec<String>, depth: usize) {
    if depth > 8 {
        return;
    }
    match node {
        Value::Array(items) => {
            for item in items {
                json_ld_order_numbers(item, found, depth + 1);
            }
        }
        Value::Object(record) => {
            for field in ["orderNumber", "confirmationNumber"] {
                let values: Vec<&Value> = match record.get(field) {
                    Some(Value::Array(items)) => items.iter().collect(),
                    Some(value) => vec![value],
                    None => vec![],
                };
                for value in values {
                    let text = match value {
                        Value::String(text) => text.clone(),
                        Value::Number(number) => {
                            js::number_string(number.as_f64().unwrap_or(f64::NAN))
                        }
                        _ => continue,
                    };
                    let trimmed = js::trim(&text);
                    let id = trimmed.trim_prefix('#');
                    if plausible_order_id(id) {
                        found.push(id.to_owned());
                    }
                }
            }
            for key in NESTED {
                if let Some(child) = record.get(key) {
                    json_ld_order_numbers(child, found, depth + 1);
                }
            }
        }
        _ => {}
    }
}

fn order_numbers_of(json_ld: &[Value]) -> Vec<String> {
    let mut found = Vec::new();
    for item in json_ld {
        json_ld_order_numbers(item, &mut found, 1);
    }
    found
}

/// A JSON-LD value reduced to its order facts: objects become sorted
/// `[key, value]` pairs of the fact fields, strings are lower-cased without
/// the schema.org prefix.
fn order_facts(node: &Value, depth: usize) -> Value {
    if depth > 8 {
        return Value::Null;
    }
    match node {
        Value::Null => Value::Null,
        Value::String(text) => {
            let lower = js::trim(text).to_lowercase();
            Value::String(SCHEMA_PREFIX.replace(&lower, "").into_owned())
        }
        Value::Number(_) | Value::Bool(_) => node.clone(),
        Value::Array(items) => Value::Array(
            items
                .iter()
                .take(100)
                .map(|item| order_facts(item, depth + 1))
                .collect(),
        ),
        Value::Object(record) => {
            let mut keys: Vec<&String> = record
                .keys()
                .filter(|key| ORDER_FACT_FIELDS.contains(&key.as_str()))
                .collect();
            keys.sort();
            Value::Array(
                keys.into_iter()
                    .map(|key| {
                        let value = record
                            .get(key)
                            .map_or(Value::Null, |v| order_facts(v, depth + 1));
                        Value::Array(vec![Value::String(key.clone()), value])
                    })
                    .collect(),
            )
        }
    }
}

/// The lower-cased local names of a node's `@type`.
fn type_names(record: &Map<String, Value>) -> Vec<String> {
    let types: Vec<&Value> = match record.get("@type") {
        Some(Value::Array(items)) => items.iter().collect(),
        Some(value) => vec![value],
        None => vec![],
    };
    types
        .into_iter()
        .filter_map(Value::as_str)
        .map(|name| TYPE_PREFIX.replace(name, "").to_lowercase())
        .collect()
}

/// Whether a JSON-LD node is an Order or Invoice.
fn is_order_node(record: &Map<String, Value>) -> bool {
    record.contains_key("orderNumber")
        || type_names(record)
            .iter()
            .any(|name| name == "order" || name == "invoice")
}

/// The facts of every JSON-LD Order and Invoice, at most 20.
fn json_ld_order_facts(node: &Value, found: &mut Vec<Value>, depth: usize) {
    if depth > 8 || found.len() >= 20 {
        return;
    }
    match node {
        Value::Array(items) => {
            for item in items {
                json_ld_order_facts(item, found, depth + 1);
            }
        }
        Value::Object(record) => {
            if is_order_node(record) {
                found.push(order_facts(node, 0));
            }
            for key in NESTED {
                if let Some(child) = record.get(key) {
                    json_ld_order_facts(child, found, depth + 1);
                }
            }
        }
        _ => {}
    }
}

/// Whether a JSON-LD `Order` or `Invoice` node carries meaningful transaction
/// facts beyond a bare identifier.
fn json_ld_has_transaction_facts(node: &Value, depth: usize) -> bool {
    const FACT_KEYS: [&str; 10] = [
        "totalPaymentDue",
        "price",
        "totalPrice",
        "orderedItem",
        "acceptedOffer",
        "orderDate",
        "orderStatus",
        "paymentStatus",
        "paymentMethod",
        "partOfInvoice",
    ];
    if depth > 8 {
        return false;
    }
    match node {
        Value::Array(items) => items
            .iter()
            .any(|item| json_ld_has_transaction_facts(item, depth + 1)),
        Value::Object(record) => {
            if is_order_node(record)
                && FACT_KEYS
                    .iter()
                    .any(|key| matches!(record.get(*key), Some(v) if !v.is_null()))
            {
                return true;
            }
            NESTED.iter().any(|key| {
                record
                    .get(*key)
                    .is_some_and(|child| json_ld_has_transaction_facts(child, depth + 1))
            })
        }
        _ => false,
    }
}

struct PassiveDecisionInput<'a> {
    bundle: &'a PageBundle,
    page: Option<&'a Url>,
    kind: &'a str,
    order_id: Option<&'a str>,
    conflicting: bool,
    ld_numbers: &'a [String],
    has_item_row: bool,
    total: Option<f64>,
    receipt_signals: bool,
}

/// Computes the strict deterministic passive-browsing decision.
/// Requires positive proof of a coherent single-order receipt; never relies on
/// site blocklists.
fn compute_passive_decision(input: PassiveDecisionInput<'_>) -> PassiveDecision {
    let PassiveDecisionInput {
        bundle,
        page,
        kind,
        order_id,
        conflicting,
        ld_numbers,
        has_item_row,
        total,
        receipt_signals,
    } = input;
    if bundle.challenge {
        return PassiveDecision::Ignore {
            reason: "challenge".to_owned(),
        };
    }
    if matches!(kind, "pdf" | "recipe" | "product" | "order_list") {
        return PassiveDecision::Ignore {
            reason: kind.to_owned(),
        };
    }
    if bundle.checkout_form {
        return PassiveDecision::Suggest {
            reason: "checkout_form".to_owned(),
        };
    }
    if conflicting {
        return PassiveDecision::Ignore {
            reason: "conflicting_order_ids".to_owned(),
        };
    }

    // Multi-record views (webmail inboxes, message lists, feeds, activity tables)
    // must be rejected BEFORE any positive capture path — even if one message or
    // snippet embeds structured Order JSON-LD.
    let multi_record = bundle
        .passive_context
        .as_ref()
        .is_some_and(|ctx| ctx.multi_record_view);
    if multi_record {
        return PassiveDecision::Ignore {
            reason: "multi_record_view".to_owned(),
        };
    }

    // Positive Path 1: Typed Order/Invoice JSON-LD with unique ID + transaction facts.
    if let Some(id) = order_id {
        let mut unique_ld: Vec<String> = Vec::new();
        for n in ld_numbers {
            add_order_id(&mut unique_ld, n);
        }
        let has_ld_facts = bundle
            .json_ld
            .iter()
            .any(|item| json_ld_has_transaction_facts(item, 1));
        if unique_ld.len() == 1
            && normalize_order_key(&unique_ld[0]) == normalize_order_key(id)
            && has_ld_facts
        {
            return PassiveDecision::Capture {
                order_id: id.to_owned(),
                basis: "structured_order_ld".to_owned(),
            };
        }
    }

    // Positive Path 2: Coherent primary receipt region with unique ID + corroboration.
    if kind == "order"
        && receipt_signals
        && let Some(id) = order_id
    {
        let id_key = normalize_order_key(id);
        let title_has_id = extract_order_numbers(&bundle.title)
            .iter()
            .any(|found| normalize_order_key(found) == id_key);
        let shown_query_has_id = bundle
            .query_order_ids
            .iter()
            .any(|q| q.shown && normalize_order_key(&q.value) == id_key);
        let order_url_hint = page.is_some_and(|u| ORDER_URL_HINT.is_match(u.path()));

        if let Some(ctx) = bundle.passive_context.as_ref() {
            let primary_has_id = ctx
                .primary_order_ids
                .iter()
                .any(|found| normalize_order_key(found) == id_key)
                || bundle.headings.iter().take(12).any(|h| {
                    extract_order_numbers(h)
                        .iter()
                        .any(|found| normalize_order_key(found) == id_key)
                });
            let anchored_identity = primary_has_id
                || title_has_id
                || shown_query_has_id
                || (order_url_hint && ctx.has_transaction_context);
            // A metadata price needs a printed total or an item row with transaction context.
            let items = has_item_row;
            let context = ctx.has_transaction_context;
            let corroborated = (items && context)
                || (total.is_some()
                    && (items || context)
                    && (ctx.has_total_line || (context && has_item_row)));
            if ctx.primary_order_ids.len() == 1 && anchored_identity && corroborated {
                return PassiveDecision::Capture {
                    order_id: id.to_owned(),
                    basis: "coherent_receipt_region".to_owned(),
                };
            }
            return PassiveDecision::Suggest {
                reason: "incomplete_receipt".to_owned(),
            };
        }

        // Legacy/minimal fixtures without DOM passive_context: require clear
        // receipt evidence and never match inbox/message-list titles.
        let looks_like_inbox = MULTI_RECORD_TITLE_HINT.is_match(&bundle.title);
        let title_receipt = RECEIPT_TITLE_HINT.is_match(&bundle.title);
        if !looks_like_inbox
            && ((has_item_row && total.is_some())
                || ((title_has_id || title_receipt || order_url_hint)
                    && (total.is_some() || has_item_row)))
        {
            return PassiveDecision::Capture {
                order_id: id.to_owned(),
                basis: "receipt_signals".to_owned(),
            };
        }
        return PassiveDecision::Suggest {
            reason: "incomplete_receipt".to_owned(),
        };
    }

    if order_id.is_some()
        && (total.is_some()
            || has_item_row
            || bundle
                .passive_context
                .as_ref()
                .is_some_and(|ctx| ctx.has_transaction_context))
    {
        return PassiveDecision::Suggest {
            reason: "incomplete_receipt".to_owned(),
        };
    }

    let confirmation_hint = page.is_some_and(|u| ORDER_CONFIRMATION_PATH_HINT.is_match(u.path()))
        || ORDER_CONFIRMATION_TITLE_HINT.is_match(&bundle.title);
    if confirmation_hint {
        return PassiveDecision::Suggest {
            reason: "order_confirmation_hint".to_owned(),
        };
    }

    PassiveDecision::Ignore {
        reason: "not_a_receipt".to_owned(),
    }
}

/// The printed order total from JSON-LD or the last `Total` line.
fn order_total(bundle: &PageBundle) -> Option<f64> {
    fn from_ld(node: &Value, depth: usize) -> Option<f64> {
        if depth > 6 {
            return None;
        }
        match node {
            Value::Array(items) => items.iter().find_map(|item| from_ld(item, depth + 1)),
            Value::Object(record) => {
                if record.contains_key("orderNumber") {
                    // `due?.price ?? due?.value ?? record.price`
                    let due = match record.get("totalPaymentDue") {
                        Some(Value::Object(due)) => Some(due),
                        _ => None,
                    };
                    let nullish = |value: Option<&Value>| matches!(value, None | Some(Value::Null));
                    let price = due.and_then(|due| due.get("price"));
                    let value = due.and_then(|due| due.get("value"));
                    let chosen = if !nullish(price) {
                        price
                    } else if !nullish(value) {
                        value
                    } else {
                        record.get("price")
                    };
                    if let Some(chosen) = chosen
                        && let amount = js::to_number(chosen)
                        && amount.is_finite()
                    {
                        return Some(amount);
                    }
                }
                record
                    .get("@graph")
                    .and_then(|graph| from_ld(graph, depth + 1))
            }
            _ => None,
        }
    }
    if let Some(total) = from_ld(&Value::Array(bundle.json_ld.clone()), 0) {
        return Some(total);
    }
    fn scan_total_lines(lines: &[&str]) -> Option<f64> {
        let mut total = None;
        for (index, line) in lines.iter().enumerate() {
            let trimmed = js::trim(line);
            if let Some(captures) = TOTAL_LINE.captures(trimmed) {
                let negative = captures
                    .get(1)
                    .is_some_and(|sign| !sign.as_str().is_empty());
                let digits = captures
                    .get(2)
                    .map_or_default(|m| m.as_str())
                    .replace(',', "");
                if let Ok(amount) = digits.parse::<f64>() {
                    total = Some(if negative { -amount } else { amount });
                }
            } else if TOTAL_LABEL_ONLY.is_match(trimmed)
                && let Some(next) = lines.get(index + 1)
                && let Some(captures) = MONEY_ONLY.captures(js::trim(next))
            {
                let negative = captures
                    .get(1)
                    .is_some_and(|sign| !sign.as_str().is_empty());
                let digits = captures
                    .get(2)
                    .map_or_default(|m| m.as_str())
                    .replace(',', "");
                if let Ok(amount) = digits.parse::<f64>() {
                    total = Some(if negative { -amount } else { amount });
                }
            }
        }
        total
    }
    let bundle_lines: Vec<&str> = bundle.lines.iter().map(String::as_str).collect();
    if let Some(total) = scan_total_lines(&bundle_lines) {
        return Some(total);
    }
    let text_lines: Vec<&str> = bundle.compact_text.lines().collect();
    scan_total_lines(&text_lines)
}

/// JSON-LD, OpenGraph and URL identifier fields and the kind each names.
fn identifier_kind(key: &str) -> Option<&'static str> {
    Some(match key {
        "asin" => "asin",
        "gtin" | "gtin8" | "gtin14" => "gtin",
        "gtin12" => "upc",
        "gtin13" => "ean",
        "isbn" => "isbn",
        "mpn" => "mpn",
        "sku" => "sku",
        "variant_id" => "variant_id",
        _ => return None,
    })
}

fn product_identifiers(bundle: &PageBundle) -> Vec<ProductIdentifier> {
    let mut identifiers: Vec<ProductIdentifier> = Vec::new();
    for (key, raw) in &bundle.identifiers {
        let (Some(kind), Some(raw)) = (identifier_kind(key), raw.as_str()) else {
            continue;
        };
        let value = js::trim(raw);
        if !value.is_empty()
            && js::len16(value) <= 64
            && !identifiers
                .iter()
                .any(|id| id.kind == kind && id.value == value)
        {
            identifiers.push(ProductIdentifier {
                kind: kind.to_owned(),
                value: value.to_owned(),
            });
        }
    }
    identifiers.truncate(10);
    identifiers
}

/// Whether `value` is an absolute `https:` URL the clip contract accepts.
pub fn is_https_url(value: Option<&str>) -> bool {
    let Some(value) = value else { return false };
    if value.is_empty() || js::len16(value) > 2_000 {
        return false;
    }
    Url::parse(value).is_ok_and(|url| {
        url.scheme() == "https" && url.username().is_empty() && url.password().is_none()
    })
}

/// `value` as origin and path only; `None` for anything not https or whose
/// path carries malformed percent-encoding or an email (single- or double-encoded).
pub fn bare_url(value: Option<&str>) -> Option<String> {
    if !is_https_url(value) {
        return None;
    }
    let url = Url::parse(value?).ok()?;
    let decoded = decode_strict(url.path())?;
    if decoded.iter().any(|form| form.contains('@')) {
        return None;
    }
    Some(format!(
        "{}{}",
        url.origin().ascii_serialization(),
        url.path()
    ))
}

pub(crate) const RELATIVE_TIME_SOURCE: &str = r"(?i)(?-u:\b)(?:[0-9]+[ \t]+(?:seconds?|secs?|minutes?|mins?|hours?|hrs?|days?|weeks?|months?)[ \t]+ago|just[ \t]+now|today|yesterday|tomorrow)(?-u:\b)";
lazy_regex!(RELATIVE_TIME, RELATIVE_TIME_SOURCE);

/// Normalized facts for each priced item group in page order (never hashing
/// positional `b#`, `g#`, `L#` or `I#` IDs).
fn item_facts_from_evidence(doc: Option<&BundleEvidenceDoc>) -> Vec<ItemGroupFact> {
    use std::collections::HashMap;

    let Some(doc) = doc else {
        return Vec::new();
    };
    let links_by_id: HashMap<&str, &str> = doc
        .links
        .iter()
        .filter(|l| bare_url(Some(&l.href)).is_some())
        .map(|l| (l.id.as_str(), l.href.as_str()))
        .collect();
    let images_by_id: HashMap<&str, String> = doc
        .images
        .iter()
        .filter_map(|i| bare_url(Some(&i.url)).map(|bare| (i.id.as_str(), bare)))
        .collect();
    let push_unique = |vec: &mut Vec<String>, val: String| {
        if !vec.iter().any(|existing| existing == &val) {
            vec.push(val);
        }
    };

    let mut order: Vec<String> = Vec::new();
    let mut facts: HashMap<String, ItemGroupFact> = HashMap::new();
    for block in doc.blocks.iter().filter(|b| b.priced) {
        let key = block
            .group_id
            .clone()
            .unwrap_or_else(|| format!("__u{}", order.len()));
        if !facts.contains_key(&key) {
            order.push(key.clone());
        }
        let fact = facts.entry(key).or_default();
        let norm = js::collapse(&RELATIVE_TIME.replace_all(&block.text, " ").to_lowercase());
        if !norm.is_empty() {
            if !fact.text.is_empty() {
                fact.text.push(' ');
            }
            fact.text.push_str(&norm);
        }
        for id in &block.link_ids {
            if let Some(&href) = links_by_id.get(id.as_str()) {
                push_unique(&mut fact.links, href.to_owned());
            }
        }
        for id in &block.image_ids {
            if let Some(url) = images_by_id.get(id.as_str()) {
                push_unique(&mut fact.images, url.clone());
            }
        }
    }
    for link in &doc.links {
        if let Some(fact) = link.group_id.as_deref().and_then(|g| facts.get_mut(g))
            && bare_url(Some(&link.href)).is_some()
        {
            push_unique(&mut fact.links, link.href.clone());
        }
    }
    for img in &doc.images {
        if let Some(fact) = img.group_id.as_deref().and_then(|g| facts.get_mut(g))
            && let Some(bare) = bare_url(Some(&img.url))
        {
            push_unique(&mut fact.images, bare);
        }
    }
    order
        .into_iter()
        .take(100)
        .filter_map(|key| {
            facts
                .remove(&key)
                .filter(|f| !f.text.is_empty() || !f.links.is_empty() || !f.images.is_empty())
        })
        .collect()
}

fn path_of(url: &Url) -> String {
    let trimmed = url.path().trim_end_matches('/');
    if trimmed.is_empty() {
        "/".to_owned()
    } else {
        trimmed.to_owned()
    }
}

/// A URL's path and its order-identity query parameters, sorted, so
/// `/orders` and `/orders?id=AB123` differ while a tracking parameter does not.
fn page_identity(url: &Url) -> String {
    let mut identity: Vec<String> = url
        .query_pairs()
        .filter(|(key, _)| IDENTITY_PARAM.is_match(key))
        .map(|(key, value)| format!("{}={}", key.to_lowercase(), js::trim(&value)))
        .collect();
    identity.sort();
    let mut parts = vec![path_of(url)];
    parts.extend(identity);
    parts.join("&")
}

/// List classification keeps every card, including conflicts. Navigation
/// requires a unique destination in both directions across the entire input.
fn navigable_orders(rows: &[BundleOrderRow]) -> Vec<BundleOrderRow> {
    use std::collections::{HashMap, HashSet};

    let mut destinations = HashMap::new();
    let mut owners = HashMap::new();
    let mut conflicts = HashSet::new();
    for row in rows {
        let key = normalize_order_key(&row.order_id);
        let url = row.detail_url.as_str();
        let previous = destinations.insert(key.clone(), url);
        if row.conflicting_detail || previous.is_some_and(|old| old != url) {
            conflicts.insert(key.clone());
        }
        if let Some(other) = owners.insert(url, key.clone())
            && other != key
        {
            conflicts.insert(other);
            conflicts.insert(key);
        }
    }
    rows.iter()
        .filter(|row| {
            let key = normalize_order_key(&row.order_id);
            !conflicts.contains(&key) && destinations.remove(&key).is_some()
        })
        .take(100)
        .cloned()
        .collect()
}

/// Whether order rows make the page an order list: two or more rows, or one
/// row on a list path whose detail link leads elsewhere or that names no
/// single strong order.
fn is_order_list(rows: &[BundleOrderRow], page: Option<&Url>, strong_count: usize) -> bool {
    if rows.len() >= 2 {
        return true;
    }
    let (Some(only), Some(page)) = (rows.first(), page) else {
        return false;
    };
    if !LIST_PATH.is_match(page.path()) {
        return false;
    }
    let links_elsewhere = Url::parse(&only.detail_url)
        .is_ok_and(|detail| page_identity(&detail) != page_identity(page));
    strong_count != 1 || links_elsewhere
}

/// The page's refund, return, cancellation, adjustment and status lines,
/// lower-cased and collapsed, distinct, at most 40. Conflict cues (refunds,
/// cancellations, voids, gift cards, store credit, etc.) are prioritized ahead
/// of routine delivery/status cues so 40+ benign lines can never evict a refund
/// from the client fingerprint.
fn status_cues<'a>(lines: impl IntoIterator<Item = &'a str>) -> Vec<String> {
    let mut conflicts: Vec<String> = Vec::new();
    let mut routine: Vec<String> = Vec::new();
    for line in lines {
        if STATUS_CUE.is_match(line) {
            let cue = js::collapse(&line.to_lowercase());
            let scrubbed = BOILERPLATE_CONFLICT.replace_all(line, " ");
            let is_conflict = PAGE_CONFLICT.is_match(&scrubbed);
            if is_conflict {
                if !conflicts.contains(&cue) {
                    conflicts.push(cue);
                }
            } else if !routine.contains(&cue) && !conflicts.contains(&cue) {
                routine.push(cue);
            }
        }
    }
    conflicts.truncate(40);
    for cue in routine {
        if conflicts.len() >= 40 {
            break;
        }
        if !conflicts.contains(&cue) {
            conflicts.push(cue);
        }
    }
    conflicts
}

/// The settlement cues `text` and `json_ld` print: which kinds, and whether
/// any is a page conflict (a cancellation, refund, void, stored-value, split
/// tender or extra charge) that keeps a receipt from reading clean.
pub fn detect_settlement_cues(text: &str, json_ld: &[Value]) -> SettlementCues {
    let json_text = if json_ld.is_empty() {
        String::new()
    } else {
        js::stringify(&Value::Array(json_ld.to_vec()))
    };
    let sources = [text, json_text.as_str()];
    let cues = CUE_KINDS
        .iter()
        .filter(|(_, words)| sources.iter().any(|source| words.is_match(source)))
        .map(|(kind, _)| (*kind).to_owned())
        .collect();
    let scrubbed_text = BOILERPLATE_CONFLICT.replace_all(text, " ");
    let conflict = PAGE_CONFLICT.is_match(&scrubbed_text)
        || (!json_text.is_empty() && PAGE_CONFLICT.is_match(&json_text));
    SettlementCues { cues, conflict }
}

/// Ranks a page bundle's evidence into one generic inspection.
pub fn inspect_page_bundle(bundle: &PageBundle) -> PageInspection {
    let ld_numbers = order_numbers_of(&bundle.json_ld);
    let mut strong: Vec<String> = Vec::new();
    for id in &ld_numbers {
        add_order_id(&mut strong, id);
    }
    for id in extract_order_numbers(&bundle.title) {
        add_order_id(&mut strong, &id);
    }
    for line in &bundle.lines {
        for id in extract_order_numbers(line) {
            add_order_id(&mut strong, &id);
        }
    }
    if strong.is_empty() && !bundle.compact_text.is_empty() {
        for id in extract_order_numbers(&bundle.compact_text) {
            add_order_id(&mut strong, &id);
        }
    }
    let safe_query_id = |value: &str| {
        plausible_order_id(value)
            && !secret_value(value)
            && decode_strict(value)
                .is_some_and(|forms| !forms.iter().any(|form| form.contains('@')))
    };
    for query in &bundle.query_order_ids {
        if query.shown && safe_query_id(&query.value) {
            add_order_id(&mut strong, &query.value);
        }
    }

    let page = Url::parse(&bundle.page_url).ok();
    // Only verified rows identify a list. Preserve competing IDs for Pi
    // instead of resolving conflicts from the page title or button copy.
    let is_list = is_order_list(&bundle.order_rows, page.as_ref(), strong.len());

    // On a list every card names its own order; none of them is the page's.
    let strong_ids = if is_list { Vec::new() } else { strong };
    let conflicting = strong_ids.len() > 1;
    let order_id = if strong_ids.len() == 1 {
        strong_ids.first().cloned()
    } else {
        None
    };

    let mut candidates = strong_ids.clone();
    for query in &bundle.query_order_ids {
        if safe_query_id(&query.value) {
            add_order_id(&mut candidates, &query.value);
        }
    }
    let path_id = page.as_ref().and_then(|page| {
        PATH_ID
            .captures(page.path())
            .and_then(|captures| captures.get(1))
            .map(|id| id.as_str().to_owned())
    });
    if let Some(path_id) = path_id.as_deref()
        && !is_list
        && strong_ids.is_empty()
        && safe_query_id(path_id)
    {
        add_order_id(&mut candidates, path_id);
    }

    let total = order_total(bundle);
    let has_order_ld = !ld_numbers.is_empty();
    let item_facts = item_facts_from_evidence(bundle.evidence_doc.as_ref());
    let has_item_row = bundle.has_item_row || !item_facts.is_empty();
    let receipt_signals =
        has_order_ld || (!strong_ids.is_empty() && (has_item_row || total.is_some()));

    let kind = if bundle.kind == "pdf" || bundle.kind == "recipe" {
        bundle.kind.as_str()
    } else if is_list {
        "order_list"
    } else if !bundle.checkout_form && receipt_signals {
        "order"
    } else if bundle.kind == "product" {
        "product"
    } else if bundle.kind == "order" || !strong_ids.is_empty() {
        "order"
    } else {
        "page"
    };

    // An opaque detail path is a locator, never the order number itself.
    let order_locator_url = match (kind, order_id.as_deref(), path_id.as_deref()) {
        ("order", Some(order_id), Some(path_id)) => {
            let path_key = normalize_order_key(path_id);
            let order_key = normalize_order_key(order_id);
            if path_key != order_key && !path_key.ends_with(&order_key) {
                bare_url(Some(&bundle.page_url))
            } else {
                None
            }
        }
        _ => None,
    };

    let store_host = page.as_ref().and_then(Url::host_str).map(|host| {
        let host = host.to_lowercase();
        host.strip_prefix("www.").map(str::to_owned).unwrap_or(host)
    });

    let collapsed_evidence = bundle
        .evidence_doc
        .as_ref()
        .map_or_default(|doc| doc.blocks.as_slice())
        .iter()
        .filter(|block| block.collapsed && !block.text.is_empty())
        .map(|block| block.text.as_str());

    let cue_sources = std::iter::once(bundle.title.as_str())
        .filter(|title| !title.is_empty())
        .chain(
            bundle
                .tables
                .iter()
                .filter_map(|table| table.caption.as_deref())
                .filter(|caption| !caption.is_empty()),
        )
        .chain(bundle.lines.iter().map(String::as_str))
        .chain(collapsed_evidence);

    let mut order_facts = Vec::new();
    for item in &bundle.json_ld {
        json_ld_order_facts(item, &mut order_facts, 1);
    }

    let is_order = kind == "order";
    let passive_decision = compute_passive_decision(PassiveDecisionInput {
        bundle,
        page: page.as_ref(),
        kind,
        order_id: order_id.as_deref(),
        conflicting,
        ld_numbers: &ld_numbers,
        has_item_row,
        total,
        receipt_signals: is_order && receipt_signals,
    });
    PageInspection {
        kind: kind.to_owned(),
        title: bundle.title.clone(),
        order_id,
        strong_order_ids: strong_ids,
        conflicting_order_ids: conflicting,
        candidate_order_ids: candidates.into_iter().take(5).collect(),
        order_locator_url,
        identifiers: product_identifiers(bundle),
        has_item_row: is_order && has_item_row,
        item_facts: if is_order { item_facts } else { Vec::new() },
        visible_orders: if kind == "order_list" {
            navigable_orders(&bundle.order_rows)
        } else {
            Vec::new()
        },
        total,
        store_host,
        status_cues: status_cues(cue_sources),
        order_facts,
        receipt_signals: is_order && receipt_signals,
        passive_decision,
        challenge: bundle.challenge,
        checkout_form: bundle.checkout_form,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn bundle(value: Value) -> PageBundle {
        serde_json::from_value(value).unwrap()
    }

    #[test]
    fn labeled_order_with_items_is_an_order() {
        let inspection = inspect_page_bundle(&bundle(json!({
            "pageUrl": "https://www.shop.example/orders/9000001234567",
            "title": "Order #501234 - Synthetic Shop",
            "kind": "page",
            "lines": ["Order #501234", "Order total: $42.50"],
            "hasItemRow": true,
            "evidenceDoc": {
                "blocks": [{
                    "text": "  Widget \n Deluxe  qty 2 $21.25",
                    "groupId": "g1",
                    "linkIds": ["L1"],
                    "imageIds": ["I1"],
                    "priced": true
                }],
                "links": [{"id": "L1", "href": "https://shop.example/p/widget", "groupId": "g1"}],
                "images": [{"id": "I1", "url": "https://cdn.shop.example/w.jpg", "groupId": "g1"}]
            },
            "orderRows": [],
            "queryOrderIds": [],
            "identifiers": {"sku": " W-1 ", "gtin13": "0012345678905", "color": "red"}
        })));
        assert_eq!(inspection.kind, "order");
        assert_eq!(inspection.order_id.as_deref(), Some("501234"));
        assert!(!inspection.conflicting_order_ids);
        assert_eq!(inspection.total, Some(42.5));
        assert_eq!(inspection.store_host.as_deref(), Some("shop.example"));
        assert!(inspection.receipt_signals);
        assert!(inspection.has_item_row);
        // The opaque detail path is a locator.
        assert_eq!(
            inspection.order_locator_url.as_deref(),
            Some("https://www.shop.example/orders/9000001234567")
        );
        assert_eq!(inspection.item_facts.len(), 1);
        let item = &inspection.item_facts[0];
        assert_eq!(item.text, "widget deluxe qty 2 $21.25");
        assert_eq!(item.links, ["https://shop.example/p/widget"]);
        assert_eq!(item.images, ["https://cdn.shop.example/w.jpg"]);
        assert_eq!(
            inspection.identifiers,
            [
                ProductIdentifier {
                    kind: "sku".into(),
                    value: "W-1".into()
                },
                ProductIdentifier {
                    kind: "ean".into(),
                    value: "0012345678905".into()
                },
            ]
        );
    }

    #[test]
    fn two_strong_numbers_conflict() {
        let inspection = inspect_page_bundle(&bundle(json!({
            "pageUrl": "https://shop.example/account/orders/view",
            "title": "Orders",
            "lines": ["Order #SYN-1001", "Order #SYN-1002", "Order #syn-1001"],
        })));
        assert_eq!(inspection.strong_order_ids, ["SYN-1001", "SYN-1002"]);
        assert!(inspection.conflicting_order_ids);
        assert_eq!(inspection.order_id, None);
        assert_eq!(inspection.kind, "order");
    }

    #[test]
    fn json_ld_order_is_strongest_and_sets_total() {
        let inspection = inspect_page_bundle(&bundle(json!({
            "pageUrl": "https://shop.example/thanks",
            "title": "Thanks",
            "jsonLd": [{"@context": "https://schema.org", "@graph": [{
                "@type": "Order",
                "orderNumber": "#A-77",
                "orderStatus": "https://schema.org/OrderCancelled",
                "totalPaymentDue": {"@type": "MonetaryAmount", "value": "19.99"},
                "customer": {"name": "never read"}
            }]}],
        })));
        assert_eq!(inspection.order_id.as_deref(), Some("A-77"));
        assert_eq!(inspection.total, Some(19.99));
        assert_eq!(inspection.kind, "order");
        assert_eq!(
            inspection.order_facts,
            [json!([
                ["@type", "order"],
                ["orderNumber", "#a-77"],
                ["orderStatus", "ordercancelled"],
                [
                    "totalPaymentDue",
                    [["@type", "monetaryamount"], ["value", "19.99"]]
                ],
            ])]
        );
    }

    #[test]
    fn multiple_ids_stay_unresolved_regardless_of_title_and_controls() {
        for title in ["Purchases | Example", "Receipt", "Archive"] {
            let page = bundle(json!({
                "pageUrl": "https://store.example/archive",
                "title": title,
                "lines": ["Order #SYN-1001", "Order #SYN-1002", "Total $11.00"],
                "compactText": "View order details\nView order details",
            }));
            let result = inspect_page_bundle(&page);
            assert!(result.conflicting_order_ids);
            assert!(result.order_id.is_none() && result.visible_orders.is_empty());
            assert_eq!(result.candidate_order_ids.len(), 2);
            std::assert_matches!(
                result.passive_decision,
                PassiveDecision::Ignore { reason } if reason == "conflicting_order_ids"
            );
        }
    }

    #[test]
    fn order_rows_require_unique_destinations_before_truncation() {
        let mut rows = vec![
            json!({"orderId":"SYN-1001","detailUrl":"https://shop.example/orders/a"}),
            json!({"orderId":"SYN-1002","detailUrl":"https://shop.example/orders/b"}),
            json!({"orderId":"SYN-1003","detailUrl":"https://shop.example/orders/c","conflictingDetail":true}),
        ];
        let safe = json!({"orderId":"SYN-1004","detailUrl":"https://shop.example/orders/d"});
        rows.resize(101, safe);
        rows.push(json!({"orderId":"#syn-1001","detailUrl":"https://shop.example/orders/b"}));
        let inspection = inspect_page_bundle(&bundle(json!({
            "pageUrl":"https://shop.example/orders",
            "orderRows":rows
        })));
        assert_eq!(inspection.kind, "order_list");
        assert_eq!(inspection.visible_orders.len(), 1);
        assert_eq!(inspection.visible_orders[0].order_id, "SYN-1004");
    }

    #[test]
    fn order_list_names_no_order() {
        let inspection = inspect_page_bundle(&bundle(json!({
            "pageUrl": "https://shop.example/orders",
            "title": "Your orders",
            "lines": ["Order #111222"],
            "orderRows": [
                {"orderId": "111222", "detailUrl": "https://shop.example/orders/111222"},
                {"orderId": "333444", "detailUrl": "https://shop.example/orders/333444"}
            ],
        })));
        assert_eq!(inspection.kind, "order_list");
        assert!(inspection.strong_order_ids.is_empty());
        assert_eq!(inspection.visible_orders.len(), 2);
        assert!(inspection.item_facts.is_empty());
        assert!(!inspection.has_item_row);
    }

    #[test]
    fn single_card_on_list_path_linking_elsewhere_is_a_list() {
        let base = json!({
            "pageUrl": "https://shop.example/orders",
            "title": "Your orders",
            "lines": ["Order #111222"],
            "orderRows": [{"orderId": "111222", "detailUrl": "https://shop.example/orders?id=111222"}],
        });
        assert_eq!(inspect_page_bundle(&bundle(base)).kind, "order_list");
        let same = json!({
            "pageUrl": "https://shop.example/orders?id=111222&utm=x",
            "title": "Order",
            "lines": ["Order #111222"],
            "orderRows": [{"orderId": "111222", "detailUrl": "https://shop.example/orders/?id=111222"}],
        });
        assert_eq!(inspect_page_bundle(&bundle(same)).kind, "order");
    }

    #[test]
    fn weak_candidates_and_checkout() {
        let inspection = inspect_page_bundle(&bundle(json!({
            "pageUrl": "https://shop.example/order/AB-12345?orderId=Q-999",
            "title": "Checkout",
            "kind": "page",
            "checkoutForm": true,
            "queryOrderIds": [{"value": "Q-999", "shown": false}],
            "lines": ["Total: $10.00"],
        })));
        assert_eq!(inspection.kind, "page");
        assert_eq!(inspection.order_id, None);
        assert_eq!(inspection.candidate_order_ids, ["Q-999", "AB-12345"]);
        assert!(!inspection.receipt_signals);
        assert_eq!(inspection.total, Some(10.0));
    }

    #[test]
    fn shown_query_id_is_strong() {
        let inspection = inspect_page_bundle(&bundle(json!({
            "pageUrl": "https://shop.example/order?orderID=Q-999",
            "title": "Details",
            "kind": "order",
            "queryOrderIds": [{"value": "Q-999", "shown": true}],
        })));
        assert_eq!(inspection.order_id.as_deref(), Some("Q-999"));
        assert_eq!(inspection.kind, "order");
        assert!(!inspection.receipt_signals);
    }

    #[test]
    fn totals_read_the_last_total_line_with_sign() {
        let total = |lines: Value| order_total(&bundle(json!({ "lines": lines })));
        assert_eq!(
            total(json!(["Subtotal $5.00", "Grand Total: USD -$1,234.56"])),
            Some(-1234.56)
        );
        assert_eq!(
            total(json!(["Order total paid €9.99", "Total £1.00"])),
            Some(1.0)
        );
        assert_eq!(total(json!(["Total items 3"])), None);
        assert_eq!(
            order_total(&bundle(json!({
                "lines": ["ORDER # AB12345678"],
                "compactText": "Subtotal:\n$18.00\nOrder Total:\n$19.44\n"
            }))),
            Some(19.44)
        );
    }

    #[test]
    fn status_cues_are_normalized_and_distinct() {
        let inspection = inspect_page_bundle(&bundle(json!({
            "pageUrl": "https://shop.example/o/1",
            "title": "Refunded order",
            "tables": [{"caption": "Gift Card applied", "rows": []}],
            "lines": ["Item   Returned", "item returned", "Order #ABC123"],
        })));
        assert_eq!(
            inspection.status_cues,
            ["refunded order", "gift card applied", "item returned"]
        );
    }

    #[test]
    fn settlement_cues_kinds_and_conflict() {
        let cues = detect_settlement_cues("Your order shipped. Gift card applied.", &[]);
        assert_eq!(cues.cues, ["gift_card", "status"]);
        assert!(cues.conflict);
        let clean = detect_settlement_cues("Your order shipped.", &[]);
        assert_eq!(clean.cues, ["status"]);
        assert!(!clean.conflict);
        let ld = detect_settlement_cues(
            "",
            &[
                json!({"@type": "Order", "orderStatus": "OrderRefunded", "paymentMethod": "store credit"}),
            ],
        );
        assert_eq!(ld.cues, ["store_credit"]);
        assert!(ld.conflict);
        // Word boundaries: no cue inside another word.
        assert!(
            detect_settlement_cues("unrefundable avoidance", &[])
                .cues
                .is_empty()
        );
        // Site chrome and store policy boilerplate are not order conflicts.
        assert!(
            !detect_settlement_cues(
                "Gift Cards | Refund Policy | Return Policy | Cancellation Policy | No returns or exchanges accepted | No refunds",
                &[]
            )
            .conflict
        );
        // Real cancellations, gift-card tenders, and refunds still conflict.
        assert!(detect_settlement_cues("Order cancellation confirmed", &[]).conflict);
        assert!(detect_settlement_cues("Gift card -$5.00", &[]).conflict);
        assert!(detect_settlement_cues("Gift cards applied -$10.00", &[]).conflict);
        assert!(detect_settlement_cues("Gift Cards: -$5.00", &[]).conflict);
        assert!(detect_settlement_cues("Gift Cards -$5.00", &[]).conflict);
        assert!(detect_settlement_cues("Refund issued $12.00", &[]).conflict);
    }

    #[test]
    fn points_that_paid_conflict() {
        for paid in [
            "Rewards Points:\n-$5.00",
            "Rewards Points: -$20.00",
            "Points (500 pts): \u{2212}$0.50",
            "Rewards ($5.00)",
            "Reward credit $-5.00",
            "500 points used",
            "Rewards redeemed",
        ] {
            let found = detect_settlement_cues(paid, &[]);
            assert!(found.conflict, "{paid}");
            assert!(found.cues.contains(&"points".to_owned()), "{paid}");
        }
        for plain in [
            "Earn 3% rewards on this order - $20.00 minimum",
            "You will earn 40 points\n$20.00",
            "Points earned: 40\nRewards Hub",
            "Rewards Points: $0.00",
            "Rewards Points: -$0.00\n5 items",
            "Reward Savings -$4.00",
            "Rewards Promotion\n-$3.00",
            "Points Tray\n-$2.00",
            "6 points\n(2377)",
            "29 pts\n-38%\n$12.00",
        ] {
            assert!(!detect_settlement_cues(plain, &[]).conflict, "{plain}");
        }
    }

    #[test]
    fn collapsed_evidence_refund_updates_status_cues() {
        let base = inspect_page_bundle(&bundle(json!({
            "pageUrl": "https://shop.example/orders/SYN-9001",
            "title": "Order SYN-9001",
            "lines": ["Order #SYN-9001", "Order Total: $25.00"]
        })));
        let with_collapsed_refund = inspect_page_bundle(&bundle(json!({
            "pageUrl": "https://shop.example/orders/SYN-9001",
            "title": "Order SYN-9001",
            "lines": ["Order #SYN-9001", "Order Total: $25.00"],
            "evidenceDoc": {
                "blocks": [
                    { "text": "Refund issued $10.00", "collapsed": true }
                ]
            }
        })));
        assert!(base.status_cues.is_empty());
        assert_eq!(with_collapsed_refund.status_cues, ["refund issued $10.00"]);

        // 45 routine delivery cues cannot evict a collapsed refund cue.
        let mut noisy_lines: Vec<String> = vec!["Order #SYN-9001".to_owned()];
        for i in 1..=45 {
            noisy_lines.push(format!("Delivered shipment #{i}"));
        }
        let crowded = inspect_page_bundle(&bundle(json!({
            "pageUrl": "https://shop.example/orders/SYN-9001",
            "title": "Order SYN-9001",
            "lines": noisy_lines,
            "evidenceDoc": {
                "blocks": [
                    { "text": "Refund issued $10.00", "collapsed": true }
                ]
            }
        })));
        assert_eq!(crowded.status_cues.len(), 40);
        assert!(
            crowded
                .status_cues
                .contains(&"refund issued $10.00".to_owned())
        );
    }

    #[test]
    fn bare_url_and_https_checks() {
        assert_eq!(
            bare_url(Some("https://shop.example:8443/a/b?x=1#y")).as_deref(),
            Some("https://shop.example:8443/a/b")
        );
        assert_eq!(bare_url(Some("http://shop.example/a")), None);
        assert_eq!(
            bare_url(Some("https://cdn.shop.example/u/alice%2540example.com.png")),
            None
        );
        assert!(!is_https_url(Some("https://u@shop.example/")));
        assert!(!is_https_url(None));
    }

    #[test]
    fn secret_query_order_ids_are_never_ranked_as_candidates() {
        let inspection = inspect_page_bundle(&bundle(json!({
            "pageUrl": "https://shop.example/orders/view",
            "title": "Order",
            "queryOrderIds": [
                {"value": "0123456789abcdef0123456789abcdef", "shown": true},
                {"value": "alice%40example.com", "shown": false},
                {"value": "SYN-4201", "shown": false}
            ]
        })));
        assert_eq!(inspection.order_id, None);
        assert_eq!(inspection.candidate_order_ids, ["SYN-4201"]);
    }

    #[test]
    fn passive_decision_rejects_inbox_with_order_id_and_unrelated_price() {
        let inspection = inspect_page_bundle(&bundle(json!({
            "pageUrl": "https://mail.example/mail/u/0/#inbox",
            "title": "Inbox - member@example.com",
            "kind": "page",
            "lines": ["Order #SYN-99210", "Promo deal $24.99"],
            "hasItemRow": true,
            "passiveContext": {
                "primaryOrderIds": [],
                "multiRecordView": true,
                "hasTotalLine": false,
                "hasTransactionContext": false
            }
        })));
        assert_eq!(
            inspection.passive_decision,
            PassiveDecision::Ignore {
                reason: "multi_record_view".to_owned()
            }
        );
    }

    #[test]
    fn passive_decision_captures_coherent_brand_new_store_receipt() {
        let inspection = inspect_page_bundle(&bundle(json!({
            "pageUrl": "https://new-store.example/thank-you",
            "title": "Thank you for your order",
            "kind": "page",
            "lines": ["Order #NEW-4410", "Placed December 15, 2026", "Order Total: $68.00"],
            "hasItemRow": true,
            "passiveContext": {
                "primaryOrderIds": ["NEW-4410"],
                "multiRecordView": false,
                "hasTotalLine": true,
                "hasTransactionContext": true
            }
        })));
        assert_eq!(
            inspection.passive_decision,
            PassiveDecision::Capture {
                order_id: "NEW-4410".to_owned(),
                basis: "coherent_receipt_region".to_owned()
            }
        );
    }

    #[test]
    fn metadata_price_and_item_need_a_printed_total_or_transaction_cue() {
        let page = bundle(json!({
            "pageUrl": "https://shop.example/status",
            "lines": ["Order #SYN-1111"],
            "jsonLd": [{"orderNumber": "PENDING", "price": 22}],
            "hasItemRow": true,
            "passiveContext": {"primaryOrderIds": ["SYN-1111"]}
        }));
        let inspection = inspect_page_bundle(&page);
        assert_eq!(inspection.total, Some(22.0));
        assert_eq!(
            inspection.passive_decision,
            PassiveDecision::Suggest {
                reason: "incomplete_receipt".to_owned()
            }
        );
    }

    #[test]
    fn passive_decision_suggests_incomplete_receipt_and_checkout_form() {
        let sparse = inspect_page_bundle(&bundle(json!({
            "pageUrl": "https://shop.example/status",
            "title": "Status",
            "kind": "page",
            "lines": ["Order #SPARSE-12"],
            "passiveContext": {
                "primaryOrderIds": ["SPARSE-12"],
                "multiRecordView": false,
                "hasTotalLine": false,
                "hasTransactionContext": true
            }
        })));
        assert_eq!(
            sparse.passive_decision,
            PassiveDecision::Suggest {
                reason: "incomplete_receipt".to_owned()
            }
        );

        let checkout = inspect_page_bundle(&bundle(json!({
            "pageUrl": "https://shop.example/checkout",
            "title": "Checkout",
            "kind": "page",
            "checkoutForm": true,
            "lines": ["Order Total: $40.00"]
        })));
        assert_eq!(
            checkout.passive_decision,
            PassiveDecision::Suggest {
                reason: "checkout_form".to_owned()
            }
        );
    }

    #[test]
    fn passive_decision_captures_structured_order_json_ld() {
        let inspection = inspect_page_bundle(&bundle(json!({
            "pageUrl": "https://shop.example/done",
            "title": "Done",
            "jsonLd": [{
                "@type": "Order",
                "orderNumber": "LD-8811",
                "orderDate": "2026-12-15",
                "totalPaymentDue": { "@type": "MonetaryAmount", "value": "39.00" }
            }]
        })));
        assert_eq!(
            inspection.passive_decision,
            PassiveDecision::Capture {
                order_id: "LD-8811".to_owned(),
                basis: "structured_order_ld".to_owned()
            }
        );
    }

    #[test]
    fn homepage_catalog_title_with_bare_order_phrase_is_not_an_order() {
        let homepage = inspect_page_bundle(&bundle(json!({
            "pageUrl": "https://shop.example/",
            "title": "Synthetic Store",
            "kind": "page",
            "lines": ["Order 10-15 boxes for a discount"],
            "compactText": "Synthetic Store\nOrder 10-15 boxes for a discount",
        })));
        assert_eq!(homepage.kind, "page");
        assert_eq!(homepage.order_id, None);
        assert!(homepage.strong_order_ids.is_empty());
        assert!(homepage.candidate_order_ids.is_empty());
        assert!(!homepage.receipt_signals);
        assert_eq!(
            homepage.passive_decision,
            PassiveDecision::Ignore {
                reason: "not_a_receipt".to_owned()
            }
        );
    }

    #[test]
    fn passive_decision_rejects_inbox_even_with_order_json_ld() {
        let inspection = inspect_page_bundle(&bundle(json!({
            "pageUrl": "https://mail.example/inbox",
            "title": "Inbox",
            "jsonLd": [{
                "@type": "Order",
                "orderNumber": "LD-9991",
                "orderDate": "2026-12-15",
                "totalPaymentDue": { "@type": "MonetaryAmount", "value": "55.00" }
            }],
            "passiveContext": {
                "primaryOrderIds": [],
                "multiRecordView": true,
                "hasTotalLine": false,
                "hasTransactionContext": false
            }
        })));
        assert_eq!(
            inspection.passive_decision,
            PassiveDecision::Ignore {
                reason: "multi_record_view".to_owned()
            }
        );
    }
}
