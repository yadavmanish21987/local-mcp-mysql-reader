#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import mysql from "mysql2/promise";
import { z } from "zod";
// 1. Initialize the MySQL Connection Pool
// It will look for standard database environment variables
const pool = mysql.createPool({
    host: process.env.DB_HOST || "localhost",
    user: process.env.DB_USER || "",
    password: process.env.DB_PASSWORD || "",
    database: process.env.DB_NAME || "",
    port: parseInt(process.env.DB_PORT || "3306"), // MySQL default port is 3306
    waitForConnections: true,
    connectionLimit: 10,
    queueLimit: 0,
    multipleStatements: false
});
const READ_ONLY_LEADING_KEYWORDS = new Set([
    "SELECT",
    "WITH",
    "SHOW",
    "DESCRIBE",
    "DESC",
    "EXPLAIN"
]);
const FORBIDDEN_KEYWORDS = new Set([
    "INSERT",
    "UPDATE",
    "DELETE",
    "DROP",
    "ALTER",
    "TRUNCATE",
    "CREATE",
    "RENAME",
    "GRANT",
    "REVOKE",
    "CALL",
    "DO",
    "MERGE",
    "HANDLER",
    "LOAD",
    "IMPORT",
    "EXPORT",
    "BINLOG",
    "LOCK",
    "UNLOCK",
    "SET",
    "RESET",
    "FLUSH",
    "PURGE",
    "KILL",
    "SHUTDOWN",
    "RESTART",
    "CLONE",
    "INSTALL",
    "UNINSTALL",
    "PREPARE",
    "EXECUTE",
    "DEALLOCATE",
    "BEGIN",
    "COMMIT",
    "ROLLBACK",
    "SAVEPOINT",
    "XA",
    "START",
    "STOP",
    "CHANGE",
    "ANALYZE",
    "OPTIMIZE",
    "REPAIR",
    "BACKUP",
    "RESTORE",
    "INTO",
    "OUTFILE",
    "DUMPFILE",
    "SIGNAL",
    "RESIGNAL"
]);
const FORBIDDEN_FUNCTIONS = new Set([
    "LOAD_FILE",
    "SLEEP",
    "BENCHMARK",
    "GET_LOCK",
    "RELEASE_LOCK",
    "RELEASE_ALL_LOCKS",
    "IS_FREE_LOCK",
    "IS_USED_LOCK",
    "MASTER_POS_WAIT",
    "SOURCE_POS_WAIT",
    "WAIT_FOR_EXECUTED_GTID_SET",
    "WAIT_UNTIL_SQL_THREAD_AFTER_GTIDS",
    "SYS_EXEC",
    "SYS_EVAL"
]);
// Allowed read-only SHOW statement headers (longest prefixes first).
// Only these exact leading sequences may contain keywords like CREATE, SET,
// PROCEDURE, or FUNCTION before the remainder is validated strictly.
const ALLOWED_SHOW_HEADERS = [
    ["SHOW", "FULL", "TABLES"],
    ["SHOW", "FULL", "COLUMNS"],
    ["SHOW", "FULL", "PROCESSLIST"],
    ["SHOW", "TABLE", "STATUS"],
    ["SHOW", "OPEN", "TABLES"],
    ["SHOW", "CHARACTER", "SET"],
    ["SHOW", "GLOBAL", "VARIABLES"],
    ["SHOW", "SESSION", "VARIABLES"],
    ["SHOW", "LOCAL", "VARIABLES"],
    ["SHOW", "GLOBAL", "STATUS"],
    ["SHOW", "SESSION", "STATUS"],
    ["SHOW", "LOCAL", "STATUS"],
    ["SHOW", "PROCEDURE", "STATUS"],
    ["SHOW", "FUNCTION", "STATUS"],
    ["SHOW", "CREATE", "TABLE"],
    ["SHOW", "CREATE", "VIEW"],
    ["SHOW", "CREATE", "DATABASE"],
    ["SHOW", "CREATE", "SCHEMA"],
    ["SHOW", "CREATE", "EVENT"],
    ["SHOW", "CREATE", "FUNCTION"],
    ["SHOW", "CREATE", "PROCEDURE"],
    ["SHOW", "CREATE", "TRIGGER"],
    ["SHOW", "BINARY", "LOGS"],
    ["SHOW", "MASTER", "STATUS"],
    ["SHOW", "REPLICA", "STATUS"],
    ["SHOW", "SLAVE", "STATUS"],
    ["SHOW", "COUNT", "WARNINGS"],
    ["SHOW", "COUNT", "ERRORS"],
    ["SHOW", "TABLES"],
    ["SHOW", "DATABASES"],
    ["SHOW", "SCHEMAS"],
    ["SHOW", "COLUMNS"],
    ["SHOW", "FIELDS"],
    ["SHOW", "INDEX"],
    ["SHOW", "INDEXES"],
    ["SHOW", "KEYS"],
    ["SHOW", "CHARSET"],
    ["SHOW", "COLLATION"],
    ["SHOW", "ENGINES"],
    ["SHOW", "PLUGINS"],
    ["SHOW", "PRIVILEGES"],
    ["SHOW", "VARIABLES"],
    ["SHOW", "STATUS"],
    ["SHOW", "PROCESSLIST"],
    ["SHOW", "WARNINGS"],
    ["SHOW", "ERRORS"],
    ["SHOW", "GRANTS"],
    ["SHOW", "TRIGGERS"],
    ["SHOW", "EVENTS"],
    ["SHOW", "ENGINE"],
    ["SHOW", "PROFILES"],
    ["SHOW", "PROFILE"]
];
/**
 * Strips standard SQL comments and replaces string literals / backtick
 * identifiers with opaque placeholders so keyword and statement-boundary
 * checks avoid false positives on literals/identifiers while rejecting
 * MySQL-specific parser-differential constructs (conditional comments,
 * ambiguous backslash escapes, null bytes, and variable assignments).
 */
