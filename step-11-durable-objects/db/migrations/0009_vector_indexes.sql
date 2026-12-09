-- 0009: HNSW indexes for the two embedding columns.
--
-- Without an index, a search compares the question with every passage of the
-- company (an exact, sequential scan). That is fast at this size (tens of
-- rules per company), and EXPLAIN shows Postgres still choosing the
-- sequential scan here: the table is too small for the index to pay off.
-- HNSW (a graph of near neighbours) starts to matter at tens of thousands of
-- rows, when the scan would read every vector. It is approximate: it can miss
-- a true neighbour, which the retrieval question set would show as a drop.
--
-- vector_cosine_ops matches the <=> (cosine distance) operator the searches
-- use; an index built for another operator would never be used.
-- NOTES.md has the EXPLAIN output and when to revisit this.
CREATE INDEX policy_passages_embedding_hnsw
  ON policy_passages USING hnsw (embedding vector_cosine_ops);

CREATE INDEX products_description_embedding_hnsw
  ON products USING hnsw (description_embedding vector_cosine_ops);
