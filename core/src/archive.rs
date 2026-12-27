use crate::document_types::Entry;

pub(crate) fn has_container_signature(bytes: &[u8]) -> bool {
    bytes.starts_with(b"PK\x03\x04")
        || bytes.starts_with(&[0xD0, 0xCF, 0x11, 0xE0, 0xA1, 0xB1, 0x1A, 0xE1])
        || bytes.starts_with(&[0x37, 0x7A, 0xBC, 0xAF, 0x27, 0x1C])
}

pub(crate) fn list(bytes: &[u8]) -> Option<Vec<String>> {
    crate::ziptext::list_names(bytes).or_else(|| crate::xlstext::list_sheet_names(bytes))
}

pub(crate) fn decode_one_entry(bytes: &[u8], name: &str) -> Option<Entry> {
    crate::ziptext::decode_one_entry(bytes, name).or_else(|| {
        crate::xlstext::decode_one(bytes, name).map(|text| Entry {
            name: name.to_string(),
            text,
            is_binary: false,
        })
    })
}

pub(crate) fn parse(bytes: &[u8]) -> Option<Vec<Entry>> {
    crate::ziptext::parse(bytes).or_else(|| crate::xlstext::parse(bytes))
}
