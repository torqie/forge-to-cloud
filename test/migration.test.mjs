import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile, stat } from 'node:fs/promises';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createMigration, loadConfig } from '../migration.mjs';
import { makeServer } from '../server.mjs';

async function fixture(t, {same=false,occupied=false,failImport=false,extras=0}={}) {
  const dir=await mkdtemp(join(tmpdir(),'forge-to-cloud-test-'));
  t.after(()=>rm(dir,{force:true,recursive:true}));
  const source={host:'127.0.0.1',port:13306,database:'from_app',file:'/not-a-real-source.cnf',tunnel:true};
  const target={host:'db.example.com',port:3306,database:same?'from_app':'to_app',file:'/not-a-real-target.cnf'};
  let imported=false;
  const calls=[];
  const run=async (bin,args,opts)=>{
    calls.push({bin,args,opts});
    if(opts.output){
      opts.output.end('CREATE TABLE example (id INT);');
      await once(opts.output,'close');
      return '';
    }
    if(opts.input){
      for await (const _ of opts.input) {}
      if (failImport) throw new Error('Simulated failure.');
      imported=true;
      return '';
    }
    const forge=args.includes('--host=127.0.0.1');
    return [((forge||same)?'11111111':'22222222')+'-1111-1111-1111-111111111111\t'+args.at(-1),
      (forge||imported||occupied?1:0)+'\t0',forge?extras:0].join('\n');
  };
  return {dir,engine:createMigration({source,target,backupRoot:dir},run),calls};
}

test('read-only check, private export and confirmed import',async t=>{
  const {engine,calls}=await fixture(t);
  assert.equal(engine.plan().target.tls,'Verified TLS');
  assert.ok(!JSON.stringify(engine.plan()).includes('.cnf'));
  await engine.execute('check');
  assert.equal(calls.length,2);
  assert.ok(calls.every(call=>call.opts.label.includes('read-only')));
  const output=await engine.execute('export');
  const backup=output.message.match(/ to (.*)\. No Cloud/)[1];
  assert.equal((await stat(backup)).mode&0o777,0o600);
  assert.ok(calls.find(call=>call.bin==='mysqldump').args.includes('--skip-add-drop-table'));
  await assert.rejects(engine.execute('import','wrong'),/exact/);
  assert.ok(!calls.some(call=>call.opts.input));
  const result=await engine.execute('import','IMPORT to_app');
  assert.equal(result.imported,true);
  const writer=calls.find(call=>call.opts.input);
  assert.ok(writer.args.includes('--ssl-mode=VERIFY_IDENTITY'));
  assert.equal(writer.args.at(-1),'to_app');
  await assert.rejects(engine.execute('import','IMPORT to_app'),/exact/);
});

for(const [kind,opts,pattern] of [['same',{same:true},/same database/],
  ['occupied',{occupied:true},/not empty/],['unsupported',{extras:1},/InnoDB/]]){
  test('rejects '+kind+' database before export',async t=>{
    const {engine,calls}=await fixture(t,opts);
    await assert.rejects(engine.execute('export'),pattern);
    assert.equal(calls.filter(call=>call.bin==='mysqldump').length,0);
  });
}

test('rejects edited backup and refuses a retry after partial import',async t=>{
  const {engine,calls}=await fixture(t,{failImport:true});
  const out=await engine.execute('export');
  await writeFile(out.message.match(/ to (.*)\. No Cloud/)[1],'changed');
  await assert.rejects(engine.execute('import','IMPORT to_app'),/Backup changed/);
  assert.ok(!calls.some(call=>call.opts.input));
  await engine.execute('export');
  await assert.rejects(engine.execute('import','IMPORT to_app'),/may be partially populated/);
  await assert.rejects(engine.execute('import','IMPORT to_app'),/exact/);
});

