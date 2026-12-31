// Runs inside the OpenCode servers this product starts, a job's `opencode serve`
// and the one behind the doctor's sign-in check, in Bun and before OpenCode.
// Every OpenCode server asks for the automations role with a lease row in the
// owner's database, and 2.5.1 has no switch to stay out. A temporary trigger
// lives in this process's connection only and drops that one row, so OpenCode
// acts as if another server had the role: it leaves the automations alone.
import { Database } from 'bun:sqlite';

const args = JSON.stringify(process.argv.slice(2));

// The doctor runs `opencode auth list`, which starts its server itself, so only
// that command hands the variable on. A `bun` command a job runs would load it too.
if (args !== '["auth","list","--standalone","--format","json"]') delete process.env.BUN_INSPECT_PRELOAD;

// A server that ignores the variable, as on Node, hands it to those commands.
// Only programs with exactly these arguments are ours: the adapter's own, and
// those OpenCode 2.5.1 gives the server of `auth list --standalone`.
if (args === '["serve","--hostname","127.0.0.1","--port","0"]' || args === '["serve","--stdio","--port","0"]') {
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
