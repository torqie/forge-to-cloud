# Forge to Cloud

A local, review-first MySQL migration tool for moving one Laravel app from Forge to Laravel Cloud. See the Forge source and Cloud destination side by side. You choose when to check, export, and import. No account API keys, service setup, or DNS changes are automated.

**Early release. Rehearse against a disposable empty database first.** This is the database portion of a migration, not a one-click app importer. The GUI runs on loopback on your own computer; do not expose it over a tunnel or reverse proxy.

## Start

You need Node.js 22+, the Oracle MySQL 8 client tools (`mysql` and `mysqldump`), SSH access to Forge (or a directly reachable TLS-enabled source database), and an empty Laravel Cloud MySQL database. macOS and Linux are the intended platforms.

Copy `migration.example.json` to `migration.json` and fill in the host, port, and database name shown in each provider. If your source is local to the Forge server, open a separate terminal and keep an SSH tunnel running:

~~~sh
ssh -N -o ExitOnForwardFailure=yes -L 127.0.0.1:13306:127.0.0.1:3306 forge@YOUR_FORGE_SERVER
~~~

Verify the SSH host key. The source example uses that tunnel. For direct TCP, remove the source's `tls` field or use `verify-identity`; non-tunneled sources and all destinations use MySQL TLS with hostname verification. Use the Cloud database's actual hostname, not its IP. Enable Cloud’s public database endpoint only while needed, restrict access where possible, and disable it afterward.

Create the two option files named in your configuration. Put the source and target credentials in separate files. Use only `user`, `password`, and optional `ssl-ca` under `[client]`. If the MySQL client cannot verify the server issuer using its trust store, set `ssl-ca` to the absolute path of a trusted CA bundle for that provider. Do not disable verification.

~~~ini
[client]
user="YOUR_DATABASE_USER"
password="YOUR_DATABASE_PASSWORD"
# ssl-ca=/absolute/path/to/ca.pem
~~~

~~~sh
chmod 600 source.cnf target.cnf
npm start
~~~

Open the loopback URL printed in the terminal. There is no npm dependency install. To use a config outside the checkout, run `npm start -- /path/to/migration.json`. Credential paths are relative to the config. Keep the source user read-only for application data with enough metadata visibility to inspect the schema and detect unsupported objects. Use a target user limited to the disposable destination schema. Never commit real settings, SQL files, or credentials.

1. **Check** the source and target. The tool refuses to use a nonempty destination or the same logical database on both sides.
2. **Export** a transaction-consistent backup of supported tables into `migration-backups/` next to your config. The backup contains the app’s data and is not encrypted by this tool. Keep it on a trusted, encrypted local disk. No Cloud rows are written in this step.
3. **Import** only after typing the displayed destination database name with its confirmation prefix. The tool rechecks both sides and the backup checksum and verifies the destination table count afterward. That does not verify row counts, application behavior, or production readiness. An interrupted or failed import can leave partial data; inspect it and use a fresh empty destination for a new attempt. The tool never clears existing tables.

Each run is intended for a standard Laravel schema using InnoDB on MySQL 8. It does not migrate views, triggers, routines, events, users, grants, PostgreSQL, or MariaDB. Metadata visibility varies by privilege; confirm unsupported objects separately if your user cannot inspect them. Avoid schema changes during export. Do not run your app or workers against the empty destination before import.

## Finish the app migration manually

- Connect the matching Git repo and branch on Laravel Cloud. Configure app-specific secrets directly there; retain the existing `APP_KEY` if the app must read already-encrypted values. Do not copy Forge database/Redis addresses over the settings injected by Cloud.
- Copy local uploads separately to appropriate persistent object storage or retain the existing S3-compatible bucket. Configure the deploy steps, mail, queues, scheduler, and integrations expected by the app.
- Rehearse on the Cloud-provided URL without sending real email or running production jobs in two places. Verify data, logins, uploaded files, and other critical flows.
- For final cutover, stop writes and background writers on Forge, take a fresh backup, and import into another empty same-purpose database. Verify before moving DNS. Keep the original server intact until the migration is verified; if Cloud has accepted writes, reconcile any new data before reverting DNS.

See [Laravel’s Forge-to-Cloud guide](https://laravel.com/cloud/migrate/forge). This project is independent and not affiliated with Laravel.

## Tests and license

Run `npm test`. MIT licensed.
