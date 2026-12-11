import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';
import { cloudClient, createProvisioner, loadCloudConfig } from '../cloud.mjs';
import { makeServer } from '../server.mjs';

const resource = (id,attributes={})=>({data:{id,attributes}});
const config = {
  organization:'demo-org',
  app:{name:'demo-app',repository:'owner/repo',branch:'release',region:'us-east-1',php:'8.4:1'},
  database:{cluster:'demo-mysql',name:'demo_db',version:'8.4',size:'mysql-flex-512mb',storageGiB:5,backupDays:7,publicForImport:false},
  bucket:{name:'demo-media',disk:'product-media',defaultDisk:false},
  cache:{name:'demo-cache',size:'valkey-flex-250mb'},
  variables:[{key:'APP_KEY',value:'fictional-secret-not-for-browser'}]
};

function mock({wrongOrg=false,collision=false,waiting=false,loseAppResponse=false}={}) {
  const calls=[];
  const call=async (method,path,body,key)=>{
    calls.push({method,path,body,key});
    if(path==='/meta/organization') return resource('org_1',{slug:wrongOrg?'other-org':config.organization});
    if(path==='/databases/types') return {data:[{type:'laravel_mysql',versions:['8.4'],regions:['us-east-1']}]};
    if(method==='GET') {
      if(path.startsWith('/applications?')) return {data:collision?[resource('taken',{name:'demo-app'}).data]:[]};
      if(path==='/applications/app_1?include=defaultEnvironment') return {data:{id:'app_1',relationships:{defaultEnvironment:{data:{id:'env_1'}}}}};
      if(path==='/databases/clusters/db_1') return resource('db_1',{status:waiting?'creating':'available'});
      if(path==='/databases/clusters/db_1/databases/schema_1') return resource('schema_1',{status:'available'});
      if(path==='/buckets/bucket_1?include=keys') return {data:{id:'bucket_1',relationships:{keys:{data:[{id:'key_1'}]}}}};
      return {data:[]};
    }
    if(method==='POST') {
      assert.match(key,/^[a-f\d-]{36}$/);
      if(path==='/applications' && loseAppResponse) {
        loseAppResponse=false;
        throw new Error('Simulated lost response');
      }
      const map={'/applications':'app_1','/databases/clusters':'db_1','/databases/clusters/db_1/databases':'schema_1','/buckets':'bucket_1','/caches':'cache_1'};
      return resource(map[path]??'variables_1');
    }
    if(method==='PATCH') return resource('env_1');
    throw new Error('Unexpected API call');
  };
  return {call,calls,ready:()=>{waiting=false;}};
}

const fixture=async(t)=> {
  const dir=await mkdtemp(join(tmpdir(),'forge-to-cloud-plan-'));
  t.after(()=>rm(dir,{force:true,recursive:true}));
  return join(dir,'journal.json');
};

test('confirmation gates paid writes and approved resources attach without deploying',async t=>{
  const journal=await fixture(t);
  const {call,calls}=mock();
  const plan=createProvisioner(config,call,journal);
  assert.ok(!JSON.stringify(plan.plan()).includes('fictional-secret'));
  await assert.rejects(plan.execute('cloud-apply','CREATE demo-app'),/preflight/);
  assert.deepEqual(calls,[]);
  await plan.execute('cloud-check');
  assert.ok(calls.every(x=>x.method==='GET'));
  await assert.rejects(plan.execute('cloud-apply','CREATE wrong-app'),/exact/);
  await plan.execute('cloud-apply','CREATE demo-app');
  assert.equal(plan.plan().complete,true);
  assert.equal(calls.find(x=>x.path==='/databases/clusters'&&x.method==='POST').body.config.is_public,false);
  assert.deepEqual(calls.filter(x=>x.method==='PATCH').map(x=>x.body),[
    {branch:'release',uses_push_to_deploy:false,php_version:'8.4:1'},
    {database_schema_id:'schema_1',filesystem_keys:[{id:'key_1',disk:'product-media',is_default_disk:false}],cache_id:'cache_1'}
  ]);
  assert.ok(!calls.some(x=>/deployments|domains/.test(x.path)));
  assert.ok(!((await readFile(journal,'utf8')).includes('fictional-secret')));
  assert.equal(calls.filter(x=>x.method==='POST').length,6);
  await plan.execute('cloud-apply','CREATE demo-app');
  assert.equal(calls.filter(x=>x.method==='POST').length,6);
});

