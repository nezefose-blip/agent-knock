// The same synchronous DB contract, backed by the object's SQLite database.
export function durableDatabase(storage) {
  const sql = storage.sql;
  return {
    exec: query => { for (const statement of query.split(';')) if(statement.trim()) sql.exec(statement); },
    get: (query,...args) => sql.exec(query,...args).toArray()[0],
    all: (query,...args) => sql.exec(query,...args).toArray(),
    run: (query,...args) => {
      // Consume the cursor before querying changes(); rowsWritten can include
      // index work, whereas SQLite changes() counts affected table rows.
      sql.exec(query,...args).toArray();
      return {changes:sql.exec('SELECT changes() AS n').one().n};
    },
    tx: fn => storage.transactionSync(fn),
    close() {}
  };
}