test('configuration rejects exposed secrets and unsafe option-file directives',async t=>{
  const {dir}=await fixture(t);
  const cfg=join(dir,'migration.json'); const auth=join(dir,'client.cnf');
  const connection={host:'localhost',port:3306,database:'app',credentialsFile:'client.cnf'};
  await writeFile(cfg,JSON.stringify({source:connection,target:connection}));
  await writeFile(auth,'[client]\nuser=demo\npassword=demo\n',{mode:0o644});
  await assert.rejects(loadConfig(cfg),/chmod 600/);
  const extra=join(dir,'unsafe.cnf');
  await writeFile(extra,'[client]\nuser=demo\npassword=demo\n!include other.cnf\n',{mode:0o600});
  await writeFile(cfg,JSON.stringify({source:{...connection,credentialsFile:'unsafe.cnf'},target:connection}));
  await assert.rejects(loadConfig(cfg),/only user/);
});

test('HTTP UI is loopback-only and requires same origin plus session token',async t=>{
  const {engine}=await fixture(t);
  const server=await makeServer(engine);
  t.after(()=>server.close());
  await new Promise(ok=>server.listen(0,'127.0.0.1',ok));
  const origin='http://127.0.0.1:'+server.address().port;
  const page=await fetch(origin);
  assert.equal(page.status,200);
  assert.match(page.headers.get('content-security-policy'),/frame-ancestors 'none'/);
  const html=await page.text();
  assert.match(html,/Laravel Forge[\s\S]*Laravel Cloud/);
  const token=html.match(/name="migration-token" content="([^"]+)"/)[1];
  const post=(originHeader,tok)=>fetch(origin+'/operation',{method:'POST',
    headers:{Origin:originHeader,'Content-Type':'application/json','X-Migration-Token':tok},body:'{"action":"plan"}'});
  assert.equal((await post('https://other.example',token)).status,403);
  assert.equal((await post(origin,'wrong')).status,403);
  const result=await post(origin,token);
  assert.equal(result.status,200);
  assert.equal((await result.json()).plan.target.database,'to_app');
});

test('verified TLS requires an explicit or discovered readable CA, but a Forge SSH tunnel does not',async t=>{
  const {dir}=await fixture(t);
  const cfg=join(dir,'migration.json');
  const source={host:'127.0.0.1',port:13306,database:'from_app',credentialsFile:'from.cnf',tls:'ssh-tunnel'};
  const target={host:'db.example.com',port:3306,database:'to_app',credentialsFile:'to.cnf'};
  const to=join(dir,'to.cnf');
  const systemCa=join(dir,'system.pem');
  const customCa=join(dir,'custom ca.pem');
  const auth='[client]\nuser=demo\npassword=demo\n';
  await writeFile(cfg,JSON.stringify({source,target}));
  await writeFile(join(dir,'from.cnf'),auth,{mode:0o600});
  await writeFile(to,auth,{mode:0o600});
  await assert.rejects(loadConfig(cfg,[]),/CA bundle found for the target/);
  await writeFile(systemCa,'dummy system cert');
  let loaded=await loadConfig(cfg,[systemCa]);
  assert.equal(loaded.source.ca,undefined);
  assert.equal(loaded.target.ca,systemCa);
  await writeFile(to,auth+'ssl-ca="'+customCa+'"\n');
  await assert.rejects(loadConfig(cfg,[systemCa]),/readable absolute path/);
  await writeFile(customCa,'dummy custom cert');
  loaded=await loadConfig(cfg,[systemCa]);
  assert.equal(loaded.target.ca,customCa);
  const calls=[];
  const engine=createMigration(loaded,async (bin,args)=>{
    calls.push(args);
    const isSource=args.includes('--host=127.0.0.1');
    return ((isSource?'11111111':'22222222')+'-1111-1111-1111-111111111111\t'+args.at(-1)+'\n'+(isSource?'1':'0')+'\t0\n0');
  });
  await engine.execute('check');
  assert.ok(calls.some(args=>args.includes('--ssl-mode=VERIFY_IDENTITY')&&args.includes('--ssl-ca='+customCa)));
  assert.ok(calls.some(args=>args.includes('--ssl-mode=DISABLED')&&!args.some(arg=>arg.startsWith('--ssl-ca='))));
});
