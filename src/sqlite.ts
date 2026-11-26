// bun:sqlite 的替代：better-sqlite3（官方 Node 生态里的同步 SQLite 绑定）。
//
// 为什么不直接用 Node 自带的 node:sqlite：Node 23/24 内置的 SQLite 编出来没有 FTS5
// （`CREATE VIRTUAL TABLE ... USING fts5` 报 "no such module: fts5"），而 qmd 的全文检索
// 整条链路都建在 FTS5 上。better-sqlite3 带 FTS5，也能 loadExtension 挂 sqlite-vec。
//
// 两处语义差异在这里抹平，别在调用点各写一遍：
//   1. 没有这一行时 better-sqlite3 返回 undefined，bun:sqlite 返回 null。
//      调用点里有 `cached !== null` 这类判断，返回 undefined 会让「没缓存」被当成「有缓存」。
//   2. 对外类型保持 bun:sqlite 那个形状，调用点不用改。
import BetterSqlite3 from "better-sqlite3";

export interface StatementResult {
  changes: number | bigint;
  lastInsertRowid: number | bigint;
}

class Statement {
  #stmt: any;

  constructor(stmt: any) {
    this.#stmt = stmt;
  }

  all(...params: any[]): any[] {
    return this.#stmt.all(...params);
  }

  get(...params: any[]): any {
    const row = this.#stmt.get(...params);
    return row === undefined ? null : row;
  }

  run(...params: any[]): StatementResult {
    return this.#stmt.run(...params) as StatementResult;
  }

  values(...params: any[]): any[][] {
    return this.#stmt.all(...params).map((row: any) => Object.values(row));
  }
}

export class Database {
  #db: any;

  constructor(path: string, options: Record<string, unknown> = {}) {
    this.#db = new BetterSqlite3(path, options);
  }

  exec(sql: string): void {
    this.#db.exec(sql);
  }

  prepare(sql: string): Statement {
    return new Statement(this.#db.prepare(sql));
  }

  loadExtension(extensionPath: string): void {
    this.#db.loadExtension(extensionPath);
  }

  close(): void {
    this.#db.close();
  }
}

export default Database;