test('can resume a pending MySQL cluster after restarting the local tool',async t=>{
  const journal=await fixture(t);
  const {call,calls,ready}=mock({waiting:true});
  const one=createProvisioner(config,call,journal);
  await one.execute('cloud-check');
  assert.match((await one.execute('cloud-apply','CREATE demo-app')).message,/creating/);
  ready();
  const two=createProvisioner(config,call,journal);
  await two.execute('cloud-check');
  await two.execute('cloud-apply','CREATE demo-app');
  assert.equal(two.plan().complete,true);
  assert.equal(calls.filter(x=>x.method==='POST'&&x.path==='/applications').length,1);
  assert.equal(calls.filter(x=>x.method==='POST'&&x.path==='/databases/clusters').length,1);
});

test('an uncertain write retries with the same provider idempotency key',async t=>{
  const journal=await fixture(t);
  const {call,calls}=mock({loseAppResponse:true});
  const plan=createProvisioner(config,call,journal);
  await plan.execute('cloud-check');
  await assert.rejects(plan.execute('cloud-apply','CREATE demo-app'),/lost response/);
  await plan.execute('cloud-apply','CREATE demo-app');
  const creates=calls.filter(x=>x.method==='POST'&&x.path==='/applications');
  assert.equal(creates.length,2);
  assert.equal(creates[0].key,creates[1].key);
});

test('checks for wrong org and refuses to adopt existing resources',async t=>{
  for(const options of [{wrongOrg:true},{collision:true}]) {
    const journal=await fixture(t);
    const {call,calls}=mock(options);
    const plan=createProvisioner(config,call,journal);
    await assert.rejects(plan.execute('cloud-check'),/organization|already has/);
    assert.equal(plan.plan().checked,false);
    assert.ok(calls.every(x=>x.method==='GET'));
  }
});

test('API client does not expose tokens or upstream response values',async ()=>{
  let sent;
  const call=cloudClient('a-long-fake-token',async(url,request)=>{
    sent={url,request};
    return new Response('secret response body',{status:422});
  });
  await assert.rejects(call('POST','/applications',{name:'demo'},'key'),error=>
    /HTTP 422/.test(error.message)&&!error.message.includes('secret response body'));
  assert.equal(sent.url.href,'https://cloud.laravel.com/api/applications');
  assert.equal(sent.request.redirect,'error');
  assert.equal(sent.request.headers['Idempotency-Key'],'key');
});

test('variables may be staged privately but Cloud-injected values are rejected',async t=>{
  const journal=await fixture(t);
  const file=join(journal,'..','cloud.json');
  const vars=join(journal,'..','vars.json');
  await writeFile(file,JSON.stringify({...config,variablesFile:'vars.json'}),{mode:0o600});
  await writeFile(vars,JSON.stringify({DB_HOST:'invalid'}),{mode:0o600});
  await assert.rejects(loadCloudConfig(file),/Cloud-injected/);
  await writeFile(vars,JSON.stringify({APP_KEY:'fictional'}));
  assert.deepEqual((await loadCloudConfig(file)).variables,[{key:'APP_KEY',value:'fictional'}]);
});

test('provision mode serves its own review screen and guarded actions',async t=>{
  const journal=await fixture(t);
  const {call,calls}=mock();
  const server=await makeServer(createProvisioner(config,call,journal),{cloud:true});
  t.after(()=>server.close());
  await new Promise(ok=>server.listen(0,'127.0.0.1',ok));
  const origin='http://127.0.0.1:'+server.address().port;
  const html=await (await fetch(origin)).text();
  assert.match(html,/Review the Cloud setup/);
  const token=html.match(/name="migration-token" content="([^"]+)"/)[1];
  const post=(action,confirmation)=>fetch(origin+'/operation',{method:'POST',headers:{Origin:origin,
    'Content-Type':'application/json','X-Migration-Token':token},body:JSON.stringify({action,confirmation})});
  assert.equal((await post('cloud-apply','CREATE demo-app')).status,400);
  assert.equal(calls.length,0);
  const data=await (await post('cloud-check')).json();
  assert.equal(data.plan.checked,true);
  assert.deepEqual(data.plan.destination.variableKeys,['APP_KEY']);
  assert.ok(!JSON.stringify(data).includes('fictional-secret'));
});
