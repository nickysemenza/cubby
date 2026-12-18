//! The strict JSON-LD and OpenGraph allowlists of the extension's page reader
//! (`compact-bundle.ts` `scrubLd` and `readOpenGraph`), applied again after
//! the page: only schema.org types that describe a product, order, invoice or
//! recipe, each with only the fields named for it, so contact, address,
//! account, customer and loyalty fields and untyped objects never pass. URLs
//! keep only origin and path; every other string is redacted. Scrubbing
//! scrubbed output changes nothing.

use crate::redact::{decode_strict, resolve};
use crate::{js, lazy_regex};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::collections::{BTreeMap, HashMap};
use std::sync::LazyLock;
#[cfg(feature = "wasm")]
use tsify_next::Tsify;

const NAMED: &[&str] = &["@type", "@id", "name"];
const DESCRIBED: &[&str] = &["description", "url", "image"];
const PRICED: &[&str] = &[
    "price",
    "priceCurrency",
    "minPrice",
    "maxPrice",
    "valueAddedTaxIncluded",
    "unitCode",
    "unitText",
    "referenceQuantity",
    "priceType",
    "eligibleQuantity",
];
const IDENTIFIED: &[&str] = &[
    "sku",
    "gtin",
    "gtin8",
    "gtin12",
    "gtin13",
    "gtin14",
    "mpn",
    "asin",
    "isbn",
    "productID",
];
const PRODUCT_OWN: &[&str] = &[
    "brand",
    "manufacturer",
    "model",
    "category",
    "color",
    "size",
    "material",
    "pattern",
    "weight",
    "height",
    "width",
    "depth",
    "itemCondition",
    "offers",
    "aggregateRating",
    "hasVariant",
    "isVariantOf",
    "variesBy",
    "productGroupID",
    "releaseDate",
    "nutrition",
    "ingredients",
];
const ORDER: &[&str] = &[
    "@type",
    "@id",
    "orderNumber",
    "confirmationNumber",
    "orderDate",
    "orderStatus",
    "price",
    "priceCurrency",
    "currency",
    "totalPaymentDue",
    "paymentMethod",
    "discount",
    "discountCurrency",
    "merchant",
    "seller",
    "broker",
    "orderedItem",
    "acceptedOffer",
    "partOfInvoice",
    "orderDelivery",
    "url",
];
const ENUM_OBJECT: &[&str] = &["value", "@value", "url", "alternateName"];
const EVENT_OWN: &[&str] = &[
    "startDate",
    "endDate",
    "doorTime",
    "eventStatus",
    "eventAttendanceMode",
    "location",
    "performer",
    "organizer",
    "offers",
    "subEvent",
    "superEvent",
];

