//! Pure text formatting for relayed messages.

use matrix_sdk::ruma::events::room::message::MessageType;

/// Format a text-like message for relaying, or `None` for media/other types.
pub fn format_text_message(msg: &MessageType, display_name_bold: &str) -> Option<String> {
    let (body, prefix) = match msg {
        MessageType::Text(t) => (&t.body, ""),
        MessageType::Notice(n) => (&n.body, ""),
        MessageType::Emote(e) => (&e.body, "* "),
        MessageType::Audio(_)
        | MessageType::File(_)
        | MessageType::Image(_)
        | MessageType::Location(_)
        | MessageType::ServerNotice(_)
        | MessageType::Video(_)
        | MessageType::VerificationRequest(_)
        | _ => return None,
    };
    let (_, main) = split_reply_fallback(body);
    Some(format!("{display_name_bold}: {prefix}{}", main.trim()))
}

/// The human caption used after relayed media, or `None` for non-media.
pub const fn media_kind(msg: &MessageType) -> Option<&'static str> {
    match msg {
        MessageType::Image(_) => Some("image"),
        MessageType::File(_) => Some("file"),
        MessageType::Audio(_) => Some("audio"),
        MessageType::Video(_) => Some("video"),
        MessageType::Emote(_)
        | MessageType::Location(_)
        | MessageType::Notice(_)
        | MessageType::ServerNotice(_)
        | MessageType::Text(_)
        | MessageType::VerificationRequest(_)
        | _ => None,
    }
}

/// Split a legacy `> quoted` reply-fallback prefix off a message body.
pub fn split_reply_fallback(body: &str) -> (Option<String>, String) {
    if let Some(sep_idx) = body.find("\n\n") {
        let (quoted_block, rest) = body.split_at(sep_idx);
        let main = rest
            .trim_start_matches('\n')
            .trim_start_matches('\n')
            .to_owned();
        let mut quoted_lines = Vec::new();
        for line in quoted_block.lines() {
            if let Some(stripped) = line.strip_prefix("> ") {
                quoted_lines.push(stripped.to_owned());
            } else if line.starts_with('>') {
                let s = line.trim_start_matches('>').trim_start();
                quoted_lines.push(s.to_owned());
            }
        }
        if !quoted_lines.is_empty() {
            let quoted = quoted_lines.join(" ");
            return (Some(quoted.trim().to_owned()), main);
        }
    }
    (None, body.to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn relay_body_does_not_quote_the_sender_of_the_copy() {
        let msg = MessageType::text_plain("> <@relay:hs> original\n\nanswer");
        assert_eq!(
            format_text_message(&msg, "Reader").as_deref(),
            Some("Reader: answer")
        );
    }

    #[test]
    fn split_reply_fallback_strips_quotes() {
        let (quoted, main) = split_reply_fallback("> someone said this\n\nmy actual reply");
        assert_eq!(quoted.as_deref(), Some("someone said this"));
        assert_eq!(main, "my actual reply");

        let (none, body) = split_reply_fallback("plain message");
        assert!(none.is_none());
        assert_eq!(body, "plain message");
    }
}
