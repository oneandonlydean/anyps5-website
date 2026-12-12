-- A report can come with the controller input of its run (src/lib/pad-input.ts): a recording written with
-- APS5_PAD_RECORD or a pad script, so someone else can press the same buttons. The file is kept gzip-compressed in a
-- row of its own, out of the way of the uploads list, with what the site shows of it.
CREATE TABLE upload_inputs (
  upload_id INTEGER PRIMARY KEY REFERENCES uploads(id),
  kind TEXT NOT NULL,
  summary TEXT NOT NULL,
  data BLOB NOT NULL
);
