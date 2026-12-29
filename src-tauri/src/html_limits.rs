//! Tells whether a mail's HTML can be cleaned and shown in reasonable time.
//!
//! Parsing gets slower with every open element, since most tags make the
//! parser walk through all of them: 40,000 nested `<div>`, a mail of 200 KB,
//! took `ammonia` most of a minute. How deep a document ends up is only known
//! to the parser (`<p>` closes the one before, an unclosed `<font>` returns
//! in every later paragraph), so the same parser runs here once more, bit by
//! bit and without building a document, and stops at the first limit passed.

use std::borrow::Cow;
use std::cell::Cell;
use std::rc::Rc;

use html5ever::interface::{ElementFlags, NodeOrText, QuirksMode, TreeSink};
use html5ever::tendril::{StrTendril, TendrilSink};
use html5ever::{local_name, ns, parse_fragment, Attribute, ParseOpts, QualName};

/// Browser engines themselves stop nesting at 512; long reply chains stay
/// far below.
const MAX_DEPTH: usize = 1000;
/// Enough for a mailed table of some ten thousand rows.
const MAX_NODES: usize = 500_000;
/// Looks at an open element while deciding where a tag belongs, about a second
/// for `ammonia`. Reached below the other limits by endless closing tags,
/// each of which goes through everything open.
const MAX_STEPS: usize = 50_000_000;
/// Pictures may sit in the HTML itself as `data:` URLs, hence this much.
const MAX_BYTES: usize = 64 * 1024 * 1024;
/// Attributes of one element are compared with each other.
const MAX_ATTRIBUTES: usize = 1000;
/// Between two looks at the counters. A single tag can bring back every
/// unclosed formatting element, so this is kept small.
const CHUNK_BYTES: usize = 1024;

pub fn is_reasonable_html(html: &str) -> bool {
    if html.len() > MAX_BYTES || !attributes_are_reasonable(html) {
        return false;
    }
    let sink = Counter::default();
    let (nodes, depth, steps) = (sink.nodes.clone(), sink.depth.clone(), sink.steps.clone());
    // The same context `ammonia` parses in.
    let context = QualName::new(None, ns!(html), local_name!("div"));
    let mut parser = parse_fragment(sink, ParseOpts::default(), context, Vec::new(), false);
    let mut rest = html;
    while !rest.is_empty() {
        let mut end = rest.len().min(CHUNK_BYTES);
        while !rest.is_char_boundary(end) {
            end += 1;
        }
        parser.process(StrTendril::from_slice(&rest[..end]));
        if nodes.get() > MAX_NODES || depth.get() > MAX_DEPTH || steps.get() > MAX_STEPS {
            return false;
        }
        rest = &rest[end..];
    }
    true
}

/// Counts what could be attributes between a `<` and the next `>`: the
/// tokenizer reads a tag to its end before anything above gets to see it.
/// Quoted values are skipped, a style may hold any number of spaces.
fn attributes_are_reasonable(html: &str) -> bool {
    let mut in_tag = false;
    let mut quote = None;
    let mut count = 0;
    let mut previous = b' ';
    for &byte in html.as_bytes() {
        if !in_tag {
            // A `<` before anything else is text.
            in_tag = previous == b'<' && (byte.is_ascii_alphabetic() || byte == b'/');
            count = 0;
        } else if quote.is_some() {
            if quote == Some(byte) {
                quote = None;
                // `a="1"b="2"` needs no space in between.
                count += 1;
            }
        } else if matches!(byte, b'"' | b'\'') && previous == b'=' {
            quote = Some(byte);
        } else if byte == b'>' {
            in_tag = false;
        } else if byte == b'/' || (byte.is_ascii_whitespace() && !previous.is_ascii_whitespace()) {
            count += 1;
        }
        if count > MAX_ATTRIBUTES {
            return false;
        }
        if !(byte.is_ascii_whitespace() && previous == b'=') {
            previous = byte;
        }
    }
    true
}

/// Takes the parser's instructions and only keeps count.
#[derive(Default)]
struct Counter {
    nodes: Rc<Cell<usize>>,
    /// The deepest any element has been.
    depth: Rc<Cell<usize>>,
    /// How often the parser asked for an element's name.
    steps: Rc<Cell<usize>>,
}

struct Element {
    name: QualName,
    depth: Cell<usize>,
}

type Handle = Rc<Element>;

impl Counter {
    fn node(&self, name: QualName) -> Handle {
        self.nodes.set(self.nodes.get() + 1);
        Rc::new(Element { name, depth: Cell::new(0) })
    }

