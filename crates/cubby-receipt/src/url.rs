//! Retailer URLs in the one spelling a capture may carry.
//!
//! Every function takes an absolute URL as a browser serializes it (an
//! element's `href`, `src` or `currentSrc`): lowercase scheme and host, no
//! default port. A spelling a browser would rewrite is refused, never repaired,
//! so the result is the same string the WHATWG URL parser would produce.

const RETAILER: &str = "https://www.amazon.com";
const IMAGE_ORIGINS: [&str; 2] = [
    "https://m.media-amazon.com",
    "https://images-na.ssl-images-amazon.com",
];
const IMAGE_PATH: &str = "/images/I/";
/// The schema's cap; a longer image address is not sent.
const MAX_IMAGE_URL: usize = 1000;

/// Which receipt an order details page prints.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum OrderPage {
    Standard,
    Fresh,
    WholeFoods,
}

const ORDER_PAGES: [(&str, OrderPage); 5] = [
    ("/uff/your-account/order-details", OrderPage::Fresh),
    ("/fopo/order-details", OrderPage::WholeFoods),
    ("/gp/your-account/order-details", OrderPage::Standard),
    ("/your-orders/order-details", OrderPage::Standard),
    ("/gp/css/summary/edit.html", OrderPage::Standard),
];

/// `ddd-ddddddd-ddddddd`.
pub fn is_order_number(text: &str) -> bool {
    let bytes = text.as_bytes();
    bytes.len() == 19
        && bytes.iter().enumerate().all(|(index, byte)| match index {
            3 | 11 => *byte == b'-',
            _ => byte.is_ascii_digit(),
        })
}

/// The receipt a canonical order page address names: the order details path
/// and its order number, with no other parameter.
pub fn order_page(page_url: &str, order_id: &str) -> Option<OrderPage> {
    let path = page_url
        .strip_prefix(RETAILER)?
        .strip_suffix(order_id)?
        .strip_suffix("?orderID=")?;
    ORDER_PAGES.iter().find_map(|(page, kind)| {
        // Only `edit.html` is a file; the others may end in a slash.
        let directory = !page.ends_with(".html");
        (path == *page || (directory && path.strip_suffix('/') == Some(*page))).then_some(*kind)
    })
}

/// The path of `url` on `origin`, without query or fragment. `None` when the
/// address has another host, a port or credentials.
fn path_on<'a>(url: &'a str, origin: &str) -> Option<&'a str> {
    let rest = url.strip_prefix(origin)?;
    rest.starts_with('/')
        .then(|| rest.split(['?', '#']).next().unwrap_or(rest))
}

/// The canonical product page, `https://www.amazon.com/dp/<ASIN>`, for a
/// product link on the retailer: `/dp/<ASIN>` or `/gp/product/<ASIN>` anywhere
/// in the path. Titles, tracking segments, query and fragment are dropped.
#[must_use]
pub fn product_url(url: &str) -> Option<String> {
    let path = path_on(url, RETAILER)?;
    let asin = path.char_indices().find_map(|(start, _)| {
        ["/dp/", "/gp/product/"].iter().find_map(|marker| {
            let rest = path[start..].strip_prefix(marker)?;
            let asin = rest.get(..10)?;
            let complete = rest.len() == 10 || rest.as_bytes()[10] == b'/';
            (complete
                && asin
                    .bytes()
                    .all(|byte| byte.is_ascii_uppercase() || byte.is_ascii_digit()))
            .then_some(asin)
        })
    })?;
    Some(format!("{RETAILER}/dp/{asin}"))
}

/// The canonical first-party product image: an allowlisted image host and an
/// `/images/I/` path, with the regional proxy prefix (`/images/W/<x>`)
/// removed. Signed query values, credentials and fragments never survive.
#[must_use]
pub fn image_url(url: &str) -> Option<String> {
    let (origin, path) = IMAGE_ORIGINS
        .iter()
        .find_map(|origin| Some((*origin, path_on(url, origin)?)))?;
    let path = path
        .strip_prefix("/images/W/")
        .and_then(|rest| rest.split_once('/'))
        .filter(|(region, _)| !region.is_empty())
        .and_then(|(_, rest)| rest.strip_prefix("images/I/"))
        .map_or_else(|| path.to_owned(), |rest| format!("{IMAGE_PATH}{rest}"));
    let stable = path.starts_with(IMAGE_PATH)
        && path.bytes().all(is_stable_path_byte)
        && !path.split('/').any(is_dot_segment);
    (stable && origin.len() + path.len() <= MAX_IMAGE_URL).then(|| format!("{origin}{path}"))
}

/// A byte the URL parser leaves alone in a path. It percent-encodes controls,
/// space, non-ASCII and `"#<>?`{}`, and turns `\` into `/`. `^` is refused too:
/// runtimes disagree on whether it is encoded.
fn is_stable_path_byte(byte: u8) -> bool {
    byte.is_ascii_graphic() && !b"\"#<>?`{}\\^".contains(&byte)
}

/// `.` and `..`, which the URL parser resolves, in any percent-encoded form.
fn is_dot_segment(segment: &str) -> bool {
    let segment = segment.to_ascii_lowercase().replace("%2e", ".");
    segment == "." || segment == ".."
}

