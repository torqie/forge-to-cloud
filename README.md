# Forge to Cloud

A local, review-first tool for moving one Laravel app from Forge to Laravel Cloud. The provisioning screen shows the source repository and proposed Cloud resources side by side before making changes. Database export and import remain separately approved steps. The tool does not switch DNS or touch the Forge server configuration.

**Early release. Rehearse using disposable resources first.** The GUI runs on loopback on your own computer; do not expose it over a tunnel or reverse proxy.

## Provision Cloud resources

Use an existing GitHub repository already accessible to your Laravel Cloud organization. Copy the example below, then fill in your organization slug, repository, branch, region, app name, and MySQL plan:

~~~sh
cp -n cloud.example.json cloud.provision.json
npm run provision
~~~

Before starting the server, provide a scoped Laravel Cloud token in the local process environment as **LARAVEL_CLOUD_API_TOKEN**. Do not paste it into the browser or a chat, or commit it. Use the minimum permissions for the API operations you select: organization discovery, application view/create, environment edit, database cluster view/create and database creation; add bucket and cache view/create and environment variable edit only if you select those. Consult the [official API docs](https://cloud.laravel.com/api-docs/api.json) for exact scopes.

- Optional **bucket** object: **name**, **disk**, and boolean **defaultDisk**. It creates and attaches a private bucket; it does not copy files.
- Optional **cache** object: **name** and **size**, for example **valkey-flex-250mb**. It creates and attaches private Valkey. It does not transfer Redis contents.
- Optional **variablesFile**: path to a chmod 600 JSON object with explicit app variable names and string values. Review the values yourself. The UI shows only the names and sends the selected values directly to Laravel Cloud. Cloud-injected database, Redis, S3, and related connection settings are rejected. Keep this file out of Git.
- New MySQL clusters are private by default in the example. Choose **publicForImport** only if you need a public endpoint for local import, then disable it when the import is done.

Open the printed URL, review estimated billing on Laravel Cloud’s pricing page, and run the read-only preflight. Creation starts only after you type the displayed confirmation. The tool creates the app, sets the branch and disables push-to-deploy, provisions and attaches the requested resources, and applies the selected variables. It does not request a first deploy. Avoid pushing to the selected repo branch while the environment is being created.

Cloud may need time to prepare the database. Resume the same plan from the UI. The local private journal records resource IDs and request idempotency keys, not API credentials or variable values. If you restart, run preflight again and resume. Do not delete the journal to retry an uncertain request; inspect Cloud first. If the process died with the lock file present, verify that no other copy is applying the plan and inspect Cloud before removing the stale lock. An expired uncertain request needs manual reconciliation. Resources already created may incur charges, even when a later step fails; nothing is automatically deleted.

Once the database is ready, get its connection details from Cloud and continue below. Cloud deployments, app-specific build/deploy customization, mail, queue workers, scheduled jobs, copying upload contents, and DNS cutover still require separate steps.

## Move the MySQL data

You need Node.js 22+, the Oracle MySQL 8 client tools (`mysql` and `mysqldump`), SSH access to Forge (or a directly reachable TLS-enabled source database), and an empty Laravel Cloud MySQL database. macOS and Linux are the intended platforms.

Copy `migration.example.json` to `migration.json` and fill in the host, port, and database name shown in each provider. If your source is local to the Forge server, open a separate terminal and keep an SSH tunnel running:

~~~sh
ssh -N -o ExitOnForwardFailure=yes -L 127.0.0.1:13306:127.0.0.1:3306 forge@YOUR_FORGE_SERVER
~~~

Verify the SSH host key. The source example uses that tunnel. For direct TCP, remove the source's `tls` field or use `verify-identity`; non-tunneled sources and all destinations use MySQL TLS with hostname verification. Use the Cloud database's actual hostname, not its IP. Enable Cloud’s public database endpoint only while needed, restrict access where possible, and disable it afterward.

Create the two option files named in your configuration. Put the source and target credentials in separate files. Use only `user`, `password`, and optional `ssl-ca` under `[client]`. The tool explicitly supplies the readable operating-system CA bundle (on macOS, `/etc/ssl/cert.pem`). If you use a custom CA, set `ssl-ca` to its readable absolute path; it overrides the system bundle. A loopback SSH tunnel does not need a MySQL CA for the source. Do not disable verification for the Cloud endpoint.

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
