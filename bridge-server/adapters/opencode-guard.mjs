// Runs inside a job's `opencode serve`, in its Bun runtime and before OpenCode.
// Every OpenCode server asks for the automations role with a lease row in the
// owner's database, and 2.5.1 has no switch to stay out. A temporary trigger
// lives in this process's connection only and drops that one row, so OpenCode
// acts as if another server had the role: it leaves the automations alone.
import { Database } from 'bun:sqlite';

delete process.env.BUN_INSPECT_PRELOAD; // a `bun` command the job runs would load this too

// A server that ignores the variable, as on Node, hands it to those commands.
// Only the program with the adapter's own arguments is the job's server.
if (JSON.stringify(process.argv.slice(2)) === '["serve","--hostname","127.0.0.1","--port","0"]') {
  const { query } = Database.prototype;
  Database.prototype.query = function (sql, ...rest) {
    // By its first insert the table exists, also in a new database.
    if (sql.startsWith('insert into "kv"')) {
      this.run(`CREATE TEMP TRIGGER IF NOT EXISTS agent_companion_no_automations BEFORE INSERT ON main.kv
        WHEN NEW.key = 'automation:leader' BEGIN SELECT RAISE(IGNORE); END`);
    }
    return query.call(this, sql, ...rest);
  };
}
