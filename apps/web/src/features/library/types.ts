import type { Asset } from "../../../../../packages/contracts/library";

export type LibraryPage = { data: Asset[]; nextCursor?: string | null };