    fn nameless(&self) -> Handle {
        self.node(QualName::new(None, ns!(), local_name!("")))
    }

    fn place(&self, child: NodeOrText<Handle>, depth: usize) {
        if let NodeOrText::AppendNode(node) = child {
            node.depth.set(depth);
            self.depth.set(self.depth.get().max(depth));
        }
    }
}

impl TreeSink for Counter {
    type Handle = Handle;
    type Output = ();
    type ElemName<'a> = html5ever::ExpandedName<'a>;

    fn finish(self) {}
    fn parse_error(&self, _: Cow<'static, str>) {}
    fn get_document(&self) -> Handle {
        self.nameless()
    }
    fn elem_name<'a>(&'a self, target: &'a Handle) -> Self::ElemName<'a> {
        self.steps.set(self.steps.get() + 1);
        target.name.expanded()
    }
    fn create_element(&self, name: QualName, _: Vec<Attribute>, _: ElementFlags) -> Handle {
        self.node(name)
    }
    fn create_comment(&self, _: StrTendril) -> Handle {
        self.nameless()
    }
    fn create_pi(&self, _: StrTendril, _: StrTendril) -> Handle {
        self.nameless()
    }
    fn append(&self, parent: &Handle, child: NodeOrText<Handle>) {
        self.place(child, parent.depth.get() + 1);
    }
    // What doesn't belong into a table is put next to it, but stays open
    // inside it, and that is what costs time.
    fn append_based_on_parent_node(&self, element: &Handle, previous: &Handle, child: NodeOrText<Handle>) {
        self.place(child, element.depth.get().max(previous.depth.get()) + 1);
    }
    fn append_doctype_to_document(&self, _: StrTendril, _: StrTendril, _: StrTendril) {}
    fn get_template_contents(&self, target: &Handle) -> Handle {
        target.clone()
    }
    fn same_node(&self, x: &Handle, y: &Handle) -> bool {
        Rc::ptr_eq(x, y)
    }
    fn set_quirks_mode(&self, _: QuirksMode) {}
    fn append_before_sibling(&self, sibling: &Handle, new_node: NodeOrText<Handle>) {
        self.place(new_node, sibling.depth.get() + 1);
    }
    fn add_attrs_if_missing(&self, _: &Handle, _: Vec<Attribute>) {}
    fn remove_from_parent(&self, _: &Handle) {}
    fn reparent_children(&self, _: &Handle, _: &Handle) {}
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ordinary_mails_pass() {
        let table = format!("<table>{}</table>", "<tr><td>a<td><b>b</b>".repeat(20_000));
        let old_paragraphs = "<p>Hallo<br>Welt".repeat(20_000);
        let replies = format!("{}x{}", "<blockquote><div>".repeat(200), "</div></blockquote>".repeat(200));
        let picture = format!("<p>a<img alt='x y' src=\"data:image/png;base64,{}\">", "A".repeat(20_000_000));
        let style = format!("<p style=\"{}\">Text", "color : red; ".repeat(5000));
        let text = "kein HTML, aber 1 < 2 und a b c ".repeat(50);
        for html in ["", "<p>Hallo", &table, &old_paragraphs, &replies, &picture, &style, &text] {
            assert!(is_reasonable_html(html), "{}", &html[..html.len().min(60)]);
        }
    }

    #[test]
    fn stalling_mails_are_told_quickly() {
        let fonts: String = (0..3000).map(|i| format!("<p><font color={i}></p>")).collect();
        let attributes: String = (0..200_000).map(|i| format!(" a{i}")).collect();
        let slashes: String = (0..200_000).map(|i| format!("/a{i}")).collect();
        let quoted: String = (0..200_000).map(|i| format!("a{i}=\"\"")).collect();
        for html in [
            "<div>".repeat(40_000),
            "<table><tr><td>".repeat(20_000),
            "<table><tr><td><div>".repeat(20_000),
            "<svg><g>".repeat(20_000),
            "<b><i><a href=x>".repeat(20_000),
            "<br>".repeat(MAX_NODES + 1000),
            format!("{}{}", "<span>".repeat(900), "</foo>".repeat(200_000)),
            fonts,
            format!("<p{attributes}>"),
            format!("<p{slashes}>"),
            format!("<p {quoted}>"),
        ] {
            let started = std::time::Instant::now();
            assert!(!is_reasonable_html(&html), "{}", &html[..60]);
            assert!(started.elapsed().as_secs() < 5, "{} {:?}", &html[..60], started.elapsed());
        }
    }
}