#[cfg(test)]
mod tests {
    use super::*;

    const ORDER: &str = "111-0000000-0000001";

    #[test]
    fn names_the_receipt_an_order_page_prints() {
        for (path, kind) in [
            ("/gp/your-account/order-details", OrderPage::Standard),
            ("/gp/your-account/order-details/", OrderPage::Standard),
            ("/your-orders/order-details", OrderPage::Standard),
            ("/gp/css/summary/edit.html", OrderPage::Standard),
            ("/uff/your-account/order-details", OrderPage::Fresh),
            ("/fopo/order-details/", OrderPage::WholeFoods),
        ] {
            let page = format!("https://www.amazon.com{path}?orderID={ORDER}");
            assert_eq!(order_page(&page, ORDER), Some(kind), "{page}");
        }
        for page in [
            "https://www.amazon.com/gp/css/order-history?orderID=111-0000000-0000001",
            "https://www.amazon.com/gp/css/summary/edit.html/?orderID=111-0000000-0000001",
            "https://www.amazon.com/fopo/order-details//?orderID=111-0000000-0000001",
            "https://www.amazon.com/fopo/order-details?ref=x&orderID=111-0000000-0000001",
            "https://www.amazon.com/fopo/order-details?orderID=111-0000000-0000001&ref=x",
            "https://www.amazon.com/fopo/order-details?orderID=111-0000000-0000002",
            "https://www.amazon.com:443/fopo/order-details?orderID=111-0000000-0000001",
            "https://smile.amazon.com/fopo/order-details?orderID=111-0000000-0000001",
            "http://www.amazon.com/fopo/order-details?orderID=111-0000000-0000001",
        ] {
            assert_eq!(order_page(page, ORDER), None, "{page}");
        }
    }

    #[test]
    fn recognizes_order_numbers() {
        assert!(is_order_number(ORDER));
        for text in [
            "111-0000000-000001",
            "1110000000-0000001",
            "",
            "١١١-0000000-0000001",
        ] {
            assert!(!is_order_number(text), "{text}");
        }
    }

    #[test]
    fn canonicalizes_product_links() {
        let canonical = Some("https://www.amazon.com/dp/B000000001".to_owned());
        for link in [
            "https://www.amazon.com/dp/B000000001",
            "https://www.amazon.com/dp/B000000001/",
            "https://www.amazon.com/dp/B000000001?ref=ppx_yo2ov_dt_b_fed_asin_title",
            "https://www.amazon.com/gp/product/B000000001#reviews",
            "https://www.amazon.com/Synthetic-Widget/dp/B000000001/ref=sr_1_1?k=widget",
        ] {
            assert_eq!(product_url(link), canonical, "{link}");
        }
        for link in [
            "https://www.amazon.com/dp/B00000000",
            "https://www.amazon.com/dp/B0000000011",
            "https://www.amazon.com/dp/b000000001",
            "https://www.amazon.com/s?k=/dp/B000000001",
            "https://www.amazon.com.example/dp/B000000001",
            "https://user@www.amazon.com/dp/B000000001",
            "https://www.amazon.co.uk/dp/B000000001",
            "/dp/B000000001",
        ] {
            assert_eq!(product_url(link), None, "{link}");
        }
    }

    #[test]
    fn canonicalizes_product_images() {
        let canonical =
            Some("https://m.media-amazon.com/images/I/sample._AC_SX300_.jpg".to_owned());
        for image in [
            "https://m.media-amazon.com/images/I/sample._AC_SX300_.jpg",
            "https://m.media-amazon.com/images/I/sample._AC_SX300_.jpg?tracking=discard#private",
            "https://m.media-amazon.com/images/W/example/images/I/sample._AC_SX300_.jpg",
        ] {
            assert_eq!(image_url(image), canonical, "{image}");
        }
        assert_eq!(
            image_url("https://images-na.ssl-images-amazon.com/images/I/a+b%2Bc,1|2.jpg"),
            Some("https://images-na.ssl-images-amazon.com/images/I/a+b%2Bc,1|2.jpg".to_owned())
        );
        for image in [
            "https://m.media-amazon.com/images/G/01/sprite.png",
            "https://m.media-amazon.com/images/W//images/I/sample.jpg",
            "https://m.media-amazon.com/images/I/../G/sprite.png",
            "https://m.media-amazon.com/images/I/%2E%2e/G/sprite.png",
            "https://m.media-amazon.com/images/I/a b.jpg",
            "https://m.media-amazon.com/images/I/é.jpg",
            "https://m.media-amazon.com/images/I/a\\b.jpg",
            "https://m.media-amazon.com:443/images/I/sample.jpg",
            "https://user:secret@m.media-amazon.com/images/I/sample.jpg",
            "https://m.media-amazon.com.example/images/I/sample.jpg",
            "https://example.com/images/I/sample.jpg",
            "http://m.media-amazon.com/images/I/sample.jpg",
            "data:image/png;base64,AAAA",
        ] {
            assert_eq!(image_url(image), None, "{image}");
        }
        let long = format!("https://m.media-amazon.com/images/I/{}", "a".repeat(1000));
        assert_eq!(image_url(&long), None);
    }
}
