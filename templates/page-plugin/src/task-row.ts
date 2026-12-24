// What the backend hands the page: only what is drawn. Shared by both, so it imports nothing.
export type TaskRow = { id: string; title: string; status: string; projects: string[]; awaitingInput: boolean }
export type TaskRows = { rows: TaskRow[]; total: number }
