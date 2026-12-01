import type { Area, RoomContext } from "./types";

// The one-time copy of the app's tables from Postgres (worker/scripts/migrate-from-neon.mjs), for the
// areas whose rows carry over as they are. Reached only through /admin/op with a server token.
// Postgres stays the source until the cutover, so a row already here is overwritten.

const TABLES = new Set(["jobs", "job_inputs", "chat_input_parts", "chat_threads"]);

export const migrate: Area = {
  name: "migrate",
  ops: {
    /** Upserts rows into one of TABLES, keeping only columns the room's table has. */
    importTable(room: RoomContext, a: { table: string; rows: Record<string, string | number | null>[] }) {
      if (!TABLES.has(a.table)) throw new Error(`can't import ${a.table}`);
      const columns = new Set(room.sql.exec<{ name: string }>(`select name from pragma_table_info('${a.table}')`).toArray().map(c => c.name));
      room.transaction(() => {
        for (const row of a.rows) {
          const keys = Object.keys(row).filter(k => columns.has(k));
          room.sql.exec(`insert or replace into ${a.table} (${keys.join(", ")}) values (${keys.map(() => "?").join(", ")})`, ...keys.map(k => row[k]));
        }
      });
      return room.sql.exec<{ n: number }>(`select count(*) as n from ${a.table}`).toArray()[0].n;
    },
  },
};
