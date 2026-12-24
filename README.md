# local-mcp-mysql-reader

[![npm version](https://img.shields.io/npm/v/local-mcp-mysql-reader.svg)](https://www.npmjs.com/package/local-mcp-mysql-reader)
[![License: ISC](https://img.shields.io/badge/License-ISC-blue.svg)](https://opensource.org/licenses/ISC)

An open-source [Model Context Protocol (MCP)](https://modelcontextprotocol.io) server that allows AI assistants (Cursor, Claude Desktop, Windsurf, Antigravity, etc.) to read schemas and execute `SELECT` queries on your local MySQL databases.

> **⚠️ Security Advisory (`<= 1.0.3`):** A read-only bypass (CWE-184 / CWE-863) affects `local-mcp-mysql-reader` v1.0.3 and earlier. Those versions only checked a five-keyword denylist (`INSERT`, `UPDATE`, `DELETE`, `DROP`, `ALTER`), allowing statements such as `CREATE`, `TRUNCATE`, `RENAME`, `REPLACE`, `GRANT`, `CALL`, or `SELECT ... INTO OUTFILE` to execute.
>
> **Action required:** Upgrade to **`>= 1.0.4`** and always connect using a dedicated MySQL user with **`SELECT`-only privileges** (see [Recommended Read-Only MySQL User](#-recommended-read-only-mysql-user) below). See [SECURITY.md](./SECURITY.md) for details.

---

## 🌟 Features

* **Defense-in-Depth Read-Only Enforcement:** Starting in `v1.0.4`, validates single read-only statements (`SELECT`, `WITH`, `SHOW`, `DESCRIBE`/`DESC`, `EXPLAIN`) with a MySQL-aware lexer/allowlist, disables `multipleStatements`, and runs queries inside `START TRANSACTION READ ONLY` with `ROLLBACK`. **Always enforce read-only access at the MySQL user level** with `GRANT SELECT` only as the primary security boundary.
* **Environment Variable Configuration:** Credentials are kept secure and passed dynamically via environment variables.
* **Formatted JSON Output:** Formats raw database output as clean, structured JSON so AI models can easily parse, analyze, and synthesize query results.
* **Plug-and-Play:** Zero manual schema boilerplate needed—just plug it into your MCP-compatible IDE or assistant and start asking questions.

---

## 📋 Prerequisites

* **Node.js**: `v18.0.0` or higher
* **MySQL Server**: Accessible local database

---

## ⚙️ Environment Variables

The server uses standard database environment variables to establish a connection:

| Variable | Description | Default Value | Required |
| :--- | :--- | :--- | :--- |
| `DB_USER` | MySQL database username | - | **Yes** |
| `DB_PASSWORD` | MySQL database password | - | No (if empty) |
| `DB_NAME` | Database name to query | - | **Yes** |
| `DB_HOST` | Host address of the database | `localhost` | No |
| `DB_PORT` | Port of the database | `3306` | No |

---

## 🚀 Quick Setup Guide

### 1. Cursor IDE

Go to **Cursor Settings** > **Features** > **MCP Servers** > **+ Add New MCP Server**.

* **Name:** `local-mcp-mysql-reader`
* **Type:** `command`
* **Command:**

  * **macOS / Linux:**
    ```bash
    npx -y local-mcp-mysql-reader
    ```
  * **Windows:**
    ```cmd
    npx.cmd -y local-mcp-mysql-reader
    ```

* **Environment Variables:**
  ```env
  DB_USER=your_db_user
  DB_PASSWORD=your_db_password
  DB_NAME=your_db_name
  DB_HOST=localhost
  DB_PORT=3306
  ```

---

## 🔒 Recommended Read-Only MySQL User

Never connect this MCP server with `root` or a database account that has write, DDL, or administrative privileges. Create a dedicated `SELECT`-only MySQL user scoped strictly to the database (or tables/views) you want to expose:

```sql
CREATE USER 'mcp_reader'@'localhost' IDENTIFIED BY 'replace_with_strong_password';
GRANT SELECT ON your_db_name.* TO 'mcp_reader'@'localhost';
FLUSH PRIVILEGES;
```

Then configure `DB_USER=mcp_reader` and `DB_PASSWORD=replace_with_strong_password` in your MCP server environment variables.

---

## 🛡️ Security

See [SECURITY.md](./SECURITY.md) for the security policy, details on the `<= 1.0.3` read-only bypass advisory, and instructions for privately reporting vulnerabilities.