-- Decoded MIME From header, stored at ingest for display/search.
-- Envelope From stays in envelope_from (bounce return-paths often differ).
ALTER TABLE inbound_messages ADD COLUMN mime_from TEXT;
