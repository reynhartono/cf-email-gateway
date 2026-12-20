-- Decoded MIME From header, stored at ingest for display/search.
-- Envelope From stays in envelope_from (bounce return-paths often differ).
ALTER TABLE inbound_messages ADD COLUMN mime_from TEXT;
-- Epoch-ms when the ingest decoder ran for the row (subject + mime_from),
-- even when decode was a fail-open no-op. NULL = legacy raw header values.
-- Pattern-matching the stored text cannot make this distinction: a
-- decoded subject may legitimately contain encoded-word-looking text.
ALTER TABLE inbound_messages ADD COLUMN subject_decoded_at INTEGER;