/// Each allowed type (lower-cased local name) and the fields it keeps.
static LD_FIELDS: LazyLock<HashMap<&'static str, Vec<&'static str>>> = LazyLock::new(|| {
    let join = |parts: &[&[&'static str]]| parts.concat();
    let product = join(&[NAMED, DESCRIBED, IDENTIFIED, PRODUCT_OWN]);
    HashMap::from([
        ("order", ORDER.to_vec()),
        (
            "invoice",
            join(&[
                ORDER,
                &[
                    "referencesOrder",
                    "paymentDueDate",
                    "paymentStatus",
                    "provider",
                ],
            ]),
        ),
        (
            "orderitem",
            vec![
                "@type",
                "@id",
                "orderItemNumber",
                "orderItemStatus",
                "orderQuantity",
                "orderedItem",
                "orderDelivery",
            ],
        ),
        (
            "offer",
            join(&[
                NAMED,
                DESCRIBED,
                PRICED,
                IDENTIFIED,
                &[
                    "lowPrice",
                    "highPrice",
                    "offerCount",
                    "priceSpecification",
                    "priceValidUntil",
                    "availability",
                    "itemCondition",
                    "itemOffered",
                    "seller",
                ],
            ]),
        ),
        ("product", product.clone()),
        ("productgroup", product.clone()),
        ("productmodel", product),
        ("brand", join(&[NAMED, &["url", "logo"]])),
        ("organization", join(&[NAMED, &["url", "logo"]])),
        ("person", vec!["@type", "name"]),
        (
            "monetaryamount",
            vec!["@type", "value", "currency", "minValue", "maxValue"],
        ),
        ("pricespecification", join(&[&["@type"], PRICED])),
        (
            "quantitativevalue",
            vec![
                "@type", "value", "unitCode", "unitText", "minValue", "maxValue",
            ],
        ),
        (
            "aggregaterating",
            vec![
                "@type",
                "ratingValue",
                "ratingCount",
                "reviewCount",
                "bestRating",
                "worstRating",
            ],
        ),
        (
            "recipe",
            join(&[
                NAMED,
                DESCRIBED,
                &[
                    "author",
                    "publisher",
                    "datePublished",
                    "keywords",
                    "recipeCategory",
                    "recipeCuisine",
                    "recipeYield",
                    "recipeIngredient",
                    "recipeInstructions",
                    "prepTime",
                    "cookTime",
                    "totalTime",
                    "suitableForDiet",
                    "nutrition",
                    "aggregateRating",
                ],
            ]),
        ),
        (
            "howtostep",
            vec!["@type", "name", "text", "url", "image", "itemListElement"],
        ),
        (
            "howtosection",
            vec!["@type", "name", "text", "itemListElement"],
        ),
        (
            "nutritioninformation",
            vec![
                "@type",
                "calories",
                "servingSize",
                "carbohydrateContent",
                "cholesterolContent",
                "fatContent",
                "fiberContent",
                "proteinContent",
                "saturatedFatContent",
                "sodiumContent",
                "sugarContent",
                "transFatContent",
                "unsaturatedFatContent",
            ],
        ),
        (
            "imageobject",
            vec![
                "@type",
                "url",
                "contentUrl",
                "thumbnailUrl",
                "width",
                "height",
                "caption",
            ],
        ),
        (
            "parceldelivery",
            vec![
                "@type",
                "deliveryStatus",
                "expectedArrivalFrom",
                "expectedArrivalUntil",
                "hasDeliveryMethod",
                "carrier",
                "provider",
                "itemShipped",
            ],
        ),
        ("paymentmethod", join(&[NAMED, ENUM_OBJECT])),
        ("orderstatus", join(&[NAMED, ENUM_OBJECT])),
        ("paymentstatustype", join(&[NAMED, ENUM_OBJECT])),
        ("event", join(&[NAMED, DESCRIBED, EVENT_OWN])),
        ("place", join(&[NAMED, &["url", "address"]])),
        (
            "postaladdress",
            vec![
                "@type",
                "addressLocality",
                "addressRegion",
                "addressCountry",
            ],
        ),
        (
            "eventreservation",
            vec![
                "@type",
                "@id",
                "reservationId",
                "reservationNumber",
                "reservationStatus",
                "bookingTime",
                "totalPrice",
                "priceCurrency",
                "broker",
                "provider",
                "reservationFor",
                "reservedTicket",
            ],
        ),
        (
            "ticket",
            vec![
                "@type",
                "name",
                "ticketNumber",
                "totalPrice",
                "priceCurrency",
            ],
        ),
        ("webpage", vec!["@type", "@id", "mainEntity"]),
    ])
});

/// Canonical JSON-LD allowlist exported to the Chrome page bundle so the
/// in-page scrubber and the Rust/WASM worker share one single definition.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "wasm", derive(Tsify))]
#[serde(rename_all = "camelCase")]
pub struct JsonLdSchema {
    #[cfg_attr(feature = "wasm", tsify(type = "Record<string, string[]>"))]
    pub fields: BTreeMap<String, Vec<String>>,
    #[cfg_attr(feature = "wasm", tsify(type = "Record<string, string>"))]
    pub aliases: BTreeMap<String, String>,
    #[cfg_attr(feature = "wasm", tsify(type = "Record<string, string[]>"))]
    pub implied: BTreeMap<String, Vec<String>>,
}

const LD_ALIAS_PAIRS: &[(&str, &str)] = &[
    ("aggregateoffer", "offer"),
    ("unitpricespecification", "pricespecification"),
    ("paymentcard", "paymentmethod"),
    ("creditcard", "paymentmethod"),
    ("itempage", "webpage"),
    ("article", "webpage"),
    ("newsarticle", "webpage"),
    ("blogposting", "webpage"),
    ("musicevent", "event"),
    ("festival", "event"),
    ("comedyevent", "event"),
    ("theaterevent", "event"),
    ("sportsevent", "event"),
    ("socialevent", "event"),
    ("danceevent", "event"),
    ("performinggroup", "organization"),
    ("musicgroup", "organization"),
    ("musicvenue", "place"),
    ("stadiumorarena", "place"),
    ("performingartstheater", "place"),
    ("civicstructure", "place"),
];

const LD_IMPLIED_PAIRS: &[(&str, &[&str])] = &[
    ("offers", &["offer"]),
    ("acceptedOffer", &["offer"]),
    ("itemOffered", &["product"]),
    ("itemShipped", &["product"]),
    ("hasVariant", &["product"]),
    ("orderedItem", &["orderitem", "product"]),
    ("isVariantOf", &["productgroup"]),
    ("brand", &["brand"]),
    ("manufacturer", &["organization"]),
    ("seller", &["organization"]),
    ("merchant", &["organization"]),
    ("broker", &["organization"]),
    ("provider", &["organization"]),
    ("carrier", &["organization"]),
    ("publisher", &["organization"]),
    ("author", &["person"]),
    ("image", &["imageobject"]),
    ("logo", &["imageobject"]),
    ("nutrition", &["nutritioninformation"]),
    ("aggregateRating", &["aggregaterating"]),
    ("priceSpecification", &["pricespecification"]),
    ("totalPaymentDue", &["monetaryamount", "pricespecification"]),
    ("weight", &["quantitativevalue"]),
    ("height", &["quantitativevalue"]),
    ("width", &["quantitativevalue"]),
    ("depth", &["quantitativevalue"]),
    ("eligibleQuantity", &["quantitativevalue"]),
    ("referenceQuantity", &["quantitativevalue"]),
    ("orderQuantity", &["quantitativevalue"]),
    ("recipeInstructions", &["howtostep", "howtosection"]),
    ("itemListElement", &["howtostep", "howtosection"]),
    ("partOfInvoice", &["invoice"]),
    ("referencesOrder", &["order"]),
    ("orderDelivery", &["parceldelivery"]),
    ("paymentMethod", &["paymentmethod"]),
    ("orderStatus", &["orderstatus"]),
    ("orderItemStatus", &["orderstatus"]),
    ("paymentStatus", &["paymentstatustype"]),
    ("location", &["place"]),
    ("address", &["postaladdress"]),
    ("performer", &["organization", "person"]),
    ("organizer", &["organization"]),
    ("subEvent", &["event"]),
    ("superEvent", &["event"]),
    ("reservationFor", &["event"]),
    ("reservedTicket", &["ticket"]),
];

/// Returns the canonical JSON-LD allowlist schema tables.
pub fn json_ld_schema() -> JsonLdSchema {
    JsonLdSchema {
        fields: LD_FIELDS
            .iter()
            .map(|(k, v)| ((*k).to_owned(), v.iter().map(|f| (*f).to_owned()).collect()))
            .collect(),
        aliases: LD_ALIAS_PAIRS
            .iter()
            .map(|(k, v)| ((*k).to_owned(), (*v).to_owned()))
            .collect(),
        implied: LD_IMPLIED_PAIRS
            .iter()
            .map(|(k, v)| ((*k).to_owned(), v.iter().map(|t| (*t).to_owned()).collect()))
            .collect(),
    }
}

/// Schema.org subtypes that read exactly like an allowed type.
fn alias(name: &str) -> &str {
    LD_ALIAS_PAIRS
        .iter()
        .find_map(|(from, to)| (*from == name).then_some(*to))
        .unwrap_or(name)
}

/// What an object without `@type` is read as, by the field holding it.
fn implied(field: &str) -> &'static [&'static str] {
    LD_IMPLIED_PAIRS
        .iter()
        .find_map(|(key, types)| (*key == field).then_some(*types))
        .unwrap_or(&[])
}

// Enumeration values, whose vocabulary URL may name its member in a fragment.
lazy_regex!(
    ENUM_FIELD,
    r"^(?:availability|itemCondition|orderStatus|orderItemStatus|paymentMethod|paymentStatus|deliveryStatus|hasDeliveryMethod|eventStatus|eventAttendanceMode|reservationStatus)$"
);
lazy_regex!(
    VOCABULARY,
    r"(?i)^https?://(?:www\.)?(?:schema\.org|purl\.org)/"
);
lazy_regex!(
    URL_FIELD,
    r"^(?:@id|url|image|logo|contentUrl|thumbnailUrl|sameAs|item)$"
);
lazy_regex!(WEB_URL, r"(?i)^(?:https?:)?//");
lazy_regex!(TYPE_PREFIX, format!("^{}*[/:#]", js::DOT));

/// `raw` as origin and path, resolved against `base_url`, for the given
/// schemes; `None` when it is not such a URL or when its path carries
/// malformed percent-encoding or an email address (single- or double-encoded).
fn bare(raw: &str, base_url: Option<&str>, schemes: &[&str]) -> Option<String> {
    let url = resolve(raw, base_url)?;
    if !schemes.contains(&url.scheme()) || !url.username().is_empty() || url.password().is_some() {
        return None;
    }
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

struct Scrubber<'a> {
    base_url: Option<&'a str>,
}

impl Scrubber<'_> {
    /// A string: a web URL loses its query and fragment, a non-URL in a URL
    /// field is dropped, anything else is bounded in length.
    fn string(&self, value: &str, field: &str) -> Option<Value> {
        let trimmed = js::trim(value);
        let url_field = URL_FIELD.is_match(field);
        if !url_field && !WEB_URL.is_match(trimmed) {
            return Some(Value::String(js::slice16(value, 5_000)));
        }
        if ENUM_FIELD.is_match(field) && VOCABULARY.is_match(trimmed) {
            let url = resolve(trimmed, self.base_url)?;
            if !matches!(url.scheme(), "https" | "http")
                || !url.username().is_empty()
                || url.password().is_some()
            {
                return None;
            }
            let decoded_path = decode_strict(url.path())?;
            if decoded_path.iter().any(|form| form.contains('@')) {
                return None;
            }
            let mut out = format!("{}{}", url.origin().ascii_serialization(), url.path());
            if let Some(frag) = url.fragment() {
                let decoded_frag = decode_strict(frag)?;
                if decoded_frag.iter().any(|form| form.contains('@')) {
                    return None;
                }
                out.push('#');
                out.push_str(frag);
            }
            return Some(Value::String(js::slice16(&out, 500)));
        }
        let bare = bare(trimmed, self.base_url, &["https", "http"])?;
        Some(Value::String(js::slice16(&bare, 2_000)))
    }

    fn types(record: &Map<String, Value>) -> Vec<String> {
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

    /// A value with only allowlisted types and fields kept; `None` drops it.
    /// `field` is "" at the top of a script.
    fn scrub(&self, node: &Value, field: &str, depth: usize) -> Option<Value> {
        if depth > 10 {
            return None;
        }
        match node {
            Value::String(text) => self.string(text, field),
            Value::Number(_) | Value::Bool(_) | Value::Null => Some(node.clone()),
            Value::Array(items) => {
                let kept: Vec<Value> = items
                    .iter()
                    .take(200)
                    .filter_map(|item| {
                        let clean = self.scrub(item, field, depth + 1);
                        // Never silently shrink a split-tender paymentMethod
                        // list into one clean card.
                        if clean.is_none() && field == "paymentMethod" && !item.is_null() {
                            return Some(Value::String("unknown".to_owned()));
                        }
                        clean
                    })
                    .collect();
                (!kept.is_empty()).then_some(Value::Array(kept))
            }
            Value::Object(record) => self.object(record, field, depth),
        }
    }

    fn object(&self, record: &Map<String, Value>, field: &str, depth: usize) -> Option<Value> {
        let declared: Vec<String> = Self::types(record)
            .iter()
            .map(|name| alias(name).to_owned())
            .collect();
        let read_as: Vec<&str> = if declared.is_empty() {
            implied(field).to_vec()
        } else {
            declared
                .iter()
                .map(String::as_str)
                .filter(|name| LD_FIELDS.contains_key(name))
                .collect()
        };
        let mut out = Map::new();
        // Only a script's own top level names its vocabulary.
        if field.is_empty()
            && let Some(Value::String(context)) = record.get("@context")
            && let Some(clean_context) = bare(context, None, &["https", "http"])
            && VOCABULARY.is_match(&format!("{clean_context}/"))
        {
            out.insert(
                "@context".to_owned(),
                Value::String(clean_context.trim_end_matches('/').to_owned()),
            );
        }
        if read_as.is_empty() {
            // An untyped top level is a container for its `@graph`, nothing else.
            if !declared.is_empty() || !field.is_empty() {
                return None;
            }
            let graph = self.scrub(record.get("@graph")?, "@graph", depth + 1)?;
            out.insert("@graph".to_owned(), graph);
            return Some(Value::Object(out));
        }
        let fields: Vec<&str> = read_as
            .iter()
            .filter_map(|name| LD_FIELDS.get(name))
            .flatten()
            .copied()
            .collect();
        for (key, value) in record {
            if !fields.contains(&key.as_str()) {
                continue;
            }
            if key == "@type" {
                // Type names only: never an object passed off as a type, and
                // URL-shaped type IRIs are scrubbed like any other URL.
                let names: Vec<Value> = match value {
                    Value::Array(items) => items.iter().collect::<Vec<_>>(),
                    other => vec![other],
                }
                .into_iter()
                .filter_map(Value::as_str)
                .filter_map(|name| {
                    let trimmed = js::trim(name);
                    if WEB_URL.is_match(trimmed) {
                        bare(trimmed, self.base_url, &["https", "http"])
                            .map(|url| Value::String(js::slice16(&url, 200)))
                    } else {
                        Some(Value::String(js::slice16(trimmed, 200)))
                    }
                })
                .collect();
                if let Some(first) = names.first() {
                    let kept = if value.is_array() {
                        Value::Array(names.iter().take(10).cloned().collect())
                    } else {
                        first.clone()
                    };
                    out.insert(key.clone(), kept);
                }
                continue;
            }
            if let Some(clean) = self.scrub(value, key, depth + 1) {
                out.insert(key.clone(), clean);
            }
        }
        // An object left with nothing but its type and id says nothing,
        // except a PaymentMethod or a status whose vocabulary `@id` names it.
        let enumeration = read_as
            .iter()
            .any(|name| matches!(*name, "paymentmethod" | "orderstatus" | "paymentstatustype"));
        if enumeration && out.get("@id").is_some_and(Value::is_string) {
            return Some(Value::Object(out));
        }
        out.keys()
            .any(|key| key != "@type" && key != "@id" && key != "@context")
            .then_some(Value::Object(out))
    }
}

/// Each JSON-LD script's parsed value scrubbed against the allowlist, with
/// relative URLs resolved against `base_url`; scripts that keep nothing are
/// dropped, and at most 10 are kept.
pub fn scrub_json_ld(values: &[Value], base_url: Option<&str>) -> Vec<Value> {
    let scrubber = Scrubber { base_url };
    values
        .iter()
        .filter_map(|value| scrubber.scrub(value, "", 0))
        .take(10)
        .collect()
}

lazy_regex!(OG_KEY, r"^(?:og|product|twitter):");
lazy_regex!(OG_SECRET_KEY, r"token|csrf|nonce|session");
lazy_regex!(
    OG_URL_KEY,
    r"^(?:og:url|og:image(?::(?:url|secure_url))?|og:video(?::(?:url|secure_url))?|og:audio(?::(?:url|secure_url))?|twitter:image(?::src)?|twitter:url|product:retailer_item_url)$"
);
lazy_regex!(
    OG_TEXT_KEY,
    r"(?:^|:)(?:alt|title|description|site_name|locale|type)$"
);
lazy_regex!(URL_START, r"(?i)^(?:https?://|//|/|\.\.?/)");
lazy_regex!(FILE_EXTENSION, r"(?i)\.[a-z0-9]{2,5}(?:[?#]|$)");

/// OpenGraph, product and Twitter meta entries (in page order) as the page
/// reader keeps them: secret-looking keys dropped, URL keys reduced to origin
/// and path (or dropped), text redacted, at most 40 entries.
pub fn scrub_open_graph(
    entries: &[(String, String)],
    base_url: Option<&str>,
) -> Map<String, Value> {
    let mut open_graph = Map::new();
    for (raw_key, content) in entries {
        let key = raw_key.to_lowercase();
        if js::len16(&key) > 100 || !OG_KEY.is_match(&key) || OG_SECRET_KEY.is_match(&key) {
            continue;
        }
        let raw = js::slice16(&js::collapse(content), 2_000);
        if raw.is_empty() {
            continue;
        }
        let url_key = OG_URL_KEY.is_match(&key);
        let spaced = raw.chars().any(js::is_space);
        let url_like = !OG_TEXT_KEY.is_match(&key) && !spaced && URL_START.is_match(&raw);
        let url_value = !spaced
            && (URL_START.is_match(&raw) || raw.contains('/') || FILE_EXTENSION.is_match(&raw));
        let value = if url_key {
            url_value
                .then(|| bare(&raw, base_url, &["https", "http"]))
                .flatten()
        } else if url_like {
            // A URL-shaped entry rejected by `bare` drops cleanly rather than
            // falling back to raw text.
            bare(&raw, base_url, &["https", "http"])
        } else {
            Some(js::slice16(&raw, 500))
        };
        if let Some(value) = value
            && open_graph.len() < 40
        {
            open_graph.insert(key, Value::String(value));
        }
    }
    open_graph
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const BASE: Option<&str> = Some("https://shop.example/orders/1");

    #[test]
    fn keeps_package_label_and_drops_customer_fields() {
        let mut listing = json!({
            "@type":"Product", "name":"Example flakes", "gtin12":"012345678905",
            "ingredients":"Oats, salt", "weight":"350 g",
            "nutrition":{"servingSize":"35 g", "calories":"120 kcal"}
        });
        let expected = listing.clone();
        listing["customer"] = json!("private");
        assert_eq!(scrub_json_ld(&[listing], BASE), vec![expected]);
    }

    #[test]
    fn keeps_order_facts_and_drops_people() {
        let input = json!({
            "@context": "https://schema.org",
            "@type": "Order",
            "orderNumber": "SYN-1001",
            "customer": {"@type": "Person", "name": "Jane Example", "email": "jane@example.com"},
            "billingAddress": {"streetAddress": "1 Example Way"},
            "orderStatus": "https://schema.org/OrderDelivered?x=1",
            "paymentMethod": [{"@type": "PaymentCard", "name": "Card 4111 1111 1111 1111"}, {"@type": "LoyaltyProgram", "name": "pts"}],
            "totalPaymentDue": {"value": "42.50", "currency": "USD"},
            "url": "/orders/1?token=secret#frag",
            "orderedItem": [{"orderQuantity": 2, "orderedItem": {"name": "Widget", "gtin13": "0012345678905", "image": "https://cdn.shop.example/w.jpg?sig=1"}}],
            "seller": {"name": "Synthetic Shop", "telephone": "555-0100"}
        });
        let scrubbed = scrub_json_ld(&[input], BASE);
        assert_eq!(
            scrubbed,
            [json!({
                "@context": "https://schema.org",
                "@type": "Order",
                "orderNumber": "SYN-1001",
                "orderStatus": "https://schema.org/OrderDelivered",
                "paymentMethod": [{"@type": "PaymentCard", "name": "Card 4111 1111 1111 1111"}, "unknown"],
                "totalPaymentDue": {"value": "42.50", "currency": "USD"},
                "url": "https://shop.example/orders/1",
                "orderedItem": [{"orderQuantity": 2, "orderedItem": {"name": "Widget", "gtin13": "0012345678905", "image": "https://cdn.shop.example/w.jpg"}}],
                "seller": {"name": "Synthetic Shop"}
            })]
        );
        // Idempotent.
        assert_eq!(scrub_json_ld(&scrubbed, BASE), scrubbed);
    }

    #[test]
    fn keeps_music_event_lineup_and_strips_address_pii() {
        let input = json!({
            "@context": "https://schema.org",
            "@type": "MusicEvent",
            "name": "Synthetic Sound Night",
            "startDate": "2026-09-12T20:00:00-07:00",
            "endDate": "2026-09-12T23:30:00-07:00",
            "eventStatus": "https://schema.org/EventScheduled",
            "location": {
                "@type": "MusicVenue",
                "name": "Harbor Hall",
                "address": {
                    "@type": "PostalAddress",
                    "streetAddress": "999 Private St",
                    "addressLocality": "Portland",
                    "addressRegion": "OR",
                    "addressCountry": "US"
                }
            },
            "performer": [
                {"@type": "MusicGroup", "name": "Synth Duo", "email": "booking@example.com"},
                {"@type": "Person", "name": "Guest DJ", "telephone": "555-0199"}
            ]
        });
        let scrubbed = scrub_json_ld(&[input], BASE);
        assert_eq!(
            scrubbed,
            [json!({
                "@context": "https://schema.org",
                "@type": "MusicEvent",
                "name": "Synthetic Sound Night",
                "startDate": "2026-09-12T20:00:00-07:00",
                "endDate": "2026-09-12T23:30:00-07:00",
                "eventStatus": "https://schema.org/EventScheduled",
                "location": {
                    "@type": "MusicVenue",
                    "name": "Harbor Hall",
                    "address": {
                        "@type": "PostalAddress",
                        "addressLocality": "Portland",
                        "addressRegion": "OR",
                        "addressCountry": "US"
                    }
                },
                "performer": [
                    {"@type": "MusicGroup", "name": "Synth Duo"},
                    {"@type": "Person", "name": "Guest DJ"}
                ]
            })]
        );
        assert_eq!(scrub_json_ld(&scrubbed, BASE), scrubbed);
    }

    #[test]
    fn untyped_and_unknown_drop() {
        assert!(
            scrub_json_ld(
                &[
                    json!({"name": "x"}),
                    json!({"@type": "WebSite", "name": "x"})
                ],
                BASE
            )
            .is_empty()
        );
        assert_eq!(
            scrub_json_ld(
                &[
                    json!({"@graph": [{"@type": "Product", "name": "W"}, {"@type": "WebSite", "name": "S"}]})
                ],
                BASE
            ),
            [json!({"@graph": [{"@type": "Product", "name": "W"}]})]
        );
        // A type-only object says nothing, except an enumeration with an @id.
        assert!(scrub_json_ld(&[json!({"@type": "Product"})], BASE).is_empty());
        assert_eq!(
            scrub_json_ld(
                &[
                    json!({"@type": "Order", "orderStatus": {"@id": "https://schema.org/OrderReturned"}})
                ],
                BASE
            ),
            [json!({"@type": "Order", "orderStatus": {"@id": "https://schema.org/OrderReturned"}})]
        );
        // Non-URL text in a URL field drops; email in text redacts; double-encoded
        // email URLs drop, `@context` and `@type` strip query secrets, and enum URLs
        // reject encoded emails.
        assert_eq!(
            scrub_json_ld(
                &[json!({
                    "@context": "https://schema.org/?token=SECRET12345678901234567890",
                    "@type": ["Product", "https://schema.org/Product?sig=SECRET", "https://shop.example/alice%2540example.com"],
                    "name": "a@b.co",
                    "availability": "https://schema.org/InStock/alice%2540example.com?sig=SECRET",
                    "url": "https://shop.example/u/alice%2540example.com",
                    "image": "javascript:alert(1)"
                })],
                BASE
            ),
            [json!({
                "@context": "https://schema.org",
                "@type": ["Product", "https://schema.org/Product"],
                "name": "a@b.co"
            })]
        );
    }

    #[test]
    fn open_graph_keeps_urls_bare_and_text_bounded() {
        let entries: Vec<(String, String)> = [
            ("og:title", "Widget for a@b.co"),
            ("og:image", "/img/w.jpg?sig=abc"),
            ("og:url", "not a url"),
            (
                "og:see_also",
                "https://shop.example/u/alice%2540example.com?sig=SECRET",
            ),
            ("og:csrf_token", "x"),
            ("description", "not og"),
            ("product:price:amount", "12.50"),
            ("og:image:alt", "/looks/like/path"),
        ]
        .into_iter()
        .map(|(key, value)| (key.to_owned(), value.to_owned()))
        .collect();
        let scrubbed = scrub_open_graph(&entries, BASE);
        assert_eq!(
            Value::Object(scrubbed.clone()),
            json!({
                "og:title": "Widget for a@b.co",
                "og:image": "https://shop.example/img/w.jpg",
                "product:price:amount": "12.50",
                "og:image:alt": "/looks/like/path"
            })
        );
        let again: Vec<(String, String)> = scrubbed
            .iter()
            .map(|(key, value)| (key.clone(), value.as_str().unwrap_or_default().to_owned()))
            .collect();
        assert_eq!(scrub_open_graph(&again, BASE), scrubbed);
    }

    #[test]
    fn webpage_main_entity_keeps_recipe_and_drops_wrapper_metadata() {
        let scrubbed = scrub_json_ld(
            &[json!({
                "@context": "https://schema.org",
                "@type": "WebPage",
                "name": "Example Blog",
                "author": { "@type": "Person", "email": "chef@example.test" },
                "mainEntity": {
                    "@type": "Recipe",
                    "name": "Synthetic Chili Oil",
                    "recipeIngredient": ["1 cup neutral oil", "2 tbsp chili flakes"]
                }
            })],
            BASE,
        );
        assert_eq!(
            scrubbed,
            [json!({
                "@context": "https://schema.org",
                "@type": "WebPage",
                "mainEntity": {
                    "@type": "Recipe",
                    "name": "Synthetic Chili Oil",
                    "recipeIngredient": ["1 cup neutral oil", "2 tbsp chili flakes"]
                }
            })]
        );
    }

    #[test]
    fn json_ld_schema_exports_canonical_allowlist_tables() {
        let schema = json_ld_schema();
        assert_eq!(schema.fields.len(), 29);
        assert_eq!(schema.aliases.len(), 21);
        assert_eq!(schema.implied.len(), 46);
        assert!(schema.fields["order"].contains(&"totalPaymentDue".to_owned()));
        assert!(schema.fields["event"].contains(&"performer".to_owned()));
        assert!(schema.fields["webpage"].contains(&"mainEntity".to_owned()));
        assert_eq!(schema.aliases["blogposting"], "webpage");
        assert_eq!(schema.aliases["musicevent"], "event");
        assert_eq!(
            schema.implied["orderedItem"],
            vec!["orderitem".to_owned(), "product".to_owned()]
        );
        // Every alias and implied target must reference a defined type.
        for target in schema.aliases.values() {
            assert!(
                schema.fields.contains_key(target),
                "missing alias target {target}"
            );
        }
        for targets in schema.implied.values() {
            for target in targets {
                assert!(
                    schema.fields.contains_key(target),
                    "missing implied target {target}"
                );
            }
        }
    }
}
