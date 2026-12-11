import { createHash, randomUUID } from 'node:crypto';
import { open, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';

const apiRoot = 'https://cloud.laravel.com/api';
const sizes = ['mysql-flex-512mb','mysql-flex-1gb','mysql-flex-2gb','mysql-pro-4gb','mysql-pro-8gb','mysql-pro-16gb','mysql-pro-32gb'];
const allowedName = /^[a-z0-9_-]{2,40}$/;
const region = /^[a-z]{2}-[a-z]+-\d$/;
const safeId = /^[a-zA-Z0-9_-]{1,100}$/;
const id = (item) => {
  if (typeof item?.id !== 'string' || !safeId.test(item.id)) throw new Error('Cloud did not return the expected resource identifier.');
  return item.id;
};
const requireThat = (test, message) => { if (!test) throw new Error(message); };
const privateFile = async (file) => {
  const info = await stat(file);
  requireThat(info.isFile() && (info.mode & 0o077)===0 && (!process.getuid || info.uid===process.getuid()),'The environment-variable file must be owned by you and chmod 600.');
  return JSON.parse(await readFile(file,'utf8'));
};

export async function loadCloudConfig(path) {
  const c = JSON.parse(await readFile(path,'utf8'));
  requireThat(typeof c.organization==='string' && allowedName.test(c.organization),'Specify the Laravel Cloud organization slug.');
  requireThat(typeof c.app?.name==='string' && allowedName.test(c.app.name) &&
    typeof c.app.repository==='string' && /^[\w.-]+\/[\w.-]+$/.test(c.app.repository) &&
    typeof c.app.branch==='string' && /^[\w./-]{1,200}$/.test(c.app.branch) &&
    typeof c.app.region==='string' && region.test(c.app.region) &&
    (c.app.php===undefined || /^8\.[2-6]:1$/.test(c.app.php)),
  'Specify a GitHub owner/repo, branch, region, and a short lowercase Cloud app name.');
  const app = {name:c.app.name,repository:c.app.repository,branch:c.app.branch,region:c.app.region,php:c.app.php};
  const db = c.database;
  requireThat(db && allowedName.test(db.cluster??'') && allowedName.test(db.name??'') &&
    !['mysql','sys','performance_schema','information_schema'].includes(db.name) &&
    ['8.0','8.4'].includes(db.version) && sizes.includes(db.size) &&
    Number.isInteger(db.storageGiB) && db.storageGiB>=5 && db.storageGiB<=1000 &&
    Number.isInteger(db.backupDays) && db.backupDays>=0 && db.backupDays<=30 &&
    typeof db.publicForImport==='boolean','Specify a valid MySQL cluster, database name, size, storage, backup days and publicForImport choice.');
  const database = {cluster:db.cluster,name:db.name,version:db.version,size:db.size,storageGiB:db.storageGiB,backupDays:db.backupDays,publicForImport:db.publicForImport};
  let bucket = null, cache = null;
  if (c.bucket) {
    requireThat(allowedName.test(c.bucket.name??'') && allowedName.test(c.bucket.disk??'') &&
      typeof c.bucket.defaultDisk==='boolean','Specify a valid private bucket name, disk and defaultDisk choice.');
    bucket = {name:c.bucket.name,disk:c.bucket.disk,defaultDisk:c.bucket.defaultDisk};
  }
  if (c.cache) {
    requireThat(allowedName.test(c.cache.name??'') && ['valkey-flex-250mb','valkey-flex-1gb','valkey-flex-2.5gb'].includes(c.cache.size),
      'Specify a valid private Valkey name and Flex size.');
    cache = {name:c.cache.name,size:c.cache.size};
  }
  let variables = [];
  if (c.variablesFile) {
    const raw = await privateFile(resolve(dirname(path),c.variablesFile));
    requireThat(raw && !Array.isArray(raw) && typeof raw==='object','Environment variables must be a JSON object of string values.');
    variables = Object.entries(raw).sort(([a],[b])=>a.localeCompare(b)).map(([key,value])=>{
      requireThat(/^[A-Z_][A-Z0-9_]*$/.test(key) &&
        !/^(DB_|DATABASE_URL$|REDIS_|REDIS_URL$|VALKEY_|CACHE_URL$|AWS_|LARAVEL_CLOUD_)/.test(key) &&
        typeof value==='string','Only explicit app variables with string values are permitted, not Cloud-injected connection settings.');
      return {key,value};
    });
    requireThat(variables.length<=210,'At most 210 app variables may be set.');
  }
  return {organization:c.organization,app,database,bucket,cache,variables};
}

export function cloudClient(token, request=fetch) {
  requireThat(typeof token==='string' && token.length>10 && !/\s/.test(token),'Set LARAVEL_CLOUD_API_TOKEN locally before starting the provisioning UI.');
  return async (method,path,body,key) => {
    const url = new URL(apiRoot+path);
    requireThat(url.origin==='https://cloud.laravel.com' && url.pathname.startsWith('/api/'),'Unexpected Cloud API path.');
    let response;
    const headers = {Accept:'application/vnd.api+json, application/json',Authorization:'Bearer '+token};
    if (body!==undefined) headers['Content-Type']='application/json';
    if (key) headers['Idempotency-Key']=key;
    try {
      response = await request(url,{method,headers,redirect:'error',signal:AbortSignal.timeout(20000),
        body:body===undefined?undefined:JSON.stringify(body)});
    } catch {
      throw new Error('Cloud request did not complete. If this happened while applying, resume the same plan rather than starting another.');
    }
    if (!response.ok) {
      throw new Error('Laravel Cloud returned HTTP '+response.status+' for '+method+' '+url.pathname+
        '. Check API permissions, resource availability, and values in your plan.');
    }
    if (response.status===204) return {};
    try { return await response.json(); } catch { throw new Error('Cloud returned an unexpected response format.'); }
  };
}

const creations = ['app','database','bucket','cache','variables'];
const established = (state, key) => Boolean(state?.done?.[key]);
const appName = (value) => value.replaceAll('_','-');
function nextPage(value) {
  if (!value) return null;
  const url = new URL(value,apiRoot+'/');
  requireThat(url.origin==='https://cloud.laravel.com' && url.pathname.startsWith('/api/'),'Unrecognized Cloud pagination link.');
  return url.pathname.slice(4)+url.search;
}

export function createProvisioner(config, call, journal) {
  let checked = false;
  let busy = false;
  let state;
  const hash = createHash('sha256').update(JSON.stringify(config)).digest('hex');
  const save = async () => {
    const file = journal+'.'+randomUUID()+'.tmp';
    try {
      await writeFile(file,JSON.stringify(state,null,2)+'\n',{flag:'wx',mode:0o600});
      await rename(file,journal);
    } finally { await unlink(file).catch(()=>{}); }
  };
  const reload = async () => {
    state = await readFile(journal,'utf8').then(JSON.parse).catch(e=>{
      if(e.code==='ENOENT') return null;
      throw new Error('Cannot read the Cloud provisioning journal. Inspect it before continuing.');
    });
    if (state && state.hash!==hash) throw new Error('The saved plan differs from this configuration. Inspect existing Cloud resources before starting a new plan.');
  };
  const exists = async (path, name) => {
    for(let page=0; path && page<30; page++){
      const out=await call('GET',path);
      requireThat(Array.isArray(out.data),'Cloud did not return the expected resource list.');
      if(out.data.some(x=>[x.attributes?.name,x.attributes?.slug].some(n=>typeof n==='string' && appName(n)===appName(name)))) return true;
      path=nextPage(out.links?.next);
    }
    requireThat(!path,'Cloud resource list is too large to check reliably.');
    return false;
  };
  const preflight = async () => {
    const [org,types]=await Promise.all([call('GET','/meta/organization'),call('GET','/databases/types')]);
    requireThat(org.data?.attributes?.slug===config.organization,'Cloud token is not for the organization in the plan.');
    const type=types.data?.find(x=>x.type==='laravel_mysql');
    requireThat(type?.versions?.includes(config.database.version) && type?.regions?.includes(config.app.region),'Cloud does not list this MySQL version in the selected region.');
    for(const [key,path,name] of [
      ['app','/applications?filter%5Bname%5D='+encodeURIComponent(config.app.name),config.app.name],
      ['database','/databases/clusters?filter%5Bname%5D='+encodeURIComponent(config.database.cluster),config.database.cluster],
      ...(config.bucket?[['bucket','/buckets',config.bucket.name]]:[]),
      ...(config.cache?[['cache','/caches',config.cache.name]]:[])
    ]) {
      if(!state?.started?.[key] && await exists(path,name)) throw new Error('Cloud already has a resource named '+name+'. This tool does not adopt or overwrite existing resources.');
    }
    return id(org.data);
  };

  const post = async (key,path,body,pick) => {
    if (established(state,key)) return state.done[key];
    if (!state.started[key]) {
      state.started[key]={at:Date.now(),key:randomUUID()};
      await save();
    }
    if(Date.now()-state.started[key].at>=23*60*60*1000) throw new Error('A Cloud request is outside the safe retry window. Inspect Cloud and the journal before proceeding.');
    const raw=await call('POST',path,body,state.started[key].key);
    const picked=pick(raw);
    state.done[key]=picked;
    await save();
    return picked;
  };

  const plan = () => ({
    source:{repository:config.app.repository,branch:config.app.branch},
    destination:{organization:config.organization,app:config.app,database:config.database,bucket:config.bucket,cache:config.cache,
      variableKeys:config.variables.map(v=>v.key)},
    checked,complete:Boolean(state?.done?.attached),
    completed:Object.keys(state?.done??{}).filter(k=>creations.includes(k)||k==='environment'||k==='attached'),
    confirmation:'CREATE '+config.app.name
  });
  const execute = async (action,confirmation) => {
    if (busy) throw new Error('Another Cloud operation is running.');
    if (action==='cloud-apply' && (!checked || confirmation!==plan().confirmation)) throw new Error('Run the Cloud preflight and type the exact application confirmation first.');
    if (!['cloud-check','cloud-apply'].includes(action)) throw new Error('Unknown Cloud operation.');
    busy=true;
    if(action==='cloud-check') checked=false;
    let lock;
    try {
      if (action==='cloud-apply') {
        lock=await open(journal+'.lock','wx',0o600).catch((e)=>{
          if(e.code==='EEXIST') throw new Error('This plan is already applying or a previous process stopped. Inspect Cloud before removing a stale lock.');
          throw e;
        });
      }
      await reload();
      const orgId=await preflight();
      if (state) requireThat(state.orgId===orgId,'The Cloud organization changed since the plan was saved.');
      if (action==='cloud-check') {
        checked=true;
        return {message:'Cloud read-only checks passed. Review the plan before you approve paid resources.'};
      }
      if (state?.done?.attached) return {message:'Cloud resources already provisioned. Nothing was created again.'};
      if(!state) { state={orgId,hash,started:{},done:{}}; await save(); }
      const app=await post('app','/applications',{
        source_control_provider_type:'github',repository:config.app.repository,name:config.app.name,region:config.app.region
      },r=>id(r.data));
      if(!state.done.environment){
        const result=await call('GET','/applications/'+app+'?include=defaultEnvironment');
        const ref=result.data?.relationships?.defaultEnvironment?.data;
        if(!ref) return {message:'App created. Cloud has not returned its default environment yet. Resume the same plan shortly.'};
        const env=id(ref);
        await call('PATCH','/environments/'+env,{
          branch:config.app.branch,uses_push_to_deploy:false,...(config.app.php?{php_version:config.app.php}:{})
        });
        state.done.environment=env;
        await save();
      }
      const env=state.done.environment;
      const db=config.database;
      const cluster=await post('database','/databases/clusters',{
        type:'laravel_mysql',version:db.version,name:db.cluster,region:config.app.region,create_default_database:false,
        config:{size:db.size,storage:db.storageGiB,is_public:db.publicForImport,
          uses_scheduled_snapshots:db.backupDays>0,retention_days:db.backupDays}
      },r=>id(r.data));
      const details=await call('GET','/databases/clusters/'+cluster);
      const dbStatus=details.data?.attributes?.status;
      if(dbStatus!=='available') return {message:'MySQL cluster status: '+(typeof dbStatus==='string'?dbStatus:'unknown')+'. Resume this plan once Cloud shows it is available.'};
      const schema=await post('schema','/databases/clusters/'+cluster+'/databases',{name:db.name},r=>id(r.data));
      const availableSchema=await call('GET','/databases/clusters/'+cluster+'/databases/'+schema);
      if(availableSchema.data?.attributes?.status!=='available') return {message:'Database created. Resume once Cloud reports it is available.'};

      let disk=null;
      if (config.bucket) {
        const {name}=config.bucket;
        const bucketId=await post('bucket','/buckets',{
          name,visibility:'private',jurisdiction:'default',key_name:'app',key_permission:'read_write'
        },r=>id(r.data));
        const response=await call('GET','/buckets/'+bucketId+'?include=keys');
        const keyRef=response.data?.relationships?.keys?.data;
        if(!Array.isArray(keyRef)||keyRef.length===0) return {message:'Private bucket created. Resume when Cloud returns its key.'};
        requireThat(keyRef.length===1,'Cloud returned multiple bucket keys; choose one manually before attaching the bucket.');
        disk={id:id(keyRef[0]),disk:config.bucket.disk,is_default_disk:config.bucket.defaultDisk};
      }
      let cache;
      if (config.cache) {
        cache=await post('cache','/caches',{
          type:'laravel_valkey',name:config.cache.name,region:config.app.region,size:config.cache.size,
          is_public:false,auto_upgrade_enabled:true
        },r=>id(r.data));
      }
      await call('PATCH','/environments/'+env,{database_schema_id:schema,
        ...(disk?{filesystem_keys:[disk]}:{}),...(cache?{cache_id:cache}:{})});
      if(config.variables.length) await post('variables','/environments/'+env+'/variables',
        {method:'set',variables:config.variables},()=>true);
      state.done.attached=true;
      await save();
      return {message:'Cloud app and selected resources provisioned and attached. No deploy, database import, or DNS switch was triggered.'};
    } finally {
      busy=false;
      if(lock) {
        await lock.close();
        await unlink(journal+'.lock');
      }
    }
  };
  return {plan,execute};
}
