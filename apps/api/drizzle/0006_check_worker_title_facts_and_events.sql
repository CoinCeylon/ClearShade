-- What the check worker's role (clearshade_worker, see 0005) may read of a title, and its right to
-- append to the event feed (#42, with #33's events and indexed titles). Grants only: no table or
-- column changes.
--
-- The role gets columns, not tables:
--
--   titles         SELECT of title_id, status, datum, bl_details, doc_salt
--                    for rule R11: the carrier's vessel and voyage, the document salt, and the
--                    document commitment of the datum as the indexer read it from the chain.
--   events         INSERT, and SELECT of id (the insert returns the new row's id).
--                    Append only: no UPDATE, no DELETE, and no reading of any event's content.
--   events_id_seq  USAGE, for the id of a new row.
--
-- Not granted, and refused by the database: the bill number and its salt (bl_number,
-- bl_number_normalised, bl_salt), which the design keeps to the carrier, the holder and the bank
-- the holder chooses; every other column of titles (the holder's key hash, where the title is on
-- the chain, the document's hash); anything of organisations; any write to titles; and everything
-- of the feed but adding a row. The worker reads untrusted documents, so it is given nothing it
-- does not need. Its one event, check.completed, is a closed event (src/events/append.ts): it is
-- checked against the check's own row and is not searched for salts, which would need them read.
--
-- The API's role (clearshade_app) is not changed here: it still cannot write an extraction, a
-- signed report or either cache.
GRANT SELECT (title_id, status, datum, bl_details, doc_salt) ON titles TO clearshade_worker;
--> statement-breakpoint
GRANT INSERT ON events TO clearshade_worker;
--> statement-breakpoint
GRANT SELECT (id) ON events TO clearshade_worker;
--> statement-breakpoint
GRANT USAGE ON SEQUENCE events_id_seq TO clearshade_worker;