function sanitizeSqlForInspection(sql) {
    if (sql.includes("\0")) {
        return { sanitized: "", error: "Null bytes are not allowed in SQL queries." };
    }
    let out = "";
    let i = 0;
    while (i < sql.length) {
        const ch = sql[i];
        const next = sql[i + 1];
        // MySQL hash line comment: # ...
        if (ch === "#") {
            i += 1;
            while (i < sql.length && sql[i] !== "\n") {
                i += 1;
            }
            out += " ";
            continue;
        }
        // MySQL -- comment: requires whitespace, control char, or EOF after --
        if (ch === "-" && next === "-") {
            const third = sql[i + 2];
            if (third === undefined || /\s/.test(third)) {
                i += 2;
                while (i < sql.length && sql[i] !== "\n") {
                    i += 1;
                }
                out += " ";
                continue;
            }
        }
        // Block comments: /* ... */
        // Reject MySQL executable/conditional comments (/*! ... */) outright.
        if (ch === "/" && next === "*") {
            if (sql[i + 2] === "!") {
                return { sanitized: "", error: "MySQL conditional comments (/*! ... */) are not allowed in read-only mode." };
            }
            i += 2;
            const closeIdx = sql.indexOf("*/", i);
            if (closeIdx === -1) {
                return { sanitized: "", error: "Unterminated block comment in SQL query." };
            }
            i = closeIdx + 2;
            out += " ";
            continue;
        }
        // Backtick-quoted identifier: `...` (escaped via `` only; backslash is literal)
        if (ch === "`") {
            let closed = false;
            i += 1;
            while (i < sql.length) {
                if (sql[i] === "`") {
                    if (sql[i + 1] === "`") {
                        i += 2;
                    }
                    else {
                        i += 1;
                        closed = true;
                        break;
                    }
                }
                else {
                    i += 1;
                }
            }
            if (!closed) {
                return { sanitized: "", error: "Unterminated backtick identifier in SQL query." };
            }
            out += " `ident` ";
            continue;
        }
        // Single-quoted string literal: '...'
        // Reject \' and \\ inside literals to prevent NO_BACKSLASH_ESCAPES differentials.
        if (ch === "'") {
            let closed = false;
            i += 1;
            while (i < sql.length) {
                const c = sql[i];
                if (c === "\\") {
                    const esc = sql[i + 1];
                    if (esc === "'" || esc === "\\") {
                        return {
                            sanitized: "",
                            error: "Backslash escapes before quotes or backslashes in string literals are not allowed. Use doubled quotes ('') instead."
                        };
                    }
                    i += 1;
                }
                else if (c === "'") {
                    if (sql[i + 1] === "'") {
                        i += 2;
                    }
                    else {
                        i += 1;
                        closed = true;
                        break;
                    }
                }
                else {
                    i += 1;
                }
            }
            if (!closed) {
                return { sanitized: "", error: "Unterminated string literal in SQL query." };
            }
            out += " '' ";
            continue;
        }
        // Double-quoted literal/identifier: "..."
        // Reject \" and \\ to prevent ANSI_QUOTES / NO_BACKSLASH_ESCAPES differentials.
        if (ch === '"') {
            let closed = false;
            i += 1;
            while (i < sql.length) {
                const c = sql[i];
                if (c === "\\") {
                    const esc = sql[i + 1];
                    if (esc === '"' || esc === "\\") {
                        return {
                            sanitized: "",
                            error: "Backslash escapes inside double-quoted tokens are not allowed. Use single quotes for strings or backticks for identifiers."
                        };
                    }
                    i += 1;
                }
                else if (c === '"') {
                    if (sql[i + 1] === '"') {
                        i += 2;
                    }
                    else {
                        i += 1;
                        closed = true;
                        break;
                    }
                }
                else {
                    i += 1;
                }
            }
            if (!closed) {
                return { sanitized: "", error: "Unterminated double-quoted token in SQL query." };
            }
            out += ' "" ';
            continue;
        }
        out += ch;
        i += 1;
    }
    return { sanitized: out.trim() };
}
function tokenizeWords(sanitized) {
    const tokens = [];
    const wordRegex = /[A-Za-z_][A-Za-z0-9_$]*/g;
    let match;
    while ((match = wordRegex.exec(sanitized)) !== null) {
        const value = match[0];
        let afterIdx = match.index + value.length;
        while (afterIdx < sanitized.length && /\s/.test(sanitized[afterIdx])) {
            afterIdx += 1;
        }
        tokens.push({
            value,
            upper: value.toUpperCase(),
            followedByParen: sanitized[afterIdx] === "("
        });
    }
    return tokens;
}
function checkForbiddenTokens(tokens, allowLeadingReplaceFn) {
    for (let i = 0; i < tokens.length; i += 1) {
        const token = tokens[i];
        const upper = token.upper;
        if (upper === "REPLACE" && allowLeadingReplaceFn && token.followedByParen) {
            continue;
        }
        if (FORBIDDEN_KEYWORDS.has(upper) || upper === "REPLACE") {
            return `Keyword "${upper}" is not allowed in read-only mode.`;
        }
        if (token.followedByParen && FORBIDDEN_FUNCTIONS.has(upper)) {
            return `Function "${upper}()" is not allowed in read-only mode.`;
        }
        if (upper === "FOR" && tokens[i + 1]?.upper === "SHARE") {
            return `Locking clause "FOR SHARE" is not allowed in read-only mode.`;
        }
    }
    return null;
}
function matchAllowedShowHeader(tokens) {
    for (const header of ALLOWED_SHOW_HEADERS) {
        if (tokens.length < header.length)
            continue;
        let matches = true;
        for (let i = 0; i < header.length; i += 1) {
            if (tokens[i].upper !== header[i]) {
                matches = false;
                break;
            }
        }
        if (matches) {
            return header.length;
        }
    }
    return 0;
}
function validateReadOnlyQuery(sqlQuery) {
    const { sanitized, error } = sanitizeSqlForInspection(sqlQuery);
    if (error) {
        return error;
    }
    if (!sanitized) {
        return "A non-empty SQL query must be provided.";
    }
    // Allow at most one optional trailing semicolon; reject multi-statement queries
    const withoutTrailingSemicolon = sanitized.replace(/;\s*$/, "").trim();
    if (withoutTrailingSemicolon.includes(";")) {
        return "Multiple SQL statements are not permitted in read-only mode.";
    }
    // Block MySQL user-variable assignment operator (:=)
    if (withoutTrailingSemicolon.includes(":=")) {
        return "Variable assignment (:=) is not allowed in read-only mode.";
    }
    const tokens = tokenizeWords(withoutTrailingSemicolon);
    if (tokens.length === 0) {
        return "Could not determine SQL statement type.";
    }
    const firstKeyword = tokens[0].upper;
    // Reject unexpected leading punctuation except parenthesized SELECT/WITH (e.g., (SELECT 1) UNION (SELECT 2))
    if (!/^[A-Za-z]/.test(withoutTrailingSemicolon)) {
        const startsWithParenSelect = withoutTrailingSemicolon.startsWith("(") && (firstKeyword === "SELECT" || firstKeyword === "WITH");
        if (!startsWithParenSelect) {
            return "Only read-only SELECT, WITH, SHOW, DESCRIBE, and EXPLAIN statements are permitted.";
        }
    }
    if (!READ_ONLY_LEADING_KEYWORDS.has(firstKeyword)) {
        return `Statement type "${firstKeyword}" is not allowed. Only SELECT, WITH, SHOW, DESCRIBE, and EXPLAIN statements are permitted.`;
    }
    if (firstKeyword === "SHOW") {
        const headerLen = matchAllowedShowHeader(tokens);
        if (headerLen === 0) {
            return "Unsupported SHOW statement in read-only mode.";
        }
        return checkForbiddenTokens(tokens.slice(headerLen), true);
    }
    return checkForbiddenTokens(tokens, true);
}
// 2. Initialize the MCP Server
const server = new McpServer({
    name: "local-mcp-mysql-reader",
    version: "1.0.4"
});
// 3. Register the read-only query tool
server.registerTool("run_select_query", {
    title: "Run SELECT Query",
    description: "Executes a read-only SQL query (SELECT, WITH, SHOW, DESCRIBE, or EXPLAIN) on the local MySQL database to read data or inspect schemas.",
    inputSchema: {
        query: z.string().describe("The raw read-only SQL query to execute.")
    },
    annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false
    }
}, async ({ query: sqlQuery }) => {
    if (!sqlQuery) {
        return {
            isError: true,
            content: [{ type: "text", text: "Error: A SQL query must be provided." }]
        };
    }
    // Safety constraint: Enforce read-only query validation before execution
    const validationError = validateReadOnlyQuery(sqlQuery);
    if (validationError) {
        return {
            isError: true,
            content: [{ type: "text", text: `Error: This MCP server is in read-only mode. ${validationError}` }]
        };
    }
    let connection;
    try {
        connection = await pool.getConnection();
    }
    catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return {
            isError: true,
            content: [{ type: "text", text: `Database Error: ${message}` }]
        };
    }
    try {
        // Defense in depth: Execute inside a MySQL READ ONLY transaction
        // (Note: MySQL still requires a SELECT-only DB user to block DDL.)
        await connection.query("START TRANSACTION READ ONLY");
        const [rows] = await connection.query(sqlQuery);
        // Format the output to nicely structured JSON
        const formattedResult = JSON.stringify(rows, null, 2);
        return {
            content: [{ type: "text", text: `Query executed successfully.\n\n${formattedResult}` }]
        };
    }
    catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return {
            isError: true,
            content: [{ type: "text", text: `Database Error: ${message}` }]
        };
    }
    finally {
        try {
            await connection.query("ROLLBACK");
        }
        catch {
            // Ignore rollback errors if connection is already broken
        }
        connection.release();
    }
});
// 5. Start the server using stdio transport
async function run() {
    // Verify credentials are provided before starting
    if (!process.env.DB_USER || !process.env.DB_NAME) {
        console.error("Missing required environment variables. Please provide DB_USER and DB_NAME.");
        process.exit(1);
    }
    const transport = new StdioServerTransport();
    await server.connect(transport);
    console.error("Local MySQL Reader MCP Server running on stdio");
}
run().catch(console.error);
//# sourceMappingURL=index.js.map