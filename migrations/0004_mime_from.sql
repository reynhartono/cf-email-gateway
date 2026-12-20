-- Decoded MIME From header, stored at ingest for display/search.
-- Envelope From stays in envelope_from (bounce return-paths often differ).
ALTER TABLE inbound_messages ADD COLUMN mime_from TEXT;
-- 1 once the ingest decoder has run for the row (subject + mime_from),
-- even when decode was a fail-open no-op. 0 = legacy raw header values.
-- Pattern-matching the stored text cannot make this distinction: a
-- decoded subject may legitimately contain encoded-word-looking text.
ALTER TABLE inbound_messages ADD COLUMN headers_decoded INTEGER NOT NULL DEFAULT 0;
