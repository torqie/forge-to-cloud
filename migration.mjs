import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { access, mkdir, mkdtemp, readFile, stat, chmod, unlink, rename } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';

const schemas = new Set(['mysql', 'sys', 'information_schema', 'performance_schema']);
const systemCaFiles = process.platform==='darwin' ? ['/etc/ssl/cert.pem'] :
  ['/etc/ssl/certs/ca-certificates.crt','/etc/pki/tls/certs/ca-bundle.crt','/etc/ssl/cert.pem'];
const readable = (path) => access(path,4).then(()=>true,()=>false);
export async function loadConfig(path, caFiles=systemCaFiles) {
  const config = JSON.parse(await readFile(path, 'utf8'));
  const make = async (label) => {
    const side = config[label];
    if (!side || typeof side.host !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9.-]{0,252}$/.test(side.host)
      || !Number.isInteger(side.port) || side.port < 1 || side.port > 65535
      || typeof side.database !== 'string' || !/^[A-Za-z0-9_][A-Za-z0-9_-]{0,63}$/.test(side.database)
      || schemas.has(side.database.toLowerCase()) || typeof side.credentialsFile !== 'string'
      || !side.credentialsFile) throw new Error('Invalid ' + label + ' connection configuration.');
    const tunnel = side.tls === 'ssh-tunnel' && label === 'source' && side.host === '127.0.0.1';
    if (side.tls !== undefined && !tunnel && side.tls !== 'verify-identity') {
      throw new Error('Only a loopback Forge SSH tunnel may disable MySQL TLS.');
    }
    const file = resolve(dirname(path), side.credentialsFile);
    const attrs = await stat(file).catch(() => null);
    if (!attrs?.isFile() || (attrs.mode & 0o077) !== 0 || (process.getuid && attrs.uid !== process.getuid())) {
      throw new Error('The ' + label + ' credentials file must be owned by you and chmod 600.');
    }
    const lines = (await readFile(file, 'utf8')).split(/\r?\n/).map(s => s.trim())
      .filter(s => s && !s.startsWith('#') && !s.startsWith(';'));
    if (lines.shift() !== '[client]' || lines.some(s => !/^(user|password|ssl-ca)\s*=/.test(s))
      || !lines.some(s => /^user\s*=/.test(s)) || !lines.some(s => /^password\s*=/.test(s))) {
      throw new Error('Use a [client] section with only user, password, and optional ssl-ca.');
    }
    let ca;
    if (!tunnel) {
      const options = lines.filter(s=>/^ssl-ca\s*=/.test(s));
      if (options.length>1) throw new Error('Specify only one ssl-ca in the '+label+' credentials file.');
      if (options.length) {
        ca = options[0].slice(options[0].indexOf('=')+1).trim().replace(/^(["'])(.*)\1$/, '$2');
        if (!isAbsolute(ca) || !(await readable(ca))) {
          throw new Error('The '+label+' ssl-ca must be a readable absolute path to a trusted CA bundle.');
        }
      } else {
        for (const candidate of caFiles) {
          if (await readable(candidate)) { ca=candidate; break; }
        }
        if (!ca) throw new Error('No system CA bundle found for the '+label+' connection. Add a readable absolute ssl-ca path under [client].');
      }
    }
    return {host:side.host, port:side.port, database:side.database, file, tunnel, ca};
  };
  return {source:await make('source'), target:await make('target'), backupRoot:resolve(dirname(path), 'migration-backups')};
}

const base = (db) => ['--defaults-file='+db.file, '--no-login-paths', '--protocol=TCP',
  '--host='+db.host, '--port='+db.port,
  '--ssl-mode='+(db.tunnel?'DISABLED':'VERIFY_IDENTITY'), ...(!db.tunnel && db.ca?['--ssl-ca='+db.ca]:[])];

export function runClient(bin, args, { input, output, label }={}) {
  const env = {...process.env};
  delete env.MYSQL_PWD;
  const child = spawn(bin,args,{stdio:[input?'pipe':'ignore','pipe','ignore'],env,timeout:output||input?0:20000});
  const done = new Promise((ok,fail) => {
    child.once('error',() => fail(new Error('Could not run '+label+'. Check MySQL 8 client installation.')));
    child.once('close',(code) => code===0 ? ok() : fail(new Error(label+' failed. Check connection, TLS, credentials, and permissions.')));
  });
  let data = '';
  if (!output) child.stdout.on('data', s => {
    if (data.length + s.length > 65536) child.kill();
    else data += s;
  });
  return Promise.all([
    done, output ? pipeline(child.stdout,output) : null,
    input ? pipeline(input,child.stdin) : null
  ]).then(() => data).catch((error) => {
    child.kill();
    throw error.code ? new Error(label+' failed while streaming data.') : error;
  });
}

const sql = [
  'SELECT @@server_uuid, DATABASE()',
  'SELECT COUNT(*), COALESCE(SUM(TABLE_TYPE <> "BASE TABLE" OR ENGINE <> "InnoDB"), 0) FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE()',
  'SELECT (SELECT COUNT(*) FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA=DATABASE()) + (SELECT COUNT(*) FROM information_schema.ROUTINES WHERE ROUTINE_SCHEMA=DATABASE()) + (SELECT COUNT(*) FROM information_schema.EVENTS WHERE EVENT_SCHEMA=DATABASE())'
].join('; ').replaceAll('"', "'");
const sha256 = async (path) => {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
};

export function createMigration(config, run=runClient) {
  let saved = null;
  let running = false;
  let attempted = false;
  const display = ({host,port,database,tunnel}) => ({host,port,database,tls:tunnel?'SSH tunnel':'Verified TLS'});
  const inspect = async (db, side) => {
    const result = await run('mysql',[...base(db),'--connect-timeout=8','--batch','--skip-column-names','--binary-mode','--execute='+sql,'--',db.database],{label:side+' read-only check'});
    const [[id,database], [tableCount,unsupported], [extras]] = result.trim().split('\n').map(row=>row.split('\t'));
    if (!/^[a-f\d-]{36}$/i.test(id) || database!==db.database || ![tableCount,unsupported,extras].every(v=>/^\d+$/.test(v))) {
      throw new Error('Unexpected MySQL metadata. Use MySQL 8.0 or 8.4.');
    }
    return {id,database,tables:Number(tableCount),unsupported:Number(unsupported),extras:Number(extras)};
  };
  const compare = async () => {
    const [source,target] = await Promise.all([inspect(config.source,'Forge'),inspect(config.target,'Cloud')]);
    if (source.id===target.id && source.database.toLowerCase()===target.database.toLowerCase()) throw new Error('Forge and Cloud resolve to the same database.');
    if (target.tables!==0 || target.extras!==0) throw new Error('Cloud database is not empty. Use a new database; nothing was overwritten.');
    if (!source.tables) throw new Error('Forge database is empty or the account cannot see any tables.');
    if (source.unsupported || source.extras) throw new Error('Only ordinary InnoDB tables are supported. Views, triggers, routines and events need a manual migration.');
    return {source,target};
  };
  const execute = async (action,confirmation) => {
    if (running) throw new Error('Another operation is already running.');
    running = true;
    try {
      if (action==='check') {
        const {source} = await compare();
        return {message:'Read-only checks passed. Forge has '+source.tables+' tables. Cloud is empty.'};
      }
      if (action==='export') {
        if (attempted) throw new Error('Restart with a new empty Cloud database after an import attempt.');
        const checked = await compare();
        const root = config.backupRoot;
        await mkdir(root,{mode:0o700,recursive:true});
        const dir = await mkdtemp(join(root,'backup-'));
        await chmod(dir,0o700);
        const partial = join(dir,'database.partial');
        const path = join(dir,'database.sql');
        try {
          await run('mysqldump',[...base(config.source),'--single-transaction','--no-tablespaces','--set-gtid-purged=OFF',
            '--skip-add-drop-table','--skip-lock-tables','--skip-add-locks','--skip-triggers','--skip-comments',
            '--',config.source.database],{output:createWriteStream(partial,{flags:'wx',mode:0o600}),label:'Forge export'});
          const bytes = (await stat(partial)).size;
          if (!bytes) throw new Error('Export produced no data.');
          const checksum = await sha256(partial);
          await rename(partial,path);
          saved = {path,bytes,checksum,checked};
        } catch(error) {
          await unlink(partial).catch(()=>{});
          throw error;
        }
        return {message:'Exported '+saved.bytes+' bytes to '+saved.path+'. No Cloud data was changed.', backup:true};
      }
      if (action==='import') {
        if (attempted || !saved || confirmation !== 'IMPORT '+config.target.database) {
          throw new Error('Export in this session, then type the exact Cloud confirmation.');
        }
        const now = await compare();
        if (now.source.id!==saved.checked.source.id || now.source.tables!==saved.checked.source.tables
          || now.target.id!==saved.checked.target.id) throw new Error('Database identity or source table count changed. Review and re-export.');
        if (await sha256(saved.path)!==saved.checksum) throw new Error('Backup changed. Export a fresh copy.');
        attempted = true;
        try {
          await run('mysql',[...base(config.target),'--connect-timeout=8','--batch','--binary-mode','--local-infile=0','--',config.target.database],
            {input:createReadStream(saved.path),label:'Cloud import'});
          const imported = await inspect(config.target,'Cloud');
          if (imported.tables!==saved.checked.source.tables) throw new Error('Unexpected table count.');
          return {message:'Cloud now has '+imported.tables+' tables. Table counts match; verify application data and behavior before moving DNS.', imported:true};
        } catch(error) {
          throw new Error(error.message+' The Cloud database may be partially populated. Do not retry into it; inspect it or use a fresh empty database.');
        }
      }
      throw new Error('Unknown operation.');
    } finally { running=false; }
  };
  return {plan:()=>({source:display(config.source),target:display(config.target),backup:Boolean(saved),attempted}),execute};
}
