# Security Policy

## Supported Versions

| Version | Status |
| :--- | :--- |
| `<= 1.0.3` | **Affected** by known read-only bypass (CWE-184 / CWE-863) — upgrade to `>= 1.0.4` |
| `>= 1.0.4` | **Supported** (patched) |

## Reporting a Vulnerability

If you discover a security vulnerability in `local-mcp-mysql-reader`, please report it privately so we can investigate and release a fix before public disclosure.

1. **Preferred — GitHub Private Vulnerability Reporting:**
   Submit a report via [GitHub Security Advisories](https://github.com/yadavmanish21987/local-mcp-mysql-reader/security/advisories/new).
2. **Alternative — Email:**
   If private reporting is unavailable, email [yadavmanish21987@gmail.com](mailto:yadavmanish21987@gmail.com) with the subject line `[Security] local-mcp-mysql-reader`.

Please include:

- The affected package version (and Node.js / MySQL versions if relevant)
- A clear description of the issue and its potential impact
- Steps to reproduce or a minimal proof of concept
- Any suggested remediation (optional)

### Disclosure & Response

- We aim to acknowledge reports promptly and coordinate a fix and advisory before public disclosure.
- We support coordinated disclosure timelines (such as the standard 90-day disclosure window) and are happy to credit reporters in the GitHub Security Advisory.
- Please do not open public GitHub issues for undisclosed security vulnerabilities.

## Known Security Issue (`<= 1.0.3`)

In `local-mcp-mysql-reader` v1.0.3 and earlier, the `run_select_query` tool enforces read-only mode using a substring denylist of five keywords (`INSERT`, `UPDATE`, `DELETE`, `DROP`, `ALTER`). Statements that avoid those substrings — such as `CREATE`, `TRUNCATE`, `RENAME`, `REPLACE`, `GRANT`, `REVOKE`, `CALL`, `SET`, `PREPARE`/`EXECUTE`, and `SELECT ... INTO OUTFILE` — bypass this check and execute against MySQL.

- **Risk:** If connected with a privileged MySQL account, a caller (including a prompt-injected AI agent) can modify data, alter or destroy schemas, or perform other unauthorized database operations.
- **Status:** Fixed in `v1.0.4` using a MySQL-aware lexer, strict statement allowlist (`SELECT`, `WITH`, `SHOW`, `DESCRIBE`/`DESC`, `EXPLAIN`), `multipleStatements: false`, and `START TRANSACTION READ ONLY` with `ROLLBACK`.
- **Remediation:** Upgrade to `>= 1.0.4` and configure `DB_USER` as a dedicated MySQL account with `SELECT`-only privileges on the target database (see [README.md](./README.md#-recommended-read-only-mysql-user)). Do not connect using `root` or any user with write/DDL/admin privileges.

## Security Model

Application-level SQL filtering in an MCP server is intended strictly as **defense-in-depth**. The primary security boundary for enforcing read-only access is **database-level least privilege** (`GRANT SELECT` only) on the MySQL user configured in `DB_USER`.

## Security Recommendations

`local-mcp-mysql-reader` is designed to provide read-only access to MySQL databases.

**Important:** Always use a dedicated MySQL database account with only `SELECT` privileges when configuring this MCP server.

Do not use:
- MySQL `root` accounts.
- Database accounts with `INSERT`, `UPDATE`, `DELETE`, `CREATE`, `DROP`, `ALTER`, or other write privileges.
- Accounts with global administrative privileges.

Example MySQL configuration:

```sql
CREATE USER 'mcp_reader'@'localhost'
IDENTIFIED BY 'StrongPassword';

GRANT SELECT ON your_database.*
TO 'mcp_reader'@'localhost';
```

Replace `your_database` with your actual database name.

The database-level permissions are the primary security boundary. Application-level SQL validation should be treated only as an additional layer of protection.
