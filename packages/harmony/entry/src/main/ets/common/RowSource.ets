import { KeyedRow, RowChanges, rowChanges } from '../model/row-changes';

// A chat's rows for a LazyForEach: the list builds only the rows on screen and a few around them,
// so a long chat opens at once (and its page slides in) rather than building every message first.
// set() takes the rows as they are now and tells the list what changed (model/row-changes.ts).
export class RowSource<T extends KeyedRow> implements IDataSource {
  private rows: T[] = [];
  private listeners: DataChangeListener[] = [];

  totalCount(): number {
    return this.rows.length;
  }

  getData(index: number): T {
    return this.rows[index];
  }

  indexOf(key: string): number {
    return this.rows.findIndex((row: T) => row.key === key);
  }

  registerDataChangeListener(listener: DataChangeListener): void {
    if (this.listeners.indexOf(listener) < 0) this.listeners.push(listener);
  }

  unregisterDataChangeListener(listener: DataChangeListener): void {
    const at = this.listeners.indexOf(listener);
    if (at >= 0) this.listeners.splice(at, 1);
  }

  set(next: T[]): void {
    const changes: RowChanges = rowChanges(this.rows, next);
    this.rows = next;
    this.listeners.forEach((listener: DataChangeListener) => {
      if (changes.reload) {
        listener.onDataReloaded();
        return;
      }
      changes.changed.forEach((index: number) => listener.onDataChange(index));
      changes.added.forEach((index: number) => listener.onDataAdd(index));
    });
  }
}
