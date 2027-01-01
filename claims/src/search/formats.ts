/**
 * Text formats for `gemini-embedding-2`. Production embeds plain text by default. `prefixed` is what Google
 * recommends for retrieval: https://ai.google.dev/gemini-api/docs/embeddings
 */
export interface EmbeddingFormat {
  query: (text: string) => string;
  stored: (text: string, title?: string) => string;
}

export const FORMATS: Record<string, EmbeddingFormat> = {
  plain: { query: (text) => text, stored: (text) => text },
  prefixed: {
    query: (text) => `task: search result | query: ${text}`,
    stored: (text, title) => `title: ${title ?? "none"} | text: ${text}`,
  },
};
