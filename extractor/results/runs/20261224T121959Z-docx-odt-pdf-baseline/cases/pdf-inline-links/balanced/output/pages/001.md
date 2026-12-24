# **Further Reading** 

The storage design follows the guidance in the [PostgreSQL documentation](https://www.postgresql.org/docs/) closely. 

Vector search uses the [pgvector extension](https://github.com/pgvector/pgvector) with an HNSW index. 

Queue processing is built on [BullMQ](https://docs.bullmq.io) backed by Redis compatible storage.