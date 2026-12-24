import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const ENTRY_PATH = fileURLToPath(new URL("../dist/index.js", import.meta.url));

class McpTestClient {
  constructor(env) {
    this.child = spawn(process.execPath, [ENTRY_PATH], {
      env: { PATH: process.env.PATH, ...env },
      stdio: ["pipe", "pipe", "pipe"]
    });
    this.buffer = "";
    this.nextId = 1;
    this.pending = new Map();
    this.stderr = "";

    this.child.stdout.on("data", (chunk) => {
      this.buffer += chunk.toString();
      let newlineIdx;
      while ((newlineIdx = this.buffer.indexOf("\n")) !== -1) {
        const line = this.buffer.slice(0, newlineIdx).trim();
        this.buffer = this.buffer.slice(newlineIdx + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        if (msg.id !== undefined && this.pending.has(msg.id)) {
          const { resolve, timer } = this.pending.get(msg.id);
          clearTimeout(timer);
          this.pending.delete(msg.id);
          resolve(msg);
        }
      }
    });

    this.child.stderr.on("data", (chunk) => {
      this.stderr += chunk.toString();
    });

    this.child.on("close", (code) => {
      for (const [, { reject, timer }] of this.pending) {
        clearTimeout(timer);
        reject(new Error(`Server exited early with code ${code}: ${this.stderr}`));
      }
      this.pending.clear();
    });
  }

  request(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Timed out waiting for response to "${method}"`));
      }, 8000);
      this.pending.set(id, { resolve, reject, timer });
      this.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  }

  notify(method, params = {}) {
    this.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n");
  }

  async close() {
    if (this.child.exitCode !== null) return;
    await new Promise((resolve) => {
      this.child.once("close", resolve);
      this.child.kill();
    });
  }
}

describe("startup validation", () => {
  it("exits with code 1 when DB_USER and DB_NAME are missing", async () => {
    const { code, stderr } = await new Promise((resolve) => {
      const child = spawn(process.execPath, [ENTRY_PATH], {
        env: { PATH: process.env.PATH },
        stdio: ["pipe", "pipe", "pipe"]
      });
      let output = "";
      child.stderr.on("data", (chunk) => {
        output += chunk.toString();
      });
      child.on("close", (exitCode) => resolve({ code: exitCode, stderr: output }));
    });

    assert.equal(code, 1);
    assert.match(stderr, /Missing required environment variables/);
  });
});

describe("MCP protocol and read-only enforcement", () => {
  /** @type {McpTestClient} */
  let client;

  before(async () => {
    client = new McpTestClient({
      DB_USER: "testuser",
      DB_NAME: "testdb",
      DB_HOST: "127.0.0.1",
      // Closed port so validated queries fail fast at connection time without a live DB
      DB_PORT: "1"
    });

    const initRes = await client.request("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "test-runner", version: "1.0.0" }
    });
    assert.equal(initRes.result.serverInfo.name, "local-mcp-mysql-reader");
    client.notify("notifications/initialized");
  });

  after(async () => {
    await client.close();
  });

  it("lists run_select_query tool", async () => {
    const res = await client.request("tools/list");
    assert.equal(res.result.tools.length, 1);
    const [tool] = res.result.tools;
    assert.equal(tool.name, "run_select_query");
    assert.deepEqual(tool.inputSchema.required, ["query"]);
    assert.equal(tool.annotations?.readOnlyHint, true);
  });

  it("rejects empty query", async () => {
    const res = await client.request("tools/call", {
      name: "run_select_query",
      arguments: { query: "" }
    });
    assert.equal(res.result.isError, true);
    assert.match(res.result.content[0].text, /A SQL query must be provided/i);
  });

  it("rejects non-string query", async () => {
    const res = await client.request("tools/call", {
      name: "run_select_query",
      arguments: { query: 123 }
    });
    assert.equal(res.result.isError, true);
    assert.match(res.result.content[0].text, /invalid input|expected string|input validation error/i);
  });

  it("rejects unknown tool", async () => {
    const res = await client.request("tools/call", {
      name: "unknown_tool",
      arguments: {}
    });
    assert.equal(res.result.isError, true);
    assert.match(res.result.content[0].text, /Tool unknown_tool not found/i);
  });

  const rejectedQueries = [
    ["whitespace-only query", "   "],
    ["comment-only query", "-- just a comment"],
    ["INSERT statement", "INSERT INTO users (name) VALUES ('Alice')"],
    ["UPDATE statement", "UPDATE users SET name = 'Bob' WHERE id = 1"],
    ["DELETE statement", "DELETE FROM users WHERE id = 1"],
    ["DROP statement", "DROP TABLE users"],
    ["ALTER statement", "ALTER TABLE users ADD COLUMN age INT"],
    ["lowercase write keyword", "delete from users"],
    ["multi-statement with blocked keyword", "SELECT 1; DROP TABLE users;"],
    ["multi-statement SELECT", "SELECT 1; SELECT 2"],
    ["CREATE statement", "CREATE TABLE pwn (id INT)"],
    ["TRUNCATE statement", "TRUNCATE TABLE users"],
    ["RENAME statement", "RENAME TABLE users TO users_bak"],
    ["REPLACE statement", "REPLACE INTO users (id, name) VALUES (1, 'Mallory')"],
    ["GRANT statement", "GRANT ALL PRIVILEGES ON *.* TO 'evil'@'%'"],
    ["REVOKE statement", "REVOKE SELECT ON testdb.* FROM 'reader'@'localhost'"],
    ["CALL stored procedure", "CALL destructive_proc()"],
    ["DO statement", "DO SLEEP(5)"],
    ["LOAD DATA statement", "LOAD DATA LOCAL INFILE '/etc/passwd' INTO TABLE users"],
    ["SET statement", "SET GLOBAL read_only = OFF"],
    ["PREPARE dynamic SQL", "PREPARE stmt FROM CONCAT('DR', 'OP TABLE users')"],
    ["EXECUTE prepared statement", "EXECUTE stmt"],
    ["LOCK TABLES statement", "LOCK TABLES users WRITE"],
    ["HANDLER statement", "HANDLER users OPEN"],
    ["SELECT INTO OUTFILE", "SELECT * FROM users INTO OUTFILE '/tmp/dump.csv'"],
    ["SELECT INTO DUMPFILE", "SELECT 'data' INTO DUMPFILE '/tmp/pwn'"],
    ["SELECT INTO variable", "SELECT id INTO @x FROM users LIMIT 1"],
    ["user variable assignment", "SELECT @x := 1"],
    ["SELECT FOR UPDATE", "SELECT * FROM users WHERE id = 1 FOR UPDATE"],
    ["SELECT FOR SHARE", "SELECT * FROM users WHERE id = 1 FOR SHARE"],
    ["SELECT LOCK IN SHARE MODE", "SELECT * FROM users WHERE id = 1 LOCK IN SHARE MODE"],
    ["WITH CTE containing DELETE", "WITH cte AS (SELECT 1) DELETE FROM users"],
    ["WITH CTE containing INSERT", "WITH cte AS (SELECT 1) INSERT INTO users VALUES (1)"],
    ["EXPLAIN ANALYZE", "EXPLAIN ANALYZE SELECT * FROM users"],
    ["DESCRIBE ANALYZE", "DESCRIBE ANALYZE SELECT * FROM users"],
    ["MySQL conditional comment", "/*!50000 DROP TABLE users */"],
    ["inline MySQL conditional comment", "SELECT 1 /*!50000 INTO OUTFILE '/tmp/x' */"],
    ["LOAD_FILE function", "SELECT LOAD_FILE('/etc/passwd')"],
    ["SLEEP function", "SELECT SLEEP(10)"],
    ["BENCHMARK function", "SELECT BENCHMARK(1000000, MD5('a'))"],
    ["GET_LOCK function", "SELECT GET_LOCK('abc', 1)"],
    ["SHOW with SLEEP function", "SHOW TABLES WHERE SLEEP(5)"],
    ["SHOW with INTO OUTFILE", "SHOW TABLES INTO OUTFILE '/tmp/tables.txt'"],
    ["unsupported SHOW statement", "SHOW REPLICA HOSTS"],
    ["backslash quote escape in single quotes", "SELECT 'it\\'s'; DROP TABLE users -- '"],
    ["backslash escape before backslash in single quotes", "SELECT 'a\\\\'' OR 1=1'"],
    ["backslash quote escape in double quotes", 'SELECT "a\\" OR 1=1 -- "'],
    ["null byte in query", "SELECT 1\0"],
    ["unterminated block comment", "SELECT 1 /* unclosed"],
    ["unterminated string literal", "SELECT 'unclosed"],
    ["unterminated backtick identifier", "SELECT `unclosed"],
    ["TABLE statement not allowlisted", "TABLE users"],
    ["USE statement not allowlisted", "USE other_db"]
  ];

  for (const [label, query] of rejectedQueries) {
    it(`rejects ${label}`, async () => {
      const res = await client.request("tools/call", {
        name: "run_select_query",
        arguments: { query }
      });
      assert.equal(res.result.isError, true);
      assert.match(res.result.content[0].text, /Error: This MCP server is in read-only mode/i);
    });
  }

  const allowedQueries = [
    ["simple SELECT", "SELECT 1"],
    ["SELECT with WHERE", "SELECT id, name FROM users WHERE id = 1;"],
    ["WITH CTE SELECT", "WITH active AS (SELECT id FROM users WHERE active = 1) SELECT * FROM active;"],
    ["parenthesized UNION SELECT", "(SELECT id FROM users) UNION (SELECT id FROM admins);"],
    ["SHOW TABLES", "SHOW TABLES;"],
    ["SHOW CREATE TABLE", "SHOW CREATE TABLE users;"],
    ["SHOW CHARACTER SET", "SHOW CHARACTER SET;"],
    ["SHOW PROCEDURE STATUS", "SHOW PROCEDURE STATUS WHERE Db = 'testdb';"],
    ["SHOW VARIABLES", "SHOW VARIABLES LIKE 'max_connections';"],
    ["SHOW COLUMNS", "SHOW COLUMNS FROM users;"],
    ["DESCRIBE table", "DESCRIBE users;"],
    ["DESC table", "DESC users;"],
    ["EXPLAIN SELECT", "EXPLAIN SELECT * FROM users WHERE id = 1;"],
    ["SELECT with keyword substrings in identifiers", "SELECT created_by, updated_at, deleted_at FROM users ORDER BY updated_at DESC"],
    ["SELECT from table containing UPDATE substring", "SELECT * FROM order_updates"],
    ["SELECT with keywords inside string literal", "SELECT * FROM audit_log WHERE action IN ('INSERT', 'UPDATE', 'DELETE', 'DROP', 'ALTER')"],
    ["SELECT with doubled single quote", "SELECT * FROM users WHERE name = 'O''Brien'"],
    ["SELECT with backticked keyword identifier", "SELECT `update`, `delete`, `create` FROM `logs`"],
    ["SELECT with REPLACE() string function", "SELECT REPLACE(name, 'old', 'new') FROM users"],
    ["SELECT with USE INDEX hint", "SELECT * FROM users USE INDEX (idx_name) WHERE name = 'Alice'"],
    ["SELECT with -- arithmetic", "SELECT 1--1"],
    ["SELECT with standard comments", "SELECT /* fetch ids */ id FROM users # trailing comment\nWHERE id = 1"],
    ["SELECT with /*! inside string literal", "SELECT '/*!50000 harmless literal */'"]
  ];

  for (const [label, query] of allowedQueries) {
    it(`allows ${label} past read-only check`, async () => {
      const res = await client.request("tools/call", {
        name: "run_select_query",
        arguments: { query }
      });
      assert.equal(res.result.isError, true);
      assert.match(res.result.content[0].text, /Database Error:/);
    });
  }
});
